//! Where the window(s) were: size, display, maximized/fullscreen state, active
//! view and layout.
//!
//! Single-window bounds continue to be written to `window.json` for backwards
//! compatibility, while multi-window sessions persist all live OS windows in
//! `app-windows.json` (kept distinct from `windows.json`, which stores floating
//! mod overlays in `window/movable.rs`).

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use gpui::{App, Bounds, DisplayId, Pixels, Task, Window, WindowBounds, point, px, size};
use serde::{Deserialize, Serialize};

/// The first start's size.
const FIRST: (f32, f32) = (1280.0, 820.0);
/// Offset applied when cascading a newly created window from the active one.
const CASCADE_STEP: f32 = 32.0;
/// Writes wait for a drag or resize to settle.
const SETTLE: Duration = Duration::from_millis(400);

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum State {
    Windowed,
    Maximized,
    Fullscreen,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Place {
    state: State,
    /// x, y, width, height of the window when not maximized (what un-maximizing
    /// goes back to), in the display's coordinates.
    bounds: [f32; 4],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    display: Option<String>,
}

/// Persistent snapshot of one OS window in `app-windows.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SavedWindow {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<Place>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub view: Option<crate::mirror::View>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<String>,
}

/// 已归档历史窗口快照的数量上限，避免长期使用导致 `app-windows.json` 无限膨胀。
const MAX_ARCHIVED_WINDOWS: usize = 32;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct SavedSession {
    #[serde(default)]
    windows: Vec<SavedWindow>,
    /// 手动关闭窗口但仍存活在 core 中的 Space 快照（按 `space_id` 索引）：
    /// 重启时不自动弹窗，仅在用户人工再次打开该 Space 时还原窗口位置、布局与 Tab/Pane 视图。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    closed_spaces: BTreeMap<String, SavedWindow>,
    /// 彻底关闭（`space.close`）的 Space 窗口位置与布局快照（按 `Recent::window_state_key()` 索引）：
    /// 供 `space.reopen` 人工恢复时还原原窗口几何状态与布局。
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    closed_recent_windows: BTreeMap<String, SavedWindow>,
}

thread_local! {
    /// Primary window's place now, as last seen; written to `window.json` once it settles.
    static NOW: RefCell<Option<Place>> = RefCell::new(load());
    /// Live multi-window session plus archived closed-space snapshots mirrored to `app-windows.json`.
    static SESSION: RefCell<SavedSession> = RefCell::new(SavedSession::default());
    /// 本次启动是否从已存在的 `app-windows.json` 恢复（用于区分首次升级迁移与常规重启）。
    static HAS_SAVED_SESSION: Cell<bool> = const { Cell::new(false) };
    /// Monotonic counter for generating new window slot ids (`w2`, `w3`, ...).
    static SLOT_SEQ: Cell<u64> = const { Cell::new(1) };
}

fn path() -> PathBuf {
    crate::mods::app_dir().join("window.json")
}

fn session_path() -> PathBuf {
    crate::mods::app_dir().join("app-windows.json")
}

fn load() -> Option<Place> {
    std::fs::read_to_string(path()).ok().and_then(|s| serde_json::from_str(&s).ok())
}

fn load_session_from(
    session_file: &Path,
    legacy_window_file: &Path,
    legacy_view_file: &Path,
    legacy_layout: Option<String>,
) -> (SavedSession, bool) {
    if let Ok(text) = std::fs::read_to_string(session_file)
        && let Ok(session) = serde_json::from_str::<SavedSession>(&text)
        && !session.windows.is_empty()
    {
        return (session, true);
    }
    let place = std::fs::read_to_string(legacy_window_file).ok().and_then(|s| serde_json::from_str(&s).ok());
    let view = std::fs::read_to_string(legacy_view_file).ok().and_then(|s| serde_json::from_str(&s).ok());
    (
        SavedSession {
            windows: vec![SavedWindow { id: "main".into(), place, view, layout: legacy_layout }],
            closed_spaces: BTreeMap::new(),
            closed_recent_windows: BTreeMap::new(),
        },
        false,
    )
}

