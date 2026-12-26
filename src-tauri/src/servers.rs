// The dev servers running on this computer, and the saved ones, which run in Rex: a terminal app with a CLI.
use crate::{Run, run_process, stop};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, mpsc};
use std::time::Duration;

const SESSION: &str = "Dev servers";
const LOOK: Duration = Duration::from_secs(3); // the panel asks again every 2 s
const ACT: Duration = Duration::from_secs(20); // Rex may have to start its server first
const NOT_HERE: &str = "Dev servers are not available on this system.";

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Listening {
    pid: u32,
    ports: Vec<u16>,
    process: String,
    dir: String,
    tab: Option<String>,
}

#[derive(serde::Serialize)]
pub struct Tab {
    name: String,
    running: bool,
}

#[derive(serde::Serialize)]
pub struct Snapshot {
    listening: Vec<Listening>,
    tabs: Vec<Tab>,
    rex: bool,
}

// `run_process`, for a program that may never answer.
fn ask(cmd: Command, name: &str, limit: Duration) -> Result<String, String> {
    if cfg!(windows) {
        return Err(NOT_HERE.into());
    }
    let run = &Mutex::<Run>::default();
    let (done, waiting) = mpsc::channel::<()>();
    let out = std::thread::scope(|threads| {
        threads.spawn(move || {
            if waiting.recv_timeout(limit) == Err(mpsc::RecvTimeoutError::Timeout) {
                stop(run);
            }
        });
        let out = run_process(cmd, name, "", run, |_| ());
        drop(done);
        out
    });
    if out.is_err() && run.lock().unwrap().stopped {
        return Err(format!("`{name}` did not answer. Try again."));
    }
    out
}

type Parents = BTreeMap<u32, u32>;

fn parse_ps(out: &str) -> Parents {
    let pair = |line: &str| {
        let mut ids = line.split_whitespace().map(str::parse);
        Some((ids.next()?.ok()?, ids.next()?.ok()?))
    };
    out.lines().filter_map(pair).collect()
}

// The process itself, then its parent, and so on.
fn lineage(parents: &Parents, pid: u32) -> impl Iterator<Item = u32> {
    // the bound: `ps` reads one process after the other, so the numbers may not add up to a tree
    std::iter::successors(Some(pid), |pid| parents.get(pid).copied().filter(|&parent| parent > 1)).take(64)
}

#[derive(Default)]
struct Process {
    name: String,
    files: Vec<(String, String)>, // descriptor ("cwd", "txt" or a number), name
}

fn parse_lsof(out: &str) -> BTreeMap<u32, Process> {
    let mut all = BTreeMap::<u32, Process>::new();
    let (mut pid, mut fd) = (0, "");
    for line in out.lines().filter(|line| line.is_char_boundary(1)) {
        let (field, value) = line.split_at(1);
        match field {
            "p" => pid = value.parse().unwrap_or(0),
            "c" => all.entry(pid).or_default().name = value.into(),
            "f" => fd = value,
            "n" => all.entry(pid).or_default().files.push((fd.into(), value.into())),
            _ => {}
        }
    }
    all.remove(&0);
    all
}

fn lsof(args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new("sh");
    // it exits with 1 when there is nothing to list too, or a process has ended since
    cmd.args(["-c", r#"lsof -nPw -a -u "$(id -u)" -F pcfn "$@"; [ $? -le 1 ]"#, "lsof"]).args(args);
    // in the C locale, which apps opened from Finder get, it writes é as \xc3\xa9
    cmd.env("LC_ALL", if cfg!(target_os = "macos") { "en_US.UTF-8" } else { "C.UTF-8" });
    ask(cmd, "lsof", LOOK)
}

// Apps have helpers that listen too, some of them with a project as their folder.
fn in_app(executable: &str) -> bool {
    let bundle = executable.split('/').rfind(|part| part.ends_with(".app"));
    bundle.is_some_and(|app| app != "Python.app") // python itself, as macOS frameworks install it
}

fn project_dir<'a>(cwd: &'a Path, home: &Path) -> &'a Path {
    const MARKS: [&str; 10] = [
        "package.json",
        "Cargo.toml",
        "go.mod",
        "pyproject.toml",
        "requirements.txt",
        "Gemfile",
        "composer.json",
        "deno.json",
        "mix.exs",
        ".git",
    ];
    let mut below_home = cwd.ancestors().take_while(|dir| *dir != home);
    below_home.find(|dir| MARKS.iter().any(|mark| dir.join(mark).exists())).unwrap_or(cwd)
}

