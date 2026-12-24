# HyperFrames Desktop (community PoC)

A **Tauri v2** desktop shell for the open-source HyperFrames Studio, built entirely
in GitHub Actions (see `.github/workflows/desktop.yml`). Windows x64 first.

## How it works

```
Tauri window
  ├─ WebView2 Fixed Version Runtime 159.0.4402.78 (bundled + trimmed, 739 MB)
  │    └─ http://127.0.0.1:<free port>          ← Studio SPA + /api, served by the bundled CLI
  └─ node.exe (pinned 22.22.3, bundled resource)
       └─ @hyperframes/cli/dist/cli.js preview <project> --no-open --foreground --json --port <n>
```

- The Rust shell (`src-tauri/src/main.rs`) finds the bundled runtime under Tauri's
  resource directory, picks a free loopback port, scaffolds a blank project once
  (`hyperframes init ... --example blank`), starts `hyperframes preview`, reads the
  `studioUrl` (with `hf_key`) from the lifecycle JSON, waits for HTTP 200 on it, then
  opens a WebView window on that URL.
- `bundle.windows.webviewInstallMode` is `{ "type": "fixedRuntime", "path": "webview2" }`.
  Tauri copies `src-tauri/webview2` next to the executable and sets
  `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` before creating the WebView, so the app does
  **not** use the system WebView2 runtime. This matters: Studio's theme is built on
  `light-dark()` / `oklch()` / `color-mix()`, which need Chromium 123+; an outdated
  system runtime (e.g. 110) renders the UI with transparent backgrounds. The fixed
  runtime is trimmed of DRM/PDF/Copilot/ML extras and non-EN/ZH locales.
- On exit the Rust side kills the sidecar's process tree (`taskkill /T /F` on Windows).
  On Windows the sidecar is also placed in a Job Object with `KILL_ON_JOB_CLOSE`, so it
  cannot outlive the app even if the app is crashed or killed from Task Manager.
- Upgrades: the NSIS `NSIS_HOOK_PREINSTALL` hook (`src-tauri/windows/hooks.nsh`) closes a
  running `hyperframes-desktop.exe` and any `runtime\node.exe` sidecar of this app before
  files are copied, so the installer does not stop on a locked `runtime\node.exe`.
- Project folder resolution: `--project <dir>` / first positional arg → `HF_DESKTOP_PROJECT`
  → `%APPDATA%\com.hyperframes.desktop.community\workspace\my-video`.
- Logs: `preview-sidecar.log` in the app log dir (and `%TEMP%\hf-desktop-smoke-*.log` for smoke runs).
- Overrides for local debugging: `HF_DESKTOP_RUNTIME_DIR`, `HF_DESKTOP_WEBVIEW2_DIR`.

## What CI does (`.github/workflows/desktop.yml`)

1. `prereqs` (ubuntu-latest): installs the workspace and builds the platform-independent
   packages (parsers, lint, studio-server, core, inspector) and uploads them as a tar.
2. `build-windows` (windows-latest):
   - installs dependencies, builds `player`, `studio`, `cli`;
   - `scripts/stage-runtime.mjs` downloads the pinned Node (`22.22.3`, checksum-verified),
     `npm pack`s `packages/cli` and installs the tarball with production dependencies only
     into `src-tauri/runtime/`; it also downloads the pinned WebView2 Fixed Version cab
     (`159.0.4402.78 x64`, checksum-verified), expands it with `expand.exe`, trims it and
     places it in `src-tauri/webview2/` (both git-ignored);
   - `scripts/make-icons.mjs` generates PNG + ICO icons (no dependencies);
   - `npx @tauri-apps/cli@2.13.1 build` builds the release exe and an unsigned NSIS installer
     (`src-tauri/target/release/bundle/nsis/*-setup.exe`, roughly 200+ MB because of the
     bundled WebView2 runtime);
   - smoke-tests the release binary and the silently installed copy via `--smoke`
     (checks the bundled runtime and WebView2 files exist, spawns sidecar → scaffolds temp
     project → waits for HTTP 200 → exits 0, writes JSON with `runtime` and `webview2` paths);
   - uploads installer + sha256 + smoke JSON; on `desktop-v*` tags creates a GitHub Release.
   - the installer's PREINSTALL hook stops a running app + sidecar first, so installing over
     an open older version replaces files cleanly.

Trigger it with **Actions → Desktop app (Windows) → Run workflow**, or push a tag:

```bash
git tag desktop-v0.2.1 && git push origin desktop-v0.2.1
```

The installer is **unsigned**: Windows SmartScreen will warn. Code signing needs a
certificate secret and a signing step.

## Local development

Requires Bun + Node 22 + Rust + the repo built (`bun run build`). Local runs are for
debugging only — release artifacts come from CI.

```powershell
node apps/desktop/scripts/stage-runtime.mjs   # stages runtime/ and webview2/
node apps/desktop/scripts/make-icons.mjs
cd apps/desktop
npx @tauri-apps/cli@2.13.1 dev        # or: npx @tauri-apps/cli@2.13.1 build
```

## Known limits of this PoC (next steps)

- **Only Windows x64.** macOS (`macos-latest`, universal or arm64/x64) and Linux
  (`ubuntu-22.04`, libwebkit2gtk-4.1, deb/AppImage) need their own staging (Node + CLI
  per OS) and matrix legs; WebKitGTK on Linux would likewise need a recent engine for
  the oklch/light-dark theme.
- **Installer is large** (~200+ MB): Node 193 MB + WebView2 739 MB raw staged, compressed
  by NSIS. A delta updater or bootstrapped-download strategy would shrink downloads.
- **No Chrome / FFmpeg bundled.** The Studio UI works, but rendering needs
  `hyperframes browser ensure` (chrome-headless-shell) and FFmpeg/FFprobe on `PATH` or
  `HYPERFRAMES_FFMPEG_PATH` / `HYPERFRAMES_FFPROBE_PATH`. Bundling or first-run download is
  the next milestone.
- **No updater / signing / notarization.** Tauri updater + minisign keys, Windows
  Authenticode, macOS Developer ID + notarization are not configured.
- **Console subsystem is kept** in release builds so CI logs stay readable; switch to
  `windows_subsystem = "windows"` for all builds once `--smoke-out` covers diagnostics.
- **Trademark:** product name is "HyperFrames Community" to distinguish it from the
  official commercial Studio app.