/// 单调递增的会话变更版本号，用于避免 `changed_for` 延迟防抖任务把过期快照覆盖写回 `app-windows.json`。
static SESSION_GEN: AtomicU64 = AtomicU64::new(0);

fn bump_session_gen() -> u64 {
    SESSION_GEN.fetch_add(1, Ordering::SeqCst) + 1
}

/// 在 `space_per_window` 模式下按 `view.active` 与槽位 `id` 对会话窗口列表去重，
/// 每个 Space 仅保留第一扇窗口；返回去重后的窗口列表以及是否发生过裁剪。
pub(crate) fn dedup_session_by_space(windows: Vec<SavedWindow>) -> (Vec<SavedWindow>, bool) {
    let before = windows.len();
    let mut seen_ids = HashSet::new();
    let mut seen_spaces = HashSet::new();
    let mut kept_unknown_space = false;
    let mut out = Vec::with_capacity(before);
    for win in windows {
        if !seen_ids.insert(win.id.clone()) {
            continue;
        }
        match win.view.as_ref().and_then(|v| v.active()) {
            Some(space) => {
                if !seen_spaces.insert(space.to_owned()) {
                    continue;
                }
            }
            None => {
                if kept_unknown_space {
                    continue;
                }
                kept_unknown_space = true;
            }
        }
        out.push(win);
    }
    // 已存在明确绑定 Space 的窗口时，清理夹杂其中的无 Space 占位槽位，避免启动加载后回落到默认 Space 撞车。
    if !seen_spaces.is_empty() && kept_unknown_space {
        out.retain(|win| win.view.as_ref().and_then(|v| v.active()).is_some());
    }
    let changed = out.len() != before;
    (out, changed)
}

/// Loads the saved multi-window session from `app-windows.json`, falling back
/// to legacy `window.json` + `view.json` when no multi-window file exists yet.
/// 当开启 `space_per_window` 时自动按 Space 去重并在发生清理后回写持久化文件。
pub fn load_session(space_per_window: bool) -> Vec<SavedWindow> {
    let dir = crate::mods::app_dir();
    let legacy_layout = crate::mods::shared("layout").and_then(|v| v.as_str().map(str::to_owned));
    let (mut session, from_session_file) =
        load_session_from(&session_path(), &dir.join("window.json"), &dir.join("view.json"), legacy_layout);
    let mut cleaned = false;
    if space_per_window {
        let (deduped, changed) = dedup_session_by_space(session.windows);
        session.windows = deduped;
        cleaned = changed;
    }
    // 已打开的 Space 不应同时停留在 closed_spaces 中，保持状态一致。
    for win in &session.windows {
        if let Some(space_id) = win.view.as_ref().and_then(|v| v.active())
            && session.closed_spaces.remove(space_id).is_some()
        {
            cleaned = true;
        }
    }
    let windows = session.windows.clone();
    HAS_SAVED_SESSION.with(|flag| flag.set(from_session_file));
    SESSION.with_borrow_mut(|slot| *slot = session.clone());
    bump_session_gen();
    if cleaned {
        write_session_now(&session);
    }
    windows
}

/// 返回本次启动是否从已存在的 `app-windows.json` 恢复。
pub fn has_saved_session() -> bool {
    HAS_SAVED_SESSION.with(Cell::get)
}

/// 判断指定 Space 是否曾被用户手动关闭过窗口。
pub fn is_space_closed(space_id: &str) -> bool {
    SESSION.with_borrow(|session| session.closed_spaces.contains_key(space_id))
}

/// Allocates a unique persistent slot id for a newly opened OS window.
pub fn next_slot_id() -> String {
    SESSION.with_borrow(|session| loop {
        let next = SLOT_SEQ.with(|seq| {
            let v = seq.get() + 1;
            seq.set(v);
            v
        });
        let candidate = format!("w{next}");
        if !session.windows.iter().any(|w| w.id == candidate) {
            return candidate;
        }
    })
}

