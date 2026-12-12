//! Charsiu 最近关闭 Space 历史记录与完整恢复（`space.reopen` / `space.forget`）。
//!
//! 从 `src/window.rs` 抽离，降低与上游 Herdr 同步时的核心文件冲突面。

use super::*;

impl AppWindow {
    /// 构建发布给 Mod 的 `recentSpaces()` 快照列表。
    pub(super) fn recent_spaces_json(&self, home_dir: &str) -> Value {
        let list: Vec<Value> = self
            .model
            .recent
            .iter()
            .enumerate()
            .map(|(i, r)| {
                json!({
                    "index": i + 1,
                    "name": r.name,
                    "display_name": r.display_name(home_dir),
                    "folder": r.folder,
                    "machine": r.machine,
                    "closed_at": r.closed_at,
                    "tabs": r.tabs.len(),
                    "panes": r.pane_count(),
                    "tab_names": r.tabs.iter().map(|t| t.name.clone()).collect::<Vec<_>>(),
                })
            })
            .collect();
        Value::Array(list)
    }

    /// 处理 `space.reopen` 命令参数校验与调用；返回 `true` 表示需继续执行 `sync`。
    pub(super) fn dispatch_space_reopen(&mut self, a: &Value, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(focus) = Self::focus(a) else {
            self.fail("space.reopen focus is true or false");
            return false;
        };
        let index = match a.get("index") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_u64().filter(|&n| n >= 1) {
                Some(n) => Some(n as usize),
                None => {
                    self.fail("space.reopen index must be a positive integer");
                    return false;
                }
            },
        };
        let name = match a.get("name") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => {
                self.fail("space.reopen name must be a string");
                return false;
            }
        };
        let open_in_window = match a.get("window") {
            None | Some(Value::Null) => self.person.space_per_window && focus && self.model.active.is_some(),
            Some(Value::Bool(b)) => *b,
            Some(_) => {
                self.fail("space.reopen window must be true or false");
                return false;
            }
        };
        let r = self.reopen_space(index, name, open_in_window, focus, window, cx);
        self.answer(r);
        true
    }

    /// 处理 `space.forget` 命令：删除单条或全部最近关闭记录并同步广播到其他窗口。
    /// 返回 `true` 表示需继续执行 `sync`。
    pub(super) fn dispatch_space_forget(&mut self, a: &Value) -> bool {
        let index = match a.get("index") {
            None | Some(Value::Null) => None,
            Some(v) => match v.as_u64().filter(|&n| n >= 1) {
                Some(n) => Some(n as usize),
                None => {
                    self.fail("space.forget index must be a positive integer");
                    return false;
                }
            },
        };
        let all = match a.get("all") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(_) => {
                self.fail("space.forget all must be true or false");
                return false;
            }
        };
        let removed_keys = if all {
            None
        } else {
            index
                .and_then(|idx| idx.checked_sub(1))
                .and_then(|i| self.model.recent.get(i))
                .map(|r| vec![r.window_state_key()])
        };
        let removed = match self.model.forget_recent(index, all) {
            Ok(removed) => removed,
            Err(error) => {
                self.fail(error);
                return false;
            }
        };
        // 同步清理已遗忘历史 Space 对应的窗口几何归档。
        crate::place::forget_recent_space_windows(removed_keys.as_deref());
        // 立即同步给其他窗口，确保主窗口与其他窗口同步刷新并落盘 view.json / app-windows.json。
        self.sync_recent_broadcast();
        self.answer(Ok(json!({ "removed": removed, "remaining": self.model.recent.len() })));
        true
    }

    /// 供 `space.reopen` 同步重建历史 Space 内全部终端节点使用。
    pub(super) fn spawn(
        &mut self,
        argv: Option<Vec<String>>,
        cwd: String,
        follow: bool,
        space: &str,
        ctx: &str,
        on: Option<&str>,
        size: Option<(u16, u16)>,
        window: &Window,
    ) -> Result<(String, String), String> {
        let argv = argv.unwrap_or_default();
        self.require_document(on)?;
        let labels = json!({
            "herdr.space": crate::mirror::local(space, on),
            "herdr.tab": crate::mirror::local(ctx, on),
            "herdr.seen": "0",
        });
        let display = crate::terminal::initial_display(window);
        let (addr, cwd) = run_following_folder(cwd, follow, on, |cwd| {
            match self.core.run(argv.clone(), cwd.clone(), labels.clone(), on, size, display.clone()) {
                Err(e) if on.is_some()
                    && argv.first().map(String::as_str) == Some("sh")
                    && crate::hc::error_kind(&e) == Some("spawn_failed")
                    && format!("{e:#}").contains("not found") =>
                {
                    self.core.run(Self::powershell_argv(&argv), cwd, labels.clone(), on, size, display.clone())
                }
                result => result,
            }
        })
        .map_err(|e| format!("cannot start a terminal: {e:#}"))?;
        self.born.borrow_mut().insert(addr.clone(), Instant::now());
        if !cwd.is_empty() {
            self.cwds.insert(addr.clone(), cwd.clone());
        }
        Ok((addr, cwd))
    }

    /// 按历史快照完整重建最近关闭的 Space（包含 Tab/分屏树、标题、Mod 面板和各终端工作目录）。
    /// 若中途任一终端启动失败，则回滚关闭已建终端并保留历史记录。
    pub(super) fn reopen_space(
        &mut self,
        index: Option<usize>,
        name: Option<&str>,
        open_in_window: bool,
        focus: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Result<Value, String> {
        if self.model.recent.is_empty() {
            return Err("no recently closed spaces".into());
        }
        let home_dir = home();
        let pos = if let Some(idx) = index {
            idx.checked_sub(1).filter(|&i| i < self.model.recent.len()).ok_or_else(|| {
                format!("no recently closed space at index {idx} (have {})", self.model.recent.len())
            })?
        } else if let Some(want) = name {
            let want_lower = want.to_lowercase();
            self.model
                .recent
                .iter()
                .position(|r| r.name == want || r.display_name(&home_dir) == want || r.folder == want)
                .or_else(|| {
                    self.model.recent.iter().position(|r| {
                        r.name.to_lowercase() == want_lower || r.display_name(&home_dir).to_lowercase() == want_lower
                    })
                })
                .ok_or_else(|| format!("no recently closed space matching {want:?}"))?
        } else {
            0
        };
        let entry = self.model.recent[pos].clone();
        let on = entry.machine.as_deref();
        // 先前置校验目标机器文档可用，避免远端离线时半途失败或误删历史条目。
        self.require_document(on)?;

        let space_id = self.model.fresh_id_on("sp", on);
        let fallback_folder = if !entry.folder.is_empty() {
            entry.folder.clone()
        } else if on.is_some() {
            String::new()
        } else {
            home_dir.clone()
        };
        let recent_tabs = if entry.tabs.is_empty() {
            vec![model::RecentTab {
                name: String::new(),
                root: model::RecentNode::Terminal {
                    size: None,
                    title: None,
                    cwd: (!fallback_folder.is_empty()).then(|| fallback_folder.clone()),
                },
                focused_leaf: Some(0),
            }]
        } else {
            entry.tabs.clone()
        };

        let mut tabs = Vec::with_capacity(recent_tabs.len());
        let mut spawned_terminals = Vec::new();
        let mut restored_folder = fallback_folder.clone();
        let mut captured_folder = false;

        let build_result: Result<(), String> = (|| {
            for rtab in &recent_tabs {
                let tab_id = self.model.fresh_id_on("tb", on);
                let mut leaf_ids = Vec::new();
                let rebuilt = restore_recent_node(
                    &rtab.root,
                    &mut || Model::new_id_on("p", on),
                    &mut || Model::new_id_on("c", on),
                    &mut |cwd| {
                        let dir = cwd
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned)
                            .unwrap_or_else(|| fallback_folder.clone());
                        let (addr, actual_cwd) = self.spawn(None, dir, true, &space_id, &tab_id, on, None, window)?;
                        if !captured_folder && !actual_cwd.is_empty() {
                            restored_folder = actual_cwd;
                            captured_folder = true;
                        }
                        spawned_terminals.push(addr.clone());
                        Ok(addr)
                    },
                    &mut leaf_ids,
                )?;
                let mut root = match rebuilt.kind {
                    crate::layout::Kind::Row { .. } | crate::layout::Kind::Column { .. } => {
                        let mut node = rebuilt;
                        node.id = tab_id.clone();
                        node
                    }
                    _ => Node::container(&tab_id, Axis::Row, vec![rebuilt]),
                };
                if root.id.is_empty() {
                    root.id = tab_id.clone();
                }
                let focused = rtab
                    .focused_leaf
                    .and_then(|i| leaf_ids.get(i).cloned())
                    .or_else(|| leaf_ids.first().cloned());
                tabs.push(Tab {
                    id: tab_id,
                    name: rtab.name.clone(),
                    root,
                    focused,
                    before: Vec::new(),
                    zoomed: None,
                    settled: None,
                    rest: Default::default(),
                });
            }
            Ok(())
        })();

        if let Err(error) = build_result {
            if !spawned_terminals.is_empty() {
                self.close_terminals(spawned_terminals, cx);
            }
            return Err(error);
        }

        self.model.recent.remove(pos);
        let active_tab = entry
            .active_tab
            .and_then(|i| tabs.get(i))
            .or_else(|| tabs.first())
            .map(|t| t.id.clone());
        let tab_ids: Vec<String> = tabs.iter().map(|t| t.id.clone()).collect();
        self.model.spaces.push(model::Space {
            id: space_id.clone(),
            name: entry.name.clone(),
            folder: restored_folder,
            machine: entry.machine.clone(),
            tabs,
            active: active_tab,
            rest: Default::default(),
        });
        if (focus && !open_in_window) || self.model.active_index().is_none() {
            self.model.active = Some(space_id.clone());
        }

        let recent_window = crate::place::take_recent_space_window(&entry.window_state_key());
        let mut opened_window = None;
        if open_in_window {
            // 先提交新建 Space 文档，再拉起目标窗口；新窗携带 pinned_initial_space 防竞态并还原原窗口位置与布局。
            self.flush_documents(false, window, cx);
            match self.open_space_window_with_saved(&space_id, None, recent_window, 1, window, cx) {
                Ok((id, _, _)) => opened_window = Some(id),
                Err(error) => {
                    self.model.active = Some(space_id);
                    return Err(error);
                }
            }
        }

        Ok(json!({
            "space": space_id,
            "tabs": tab_ids,
            "terminals": spawned_terminals,
            "window": opened_window,
        }))
    }
}

