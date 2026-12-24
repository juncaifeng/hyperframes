// Stages the Windows runtime bundled with the desktop app:
//   apps/desktop/src-tauri/runtime/   node.exe + @hyperframes/cli (with Studio) + production deps
//   apps/desktop/src-tauri/webview2/  trimmed WebView2 Fixed Version Runtime (Tauri config points here)
// Run in CI after building Studio + CLI: node apps/desktop/scripts/stage-runtime.mjs
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "../../..");
const RUNTIME_DIR = resolve(ROOT, "apps/desktop/src-tauri/runtime");
const WEBVIEW2_DIR = resolve(ROOT, "apps/desktop/src-tauri/webview2");
const CLI_DIR = resolve(ROOT, "packages/cli");
const CLI_DIST = join(CLI_DIR, "dist");

// Pinned Node runtime (the CLI requires >= 22.19). Checksum is from the official SHASUMS256.txt.
const NODE_VERSION = "22.22.3";
const NODE_ARCHIVE = `node-v${NODE_VERSION}-win-x64.zip`;
const NODE_URL = `https://nodejs.org/dist/v${NODE_VERSION}/${NODE_ARCHIVE}`;
const NODE_SHA256 = "6c8d54f635feff4df76c2ca80f45332eb2ff57d25226edce36592e51a177ee33";

// Pinned WebView2 Fixed Version Runtime. The system Evergreen runtime on some Windows
// machines is years old (Chromium < 123 lacks light-dark()/oklch(), which Studio's
// theme needs), so the app ships its own runtime. Download URL is from
// https://developer.microsoft.com/en-us/microsoft-edge/webview2/ ; the hash is of that cab.
const WEBVIEW2_VERSION = "159.0.4402.78";
const WEBVIEW2_ARCHIVE = `Microsoft.WebView2.FixedVersionRuntime.${WEBVIEW2_VERSION}.x64.cab`;
const WEBVIEW2_URL =
  "https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/bedba21e-005c-4139-81c2-3d01146d4940/" +
  WEBVIEW2_ARCHIVE;
const WEBVIEW2_SHA256 = "d54077f554cd2c9091184320396a4264dc21507c21c5985b487287ab9840682a";
const WEBVIEW2_KEEP_LOCALES = new Set(["en-US.pak", "zh-CN.pak", "zh-TW.pak"]);
// Features Studio never uses: DRM, PDF viewer, Copilot/consumer bits, ML helpers.
const WEBVIEW2_TRIMMED = [
  "WidevineCdm",
  "PdfPreview",
  "mspdf.dll",
  "onnxruntime.dll",
  "learning_tools.dll",
  "copilotapp.exe",
  "mscopilot.exe",
  "Copilot.dat",
  "copilot_overlay_images_100_percent.pak",
  "copilot_overlay_images_200_percent.pak",
  "copilot_overlay_unscaled_images.pak",
  "platform_experiences_helper.exe",
];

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

function sha256File(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

async function downloadVerified(url, target, expectedSha256, label) {
  console.log(`[desktop] downloading ${label}: ${url}`);
  const response = await fetch(url);
  if (!response.ok) fail(`${label} download failed: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(target));
  const digest = await sha256File(target);
  if (digest !== expectedSha256) fail(`${label} checksum mismatch: ${digest}`);
}

async function stageNodeAndCli(tmpRoot) {
  const zipPath = join(tmpRoot, NODE_ARCHIVE);
  await downloadVerified(NODE_URL, zipPath, NODE_SHA256, "Node");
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
  if (!existsSync(join(packagedCli, "dist/cli.js")))
    fail("staged runtime is missing the CLI entry");
  if (!existsSync(join(packagedCli, "dist/studio/index.html")))
    fail("staged runtime is missing the Studio build");
  return JSON.parse(readFileSync(join(packagedCli, "package.json"), "utf8")).version;
}

async function stageWebView2(tmpRoot) {
  const cabPath = join(tmpRoot, WEBVIEW2_ARCHIVE);
  await downloadVerified(WEBVIEW2_URL, cabPath, WEBVIEW2_SHA256, "WebView2 fixed runtime");
  const extractDir = join(tmpRoot, "webview2");
  mkdirSync(extractDir, { recursive: true });
  run("expand", ["-F:*", cabPath, extractDir], { stdio: "pipe" });
  const extracted = join(
    extractDir,
    `Microsoft.WebView2.FixedVersionRuntime.${WEBVIEW2_VERSION}.x64`,
  );
  if (!existsSync(join(extracted, "msedgewebview2.exe")))
    fail("msedgewebview2.exe missing from the extracted WebView2 runtime");

  const localesDir = join(extracted, "Locales");
  for (const locale of readdirSync(localesDir)) {
    if (!WEBVIEW2_KEEP_LOCALES.has(locale))
      rmSync(join(localesDir, locale), { recursive: true, force: true });
  }
  for (const item of WEBVIEW2_TRIMMED)
    rmSync(join(extracted, item), { recursive: true, force: true });
  renameSync(extracted, WEBVIEW2_DIR);
  if (!existsSync(join(WEBVIEW2_DIR, "msedge.dll"))) fail("staged WebView2 runtime is incomplete");
  return WEBVIEW2_VERSION;
}

if (!existsSync(join(CLI_DIST, "cli.js")))
  fail("packages/cli/dist/cli.js is missing; run bun run build first");
if (!existsSync(join(CLI_DIST, "studio/index.html")))
  fail("packages/cli/dist/studio is missing; build @hyperframes/studio + @hyperframes/cli first");

const tmpRoot = resolve(ROOT, "apps/desktop/.stage-tmp");
rmSync(tmpRoot, { recursive: true, force: true });
rmSync(RUNTIME_DIR, { recursive: true, force: true });
rmSync(WEBVIEW2_DIR, { recursive: true, force: true });
mkdirSync(tmpRoot, { recursive: true });
mkdirSync(join(RUNTIME_DIR, "app"), { recursive: true });

try {
  const cliVersion = await stageNodeAndCli(tmpRoot);
  const webview2Version = await stageWebView2(tmpRoot);
  writeFileSync(
    join(RUNTIME_DIR, "manifest.json"),
    JSON.stringify(
      {
        node: NODE_VERSION,
        cli: cliVersion,
        webview2: webview2Version,
        commit: process.env.GITHUB_SHA ?? null,
      },
      null,
      2,
    ) + "\n",
  );
  const mb = (dirSize(RUNTIME_DIR) / (1024 * 1024)).toFixed(1);
  const wvMb = (dirSize(WEBVIEW2_DIR) / (1024 * 1024)).toFixed(1);
  console.log(`[desktop] staged runtime: node ${NODE_VERSION}, cli ${cliVersion}, ${mb} MB`);
  console.log(`[desktop] staged WebView2 ${webview2Version}, ${wvMb} MB`);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