fn uuid(d: &dyn gpui::PlatformDisplay) -> Option<String> {
    d.uuid().ok().map(|u| u.to_string())
}

/// How to open a window given an optional saved `Place`: last time's place if
/// its display is still there and the window's corner is on it, else last
/// time's size centered; maximized or full screen as it was. Linux: always
/// centered (Wayland doesn't let a window place itself, and X11 window managers
/// shift it by their frame each time).
pub fn bounds_for(place: Option<&Place>, cx: &App) -> (WindowBounds, Option<DisplayId>) {
    let Some(p) = place else {
        return (WindowBounds::Windowed(Bounds::centered(None, size(px(FIRST.0), px(FIRST.1)), cx)), None);
    };
    let [x, y, w, h] = p.bounds;
    let (w, h) = (w.max(480.0), h.max(320.0));
    let display = p.display.as_deref().and_then(|want| cx.displays().into_iter().find(|d| uuid(d.as_ref()).as_deref() == Some(want)));
    let at = point(px(x), px(y));
    let bounds = match &display {
        Some(d) if !cfg!(target_os = "linux") && d.bounds().contains(&at) => Bounds::new(at, size(px(w), px(h))),
        _ => Bounds::centered(display.as_ref().map(|d| d.id()), size(px(w), px(h)), cx),
    };
    let wb = match p.state {
        State::Windowed => WindowBounds::Windowed(bounds),
        State::Maximized => WindowBounds::Maximized(bounds),
        State::Fullscreen => WindowBounds::Fullscreen(bounds),
    };
    (wb, display.map(|d| d.id()))
}

/// Computes bounds for a newly created OS window cascaded from `window`.
pub fn cascade_from(window: &Window, cx: &App) -> (WindowBounds, Option<DisplayId>) {
    cascade_step(window, 1, cx)
}

/// Computes bounds for the `step`-th cascaded OS window relative to `window` so
/// multiple windows opened together (such as per-space startup windows) do not
/// stack on the exact same pixel origin.
pub fn cascade_step(window: &Window, step: usize, cx: &App) -> (WindowBounds, Option<DisplayId>) {
    let display = window.display(cx);
    let display_id = display.as_ref().map(|d| d.id());
    let Some(current) = capture_place(window, cx, None) else {
        return (WindowBounds::Windowed(Bounds::centered(display_id, size(px(FIRST.0), px(FIRST.1)), cx)), display_id);
    };
    let [x, y, w, h] = current.bounds;
    let (w, h) = (w.max(480.0), h.max(320.0));
    if cfg!(target_os = "linux") {
        return (WindowBounds::Windowed(Bounds::centered(display_id, size(px(w), px(h)), cx)), display_id);
    }
    let offset = CASCADE_STEP * (step.max(1) as f32);
    let shifted = point(px(x + offset), px(y + offset));
    let bounds = match &display {
        Some(d) => {
            let db = d.bounds();
            let fits_x = shifted.x + px(120.0) <= db.origin.x + db.size.width;
            let fits_y = shifted.y + px(120.0) <= db.origin.y + db.size.height;
            if db.contains(&shifted) && fits_x && fits_y {
                let max_w = (f32::from(db.origin.x + db.size.width - shifted.x)).max(480.0);
                let max_h = (f32::from(db.origin.y + db.size.height - shifted.y)).max(320.0);
                Bounds::new(shifted, size(px(w.min(max_w)), px(h.min(max_h))))
            } else {
                // Wrap back near the top-left of the same display if cascading reaches the edge.
                let wrap_step = ((step.saturating_sub(1)) % 8) as f32 * CASCADE_STEP;
                let origin = point(db.origin.x + px(48.0 + wrap_step), db.origin.y + px(48.0 + wrap_step));
                if db.contains(&origin) {
                    let max_w = (f32::from(db.origin.x + db.size.width - origin.x) - 16.0).max(480.0);
                    let max_h = (f32::from(db.origin.y + db.size.height - origin.y) - 16.0).max(320.0);
                    Bounds::new(origin, size(px(w.min(max_w)), px(h.min(max_h))))
                } else {
                    Bounds::centered(Some(d.id()), size(px(w), px(h)), cx)
                }
            }
        }
        None => Bounds::new(shifted, size(px(w), px(h))),
    };
    (WindowBounds::Windowed(bounds), display_id)
}

