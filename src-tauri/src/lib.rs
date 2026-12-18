//! MD Reader 后端主模块。
//!
//! 职责：
//! - 应用装配（插件注册、单实例、窗口可见性保证、macOS odoc 事件处理）
//! - 文件系统命令：目录扫描 / 递归监听 / 全局搜索 / 打开文件
//! - Windows 文件关联注册（HKCU 注册表，绿色版补齐 MSI 安装器的注册能力）
//! - pandoc 导出（HTML/DOCX）；PDF 导出在 `pdf_export` 子模块
//!
//! 维护约定（踩过的坑，详见仓库 AGENTS.md）：
//! - `#[tauri::command]` 函数必须保持私有，标 `pub` 会触发 `__cmd__<name>`
//!   宏重导入冲突（E0255）；
//! - Cargo.toml 的 `crate-type` 只能是 `["rlib"]`；
//! - Windows 上启动外部进程一律加 CREATE_NO_WINDOW 防 cmd 黑窗。

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

use notify_debouncer_mini::notify::RecursiveMode;
use notify_debouncer_mini::{new_debouncer, DebounceEventResult, Debouncer};
use serde::Serialize;
use tauri::Manager;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_store::StoreExt;

mod pdf_export;
mod pdf_utils;

use pdf_utils::{strip_windows_extended_prefix, unique_temp_stamp, TempFileGuard};

/// 与前端 `useTheme.ts` / `useReadingSettings.ts` 共用的 plugin-store 文件名，
/// 改名会导致用户已有设置全部丢失。
const STORAGE_FILE: &str = "settings.json";
/// 主题键。前端写、setup() 读，两端必须一致。
const THEME_STORAGE_KEY: &str = "md-reader-theme";

/// 给窗口框架（标题栏/边框）应用 Windows Mica 材质，随亮暗主题切换。
#[cfg(target_os = "windows")]
fn apply_windows_frame_theme(window: &tauri::WebviewWindow, is_dark: bool) {
    let _ = window_vibrancy::apply_mica(window, Some(is_dark));
}

#[cfg(not(target_os = "windows"))]
fn apply_windows_frame_theme(_window: &tauri::WebviewWindow, _is_dark: bool) {}

/// #32 guard: the main window is created hidden (tauri.conf `visible: false`) and
/// the window-state plugin is normally what shows it during state restore. If
/// that restore errors midway (the plugin swallows the error) the process keeps
/// running with no visible window: double-clicking the exe then does nothing and
/// the exe file stays locked. Make showing the window deterministic instead.
fn ensure_window_visible(window: &tauri::WebviewWindow) {
    // A window restored onto a monitor that no longer exists is "visible" but
    // undetectable for the user; pull it back on-screen first.
    if window.current_monitor().map(|m| m.is_none()).unwrap_or(false) {
        let _ = window.center();
    }
    if !matches!(window.is_visible(), Ok(true)) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

/// 从命令行参数中提取要打开的 Markdown 文件路径。
///
/// 首次启动（setup 里）和单实例回调（第二次双击带文件启动）都走这里。
/// 跳过 `--` 开头的选项参数，取第一个存在且扩展名匹配的文件；能 canonicalize
/// 就返回绝对路径（顺手剥掉 Windows `\\?\` 前缀），失败则原样返回。
fn extract_md_path_from_args(argv: &[String]) -> Option<String> {
    for arg in argv.iter().skip(1) {
        if arg.starts_with("--") {
            continue;
        }
        let p = std::path::Path::new(arg);
        // 白名单与 is_markdown_file / is_html_file / is_code_file 保持一致（避免 canonicalize 无谓开销）。
        if p.is_file() && (is_markdown_file(p) || is_html_file(p) || is_code_file(p)) {
            if let Ok(abs) = std::fs::canonicalize(p) {
                return Some(strip_windows_extended_prefix(
                    abs.to_string_lossy().to_string(),
                ));
            }
            return Some(arg.clone());
        }
    }
    None
}

use tauri::{Emitter, State};
use walkdir::WalkDir;

/// 目录扫描结果条目，前端文件树/打开面板直接消费。
#[derive(Debug, Serialize, Clone)]
pub struct MdFile {
    pub path: String,
    pub name: String,
    pub rel_path: String,
    pub size: u64,
    pub modified_ms: i64,
    pub file_type: String,
}

/// 全局唯一的文件监听器状态：同一时刻一个 debouncer，可同时监听
/// 一个根目录（递归）与若干单独打开的文件（非递归）。切换目标时旧的
/// debouncer 被 Drop（置 None）以释放句柄。
#[derive(Default)]
pub struct WatcherState {
    inner: Mutex<Option<Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>>>,
    current_root: Mutex<Option<PathBuf>>,
}

/// Files delivered via the macOS Open-Document Apple Event (Finder double-click,
/// "Open With"). They arrive as RunEvent::Opened, never through argv, so neither
/// the startup arg scan nor the single-instance callback can see them. Paths are
/// queued here until the frontend drains them on mount (the frontend may not be
/// loaded yet when the first open arrives).
#[derive(Default)]
pub struct OpenedFilesState(Mutex<Vec<String>>);

/// 扩展名白名单判断。md / markdown / mdx / txt 均按 Markdown 渲染。
fn is_markdown_file(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("md") | Some("markdown") | Some("mdx") | Some("txt")
    )
}

/// HTML 源码文件白名单判断。
fn is_html_file(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("html") | Some("htm")
    )
}

/// 只读代码/配置文件白名单判断（应用内以只读语法高亮视图打开，不执行、不自动修改）。
fn is_code_file(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("lua")
            | Some("py")
            | Some("json")
            | Some("yaml")
            | Some("yml")
            | Some("xml")
            | Some("ini")
            | Some("csv")
    )
}

/// 常见图片文件白名单判断（点击时调用系统默认看图器打开）。
fn is_image_file(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase())
            .as_deref(),
        Some("png")
            | Some("jpg")
            | Some("jpeg")
            | Some("gif")
            | Some("webp")
            | Some("svg")
            | Some("bmp")
            | Some("ico")
            | Some("avif")
    )
}

/// 归类目录树中允许显示的文件类型：md / html / code / image。
fn file_type_of(path: &Path) -> Option<&'static str> {
    if is_markdown_file(path) {
        Some("md")
    } else if is_html_file(path) {
        Some("html")
    } else if is_code_file(path) {
        Some("code")
    } else if is_image_file(path) {
        Some("image")
    } else {
        None
    }
}

