#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const APP_TITLE: &str = "HyperFrames Studio (Community)";
const CLI_DIST_REL: &str = "app/node_modules/@hyperframes/cli/dist/cli.js";
const READY_TIMEOUT: Duration = Duration::from_secs(120);
const READY_POLL: Duration = Duration::from_millis(300);

/// Windows Job Object that kills the sidecar when the app process dies, even on a
/// crash or Task Manager kill (where the normal exit cleanup never runs).
#[cfg(windows)]
struct KillOnCloseJob(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
unsafe impl Send for KillOnCloseJob {}
#[cfg(windows)]
unsafe impl Sync for KillOnCloseJob {}

#[cfg(windows)]
impl Drop for KillOnCloseJob {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        if !self.0.is_null() {
            unsafe { CloseHandle(self.0) };
        }
    }
}

#[cfg(windows)]
impl KillOnCloseJob {
    fn attach(child: &Child) -> Option<Self> {
        use std::ffi::c_void;
        use std::mem::{size_of, zeroed};
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return None;
            }
            let job = KillOnCloseJob(handle);
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let configured = SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if configured == 0 {
                return None;
            }
            let assigned = AssignProcessToJobObject(job.0, child.as_raw_handle() as _);
            if assigned == 0 {
                return None;
            }
            Some(job)
        }
    }
}

struct SidecarState {
    child: Mutex<Option<Child>>,
    #[cfg(windows)]
    _job: Option<KillOnCloseJob>,
}

impl SidecarState {
    fn stop(&self) {
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                kill_tree(&mut child);
            }
        }
    }
}

impl Drop for SidecarState {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Default)]
struct DesktopArgs {
    smoke: bool,
    smoke_out: Option<PathBuf>,
    project: Option<PathBuf>,
}

fn parse_args() -> DesktopArgs {
    let mut parsed = DesktopArgs::default();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--smoke" => parsed.smoke = true,
            "--smoke-out" => parsed.smoke_out = args.next().map(PathBuf::from),
            "--project" => parsed.project = args.next().map(PathBuf::from),
            other if other.starts_with("--") => {}
            other if parsed.project.is_none() => parsed.project = Some(PathBuf::from(other)),
            _ => {}
        }
    }
    parsed
}

fn hide_console(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        _cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

fn kill_tree(child: &mut Child) {
    let pid = child.id();
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        hide_console(&mut cmd);
        let _ = cmd.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn node_bin_name() -> &'static str {
    if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }
}

fn runtime_bin(runtime_dir: &Path) -> PathBuf {
    runtime_dir.join(node_bin_name())
}

fn runtime_candidates(app: &tauri::AppHandle) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = std::env::var("HF_DESKTOP_RUNTIME_DIR") {
        if !dir.trim().is_empty() {
            candidates.push(PathBuf::from(dir));
        }
    }
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join("runtime"));
        candidates.push(dir.join("_up_/runtime"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("runtime"));
            candidates.push(dir.join("_up_/runtime"));
            candidates.push(dir.join("resources/runtime"));
        }
    }
    candidates
}

/// Tauri's resource_dir() returns a \\?\-prefixed verbatim path on Windows, which
/// Node rejects when it is passed as a script argument (it lstat's the drive).
fn plain_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(raw) = path.to_str() {
        if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

fn find_runtime(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let candidates = runtime_candidates(app);
    for dir in &candidates {
        if runtime_bin(dir).is_file() && dir.join(CLI_DIST_REL).is_file() {
            return Ok(plain_path(dir.clone()));
        }
    }
    let checked: Vec<String> = candidates.iter().map(|dir| dir.display().to_string()).collect();
    Err(format!(
        "bundled runtime not found (looked for {} and {} in: {})",
        node_bin_name(),
        CLI_DIST_REL,
        checked.join("; ")
    ))
}

/// Directory of the WebView2 fixed runtime bundled with the app (Tauri sets
/// WEBVIEW2_BROWSER_EXECUTABLE_FOLDER from `webviewInstallMode: fixedRuntime`).
fn fixed_webview2_dir(app: &tauri::AppHandle) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = std::env::var("HF_DESKTOP_WEBVIEW2_DIR") {
        if !dir.trim().is_empty() {
            candidates.push(PathBuf::from(dir));
        }
    }
    if let Ok(dir) = std::env::var("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER") {
        if !dir.trim().is_empty() {
            candidates.push(PathBuf::from(dir));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("webview2"));
            candidates.push(dir.join("resources/webview2"));
        }
    }
    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join("webview2"));
        candidates.push(dir.join("_up_/webview2"));
    }
    for dir in candidates {
        if dir.join("msedgewebview2.exe").is_file() && dir.join("msedge.dll").is_file() {
            return Some(plain_path(dir));
        }
    }
    None
}