/// Captures the current window bounds/state, keeping the previous windowed rect
/// when maximized or fullscreen (e.g. X11 reports the maximized geometry).
pub fn capture_place(window: &Window, cx: &App, previous: Option<&Place>) -> Option<Place> {
    let (state, b): (State, Bounds<Pixels>) = match window.inner_window_bounds() {
        WindowBounds::Windowed(b) => (State::Windowed, b),
        WindowBounds::Maximized(b) => (State::Maximized, b),
        WindowBounds::Fullscreen(b) => (State::Fullscreen, b),
    };
    if b.size.width <= px(0.0) {
        return None;
    }
    let display = window.display(cx).and_then(|d| uuid(d.as_ref()));
    let bounds = match (state, previous) {
        (State::Windowed, _) | (_, None) => [f32::from(b.origin.x), f32::from(b.origin.y), f32::from(b.size.width), f32::from(b.size.height)],
        (_, Some(prev)) => prev.bounds,
    };
    Some(Place { state, bounds, display })
}

/// Notes where the primary window is now; the place to write if it changed.
fn note(window: &Window, cx: &App) -> Option<Place> {
    NOW.with(|n| {
        let mut n = n.borrow_mut();
        let place = capture_place(window, cx, n.as_ref())?;
        if n.as_ref() == Some(&place) {
            return None;
        }
        *n = Some(place.clone());
        Some(place)
    })
}

fn write(p: &Place) {
    if let Ok(s) = serde_json::to_string_pretty(p) {
        let _ = crate::persist::write_atomic(&path(), s + "\n");
    }
}

fn write_session_to(file: &Path, session: &SavedSession) {
    if session.windows.is_empty() && session.closed_spaces.is_empty() && session.closed_recent_windows.is_empty() {
        return;
    }
    if let Ok(s) = serde_json::to_string_pretty(session) {
        let _ = crate::persist::write_atomic(file, s + "\n");
    }
}

fn write_session_now(session: &SavedSession) {
    write_session_to(&session_path(), session);
}

fn trim_archived_map(map: &mut BTreeMap<String, SavedWindow>) {
    while map.len() > MAX_ARCHIVED_WINDOWS {
        let Some(first) = map.keys().next().cloned() else {
            break;
        };
        map.remove(&first);
    }
}

/// 合并最新抓取的 `Place` 与已记录的 `previous`：窗口处于最大化/全屏时保留上次窗口化时的矩形尺寸。
fn merge_place(latest: Option<Place>, previous: Option<Place>) -> Option<Place> {
    match (latest, previous) {
        (Some(mut cur), Some(prev)) if cur.state != State::Windowed => {
            cur.bounds = prev.bounds;
            Some(cur)
        }
        (Some(cur), _) => Some(cur),
        (None, prev) => prev,
    }
}

/// Registers or updates a live OS window in the multi-window session and writes it now.
pub fn register_window(entry: SavedWindow) {
    let snapshot = SESSION.with_borrow_mut(|session| {
        if let Some(space_id) = entry.view.as_ref().and_then(|v| v.active()) {
            session.closed_spaces.remove(space_id);
        }
        if let Some(existing) = session.windows.iter_mut().find(|w| w.id == entry.id) {
            // 新窗刚创建时可能暂未拿到有效几何尺寸或文档视图，保留已有持久化字段避免被空值覆盖。
            let place = merge_place(entry.place, existing.place.clone());
            let view = entry.view.or_else(|| existing.view.clone());
            let layout = entry.layout.or_else(|| existing.layout.clone());
            *existing = SavedWindow { id: entry.id, place, view, layout };
        } else {
            session.windows.push(entry);
        }
        session.clone()
    });
    bump_session_gen();
    write_session_now(&snapshot);
}

