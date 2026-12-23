// Stages the Windows runtime bundled as a Tauri resource:
//   apps/desktop/src-tauri/runtime/node.exe
//   apps/desktop/src-tauri/runtime/app/node_modules/@hyperframes/cli/{dist,bin,package.json}
//          (+ the CLI's production dependencies in app/node_modules)
// Run in CI after `bun run build`: node apps/desktop/scripts/stage-runtime.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const RUNTIME_DIR = resolve(ROOT, "apps/desktop/src-tauri/runtime");
const CLI_DIR = resolve(ROOT, "packages/cli");
const CLI_DIST = join(CLI_DIR, "dist");

// Pinned Node runtime (the CLI requires >= 22.19). Checksum is from the official SHASUMS256.txt.
const NODE_VERSION = "22.22.3";
const NODE_ARCHIVE = `node-v${NODE_VERSION}-win-x64.zip`;
const NODE_URL = `https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}`;
const NODE_SHA256 = "6c8d54f635feff4df76c2ca80f45332eb2ff57d25226edce36592e51a177ee33";

function fail(message) {
  console.error(`[desktop] ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  return execFileSync(command, args, { stdio: "inherit", ...options });
}

function findNpmCli() {
  const candidates = [
    join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
    join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
    "/usr/local/lib/node_modules/npm/bin/npm-cli.js",
    "/usr/lib/node_modules/npm/bin/npm-cli.js",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  fail("npm-cli.js not found next to the active Node installation");
}

function dirSize(path) {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
  }
  return total;
}

if (!existsSync(join(CLI_DIST, "cli.js")))
  fail("packages/cli/dist/cli.js is missing; run bun run build first");
if (!existsSync(join(CLI_DIST, "studio/index.html")))
  fail("packages/cli/dist/studio is missing; build @hyperframes/studio + @hyperframes/cli first");

const tmpRoot = resolve(ROOT, "apps/desktop/.stage-tmp");
rmSync(tmpRoot, { recursive: true, force: true });
rmSync(RUNTIME_DIR, { recursive: true, force: true });
mkdirSync(tmpRoot, { recursive: true });
mkdirSync(join(RUNTIME_DIR, "app"), { recursive: true });

try {
  // 1. Node runtime
  console.log(`[desktop] downloading ${NODE_URL}`);
  const response = await fetch(NODE_URL);
  if (!response.ok) fail(`download failed: HTTP ${response.status}`);
  const archive = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(archive).digest("hex");
  if (digest !== NODE_SHA256) fail(`Node archive checksum mismatch: ${digest}`);
  const zipPath = join(tmpRoot, NODE_ARCHIVE);
  writeFileSync(zipPath, archive);
  const extractDir = join(tmpRoot, "node");
  mkdirSync(extractDir, { recursive: true });
  run("tar", ["-xf", zipPath, "-C", extractDir], { stdio: "pipe" });
  const nodeExe = join(extractDir, `node-v${NODE_VERSION}-win-x64`, "node.exe");
  if (!existsSync(nodeExe)) fail("node.exe missing from the extracted archive");
  cpSync(nodeExe, join(RUNTIME_DIR, "node.exe"));
  const nodeVersion = execFileSync(join(RUNTIME_DIR, "node.exe"), ["--version"], {
    encoding: "utf8",
  }).trim();
  if (nodeVersion !== `v${NODE_VERSION}`) fail(`unexpected staged node version: ${nodeVersion}`);

  // 2. Pack the built CLI and install it (plus its production dependencies) into the runtime.
  const npmCli = findNpmCli();
  console.log(`[desktop] npm pack ${relative(ROOT, CLI_DIR)}`);
  run(process.execPath, [npmCli, "pack", CLI_DIR, "--pack-destination", tmpRoot], { cwd: ROOT });
  const tarball = readdirSync(tmpRoot).find((name) => name.endsWith(".tgz"));
  if (!tarball) fail("npm pack produced no tarball");
  const appDir = join(RUNTIME_DIR, "app");
  writeFileSync(
    join(appDir, "package.json"),
    JSON.stringify(
      { name: "hyperframes-desktop-runtime", private: true, version: "0.0.0" },
      null,
      2,
    ) + "\n",
  );
  console.log("[desktop] installing CLI production dependencies");
  run(
    process.execPath,
    [
      npmCli,
      "install",
      "--prefix",
      appDir,
      "--omit=dev",
      "--ignore-scripts",
      "--no-save",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      join(tmpRoot, tarball),
    ],
    { cwd: appDir },
  );

  const packagedCli = join(appDir, "node_modules/@hyperframes/cli");
  const cliJs = join(packagedCli, "dist/cli.js");
  const studioIndex = join(packagedCli, "dist/studio/index.html");
  if (!existsSync(cliJs)) fail("staged runtime is missing the CLI entry");
  if (!existsSync(studioIndex)) fail("staged runtime is missing the Studio build");
  const cliVersion = JSON.parse(readFileSync(join(packagedCli, "package.json"), "utf8")).version;

  writeFileSync(
    join(RUNTIME_DIR, "manifest.json"),
    JSON.stringify(
      { node: NODE_VERSION, cli: cliVersion, commit: process.env.GITHUB_SHA ?? null },
      null,
      2,
    ) + "\n",
  );
  const mb = (dirSize(RUNTIME_DIR) / (1024 * 1024)).toFixed(1);
  console.log(
    `[desktop] runtime staged: node ${nodeVersion}, cli ${cliVersion}, ${mb} MB -> ${RUNTIME_DIR}`,
  );
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
