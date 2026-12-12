//! 进程内多窗口路由表与跨窗口状态协调。
//!
//! 从 `src/mods.rs` 抽离，负责维护各系统窗口的请求通道、活跃/主窗口归属、
//! Space 窗口占位映射、跨窗通知去重与可见终端集合，降低上游同步时的冲突面。

use super::{COMMANDS, LIVE_READS, Request, WINDOWS};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// 进程级存活窗口注册表，供 Mod、系统菜单与控制套接字精确路由消息，避免共享单一全局通道。
struct WindowRouter {
    next_id: u64,
    windows: BTreeMap<u64, WindowEntry>,
    active: Option<u64>,
    primary: Option<u64>,
    fallback: Option<async_channel::Sender<Request>>,
    /// 按 `(terminal_address, alert_kind)` 去重跨窗口通知。
    last_alerts: HashMap<(String, u8), (u64, Instant)>,
}

struct WindowEntry {
    tx: async_channel::Sender<Request>,
    slot_id: String,
    active_space: Option<String>,
}

impl Default for WindowRouter {
    fn default() -> Self {
        Self {
            next_id: 1,
            windows: BTreeMap::new(),
            active: None,
            primary: None,
            fallback: None,
            last_alerts: HashMap::new(),
        }
    }
}

static ROUTER: LazyLock<Mutex<WindowRouter>> = LazyLock::new(|| Mutex::new(WindowRouter::default()));

thread_local! {
    /// 各活跃窗口当前可见的终端地址集合，用于跨窗口抑制正在查看的终端提醒。
    static LOOKING: RefCell<HashMap<u64, HashSet<String>>> = RefCell::new(HashMap::new());
}

/// 供 `install_policy()` 登记单窗/测试兜底发送端。
pub(super) fn set_fallback_sender(tx: async_channel::Sender<Request>) {
    ROUTER.lock().unwrap().fallback = Some(tx);
}

/// 注册一扇新打开的 AppWindow 并返回其唯一窗口 ID（测试便捷入口）。
#[cfg(test)]
pub fn register_window(slot_id: String, tx: async_channel::Sender<Request>) -> u64 {
    register_window_with_space(slot_id, None, tx)
}

/// 注册一扇新打开的 AppWindow 并记录初始占用的 Space，避免启动并发同步重复开窗。
pub fn register_window_with_space(
    slot_id: String,
    active_space: Option<String>,
    tx: async_channel::Sender<Request>,
) -> u64 {
    let id = {
        let mut router = ROUTER.lock().unwrap();
        let id = router.next_id;
        router.next_id += 1;
        router.windows.insert(id, WindowEntry { tx, slot_id, active_space });
        if router.primary.is_none() {
            router.primary = Some(id);
        }
        router.active = Some(id);
        id
    };
    WINDOWS.with_borrow_mut(|windows| {
        windows.entry(id).or_default();
    });
    id
}

/// 使用 `install_policy()` 创建的兜底发送端注册窗口（用于单窗测试构造器）。
#[cfg(test)]
pub fn register_fallback_window(slot_id: String) -> u64 {
    let tx = ROUTER
        .lock()
        .unwrap()
        .fallback
        .clone()
        .unwrap_or_else(|| async_channel::unbounded().0);
    register_window(slot_id, tx)
}

/// 注销正在关闭的 AppWindow，并将 primary/active 归属平滑迁移到存活窗口，同时清理线程本地残留状态。
pub fn unregister_window(window_id: u64) {
    {
        let mut router = ROUTER.lock().unwrap();
        router.windows.remove(&window_id);
        if router.primary == Some(window_id) {
            router.primary = router.windows.keys().next().copied();
        }
        if router.active == Some(window_id) {
            router.active = router.windows.keys().next_back().copied();
        }
    }
    WINDOWS.with_borrow_mut(|windows| {
        windows.remove(&window_id);
    });
    LOOKING.with_borrow_mut(|looking| {
        looking.remove(&window_id);
    });
    COMMANDS.with_borrow_mut(|commands| {
        commands.retain(|(wid, _, _, tx)| *wid != window_id && !tx.is_closed());
    });
    LIVE_READS.with_borrow_mut(|copies| {
        copies.retain(|_, (wid, reads)| *wid != window_id && reads.strong_count() > 0);
    });
}

/// 将已注册窗口标记为最近活跃窗口。
pub fn set_active_window(window_id: u64) {
    let mut router = ROUTER.lock().unwrap();
    if router.windows.contains_key(&window_id) {
        router.active = Some(window_id);
    }
}

/// 更新指定窗口当前展示（或启动占位）的 Space ID。
pub fn set_window_space(window_id: u64, space: Option<String>) {
    let mut router = ROUTER.lock().unwrap();
    if let Some(entry) = router.windows.get_mut(&window_id) {
        entry.active_space = space;
    }
}