/// Updates a window's saved view and layout in `app-windows.json`.
pub fn update_window(slot_id: &str, view: Option<crate::mirror::View>, layout: Option<String>) {
    let snapshot = SESSION.with_borrow_mut(|session| {
        let mut changed = false;
        if let Some(space_id) = view.as_ref().and_then(|v| v.active())
            && session.closed_spaces.remove(space_id).is_some()
        {
            changed = true;
        }
        let entry = if let Some(existing) = session.windows.iter_mut().find(|w| w.id == slot_id) {
            existing
        } else {
            session.windows.push(SavedWindow { id: slot_id.to_owned(), place: None, view: None, layout: None });
            session.windows.last_mut().unwrap()
        };
        if view.is_some() && entry.view != view {
            entry.view = view;
            changed = true;
        }
        if layout.is_some() && entry.layout != layout {
            entry.layout = layout;
            changed = true;
        }
        changed.then(|| session.clone())
    });
    if let Some(snapshot) = snapshot {
        bump_session_gen();
        write_session_now(&snapshot);
    }
}

/// Removes an explicitly closed OS window from `app-windows.json` without archiving it
/// (used when its space itself was closed/removed or when deduplicating a stale restore slot).
pub fn remove_window(slot_id: &str) {
    let snapshot = SESSION.with_borrow_mut(|session| {
        let before = session.windows.len();
        session.windows.retain(|w| w.id != slot_id);
        (session.windows.len() != before).then(|| session.clone())
    });
    if let Some(snapshot) = snapshot {
        bump_session_gen();
        write_session_now(&snapshot);
    }
}

/// 关闭某扇仍存活 Space 的窗口时，将其从 `windows` 移除并把位置、布局与视图状态归档到 `closed_spaces`，
/// 保证重启 Charsiu 不自动弹回，而用户人工重新打开该 Space 时可完整恢复关闭前状态。
pub fn archive_closed_window(slot_id: &str, space_id: Option<&str>, mut snapshot: SavedWindow) {
    let saved = SESSION.with_borrow_mut(|session| {
        let existing = session.windows.iter().position(|w| w.id == slot_id).map(|i| session.windows.remove(i));
        let mut changed = existing.is_some();
        if let Some(prev) = existing {
            snapshot.place = merge_place(snapshot.place, prev.place);
            if snapshot.view.is_none() {
                snapshot.view = prev.view;
            }
            if snapshot.layout.is_none() {
                snapshot.layout = prev.layout;
            }
        }
        let key = space_id
            .map(str::to_owned)
            .or_else(|| snapshot.view.as_ref().and_then(|v| v.active()).map(str::to_owned));
        if let Some(key) = key {
            session.closed_spaces.insert(key, snapshot);
            trim_archived_map(&mut session.closed_spaces);
            changed = true;
        }
        changed.then(|| session.clone())
    });
    if let Some(saved) = saved {
        bump_session_gen();
        write_session_now(&saved);
    }
}

/// 人工重新打开已关窗的 Space 时取出并移除其归档状态，供窗口恢复位置、布局与 Tab/Pane 视图。
pub fn take_closed_space(space_id: &str) -> Option<SavedWindow> {
    let (taken, snapshot) = SESSION.with_borrow_mut(|session| {
        let taken = session.closed_spaces.remove(space_id);
        let snapshot = taken.is_some().then(|| session.clone());
        (taken, snapshot)
    });
    if let Some(snapshot) = snapshot {
        bump_session_gen();
        write_session_now(&snapshot);
    }
    taken
}