fn servers(sockets: &str, files: &str, parents: &Parents, home: &Path) -> Vec<Listening> {
    let files = parse_lsof(files);
    let mut found = BTreeMap::new();
    for (pid, process) in parse_lsof(sockets) {
        let ports: BTreeSet<u16> =
            process.files.iter().filter_map(|(_, name)| name.rsplit_once(':')?.1.parse().ok()).collect();
        let file = |kind| Some(&files.get(&pid)?.files.iter().find(|(fd, _)| fd == kind)?.1);
        let (Some(cwd), Some(executable)) = (file("cwd"), file("txt")) else {
            continue; // ended in between
        };
        let cwd = Path::new(cwd);
        if pid > 1 && pid != std::process::id() && cwd != home && cwd.starts_with(home) && !in_app(executable) {
            found.insert(pid, (process.name, ports, project_dir(cwd, home).to_string_lossy().into_owned()));
        }
    }
    let mut all = Vec::new();
    for (&pid, (name, ports, dir)) in &found {
        // a socket shared with a parent (node's cluster, a reloader) is the parent's: ending that one ends them all
        let above: BTreeSet<_> =
            lineage(parents, pid).skip(1).filter_map(|pid| found.get(&pid)).flat_map(|(_, ports, _)| ports).collect();
        let ports: Vec<_> = ports.iter().filter(|port| !above.contains(port)).copied().collect();
        if !ports.is_empty() {
            all.push(Listening { pid, ports, process: name.clone(), dir: dir.clone(), tab: None });
        }
    }
    all.sort_by(|a, b| (&a.dir, &a.ports).cmp(&(&b.dir, &b.ports)));
    all
}

fn listening() -> Result<(Vec<Listening>, Parents), String> {
    let home = std::env::home_dir().and_then(|home| home.canonicalize().ok()).ok_or("no home folder")?;
    let sockets = lsof(&["-iTCP", "-sTCP:LISTEN"])?;
    let pids: Vec<_> = parse_lsof(&sockets).keys().map(u32::to_string).collect();
    if pids.is_empty() {
        return Ok(Default::default());
    }
    let files = lsof(&["-p", &pids.join(","), "-d", "cwd,txt"])?;
    let mut ps = Command::new("ps");
    ps.args(["-axo", "pid=,ppid="]);
    let parents = parse_ps(&ask(ps, "ps", LOOK)?);
    Ok((servers(&sockets, &files, &parents, &home), parents))
}

fn rex_path() -> Result<PathBuf, String> {
    #[cfg(not(unix))]
    return Err(NOT_HERE.into());
    #[cfg(unix)]
    {
        let in_apps = |apps: PathBuf| apps.join("Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex");
        let apps = [Some("/Applications".into()), std::env::home_dir().map(|home| home.join("Applications"))];
        let on_path = || {
            std::env::split_paths(crate::shell_path()?).map(|dir| dir.join("rex")).find(|path| path.is_file())
        };
        let app = apps.into_iter().flatten().map(in_apps).find(|path| path.is_file());
        app.or_else(on_path).ok_or("Rex was not found. Install it in the Applications folder, then try again.".into())
    }
}

fn rex(limit: Duration, args: &[&str]) -> Result<String, String> {
    let mut cmd = Command::new(rex_path()?);
    // only what the user asks for may start Rex's server, never a look at it
    cmd.arg(format!("--autostart={}", limit == ACT)).args(args);
    ask(cmd, "rex", limit).map_err(|e| e.trim_start_matches("Error: ").into())
}

fn json(out: &str) -> Result<Value, String> {
    serde_json::from_str(out).map_err(|e| format!("Rex gave an unexpected answer ({e})."))
}

fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn session_id(sessions: &Value, label: &str) -> Option<String> {
    let session = items(&sessions["sessions"]).find(|session| session["label"] == label)?;
    session["session_id"].as_str().map(str::to_owned)
}