/// 递归扫描 root 目录下的 Markdown、HTML 与图片文件（文件树数据源）。
///
/// 过滤规则：跳过隐藏目录（`.` 开头）和 node_modules / target 这类大型
/// 生成目录，避免无意义的深递归。结果按相对路径不区分大小写排序，
/// 保证目录内文件排在子目录文件前（视觉上聚合在一起）。
#[tauri::command]
async fn list_md_files(root: String) -> Result<Vec<MdFile>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_path = PathBuf::from(&root);
        if !root_path.is_dir() {
            return Err(format!("Not a directory: {}", root));
        }
        let mut files = Vec::new();
        for entry in WalkDir::new(&root_path)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                if e.depth() == 0 {
                    return true;
                }
                let name = e.file_name().to_string_lossy();
                !(name.starts_with('.') || name == "node_modules" || name == "target")
            })
            .filter_map(|e| e.ok())
        {
            let path = entry.path();
            if path.is_file() {
                let Some(file_type) = file_type_of(path) else {
                    continue;
                };
                let meta = match entry.metadata() {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                let modified_ms = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                let rel = path
                    .strip_prefix(&root_path)
                    .unwrap_or(path)
                    .to_string_lossy()
                    .to_string();
                let name = path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                files.push(MdFile {
                    path: path.to_string_lossy().to_string(),
                    name,
                    rel_path: rel,
                    size: meta.len(),
                    modified_ms,
                    file_type: file_type.to_string(),
                });
            } else if entry.depth() > 0 && path.is_dir() {
                // 空文件夹单独返回，使新建文件夹或移空目录后立即在文件树中可见
                let is_empty = std::fs::read_dir(path)
                    .map(|mut it| it.next().is_none())
                    .unwrap_or(false);
                if !is_empty {
                    continue;
                }
                let rel = path
                    .strip_prefix(&root_path)
                    .unwrap_or(path)
                    .to_string_lossy()
                    .to_string();
                let name = path
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                files.push(MdFile {
                    path: path.to_string_lossy().to_string(),
                    name,
                    rel_path: rel,
                    size: 0,
                    modified_ms: 0,
                    file_type: "dir".to_string(),
                });
            }
        }
        files.sort_by(|a, b| a.rel_path.to_lowercase().cmp(&b.rel_path.to_lowercase()));
        Ok(files)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 开始递归监听 root 目录。文件变更经 300ms 防抖合并后，以路径列表形式
/// emit `md-reader://file-changed` 事件——事件名与前端 `useFileWatcher.ts`
/// 耦合，改名必须两端同步。
///
/// 同步监听目标：可选根目录（递归监听全部 Markdown）+ 打开的文件列表
/// （非递归，覆盖没有打开文件夹时单独打开的文件）。
///
/// 每次调用重建 debouncer（切换目录 / 标签增删时调用，成本可忽略），
/// 空目标即只保留一个空监听。不存在的文件静默跳过（标签可能指向已删文件）。
#[tauri::command]
fn set_watch_targets(
    app: tauri::AppHandle,
    state: State<'_, WatcherState>,
    root: Option<String>,
    files: Vec<String>,
) -> Result<(), String> {
    // 先置 None 丢弃旧 watcher，再装新的
    {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
    }
    let app_handle = app.clone();
    let mut debouncer = new_debouncer(
        Duration::from_millis(300),
        move |res: DebounceEventResult| match res {
            Ok(events) => {
                let paths: Vec<String> = events
                    .into_iter()
                    .map(|e| e.path.to_string_lossy().to_string())
                    .collect();
                let _ = app_handle.emit("md-reader://file-changed", paths);
            }
            Err(error) => {
                // 注意：Err 是单个 Error 而非可迭代集合（notify 的类型如此）。
                eprintln!("watch error: {error:?}");
            }
        },
    )
    .map_err(|e| e.to_string())?;

    // 1) 根目录：递归监听（文件树 + 目录内所有打开的文件）
    let mut watched_root: Option<PathBuf> = None;
    if let Some(root) = root {
        let path = PathBuf::from(&root);
        if path.exists() {
            if let Err(e) = debouncer.watcher().watch(&path, RecursiveMode::Recursive) {
                eprintln!("watch root failed: {e:?}");
            } else {
                watched_root = Some(path);
            }
        }
    }

    // 2) 单独打开的文件：非递归监听；去重、跳过不存在/非文件的路径。
    //    根目录内的文件由递归监听覆盖，前端已过滤，不必重复。
    let mut seen = std::collections::HashSet::new();
    for file in files {
        let path = PathBuf::from(&file);
        if !path.is_file() || !seen.insert(path.clone()) {
            continue;
        }
        if let Err(e) = debouncer
            .watcher()
            .watch(&path, RecursiveMode::NonRecursive)
        {
            eprintln!("watch file failed ({file}): {e:?}");
        }
    }

    {
        let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(debouncer);
    }
    {
        let mut cur = state.current_root.lock().unwrap_or_else(|e| e.into_inner());
        *cur = watched_root;
    }
    Ok(())
}

/// 停止监听并清空当前根目录记录。置 None 即 Drop 旧 watcher。
#[tauri::command]
fn stop_watch(state: State<'_, WatcherState>) -> Result<(), String> {
    let mut guard = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    *guard = None;
    let mut cur = state.current_root.lock().unwrap_or_else(|e| e.into_inner());
    *cur = None;
    Ok(())
}

/// 全局搜索命中条目：定位到行/列，preview 为围绕命中位置的 200 字符预览窗口。
#[derive(Debug, Serialize, Clone)]
pub struct SearchMatch {
    pub path: String,
    pub rel_path: String,
    pub line: usize,
    pub column: usize,
    pub preview: String,
}

const MAX_SEARCH_FILE_BYTES: u64 = 10 * 1024 * 1024;
const SEARCH_PREVIEW_CHARS: usize = 200;

/// 按字符计数（而非 UTF-8 字节偏移）计算 1-based 列号，并围绕命中点截取 200 字符预览窗口。
fn build_search_preview(line: &str, hay: &str, byte_idx: usize) -> (usize, String) {
    let char_offset = hay[..byte_idx].chars().count();
    let column = char_offset + 1;
    let total_chars = line.chars().count();
    if total_chars <= SEARCH_PREVIEW_CHARS {
        return (column, line.to_string());
    }
    let half = SEARCH_PREVIEW_CHARS / 2;
    let start_char = char_offset
        .saturating_sub(half)
        .min(total_chars.saturating_sub(SEARCH_PREVIEW_CHARS));
    let snippet: String = line
        .chars()
        .skip(start_char)
        .take(SEARCH_PREVIEW_CHARS)
        .collect();
    let prefix = if start_char > 0 { "…" } else { "" };
    let suffix = if start_char + SEARCH_PREVIEW_CHARS < total_chars {
        "…"
    } else {
        ""
    };
    (column, format!("{}{}{}", prefix, snippet, suffix))
}

/// 在 root 目录下所有 Markdown / HTML 文件里做纯文本搜索（全局搜索面板数据源）。
///
/// 后台阻塞线程池执行，自动跳过超过 10MB 的超大文件防止卡死主线程；
/// `'outer` 标签让结果达到上限（默认 500）时直接跳出双层循环。
#[tauri::command]
async fn search_in_files(
    root: String,
    query: String,
    case_sensitive: bool,
    max_results: Option<usize>,
) -> Result<Vec<SearchMatch>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root_path = PathBuf::from(&root);
        if !root_path.is_dir() {
            return Err(format!("Not a directory: {}", root));
        }
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let needle = if case_sensitive {
            q.to_string()
        } else {
            q.to_lowercase()
        };
        let limit = max_results.unwrap_or(500);
        let mut results = Vec::new();

        'outer: for entry in WalkDir::new(&root_path)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| {
                if e.depth() == 0 {
                    return true;
                }
                let name = e.file_name().to_string_lossy();
                !(name.starts_with('.') || name == "node_modules" || name == "target")
            })
            .filter_map(|e| e.ok())
        {
            let path = entry.path();
            if !path.is_file()
                || !(is_markdown_file(path) || is_html_file(path) || is_code_file(path))
            {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            let content = match std::fs::read_to_string(path) {
                Ok(c) => c,
                Err(_) => continue,
            };
            let rel = path
                .strip_prefix(&root_path)
                .unwrap_or(path)
                .to_string_lossy()
                .to_string();
            for (idx, line) in content.lines().enumerate() {
                let hay = if case_sensitive {
                    line.to_string()
                } else {
                    line.to_lowercase()
                };
                if let Some(byte_idx) = hay.find(&needle) {
                    let (column, preview) = build_search_preview(line, &hay, byte_idx);
                    results.push(SearchMatch {
                        path: path.to_string_lossy().to_string(),
                        rel_path: rel.clone(),
                        line: idx + 1,
                        column,
                        preview,
                    });
                    if results.len() >= limit {
                        break 'outer;
                    }
                }
            }
        }
        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())?
}

