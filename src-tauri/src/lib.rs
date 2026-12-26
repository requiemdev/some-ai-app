mod servers;
#[cfg(target_os = "macos")]
mod stage;

use std::io::{BufRead, Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

// A non-activating panel takes keyboard input without making this app the active one,
// so the app underneath keeps its menu bar and active state.
#[cfg(target_os = "macos")]
tauri_nspanel::tauri_panel! {
    panel!(Overlay {
        config: {
            can_become_key_window: true,
            can_become_main_window: false
        }
    })
}

// Room around the content for the glass's own shadow; App.css pads the page by the same.
const MARGIN: f64 = 40.0;
const WIDTH: f64 = 720.0 + 2.0 * MARGIN;

// The panel as AppKit sees it.
#[cfg(target_os = "macos")]
fn on_panel(app: &tauri::AppHandle, run: impl FnOnce(&tauri_nspanel::NSWindow) + Send + 'static) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    app.run_on_main_thread(move || {
        if let Ok(panel) = window.ns_window() {
            run(unsafe { &*panel.cast() });
        }
    })
}

fn toggle(app: &tauri::AppHandle) -> tauri::Result<()> {
    if is_shown(app)? { hide(app) } else { show(app) }
}

// Main thread only on macOS, where the global shortcut's handler and the commands already run.
fn is_shown(app: &tauri::AppHandle) -> tauri::Result<bool> {
    #[cfg(target_os = "macos")]
    return Ok(app.get_webview_window("main").is_some() && stage::shown());
    #[cfg(not(target_os = "macos"))]
    app.get_webview_window("main").map_or(Ok(false), |w| w.is_visible())
}

fn hide(app: &tauri::AppHandle) -> tauri::Result<()> {
    #[cfg(target_os = "macos")]
    return on_panel(app, stage::hide);
    #[cfg(not(target_os = "macos"))]
    app.get_webview_window("main").map_or(Ok(()), |w| w.hide())
}

// The bar's top edge sits 22% down the display under the pointer. It stays there however tall the content gets, so the
// text being typed never moves.
fn place(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    // on macOS the pointer comes in pixels at the primary display's scale, but displays are looked up in points
    let unit = match window.primary_monitor()? {
        Some(primary) if cfg!(target_os = "macos") => primary.scale_factor(),
        _ => 1.0,
    };
    let under_cursor =
        window.cursor_position().ok().and_then(|p| window.monitor_from_point(p.x / unit, p.y / unit).ok().flatten());
    let Some(monitor) = under_cursor.or(window.current_monitor()?).or(window.primary_monitor()?) else {
        return Ok(());
    };
    // physical pixels, at the scale of the display being moved to rather than the one being left
    let (pos, size, scale) = (monitor.position(), monitor.size(), monitor.scale_factor());
    let x = pos.x as f64 + (size.width as f64 - WIDTH * scale) / 2.0;
    let y = pos.y as f64 + size.height as f64 * 0.22 - MARGIN * scale;
    // macOS places windows in points, and tao would convert pixels with the scale of the display being left
    #[cfg(target_os = "macos")]
    return window.set_position(tauri::LogicalPosition::new(x / scale, y / scale));
    #[cfg(not(target_os = "macos"))]
    window.set_position(tauri::PhysicalPosition::new(x as i32, y as i32))
}

// Where the glass goes, and how tall the window has to be to hold it, in CSS pixels. Off macOS the page draws its own
// surface, so only the height matters.
#[tauri::command]
fn layout(app: tauri::AppHandle, shapes: Vec<[f64; 4]>, height: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let done = on_panel(&app, move |panel| stage::layout(panel, shapes, height));
    #[cfg(not(target_os = "macos"))]
    let done = {
        let _ = shapes;
        app.get_webview_window("main").map_or(Ok(()), |w| w.set_size(tauri::LogicalSize::new(WIDTH, height)))
    };
    done.map_err(|e| e.to_string())
}

#[tauri::command]
fn hide_window(app: tauri::AppHandle) -> Result<(), String> {
    hide(&app).map_err(|e| e.to_string())
}

#[tauri::command]
fn show_window(app: tauri::AppHandle) -> Result<(), String> {
    show(&app).map_err(|e| e.to_string())
}

fn show(app: &tauri::AppHandle) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    if !window.is_visible()? {
        place(&window)?;
        app.emit("shown", ())?; // plays the page's part of the way in (App.css)
    }
    // not set_focus, which would activate the app and defeat the non-activating panel
    #[cfg(target_os = "macos")]
    return on_panel(app, stage::show);
    #[cfg(not(target_os = "macos"))]
    window.show().and_then(|_| window.set_focus())
}

// Apps launched from Finder don't inherit the shell's PATH, which is where claude/codex (and node) live.
#[cfg(unix)]
fn shell_path() -> Option<&'static str> {
    static PATH: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    PATH.get_or_init(|| {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let out = Command::new(shell)
            .args(["-ilc", "echo __PATH__$PATH"])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()?;
        // rc files may print their own lines; the marker picks ours
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .find_map(|l| l.strip_prefix("__PATH__"))
            .map(str::to_owned)
    })
    .as_deref()
}