/// 彻底关闭 Space（`space.close` 或最后终端退出）时，将对应窗口的位置与布局转存至 `closed_recent_windows`，
/// 并清理 `closed_spaces` 中的活体归档，供后续 `space.reopen` 人工恢复时还原窗口状态。
pub fn archive_recent_space_window(space_id: &str, recent_key: Option<&str>, live_snapshot: Option<SavedWindow>) {
    let snapshot = SESSION.with_borrow_mut(|session| {
        let archived_closed = session.closed_spaces.remove(space_id);
        let live_entry = session
            .windows
            .iter()
            .find(|w| w.view.as_ref().and_then(|v| v.active()) == Some(space_id))
            .cloned();
        let mut changed = archived_closed.is_some();
        if let Some(key) = recent_key {
            let prev = live_entry.or(archived_closed);
            let merged = match (live_snapshot, prev) {
                (Some(mut cur), Some(prev)) => {
                    cur.place = merge_place(cur.place, prev.place);
                    cur.layout = cur.layout.or(prev.layout);
                    Some(SavedWindow { id: String::new(), place: cur.place, view: None, layout: cur.layout })
                }
                (Some(cur), None) => Some(SavedWindow { id: String::new(), place: cur.place, view: None, layout: cur.layout }),
                (None, Some(prev)) => Some(SavedWindow { id: String::new(), place: prev.place, view: None, layout: prev.layout }),
                (None, None) => None,
            };
            if let Some(entry) = merged {
                session.closed_recent_windows.insert(key.to_owned(), entry);
                trim_archived_map(&mut session.closed_recent_windows);
                changed = true;
            }
        }
        changed.then(|| session.clone())
    });
    if let Some(snapshot) = snapshot {
        bump_session_gen();
        write_session_now(&snapshot);
    }
}

/// `space.reopen` 人工恢复历史 Space 时，取出之前归档的窗口位置与布局。
pub fn take_recent_space_window(recent_key: &str) -> Option<SavedWindow> {
    let (taken, snapshot) = SESSION.with_borrow_mut(|session| {
        let taken = session.closed_recent_windows.remove(recent_key);
        let snapshot = taken.is_some().then(|| session.clone());
        (taken, snapshot)
    });
    if let Some(snapshot) = snapshot {
        bump_session_gen();
        write_session_now(&snapshot);
    }
    taken
}

/// `space.forget` 删除单条或全部历史 Space 时，同步清理对应的窗口几何归档。
pub fn forget_recent_space_windows(keys: Option<&[String]>) {
    let snapshot = SESSION.with_borrow_mut(|session| {
        let before = session.closed_recent_windows.len();
        match keys {
            Some(list) => {
                for key in list {
                    session.closed_recent_windows.remove(key);
                }
            }
            None => session.closed_recent_windows.clear(),
        }
        (session.closed_recent_windows.len() != before).then(|| session.clone())
    });
    if let Some(snapshot) = snapshot {
        bump_session_gen();
        write_session_now(&snapshot);
    }
}

/// Writes the full list of live windows at app quit so every open window is restored next launch,
/// while preserving `closed_spaces` and `closed_recent_windows` archives.
pub fn save_session(entries: Vec<SavedWindow>) {
    if entries.is_empty() {
        return;
    }
    let entries = if crate::settings::get().space_per_window {
        dedup_session_by_space(entries).0
    } else {
        entries
    };
    let snapshot = SESSION.with_borrow_mut(|session| {
        for win in &entries {
            if let Some(space_id) = win.view.as_ref().and_then(|v| v.active()) {
                session.closed_spaces.remove(space_id);
            }
        }
        session.windows = entries;
        session.clone()
    });
    bump_session_gen();
    write_session_now(&snapshot);
}