/// 查找当前正在展示 `space` 的已注册窗口（多窗同显时优先返回当前活跃窗口）。
pub fn window_for_space(space: &str) -> Option<u64> {
    let router = ROUTER.lock().unwrap();
    if let Some(active) = router.active
        && router.windows.get(&active).is_some_and(|e| e.active_space.as_deref() == Some(space))
    {
        return Some(active);
    }
    router
        .windows
        .iter()
        .find(|(_, entry)| entry.active_space.as_deref() == Some(space))
        .map(|(&id, _)| id)
}

/// 返回除 `exclude_window_id` 外正在展示（或启动占位）`space` 的窗口 ID，
/// 用于单窗单 Space 模式下检测并化解重复 Space 窗口冲突。
pub fn other_window_for_space(space: &str, exclude_window_id: u64) -> Option<u64> {
    let router = ROUTER.lock().unwrap();
    if let Some(active) = router.active
        && active != exclude_window_id
        && router.windows.get(&active).is_some_and(|e| e.active_space.as_deref() == Some(space))
    {
        return Some(active);
    }
    router
        .windows
        .iter()
        .find(|(id, entry)| **id != exclude_window_id && entry.active_space.as_deref() == Some(space))
        .map(|(&id, _)| id)
}

/// 返回当前已被任意存活系统窗口占用的全部 Space ID。
pub fn open_spaces() -> HashSet<String> {
    let router = ROUTER.lock().unwrap();
    router.windows.values().filter_map(|e| e.active_space.clone()).collect()
}

/// 判断该窗口是否为进程内负责全局协调任务（重连、孤儿终端采纳、view.json 主写等）的主窗口。
pub fn is_primary(window_id: u64) -> bool {
    let router = ROUTER.lock().unwrap();
    router.primary.is_none() || router.primary == Some(window_id)
}

pub fn window_count() -> usize {
    ROUTER.lock().unwrap().windows.len()
}

pub fn window_list() -> Vec<(u64, String, bool)> {
    let router = ROUTER.lock().unwrap();
    let active = router
        .active
        .filter(|id| router.windows.contains_key(id))
        .or_else(|| router.windows.keys().next().copied());
    router.windows.iter().map(|(&id, entry)| (id, entry.slot_id.clone(), active == Some(id))).collect()
}

pub fn active_window_id() -> Option<u64> {
    let router = ROUTER.lock().unwrap();
    router
        .active
        .filter(|id| router.windows.contains_key(id))
        .or_else(|| router.windows.keys().next().copied())
}

pub fn window_sender(window_id: u64) -> Option<async_channel::Sender<Request>> {
    ROUTER.lock().unwrap().windows.get(&window_id).map(|entry| entry.tx.clone())
}

pub fn active_sender() -> Option<async_channel::Sender<Request>> {
    let router = ROUTER.lock().unwrap();
    router
        .active
        .and_then(|id| router.windows.get(&id))
        .or_else(|| router.windows.values().next())
        .map(|entry| entry.tx.clone())
        .or_else(|| router.fallback.clone())
}

/// 为同一 Agent 轮次抢占进程级声音/Toast 提醒权，防止多扇窗口对同一事件重复提示。
pub fn claim_alert(addr: &str, kind: u8, turn: u64) -> bool {
    let mut router = ROUTER.lock().unwrap();
    let now = Instant::now();
    // 长会话定期清理过期去重记录，避免内存持续增长。
    if router.last_alerts.len() > 512 {
        router.last_alerts.retain(|_, (_, at)| now.duration_since(*at) < Duration::from_secs(300));
    }
    let key = (addr.to_owned(), kind);
    if let Some(&(prev_turn, prev_at)) = router.last_alerts.get(&key) {
        let duplicate = if turn > 0 && prev_turn > 0 {
            prev_turn == turn
        } else {
            now.duration_since(prev_at) < Duration::from_secs(2)
        };
        if duplicate {
            return false;
        }
    }
    router.last_alerts.insert(key, (turn, now));
    true
}

/// 记录活跃窗口当前屏幕上可见的终端地址集合。
pub fn set_looking(window_id: u64, addresses: HashSet<String>) {
    LOOKING.with_borrow_mut(|looking| {
        if addresses.is_empty() {
            looking.remove(&window_id);
        } else {
            looking.insert(window_id, addresses);
        }
    });
}

/// 检查进程内是否有任意活跃窗口正在展示目标终端 `addr`。
pub fn is_looking_anywhere(addr: &str) -> bool {
    LOOKING.with_borrow(|looking| looking.values().any(|set| set.contains(addr)))
}

/// 向指定窗口投递一条 `Request`（窗口 0 回退至兜底通道以兼容单窗测试）。
pub fn request_window(window_id: u64, r: Request) {
    let tx = {
        let router = ROUTER.lock().unwrap();
        router
            .windows
            .get(&window_id)
            .map(|entry| entry.tx.clone())
            .or_else(|| (window_id == 0).then(|| router.fallback.clone()).flatten())
    };
    if let Some(tx) = tx {
        let _ = tx.try_send(r);
    }
}

/// 向当前活跃窗口（无注册窗口时回退至兜底通道）投递一条 `Request`。
pub fn request(r: Request) {
    if let Some(tx) = active_sender() {
        let _ = tx.try_send(r);
    }
}