// A process another thread can stop, also before it has started.
#[derive(Default)]
struct Run {
    stopped: bool,
    pid: Option<u32>, // only until the process is reaped: after that the number may be another one's
}

fn stop(run: &Mutex<Run>) {
    let mut run = run.lock().unwrap();
    run.stopped = true;
    // the CLIs installed by npm are a script around the real program, so everything the process started goes with it
    if let Some(pid) = run.pid {
        #[cfg(unix)]
        {
            unsafe extern "C" {
                fn kill(pid: i32, signal: i32) -> i32;
            }
            const SIGKILL: i32 = 9;
            unsafe { kill(-(pid as i32), SIGKILL) }; // negative: the process group `run_process` made
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let _ = Command::new("taskkill")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .creation_flags(0x0800_0000)
                .status();
        }
    }
}

// The answers being written, by the id the webview gave each request.
static RUNS: Mutex<std::collections::BTreeMap<String, Arc<Mutex<Run>>>> = Mutex::new(std::collections::BTreeMap::new());

// An id that is not there has finished, or not begun; the webview repeats the stop for one that begins after it.
#[tauri::command(async)]
fn cli_stop(id: String) {
    let run = RUNS.lock().unwrap().get(&id).cloned();
    if let Some(run) = run {
        stop(&run);
    }
}

// Runs the user's own claude/codex CLI, so their subscription login is used and never touched by this app.
fn run_cli(
    cli: &str,
    args: &[&str],
    input: &str,
    run: &Mutex<Run>,
    on_line: impl FnMut(&str),
) -> Result<String, String> {
    // The webview must not be able to start arbitrary programs.
    if cli != "claude" && cli != "codex" {
        return Err(format!("unknown CLI: {cli}"));
    }
    #[cfg(windows)]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        // npm installs .cmd shims, which only cmd resolves; CREATE_NO_WINDOW avoids a console flash.
        let mut cmd = Command::new("cmd");
        cmd.args(["/C", cli]).creation_flags(0x0800_0000);
        cmd
    };
    #[cfg(not(windows))]
    let mut cmd = Command::new(cli);
    #[cfg(unix)]
    if let Some(path) = shell_path() {
        cmd.env("PATH", path);
    }
    cmd.args(args).current_dir(std::env::temp_dir());
    run_process(cmd, cli, input, run, on_line)
}

