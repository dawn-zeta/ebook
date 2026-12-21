#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent};

const DEFAULT_PORT: u16 = 8787;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct ManagedHost {
    child: Child,
    stdin: Option<ChildStdin>,
}

#[derive(Default)]
struct HostState {
    host: Mutex<Option<ManagedHost>>,
}

struct Layout {
    node: PathBuf,
    host_entry: PathBuf,
    cwd: PathBuf,
    web_dir: Option<PathBuf>,
    data_dir: Option<PathBuf>,
    download_dir: Option<PathBuf>,
    seed_dir: Option<PathBuf>,
    log_path: PathBuf,
}

// Tauri 的 current_exe() 返回 canonicalize 后的 \\?\ 扩展路径，Node 无法解析，需要还原为普通路径
#[cfg(windows)]
fn simplify_path(path: PathBuf) -> PathBuf {
    if let Some(text) = path.to_str() {
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

#[cfg(not(windows))]
fn simplify_path(path: PathBuf) -> PathBuf {
    path
}

#[cfg(not(debug_assertions))]
fn collect_rel_files(root: &Path, base: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let ty = entry.file_type()?;
        let path = entry.path();
        if ty.is_dir() {
            collect_rel_files(&path, base, out)?;
        } else if ty.is_file() {
            if let Ok(rel) = path.strip_prefix(base) {
                out.push(rel.to_path_buf());
            }
        }
    }
    Ok(())
}

#[cfg(not(debug_assertions))]
fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(not(debug_assertions))]
fn hash_file(path: &Path) -> Option<String> {
    fs::read(path).ok().map(|bytes| format!("{:016x}", fnv1a64(&bytes)))
}

// 同步内置书源种子：
// - 首次同步（新安装或从旧版升级）整体复制种子，保证内置书源更新到位；
// - 之后记录每个种子文件上次同步时的内容哈希：用户未改动过的文件随新版本种子自动更新，
//   用户编辑/替换过的文件不覆盖，用户主动删除的书源也不复活（可在应用内「恢复内置书源」找回）。
#[cfg(not(debug_assertions))]
fn seed_missing_files(seed_root: &Path, data_dir: &Path) -> std::io::Result<()> {
    use std::collections::BTreeMap;

    let manifest_path = data_dir.join(".seed-manifest.json");
    let first_sync = !manifest_path.exists();
    let mut seeded: BTreeMap<String, String> = match fs::read(&manifest_path) {
        Ok(bytes) => match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(serde_json::Value::Object(map)) => map
                .into_iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string())))
                .collect(),
            Ok(serde_json::Value::Array(arr)) => arr
                .into_iter()
                .filter_map(|v| v.as_str().map(|s| (s.to_string(), String::new())))
                .collect(),
            _ => BTreeMap::new(),
        },
        Err(_) => BTreeMap::new(),
    };

    for sub in ["plugins", "rules", "portals"] {
        let seed = seed_root.join(sub);
        if !seed.is_dir() {
            continue;
        }
        let mut files = Vec::new();
        collect_rel_files(&seed, &seed, &mut files)?;
        files.sort();
        for rel in files {
            let key = format!("{}/{}", sub, rel.to_string_lossy().replace('\\', "/"));
            let seed_file = seed.join(&rel);
            let Some(seed_hash) = hash_file(&seed_file) else {
                continue;
            };
            let target = data_dir.join(sub).join(&rel);
            let target_hash = hash_file(&target);

            if first_sync {
                if target_hash.as_deref() != Some(seed_hash.as_str()) {
                    if let Some(parent) = target.parent() {
                        fs::create_dir_all(parent)?;
                    }
                    fs::copy(&seed_file, &target)?;
                }
                seeded.insert(key, seed_hash);
                continue;
            }

            match seeded.get(&key).cloned() {
                None => {
                    if target_hash.is_none() {
                        if let Some(parent) = target.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        fs::copy(&seed_file, &target)?;
                    }
                    seeded.insert(key, seed_hash);
                }
                Some(stored) => {
                    let Some(current_target_hash) = target_hash else {
                        // 用户主动删除了这个内置书源，不自动复活
                        continue;
                    };
                    if current_target_hash == seed_hash {
                        if stored != seed_hash {
                            seeded.insert(key, seed_hash);
                        }
                    } else if !stored.is_empty() && current_target_hash == stored {
                        // 用户未改动过该文件，且新版本种子有更新
                        if let Some(parent) = target.parent() {
                            fs::create_dir_all(parent)?;
                        }
                        fs::copy(&seed_file, &target)?;
                        seeded.insert(key, seed_hash);
                    }
                    // 否则用户编辑/替换过该文件，保留用户版本
                }
            }
        }
    }

    if let Ok(text) = serde_json::to_string_pretty(&seeded) {
        let _ = fs::write(&manifest_path, text);
    }
    Ok(())
}

