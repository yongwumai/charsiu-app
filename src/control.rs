//! `herdr-app do <command> [--arg value ... | json]`, `herdr-app ls`, `herdr-app commands`
//! and `herdr-app status`: drive a running window from a shell (agents, tests)
//! over `$HERDR_APP_HOME/herdr-app.sock`, one JSON line each way.

use crate::mods::{self, Request};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::net::{UnixListener, UnixStream};
#[cfg(windows)]
use uds_windows::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::time::Duration;

fn reply_timeout(cmd: &Value) -> Duration {
    if cmd.get("shot").is_some() {
        return Duration::from_secs(30);
    }
    if let Some(name) = cmd.get("do").and_then(Value::as_str) {
        let name = crate::keys::current(name);
        let action = name.split_once(':').map_or(name.as_str(), |(action, _)| action);
        if matches!(action, "space.new" | "tab.new" | "pane.split" | "terminal.open") {
            // Two folders, each with a possible shell fallback, at up to 10s per call.
            return Duration::from_secs(45);
        }
    }
    Duration::from_secs(5)
}

fn socket() -> PathBuf {
    mods::app_dir().join("charsiu.sock")
}

/// Serves the control socket for this process, dynamically routing each request
/// to either `--window <id>` or the currently active OS window.
pub fn listen() {
    let path = socket();
    if UnixStream::connect(&path).is_ok() {
        tracing::warn!("another Charsiu is serving {}; `charsiu do` goes there", path.display());
        return;
    }
    let _ = std::fs::remove_file(&path);
    let listener = match UnixListener::bind(&path) {
        Ok(l) => l,
        Err(e) => return tracing::warn!("cannot serve {}: {e}", path.display()),
    };
    let _ = std::thread::Builder::new().name("herdr-app-control".into()).spawn(move || {
        for stream in listener.incoming().flatten() {
            std::thread::spawn(move || serve(stream));
        }
    });
}

fn serve(stream: UnixStream) {
    let mut line = String::new();
    if BufReader::new(&stream).read_line(&mut line).is_err() {
        return;
    }
    let reply = match serde_json::from_str::<Value>(&line) {
        Ok(cmd) if cmd.get("windows").is_some() => list_windows(),
        Ok(cmd) => {
            let target = match cmd.get("window").and_then(Value::as_u64) {
                Some(id) => mods::window_sender(id).ok_or_else(|| json!({ "error": format!("no window {id}") })),
                None => mods::active_sender().ok_or_else(|| json!({ "error": "no Herdr window is open" })),
            };
            match target {
                Ok(tx) => {
                    let timeout = reply_timeout(&cmd);
                    let (reply_tx, reply_rx) = std::sync::mpsc::channel();
                    let _ = tx.send_blocking(Request::Control { cmd, reply: reply_tx });
                    reply_rx.recv_timeout(timeout).unwrap_or_else(|_| json!({ "error": "the window did not answer" }))
                }
                Err(error) => error,
            }
        }
        Err(e) => json!({ "error": format!("bad request: {e}") }),
    };
    let _ = (&stream).write_all(format!("{reply}\n").as_bytes());
}

fn list_windows() -> Value {
    let mut out = Vec::new();
    for (id, slot, active) in mods::window_list() {
        let mut entry = json!({ "id": id, "slot": slot, "active": active });
        if let Some(tx) = mods::window_sender(id) {
            let (reply_tx, reply_rx) = std::sync::mpsc::channel();
            let _ = tx.send_blocking(Request::Control { cmd: json!({ "window_summary": true }), reply: reply_tx });
            if let Ok(Value::Object(extra)) = reply_rx.recv_timeout(Duration::from_secs(2))
                && let Some(obj) = entry.as_object_mut()
            {
                for (k, v) in extra {
                    obj.insert(k, v);
                }
            }
        }
        out.push(entry);
    }
    json!({ "windows": out })
}

/// One Herdr per home: a second launch brings the running window to the
/// front and quits. True when one is running (even one too busy to answer:
/// a second window would ring every alert twice).
pub fn raise_running() -> bool {
    raise_running_at(&socket())
}

fn raise_running_at(path: &std::path::Path) -> bool {
    let Ok(mut stream) = UnixStream::connect(path) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    if stream.write_all(format!("{}\n", json!({ "raise": true })).as_bytes()).is_ok() {
        let _ = BufReader::new(&stream).read_line(&mut String::new());
    }
    true
}

