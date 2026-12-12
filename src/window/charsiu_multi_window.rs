//! Charsiu 多窗口与单窗单 Space（`space_per_window`）路由逻辑。
//!
//! 从 `src/window.rs` 抽离，降低与上游 Herdr 同步时的核心文件冲突面。

use super::*;

/// 异步终端启动落盘后的多窗路由动作（用于 `space_per_window` 模式）。
pub(super) enum LaunchPostAction {
    None,
    OpenSpaceWindow(String),
    RouteTabWindow { space: String, tab: String },
}

/// 非主窗口在 core 断开后等待主窗口完成重连并广播 `Request::Reconnected`；
/// 若主窗口先关闭且当前窗口晋升为主窗口，则返回 `Some(true)` 接管重连；
/// 若窗口已销毁则返回 `None`，若已收到新连接则返回 `Some(false)`。
pub(super) async fn wait_for_primary_reconnect(
    this: &WeakEntity<AppWindow>,
    core: &Arc<Core>,
    cx: &mut AsyncWindowContext,
) -> Option<bool> {
    loop {
        cx.background_executor().timer(Duration::from_millis(250)).await;
        let Ok((still_same, now_primary)) = this.update(cx, |this, _| {
            (Arc::ptr_eq(&this.core, core), mods::is_primary(this.window_id))
        }) else {
            return None;
        };
        if !still_same {
            return Some(false);
        }
        if now_primary {
            return Some(true);
        }
    }
}

impl AppWindow {
    /// 捕获当前窗口的视图快照，未加载完远端文档时保留初始恢复视图中的对应机器状态。
    pub(super) fn current_view(&self) -> Option<crate::mirror::View> {
        if self.documents.values().any(|s| s.document.is_some()) || !self.model.spaces.is_empty() {
            let mut view = crate::mirror::View::capture(&self.model);
            if let Some(saved) = &self.initial_view {
                view.preserve_unloaded(saved, |machine| {
                    self.documents.get(machine.unwrap_or("")).is_some_and(|s| s.document.is_some())
                });
            }
            Some(view)
        } else {
            self.initial_view.clone()
        }
    }

    /// 采集当前窗口的位置、视图与布局，用于会话持久化（`app-windows.json`）。
    pub fn capture_saved_window(&self, window: &Window, cx: &App) -> crate::place::SavedWindow {
        crate::place::SavedWindow {
            id: self.slot_id.clone(),
            place: crate::place::capture_place(window, cx, None),
            view: self.current_view(),
            layout: Some(self.layout_name.clone()),
        }
    }

    /// 计算当前窗口应显示的标题（自定义标题优先，其次当前 Space 名，默认 `Charsiu`）。
    pub(super) fn desired_window_title(&self) -> String {
        if let Some(custom) = &self.custom_title {
            return custom.clone();
        }
        if let Some(space) = self.model.active_space() {
            let name = self.model.space_name(space, &home());
            if !name.is_empty() {
                return format!("{name} — Charsiu");
            }
        }
        "Charsiu".into()
    }

    /// 标题发生变化时同步更新系统窗口标题，避免每帧重复调用平台接口。
    pub(super) fn update_window_title(&mut self, window: &mut Window) {
        let desired = self.desired_window_title();
        if self.last_title.as_deref() != Some(desired.as_str()) {
            self.last_title = Some(desired.clone());
            window.set_window_title(&desired);
        }
    }