// ===================== Windows 文件关联注册 =====================
// MSI 安装器通过 WiX 已经注册 .md/.markdown/.mdx 关联；这里给绿色版（便携
// exe）提供运行时的等效注册能力（设置页里由用户主动触发）。全部写 HKCU
// （当前用户），不需要管理员权限。

/// 构造带 CREATE_NO_WINDOW 的 Command，避免 reg.exe 等外部工具闪黑窗。
#[cfg(target_os = "windows")]
fn hidden_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

/// 执行一次 `reg add`，失败时返回 reg.exe 的 stderr（或 stdout）。
#[cfg(target_os = "windows")]
fn reg_add(args: Vec<String>) -> Result<(), String> {
    let output = hidden_command("reg")
        .args(args)
        .output()
        .map_err(|e| format!("Failed to run reg.exe: {}", e))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Err(if stderr.is_empty() { stdout } else { stderr })
}

/// 通知 Shell 文件关联发生了变化（刷新资源管理器图标与右键「打开方式」）。
/// SHChangeNotify(SHCNE_ASSOCCHANGED) 才会真正让 Explorer 丢弃关联图标缓存；
/// ie4uinit -show 只做辅助（旧版仅调用它时，列表模式图标仍会显示旧图）。
#[cfg(target_os = "windows")]
fn notify_shell_assoc_changed() {
    use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
    unsafe {
        SHChangeNotify(
            SHCNE_ASSOCCHANGED as i32,
            SHCNF_IDLIST,
            std::ptr::null(),
            std::ptr::null(),
        );
    }
    let _ = hidden_command("ie4uinit.exe").arg("-show").output();
}