/// Parses CLI arguments into the control socket JSON payload plus the subcommand verb.
/// When `--window` is omitted, attaches `caller_terminal` (from `HC_TERMINAL_ID`) so commands
/// invoked inside a Charsiu terminal automatically target their owning window and pane.
fn parse_client_request<'a>(args: &'a [String], caller_terminal: Option<&str>) -> Result<(Value, &'a str), String> {
    let caller_terminal = caller_terminal.filter(|s| !s.is_empty());
    let (target_window, strict_caller, rest) = match args.first().map(String::as_str) {
        Some("--window") => {
            let Some(raw) = args.get(1) else {
                return Err("--window needs a numeric window id".into());
            };
            let Ok(id) = raw.parse::<u64>() else {
                return Err(format!("invalid window id {raw:?}; expected a positive integer"));
            };
            (Some(id), false, &args[2..])
        }
        Some("--current") => {
            if caller_terminal.is_none() {
                return Err("--current requires HC_TERMINAL_ID (not running inside a Charsiu/Herdr terminal)".into());
            }
            (None, true, &args[1..])
        }
        _ => (None, false, args),
    };
    let mut cmd = match rest {
        [verb] if verb == "windows" => json!({ "windows": true }),
        [verb, tail @ ..] if verb == "shot" && tail.len() <= 1 => {
            let path = PathBuf::from(tail.first().map(String::as_str).unwrap_or("herdr-shot.png"));
            let path = std::path::absolute(path).map_err(|e| format!("cannot resolve screenshot path: {e}"))?;
            if path.extension().is_none_or(|ext| !ext.eq_ignore_ascii_case("png")) {
                return Err("screenshot path must end in .png".into());
            }
            json!({ "shot": path })
        }
        [verb] if verb == "status" => json!({ "status": true }),
        [verb] if verb == "ls" => json!({ "ls": true }),
        [verb, message] if verb == "feedback" => json!({ "do": "app.feedback", "args": { "message": message, "from": "agent" } }),
        [verb, command, tail @ ..] if verb == "do" => {
            let a = parse_args(tail)?;
            json!({ "do": command, "args": a })
        }
        _ => return Err("usage: charsiu [--window <id>|--current] ls | charsiu windows | charsiu commands | charsiu [--window <id>|--current] status | charsiu [--window <id>|--current] shot [file.png] | charsiu [--window <id>|--current] do <command> [--arg value ... | json]".into()),
    };
    if let Some(obj) = cmd.as_object_mut() {
        if let Some(id) = target_window {
            obj.insert("window".into(), json!(id));
        } else if rest[0] != "windows" && let Some(tid) = caller_terminal {
            obj.insert("caller_terminal".into(), json!(tid));
            if strict_caller {
                obj.insert("caller_strict".into(), json!(true));
            }
        }
    }
    Ok((cmd, rest[0].as_str()))
}

/// The client side; returns the process exit code.
pub fn client(args: &[String]) -> i32 {
    if args == ["commands"] {
        println!("{}", serde_json::to_string_pretty(&crate::commands::listing()).unwrap());
        return 0;
    }
    let caller = std::env::var("HC_TERMINAL_ID").ok();
    let (cmd, verb) = match parse_client_request(args, caller.as_deref()) {
        Ok(parsed) => parsed,
        Err(message) => return fail(&message),
    };
    let mut stream = match UnixStream::connect(socket()) {
        Ok(s) => s,
        Err(_) if verb == "feedback" => {
            let message = cmd.pointer("/args/message").and_then(Value::as_str).unwrap_or("");
            let body = crate::feedback::draft(message, "", 0, "agent", "other");
            println!("{}", serde_json::to_string_pretty(&body).unwrap_or_default());
            eprintln!("Herdr must be open to review and send this feedback. Nothing was sent; core version and layout will reflect the open window.");
            return 1;
        }
        Err(e) => return fail(&format!("no Charsiu window at {}: {e}", socket().display())),
    };
    let _ = stream.set_read_timeout(Some(reply_timeout(&cmd) + Duration::from_secs(5)));
    let mut line = String::new();
    if stream.write_all(format!("{cmd}\n").as_bytes()).is_err() || BufReader::new(&stream).read_line(&mut line).is_err() {
        return fail("the window hung up");
    }
    let reply: Value = serde_json::from_str(&line).unwrap_or(Value::Null);
    if verb == "shot" {
        if let Some(error) = reply.get("error") {
            return fail(error.as_str().unwrap_or("screenshot failed"));
        }
        let Some(path) = reply.get("path").and_then(Value::as_str) else {
            return fail("the window returned no screenshot path");
        };
        println!("{path}");
    } else {
        println!("{}", serde_json::to_string_pretty(&reply).unwrap_or_default());
    }
    if reply.get("error").is_some() { 1 } else { 0 }
}