    /// 响应系统窗口焦点切换：更新活跃窗口路由、可见终端集合、全局布局菜单与 Mod 快照。
    pub(super) fn window_activation_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let active = window.is_window_active();
        if active == self.window_active {
            if active {
                mods::set_active_window(self.window_id);
            }
            return;
        }
        self.window_active = active;
        if active {
            mods::set_active_window(self.window_id);
            mods::set_looking(self.window_id, self.visible_addresses().into_iter().collect());
            if mods::shared("layout").and_then(|v| v.as_str().map(str::to_owned)).as_deref() != Some(self.layout_name.as_str()) {
                mods::set_shared("layout".into(), json!(self.layout_name));
                #[cfg(target_os = "macos")]
                crate::macos::refresh_menus(cx);
            }
            self.sync(window, cx);
        } else {
            self.looked.clear();
            mods::set_looking(self.window_id, HashSet::new());
        }
        // Tell mods now: render publishes window() too, but a mod it refreshes
        // waits for another frame, which an idle window that just lost focus
        // may not draw for a long time.
        if mods::publish_window_for(self.window_id, self.window_json(window)) {
            self.refresh_snapshot_mods(cx);
        }
    }

    /// 处理系统关窗回调：多窗时仅关闭本窗口，单窗退出前保存完整会话并触发整体退出清理。
    pub(super) fn close_window_on_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if mods::window_count() > 1 {
            self.close_single_window(window, cx);
        } else {
            let entry = self.capture_saved_window(window, cx);
            crate::place::save_session(vec![entry]);
            crate::place::save(window, cx);
            self.drain_documents(true, window, cx);
            self.close_mods_now(std::time::Instant::now() + Duration::from_millis(250), window, cx);
            mods::unregister_window(self.window_id);
        }
    }

    /// 当本地 `model.recent` 相比上次广播有变化时，立即同步到其他窗口以防状态漂移。
    pub(super) fn sync_recent_broadcast(&mut self) {
        if self.model.recent != self.published_recent {
            let latest = self.model.recent.clone();
            self.published_recent = latest.clone();
            mods::broadcast_others(self.window_id, || Request::SyncRecent(latest.clone()));
        }
    }

    /// 将通知 Toast 路由到当前活跃窗口展示，避免用户在其他窗口工作时漏看提示。
    pub(super) fn deliver_toast(&mut self, notification: Value, window: &mut Window, cx: &mut Context<Self>) {
        let spec = json!({ "kind": "toast", "notification": notification });
        let target = mods::active_window_id().unwrap_or(self.window_id);
        if target == self.window_id {
            self.open_overlay(mods::new_overlay_id(), spec, window, cx);
        } else {
            mods::request_window(target, Request::OpenOverlay { id: mods::new_overlay_id(), spec });
        }
    }

    /// 启动恢复窗口在目标 Space 所属机器的首份文档尚未成功拉回前，保留 `initial_view.active` 作为占位，
    /// 避免初始化 `sync()` 或首轮短暂 `Unavailable` 把路由中的占位擦成 `None` 导致并发重开同一 Space 窗口。
    pub(super) fn waiting_initial_space(&self) -> Option<&str> {
        let target = self.initial_view.as_ref()?.active()?;
        let machine = target.split_once('/').map(|(m, _)| m).unwrap_or("");
        if machine.is_empty() {
            let loaded = self.documents.get("").is_some_and(|s| s.document.is_some());
            return (self.model.active.is_none() && !loaded).then_some(target);
        }
        if self.model.active.as_deref() == Some(target) {
            return None;
        }
        let local_ready = self.documents.get("").is_some_and(|s| s.document.is_some());
        if !local_ready {
            return Some(target);
        }
        let remote_waiting = self.documents.get(machine).is_some_and(|s| s.connected && s.document.is_none());
        remote_waiting.then_some(target)
    }

    /// 返回当前窗口在进程路由器中应占用的 Space ID。
    pub(super) fn claimed_space(&self) -> Option<String> {
        self.pinned_initial_space
            .clone()
            .or_else(|| self.waiting_initial_space().map(str::to_owned))
            .or_else(|| self.model.active.clone())
    }

    /// 进程内仍有其他窗口存活时，仅关闭当前这扇系统窗口；当 `archive_space` 为 true 时，
    /// 将该 Space 关闭前的窗口位置、布局与视图状态归档到 `closed_spaces`，供人工重新打开时恢复。
    fn close_single_window_inner(&mut self, archive_space: bool, window: &mut Window, cx: &mut Context<Self>) {
        // 先取消本窗口挂起的几何位置防抖任务，避免关窗后将旧快照覆写回 app-windows.json。
        self.place_write = None;
        let archived_snapshot = if archive_space {
            Some((self.claimed_space(), self.capture_saved_window(window, cx)))
        } else {
            None
        };
        self.drain_documents(false, window, cx);
        self.close_mods_now(std::time::Instant::now() + Duration::from_millis(250), window, cx);
        mods::unregister_window(self.window_id);
        if let Some((space_id, snapshot)) = archived_snapshot {
            crate::place::archive_closed_window(&self.slot_id, space_id.as_deref(), snapshot);
        } else {
            crate::place::remove_window(&self.slot_id);
        }
        mods::broadcast(|| Request::RefreshOpenSpaces);
    }

    /// 进程内仍有其他窗口存活时，仅关闭当前这扇系统窗口并归档其 Space 状态供人工恢复。
    pub(crate) fn close_single_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_single_window_inner(true, window, cx);
    }

    /// 仅关闭当前窗口且不归档（用于 Space 本身已关闭/移除，或启动去重关闭失效槽位）。
    pub(super) fn close_single_window_without_archiving(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_single_window_inner(false, window, cx);
    }

    /// 打开一个专门展示 `space_id` 的独立窗口，优先还原该 Space 上次关窗时归档的位置、布局与视图状态。
    /// 返回 `(window_id, slot_id, layout_name)`。
    pub(super) fn open_space_window(
        &self,
        space_id: &str,
        layout: Option<String>,
        step: usize,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Result<(u64, String, String), String> {
        self.open_space_window_with_saved(space_id, layout, None, step, window, cx)
    }

    /// 打开一个专门展示 `space_id` 的独立窗口；若存在 `closed_spaces` 归档或 `fallback_saved`（如 `space.reopen` 传入），
    /// 自动还原其窗口位置/尺寸/最大化状态、布局以及激活 Tab/聚焦 Pane/缩放状态，否则按 `step` 级联偏移。
    pub(super) fn open_space_window_with_saved(
        &self,
        space_id: &str,
        layout: Option<String>,
        fallback_saved: Option<crate::place::SavedWindow>,
        step: usize,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Result<(u64, String, String), String> {
        let archived = crate::place::take_closed_space(space_id).or(fallback_saved);
        let mut seed_model = self.model.clone();
        seed_model.active = Some(space_id.to_owned());
        let mut view = crate::mirror::View::capture(&self.model).with_active(space_id.to_owned());
        if let Some(saved_view) = archived.as_ref().and_then(|w| w.view.as_ref()) {
            let tab_ids: Vec<String> = self
                .model
                .space(space_id)
                .map(|s| s.tabs.iter().map(|t| t.id.clone()).collect())
                .unwrap_or_default();
            view.merge_space(saved_view, space_id, &tab_ids);
            saved_view.apply_space(&mut seed_model, space_id);
        }
        let layout = layout
            .or_else(|| {
                archived
                    .as_ref()
                    .and_then(|w| w.layout.clone())
                    .filter(|name| mods::valid_name(name) && layout_path(name).exists())
            })
            .unwrap_or_else(|| self.layout_name.clone());
        let slot_id = crate::place::next_slot_id();
        let bounds = match archived.as_ref().and_then(|w| w.place.as_ref()) {
            Some(saved_place) => crate::place::bounds_for(Some(saved_place), cx),
            None => crate::place::cascade_step(window, step, cx),
        };
        let launch = crate::WindowLaunch {
            slot_id: slot_id.clone(),
            initial_view: Some(view),
            initial_layout: Some(layout.clone()),
            seed_model: Some(seed_model),
            pinned_initial_space: Some(space_id.to_owned()),
            bounds,
            is_initial: false,
        };
        crate::open_additional_window(self.core.clone(), launch, cx).map(|wid| (wid, slot_id, layout))
    }

    /// 在 `space_per_window` 模式下，首次无会话文件启动（如从单窗 Herdr 首次迁移）拉到文档后，
    /// 为尚未被打开的 Space 自动打开独立窗口；若本次是从已有 `app-windows.json` 重启恢复，
    /// 则只保留退出前已打开的窗口，不再自动弹出此前被手动关闭过的 Space。
    pub(super) fn ensure_space_windows(&mut self, window: &Window, cx: &mut Context<Self>) {
        const MAX_AUTO_SPACE_WINDOWS: usize = 12;
        if !self.is_initial || !self.person.space_per_window || self.draining {
            return;
        }
        if let Some(active) = self.model.active.clone() {
            mods::set_window_space(self.window_id, Some(active.clone()));
            self.auto_opened_spaces.insert(active);
        }
        // 已有持久化多窗会话时，尊重用户退出前的开窗状态，不把已关窗的 Space 在重启时重新弹出。
        if crate::place::has_saved_session() {
            self.auto_opened_spaces.extend(self.model.spaces.iter().map(|s| s.id.clone()));
            return;
        }
        let open = mods::open_spaces();
        // 把启动时本就已打开（含恢复占位中）的 Space 一并记为已处理，
        // 避免用户随后手动关掉其中一扇窗口后，在采纳终端或新机器接入时又被自动弹回。
        self.auto_opened_spaces.extend(open.iter().cloned());
        let uncovered: Vec<String> = self
            .model
            .spaces
            .iter()
            .map(|s| s.id.clone())
            .filter(|id| !open.contains(id) && !self.auto_opened_spaces.contains(id) && !crate::place::is_space_closed(id))
            .collect();
        if uncovered.is_empty() {
            return;
        }
        let mut step = 1usize;
        for space_id in uncovered {
            if mods::window_count() >= MAX_AUTO_SPACE_WINDOWS {
                tracing::warn!(
                    limit = MAX_AUTO_SPACE_WINDOWS,
                    "skipping auto-opening additional space windows beyond limit"
                );
                break;
            }
            self.auto_opened_spaces.insert(space_id.clone());
            match self.open_space_window(&space_id, None, step, window, cx) {
                Ok(_) => step += 1,
                Err(error) => tracing::warn!("cannot auto-open window for space {space_id}: {error}"),
            }
        }
    }

    /// 单窗单 Space 模式下，若启动恢复的旧 Space 槽位已失效，或外部删除了当前 Space 导致
    /// 模型被动回落到已被其他窗口占用的 Space，则在此收敛化解冲突，防止留下两扇同 Space 窗口。
    /// 返回 `Some(true)` 表示已改选空闲 Space；返回 `Some(false)` 表示当前窗口已自关闭；返回 `None` 表示无冲突。
    pub(super) fn resolve_space_fallback_collision(
        &mut self,
        loaded_first_doc: bool,
        active_before: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<bool> {
        let fallback_collision = (loaded_first_doc || (active_before.is_some() && active_before != self.model.active.as_deref()))
            && self.person.space_per_window
            && !self.draining
            && mods::window_count() > 1
            && self.pinned_initial_space.is_none()
            && self.waiting_initial_space().is_none();
        if fallback_collision
            && let Some(active) = self.model.active.clone()
            && mods::other_window_for_space(&active, self.window_id).is_some()
        {
            if self.is_initial && loaded_first_doc {
                let open = mods::open_spaces();
                if let Some(alt) = self
                    .model
                    .spaces
                    .iter()
                    .map(|s| s.id.clone())
                    .find(|id| !open.contains(id) && !crate::place::is_space_closed(id))
                {
                    self.model.active = Some(alt);
                    return Some(true);
                }
            }
            self.close_single_window_without_archiving(window, cx);
            window.remove_window();
            return Some(false);
        }
        None
    }

    /// 切换目标 Space：开启 `space_per_window` 时优先聚焦已有对应窗口，未打开且当前窗口已有 Space 则新开独立窗口。
    /// 返回 `true` 表示当前窗口本地模型有变化、需要继续 `sync`。
    pub(super) fn select_space(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.model.active.as_deref() == Some(id.as_str()) {
            window.activate_window();
            cx.activate(true);
            return true;
        }
        if self.person.space_per_window {
            if let Some(target_window) = mods::window_for_space(&id)
                && target_window != self.window_id
            {
                mods::request_window(target_window, Request::FocusWindow);
                return false;
            }
            if self.model.active.is_some() {
                if let Err(error) = self.open_space_window(&id, None, 1, window, cx) {
                    self.fail(error);
                }
                return false;
            }
        }
        self.pinned_initial_space = None;
        self.model.active = Some(id);
        true
    }

    /// 聚焦 Agent：开启 `space_per_window` 时若目标终端属于其他 Space，直接跳转或打开该 Space 的窗口。
    pub(super) fn focus_agent_or_route(&mut self, addr: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.person.space_per_window
            && let Some(target_space) = self.model.pane_of(addr).and_then(|p| self.model.space_of(&p)).map(|s| s.id.clone())
            && self.model.active.as_deref() != Some(target_space.as_str())
        {
            if let Some(target_window) = mods::window_for_space(&target_space)
                && target_window != self.window_id
            {
                mods::request_window(target_window, Request::FocusAgent(addr.to_owned()));
                return false;
            }
            if self.model.active.is_some() {
                match self.open_space_window(&target_space, None, 1, window, cx) {
                    Ok((target_window, _, _)) => {
                        mods::request_window(target_window, Request::FocusAgent(addr.to_owned()));
                        return false;
                    }
                    Err(error) => tracing::warn!("cannot open space window for agent {addr}: {error}"),
                }
            }
        }
        self.focus_agent(addr);
        true
    }

    /// 当最后一个终端自然退出导致当前窗口的 Space 被移除时，同步历史并在多窗场景下自动关闭该空窗口。
    pub(super) fn maybe_close_window_for_removed_space(
        &mut self,
        active_before: Option<&str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(prev) = active_before else {
            return false;
        };
        if self.model.space(prev).is_some() {
            return false;
        }
        let recent_key = self.model.recent.first().map(model::Recent::window_state_key);
        let live_snapshot = self.capture_saved_window(window, cx);
        crate::place::archive_recent_space_window(prev, recent_key.as_deref(), Some(live_snapshot));
        self.sync_recent_broadcast();
        if self.person.space_per_window && mods::window_count() > 1 {
            self.close_single_window_without_archiving(window, cx);
            window.remove_window();
            return true;
        }
        false
    }

    /// `space.close` 移除 Space 后的多窗收尾：归档原窗口位置与布局、同步最近关闭历史，并在 `space_per_window` 下关闭对应专属窗口。
    /// 返回 `true` 表示当前窗口已关闭，调用方应直接返回。
    pub(super) fn after_space_closed(
        &mut self,
        id: &str,
        was_my_active: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let recent_key = self.model.recent.first().map(model::Recent::window_state_key);
        let live_snapshot = was_my_active.then(|| self.capture_saved_window(window, cx));
        crate::place::archive_recent_space_window(id, recent_key.as_deref(), live_snapshot);
        self.sync_recent_broadcast();
        if self.person.space_per_window {
            if was_my_active && mods::window_count() > 1 {
                // 关闭该 Space 专属窗口前会经 close_single_window_without_archiving -> drain_documents 持久化变更。
                self.close_single_window_without_archiving(window, cx);
                window.remove_window();
                return true;
            }
            if !was_my_active {
                let closed = id.to_owned();
                mods::broadcast_others(self.window_id, || Request::SpaceClosed(closed.clone()));
            }
        }
        false
    }

    /// 执行异步终端启动提交后的多窗路由动作（新开 Space 窗口或跨窗聚焦目标 Tab）。
    pub(super) fn apply_launch_post_action(
        &mut self,
        mut value: Value,
        post: LaunchPostAction,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        match post {
            LaunchPostAction::None => Ok(value),
            LaunchPostAction::OpenSpaceWindow(space_id) => {
                // 文档提交后再拉起新 Space 专属窗口，避免新窗口拉到旧快照。
                match self.open_space_window(&space_id, None, 1, window, cx) {
                    Ok((window_id, _, _)) => {
                        value["window"] = json!(window_id);
                        Ok(value)
                    }
                    Err(error) => {
                        self.model.active = Some(space_id);
                        self.sync(window, cx);
                        Err(error)
                    }
                }
            }
            LaunchPostAction::RouteTabWindow { space: space_id, tab: tab_id } => {
                // 跨 Space 新建并聚焦 Tab 时，将焦点路由到目标 Space 对应的独立窗口。
                if let Some(target_window) = mods::window_for_space(&space_id)
                    && target_window != self.window_id
                {
                    mods::request_window(target_window, Request::FocusTab(tab_id));
                } else if let Ok((target_window, _, _)) = self.open_space_window(&space_id, None, 1, window, cx) {
                    mods::request_window(target_window, Request::FocusTab(tab_id));
                }
                Ok(value)
            }
        }
    }

    /// 单窗单 Space 模式下新建 Mod Tab：若目标属于其他 Space 且要求聚焦，
    /// 则保持当前窗口留在原 Space，提交文档后将焦点路由到目标 Space 的专属窗口。
    pub(super) fn new_mod_tab_routed(
        &mut self,
        target_space: Option<String>,
        name: &str,
        mod_name: String,
        props: Value,
        focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        let cross_space = self.person.space_per_window
            && focus
            && self.model.active.is_some()
            && target_space.as_deref().is_some_and(|s| self.model.active.as_deref() != Some(s));
        let local_focus = focus && !cross_space;
        let result = self.new_mod_tab(target_space, name, mod_name, props, local_focus);
        match result {
            Ok(val) if cross_space => {
                if let (Some(space_id), Some(tab_id)) = (
                    val.get("space").and_then(Value::as_str).map(str::to_owned),
                    val.get("tab").and_then(Value::as_str).map(str::to_owned),
                ) {
                    self.flush_documents(false, window, cx);
                    if let Some(target_window) = mods::window_for_space(&space_id)
                        && target_window != self.window_id
                    {
                        mods::request_window(target_window, Request::FocusTab(tab_id));
                    } else if let Ok((target_window, _, _)) = self.open_space_window(&space_id, None, 1, window, cx) {
                        mods::request_window(target_window, Request::FocusTab(tab_id));
                    }
                }
                Ok(val)
            }
            other => other,
        }
    }

    /// 跨 Space 选择 Tab 时，在 `space_per_window` 模式下将焦点路由到目标 Space 的窗口。
    /// 返回 `true` 表示请求已被跨窗路由或报错处理，调用方无需再本地切换。
    pub(super) fn route_cross_space_tab(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.person.space_per_window
            && let Some(target_space) = self.model.space_of(id).map(|s| s.id.clone())
            && self.model.active.as_deref() != Some(target_space.as_str())
        {
            if let Some(target_window) = mods::window_for_space(&target_space)
                && target_window != self.window_id
            {
                mods::request_window(target_window, Request::FocusTab(id.to_owned()));
                return true;
            }
            if self.model.active.is_some() {
                match self.open_space_window(&target_space, None, 1, window, cx) {
                    Ok((target_window, _, _)) => {
                        mods::request_window(target_window, Request::FocusTab(id.to_owned()));
                    }
                    Err(error) => self.fail(error),
                }
                return true;
            }
        }
        false
    }

    /// 跨 Space 聚焦 Pane 时，在 `space_per_window` 模式下将焦点路由到目标 Space 的窗口。
    /// 返回 `true` 表示请求已被跨窗路由或报错处理，调用方无需再本地聚焦。
    pub(super) fn route_cross_space_pane(&mut self, pane_id: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if self.person.space_per_window
            && let Some(target_space) = self.model.space_of(pane_id).map(|s| s.id.clone())
            && self.model.active.as_deref() != Some(target_space.as_str())
        {
            if let Some(target_window) = mods::window_for_space(&target_space)
                && target_window != self.window_id
            {
                mods::request_window(target_window, Request::FocusPane(pane_id.to_owned()));
                return true;
            }
            if self.model.active.is_some() {
                match self.open_space_window(&target_space, None, 1, window, cx) {
                    Ok((target_window, _, _)) => {
                        mods::request_window(target_window, Request::FocusPane(pane_id.to_owned()));
                    }
                    Err(error) => self.fail(error),
                }
                return true;
            }
        }
        false
    }

    /// 处理 `window.new` 命令：支持人手弹窗选择器、已开 Space 去重切窗，以及独立窗口拉起。
    pub(super) fn dispatch_window_new(&mut self, a: &Value, person: bool, window: &mut Window, cx: &mut Context<Self>) {
        let requested_space = Self::owned(a, "space");
        if let Some(id) = &requested_space
            && self.model.space(id).is_none()
        {
            return self.fail(format!("no space {id:?}"));
        }
        let requested_layout = Self::owned(a, "layout");
        if let Some(name) = &requested_layout
            && (!mods::valid_name(name) || !layout_path(name).exists())
        {
            return self.fail(format!("no layout {name:?} in layouts/"));
        }
        // 单窗单 Space 模式下，人手触发无参新建窗口时弹出选择器（选已有 Space 切窗或选目录开新 Space）。
        if self.person.space_per_window
            && person
            && requested_space.is_none()
            && requested_layout.is_none()
            && self.view_mod("window-new").is_some()
        {
            if self.overlays.iter().any(|o| o.id == "window-new") {
                self.close_overlay("window-new", window, cx);
            } else {
                let spec = json!({ "mod": "window-new", "kind": "dialog", "width": 520, "height": 480 });
                self.open_overlay("window-new".into(), spec, window, cx);
            }
            return;
        }
        // 目标 Space（未传 space 时即当前窗口的 Space）已在某扇窗口打开时，直接切到对应窗口而不重复开第二扇。
        let target_space = requested_space.clone().or_else(|| self.model.active.clone());
        if self.person.space_per_window
            && let Some(id) = &target_space
            && let Some(existing_wid) = mods::window_for_space(id)
        {
            if existing_wid == self.window_id {
                window.activate_window();
                cx.activate(true);
            } else {
                mods::request_window(existing_wid, Request::FocusWindow);
            }
            self.reply = Some(json!({
                "window": existing_wid,
                "space": id,
                "existing": true,
            }));
            return;
        }
        let opened = match &requested_space {
            // 未显式指定 layout 时传 None，以便复用该 Space 上次关窗时归档的布局。
            Some(id) => self.open_space_window(id, requested_layout.clone(), 1, window, cx),
            None => {
                let layout = requested_layout.unwrap_or_else(|| self.layout_name.clone());
                let seed_model = self.model.clone();
                let view = crate::mirror::View::capture(&self.model);
                let slot_id = crate::place::next_slot_id();
                let bounds = crate::place::cascade_from(window, cx);
                let launch = crate::WindowLaunch {
                    slot_id: slot_id.clone(),
                    initial_view: Some(view),
                    initial_layout: Some(layout.clone()),
                    seed_model: Some(seed_model),
                    pinned_initial_space: self.model.active.clone(),
                    bounds,
                    is_initial: false,
                };
                crate::open_additional_window(self.core.clone(), launch, cx).map(|wid| (wid, slot_id, layout))
            }
        };
        match opened {
            Ok((window_id, slot_id, layout)) => {
                self.reply = Some(json!({
                    "window": window_id,
                    "slot": slot_id,
                    "space": requested_space.or_else(|| self.model.active.clone()),
                    "layout": layout,
                }));
            }
            Err(error) => self.fail(error),
        }
    }

    /// 处理 Charsiu 扩展的跨窗口 `Request` 消息。
    pub(super) fn handle_charsiu_request(&mut self, req: Request, window: &mut Window, cx: &mut Context<Self>) {
        match req {
            Request::SyncDocuments => self.flush_documents(true, window, cx),
            Request::RefreshLook => {
                for term in self.terms.values() {
                    term.view.read(cx).refresh_theme();
                }
                self.sync_terminal_padding(cx);
                mods::apply_theme(cx);
                self.refresh_mods(cx);
                window.refresh();
            }
            Request::Reconnected(core) => self.reconnected(core, cx),
            Request::SyncRecent(recent) => {
                if self.model.recent != recent {
                    self.model.recent = recent.clone();
                    self.published_recent = recent;
                    self.publish(cx);
                    self.save_view();
                }
            }
            Request::FocusWindow => {
                window.activate_window();
                cx.activate(true);
            }
            Request::FocusAgent(addr) => {
                self.focus_agent(&addr);
                self.sync(window, cx);
                window.activate_window();
                cx.activate(true);
            }
            Request::FocusTab(tab_id) => {
                if self.model.select_tab(&tab_id) {
                    self.sync(window, cx);
                }
                window.activate_window();
                cx.activate(true);
            }
            Request::FocusPane(pane_id) => {
                if self.model.tab_of(&pane_id).is_some() {
                    self.focused_block = None;
                    self.model.focus_pane(&pane_id);
                    self.focused_pane = None;
                    self.agent = self.model.address_of(&pane_id);
                    self.swapped.remove(&pane_id);
                    self.sync(window, cx);
                }
                window.activate_window();
                cx.activate(true);
            }
            Request::RefreshOpenSpaces => {
                self.publish_model(cx);
            }
            Request::SpaceClosed(space_id) => {
                if self.person.space_per_window
                    && self.model.active.as_deref() == Some(space_id.as_str())
                    && mods::window_count() > 1
                {
                    self.close_single_window_without_archiving(window, cx);
                    window.remove_window();
                }
            }
            _ => unreachable!("non-charsiu request routed to handle_charsiu_request"),
        }
    }

    /// 返回当前窗口的摘要信息（供 `charsiu windows` 控制协议查询）。
    pub(super) fn window_summary_json(&self) -> Value {
        let space_name = self.model.active_space().map(|s| self.model.space_name(s, &home()));
        json!({
            "space": self.model.active,
            "space_name": space_name,
            "tab": self.model.active_tab().map(|c| c.id.clone()),
            "layout": self.layout_name,
            "title": self.desired_window_title(),
        })
    }

    /// 当当前聚焦 Pane 为 `file-preview` 且无模态弹窗遮挡时，定向发送 `search` 命令唤起其页内搜索栏。
    /// 用于承接 `Editor`/`Input` 冒泡上来的 `gpui_base::input::Search` 动作以及 `Cmd+F` / 菜单 `Edit -> Find…`。
    pub(super) fn open_focused_file_preview_search(&self) -> bool {
        if self.overlays.iter().any(|o| o.kind.modal_keys()) {
            return false;
        }
        let target = self
            .focused_block
            .clone()
            .or_else(|| self.focused_pane.clone())
            .or_else(|| self.model.focused_pane());
        let Some(pane_id) = target else {
            return false;
        };
        let Some(copy) = self.copies.get(&pane_id) else {
            return false;
        };
        if copy.inst.name != "file-preview" || copy.id == 0 {
            return false;
        }
        mods::send_command_to_for(self.window_id, copy.id, "search");
        true
    }

    /// 供控制通道使用：按 `caller_terminal`（来自调用者终端的 `HC_TERMINAL_ID`）解析其归属窗口与 Pane。
    /// 若归属窗口为进程内另一扇存活窗口，直接转发请求并返回 `None`；
    /// 若就在当前窗口执行，则为省略目标参数的 `pane.*` / `tab.new` 命令补全调用者所在 `pane` / `space`。
    pub(super) fn route_or_apply_caller_context(
        &self,
        mut cmd: Value,
        reply: std::sync::mpsc::Sender<Value>,
    ) -> Option<(Value, std::sync::mpsc::Sender<Value>)> {
        let Some(tid) = cmd
            .get("caller_terminal")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
        else {
            return Some((cmd, reply));
        };
        let strict = cmd.get("caller_strict").and_then(Value::as_bool).unwrap_or(false);
        let Some(pane_id) = self.model.pane_of(&tid) else {
            if strict {
                let _ = reply.send(json!({
                    "error": format!("current terminal {tid:?} is not in any Charsiu pane"),
                }));
                return None;
            }
            return Some((cmd, reply));
        };
        let space_id = self.model.space_of(&pane_id).map(|s| s.id.clone());

        // 未显式指定 `--window` 且尚未转发过时，优先路由到正在展示调用者 Space 的窗口。
        if cmd.get("window").is_none()
            && cmd.get("_routed").is_none()
            && let Some(sid) = &space_id
            && let Some(target_wid) = mods::window_for_space(sid)
            && target_wid != self.window_id
        {
            if let Some(obj) = cmd.as_object_mut() {
                obj.insert("_routed".into(), json!(true));
            }
            mods::request_window(target_wid, Request::Control { cmd, reply });
            return None;
        }

        // 仅在调用方未显式传入 `pane`/`space` 时补全默认目标，绝不覆盖显式参数。
        if let Some(raw_name) = cmd.get("do").and_then(Value::as_str).map(str::to_owned) {
            let normalized = crate::keys::current(&raw_name);
            let action = normalized.split_once(':').map_or(normalized.as_str(), |(a, _)| a);
            let default_field = match action {
                "pane.split" | "pane.close" | "pane.zoom" | "pane.rename" | "pane.resize" | "pane.swap" => {
                    Some(("pane", pane_id))
                }
                "tab.new" => space_id.map(|sid| ("space", sid)),
                _ => None,
            };
            if let Some((key, val)) = default_field
                && let Some(obj) = cmd.as_object_mut()
            {
                let args = obj.entry("args").or_insert_with(|| json!({}));
                if args.is_null() {
                    *args = json!({});
                }
                if let Some(map) = args.as_object_mut()
                    && map.get(key).is_none_or(Value::is_null)
                {
                    map.insert(key.into(), json!(val));
                }
            }
        }
        Some((cmd, reply))
    }
}