// Hands over each line of the output as it comes, and returns all of it.
fn run_process(
    mut cmd: Command,
    cli: &str,
    input: &str,
    run: &Mutex<Run>,
    mut on_line: impl FnMut(&str),
) -> Result<String, String> {
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
    let mut child = {
        let mut run = run.lock().unwrap(); // held until the pid is in place, or a stop could fall in between
        if run.stopped {
            return Err("Stopped".into());
        }
        let child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Could not start `{cli}` ({e}). Install it and sign in first."))?;
        run.pid = Some(child.id());
        child
    };
    let (mut stdin, stdout, mut stderr) =
        (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    // each pipe has its own thread: with one of them full and unread, the CLI would wait forever
    let (stdout, stderr) = std::thread::scope(|threads| {
        // A CLI that exits early closes the pipe; its exit status below is the real error.
        threads.spawn(move || stdin.write_all(input.as_bytes()));
        let errors = threads.spawn(move || {
            let mut all = Vec::new();
            let _ = stderr.read_to_end(&mut all);
            all
        });
        let (mut stdout, mut all, mut start) = (std::io::BufReader::new(stdout), Vec::new(), 0);
        while stdout.read_until(b'\n', &mut all).is_ok_and(|n| n > 0) {
            on_line(&String::from_utf8_lossy(&all[start..]));
            start = all.len();
        }
        (all, errors.join().unwrap_or_default())
    });
    let status = loop {
        {
            let mut run = run.lock().unwrap(); // not `wait`, which would keep a stop out until the process ends by itself
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                run.pid = None;
                break status;
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    };
    let (stdout, stderr) = (
        String::from_utf8_lossy(&stdout).trim().to_string(),
        String::from_utf8_lossy(&stderr).trim().to_string(),
    );
    if status.success() {
        Ok(stdout)
    } else if stderr.is_empty() && stdout.is_empty() {
        Err(format!("`{cli}` failed ({status})"))
    } else {
        Err(if stderr.is_empty() { stdout } else { stderr })
    }
}

// for the short questions about the CLI itself, which nobody stops
fn ask_cli(cli: &str, args: &[&str]) -> Result<String, String> {
    run_cli(cli, args, "", &Mutex::default(), |_| ())
}

#[tauri::command(async)]
fn cli_status(cli: String) -> Result<(), String> {
    let signed_in = if cli == "claude" {
        let out = ask_cli(&cli, &["auth", "status"]).unwrap_or_default();
        serde_json::from_str::<serde_json::Value>(&out).is_ok_and(|v| v["loggedIn"] == true)
    } else {
        // exits non-zero when signed out
        ask_cli(&cli, &["login", "status"]).is_ok()
    };
    if signed_in {
        return Ok(());
    }
    // Tell a missing CLI apart from a signed-out one.
    ask_cli(&cli, &["--version"])?;
    let login = if cli == "claude" {
        "claude auth login"
    } else {
        "codex login"
    };
    Err(format!(
        "Not signed in. Run `{login}` in a terminal, then try again."
    ))
}

#[tauri::command(async)]
fn codex_models() -> Result<String, String> {
    ask_cli("codex", &["debug", "models"])
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Image {
    mime_type: String,
    data: String, // base64
}

// The formats both CLIs take. The extension lands in a temp file name, so it is never the webview's text.
fn image_ext(mime: &str) -> Result<&'static str, String> {
    match mime {
        "image/png" => Ok("png"),
        "image/jpeg" => Ok("jpg"),
        "image/gif" => Ok("gif"),
        "image/webp" => Ok("webp"),
        _ => Err(format!(
            "Subscriptions take PNG, JPEG, GIF or WebP images only, not {mime}"
        )),
    }
}

// What a line of `claude`'s stream-json says, where it matters here.
#[derive(Debug, PartialEq)]
enum ClaudeLine {
    Piece(String),
    Answer(Result<String, String>), // the "result" line at the end: the whole answer, or what went wrong
}

fn claude_line(line: &str) -> Option<ClaudeLine> {
    let line: serde_json::Value = serde_json::from_str(line).ok()?;
    if line["type"] == "result" {
        let text = line["result"].as_str().unwrap_or_default().to_string();
        return Some(ClaudeLine::Answer(if line["is_error"] == true { Err(text) } else { Ok(text) }));
    }
    // anything but a text delta, a piece of its thinking say, has no such field
    let piece = line["event"]["delta"]["text"].as_str().filter(|_| line["type"] == "stream_event")?;
    Some(ClaudeLine::Piece(piece.to_string()))
}

// `pieces` gets the answer as it is written, where the CLI gives it out that way (`codex exec` does not, with --json
// either). The empty one it starts with tells the webview that from here on `cli_stop` knows the id.
#[tauri::command(async)]
fn cli_ask(
    id: String,
    cli: String,
    model: String,
    effort: String,
    prompt: String,
    images: Vec<Image>,
    pieces: tauri::ipc::Channel<String>,
) -> Result<String, String> {
    let run = Arc::<Mutex<Run>>::default();
    RUNS.lock().unwrap().insert(id.clone(), run.clone());
    let _ = pieces.send(String::new());
    let answer = ask(&run, cli, model, effort, prompt, images, |piece| {
        let _ = pieces.send(piece); // fails only with the webview gone
    });
    RUNS.lock().unwrap().remove(&id);
    answer
}

fn ask(
    run: &Mutex<Run>,
    cli: String,
    model: String,
    effort: String,
    prompt: String,
    images: Vec<Image>,
    on_piece: impl Fn(String),
) -> Result<String, String> {
    // The effort becomes a command-line argument too: only the known levels pass, "" being the CLI's default.
    if !["", "low", "medium", "high", "xhigh", "max"].contains(&effort.as_str()) {
        return Err(format!("invalid effort: {effort}"));
    }
    // The model becomes a command-line argument: keep it to a plain name, never a flag.
    if !model.starts_with(|c: char| c.is_ascii_alphanumeric())
        || !model
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))
    {
        return Err(format!("invalid model name: {model}"));
    }
    let exts = images
        .iter()
        .map(|i| image_ext(&i.mime_type))
        .collect::<Result<Vec<_>, _>>()?;
    let model_args: &[&str] = if model == "default" {
        &[]
    } else {
        &["--model", &model]
    };
    // Chat only: no tools, no user customizations, nothing written to the CLI's session history.
    if cli == "claude" {
        let mut args = vec![
            "-p",
            "--safe-mode",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--tools",
            "",
            "--input-format",
            "stream-json", // the only way it takes images
            "--output-format",
            "stream-json",
            "--verbose", // stream-json output requires it
            "--include-partial-messages",
        ];
        args.extend(model_args);
        if !effort.is_empty() {
            args.extend(["--effort", &effort]);
        }
        let mut content: Vec<_> = images
            .iter()
            .map(|i| {
                serde_json::json!({
                    "type": "image",
                    "source": { "type": "base64", "media_type": i.mime_type, "data": i.data }
                })
            })
            .collect();
        content.push(serde_json::json!({ "type": "text", "text": prompt }));
        let input = serde_json::json!({ "type": "user", "message": { "role": "user", "content": content } });
        // A failed turn still reports through the stream, so look there before trusting the exit status.
        let mut answer = None;
        let (Ok(out) | Err(out)) = run_cli(&cli, &args, &format!("{input}\n"), run, |line| match claude_line(line) {
            Some(ClaudeLine::Piece(text)) => on_piece(text),
            Some(ClaudeLine::Answer(end)) => answer = Some(end),
            None => {}
        });
        // without its last line, the stream itself is nothing to show anyone
        let broken = || Err(if out.starts_with('{') { "`claude` ended before its answer did".into() } else { out });
        return answer.unwrap_or_else(broken);
    }
    // `codex exec` takes images as files only.
    static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let mut files = Vec::new();
    let result = (|| {
        for (image, ext) in images.iter().zip(exts) {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(&image.data)
                .map_err(|e| format!("unreadable image: {e}"))?;
            let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("some-ai-app-{}-{n}.{ext}", std::process::id()));
            files.push(path.to_string_lossy().into_owned());
            std::fs::write(&path, bytes).map_err(|e| format!("could not store image: {e}"))?;
        }
        let effort_config = format!("model_reasoning_effort=\"{effort}\"");
        let mut args = vec![
            "exec",
            "--skip-git-repo-check",
            "--ephemeral",
            "--sandbox",
            "read-only",
            "--color",
            "never",
        ];
        args.extend(model_args);
        if !effort.is_empty() {
            args.extend(["-c", &effort_config]);
        }
        // --image takes several values, so each file gets its own flag and they go last
        args.extend(files.iter().flat_map(|f| ["--image", f.as_str()]));
        run_cli(&cli, &args, &prompt, run, |_| ())
    })();
    for file in &files {
        let _ = std::fs::remove_file(file);
    }
    result
}

