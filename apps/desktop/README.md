# HyperFrames Desktop (community PoC)

A **Tauri v2** desktop shell for the open-source HyperFrames Studio, built entirely
in GitHub Actions (see `.github/workflows/desktop.yml`). Windows x64 first.

## How it works

```
Tauri window (WebView2)
  └─ http://127.0.0.1:<free port>           ← Studio SPA + /api, served by the bundled CLI
       └─ node.exe  (pinned, bundled resource)
            └─ @hyperframes/cli/dist/cli.js preview <project> --no-open --foreground --port <n>
```

- The Rust shell (`src-tauri/src/main.rs`) finds the bundled runtime under Tauri's
  resource directory, picks a free loopback port, scaffolds a blank project once
  (`hyperframes init ... --example blank`), starts `hyperframes preview`, waits for
  HTTP 200 on `/`, then opens a WebView window on that URL.
- On exit the Rust side kills the sidecar's process tree (`taskkill /T /F` on Windows).
- Project folder resolution: `--project <dir>` / first positional arg → `HF_DESKTOP_PROJECT`
  → `%APPDATA%\com.hyperframes.desktop.community\workspace\my-video`.
- Logs: `preview-sidecar.log` in the app log dir (and `%TEMP%\hf-desktop-smoke-*.log` for smoke runs).

## What CI does (`.github/workflows/desktop.yml`)

1. `prereqs` (ubuntu-latest): installs the workspace and builds the platform-independent
   packages (parsers, lint, studio-server, core, inspector) and uploads them as a tar.
2. `build-windows` (windows-latest):
   - installs dependencies, builds `player`, `studio`, `cli`;
   - `scripts/stage-runtime.mjs` downloads the pinned Node (`22.22.3`, checksum-verified),
     `npm pack`s `packages/cli`, and installs the tarball with production dependencies only
     into `src-tauri/runtime/` (git-ignored);
   - `scripts/make-icons.mjs` generates PNG + ICO icons (no dependencies);
   - `npx @tauri-apps/cli@2.13.1 build` builds the release exe and an unsigned NSIS installer
     (`src-tauri/target/release/bundle/nsis/*-setup.exe`);
   - smoke-tests the release binary and the silently installed copy via `--smoke`
     (spawns sidecar → scaffolds temp project → waits for HTTP 200 → exits 0, writes JSON);
   - uploads installer + sha256 + smoke JSON; on `desktop-v*` tags creates a GitHub Release.

Trigger it with **Actions → Desktop app (Windows) → Run workflow**, or push a tag:

```bash
git tag desktop-v0.1.0 && git push origin desktop-v0.1.0
```

The installer is **unsigned**: Windows SmartScreen will warn. Code signing needs a
certificate secret and a signing step.

## Local development

Requires Bun + Node 22 + Rust + the repo built (`bun run build`). Local runs are for
debugging only — release artifacts come from CI.

```powershell
node apps/desktop/scripts/stage-runtime.mjs
node apps/desktop/scripts/make-icons.mjs
cd apps/desktop
npx @tauri-apps/cli@2.13.1 dev        # or: npx @tauri-apps/cli@2.13.1 build
```

`HF_DESKTOP_RUNTIME_DIR` overrides where the Rust shell looks for `node.exe` + `app/`.

## Known limits of this PoC (next steps)

- **Only Windows x64.** macOS (`macos-latest`, universal or arm64/x64) and Linux
  (`ubuntu-22.04`, libwebkit2gtk-4.1, deb/AppImage) need their own staging (Node + CLI per OS)
  and matrix legs.
- **No Chrome / FFmpeg bundled.** The Studio UI works, but rendering needs
  `hyperframes browser ensure` (chrome-headless-shell) and FFmpeg/FFprobe on `PATH` or
  `HYPERFRAMES_FFMPEG_PATH` / `HYPERFRAMES_FFPROBE_PATH`. Bundling or first-run download is
  the next milestone.
- **No updater / signing / notarization.** Tauri updater + minisign keys, Windows
  Authenticode, macOS Developer ID + notarization are not configured.
- **Console subsystem is kept** in release builds so CI logs stay readable; switch to
  `windows_subsystem = "windows"` for all builds once `--smoke-out` covers diagnostics.
- **WebView is WebView2**, not Chrome; preview features that depend on Chromium-only
  APIs/codecs may differ. Rendering still uses chrome-headless-shell through the CLI.
- **Trademark:** product name is "HyperFrames Community" to distinguish it from the
  official commercial Studio app.
