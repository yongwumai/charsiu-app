// Windows: a window app, but tests inherit Cargo's console for their child processes.
#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod badge;
mod bench;
mod commands;
mod control;
mod core_bin;
mod files;
mod hc;
mod keys;
mod layout;
mod layout_sync;
mod links;
mod model;
mod mirror;
mod mirror_sync;
mod place;
mod persist;
#[cfg(any(target_os = "macos", test))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod macos;
#[cfg(target_os = "macos")]
mod macos_check;
mod mods;
mod mod_files;
mod process_cwd;
mod programs;
mod remote_shell;
mod settings;
mod setup;
mod sound;
mod spawn;
mod sprites;
mod telemetry;
mod feedback;
mod terminal;
mod update;
mod update_notes;
mod vt;
mod win32_keys;
mod window;
mod wsl;

use gpui::*;

const HELP: &str = "\
charsiu: the Charsiu desktop app (multi-window Herdr fork). With no arguments it opens the window.

Usage:
  charsiu                            open the window
  charsiu windows                    list open windows with their id, space and layout
  charsiu [--window <id>|--current] ls         spaces, their tabs and terminals, in the target window
  charsiu [--window <id>|--current] do <command> [args]    run a command: --name api --argv '[\"pi\"]', or one JSON object
  charsiu feedback <text>            draft feedback for the person to review and send
  charsiu commands                   every command, its arguments, what it does
  charsiu [--window <id>|--current] status     what the window shows, and any errors
  charsiu [--window <id>|--current] shot [file.png]        save the current window frame (default: herdr-shot.png)
  charsiu check <mod folder>         load a mod once and report what's wrong
  charsiu --skill                    Agent Skill: driving the window, and where hc fits
  charsiu --version

Inside a Charsiu terminal (CHARSIU_ENV=1 or HC_TERMINAL_ID set), omitted --window/--pane targets
automatically follow the calling terminal; pass --current to require that match strictly.
AI agents controlling panes/tabs/spaces: run `charsiu commands` or `charsiu --skill`.

The terminals run in herdr-core (`hc`), which keeps them alive when the
window closes. `hc --help`: start, read, wait on and talk to terminals and
agents. The app shows them and arranges them in spaces and tabs.

Home: ~/.config/charsiu-app (CHARSIU_APP_HOME picks another).
";

/// The folder tests put their scratch data in: `HERDR_TEST_TMPDIR` if set, else /var/tmp.
#[cfg(test)]
fn test_tmp() -> std::path::PathBuf {
    std::env::var_os("HERDR_TEST_TMPDIR").map_or_else(|| "/var/tmp".into(), Into::into)
}

/// A Windows window app has no console: answers to `herdr-app ls` and the
/// like go to the terminal it was started from. Output already piped (agents,
/// scripts) keeps its pipes.
#[cfg(windows)]
fn attach_console() {
    use windows_sys::Win32::System::Console::{ATTACH_PARENT_PROCESS, AttachConsole, GetStdHandle, STD_OUTPUT_HANDLE};
    // Attaching would point the output at the console instead of the pipe or file.
    let out = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    if out.is_null() || out == windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE {
        unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
    }
}

fn link_check_path(args: &[String]) -> Option<&std::path::Path> {
    let mut paths = args.iter().filter(|arg| !matches!(arg.as_str(), "--print-spec" | "--watch" | "--dev"));
    let path = paths.next()?;
    (!path.starts_with('-') && paths.next().is_none()).then(|| std::path::Path::new(path))
}