// Two presses of the tap key alone (left Command on macOS, Control elsewhere) in quick succession,
// with nothing else pressed since the first one (so Cmd+C then Cmd+V does not count).
// It fires on the second release, so a stray tap followed by Cmd+V does not count either.
#[derive(Default)]
struct DoubleTap {
    down: bool,
    first: Option<std::time::Instant>,
    second: Option<std::time::Instant>,
}

impl DoubleTap {
    const WINDOW: std::time::Duration = std::time::Duration::from_millis(400);

    // `tap`: the tap key is held; `other`: any other key, modifier or mouse button is in play.
    fn step(&mut self, tap: bool, other: bool, now: std::time::Instant) -> bool {
        let (pressed, released) = (tap && !self.down, !tap && self.down);
        self.down = tap;
        if other {
            (self.first, self.second) = (None, None);
        } else if pressed {
            match self.first.take() {
                Some(first) if now - first < Self::WINDOW => self.second = Some(now),
                _ => self.first = Some(now),
            }
        } else if released {
            // a second press held as long as the window is the start of a shortcut, not a tap
            return self.second.take().is_some_and(|second| now - second < Self::WINDOW);
        }
        false
    }
}

// shortcut: the keyboard is polled, which needs no Accessibility permission or input hook; a tap shorter than the poll is missed, move to an event tap if that shows
const POLL: std::time::Duration = std::time::Duration::from_millis(15);

// (the tap key is held, something else is in play), read from the OS-wide key state.
#[cfg(target_os = "macos")]
fn keys() -> (bool, bool) {
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventSourceFlagsState(state: i32) -> u64;
        fn CGEventSourceCounterForEventType(state: i32, event: u32) -> u32;
        fn CGEventSourceKeyState(state: i32, key: u16) -> bool;
    }
    const SESSION: i32 = 0; // kCGEventSourceStateCombinedSessionState
    const HID: i32 = 1; // kCGEventSourceStateHIDSystemState
    const DOWNS: [u32; 4] = [1, 3, 10, 25]; // left mouse, right mouse, key, other mouse
    const CMD: u64 = 0x10_0000;
    const LEFT_CMD: u16 = 0x37; // kVK_Command; the flags do not tell the two Command keys apart
    const MODIFIERS: u64 = 0x1E_0000; // shift, control, option, command
    // counted, not sampled: a key tapped between two polls still shows, however late the poll runs
    static SEEN: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let (mods, downs) = unsafe {
        (
            CGEventSourceFlagsState(SESSION) & MODIFIERS,
            // both states: the session one never sees a key the system takes as a hotkey (Cmd+Tab)
            [SESSION, HID].iter().flat_map(|&state| DOWNS.iter().map(move |&event| (state, event))).fold(
                0u32,
                |sum, (state, event)| sum.wrapping_add(CGEventSourceCounterForEventType(state, event)),
            ),
        )
    };
    let pressed = SEEN.swap(downs, std::sync::atomic::Ordering::Relaxed) != downs;
    let left = unsafe { CGEventSourceKeyState(SESSION, LEFT_CMD) };
    // Command held without the left key is the right one: something else
    (left, mods & !CMD != 0 || (mods != 0 && !left) || pressed)
}