/// `--name api --argv '["pi"]'` (values that parse as JSON are JSON), or one JSON object.
fn parse_args(rest: &[String]) -> Result<Value, String> {
    match rest {
        [] => Ok(Value::Null),
        [raw] if raw.trim_start().starts_with('{') => serde_json::from_str(raw).map_err(|e| format!("args are not JSON: {e}")),
        _ => {
            let mut out = serde_json::Map::new();
            let mut it = rest.iter();
            while let Some(flag) = it.next() {
                let key = flag.strip_prefix("--").ok_or_else(|| format!("expected --<arg>, got {flag:?}"))?;
                let value = it.next().ok_or_else(|| format!("--{key} needs a value"))?;
                let v = serde_json::from_str::<Value>(value).ok().filter(|v| !v.is_string()).unwrap_or_else(|| Value::String(value.clone()));
                out.insert(key.to_owned(), v);
            }
            Ok(Value::Object(out))
        }
    }
}

/// Encode before opening the destination: GPU errors must not truncate a good shot.
pub fn save_shot<C: gpui::AppContext>(
    window: gpui::AnyWindowHandle,
    cx: &mut C,
    path: &std::path::Path,
) -> anyhow::Result<()> {
    let image = window.render_current_to_image(cx)?;
    let mut bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut bytes, image.width(), image.height());
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_source_srgb(png::SrgbRenderingIntent::Perceptual);
        encoder.write_header()?.write_image_data(image.as_raw())?;
    }
    // A sibling temporary file keeps publication on the same filesystem.
    let temporary = path.with_file_name(format!(".herdr-shot-{}.png", std::process::id()));
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temporary)?;
    let result = (|| -> anyhow::Result<()> {
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        std::fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn fail(message: &str) -> i32 {
    eprintln!("charsiu: {message}");
    2
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn flag_values_that_parse_as_json_are_json() {
        let args: Vec<String> = ["--name", "eng-123", "--focus", "false", "--argv", r#"["claude"]"#].map(String::from).into();
        assert_eq!(parse_args(&args).unwrap(), json!({ "name": "eng-123", "focus": false, "argv": ["claude"] }));
    }

    #[test]
    fn a_second_launch_raises_the_running_window() {
        let dir = std::env::temp_dir().join(format!("herdr-app-raise-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("herdr-app.sock");
        // Nothing running: this launch opens its own window.
        assert!(!raise_running_at(&path));
        // One running: it gets asked to come to the front.
        let listener = UnixListener::bind(&path).unwrap();
        let asked = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            (&stream).write_all(b"{\"ok\":true}\n").unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        });
        assert!(raise_running_at(&path));
        assert_eq!(asked.join().unwrap(), json!({ "raise": true }));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn client_request_parses_windows_and_window_target_flag() {
        let s = |xs: &[&str]| xs.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>();
        assert_eq!(parse_client_request(&s(&["windows"]), None).unwrap(), (json!({ "windows": true }), "windows"));
        assert_eq!(
            parse_client_request(&s(&["--window", "2", "status"]), None).unwrap(),
            (json!({ "status": true, "window": 2 }), "status")
        );
        assert_eq!(
            parse_client_request(&s(&["--window", "3", "do", "window.new", "--space", "s2"]), Some("t8")).unwrap(),
            (json!({ "do": "window.new", "args": { "space": "s2" }, "window": 3 }), "do")
        );
        assert_eq!(
            parse_client_request(&s(&["do", "pane.split", "--direction", "right"]), Some("t8")).unwrap(),
            (json!({ "do": "pane.split", "args": { "direction": "right" }, "caller_terminal": "t8" }), "do")
        );
        assert_eq!(
            parse_client_request(&s(&["--current", "status"]), Some("t8")).unwrap(),
            (json!({ "status": true, "caller_terminal": "t8", "caller_strict": true }), "status")
        );
        assert_eq!(parse_client_request(&s(&["windows"]), Some("t8")).unwrap(), (json!({ "windows": true }), "windows"));
        assert!(parse_client_request(&s(&["--current", "status"]), None).is_err());
        assert!(parse_client_request(&s(&["--current", "status"]), Some("")).is_err());
        assert!(parse_client_request(&s(&["--window"]) , None).is_err());
        assert!(parse_client_request(&s(&["--window", "abc", "status"]), None).is_err());
    }
}