/// 在 HKCU 下注册 .md/.markdown/.mdx 与本 exe 的关联。写入的注册表布局：
///
/// - `HKCU\Software\Classes\MDReader.Markdown`（ProgID）：文件类型本体——
///   显示名、图标、`shell\open\command` = `"<exe>" "%1"`；
/// - `HKCU\Software\Classes\Applications\md-reader.exe`：应用注册项，
///   提供 FriendlyAppName 和 SupportedTypes（「打开方式」列表显示用）；
/// - `HKCU\Software\Classes\.<ext>`：三个扩展名各自指向 ProgID，并补
///   Content Type / OpenWithProgids / OpenWithList，保证「打开方式→
///   选择默认应用」里能选中 MD Reader。
///
/// ProgID 方案（而非直接写 .md 的默认值指向 exe）是刻意的：不抢占用户的
/// 默认应用设置，仅在候选列表里出现；用户在系统设置里主动设为默认后才接管。
#[cfg(target_os = "windows")]
fn register_windows_file_associations(app: &tauri::AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe_path = strip_windows_extended_prefix(exe.to_string_lossy().to_string());
    // 打开命令：exe 路径与 %1（被双击的文件）都要加引号，兼容含空格路径。
    let open_command = format!("\"{}\" \"%1\"", exe_path);
    // 文件类型图标：优先用随程序分发的 .md 专用图标（docx 风格），
    // 写不到用户目录时回退到 exe 自带图标。
    let custom_icon = markdown_file_icon_path(app);
    let icon = custom_icon
        .as_ref()
        .map(|p| format!("\"{}\",0", p))
        .unwrap_or_else(|| format!("\"{}\",0", exe_path));
    let prog_id = "MDReader.Markdown";
    let app_key = r"HKCU\Software\Classes\Applications\md-reader.exe";

    // --- ProgID 本体：类型名、友好名、图标 ---
    reg_add(vec![
        "add".into(),
        format!(r"HKCU\Software\Classes\{}", prog_id),
        "/ve".into(),
        "/d".into(),
        "Markdown Document".into(),
        "/f".into(),
    ])?;
    reg_add(vec![
        "add".into(),
        format!(r"HKCU\Software\Classes\{}", prog_id),
        "/v".into(),
        "FriendlyTypeName".into(),
        "/d".into(),
        "Markdown Document".into(),
        "/f".into(),
    ])?;
    reg_add(vec![
        "add".into(),
        format!(r"HKCU\Software\Classes\{}\DefaultIcon", prog_id),
        "/ve".into(),
        "/d".into(),
        icon.clone(),
        "/f".into(),
    ])?;
    // --- ProgID 的 open 动词：默认动作设为 open，命令行指向本 exe ---
    reg_add(vec![
        "add".into(),
        format!(r"HKCU\Software\Classes\{}\shell", prog_id),
        "/ve".into(),
        "/d".into(),
        "open".into(),
        "/f".into(),
    ])?;
    reg_add(vec![
        "add".into(),
        format!(r"HKCU\Software\Classes\{}\shell\open\command", prog_id),
        "/ve".into(),
        "/d".into(),
        open_command.clone(),
        "/f".into(),
    ])?;
    // --- Applications 注册项：「打开方式」列表里显示的应用信息 ---
    reg_add(vec![
        "add".into(),
        app_key.into(),
        "/v".into(),
        "FriendlyAppName".into(),
        "/d".into(),
        "Local Doc Viewer".into(),
        "/f".into(),
    ])?;
    reg_add(vec![
        "add".into(),
        format!(r"{}\shell\open\command", app_key),
        "/ve".into(),
        "/d".into(),
        open_command,
        "/f".into(),
    ])?;
    // Applications 项的图标：当系统默认关联走 Applications\md-reader.exe 时，
    // Explorer 会用这里的 DefaultIcon（不设会回退到 exe 图标）。
    if custom_icon.is_some() {
        reg_add(vec![
            "add".into(),
            format!(r"{}\DefaultIcon", app_key),
            "/ve".into(),
            "/d".into(),
            icon.clone(),
            "/f".into(),
        ])?;
    }

    // --- 每个扩展名：默认值指向 ProgID + Content Type + OpenWith 注册 ---
    // MSI 安装器会另外注册 "MD Reader.md" 等 ProgID（且没有 DefaultIcon，
    // 默认显示应用图标）；有专用图标时一并补上，让安装版关联也显示文档图标。
    if let Some(custom) = &custom_icon {
        let icon_value = format!("\"{}\",0", custom);
        for prog in ["MD Reader.md", "MD Reader.markdown", "MD Reader.mdx"] {
            let key = format!(r"HKCU\Software\Classes\{}", prog);
            if reg_key_exists(&key) {
                let _ = reg_add(vec![
                    "add".into(),
                    format!(r"{}\DefaultIcon", key),
                    "/ve".into(),
                    "/d".into(),
                    icon_value.clone(),
                    "/f".into(),
                ]);
            }
        }
    }
    for (ext, content_type) in [
        ("md", "text/markdown"),
        ("markdown", "text/markdown"),
        ("mdx", "text/mdx"),
    ] {
        let ext_name = format!(".{}", ext);
        let ext_key = format!(r"HKCU\Software\Classes\{}", ext_name);
        reg_add(vec![
            "add".into(),
            ext_key.clone(),
            "/ve".into(),
            "/d".into(),
            prog_id.into(),
            "/f".into(),
        ])?;
        reg_add(vec![
            "add".into(),
            ext_key.clone(),
            "/v".into(),
            "Content Type".into(),
            "/d".into(),
            content_type.into(),
            "/f".into(),
        ])?;
        reg_add(vec![
            "add".into(),
            format!(r"{}\OpenWithProgids", ext_key),
            "/v".into(),
            prog_id.into(),
            "/t".into(),
            "REG_SZ".into(),
            "/d".into(),
            "".into(),
            "/f".into(),
        ])?;
        reg_add(vec![
            "add".into(),
            format!(r"{}\OpenWithList\md-reader.exe", ext_key),
            "/ve".into(),
            "/d".into(),
            "".into(),
            "/f".into(),
        ])?;
        reg_add(vec![
            "add".into(),
            format!(r"{}\SupportedTypes", app_key),
            "/v".into(),
            ext_name,
            "/t".into(),
            "REG_SZ".into(),
            "/d".into(),
            "".into(),
            "/f".into(),
        ])?;
    }

    notify_shell_assoc_changed();
    Ok(())
}

/// .md 文件类型图标的原始字节（编译期内嵌，绿色版无需额外文件）。
#[cfg(target_os = "windows")]
const FILE_TYPE_ICON: &[u8] = include_bytes!("../icons/file-markdown.ico");

/// 把内嵌的文件类型图标落到用户本地数据目录，返回可被注册表引用的路径。
/// 写入失败返回 None，调用方回退到 exe 图标。
#[cfg(target_os = "windows")]
fn markdown_file_icon_path(app: &tauri::AppHandle) -> Option<String> {
    let dir = app.path().app_local_data_dir().ok()?;
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join("file-markdown.ico");
    // 内容不同才重写：升级版本换了图标后能自动更新
    let needs_write = std::fs::read(&path)
        .map(|existing| existing != FILE_TYPE_ICON)
        .unwrap_or(true);
    if needs_write {
        std::fs::write(&path, FILE_TYPE_ICON).ok()?;
    }
    Some(path.to_string_lossy().to_string())
}