#[cfg(windows)]
fn keys() -> (bool, bool) {
    #[link(name = "user32")]
    unsafe extern "system" {
        fn GetAsyncKeyState(key: i32) -> i16;
    }
    let down = |key: i32| unsafe { GetAsyncKeyState(key) } < 0;
    const CONTROL: [i32; 3] = [0x11, 0xA2, 0xA3]; // either, left, right
    // virtual keys 1 to 6 are the mouse buttons
    (down(CONTROL[0]), (1..0xFF).any(|key| !CONTROL.contains(&key) && down(key)))
}

// shortcut: X11 only, a Wayland compositor shows no app the keys pressed in another one; needs a desktop portal for global shortcuts when Wayland matters
#[cfg(target_os = "linux")]
fn keys() -> (bool, bool) {
    use std::ffi::{c_char, c_int, c_uint, c_ulong, c_void};
    #[link(name = "X11")]
    unsafe extern "C" {
        fn XOpenDisplay(name: *const c_char) -> *mut c_void;
        fn XDefaultRootWindow(display: *mut c_void) -> c_ulong;
        fn XKeysymToKeycode(display: *mut c_void, keysym: c_ulong) -> u8;
        fn XQueryKeymap(display: *mut c_void, keys: *mut c_char) -> c_int;
        fn XQueryPointer(
            display: *mut c_void,
            window: c_ulong,
            root: *mut c_ulong,
            child: *mut c_ulong,
            root_x: *mut c_int,
            root_y: *mut c_int,
            x: *mut c_int,
            y: *mut c_int,
            mask: *mut c_uint,
        ) -> c_int;
    }
    // one connection, used by the watcher thread only; 0 when there is no X server
    static DISPLAY: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    let display = *DISPLAY.get_or_init(|| unsafe { XOpenDisplay(std::ptr::null()) } as usize) as *mut c_void;
    if display.is_null() {
        return (false, false);
    }
    let mut down = [0 as c_char; 32]; // one bit per keycode
    let (mut window, mut position, mut mask) = (0, 0, 0);
    let control = unsafe {
        XQueryKeymap(display, down.as_mut_ptr());
        XQueryPointer(
            display,
            XDefaultRootWindow(display),
            &mut window,
            &mut window,
            &mut position,
            &mut position,
            &mut position,
            &mut position,
            &mut mask,
        );
        [XKeysymToKeycode(display, 0xFFE3), XKeysymToKeycode(display, 0xFFE4)] // Control_L, Control_R
    };
    let (mut tap, mut other) = (false, mask & 0x1F00 != 0); // the five mouse buttons
    for code in 0..=255u8 {
        if down[code as usize / 8] as u8 & (1 << (code % 8)) != 0 {
            if control.contains(&code) {
                tap = true;
            } else {
                other = true;
            }
        }
    }
    (tap, other)
}

// The display under the pointer; the primary one when the pointer cannot be placed.
fn capture(pointer: Option<(i32, i32)>) -> Result<Vec<u8>, String> {
    let monitor = match pointer.and_then(|(x, y)| xcap::Monitor::from_point(x, y).ok()) {
        Some(monitor) => monitor,
        None => xcap::Monitor::all()
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|m| m.is_primary().unwrap_or(false))
            .ok_or("no primary display")?,
    };
    let shot = monitor.capture_image().map_err(|e| e.to_string())?;
    // JPEG: a full-resolution PNG runs past the providers' per-image size limits
    let mut jpeg = Vec::new();
    image::DynamicImage::ImageRgba8(shot)
        .into_rgb8()
        .write_to(&mut std::io::Cursor::new(&mut jpeg), image::ImageFormat::Jpeg)
        .map_err(|e| e.to_string())?;
    Ok(jpeg)
}

// Captures the screen with the window hidden, so the chat is not in its own screenshot.
fn screenshot(app: &tauri::AppHandle) -> Result<(), String> {
    use base64::Engine;
    if app.get_webview_window("main").is_some_and(|w| w.is_visible().unwrap_or(false)) {
        hide(app).map_err(|e| e.to_string())?;
        // outlasts the fade out, CLOSE in stage.rs
        std::thread::sleep(std::time::Duration::from_millis(if cfg!(target_os = "macos") { 410 } else { 250 }));
    }
    // Tauri reports the pointer in pixels at the primary display's scale; xcap takes pixels on Windows, points elsewhere.
    let scale = match app.primary_monitor() {
        Ok(Some(primary)) if !cfg!(windows) => primary.scale_factor(),
        _ => 1.0,
    };
    let pointer = app.cursor_position().ok().map(|p| ((p.x / scale) as i32, (p.y / scale) as i32));
    let data = base64::engine::general_purpose::STANDARD.encode(capture(pointer)?);
    let handle = app.clone();
    // the macOS panel is AppKit: main thread only
    app.run_on_main_thread(move || {
        if let Err(e) = show(&handle).and_then(|_| handle.emit("screenshot", data)) {
            eprintln!("show screenshot failed: {e}");
        }
    })
    .map_err(|e| e.to_string())
}

// The double-tap setting; on until the webview says otherwise.
static DOUBLE_TAP: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