/// After a window moved or resized: debounced persistence for `app-windows.json`
/// (and `window.json` for the primary window).
pub fn changed_for(slot_id: &str, primary: bool, window: &Window, cx: &App) -> Option<Task<()>> {
    let legacy = if primary { note(window, cx) } else { None };
    let session = SESSION.with_borrow_mut(|session| {
        let entry = if let Some(existing) = session.windows.iter_mut().find(|w| w.id == slot_id) {
            existing
        } else {
            session.windows.push(SavedWindow { id: slot_id.to_owned(), place: None, view: None, layout: None });
            session.windows.last_mut().unwrap()
        };
        let place = capture_place(window, cx, entry.place.as_ref())?;
        if entry.place.as_ref() == Some(&place) {
            return None;
        }
        entry.place = Some(place);
        let generation = bump_session_gen();
        Some((generation, session.clone()))
    });
    if legacy.is_none() && session.is_none() {
        return None;
    }
    let ex = cx.background_executor().clone();
    Some(cx.background_executor().spawn(async move {
        ex.timer(SETTLE).await;
        if let Some(p) = legacy {
            write(&p);
        }
        // 仅当防抖期间会话未发生更新/增删时才落盘，避免用过期快照把已关窗口重新写回磁盘。
        if let Some((generation, snapshot)) = session
            && SESSION_GEN.load(Ordering::SeqCst) == generation
        {
            write_session_now(&snapshot);
        }
    }))
}