/// 注册表键是否存在（reg query，静默，只用于判断是否已注册过关联）。
#[cfg(target_os = "windows")]
fn reg_key_exists(key: &str) -> bool {
    hidden_command("reg")
        .args(["query", key])
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// 启动时刷新「已注册关联」的文件图标。
///
/// 老版本只把 DefaultIcon 指向 exe 自带图标；升级到带专用图标的版本后，
/// 用户不必重新点「注册文件关联」——这里检测到关联键存在就改写 DefaultIcon。
/// 只更新已存在的键，不会主动创建关联；用版本+图标哈希做标记，每个版本
/// 只执行一次（含 shell 图标缓存刷新）。
#[cfg(target_os = "windows")]
fn refresh_file_association_icon(app: &tauri::AppHandle) {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let Some(icon_path) = markdown_file_icon_path(app) else {
        return;
    };
    let Ok(dir) = app.path().app_local_data_dir() else {
        return;
    };
    let marker_path = dir.join("file-icon-version");
    let mut hasher = DefaultHasher::new();
    FILE_TYPE_ICON.hash(&mut hasher);
    let marker = format!("{}:{:x}", env!("CARGO_PKG_VERSION"), hasher.finish());
    if std::fs::read_to_string(&marker_path).ok().as_deref() == Some(marker.as_str()) {
        return;
    }

    let icon_value = format!("\"{}\",0", icon_path);
    let mut targets: Vec<String> = Vec::new();
    let prog_id_key = r"HKCU\Software\Classes\MDReader.Markdown";
    if reg_key_exists(prog_id_key) {
        targets.push(format!(r"{}\DefaultIcon", prog_id_key));
    }
    let app_key = r"HKCU\Software\Classes\Applications\md-reader.exe";
    if reg_key_exists(app_key) {
        targets.push(format!(r"{}\DefaultIcon", app_key));
    }
    // MSI 安装器注册的 ProgID（存在才更新，避免无端创建键）
    for prog in ["MD Reader.md", "MD Reader.markdown", "MD Reader.mdx"] {
        let key = format!(r"HKCU\Software\Classes\{}", prog);
        if reg_key_exists(&key) {
            targets.push(format!(r"{}\DefaultIcon", key));
        }
    }

    if targets.is_empty() {
        return;
    }
    for key in targets {
        let _ = reg_add(vec![
            "add".into(),
            key,
            "/ve".into(),
            "/d".into(),
            icon_value.clone(),
            "/f".into(),
        ]);
    }
    let _ = std::fs::write(&marker_path, &marker);
    notify_shell_assoc_changed();
}

/// 文件关联注册命令（跨平台壳）。Windows 之外的平台返回不支持错误。
#[cfg(target_os = "windows")]
#[tauri::command]
async fn register_file_associations(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || register_windows_file_associations(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
async fn register_file_associations(app: tauri::AppHandle) -> Result<(), String> {
    let _ = app;
    Err("File association registration is only supported on Windows".into())
}

/// 设置窗口主题模式（用户设置项：亮 / 暗 / 跟随系统）。
/// 传 "system" 时给 `set_theme` 传 None，恢复对操作系统的监听。
#[tauri::command]
fn set_theme_mode(window: tauri::WebviewWindow, theme_mode: String) -> Result<(), String> {
    let theme_option = match theme_mode.as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        "system" | _ => None,
    };

    window
        .set_theme(theme_option)
        .map_err(|e| e.to_string())?;

    Ok(())
}

/// 应用「实际生效」的主题（亮/暗二值，由前端计算 system 落到哪边）。
/// 与 set_theme_mode 的区别：那个管窗口 set_theme（标题栏/滚动条），
/// 这个管 Windows Mica 材质——set_theme 没有 None 之外的粒度，材质
/// 只能按最终亮暗单独应用。
#[tauri::command]
fn set_effective_theme(window: tauri::WebviewWindow, theme: String) -> Result<(), String> {
    apply_windows_frame_theme(&window, theme == "dark");
    Ok(())
}

/// 首次启动时前端调用：从 argv 里取要打开的文件路径（双击文件/命令行唤起）。
#[tauri::command]
fn initial_open_file() -> Option<String> {
    let argv: Vec<String> = std::env::args().collect();
    extract_md_path_from_args(&argv)
}

/// 前端挂载完成后排空 macOS odoc 队列（见 OpenedFilesState 的注释）。
/// `std::mem::take` 保证一次取走全部，取过的不会重复打开。
#[tauri::command]
fn take_pending_open_files(state: State<'_, OpenedFilesState>) -> Vec<String> {
    let mut queue = state.0.lock().unwrap_or_else(|e| e.into_inner());
    std::mem::take(&mut *queue)
}

/// Handles files macOS hands over via RunEvent::Opened (Open-Document Apple
/// Event): focus the window, queue the paths for the frontend and emit the
/// open-file event for the already-mounted listener.
#[cfg(target_os = "macos")]
fn handle_opened_files(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    let mut to_emit: Vec<String> = Vec::new();
    {
        let state = app.state::<OpenedFilesState>();
        let mut queue = state.0.lock().unwrap_or_else(|e| e.into_inner());
        for url in urls {
            let Ok(path) = url.to_file_path() else {
                continue;
            };
            if !(is_markdown_file(&path) || is_html_file(&path) || is_code_file(&path)) {
                continue;
            }
            let path = strip_windows_extended_prefix(path.to_string_lossy().to_string());
            if queue.contains(&path) {
                continue;
            }
            queue.push(path.clone());
            to_emit.push(path);
        }
    }
    for path in to_emit {
        let _ = app.emit("md-reader://open-file", path);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Panic diagnostics: a Launch Services launch (Finder double-click) has no
    // stderr, so persist panics with a backtrace to the system temp dir for triage.
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let bt = std::backtrace::Backtrace::force_capture();
        let panic_log = std::env::temp_dir().join("md-reader-panic.log");
        let _ = std::fs::write(
            panic_log,
            format!("panic: {info}\nbacktrace:\n{bt}\n"),
        );
        default_hook(info);
    }));

    tauri::Builder::default()
        // Managed at builder level ON PURPOSE: RunEvent::Opened can be delivered
        // before setup() runs (macOS hands the odoc event over during app
        // initialization), and state() would panic on the unmanaged state (#33).
        .manage(OpenedFilesState::default())
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            // Already-running instance: bring the window to the front (even when it is
            // minimized) and emit the new file path so the frontend opens it in a tab.
            use tauri::Emitter;
            if let Some(window) = app.get_webview_window("main") {
                // Restore from the minimized state first.
                let _ = window.unminimize();
                // Make sure it is actually visible.
                let _ = window.show();
                // A window restored onto a disconnected monitor looks like
                // "clicking does nothing" as well; pull it back on-screen.
                if window.current_monitor().map(|m| m.is_none()).unwrap_or(false) {
                    let _ = window.center();
                }
                // Briefly raise to top-most and then drop it back, so Windows'
                // foreground-lock cannot keep the window hidden behind others.
                #[cfg(target_os = "windows")]
                let _ = window.set_always_on_top(true);
                // Move the window into the foreground.
                let _ = window.set_focus();
                #[cfg(target_os = "windows")]
                let _ = window.set_always_on_top(false);
            }
            if let Some(path) = extract_md_path_from_args(&argv) {
                let _ = app.emit("md-reader://open-file", path);
            }
        }))
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_system_fonts::init())
        .setup(|app| {
            app.manage(WatcherState::default());

            // 已注册文件关联的用户：升级后自动把 DefaultIcon 换成专用文档图标
            // （每个版本只执行一次，不创建新关联）。
            #[cfg(target_os = "windows")]
            refresh_file_association_icon(app.handle());

            let Some(window) = app.get_webview_window("main") else {
                return Ok(());
            };
            let store = app.store(STORAGE_FILE)?;
            if let Some(theme) = store.get(THEME_STORAGE_KEY) {
                if theme.eq("light") {
                    window.set_theme(Some(tauri::Theme::Light))?;
                    apply_windows_frame_theme(&window, false);
                } else if theme.eq("dark") {
                    window.set_theme(Some(tauri::Theme::Dark))?;
                    apply_windows_frame_theme(&window, true);
                }
            }

            ensure_window_visible(&window);

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_md_files,
            set_watch_targets,
            stop_watch,
            search_in_files,
            open_in_system_viewer,
            open_in_browser,
            open_local_file,
            move_to_trash,
            initial_open_file,
            take_pending_open_files,
            register_file_associations,
            set_theme_mode,
            set_effective_theme,
            check_pandoc,
            export_with_pandoc,
            pdf_utils::check_pdf_engine,
            pdf_export::export_pdf_via_edge
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // 事件循环。macOS 的「打开方式」/Finder 双击走 Open-Document
            // Apple Event，在这里以 RunEvent::Opened 送达（早于 setup 也可能，
            // 所以 OpenedFilesState 必须在 Builder 级 manage）。
            #[cfg(target_os = "macos")]
            {
                if let tauri::RunEvent::Opened { urls } = event {
                    handle_opened_files(app, &urls);
                }
            }
            // 其他平台没有 odoc 事件，显式消费掉参数避免未使用告警。
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (app, event);
            }
        });
}