#[tauri::command]
fn set_double_tap(enabled: bool) {
    DOUBLE_TAP.store(enabled, std::sync::atomic::Ordering::Relaxed);
}

fn watch_double_tap(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        let mut tap = DoubleTap::default();
        loop {
            std::thread::sleep(POLL);
            let (key, other) = keys();
            if tap.step(key, other, std::time::Instant::now())
                && DOUBLE_TAP.load(std::sync::atomic::Ordering::Relaxed)
            {
                if let Err(e) = screenshot(&app) {
                    eprintln!("screenshot failed: {e}");
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        let _ = show(&handle).and_then(|_| handle.emit("screenshot-failed", e));
                    });
                }
            }
        }
    });
}

// The shortcut that toggles the window; the setting in the webview replaces the default one.
// None while none is registered (another app holds it), so asking for the same one again is a real retry.
struct ToggleShortcut(std::sync::Mutex<Option<Shortcut>>);

#[tauri::command]
fn set_shortcut(
    app: tauri::AppHandle,
    current: tauri::State<ToggleShortcut>,
    shortcut: String,
) -> Result<(), String> {
    let next: Shortcut = shortcut
        .parse()
        .map_err(|e| format!("unusable shortcut {shortcut}: {e}"))?;
    let mut current = current.0.lock().unwrap();
    if Some(next) == *current {
        return Ok(());
    }
    // New one first, so a failure leaves the old shortcut working.
    app.global_shortcut()
        .register(next)
        .map_err(|e| format!("could not use {shortcut} (held by another app?): {e}"))?;
    if let Some(old) = current.replace(next) {
        let _ = app.global_shortcut().unregister(old);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_bridge_rejects_untrusted_input() {
        assert!(ask_cli("sh", &["-c", "true"]).unwrap_err().starts_with("unknown CLI"));
        let refused = |cli: &str, model: &str, effort: &str, images, why: &str| {
            let error = ask(&Mutex::default(), cli.into(), model.into(), effort.into(), "hi".into(), images, |_| ());
            assert!(error.unwrap_err().contains(why), "{cli} {model} {effort}");
        };
        refused("sh", "default", "", vec![], "unknown CLI");
        refused("claude", "--dangerously-skip-permissions", "", vec![], "invalid model name");
        refused("claude", "a b", "", vec![], "invalid model name");
        refused("claude", "default", "--x", vec![], "invalid effort");
        // an image type is never passed through to a file name or the CLI
        let svg = Image {
            mime_type: "image/svg+xml".into(),
            data: String::new(),
        };
        refused("codex", "default", "", vec![svg], "images only");
    }

    #[cfg(unix)]
    fn sh(script: &str) -> Command {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", script]);
        cmd
    }

    #[cfg(unix)]
    fn alive(pid: &str) -> bool {
        Command::new("kill").args(["-0", pid]).stderr(Stdio::null()).status().unwrap().success()
    }

    #[cfg(unix)]
    #[test]
    fn stop_takes_the_whole_process_tree() {
        let run = Mutex::<Run>::default();
        let mut pids = Vec::new();
        let started = std::time::Instant::now();
        // as an npm shim does: a script that waits for the real program, which holds the pipes too
        let result = run_process(sh("sleep 30 & echo $$; echo $!; wait"), "sh", "", &run, |line| {
            pids.push(line.trim().to_string());
            if pids.len() == 2 {
                assert!(pids.iter().all(|pid| alive(pid)));
                stop(&run);
            }
        });
        assert!(result.is_err() && started.elapsed().as_secs() < 10);
        assert!(!alive(&pids[0]) && run.lock().unwrap().pid.is_none());
        // the grandchild is reaped by the system, a moment later
        while alive(&pids[1]) {
            assert!(started.elapsed().as_secs() < 10, "the grandchild is still running");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        stop(&run); // too late: there is no pid left to hit
    }

    #[cfg(unix)]
    #[test]
    fn stop_reaches_a_process_that_closed_its_output() {
        let run = Mutex::<Run>::default();
        std::thread::scope(|threads| {
            threads.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(300));
                stop(&run);
            });
            let started = std::time::Instant::now();
            assert!(run_process(sh("exec >&- 2>&-; sleep 30"), "sh", "", &run, |_| ()).is_err());
            assert!(started.elapsed().as_secs() < 10);
        });
    }

    #[cfg(unix)]
    #[test]
    fn stop_before_the_start_means_no_start() {
        let run = Mutex::<Run>::default();
        stop(&run);
        let mark = std::env::temp_dir().join(format!("astral-test-{}", std::process::id()));
        let script = format!("touch '{}'", mark.display());
        assert_eq!(run_process(sh(&script), "sh", "", &run, |_| ()), Err("Stopped".into()));
        assert!(!mark.exists());
    }

    #[test]
    fn a_request_leaves_no_entry() {
        let pieces = Arc::new(Mutex::new(0));
        let count = pieces.clone();
        let channel = tauri::ipc::Channel::new(move |_| {
            *count.lock().unwrap() += 1;
            assert!(RUNS.lock().unwrap().contains_key("leaves-no-entry"));
            Ok(())
        });
        let id = || "leaves-no-entry".to_string();
        assert!(cli_ask(id(), "sh".into(), "default".into(), "".into(), "hi".into(), vec![], channel).is_err());
        assert_eq!(*pieces.lock().unwrap(), 1);
        cli_stop(id()); // finished: nothing to stop, nothing kept
        assert!(!RUNS.lock().unwrap().contains_key("leaves-no-entry"));
    }

    // more than any pipe holds, in all three directions at once
    #[cfg(unix)]
    #[test]
    fn large_input_and_output_do_not_deadlock() {
        let input = "x".repeat(4_000_000);
        let script = "head -c 1000000 /dev/zero >&2; cat; head -c 1000000 /dev/zero >&2";
        let out = run_process(sh(script), "sh", &input, &Mutex::default(), |_| ());
        assert!(out.is_ok_and(|out| out == input));
    }

    // the strings the settings panel builds from a key press
    #[test]
    fn shortcut_setting_parses() {
        for s in ["Ctrl+Shift+KeyA", "Cmd+Option+Space", "Super+Alt+F5", "Ctrl+Digit1", "Alt+ArrowUp"] {
            assert!(s.parse::<Shortcut>().is_ok(), "{s}");
        }
        assert!("Ctrl+Nope".parse::<Shortcut>().is_err());
    }

    #[test]
    fn double_tap_needs_two_clean_quick_presses() {
        use std::time::{Duration, Instant};
        let ms = Duration::from_millis;
        let t = Instant::now();
        // press, release, press, release: fires on the second release
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(false, false, t + ms(80)));
        assert!(!tap.step(true, false, t + ms(200)));
        assert!(tap.step(false, false, t + ms(260)));
        // consumed: a third tap starts over
        assert!(!tap.step(true, false, t + ms(320)));
        assert!(!tap.step(false, false, t + ms(380)));
        // too slow
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(false, false, t + ms(80)));
        assert!(!tap.step(true, false, t + ms(500)));
        assert!(!tap.step(false, false, t + ms(560)));
        // a key went down while it was held (Cmd+C, Cmd+V)
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(true, true, t + ms(40)));
        assert!(!tap.step(false, false, t + ms(80)));
        assert!(!tap.step(true, false, t + ms(200)));
        assert!(!tap.step(false, false, t + ms(260)));
        // something else in between, or already held at the second press
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(false, true, t + ms(80)));
        assert!(!tap.step(true, false, t + ms(200)));
        assert!(!tap.step(false, false, t + ms(260)));
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(false, false, t + ms(80)));
        assert!(!tap.step(true, true, t + ms(200)));
        assert!(!tap.step(false, false, t + ms(260)));
        // a stray tap, then Cmd+V: the V arrives while the second press is held
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(false, false, t + ms(80)));
        assert!(!tap.step(true, false, t + ms(200)));
        assert!(!tap.step(true, true, t + ms(230)));
        assert!(!tap.step(false, false, t + ms(300)));
        // second press held too long
        let mut tap = DoubleTap::default();
        assert!(!tap.step(true, false, t));
        assert!(!tap.step(false, false, t + ms(80)));
        assert!(!tap.step(true, false, t + ms(200)));
        assert!(!tap.step(false, false, t + ms(700)));
    }

    // Needs Screen Recording permission on macOS: cargo test -- --ignored capture
    #[test]
    #[ignore]
    fn capture_returns_a_jpeg() {
        // by a point on the primary display, and by the fallback when the point is on none
        for pointer in [Some((10, 10)), Some((-999_999, -999_999)), None] {
            let jpeg = capture(pointer).unwrap();
            assert!(jpeg.starts_with(&[0xFF, 0xD8]) && jpeg.len() > 10_000, "{} bytes", jpeg.len());
        }
    }

    #[test]
    fn claude_line_reads_text_and_the_result() {
        use ClaudeLine::*;
        let delta = |delta: &str| {
            claude_line(&format!(
                r#"{{"type":"stream_event","event":{{"type":"content_block_delta","index":0,"delta":{delta}}}}}"#
            ))
        };
        assert_eq!(delta(r#"{"type":"text_delta","text":"Re\nd"}"#), Some(Piece("Re\nd".into())));
        assert_eq!(delta(r#"{"type":"thinking_delta","thinking":"hm"}"#), None);
        // the whole message comes once more after its pieces
        assert_eq!(claude_line(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Red"}]}}"#), None);
        let result = |error: bool| claude_line(&format!(r#"{{"type":"result","is_error":{error},"result":"Red"}}"#));
        assert_eq!(result(false), Some(Answer(Ok("Red".into()))));
        assert_eq!(result(true), Some(Answer(Err("Red".into()))));
        assert_eq!(claude_line("not json"), None);
    }

    // Needs both CLIs installed and signed in: cargo test -- --ignored
    #[test]
    #[ignore]
    fn subscriptions_see_images() {
        // 1x1 red PNG
        let red = || {
            Image {
            mime_type: "image/png".into(),
            data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==".into(),
        }
        };
        for cli in ["claude", "codex"] {
            let prompt = "What single color fills this image? Answer in one word.";
            let run = Mutex::default();
            let answer = ask(&run, cli.into(), "default".into(), "low".into(), prompt.into(), vec![red()], |_| ()).unwrap();
            assert!(answer.to_lowercase().contains("red"), "{cli}: {answer}");
        }
        assert!(codex_models().unwrap().contains("\"slug\""));
    }

    // Needs both CLIs installed and signed in: cargo test -- --ignored
    #[test]
    #[ignore]
    fn subscriptions_stream_and_stop() {
        let essay = "Write 200 words about rivers.";
        let pieces = std::cell::RefCell::new(Vec::new());
        let on_piece = |piece| pieces.borrow_mut().push((std::time::Instant::now(), piece));
        let answer = ask(&Mutex::default(), "claude".into(), "haiku".into(), "".into(), essay.into(), vec![], on_piece).unwrap();
        let pieces = pieces.into_inner();
        println!("claude: {} pieces, the first {:?} before the end", pieces.len(), pieces[0].0.elapsed());
        assert!(pieces.len() > 5);
        assert_eq!(pieces.into_iter().map(|(_, piece)| piece).collect::<String>().trim(), answer.trim());

        // stopped at the first piece, and codex, which gives out none, after a while
        for cli in ["claude", "codex"] {
            let run = Mutex::<Run>::default();
            let pid = Mutex::new(0);
            let halt = || {
                *pid.lock().unwrap() = run.lock().unwrap().pid.unwrap();
                stop(&run);
            };
            let started = std::time::Instant::now();
            std::thread::scope(|threads| {
                if cli == "codex" {
                    threads.spawn(|| {
                        std::thread::sleep(std::time::Duration::from_secs(2));
                        halt();
                    });
                }
                let model = if cli == "claude" { "haiku" } else { "default" };
                let once = std::cell::Cell::new(false);
                let on_piece = |_| {
                    if !once.replace(true) {
                        halt();
                    }
                };
                assert!(ask(&run, cli.into(), model.into(), "low".into(), essay.into(), vec![], on_piece).is_err());
            });
            let group = pid.lock().unwrap().to_string();
            let left = Command::new("pgrep").args(["-g", &group]).output().unwrap().stdout;
            println!("{cli}: pid {group}, over after {:?}, left: {:?}", started.elapsed(), String::from_utf8_lossy(&left));
            assert!(left.is_empty());
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_nspanel::init());
    builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            cli_status,
            cli_ask,
            cli_stop,
            codex_models,
            set_shortcut,
            set_double_tap,
            layout,
            hide_window,
            show_window,
            servers::dev_servers,
            servers::start_server,
            servers::stop_server,
            servers::stop_tab,
            servers::show_tab,
            servers::pick_folder,
            servers::project
        ])
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        if let Err(e) = toggle(app) {
                            eprintln!("toggle window failed: {e}");
                        }
                    }
                })
                .build(),
        )
        .setup(|app| {
            #[cfg(target_os = "macos")]
            {
                use tauri_nspanel::{StyleMask, WebviewWindowExt};
                let panel = app
                    .get_webview_window("main")
                    .ok_or("main window missing")?
                    .to_panel::<Overlay>()?;
                panel.add_style_mask(StyleMask::empty().nonactivating_panel().into())?;
                // stage.rs fades it; the system's own fade would play on top
                panel.as_panel().setAnimationBehavior(tauri_nspanel::objc2_app_kit::NSWindowAnimationBehavior::None);
            }
            // Accessory = no Dock icon, no app menu, not in Cmd+Tab.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            // Menu bar item on macOS, notification area on Windows: the only UI besides the shortcut.
            let menu = Menu::with_items(
                app,
                &[
                    &MenuItem::with_id(app, "servers", "Dev servers…", true, None::<&str>)?,
                    &MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?,
                    &MenuItem::with_id(app, "quit", "Quit Astral", true, None::<&str>)?,
                ],
            )?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().ok_or("app icon missing")?.clone())
                .tooltip("Astral")
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "servers" => {
                        if let Err(e) = show(app).and_then(|_| app.emit("open-servers", ())) {
                            eprintln!("open dev servers failed: {e}");
                        }
                    }
                    "settings" => {
                        if let Err(e) = show(app).and_then(|_| app.emit("open-settings", ())) {
                            eprintln!("open settings failed: {e}");
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            // Literal Control key, not Command.
            let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyA);
            // the webview asks for its shortcut again once it is up, and shows the error if that fails too
            let registered = app.global_shortcut().register(shortcut).ok().map(|_| shortcut);
            app.manage(ToggleShortcut(std::sync::Mutex::new(registered)));
            watch_double_tap(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