#[derive(Debug, PartialEq)]
struct RexTab {
    window: String,
    name: String,
    block: String,
    panes: usize,
    pid: Option<u32>, // of its command, until that exits
}

fn rex_tabs(session: &Value) -> Vec<RexTab> {
    let tab = |window: &Value| {
        let blocks: Vec<_> = items(&window["layers"]).flat_map(|layer| items(&layer["blocks"])).collect();
        let terminals = blocks.iter().filter(|block| block["creator_name"] == "com.superlogical.terminal");
        Some(RexTab {
            window: window["window_id"].as_str()?.into(),
            name: window["label"].as_str()?.into(),
            // the ids grow with time: a later one is a pane the user split off
            block: terminals.filter_map(|block| block["block_id"].as_str()).min()?.into(),
            panes: blocks.len(),
            pid: None,
        })
    };
    items(&session["windows"]).filter_map(tab).collect()
}

fn running(process: &Value) -> Option<u32> {
    process["child"]["pid"].as_u64().filter(|_| process["last_exit"].is_null())?.try_into().ok()
}

// The id of the session with that label, and its tabs.
fn look(session: &str, limit: Duration) -> Result<Option<(String, Vec<RexTab>)>, String> {
    let Some(id) = session_id(&json(&rex(limit, &["ls", "--json"])?)?, session) else {
        return Ok(None);
    };
    let mut tabs = rex_tabs(&json(&rex(LOOK, &["session", "inspect", &id, "--json"])?)?);
    let asked: Result<(), String> = std::thread::scope(|threads| {
        let ask = |tab: &mut RexTab| {
            tab.pid = running(&json(&rex(LOOK, &["block", "call", "-s", &id, "-b", &tab.block, "process"])?)?);
            Ok(())
        };
        let asked: Vec<_> = tabs.iter_mut().map(|tab| threads.spawn(move || ask(tab))).collect();
        asked.into_iter().try_for_each(|asked| asked.join().unwrap())
    });
    asked.map(|()| Some((id, tabs)))
}

// The session's id and the tab of that name.
fn find(session: &str, name: &str) -> Result<(String, RexTab), String> {
    let missing = || format!("“{name}” has no tab in Rex. Start it first.");
    let (id, tabs) = look(session, LOOK)?.ok_or_else(missing)?;
    let tab = tabs.into_iter().filter(|tab| tab.name == name).max_by_key(|tab| tab.pid.is_some());
    Ok((id, tab.ok_or_else(missing)?))
}

fn snapshot(session: &str) -> Result<Snapshot, String> {
    let rex = rex_path().is_ok();
    let (listening, found) = std::thread::scope(|threads| {
        let found = threads.spawn(|| look(session, LOOK));
        (listening(), found.join().unwrap())
    });
    let (mut listening, parents) = listening?;
    // a Rex that fails has no tabs to show, which is no reason to hide the servers
    let found = found.ok().flatten().map(|(_, tabs)| tabs).unwrap_or_default();
    for server in &mut listening {
        let tab = lineage(&parents, server.pid).find_map(|pid| found.iter().find(|tab| tab.pid == Some(pid)));
        server.tab = tab.map(|tab| tab.name.clone());
    }
    let mut tabs = Vec::<Tab>::new();
    for RexTab { name, pid, .. } in found {
        match tabs.iter_mut().find(|tab| tab.name == name) {
            Some(tab) => tab.running |= pid.is_some(),
            None => tabs.push(Tab { name, running: pid.is_some() }),
        }
    }
    Ok(Snapshot { listening, tabs, rex })
}