/// 向所有已注册窗口广播一条 `Request`（无注册窗口时投递至兜底通道）。
pub fn broadcast(make: impl Fn() -> Request) {
    let senders: Vec<async_channel::Sender<Request>> = {
        let router = ROUTER.lock().unwrap();
        if router.windows.is_empty() {
            router.fallback.iter().cloned().collect()
        } else {
            router.windows.values().map(|entry| entry.tx.clone()).collect()
        }
    };
    for tx in senders {
        let _ = tx.try_send(make());
    }
}

/// 向除 `except` 以外的所有存活窗口广播一条 `Request`。
pub fn broadcast_others(except: u64, make: impl Fn() -> Request) {
    let senders: Vec<async_channel::Sender<Request>> = {
        let router = ROUTER.lock().unwrap();
        router
            .windows
            .iter()
            .filter(|&(&id, _)| id != except)
            .map(|(_, entry)| entry.tx.clone())
            .collect()
    };
    for tx in senders {
        let _ = tx.try_send(make());
    }
}

#[cfg(test)]
mod tests {
    use super::super::*;

    #[test]
    fn window_snapshots_and_commands_stay_isolated_across_windows() {
        std::thread::spawn(|| {
            let (tx1, rx1) = async_channel::unbounded();
            let (tx2, rx2) = async_channel::unbounded();
            let w1 = register_window("main".into(), tx1);
            let w2 = register_window("w-2".into(), tx2);
            assert!(is_primary(w1));
            assert!(!is_primary(w2));
            assert_eq!(active_window_id(), Some(w2));

            let reads1 = Rc::new(RefCell::new(LiveReads::default()));
            let reads2 = Rc::new(RefCell::new(LiveReads::default()));
            LIVE_READS.with_borrow_mut(|copies| {
                copies.insert(101, (w1, Rc::downgrade(&reads1)));
                copies.insert(202, (w2, Rc::downgrade(&reads2)));
            });
            publish_spaces_for(w1, json!([{"id": "sp1", "active": true}]));
            publish_spaces_for(w2, json!([{"id": "sp2", "active": true}]));
            assert_eq!(read(w1, &reads1, "spaces", |s| &s.spaces), to_host(&json!([{"id": "sp1", "active": true}])));
            assert_eq!(read(w2, &reads2, "spaces", |s| &s.spaces), to_host(&json!([{"id": "sp2", "active": true}])));
            assert!(!snapshot_changed(101));
            assert!(!snapshot_changed(202));

            // Updating w2 must not dirty or overwrite w1.
            publish_spaces_for(w2, json!([{"id": "sp3", "active": true}]));
            assert!(!snapshot_changed(101));
            assert!(snapshot_changed(202));
            assert_eq!(read(w1, &reads1, "spaces", |s| &s.spaces), to_host(&json!([{"id": "sp1", "active": true}])));

            // Per-window mod commands reach only that window's copies.
            let (c1_tx, c1_rx) = async_channel::unbounded();
            let (c2_tx, c2_rx) = async_channel::unbounded();
            COMMANDS.with_borrow_mut(|c| {
                c.push((w1, 101, "editor".into(), c1_tx));
                c.push((w2, 202, "editor".into(), c2_tx));
            });
            set_shown_copies_for(w1, [101].into());
            set_shown_copies_for(w2, [202].into());
            assert!(send_command_for(w1, "editor", "save"));
            assert_eq!(c1_rx.try_recv().unwrap(), "save");
            assert!(c2_rx.is_empty());

            // Requests route cleanly to their owning window, and broadcasts reach both.
            // Ignore any unrelated Request::Refresh broadcast by parallel tests calling set_shared().
            let drain = |rx: &async_channel::Receiver<Request>| {
                let mut out = Vec::new();
                while let Ok(req) = rx.try_recv() {
                    out.push(req);
                }
                out
            };
            let _ = drain(&rx1);
            let _ = drain(&rx2);
            request_window(w1, Request::SetWindowTitle(Some("only-w1".into())));
            assert!(drain(&rx1).iter().any(|r| matches!(r, Request::SetWindowTitle(Some(t)) if t == "only-w1")));
            assert!(!drain(&rx2).iter().any(|r| matches!(r, Request::SetWindowTitle(Some(t)) if t == "only-w1")));
            broadcast(|| Request::SyncDocuments);
            assert!(drain(&rx1).iter().any(|r| matches!(r, Request::SyncDocuments)));
            assert!(drain(&rx2).iter().any(|r| matches!(r, Request::SyncDocuments)));

            // Alert claims deduplicate by (terminal, kind, turn).
            assert!(claim_alert("t-dedup", 1, 7));
            assert!(!claim_alert("t-dedup", 1, 7));
            assert!(claim_alert("t-dedup", 1, 8));

            // Closing primary promotes the surviving window.
            unregister_window(w1);
            assert!(window_sender(w1).is_none());
            assert!(window_sender(w2).is_some());
            assert!(is_primary(w2));
            unregister_window(w2);
            assert!(window_sender(w2).is_none());
        })
        .join()
        .unwrap();
    }
}