/// pandoc 环境探测结果：版本串 + 是否有 xelatex（PDF via LaTeX 才需要）。
#[derive(Debug, Serialize, Clone)]
pub struct PandocInfo {
    pub available: bool,
    pub version: String,
    pub has_xelatex: bool,
}

/// 构造 pandoc 命令。Windows 下必须 CREATE_NO_WINDOW 防 cmd 黑窗。
fn pandoc_cmd() -> Command {
    let mut cmd = Command::new("pandoc");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// 运行 `<program> <arg>` 并取 stdout（探测 pandoc / xelatex 是否在 PATH）。
/// 返回 None 表示命令不存在或执行失败。
fn run_check(program: &str, arg: &str) -> Option<String> {
    let mut cmd = Command::new(program);
    cmd.arg(arg);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&output.stdout).to_string())
}

/// 探测 pandoc 可用性（设置页与导出菜单展示依赖状态用）。
#[tauri::command]
async fn check_pandoc() -> Result<PandocInfo, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let pandoc = run_check("pandoc", "--version");
        let xelatex = run_check("xelatex", "--version");
        PandocInfo {
            available: pandoc.is_some(),
            version: pandoc
                .as_ref()
                .and_then(|s| s.lines().next().map(|l| l.trim().to_string()))
                .unwrap_or_default(),
            has_xelatex: xelatex.is_some(),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

/// DOCX/HTML 导出选项。camelCase 对应前端的 outPath / referenceDoc。
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    pub html: String,
    pub out_path: String,
    pub format: String,
    pub title: Option<String>,
    pub reference_doc: Option<String>,
}

/// 用 pandoc 把渲染好的 HTML 转成 DOCX / 单文件 HTML。
/// PDF 分支已刻意移除——PDF 走 Edge headless（见 pdf_export.rs）。
#[tauri::command]
async fn export_with_pandoc(opts: ExportOptions) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let format = opts.format.to_lowercase();
        if !matches!(format.as_str(), "docx" | "html") {
            return Err(format!("Unsupported format: {}", format));
        }

        // 与 PDF 导出同款策略：输入 HTML 落 %TEMP% ASCII 路径再交给 pandoc，
        // 规避用户路径里的中文/空格问题；RAII 守卫保证任何错误早退都能自动删除临时 HTML。
        let tmp_dir = std::env::temp_dir();
        let stamp = unique_temp_stamp();
        let in_path = tmp_dir.join(format!("md-reader-export-{}.html", stamp));
        std::fs::write(&in_path, &opts.html)
            .map_err(|e| format!("Failed to write temp html: {}", e))?;
        let in_guard = TempFileGuard::new(in_path);

        let out_path = PathBuf::from(&opts.out_path);
        if let Some(parent) = out_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).ok();
            }
        }

        let mut cmd = pandoc_cmd();
        cmd.arg("--from").arg("html");
        cmd.arg("--standalone");
        if let Some(title) = &opts.title {
            cmd.arg("--metadata").arg(format!("title={}", title));
        }
        cmd.arg(in_guard.path());
        cmd.arg("-o").arg(&out_path);

        // HTML 单文件导出时把图片等资源内嵌进产物，脱离源目录也能打开。
        if format == "html" {
            cmd.arg("--embed-resources");
        }

        // DOCX 参考模板：用户在设置里选择的样式基准（PDF 样式系统导出用）。
        if format == "docx" {
            if let Some(ref_doc) = &opts.reference_doc {
                let p = PathBuf::from(ref_doc);
                if !p.exists() {
                    return Err(format!("参考文档不存在: {}", ref_doc));
                }
                cmd.arg("--reference-doc").arg(p);
            }
        }

        let output = cmd
            .output()
            .map_err(|e| format!("Failed to invoke pandoc: {}", e))?;

        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).to_string();
            return Err(format!("pandoc 失败: {}", stderr.trim()));
        }
        Ok(out_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

// ===================== 外部程序调用：图片看图器 & HTML 浏览器预览 =====================

/// 把本地路径转成浏览器安全可识别的 file:// URL，转义 % / 空格 / # / ?。
fn path_to_browser_file_url(path: &Path) -> String {
    let raw = pdf_utils::path_to_file_url(path);
    let Some(rest) = raw.strip_prefix("file://") else {
        return raw;
    };
    let mut encoded = String::with_capacity(raw.len() + 16);
    encoded.push_str("file://");
    for ch in rest.chars() {
        match ch {
            '%' => encoded.push_str("%25"),
            ' ' => encoded.push_str("%20"),
            '#' => encoded.push_str("%23"),
            '?' => encoded.push_str("%3F"),
            _ => encoded.push(ch),
        }
    }
    encoded
}

/// 从 Windows 注册表 `shell\open\command` 命令行字符串里提取浏览器可执行文件路径。
#[cfg(any(target_os = "windows", test))]
fn extract_command_executable(cmd_line: &str) -> Option<String> {
    let trimmed = cmd_line.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed.strip_prefix('"') {
        let end = rest.find('"')?;
        let exe = rest[..end].trim();
        if exe.is_empty() {
            None
        } else {
            Some(exe.to_string())
        }
    } else {
        trimmed.split_whitespace().next().map(|s| s.to_string())
    }
}

/// 解析 Windows 当前用户的默认 https 浏览器路径，避免 .html 被默认关联到编辑器。
#[cfg(target_os = "windows")]
fn find_windows_default_browser() -> Option<PathBuf> {
    let choice_out = hidden_command("reg")
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice",
            "/v",
            "ProgId",
        ])
        .output()
        .ok()?;
    if !choice_out.status.success() {
        return None;
    }
    let choice_stdout = String::from_utf8_lossy(&choice_out.stdout);
    let prog_id = choice_stdout.lines().find_map(|line| {
        let (_, val) = line.split_once("REG_SZ")?;
        let v = val.trim();
        if v.is_empty() { None } else { Some(v.to_string()) }
    })?;

    let cmd_key = format!(r"HKCR\{}\shell\open\command", prog_id);
    let cmd_out = hidden_command("reg")
        .args(["query", &cmd_key, "/ve"])
        .output()
        .ok()?;
    if !cmd_out.status.success() {
        return None;
    }
    let cmd_stdout = String::from_utf8_lossy(&cmd_out.stdout);
    let cmd_line = cmd_stdout.lines().find_map(|line| {
        let val = line
            .split_once("REG_EXPAND_SZ")
            .or_else(|| line.split_once("REG_SZ"))
            .map(|(_, v)| v.trim())?;
        if val.is_empty() { None } else { Some(val.to_string()) }
    })?;

    let exe = extract_command_executable(&cmd_line)?;
    let path = PathBuf::from(&exe);
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