/// Writes primary window place now (when closing or quitting).
pub fn save(window: &Window, cx: &App) {
    note(window, cx);
    if let Some(p) = NOW.with(|n| n.borrow().clone()) {
        write(&p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Model, Tab};

    #[test]
    fn session_round_trip_and_legacy_fallback() {
        let dir = crate::test_tmp().join(format!("herdr-place-session-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let session_file = dir.join("app-windows.json");
        let legacy_win = dir.join("window.json");
        let legacy_view = dir.join("view.json");

        // Legacy fallback when app-windows.json does not exist yet.
        let p1 = Place { state: State::Windowed, bounds: [100.0, 120.0, 1100.0, 760.0], display: None };
        std::fs::write(&legacy_win, serde_json::to_string_pretty(&p1).unwrap()).unwrap();
        let mut m = Model::default();
        m.add_space("s1", "work", "/work", Tab::new("t1", "main", "p1", "term1"));
        let v1 = crate::mirror::View::capture(&m);
        std::fs::write(&legacy_view, serde_json::to_string_pretty(&v1).unwrap()).unwrap();

        let (fallback, from_session_file) = load_session_from(&session_file, &legacy_win, &legacy_view, Some("main".into()));
        assert!(!from_session_file);
        assert_eq!(fallback.windows.len(), 1);
        assert_eq!(fallback.windows[0].id, "main");
        assert_eq!(fallback.windows[0].place, Some(p1.clone()));
        assert_eq!(fallback.windows[0].view, Some(v1.clone()));
        assert_eq!(fallback.windows[0].layout.as_deref(), Some("main"));

        // Multi-window session file takes precedence over legacy files, preserving closed_spaces archives.
        let p2 = Place { state: State::Windowed, bounds: [132.0, 152.0, 1100.0, 760.0], display: None };
        let v2 = v1.clone().with_active("s2".into());
        let saved = SavedSession {
            windows: vec![SavedWindow { id: "main".into(), place: Some(p1), view: Some(v1), layout: Some("main".into()) }],
            closed_spaces: BTreeMap::from([(
                "s2".into(),
                SavedWindow { id: "w2".into(), place: Some(p2.clone()), view: Some(v2), layout: Some("terminals".into()) },
            )]),
            closed_recent_windows: BTreeMap::from([(
                "\0name\0Old".into(),
                SavedWindow { id: String::new(), place: Some(p2), view: None, layout: Some("terminals".into()) },
            )]),
        };
        write_session_to(&session_file, &saved);
        let (reloaded, reloaded_from_file) = load_session_from(&session_file, &legacy_win, &legacy_view, Some("main".into()));
        assert!(reloaded_from_file);
        assert_eq!(reloaded, saved);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dedup_session_by_space_removes_duplicate_spaces_ids_and_unknown_placeholders() {
        let mut m = Model::default();
        m.add_space("s1", "yunyu", "/yunyu", Tab::new("t1", "main", "p1", "term1"));
        m.add_space("s2", "buji", "/buji", Tab::new("t2", "main", "p2", "term2"));
        let v1 = crate::mirror::View::capture(&m).with_active("s1".into());
        let v2 = crate::mirror::View::capture(&m).with_active("s2".into());

        // 同一 Space（s2）存在两条槽位 w2/w3，同时混入重复 id 与无 Space 占位窗口时，只保留每个 Space 的首扇窗口。
        let dirty = vec![
            SavedWindow { id: "w4".into(), place: None, view: Some(v1.clone()), layout: Some("main".into()) },
            SavedWindow { id: "w2".into(), place: None, view: Some(v2.clone()), layout: Some("main".into()) },
            SavedWindow { id: "w3".into(), place: None, view: Some(v2.clone()), layout: Some("main".into()) },
            SavedWindow { id: "w4".into(), place: None, view: Some(v2.clone()), layout: Some("main".into()) },
            SavedWindow { id: "w5".into(), place: None, view: None, layout: Some("main".into()) },
        ];
        let (clean, changed) = dedup_session_by_space(dirty);
        assert!(changed);
        let ids: Vec<&str> = clean.iter().map(|w| w.id.as_str()).collect();
        let spaces: Vec<Option<&str>> = clean.iter().map(|w| w.view.as_ref().and_then(|v| v.active())).collect();
        assert_eq!(ids, vec!["w4", "w2"]);
        assert_eq!(spaces, vec![Some("s1"), Some("s2")]);

        // 无重复项时保持原样且 changed 为 false。
        let (again, changed_again) = dedup_session_by_space(clean.clone());
        assert!(!changed_again);
        assert_eq!(again, clean);

        // 全为无 Space 占位窗口时，保留唯一一个初始窗口避免启动空窗。
        let unknowns = vec![
            SavedWindow { id: "main".into(), place: None, view: None, layout: Some("main".into()) },
            SavedWindow { id: "w2".into(), place: None, view: None, layout: Some("main".into()) },
        ];
        let (kept_unknown, changed_unknown) = dedup_session_by_space(unknowns);
        assert!(changed_unknown);
        assert_eq!(kept_unknown.len(), 1);
        assert_eq!(kept_unknown[0].id, "main");
    }

    #[test]
    fn merge_place_preserves_windowed_bounds_when_maximized_or_fullscreen() {
        let windowed = Place {
            state: State::Windowed,
            bounds: [120.0, 140.0, 1024.0, 720.0],
            display: Some("disp-1".into()),
        };
        let maximized = Place {
            state: State::Maximized,
            bounds: [0.0, 0.0, 2560.0, 1440.0],
            display: Some("disp-1".into()),
        };
        let merged = merge_place(Some(maximized), Some(windowed.clone())).unwrap();
        assert_eq!(merged.state, State::Maximized);
        assert_eq!(merged.bounds, windowed.bounds);

        let moved = Place {
            state: State::Windowed,
            bounds: [300.0, 200.0, 900.0, 650.0],
            display: Some("disp-2".into()),
        };
        assert_eq!(merge_place(Some(moved.clone()), Some(windowed.clone())), Some(moved));
        assert_eq!(merge_place(None, Some(windowed.clone())), Some(windowed));
    }

    #[test]
    fn trim_archived_map_caps_entries_at_limit() {
        let mut map = BTreeMap::new();
        for i in 0..(MAX_ARCHIVED_WINDOWS + 8) {
            map.insert(
                format!("s{i:02}"),
                SavedWindow { id: format!("w{i}"), place: None, view: None, layout: Some("main".into()) },
            );
        }
        trim_archived_map(&mut map);
        assert_eq!(map.len(), MAX_ARCHIVED_WINDOWS);
    }
}