/// 递归把保存的 `RecentNode` 快照重建为活体 `Node` 分屏树，保留分屏方向、比例、自定义标题、
/// Mod 面板与各终端最后记录的工作目录。
pub(super) fn restore_recent_node(
    recent: &model::RecentNode,
    next_pane_id: &mut impl FnMut() -> String,
    next_container_id: &mut impl FnMut() -> String,
    spawn_terminal: &mut impl FnMut(Option<&str>) -> Result<String, String>,
    leaf_ids: &mut Vec<String>,
) -> Result<Node, String> {
    match recent {
        model::RecentNode::Row { size, children } | model::RecentNode::Column { size, children } => {
            let axis = if matches!(recent, model::RecentNode::Row { .. }) { Axis::Row } else { Axis::Column };
            let mut rebuilt = Vec::with_capacity(children.len());
            for child in children {
                rebuilt.push(restore_recent_node(child, next_pane_id, next_container_id, spawn_terminal, leaf_ids)?);
            }
            if rebuilt.is_empty() {
                let addr = spawn_terminal(None)?;
                let id = next_pane_id();
                leaf_ids.push(id.clone());
                return Ok(Node::block(id, Content::Terminal { terminal: addr }));
            }
            let mut node = Node::container(next_container_id(), axis, rebuilt);
            node.size = *size;
            Ok(node)
        }
        model::RecentNode::Terminal { size, title, cwd } => {
            let addr = spawn_terminal(cwd.as_deref())?;
            let id = next_pane_id();
            leaf_ids.push(id.clone());
            let mut node = Node::block(id, Content::Terminal { terminal: addr });
            node.size = *size;
            node.title = title.clone();
            Ok(node)
        }
        model::RecentNode::Mod { size, title, name, props } => {
            let id = next_pane_id();
            leaf_ids.push(id.clone());
            let mut node = Node::block(id, Content::Mod { name: name.clone(), props: props.clone() });
            node.size = *size;
            node.title = title.clone();
            Ok(node)
        }
    }
}