/// 调用系统默认程序打开图片文件（仅限白名单图片扩展名）。
#[tauri::command]
fn open_in_system_viewer(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    if !is_image_file(&p) {
        return Err("仅支持通过本地查看器打开图片文件".into());
    }
    app.opener()
        .open_path(path.as_str(), None::<&str>)
        .map_err(|e| e.to_string())
}

/// 调用系统默认浏览器渲染预览本地 HTML 文件。
#[tauri::command]
fn open_in_browser(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let p = PathBuf::from(&path);
    if !p.is_file() {
        return Err(format!("文件不存在: {}", path));
    }
    if !is_html_file(&p) {
        return Err("仅支持在浏览器中预览 HTML 文件".into());
    }
    let file_url = path_to_browser_file_url(&p);

    #[cfg(target_os = "windows")]
    {
        if let Some(browser) =
            find_windows_default_browser().or_else(|| pdf_utils::find_edge_executable(None))
        {
            if Command::new(&browser).arg(&file_url).spawn().is_ok() {
                return Ok(());
            }
        }
        app.opener()
            .open_path(path.as_str(), None::<&str>)
            .map_err(|e| e.to_string())
    }

    #[cfg(not(target_os = "windows"))]
    {
        app.opener()
            .open_url(file_url.as_str(), None::<&str>)
            .or_else(|_| app.opener().open_path(path.as_str(), None::<&str>))
            .map_err(|e| e.to_string())
    }
}

/// 提取归一化后的小写扩展名：先剥除 NTFS 数据流后缀以及文件名末尾的 `.` 与空白字符，
/// 防止通过 `calc.exe.`、`run.bat `、`payload.exe::$DATA` 或 `.hta` 绕过拦截。
fn normalized_extension_lower(path: &Path) -> Option<String> {
    let file_name = path.file_name()?.to_str()?;
    let base = file_name.split(':').next().unwrap_or(file_name);
    let trimmed = base.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let (_, ext) = trimmed.rsplit_once('.')?;
    if ext.is_empty() {
        None
    } else {
        Some(ext.to_ascii_lowercase())
    }
}

/// 检测路径中是否夹带除盘符外的冒号（拦截 Windows NTFS 备用数据流 `::$DATA` 等）。
fn has_ntfs_stream_suffix(raw_path: &str) -> bool {
    let stripped = strip_windows_extended_prefix(raw_path.trim().to_string());
    let bytes = stripped.as_bytes();
    let rest = if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        &stripped[2..]
    } else {
        stripped.as_str()
    };
    rest.contains(':')
}

/// 拦截 macOS `.app` 等以目录形态存在的可执行应用包。
fn is_blocked_bundle_dir(path: &Path) -> bool {
    let Some(ext) = normalized_extension_lower(path) else {
        return false;
    };
    matches!(ext.as_str(), "app" | "workflow" | "action" | "pkg" | "mpkg")
}

/// 拦截可执行程序、安装包、快捷方式与脚本扩展名，防止本地超链接误执行程序。
fn is_blocked_executable(path: &Path) -> bool {
    let Some(ext) = normalized_extension_lower(path) else {
        return false;
    };
    matches!(
        ext.as_str(),
        "exe"
            | "msi"
            | "msp"
            | "mst"
            | "bat"
            | "cmd"
            | "com"
            | "scr"
            | "ps1"
            | "psm1"
            | "psd1"
            | "vbs"
            | "vbe"
            | "js"
            | "jse"
            | "mjs"
            | "cjs"
            | "wsf"
            | "wsh"
            | "wsc"
            | "sct"
            | "reg"
            | "lnk"
            | "pif"
            | "dll"
            | "ocx"
            | "drv"
            | "sys"
            | "cpl"
            | "hta"
            | "chm"
            | "hlp"
            | "msc"
            | "msix"
            | "msixbundle"
            | "appx"
            | "appxbundle"
            | "appinstaller"
            | "application"
            | "gadget"
            | "url"
            | "website"
            | "settingcontent-ms"
            | "searchconnector-ms"
            | "library-ms"
            | "scf"
            | "inf"
            | "ins"
            | "isp"
            | "jar"
            | "jnlp"
            | "py"
            | "pyw"
            | "pyc"
            | "rb"
            | "pl"
            | "sh"
            | "bash"
            | "zsh"
            | "command"
            | "tool"
            | "workflow"
            | "action"
            | "scpt"
            | "pkg"
            | "mpkg"
            | "dmg"
            | "desktop"
            | "appimage"
            | "run"
            | "bin"
    )
}