#[cfg(not(debug_assertions))]
fn find_resources_root(resource_dir: &Path) -> Option<PathBuf> {
    let candidates = [resource_dir.join("resources"), resource_dir.to_path_buf()];
    for candidate in candidates {
        let node = candidate.join("node").join("node.exe");
        let host = candidate
            .join("app")
            .join("packages")
            .join("host")
            .join("src")
            .join("index.ts");
        if node.is_file() && host.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(debug_assertions)]
fn prepare_layout(_app: &tauri::App) -> Result<Layout, String> {
    // 开发模式直接复用仓库里的宿主源码、系统 Node 与仓库数据目录
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..");
    let repo = simplify_path(repo.canonicalize().unwrap_or(repo));
    let data_dir = repo.join("data");
    fs::create_dir_all(&data_dir).map_err(|e| format!("创建数据目录失败：{e}"))?;
    Ok(Layout {
        node: PathBuf::from("node"),
        host_entry: repo.join("packages").join("host").join("src").join("index.ts"),
        cwd: repo.clone(),
        web_dir: None,
        data_dir: None,
        download_dir: None,
        seed_dir: None,
        log_path: data_dir.join("ebook-desktop.log"),
    })
}

#[cfg(not(debug_assertions))]
fn prepare_layout(app: &tauri::App) -> Result<Layout, String> {
    let resource_dir = simplify_path(
        app.path()
            .resource_dir()
            .map_err(|e| format!("无法定位资源目录：{e}"))?,
    );
    let res_root = find_resources_root(&resource_dir).ok_or_else(|| {
        format!(
            "未找到随包资源目录（{}），请重新执行桌面打包脚本",
            resource_dir.display()
        )
    })?;

    let local_base = simplify_path(
        app.path()
            .app_local_data_dir()
            .map_err(|e| format!("无法定位应用数据目录：{e}"))?,
    );
    let data_dir = local_base.join("data");
    let log_dir = local_base.join("logs");
    fs::create_dir_all(&data_dir).map_err(|e| format!("创建应用数据目录失败：{e}"))?;
    fs::create_dir_all(&log_dir).map_err(|e| format!("创建日志目录失败：{e}"))?;

    let seed_dir = res_root.join("seed");
    seed_missing_files(&seed_dir, &data_dir).map_err(|e| format!("初始化内置书源失败：{e}"))?;

    let download_dir = simplify_path(
        app.path()
            .download_dir()
            .map(|dir| dir.join("EBook"))
            .unwrap_or_else(|_| local_base.join("downloads")),
    );
    fs::create_dir_all(&download_dir).map_err(|e| format!("创建下载目录失败：{e}"))?;

    Ok(Layout {
        node: res_root.join("node").join("node.exe"),
        host_entry: res_root
            .join("app")
            .join("packages")
            .join("host")
            .join("src")
            .join("index.ts"),
        cwd: res_root.join("app"),
        web_dir: Some(res_root.join("web")),
        data_dir: Some(data_dir),
        download_dir: Some(download_dir),
        seed_dir: Some(seed_dir),
        log_path: log_dir.join("host.log"),
    })
}

fn health_is_ebook(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(400)) {
        Ok(stream) => stream,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > 16384 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&buf).contains("\"app\":\"ebook\"")
}