fn start(session: &str, name: &str, dir: &str, command: &str) -> Result<(), String> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err("The name of a server cannot be empty or start with “-”.".into()); // Rex would read an option
    }
    if command.trim().is_empty() {
        return Err(format!("“{name}” has no command to run."));
    }
    // Rex would start it in the home folder instead
    if !Path::new(dir).is_absolute() || !Path::new(dir).is_dir() {
        return Err(format!("The folder {dir} does not exist."));
    }
    // one at a time, or a double click finds no tab twice
    static STARTING: Mutex<()> = Mutex::new(());
    let _one = STARTING.lock().unwrap();
    let found = look(session, ACT)?;
    let (id, old) = match &found {
        Some((id, tabs)) => (Some(id), tabs.iter().filter(|tab| tab.name == name).collect()),
        None => (None, vec![]),
    };
    if old.iter().any(|tab| tab.pid.is_some()) {
        return Ok(());
    }
    if old.iter().any(|tab| tab.panes > 1) {
        return Err(format!("The tab “{name}” in Rex has other panes in it. Close that tab, then try again."));
    }
    let mut args = match id {
        Some(id) => vec!["window", "new", name, "-s", id, "--focus=false"],
        None => vec!["new", session, "--window", name],
    };
    // The user's own shell with its startup files, as in a terminal: node often comes from there. Rex's `--interactive`
    // is not enough: oh-my-zsh stops there to ask about an update, and Rex does not pass on `--env` to turn that off.
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
    args.extend(["-c", dir, "--keep-open", "--json", "--shell=none", "--"]);
    args.extend(["/usr/bin/env", "DISABLE_AUTO_UPDATE=true", &shell, "-ilc", command]);
    rex(ACT, &args)?;
    // last, as a session ends with its last tab
    if let Some(id) = id {
        for tab in old {
            rex(ACT, &["window", "close", "-s", id, &tab.window])?;
        }
    }
    Ok(())
}

fn end(pid: u32, port: u16) -> Result<(), String> {
    if !listening()?.0.iter().any(|server| server.pid == pid && server.ports.contains(&port)) {
        return Err(format!("That server no longer listens on port {port}."));
    }
    let mut kill = Command::new("kill");
    kill.args(["-TERM", &pid.to_string()]);
    ask(kill, "kill", LOOK).map(|_| ())
}

fn interrupt(session: &str, name: &str) -> Result<(), String> {
    let (id, tab) = find(session, name)?;
    if tab.pid.is_some() {
        rex(LOOK, &["send-key", "-s", &id, "-b", &tab.block, "ctrl+c"])?;
    }
    Ok(())
}

// The Rex app on this computer; others can be connected from afar.
fn app_client(clients: &Value) -> Option<&str> {
    let here = |client: &&Value| client["info"]["kind"] == "app" && client["principal"]["transport"] == "unix";
    items(&clients["clients"]).find(here)?["client_id"].as_str()
}