fn resolve_project(app: &tauri::AppHandle, explicit: Option<PathBuf>) -> Result<PathBuf, String> {
    if let Some(project) = explicit {
        return Ok(project);
    }
    if let Ok(project) = std::env::var("HF_DESKTOP_PROJECT") {
        if !project.trim().is_empty() {
            return Ok(PathBuf::from(project));
        }
    }
    let base = app
        .path()
        .app_data_dir()
        .map_err(|err| format!("cannot resolve the app data directory: {err}"))?;
    Ok(base.join("workspace").join("my-video"))
}

fn ensure_project(runtime_dir: &Path, project: &Path) -> Result<(), String> {
    if project.join("index.html").is_file() {
        return Ok(());
    }
    let Some(parent) = project.parent() else {
        return Err(format!("project path has no parent folder: {}", project.display()));
    };
    let Some(name) = project.file_name().and_then(|name| name.to_str()) else {
        return Err(format!("invalid project folder name: {}", project.display()));
    };
    fs::create_dir_all(parent).map_err(|err| format!("cannot create {}: {err}", parent.display()))?;
    if project.exists() {
        let mut entries = fs::read_dir(project).map_err(|err| format!("cannot read {}: {err}", project.display()))?;
        if entries.next().is_some() {
            return Err(format!(
                "{} already exists and is not a HyperFrames project (no index.html)",
                project.display()
            ));
        }
    }
    let mut cmd = Command::new(runtime_bin(runtime_dir));
    cmd.arg(runtime_dir.join(CLI_DIST_REL))
        .args(["init", name, "--example", "blank", "--non-interactive", "--skip-skills"])
        .current_dir(parent)
        .env("HYPERFRAMES_SKIP_SKILLS", "1")
        .env("HYPERFRAMES_NO_TELEMETRY", "1")
        .stdin(Stdio::null());
    hide_console(&mut cmd);
    let output = cmd
        .output()
        .map_err(|err| format!("failed to run the bundled CLI init: {err}"))?;
    if !output.status.success() {
        return Err(format!(
            "project init failed ({}) for {}:\n{}\n{}",
            output.status,
            project.display(),
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    if !project.join("index.html").is_file() {
        return Err(format!("init finished but {} has no index.html", project.display()));
    }
    Ok(())
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").map_err(|err| format!("cannot bind a loopback port: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("cannot read the loopback address: {err}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn spawn_preview(runtime_dir: &Path, project: &Path, log_path: &Path, port: u16) -> Result<Child, String> {
    let log = File::create(log_path).map_err(|err| format!("cannot create {}: {err}", log_path.display()))?;
    let log_err = log
        .try_clone()
        .map_err(|err| format!("cannot open {} twice: {err}", log_path.display()))?;
    let mut cmd = Command::new(runtime_bin(runtime_dir));
    cmd.arg(runtime_dir.join(CLI_DIST_REL))
        .args([
            "preview",
            &project.to_string_lossy(),
            "--no-open",
            "--foreground",
            "--json",
            "--port",
            &port.to_string(),
        ])
        .env("HYPERFRAMES_SKIP_SKILLS", "1")
        .env("HYPERFRAMES_NO_TELEMETRY", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    hide_console(&mut cmd);
    cmd.spawn()
        .map_err(|err| format!("failed to start the preview sidecar: {err}"))
}

/// The CLI's `preview --json` lifecycle payload (see previewLifecycleOutput.ts).
struct PreviewInfo {
    studio_url: String,
    server_url: String,
}

fn read_preview_info(log_path: &Path) -> Result<Option<PreviewInfo>, String> {
    let Ok(content) = fs::read_to_string(log_path) else {
        return Ok(None);
    };
    for line in content.lines() {
        let line = line.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let ok = value.get("ok").and_then(serde_json::Value::as_bool);
        if ok == Some(false) {
            let message = value
                .pointer("/error/message")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("unknown preview error");
            return Err(format!("preview reported a failure: {message}"));
        }
        let Some(result) = value.get("result") else {
            continue;
        };
        let studio_url = result.get("studioUrl").and_then(serde_json::Value::as_str);
        let server_url = result.get("serverUrl").and_then(serde_json::Value::as_str);
        if let (Some(studio_url), Some(server_url)) = (studio_url, server_url) {
            return Ok(Some(PreviewInfo {
                studio_url: studio_url.to_string(),
                server_url: server_url.to_string(),
            }));
        }
    }
    Ok(None)
}

fn request_target(studio_url: &str) -> Option<String> {
    let parsed = Url::parse(studio_url).ok()?;
    let mut target = parsed.path().to_string();
    if let Some(query) = parsed.query() {
        target.push('?');
        target.push_str(query);
    }
    Some(target)
}

fn http_ok(port: u16, target: &str) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let request = format!(
        "GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAccept: text/html\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 128];
    match stream.read(&mut buf) {
        Ok(n) if n > 0 => {
            let head = String::from_utf8_lossy(&buf[..n]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
}

fn log_tail(log_path: &Path) -> String {
    let Ok(content) = fs::read_to_string(log_path) else {
        return String::from("(no log)");
    };
    let mut start = content.len().saturating_sub(2000);
    while start > 0 && !content.is_char_boundary(start) {
        start -= 1;
    }
    content[start..].to_string()
}

fn wait_for_ready(child: &mut Child, log_path: &Path) -> Result<PreviewInfo, String> {
    let deadline = Instant::now() + READY_TIMEOUT;
    let mut info: Option<PreviewInfo> = None;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "preview sidecar exited before it was ready ({status}). Log {}:\n{}",
                log_path.display(),
                log_tail(log_path)
            ));
        }
        if info.is_none() {
            info = read_preview_info(log_path)?;
        }
        if let Some(preview) = info.as_ref() {
            let port = Url::parse(&preview.server_url)
                .ok()
                .and_then(|url| url.port())
                .unwrap_or(0);
            if let Some(target) = request_target(&preview.studio_url) {
                if http_ok(port, &target) {
                    return Ok(PreviewInfo {
                        studio_url: preview.studio_url.clone(),
                        server_url: preview.server_url.clone(),
                    });
                }
            }
        }
        if Instant::now() >= deadline {
            kill_tree(child);
            return Err(format!(
                "preview sidecar was not ready after {}s. Log {}:\n{}",
                READY_TIMEOUT.as_secs(),
                log_path.display(),
                log_tail(log_path)
            ));
        }
        std::thread::sleep(READY_POLL);
    }
}

fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 16);
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn run_smoke(app: &tauri::AppHandle, args: &DesktopArgs, runtime_dir: &Path) -> ! {
    let project = std::env::temp_dir().join(format!("hf-desktop-smoke-{}", std::process::id()));
    let _ = fs::remove_dir_all(&project);
    let log_path = std::env::temp_dir().join(format!("hf-desktop-smoke-{}.log", std::process::id()));
    let webview2_dir = fixed_webview2_dir(app);
    let outcome: Result<String, String> = (|| {
        if webview2_dir.is_none() {
            return Err(
                "bundled WebView2 runtime not found (expected webview2/msedgewebview2.exe next to the executable)"
                    .to_string(),
            );
        }
        ensure_project(runtime_dir, &project)?;
        let port = free_port()?;
        let mut child = spawn_preview(runtime_dir, &project, &log_path, port)?;
        let ready = wait_for_ready(&mut child, &log_path);
        kill_tree(&mut child);
        let info = ready?;
        Ok(info.studio_url)
    })();
    let _ = fs::remove_dir_all(&project);
    let (ok, detail) = match &outcome {
        Ok(url) => (true, url.clone()),
        Err(message) => (false, message.clone()),
    };
    let webview2 = webview2_dir
        .as_ref()
        .map(|dir| json_escape(&dir.display().to_string()))
        .unwrap_or_default();
    let payload = format!(
        "{{\"ok\":{ok},\"detail\":\"{}\",\"runtime\":\"{}\",\"webview2\":\"{}\"}}\n",
        json_escape(&detail),
        json_escape(&runtime_dir.display().to_string()),
        webview2
    );
    if let Some(out) = &args.smoke_out {
        let _ = fs::write(out, payload);
    }
    std::process::exit(if ok { 0 } else { 1 });
}

fn main() {
    tauri::Builder::default()
        .setup(move |app| {
            let args = parse_args();
            let handle = app.handle().clone();
            let runtime_dir = find_runtime(&handle).map_err(std::io::Error::other)?;
            if args.smoke {
                run_smoke(&handle, &args, &runtime_dir);
            }
            if fixed_webview2_dir(&handle).is_none() {
                return Err(std::io::Error::other(
                    "bundled WebView2 runtime not found (expected webview2/msedgewebview2.exe next to the executable)",
                )
                .into());
            }
            let project = resolve_project(&handle, args.project.clone()).map_err(std::io::Error::other)?;
            ensure_project(&runtime_dir, &project).map_err(std::io::Error::other)?;
            let log_dir = handle
                .path()
                .app_log_dir()
                .unwrap_or_else(|_| std::env::temp_dir());
            let _ = fs::create_dir_all(&log_dir);
            let log_path = log_dir.join("preview-sidecar.log");
            let port = free_port().map_err(std::io::Error::other)?;
            let mut child = spawn_preview(&runtime_dir, &project, &log_path, port).map_err(std::io::Error::other)?;
            #[cfg(windows)]
            let job = KillOnCloseJob::attach(&child);
            let preview = wait_for_ready(&mut child, &log_path).map_err(std::io::Error::other)?;
            app.manage(SidecarState {
                child: Mutex::new(Some(child)),
                #[cfg(windows)]
                _job: job,
            });
            let parsed: Url = preview
                .studio_url
                .parse()
                .map_err(|err| std::io::Error::other(format!("invalid studio url {}: {err}", preview.studio_url)))?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(parsed))
                .title(APP_TITLE)
                .inner_size(1440.0, 900.0)
                .min_inner_size(1024.0, 640.0)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the HyperFrames desktop app")
        .run(|app_handle, event| {
            if let RunEvent::Exit = event {
                if let Some(state) = app_handle.try_state::<SidecarState>() {
                    state.stop();
                }
            }
        });
}