fn port_in_use(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

fn choose_port() -> Result<(u16, bool), String> {
    if let Ok(raw) = std::env::var("EBOOK_PORT") {
        if let Ok(port) = raw.trim().parse::<u16>() {
            if health_is_ebook(port) {
                return Ok((port, false));
            }
            if !port_in_use(port) {
                return Ok((port, true));
            }
            return Err(format!("端口 {port} 已被其他程序占用，请设置 EBOOK_PORT 指定其他端口"));
        }
    }
    if health_is_ebook(DEFAULT_PORT) {
        return Ok((DEFAULT_PORT, false));
    }
    if !port_in_use(DEFAULT_PORT) {
        return Ok((DEFAULT_PORT, true));
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("无法分配本地端口：{e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    drop(listener);
    Ok((port, true))
}

fn read_log_tail(path: &Path) -> String {
    let Ok(bytes) = fs::read(path) else {
        return String::new();
    };
    let start = bytes.len().saturating_sub(1200);
    let text = String::from_utf8_lossy(&bytes[start..]);
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let tail = lines[lines.len().saturating_sub(3)..].join("\n");
    if tail.is_empty() {
        String::new()
    } else {
        format!("最近日志：\n{tail}")
    }
}

fn spawn_host(layout: &Layout, port: u16, state: &HostState) -> Result<String, String> {
    let log = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&layout.log_path)
        .map_err(|e| format!("打开日志文件失败：{e}"))?;
    let log_err = log.try_clone().map_err(|e| e.to_string())?;

    let mut cmd = Command::new(&layout.node);
    cmd.arg(&layout.host_entry)
        .current_dir(&layout.cwd)
        .env("EBOOK_HOST", "127.0.0.1")
        .env("EBOOK_PORT", port.to_string())
        .env("EBOOK_PARENT_PIPE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    if let Some(web) = &layout.web_dir {
        cmd.env("EBOOK_WEB_DIST", web);
    }
    if let Some(data) = &layout.data_dir {
        cmd.env("EBOOK_DATA_DIR", data);
    }
    if let Some(download) = &layout.download_dir {
        cmd.env("EBOOK_DOWNLOAD_DIR", download);
    }
    if let Some(seed) = &layout.seed_dir {
        cmd.env("EBOOK_SEED_DIR", seed);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动宿主进程失败（{}）：{e}", layout.node.display()))?;
    let stdin = child.stdin.take();
    let base_url = format!("http://127.0.0.1:{port}");
    let deadline = Instant::now() + Duration::from_secs(45);
    loop {
        if health_is_ebook(port) {
            *state.host.lock().unwrap() = Some(ManagedHost { child, stdin });
            return Ok(base_url);
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                let tail = read_log_tail(&layout.log_path);
                return Err(format!("宿主进程提前退出（{status}）。{tail}"));
            }
            Ok(None) => {}
            Err(e) => {
                let _ = child.kill();
                return Err(format!("检查宿主进程状态失败：{e}"));
            }
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let tail = read_log_tail(&layout.log_path);
            return Err(format!("等待宿主启动超时（45 秒）。{tail}"));
        }
        thread::sleep(Duration::from_millis(150));
    }
}

fn show_error(handle: &AppHandle, msg: &str) {
    if let Some(win) = handle.get_webview_window("main") {
        let _ = win.set_title("EBook · 启动失败");
        let text = format!("EBook 启动失败：{msg}");
        if let Ok(js_text) = serde_json::to_string(&text) {
            let script = format!(
                "(() => {{ const el = document.getElementById('status'); if (el) {{ el.textContent = {js_text}; el.classList.add('error'); }} }})()"
            );
            let _ = win.eval(&script);
        }
    }
}

fn start_in_background(app: &tauri::App) {
    let handle = app.handle().clone();
    let layout = match prepare_layout(app) {
        Ok(layout) => layout,
        Err(msg) => {
            show_error(&handle, &msg);
            return;
        }
    };
    thread::spawn(move || {
        let result = choose_port().and_then(|(port, need_spawn)| {
            if need_spawn {
                let state = handle.state::<HostState>();
                spawn_host(&layout, port, &state)
            } else {
                Ok(format!("http://127.0.0.1:{port}"))
            }
        });
        match result {
            Ok(base_url) => {
                if let Some(win) = handle.get_webview_window("main") {
                    match base_url.parse::<tauri::Url>() {
                        Ok(url) => {
                            let _ = win.navigate(url);
                        }
                        Err(e) => show_error(&handle, &format!("地址无效：{e}")),
                    }
                }
            }
            Err(msg) => show_error(&handle, &msg),
        }
    });
}

fn shutdown_host(handle: &AppHandle) {
    let state = handle.state::<HostState>();
    let managed = { state.host.lock().unwrap().take() };
    let Some(ManagedHost { mut child, stdin }) = managed else {
        return;
    };
    // 关闭 stdin 管道，通知宿主优雅退出
    drop(stdin);
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(_) => {
                let _ = child.kill();
                return;
            }
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .manage(HostState::default())
        .setup(|app| {
            start_in_background(app);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("构建 EBook 桌面窗口失败");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => shutdown_host(app_handle),
        _ => {}
    });
}