fn prepare_wsl_check() -> Result<(), String> {
    if !cfg!(windows) || !settings::path().try_exists().map_err(|e| e.to_string())? { return Ok(()); }
    let Ok(choices) = settings::load_connection_choices() else { return Ok(()) };
    wsl::init(choices.wsl);
    if let Some(distro) = wsl::active() {
        // A check runs real mod operations. Never fall back to an unvalidated `hc`.
        let bin = core_bin::find(choices.core.as_deref())?.ok_or_else(|| format!("No guest herdr-core found in WSL ({distro}); install it in Setup before checking mods."))?;
        core_bin::use_core(bin);
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    #[cfg(target_os = "macos")]
    macos_check::startup(&args);
    #[cfg(windows)]
    if args.len() > 1 {
        attach_console();
    }
    // `herdr-app check <mod>` / `herdr-app types <mod>`: gpui-shell's own checker, with Herdr's module installed.
    if matches!(args.get(1).map(String::as_str), Some("check" | "types")) {
        if args[1] == "check" && let Err(error) = prepare_wsl_check() {
            eprintln!("charsiu check: {error}");
            std::process::exit(1);
        }
        mods::install_check_policy();
        if args[1] == "check" && let Some(path) = link_check_path(&args[2..]) {
            let dir = if path.is_file() { path.parent().unwrap_or(path) } else { path };
            match mods::check_link_mod(dir) {
                Ok(true) if dir.join("link.js").is_file() && !dir.join("main.js").is_file() => {
                    println!("check passed: {}", dir.display());
                    return;
                }
                Ok(_) => {}
                Err(error) => {
                    eprintln!("charsiu check: {error:#}");
                    std::process::exit(1);
                }
            }
        }
        herdr_shell::host::main_with_components(herdr_shell::FrozenComponentRegistry::default());
        return;
    }
    if matches!(args.get(1).map(String::as_str), Some("do" | "status" | "ls" | "commands" | "feedback" | "shot" | "windows" | "--window" | "--current")) {
        std::process::exit(control::client(&args[1..]));
    }
    // Anything else from a shell answers in the shell; only a bare launch opens the window.
    match args.get(1).map(String::as_str) {
        // Already open on this home: that window comes to the front.
        None if control::raise_running() => return,
        None => {}
        Some("-h" | "--help" | "help") => return print!("{HELP}"),
        Some("--skill") => return print!("{}", include_str!("SKILL.md")),
        Some("-V" | "--version" | "version") => return println!("charsiu {}", env!("CARGO_PKG_VERSION")),
        Some(other) => {
            eprint!("charsiu: unknown argument {other:?}\n\n{HELP}");
            std::process::exit(2);
        }
    }

    #[cfg(target_os = "macos")]
    core_bin::fill_path();
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("HERDR_APP_LOG")
                // Keep gpui_shell=info for JS console logs (SCRIPT_TARGET = "gpui_shell::script").
                .unwrap_or_else(|_| "warn,herdr_app=info,herdr_shell=info,gpui_shell=info".into()),
        )
        .init();

    update::leave_install_folder();
    // A first start sizes the app to the screen and the system's text size.
    let fresh = !settings::path().exists();
    let person = settings::load_person();
    update::set_mode(settings::updates_setting(&person).unwrap_or_default());
    if update::apply_on_startup() {
        return;
    }

    telemetry::clock();
    // The core people installed; without one, the setup screen installs it.
    let choices = settings::load_connection_choices().unwrap_or_default();
    wsl::init(choices.wsl);
    let core: Result<std::sync::Arc<hc::Core>, setup::Need> = match core_bin::find(choices.core.as_deref()) {
        Err(error) => Err(setup::Need::Connect(error)),
        Ok(None) => Err(setup::Need::Install),
        Ok(Some(bin)) => {
            core_bin::use_core(bin);
            match hc::Core::connect() {
                // One that can't serve this app gets the screen that fixes it.
                Ok(core) => hc::check(&core.hello).map(|()| core).map_err(setup::Need::Fix),
                Err(e) => {
                    eprintln!("charsiu: {e:#}");
                    Err(setup::Need::connection(e))
                }
            }
        }
    };
    #[cfg(target_os = "macos")]
    core_bin::install_cli_link();
    if let Ok(core) = &core {
        update::after_update(core.clone());
    }
    update::start();
    telemetry::start(settings::telemetry_setting(&person));
    bench::start();
    if let Err(e) = mods::write_workspace() {
        eprintln!("charsiu: cannot write {}: {e}", mods::app_dir().display());
    }

    gpui_platform::application()
        // Mods run programs already; the user's own links (dotfiles, Nix) may point out.
        .with_assets(herdr_shell::AppAssets::new(mods::app_dir()).following_links())
        .run(move |cx| {
            let fonts = settings::BUNDLED_FONTS.iter().map(|f| std::borrow::Cow::Borrowed(*f)).collect();
            if let Err(e) = cx.text_system().add_fonts(fonts) {
                tracing::warn!("bundled fonts not loaded: {e:#}");
            }
            settings::note_fonts(cx.text_system().all_font_names());
            settings::load_home_fonts(cx);
            mods::init(cx);
            // Not restarted for it: the update goes in when the app quits.
            cx.on_app_quit(|cx| {
                // Mark quitting first so individual windows do not delete themselves from app-windows.json.
                window::QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
                if let Some(active) = wsl::active()
                    && settings::load_connection_choices().is_ok_and(|choices| choices.wsl.as_deref() != Some(active))
                {
                    wsl::keep_awake(false);
                }
                let deadline = std::time::Instant::now() + std::time::Duration::from_millis(250);
                // Snapshot every open window before draining/closing so the next launch restores all of them.
                let mut saved_windows = Vec::new();
                let mut saved_primary_place = false;
                for w in cx.windows() {
                    if let Some(w) = w.downcast::<window::AppWindow>() {
                        let _ = w.update(cx, |this, window, cx| {
                            saved_windows.push(this.capture_saved_window(window, cx));
                            if !saved_primary_place || mods::is_primary(this.window_id()) {
                                place::save(window, cx);
                                saved_primary_place = true;
                            }
                            this.drain_documents(true, window, cx);
                            this.close_mods_now(deadline, window, cx);
                        });
                    }
                }
                place::save_session(saved_windows);
                mods::finish_shared();
                telemetry::quit();
                let _ = update::apply(update::Apply::Automatic);
                async {}
            })
            .detach();
            #[cfg(target_os = "macos")]
            macos::init(cx);
            if fresh {
                let width = cx.primary_display().map(|d| f32::from(d.bounds().size.width));
                let zoom = settings::first_zoom(width);
                if zoom != 1.0 {
                    let _ = settings::write_person(&settings::Person { zoom, ..Default::default() });
                }
            }
            let _ = mods::install_policy();
            control::listen();
            match core {
                Ok(core) => open_main(core, cx),
                Err(need) => setup::open(need, cx),
            }
        });
}