/// 调用系统默认程序打开本地文档/资料文件（如 .xlsx/.docx/.pdf/.png 或普通文件夹；严禁可执行文件与脚本）。
#[tauri::command]
async fn open_local_file(app: tauri::AppHandle, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if has_ntfs_stream_suffix(&path) {
            return Err("出于安全考虑，不允许通过超链接访问带数据流后缀的路径".into());
        }

        #[cfg(target_os = "windows")]
        let normalized_input = path.replace('/', "\\");
        #[cfg(not(target_os = "windows"))]
        let normalized_input = path.clone();

        let raw_p = PathBuf::from(&normalized_input);
        if !raw_p.exists() {
            return Err(format!("文件或目录不存在: {}", path));
        }
        if is_blocked_executable(&raw_p) || (raw_p.is_dir() && is_blocked_bundle_dir(&raw_p)) {
            return Err("出于安全考虑，不允许通过文档超链接直接运行可执行程序或脚本".into());
        }

        let canon = std::fs::canonicalize(&raw_p)
            .map_err(|e| format!("无法解析目标路径 ({}): {}", path, e))?;
        let clean_str = strip_windows_extended_prefix(canon.to_string_lossy().to_string());
        if has_ntfs_stream_suffix(&clean_str) {
            return Err("出于安全考虑，不允许通过超链接访问带数据流后缀的路径".into());
        }
        let clean_path = PathBuf::from(&clean_str);
        if (clean_path.is_file() && is_blocked_executable(&clean_path))
            || (clean_path.is_dir() && is_blocked_bundle_dir(&clean_path))
        {
            return Err("出于安全考虑，不允许通过文档超链接直接运行可执行程序或脚本".into());
        }

        app.opener()
            .open_path(clean_str.as_str(), None::<&str>)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 将本地文件或文件夹移入系统回收站（Windows Recycle Bin）。
#[tauri::command]
async fn move_to_trash(path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        if !p.exists() {
            return Err(format!("文件或目录不存在: {}", path));
        }
        trash::delete(&p).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod viewer_tests {
    use super::*;

    #[test]
    fn extracts_quoted_browser_executable() {
        let cmd = r#""C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --single-argument %1"#;
        assert_eq!(
            extract_command_executable(cmd).as_deref(),
            Some(r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe")
        );
    }

    #[test]
    fn extracts_unquoted_browser_executable() {
        let cmd = r"C:\Apps\browser.exe %1";
        assert_eq!(
            extract_command_executable(cmd).as_deref(),
            Some(r"C:\Apps\browser.exe")
        );
    }

    #[test]
    fn classifies_supported_file_types() {
        assert_eq!(file_type_of(Path::new("readme.md")), Some("md"));
        assert_eq!(file_type_of(Path::new("demo.HTML")), Some("html"));
        assert_eq!(file_type_of(Path::new("script.lua")), Some("code"));
        assert_eq!(file_type_of(Path::new("tool.PY")), Some("code"));
        assert_eq!(file_type_of(Path::new("config.json")), Some("code"));
        assert_eq!(file_type_of(Path::new("settings.yaml")), Some("code"));
        assert_eq!(file_type_of(Path::new("settings.yml")), Some("code"));
        assert_eq!(file_type_of(Path::new("layout.xml")), Some("code"));
        assert_eq!(file_type_of(Path::new("app.ini")), Some("code"));
        assert_eq!(file_type_of(Path::new("table.csv")), Some("code"));
        assert_eq!(file_type_of(Path::new("shot.webp")), Some("image"));
        assert_eq!(file_type_of(Path::new("archive.zip")), None);
    }

    #[test]
    fn encodes_special_chars_in_browser_file_url() {
        let url = path_to_browser_file_url(Path::new("/tmp/a b#1?x=100%.html"));
        assert!(url.starts_with("file:///"));
        assert!(url.contains("a%20b%231%3Fx=100%25.html"));
    }

    #[test]
    fn blocks_dangerous_executables_and_bypass_tricks() {
        assert!(is_blocked_executable(Path::new("setup.exe")));
        assert!(is_blocked_executable(Path::new("calc.exe.")));
        assert!(is_blocked_executable(Path::new("run.BAT   ")));
        assert!(is_blocked_executable(Path::new("payload.exe::$DATA")));
        assert!(is_blocked_executable(Path::new("script.ps1")));
        assert!(is_blocked_executable(Path::new("help.chm")));
        assert!(is_blocked_executable(Path::new("shortcut.url")));
        assert!(is_blocked_executable(Path::new("runner.py")));
        assert!(is_blocked_executable(Path::new("launch.command")));
        assert!(is_blocked_bundle_dir(Path::new("/Applications/Calculator.app")));
        assert!(has_ntfs_stream_suffix(r"C:\work\doc.txt:evil.hta"));
        assert!(has_ntfs_stream_suffix(r"\\?\C:\work\calc.exe::$DATA"));
        assert!(!has_ntfs_stream_suffix(r"C:\work\data.xlsx"));
        assert!(!is_blocked_executable(Path::new("data.xlsx")));
        assert!(!is_blocked_executable(Path::new("spec.docx")));
        assert!(!is_blocked_executable(Path::new("chart.pdf")));
        assert!(!is_blocked_executable(Path::new("shot.png")));
    }

    #[test]
    fn computes_char_column_and_centers_long_search_preview() {
        let line = "前缀中文文本关键字在这里";
        let hay = line.to_lowercase();
        let byte_idx = hay.find("关键字").unwrap();
        let (col, preview) = build_search_preview(line, &hay, byte_idx);
        assert_eq!(col, 7);
        assert_eq!(preview, line);

        let long_line = format!("{}目标词{}", "甲".repeat(220), "乙".repeat(60));
        let long_hay = long_line.to_lowercase();
        let long_idx = long_hay.find("目标词").unwrap();
        let (long_col, long_preview) = build_search_preview(&long_line, &long_hay, long_idx);
        assert_eq!(long_col, 221);
        assert!(long_preview.contains("目标词"));
        assert!(long_preview.starts_with('…'));
    }
}