fn show(session: &str, name: &str) -> Result<(), String> {
    const REFUSED: &str = "Rex is open, but does not let Astral choose the tab. \
        Turn on Remote Control in Rex's settings: General, Client Info.";
    let (id, tab) = find(session, name)?;
    if cfg!(target_os = "macos") {
        let mut open = Command::new("open");
        open.args(["-a", "Rex"]);
        ask(open, "open", LOOK)?;
    }
    // an app that was not open yet takes a moment to connect
    for _ in 0..15 {
        let clients = json(&rex(LOOK, &["client", "ls", "--json"])?)?;
        if let Some(client) = app_client(&clients) {
            let (session, window) = (format!("session_id={id}"), format!("window_id={}", tab.window));
            let shown = rex(LOOK, &["-C", client, "do", "session.select", &session, &window]);
            return shown.map(|_| ()).map_err(|e| if e.contains("Remote Control") { REFUSED.into() } else { e });
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Err("Rex did not open.".into())
}

#[derive(Debug, PartialEq, serde::Serialize)]
pub struct Project {
    name: String,
    commands: Vec<String>,
}

fn commands(package: &Value, manager: &str) -> Vec<String> {
    const LIKELY: [&str; 6] = ["dev", "start", "serve", "develop", "storybook", "preview"];
    let mut scripts: Vec<_> = package["scripts"]
        .as_object()
        .into_iter()
        .flat_map(|scripts| scripts.keys())
        // it becomes part of a shell line
        .filter(|name| name.chars().all(|c| c.is_ascii_alphanumeric() || ":-_./".contains(c)))
        .filter_map(|name| {
            let rank = |name: &str| LIKELY.iter().position(|likely| *likely == name);
            // after the plain ones their variants, such as dev:web
            let variant = || rank(name.split([':', '-', '_', '.', '/']).next()?).map(|rank| rank + LIKELY.len());
            Some((rank(name).or_else(variant)?, name))
        })
        .collect();
    scripts.sort();
    scripts.into_iter().map(|(_, name)| format!("{manager} run {name}")).collect()
}

fn package_manager(dir: &Path, home: Option<&Path>) -> &'static str {
    const LOCKS: [(&str, &str); 6] = [
        ("pnpm-lock.yaml", "pnpm"),
        ("yarn.lock", "yarn"),
        ("bun.lock", "bun"),
        ("bun.lockb", "bun"),
        ("package-lock.json", "npm"),
        ("npm-shrinkwrap.json", "npm"),
    ];
    // a workspace has its lockfile further up
    let mut dirs = dir.ancestors().take_while(|dir| Some(*dir) != home);
    dirs.find_map(|dir| LOCKS.iter().find(|(lock, _)| dir.join(lock).is_file())).map_or("npm", |(_, manager)| manager)
}

#[tauri::command(async)]
pub fn project(dir: String) -> Project {
    let dir = Path::new(&dir);
    let package = std::fs::read_to_string(dir.join("package.json")).unwrap_or_default();
    let package: Value = serde_json::from_str(&package).unwrap_or_default();
    let name = package["name"].as_str().filter(|name| !name.is_empty()).map(str::to_owned);
    Project {
        name: name.unwrap_or_else(|| dir.file_name().unwrap_or_default().to_string_lossy().into_owned()),
        commands: commands(&package, package_manager(dir, std::env::home_dir().as_deref())),
    }
}

#[tauri::command(async)]
pub fn dev_servers() -> Result<Snapshot, String> {
    snapshot(SESSION)
}

#[tauri::command(async)]
pub fn start_server(name: String, dir: String, command: String) -> Result<(), String> {
    start(SESSION, &name, &dir, &command)
}

#[tauri::command(async)]
pub fn stop_server(pid: u32, port: u16) -> Result<(), String> {
    end(pid, port)
}

#[tauri::command(async)]
pub fn stop_tab(name: String) -> Result<(), String> {
    interrupt(SESSION, &name)
}

#[tauri::command(async)]
pub fn show_tab(name: String) -> Result<(), String> {
    show(SESSION, &name)
}

#[tauri::command(async)]
pub fn pick_folder(window: tauri::WebviewWindow) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    // attached to the window: without a parent it would go to any of the app's windows, such as the tray's
    let folder = window.dialog().file().set_parent(&window).blocking_pick_folder()?;
    Some(folder.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOME: &str = "/nowhere/me";

    #[test]
    fn servers_are_the_projects_that_listen() {
        let sockets = "p10\ncnode\nf26\nn[::1]:1420\nf27\nn127.0.0.1:1420\nf28\nn*:9229\n\
            p11\ncnode\nf26\nn[::1]:1420\nf30\nn*:3001\n\
            p12\ncnode\nf26\nn[::1]:1420\n\
            p20\ncclaude\nf14\nn127.0.0.1:53465\n\
            p30\ncPython\nf3\nn*:8000\n\
            p40\ncrapportd\nf3\nn*:52679\n\
            p50\ncnode\nf3\nn*:4000\n\
            p60\ncgone\nf3\nn*:4001\n\
            p70\ncnode\nf3\nn*:4002\n";
        let files = "p10\nfcwd\nn/nowhere/me/a b/é\nftxt\nn/opt/node\nftxt\nn/usr/lib/dyld\n\
            p11\nfcwd\nn/nowhere/me/a b/é\nftxt\nn/opt/node\n\
            p12\nfcwd\nn/nowhere/me/a b/é\nftxt\nn/opt/node\n\
            p20\nfcwd\nn/nowhere/me/a b/é\nftxt\nn/nowhere/me/Library/x y/claude.app/Contents/MacOS/claude\n\
            p30\nfcwd\nn/nowhere/me/site\nftxt\nn/Applications/Xcode.app/x/Python.app/Contents/MacOS/Python\n\
            p40\nfcwd\nn/\nftxt\nn/usr/libexec/rapportd\n\
            p50\nfcwd\nn/nowhere/me\nftxt\nn/opt/node\n\
            p70\nfcwd\nn/nowhere/meandyou/site\nftxt\nn/opt/node\n";
        let parents = parse_ps("    1     0\n   10     1\n   11    10\n   12    11\n   20     1\n   30     1\n");
        let server = |pid, ports: &[u16], process: &str, dir: &str| Listening {
            pid,
            ports: ports.into(),
            process: process.into(),
            dir: dir.into(),
            tab: None,
        };
        assert_eq!(
            servers(sockets, files, &parents, Path::new(HOME)),
            [
                server(10, &[1420, 9229], "node", "/nowhere/me/a b/é"), // both protocols, one port
                server(11, &[3001], "node", "/nowhere/me/a b/é"),       // the port shared with its parent is left out
                server(30, &[8000], "Python", "/nowhere/me/site"),
            ]
        );
        assert_eq!(lineage(&parents, 12).collect::<Vec<_>>(), [12, 11, 10]);
        // not what `lsof` writes
        assert!(parse_lsof("é\n\nn*:80\nlsof: no").is_empty());
    }

    #[test]
    fn rex_answers_are_read() {
        let list = r#"{"sessions":[{"session_id":"session:1","label":"mine"},
            {"session_id":"session:2","label":"Dev servers"},{"session_id":"session:3","label":"Dev servers"}]}"#;
        let list = json(list).unwrap();
        assert_eq!(session_id(&list, SESSION).as_deref(), Some("session:2"));
        assert_eq!(session_id(&list, "dev"), None);
        let session = r#"{"windows":[
            {"window_id":"window:1","label":"web","layers":[{"blocks":[
                {"block_id":"block:9","creator_name":"com.superlogical.terminal"},
                {"block_id":"block:3","creator_name":"com.superlogical.terminal"},
                {"block_id":"block:1","creator_name":"other"}]}]},
            {"window_id":"window:2","label":"no terminal","layers":[{"blocks":[{"block_id":"b","creator_name":"other"}]}]}]}"#;
        let web =
            RexTab { window: "window:1".into(), name: "web".into(), block: "block:3".into(), panes: 3, pid: None };
        assert_eq!(rex_tabs(&json(session).unwrap()), [web]);
        let pid = |process| running(&json(process).unwrap());
        assert_eq!(pid(r#"{"last_exit":null,"child":{"pid":7}}"#), Some(7));
        assert_eq!(pid(r#"{"last_exit":{"exit_code":0}}"#), None);
        let clients = r#"{"clients":[{"client_id":"c1","principal":{"transport":"unix"}},
            {"client_id":"c2","info":{"kind":"app"},"principal":{"transport":"tailnet"}},
            {"client_id":"c3","info":{"kind":"app"},"principal":{"transport":"unix"}}]}"#;
        assert_eq!(app_client(&json(clients).unwrap()), Some("c3"));
        assert!(json("Error: no").is_err());
    }

    #[test]
    fn unusable_servers_are_refused_before_rex() {
        let refused = |name: &str, dir: &str, command: &str| start("unused", name, dir, command).unwrap_err();
        assert!(refused("--focus", "/", "true").contains("cannot"));
        assert!(refused(" ", "/", "true").contains("cannot"));
        assert!(refused("web", "/nowhere", "true").contains("/nowhere does not exist"));
        assert!(refused("web", "src", "true").contains("does not exist"));
        assert!(refused("web", "/", " ").contains("no command"));
    }

    #[cfg(unix)]
    #[test]
    fn a_program_that_never_answers_is_given_up() {
        let started = std::time::Instant::now();
        let mut sleep = Command::new("sleep");
        sleep.arg("30");
        assert!(ask(sleep, "sleep", Duration::from_millis(100)).unwrap_err().contains("did not answer"));
        assert!(started.elapsed().as_secs() < 10);
    }

    #[test]
    fn a_project_suggests_its_commands() {
        let root = std::env::temp_dir().join(format!("astral-project-{}", std::process::id()));
        let web = root.join("apps/web");
        std::fs::create_dir_all(&web).unwrap();
        let of = |dir: &Path| project(dir.to_str().unwrap().into());
        assert_eq!(of(&web), Project { name: "web".into(), commands: vec![] });
        let package = r#"{"name":"@me/site","scripts":{"build":"x","build-storybook":"x","dev:web":"x","start":"x",
            "storybook":"x","predev":"x","dev":"x","dev; true":"x"}}"#;
        std::fs::write(web.join("package.json"), package).unwrap();
        let commands = ["dev", "start", "storybook", "dev:web"].map(|script| format!("npm run {script}"));
        assert_eq!(of(&web), Project { name: "@me/site".into(), commands: commands.into() });
        std::fs::write(root.join("pnpm-lock.yaml"), "").unwrap();
        assert_eq!(of(&web).commands[0], "pnpm run dev");
        std::fs::write(web.join("bun.lock"), "").unwrap();
        assert_eq!(of(&web).commands[0], "bun run dev");
        assert_eq!(project_dir(&web.join("src"), &std::env::temp_dir()), web);
        std::fs::remove_dir_all(root).unwrap();
    }

    // Needs Rex, and uses a session of its own in it: cargo test -- --ignored --nocapture real_rex
    #[cfg(target_os = "macos")]
    #[test]
    #[ignore]
    fn servers_run_in_a_real_rex() {
        let session = &format!("Astral test {}", std::process::id());
        let sessions = || json(&rex(LOOK, &["ls", "--json"]).unwrap()).unwrap();
        let before = sessions();
        assert_eq!(session_id(&before, session), None);
        let home = std::env::home_dir().unwrap().canonicalize().unwrap();
        let dir = home.join(format!("astral test é {}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        // whatever fails, only what this test made is taken away again
        struct Clean<'a>(&'a str, &'a Path);
        impl Drop for Clean<'_> {
            fn drop(&mut self) {
                if let Some(id) = session_id(&json(&rex(LOOK, &["ls", "--json"]).unwrap()).unwrap(), self.0) {
                    rex(LOOK, &["kill", &id]).unwrap();
                }
                std::fs::remove_dir(self.1).unwrap();
            }
        }
        let clean = Clean(session, &dir);
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let command = format!("cd . && python3 -m http.server {port}; true");
        let (name, dir) = ("a 'b' $c", dir.to_str().unwrap());
        let begin = || start(session, name, dir, &command);
        let look = || {
            let started = std::time::Instant::now();
            let now = snapshot(session).unwrap();
            println!("dev_servers: {:?}, {} listening", started.elapsed(), now.listening.len());
            now
        };
        let until = |up: bool| {
            for _ in 0..100 {
                let now = look();
                let ours = now.listening.into_iter().find(|server| server.ports.contains(&port));
                if ours.is_some() == up && now.tabs.iter().any(|tab| tab.name == name && tab.running == up) {
                    return ours;
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            panic!("the server is not {}", if up { "up" } else { "down" });
        };
        let tabs = || super::look(session, LOOK).unwrap().unwrap().1;

        // twice at once, as a double click does
        std::thread::scope(|threads| [threads.spawn(begin), threads.spawn(begin)].map(|t| t.join().unwrap().unwrap()));
        let server = until(true).unwrap();
        println!("started: {server:?}");
        assert_eq!((server.dir.as_str(), server.tab.as_deref()), (dir, Some(name)));
        begin().unwrap();
        let first = tabs();
        assert_eq!(first.len(), 1);
        assert_eq!(until(true).unwrap().pid, server.pid);

        interrupt(session, name).unwrap();
        until(false);
        interrupt(session, name).unwrap(); // stopped already
        assert!(end(server.pid, port).unwrap_err().contains("no longer"));

        begin().unwrap();
        let again = until(true).unwrap();
        assert_ne!(again.pid, server.pid);
        let second = tabs();
        assert!(second.len() == 1 && second[0].window != first[0].window);

        assert!(end(again.pid, port.wrapping_add(1)).is_err()); // the right process, another port
        assert!(end(std::process::id(), port).is_err() && end(1, port).is_err() && end(0, port).is_err());
        until(true);
        end(again.pid, port).unwrap();
        until(false);

        // brings Rex to the front, so only when asked for
        if std::env::var_os("SHOW").is_some() {
            println!("show_tab: {:?}", show(session, name));
        }
        drop(clean);
        assert_eq!(sessions(), before);
    }
}