/// Launch configuration for opening an AppWindow (initial session restore or `window.new`).
pub struct WindowLaunch {
    pub slot_id: String,
    pub initial_view: Option<mirror::View>,
    pub initial_layout: Option<String>,
    pub seed_model: Option<model::Model>,
    /// Space ID explicitly requested for this window; survives an early stale doc read.
    pub pinned_initial_space: Option<String>,
    pub bounds: (WindowBounds, Option<DisplayId>),
    pub is_initial: bool,
}

fn window_options(bounds: (WindowBounds, Option<DisplayId>)) -> WindowOptions {
    let (window_bounds, display_id) = bounds;
    WindowOptions {
        window_bounds: Some(window_bounds),
        display_id,
        // macOS: always see-through, so a layout can draw its own title bar
        // live; the app drags the window (window/titlebar.rs).
        titlebar: Some(TitlebarOptions {
            title: Some("Charsiu".into()),
            // Windows: hidden for good (it can't change live); the app draws it.
            appears_transparent: cfg!(any(target_os = "macos", windows)),
            traffic_light_position: cfg!(target_os = "macos").then(|| point(px(12.0), px(7.0))),
        }),
        app_owns_titlebar_drag: cfg!(target_os = "macos"),
        // Linux: open with the title bar the shipped layouts draw. Turning the
        // system's off on the first render, while KWin maps the window, shrinks
        // it to 20x20; turning it on later (a "system" layout) is fine.
        window_decorations: Some(WindowDecorations::Client),
        // Charsiu keeps its own Dock icon and app_id separate from Herdr.
        app_id: Some(
            std::env::var("CHARSIU_APP_ID")
                .ok()
                .filter(|s| !s.is_empty())
                .or_else(|| std::env::var("MUMI_APP_ID").ok().filter(|s| !s.is_empty()))
                .or_else(|| std::env::var("WAKIN_APP_ID").ok().filter(|s| !s.is_empty()))
                .or_else(|| std::env::var("HERDR_APP_ID").ok().filter(|s| !s.is_empty()))
                .unwrap_or_else(|| "charsiu-app".into()),
        ),
        ..Default::default()
    }
}

/// Restores all saved OS windows (or opens the primary window on first launch).
pub fn open_main(core: std::sync::Arc<hc::Core>, cx: &mut App) {
    let space_per_window = settings::load_person().map_or(true, |p| p.space_per_window);
    let session = place::load_session(space_per_window);
    for (index, saved) in session.into_iter().enumerate() {
        let launch = WindowLaunch {
            slot_id: saved.id,
            initial_view: saved.view,
            initial_layout: saved.layout,
            seed_model: None,
            pinned_initial_space: None,
            bounds: place::bounds_for(saved.place.as_ref(), cx),
            is_initial: index == 0,
        };
        let _ = open_additional_window(core.clone(), launch, cx);
    }
    cx.activate(true);
}

/// Opens a new OS window inside the running Herdr process and registers it with the router.
pub fn open_additional_window(core: std::sync::Arc<hc::Core>, launch: WindowLaunch, cx: &mut App) -> Result<u64, String> {
    let (tx, rx) = async_channel::unbounded();
    // 提前登记初始 Space，防止启动并发加载文档时被主窗口重复弹出同一 Space 的窗口。
    let claimed_space = launch
        .pinned_initial_space
        .clone()
        .or_else(|| launch.seed_model.as_ref().and_then(|m| m.active.clone()))
        .or_else(|| launch.initial_view.as_ref().and_then(|v| v.active().map(str::to_owned)));
    let window_id = mods::register_window_with_space(launch.slot_id.clone(), claimed_space, tx);
    let options = window_options(launch.bounds);
    let opened = cx.open_window(options, |window, cx| {
        cx.new(|cx| window::AppWindow::with_launch(core, window_id, launch, rx, window, cx))
    });
    match opened {
        Ok(handle) => {
            let _ = handle.update(cx, |this, window, cx| {
                let entry = this.capture_saved_window(window, cx);
                place::register_window(entry);
                window.activate_window();
            });
            // 通知其余窗口刷新各 Space 的 `window_open` 占用状态。
            mods::broadcast_others(window_id, || mods::Request::RefreshOpenSpaces);
            cx.activate(true);
            Ok(window_id)
        }
        Err(error) => {
            mods::unregister_window(window_id);
            Err(format!("cannot open a new Herdr window: {error:#}"))
        }
    }
}
