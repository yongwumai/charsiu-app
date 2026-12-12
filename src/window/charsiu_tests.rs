// Charsiu 多窗口、单窗单 Space 与最近关闭 Space 恢复专项测试。
// 通过 `include!("window/charsiu_tests.rs")` 挂载在 `window::tests` 内，
// 保持 `in_own_process` 依赖的 `window::tests::<name>` 精确测试路径不变。

#[test]
fn multi_window_spaces_and_close_stay_isolated() {
    in_own_process("multi_window_spaces");
}

#[gpui::test]
fn multi_window_spaces(cx: &mut gpui::TestAppContext) {
    use serde_json::json;
    if !running_alone("multi_window_spaces") {
        return;
    }
    let probe = r#"import { View, div } from "gpui-kit";
import { focused, nextCommand, setShared } from "herdr";

export default class MultiProbe extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === null) break;
        setShared(`probe.${cmd}`, focused()?.space ?? null);
      }
    });
  }
  render() {
    return div();
  }
}
"#;
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "multi-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let (view1, cx) = open_window(cx, "multi-probe", probe, layout);
    let (win1_id, win2_id) = view1.update_in(cx, |this, window, cx| {
        this.model.add_space("s1", "Alpha", "/alpha", super::Tab::new("t1", "one", "p1", "term1"));
        this.model.add_space("s2", "Beta", "/beta", super::Tab::new("t2", "two", "p2", "term2"));
        this.model.active = Some("s1".into());
        this.sync(window, cx);
        assert_eq!(this.desired_window_title(), "Alpha — Charsiu");
        let reply = this.run_as("window.new", json!({ "space": "s2" }), false, window, cx);
        let win2_id = reply["window"].as_u64().expect("window.new returned window id");
        assert_eq!(reply["space"].as_str(), Some("s2"));
        (this.window_id, win2_id)
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    assert_ne!(win1_id, win2_id);

    assert!(crate::mods::send_command_for(win1_id, "multi-probe", "w1"));
    assert!(crate::mods::send_command_for(win2_id, "multi-probe", "w2"));
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("probe.w1"), Some(json!("s1")));
    assert_eq!(crate::mods::shared("probe.w2"), Some(json!("s2")));

    // Verify per-window control routing reports each window's independent space, title and count.
    let ask = |window_id: u64, cmd: serde_json::Value, cx: &mut gpui::VisualTestContext| {
        let (tx, rx) = std::sync::mpsc::channel();
        crate::mods::request_window(window_id, crate::mods::Request::Control { cmd, reply: tx });
        cx.run_until_parked();
        rx.try_recv().unwrap()
    };
    let status1 = ask(win1_id, json!({ "status": true }), cx);
    let status2 = ask(win2_id, json!({ "status": true }), cx);
    assert_eq!(status1["window"], json!(win1_id));
    assert_eq!(status1["windows"], json!(2));
    assert_eq!(status1["space"], json!("s1"));
    assert_eq!(status2["window"], json!(win2_id));
    assert_eq!(status2["windows"], json!(2));
    assert_eq!(status2["space"], json!("s2"));
    let summary2 = ask(win2_id, json!({ "window_summary": true }), cx);
    assert_eq!(summary2["title"], json!("Beta — Charsiu"));

    let session_text = std::fs::read_to_string(crate::mods::app_dir().join("app-windows.json")).unwrap();
    let session: serde_json::Value = serde_json::from_str(&session_text).unwrap();
    assert_eq!(session["windows"].as_array().unwrap().len(), 2);

    crate::mods::request_window(win2_id, crate::mods::Request::Run { name: "window.close".into(), args: json!({}) });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);
    assert!(!super::QUITTING.load(std::sync::atomic::Ordering::SeqCst));
    assert!(crate::mods::send_command_for(win1_id, "multi-probe", "after_close"));
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("probe.after_close"), Some(json!("s1")));
    let session_after: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(crate::mods::app_dir().join("app-windows.json")).unwrap()).unwrap();
    assert_eq!(session_after["windows"].as_array().unwrap().len(), 1);
}

#[test]
fn restore_recent_node_rebuilds_nested_splits_mod_panes_sizes_titles_and_cwds() {
    use crate::layout::{Content, Kind, Size};
    use crate::model::RecentNode;
    use serde_json::json;

    let tree = RecentNode::Row {
        size: None,
        children: vec![
            RecentNode::Terminal {
                size: Some(Size::Weight { weight: 2.0 }),
                title: Some("api".into()),
                cwd: Some("/work/api".into()),
            },
            RecentNode::Column {
                size: Some(Size::Weight { weight: 1.0 }),
                children: vec![
                    RecentNode::Terminal {
                        size: Some(Size::Weight { weight: 1.0 }),
                        title: None,
                        cwd: Some("/work/web".into()),
                    },
                    RecentNode::Mod {
                        size: Some(Size::Weight { weight: 1.5 }),
                        title: Some("notes".into()),
                        name: "files".into(),
                        props: json!({ "path": "/work/README.md" }),
                    },
                ],
            },
        ],
    };
    let mut p_seq = 0usize;
    let mut c_seq = 0usize;
    let mut spawned = Vec::new();
    let mut leaves = Vec::new();
    let rebuilt = super::charsiu_reopen::restore_recent_node(
        &tree,
        &mut || {
            p_seq += 1;
            format!("p{p_seq}")
        },
        &mut || {
            c_seq += 1;
            format!("c{c_seq}")
        },
        &mut |cwd| {
            spawned.push(cwd.map(str::to_owned));
            Ok(format!("term-{}", spawned.len()))
        },
        &mut leaves,
    )
    .unwrap();

    assert_eq!(spawned, vec![Some("/work/api".into()), Some("/work/web".into())]);
    assert_eq!(leaves, vec!["p1", "p2", "p3"]);
    let Kind::Row { children } = &rebuilt.kind else {
        panic!("expected top-level row");
    };
    assert_eq!(children.len(), 2);
    assert_eq!(children[0].size, Some(Size::Weight { weight: 2.0 }));
    assert_eq!(children[0].title.as_deref(), Some("api"));
    assert_eq!(children[0].terminal(), Some("term-1"));
    assert_eq!(children[1].size, Some(Size::Weight { weight: 1.0 }));
    let Kind::Column { children: right } = &children[1].kind else {
        panic!("expected nested column");
    };
    assert_eq!(right[0].terminal(), Some("term-2"));
    assert_eq!(right[1].title.as_deref(), Some("notes"));
    assert_eq!(right[1].size, Some(Size::Weight { weight: 1.5 }));
    assert!(matches!(right[1].content(), Some(Content::Mod { name, props }) if name == "files" && props["path"] == "/work/README.md"));
}

#[test]
fn space_reopen_restores_structure_syncs_recent_and_opens_in_new_window() {
    in_own_process("space_reopen_flow");
}

#[gpui::test]
fn space_reopen_flow(cx: &mut gpui::TestAppContext) {
    use crate::layout::{Axis, Content, Node, Size};
    use serde_json::json;
    if !running_alone("space_reopen_flow") {
        return;
    }
    let probe = r#"import { View, div } from "gpui-kit";
import { nextCommand, recentSpaces, setShared, spaces } from "herdr";

export default class ReopenProbe extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === null) break;
        setShared(`reopen.${cmd}`, { recent: recentSpaces(), spaces: spaces().map(s => s.name) });
      }
    });
  }
  render() {
    return div();
  }
}
"#;
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "reopen-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let (view1, cx) = open_window(cx, "reopen-probe", probe, layout);
    let (win1_id, win2_id) = view1.update_in(cx, |this, window, cx| {
        this.person.space_per_window = false;
        // Mark local document available in offline test so structural commands succeed.
        this.documents.entry(String::new()).or_default().available = true;
        this.model.add_space("s1", "Keep", "/keep", super::Tab::new("t1", "keep-tab", "p1", "term1"));

        // Second space uses mod panes so full reopen succeeds without a live core daemon.
        let mut left = Node::block("m1", Content::Mod { name: "reopen-probe".into(), props: json!({ "slot": "a" }) });
        left.title = Some("left-mod".into());
        left.size = Some(Size::Weight { weight: 2.0 });
        let mut right = Node::block("m2", Content::Mod { name: "reopen-probe".into(), props: json!({ "slot": "b" }) });
        right.title = Some("right-mod".into());
        right.size = Some(Size::Weight { weight: 1.0 });
        let tab_a = super::Tab {
            id: "ta".into(),
            name: "Workspace".into(),
            root: Node::container("ta", Axis::Row, vec![left, right]),
            focused: Some("m2".into()),
            before: vec![],
            zoomed: None,
            settled: None,
            rest: Default::default(),
        };
        let tab_b = super::Tab::with_pane("tb", "Board", Node::block("m3", Content::Mod { name: "reopen-probe".into(), props: json!({ "slot": "c" }) }));
        this.model.add_space("s2", "Backend", "/work/backend", tab_a);
        this.model.add_tab("s2", tab_b);
        this.sync(window, cx);

        let win2 = this.run_as("window.new", json!({ "space": "s1" }), false, window, cx);
        let win2_id = win2["window"].as_u64().unwrap();
        (this.window_id, win2_id)
    });
    cx.run_until_parked();

    // Closing "Backend" in Window 1 records its 2 tabs / 3 panes and syncs recentSpaces() to Window 2.
    view1.update_in(cx, |this, window, cx| {
        let reply = this.run_as("space.close", json!({ "id": "s2", "confirmed": true }), false, window, cx);
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(this.model.recent.len(), 1);
        assert_eq!(this.model.recent[0].tabs.len(), 2);
        assert_eq!(this.model.recent[0].pane_count(), 3);
    });
    cx.run_until_parked();

    assert!(crate::mods::send_command_for(win2_id, "reopen-probe", "w2_after_close"));
    cx.run_until_parked();
    let w2_state = crate::mods::shared("reopen.w2_after_close").unwrap();
    assert_eq!(w2_state["recent"].as_array().unwrap().len(), 1);
    assert_eq!(w2_state["recent"][0]["display_name"], json!("Backend"));
    assert_eq!(w2_state["recent"][0]["tabs"], json!(2));
    assert_eq!(w2_state["recent"][0]["panes"], json!(3));

    // Reopen "Backend" directly in a 3rd OS window and verify structure + history cleared across windows.
    let win3_id = view1.update_in(cx, |this, window, cx| {
        let reply = this.run_as("space.reopen", json!({ "index": 1, "window": true }), false, window, cx);
        assert!(reply.get("error").is_none(), "{reply}");
        let restored_id = reply["space"].as_str().unwrap();
        let restored = this.model.space(restored_id).unwrap();
        assert_eq!(restored.name, "Backend");
        assert_eq!(restored.folder, "/work/backend");
        assert_eq!(restored.tabs.len(), 2);
        assert_eq!(restored.tabs[0].name, "Workspace");
        assert_eq!(restored.tabs[0].root.panes().len(), 2);
        assert_eq!(restored.tabs[0].root.panes()[0].title.as_deref(), Some("left-mod"));
        assert_eq!(restored.tabs[0].root.panes()[1].title.as_deref(), Some("right-mod"));
        assert_eq!(restored.tabs[0].focused.as_deref(), Some(restored.tabs[0].root.panes()[1].id.as_str()));
        assert_eq!(restored.tabs[1].name, "Board");
        assert_eq!(restored.active.as_deref(), Some(restored.tabs[1].id.as_str()));
        assert!(this.model.recent.is_empty());
        reply["window"].as_u64().unwrap()
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 3);
    assert_ne!(win3_id, win1_id);
    assert_ne!(win3_id, win2_id);

    // Window 2 also received the cleared recentSpaces() list.
    assert!(crate::mods::send_command_for(win2_id, "reopen-probe", "w2_after_reopen"));
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("reopen.w2_after_reopen").unwrap()["recent"], json!([]));
}

#[test]
fn space_per_window_defaults_and_lifecycle() {
    assert!(crate::settings::Person::default().space_per_window);
    assert!(crate::settings::Settings::default().space_per_window);
    in_own_process("space_per_window_flow");
}

#[gpui::test]
fn space_per_window_flow(cx: &mut gpui::TestAppContext) {
    use crate::layout::{Content, Node};
    use crate::mirror::Document;
    use crate::mirror_sync::Outcome;
    use serde_json::json;
    if !running_alone("space_per_window_flow") {
        return;
    }
    let probe = r#"
import { View, div } from "gpui-kit";
export default class P extends View {
  render() { return div(); }
}
"#;
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "spw-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let (view1, cx) = open_window(cx, "spw-probe", probe, layout);

    let ask = |window_id: u64, cmd: serde_json::Value, cx: &mut gpui::VisualTestContext| {
        let (tx, rx) = std::sync::mpsc::channel();
        crate::mods::request_window(window_id, crate::mods::Request::Control { cmd, reply: tx });
        cx.run_until_parked();
        rx.try_recv().unwrap()
    };

    // 构造包含两个 Space 的初始文档（使用 mod pane 以便离线测试可完整重开）。
    let mut seed = crate::model::Model::default();
    seed.add_space(
        "s1",
        "Alpha",
        "/alpha",
        super::Tab::with_pane("t1", "one", Node::block("m1", Content::Mod { name: "spw-probe".into(), props: json!({}) })),
    );
    seed.add_space(
        "s2",
        "Beta",
        "/beta",
        super::Tab::with_pane("t2", "two", Node::block("m2", Content::Mod { name: "spw-probe".into(), props: json!({}) })),
    );
    seed.add_tab(
        "s2",
        super::Tab::with_pane("t2b", "two-b", Node::block("m2b", Content::Mod { name: "spw-probe".into(), props: json!({}) })),
    );
    let doc = Document::capture(&seed, None);

    // 在测试配置目录下放置最小 window-new mod，以验证人手触发 window.new 弹出选择器。
    let wn_dir = crate::mods::app_dir().join("mods/window-new");
    std::fs::create_dir_all(&wn_dir).unwrap();
    std::fs::write(wn_dir.join("mod.json"), r#"{ "place": "none" }"#).unwrap();
    std::fs::write(wn_dir.join("main.js"), probe).unwrap();

    // 1. 首次从 core 读到 2 个 Space 时，自动为第 2 个 Space 打开独立窗口。
    let win1_id = view1.update_in(cx, |this, window, cx| {
        this.sync_folders(window, cx);
        assert!(this.person.space_per_window);
        this.documents.entry(String::new()).or_default().connection(true, None, None);
        this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
        this.sync(window, cx);
        this.window_id
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    let win2_id = crate::mods::window_for_space("s2").expect("s2 should auto-open in window 2");
    assert_ne!(win2_id, win1_id);
    assert_eq!(ask(win1_id, json!({ "status": true }), cx)["space"], json!("s1"));
    assert_eq!(ask(win2_id, json!({ "status": true }), cx)["space"], json!("s2"));

    // 重复文档更新不得再次弹出重复窗口。
    view1.update_in(cx, |this, window, cx| {
        this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 2))], window, cx);
        this.sync(window, cx);
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);

    // 2. 在窗口 1 中选择已打开的 s2（或用 window.new 选中 s2 / 跨窗 tab.select / pane.focus）：
    // 保持窗口 1 停留在 s1，不额外新开窗口，并把焦点切到窗口 2 的对应 Tab/Pane。
    view1.update_in(cx, |this, window, cx| {
        let reply = this.run_as("space.select", json!({ "id": "s2" }), false, window, cx);
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(this.model.active.as_deref(), Some("s1"));

        let dup = this.run_as("window.new", json!({ "space": "s2" }), false, window, cx);
        assert_eq!(dup["window"], json!(win2_id));
        assert_eq!(dup["existing"], json!(true));

        // 人手触发无参 window.new 打开（并再次切换关闭）window-new 选择器弹窗。
        let opened = this.run_as("window.new", json!({}), true, window, cx);
        assert!(opened.get("error").is_none(), "{opened}");
        assert!(this.overlays.iter().any(|o| o.id == "window-new"));
        let toggled = this.run_as("window.new", json!({}), true, window, cx);
        assert!(toggled.get("error").is_none(), "{toggled}");
        assert!(!this.overlays.iter().any(|o| o.id == "window-new"));

        // 在窗口 1 执行指向 s2 中 t2 的 tab.select，应跨窗路由到窗口 2，窗口 1 不切 Space。
        let tab_reply = this.run_as("tab.select", json!({ "id": "t2" }), false, window, cx);
        assert!(tab_reply.get("error").is_none(), "{tab_reply}");
        assert_eq!(this.model.active.as_deref(), Some("s1"));
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    assert_eq!(ask(win2_id, json!({ "status": true }), cx)["tab"], json!("t2"));

    // 在窗口 1 执行指向 s2 中 m2b 的 pane.focus，应路由到窗口 2 并切换到 t2b。
    view1.update_in(cx, |this, window, cx| {
        let pane_reply = this.run_as("pane.focus", json!({ "pane": "m2b" }), false, window, cx);
        assert!(pane_reply.get("error").is_none(), "{pane_reply}");
        assert_eq!(this.model.active.as_deref(), Some("s1"));
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    assert_eq!(ask(win2_id, json!({ "status": true }), cx)["tab"], json!("t2b"));

    // 3. 手动关闭窗口 2（不关闭 s2 本身），再从窗口 1 点击 s2 应重新打开 s2 独立窗口。
    crate::mods::request_window(win2_id, crate::mods::Request::Run { name: "window.close".into(), args: json!({}) });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);
    assert!(crate::mods::window_for_space("s2").is_none());

    view1.update_in(cx, |this, window, cx| {
        let reply = this.run_as("space.select", json!({ "id": "s2" }), false, window, cx);
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(this.model.active.as_deref(), Some("s1"));
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    let win3_id = crate::mods::window_for_space("s2").expect("selecting closed space reopens its window");
    assert_ne!(win3_id, win1_id);
    assert_eq!(ask(win3_id, json!({ "status": true }), cx)["space"], json!("s2"));

    // 4. 在窗口 1 远程关闭 s2：s2 对应的窗口 3 应自动关闭，并记入历史。
    view1.update_in(cx, |this, window, cx| {
        let reply = this.run_as("space.close", json!({ "id": "s2", "confirmed": true }), false, window, cx);
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(this.model.recent.len(), 1);
        assert_eq!(this.model.recent[0].name, "Beta");
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);

    // 5. 不传 window 参数执行 space.reopen：默认自动在新窗口中恢复 Beta，窗口 1 保持 Alpha。
    let (reopened_id, win4_id) = view1.update_in(cx, |this, window, cx| {
        let reply = this.run_as("space.reopen", json!({ "index": 1 }), false, window, cx);
        assert!(reply.get("error").is_none(), "{reply}");
        assert_eq!(this.model.active.as_deref(), Some("s1"));
        let space_id = reply["space"].as_str().unwrap().to_owned();
        let wid = reply["window"].as_u64().expect("space.reopen defaults to new window");
        (space_id, wid)
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    assert_ne!(win4_id, win1_id);
    assert_eq!(ask(win4_id, json!({ "status": true }), cx)["space"], json!(reopened_id));

    // 6. 在窗口 4 关闭自身对应的 Beta Space：窗口 4 应自动关闭，并把历史同步回窗口 1。
    // 离线测试中窗口 4 的本地 doc slot 默认不可用，先将其标记为可用以执行结构修改。
    cx.update(|_, cx| {
        for handle in cx.windows() {
            if let Some(handle) = handle.downcast::<super::AppWindow>() {
                let _ = handle.update(cx, |this, _, _| {
                    if this.window_id == win4_id {
                        let slot = this.documents.entry(String::new()).or_default();
                        slot.connection(true, None, None);
                        slot.available = true;
                    }
                });
            }
        }
    });
    let close_reply = ask(
        win4_id,
        json!({ "do": "space.close", "args": { "id": reopened_id, "confirmed": true } }),
        cx,
    );
    assert!(close_reply.get("error").is_none(), "{close_reply}");
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);
    view1.update(cx, |this, _| {
        assert_eq!(this.model.active.as_deref(), Some("s1"));
        assert_eq!(this.model.recent.len(), 1);
        assert_eq!(this.model.recent[0].name, "Beta");
    });
}

#[test]
fn space_forget_removes_single_or_all_and_syncs_across_windows() {
    in_own_process("space_forget_flow");
}

#[gpui::test]
fn space_forget_flow(cx: &mut gpui::TestAppContext) {
    use serde_json::json;
    if !running_alone("space_forget_flow") {
        return;
    }
    let probe = r#"
import { View, div } from "gpui-kit";
import { nextCommand, recentSpaces, setShared } from "herdr";
export default class ForgetProbe extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === null) break;
        setShared(`forget.${cmd}`, recentSpaces().map(r => r.display_name));
      }
    });
  }
  render() {
    return div();
  }
}
"#;
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "forget-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let (view1, cx) = open_window(cx, "forget-probe", probe, layout);
    let ask = |window_id: u64, cmd: serde_json::Value, cx: &mut gpui::VisualTestContext| {
        let (tx, rx) = std::sync::mpsc::channel();
        crate::mods::request_window(window_id, crate::mods::Request::Control { cmd, reply: tx });
        cx.run_until_parked();
        rx.try_recv().unwrap()
    };
    let win2_id = view1.update_in(cx, |this, window, cx| {
        this.person.space_per_window = false;
        this.model.add_space("s1", "Keep", "/keep", super::Tab::new("t1", "k", "p1", "term1"));
        this.model.add_space("s2", "OldA", "/old-a", super::Tab::new("t2", "a", "p2", "term2"));
        this.model.add_space("s3", "OldB", "/old-b", super::Tab::new("t3", "b", "p3", "term3"));
        let doc = crate::mirror::Document::capture(&this.model, None);
        let slot = this.documents.entry(String::new()).or_default();
        slot.available = true;
        slot.document = Some(doc);
        this.sync(window, cx);
        let win2 = this.run_as("window.new", json!({ "space": "s1" }), false, window, cx);
        win2["window"].as_u64().unwrap()
    });
    cx.run_until_parked();

    // 在窗口 1 先后关闭 OldA 与 OldB，最近关闭顺序为 [OldB, OldA]。
    view1.update_in(cx, |this, window, cx| {
        assert!(this.run_as("space.close", json!({ "id": "s2", "confirmed": true }), false, window, cx).get("error").is_none());
        assert!(this.run_as("space.close", json!({ "id": "s3", "confirmed": true }), false, window, cx).get("error").is_none());
        // 参数校验：空参、越界、同时传 index 与 all 均返回错误。
        assert!(this.run_as("space.forget", json!({}), false, window, cx).get("error").is_some());
        assert!(this.run_as("space.forget", json!({ "index": 0 }), false, window, cx).get("error").is_some());
        assert!(this.run_as("space.forget", json!({ "index": 9 }), false, window, cx).get("error").is_some());
        assert!(this.run_as("space.forget", json!({ "index": 1, "all": true }), false, window, cx).get("error").is_some());
    });
    cx.run_until_parked();

    // 在非主窗口（窗口 2）删除第 1 条历史记录（OldB），验证同步回主窗口并落盘 view.json。
    let remove_one = ask(win2_id, json!({ "do": "space.forget", "args": { "index": 1 } }), cx);
    assert_eq!(remove_one["removed"], json!(1));
    assert_eq!(remove_one["remaining"], json!(1));
    cx.run_until_parked();

    view1.update(cx, |this, _| {
        assert_eq!(this.model.recent.len(), 1);
        assert_eq!(this.model.recent[0].name, "OldA");
    });
    let saved_after_one: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(crate::mods::app_dir().join("view.json")).unwrap()).unwrap();
    assert_eq!(saved_after_one["recent"].as_array().unwrap().len(), 1);
    assert_eq!(saved_after_one["recent"][0]["name"], json!("OldA"));
    assert!(crate::mods::send_command_for(win2_id, "forget-probe", "after_one"));
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("forget.after_one"), Some(json!(["OldA"])));

    // 在窗口 2 清空剩余历史，确认主窗口、窗口 2 与 view.json 均清空。
    let clear_all = ask(win2_id, json!({ "do": "space.forget", "args": { "all": true } }), cx);
    assert_eq!(clear_all["removed"], json!(1));
    assert_eq!(clear_all["remaining"], json!(0));
    cx.run_until_parked();

    view1.update(cx, |this, _| {
        assert!(this.model.recent.is_empty());
    });
    let saved_after_all: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(crate::mods::app_dir().join("view.json")).unwrap()).unwrap();
    assert_eq!(saved_after_all["recent"], json!([]));
    assert!(crate::mods::send_command_for(win2_id, "forget-probe", "after_all"));
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("forget.after_all"), Some(json!([])));
}

#[test]
fn space_per_window_restore_keeps_claims_and_prevents_duplicates() {
    in_own_process("space_per_window_restore_flow");
}

#[gpui::test]
fn space_per_window_restore_flow(cx: &mut gpui::TestAppContext) {
    use crate::layout::{Content, Node};
    use crate::mirror::{Document, View};
    use crate::mirror_sync::Outcome;
    use crate::place::SavedWindow;
    use serde_json::json;
    if !running_alone("space_per_window_restore_flow") {
        return;
    }
    let dir = crate::mods::app_dir();
    crate::mods::write_workspace().unwrap();
    let probe = r#"
import { View, div } from "gpui-kit";
export default class RestoreProbe extends View {
  render() { return div(); }
}
"#;
    let mod_dir = dir.join("mods/restore-probe");
    std::fs::create_dir_all(&mod_dir).unwrap();
    std::fs::write(mod_dir.join("mod.json"), r#"{ "place": "none" }"#).unwrap();
    std::fs::write(mod_dir.join("main.js"), probe).unwrap();
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "restore-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    std::fs::create_dir_all(dir.join("layouts")).unwrap();
    std::fs::write(dir.join("layouts/test.json"), serde_json::to_string_pretty(&layout).unwrap()).unwrap();

    // 构造含两个 Space 的远端文档，并人为写入一条重复指向 s2 的脏会话记录。
    let mut seed = crate::model::Model::default();
    seed.add_space(
        "s1",
        "yunyu",
        "/yunyu",
        super::Tab::with_pane("t1", "one", Node::block("m1", Content::Mod { name: "restore-probe".into(), props: json!({}) })),
    );
    seed.add_space(
        "s2",
        "buji",
        "/buji",
        super::Tab::with_pane("t2", "two", Node::block("m2", Content::Mod { name: "restore-probe".into(), props: json!({}) })),
    );
    let doc = Document::capture(&seed, None);
    let v1 = View::capture(&seed).with_active("s1".into());
    let v2 = View::capture(&seed).with_active("s2".into());
    let v_deleted = View::capture(&seed).with_active("s_deleted".into());
    let dirty_session = json!({
        "windows": [
            { "id": "w4", "view": v1, "layout": "test" },
            { "id": "w2", "view": v2, "layout": "test" },
            { "id": "w3", "view": v2, "layout": "test" }
        ]
    });
    std::fs::write(dir.join("app-windows.json"), serde_json::to_string_pretty(&dirty_session).unwrap()).unwrap();

    cx.update(crate::mods::init);
    let _ = crate::mods::install_policy();
    crate::mods::set_shared("layout".into(), json!("test"));
    crate::mods::set_shared("frame.welcomed".into(), json!("test"));
    let core = crate::hc::offline();

    // 1. 按 open_main 的真实流程加载会话并同时打开所有恢复窗口，验证脏记录 w3 已被去重清理。
    let (win1_id, win2_id) = cx.update(|cx| {
        let session = crate::place::load_session(true);
        assert_eq!(session.len(), 2, "duplicate s2 slot should be deduplicated on load");
        let mut ids = Vec::new();
        for (index, saved) in session.into_iter().enumerate() {
            let launch = crate::WindowLaunch {
                slot_id: saved.id,
                initial_view: saved.view,
                initial_layout: saved.layout,
                seed_model: None,
                pinned_initial_space: None,
                bounds: crate::place::bounds_for(saved.place.as_ref(), cx),
                is_initial: index == 0,
            };
            ids.push(crate::open_additional_window(core.clone(), launch, cx).unwrap());
        }
        (ids[0], ids[1])
    });
    cx.run_until_parked();

    // 2. 文档尚未拉回前，两扇窗口刚执行完 build -> sync()，但路由中必须仍保留 s1 与 s2 的占位。
    let open_before_doc = crate::mods::open_spaces();
    assert!(open_before_doc.contains("s1"), "w4 should keep s1 claim before doc arrives");
    assert!(open_before_doc.contains("s2"), "w2 should keep s2 claim before doc arrives");
    assert_eq!(crate::mods::window_count(), 2);

    let find_handle = |target: u64, cx: &mut gpui::TestAppContext| -> gpui::WindowHandle<super::AppWindow> {
        cx.update(|cx| {
            cx.windows()
                .into_iter()
                .filter_map(|w| w.downcast::<super::AppWindow>())
                .find(|w| w.read(cx).unwrap().window_id == target)
                .unwrap()
        })
    };
    let h1 = find_handle(win1_id, cx);
    let h2 = find_handle(win2_id, cx);

    // 3. 模拟竞态：主窗口 w4 先于次窗口 w2 拿到文档并运行 ensure_space_windows，不得再为 s2 弹出第 3 扇窗。
    cx.update(|cx| {
        h1.update(cx, |this, window, cx| {
            this.documents.entry(String::new()).or_default().connection(true, None, None);
            this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
            this.sync(window, cx);
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2, "ensure_space_windows must not duplicate claimed s2");

    // 次窗口 w2 随后拿到文档，各自稳定停留在 s1 与 s2。
    cx.update(|cx| {
        h2.update(cx, |this, window, cx| {
            this.documents.entry(String::new()).or_default().connection(true, None, None);
            this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
            this.sync(window, cx);
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    assert_eq!(cx.update(|cx| h1.read(cx).unwrap().model.active.clone()), Some("s1".into()));
    assert_eq!(cx.update(|cx| h2.read(cx).unwrap().model.active.clone()), Some("s2".into()));

    // 4. 模拟失效恢复槽位（s_deleted 已不在文档中）：加载文档回落到 s1 时撞上 w4，应自动关闭自身去重。
    let stale_id = cx.update(|cx| {
        let launch = crate::WindowLaunch {
            slot_id: "w_stale".into(),
            initial_view: Some(v_deleted),
            initial_layout: Some("test".into()),
            seed_model: None,
            pinned_initial_space: None,
            bounds: crate::place::bounds_for(None, cx),
            is_initial: false,
        };
        crate::open_additional_window(core.clone(), launch, cx).unwrap()
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 3);
    let h_stale = find_handle(stale_id, cx);
    cx.update(|cx| {
        h_stale
            .update(cx, |this, window, cx| {
                this.documents.entry(String::new()).or_default().connection(true, None, None);
                this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
                if !this.draining {
                    this.sync(window, cx);
                }
            })
            .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2, "stale slot falling back to an open space must close itself");

    // 5. 脚本调用无参 window.new 与跨 Space tab.new，均不得让两扇窗口指向同一 Space。
    cx.update(|cx| {
        h1.update(cx, |this, window, cx| {
            let dup = this.run_as("window.new", json!({}), false, window, cx);
            assert_eq!(dup["window"], json!(win1_id));
            assert_eq!(dup["existing"], json!(true));

            let tab = this.run_as("tab.new", json!({ "space": "s2", "mod": "restore-probe" }), false, window, cx);
            assert!(tab.get("error").is_none(), "{tab}");
            assert_eq!(this.model.active.as_deref(), Some("s1"), "cross-space tab.new must keep w4 on s1");
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);

    // 验证持久化文件 app-windows.json 只包含 s1、s2 两扇不重复窗口。
    let saved: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("app-windows.json")).unwrap()).unwrap();
    let entries: Vec<SavedWindow> = serde_json::from_value(saved["windows"].clone()).unwrap();
    assert_eq!(entries.len(), 2);
    let saved_spaces: std::collections::HashSet<String> = entries
        .iter()
        .filter_map(|w| w.view.as_ref().and_then(|v| v.active()).map(str::to_owned))
        .collect();
    assert_eq!(saved_spaces, std::collections::HashSet::from(["s1".to_owned(), "s2".to_owned()]));
}

#[test]
fn caller_terminal_routes_to_owning_window_and_pane() {
    in_own_process("caller_terminal_flow");
}

#[gpui::test]
fn caller_terminal_flow(cx: &mut gpui::TestAppContext) {
    use crate::layout::{Axis, Content, Node};
    use serde_json::json;
    if !running_alone("caller_terminal_flow") {
        return;
    }
    let probe = r#"
import { View, div } from "gpui-kit";
export default class CallerProbe extends View {
  render() { return div(); }
}
"#;
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "caller-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let (view1, cx) = open_window(cx, "caller-probe", probe, layout);

    let ask = |window_id: u64, cmd: serde_json::Value, cx: &mut gpui::VisualTestContext| {
        let (tx, rx) = std::sync::mpsc::channel();
        crate::mods::request_window(window_id, crate::mods::Request::Control { cmd, reply: tx });
        cx.run_until_parked();
        rx.try_recv().unwrap()
    };

    let (win1_id, win2_id) = view1.update_in(cx, |this, window, cx| {
        this.documents.entry(String::new()).or_default().available = true;
        this.model.add_space("s1", "Alpha", "/alpha", super::Tab::new("t1", "one", "p1", "term1"));
        let tab2 = super::Tab {
            id: "t2".into(),
            name: "two".into(),
            root: Node::container(
                "t2",
                Axis::Row,
                vec![
                    Node::block("p2", Content::Terminal { terminal: "term2".into() }),
                    Node::block("p3", Content::Terminal { terminal: "term3".into() }),
                ],
            ),
            focused: Some("p3".into()),
            before: Vec::new(),
            zoomed: None,
            settled: None,
            rest: Default::default(),
        };
        this.model.add_space("s2", "Beta", "/beta", tab2);
        this.model.active = Some("s1".into());
        this.sync(window, cx);
        let reply = this.run_as("window.new", json!({ "space": "s2" }), false, window, cx);
        let win2_id = reply["window"].as_u64().unwrap();
        (this.window_id, win2_id)
    });
    cx.run_until_parked();
    // 离线测试中标记窗口 2 的本地文档槽位可用，确保结构修改命令可通过校验。
    cx.update(|_, cx| {
        for handle in cx.windows() {
            if let Some(handle) = handle.downcast::<super::AppWindow>() {
                let _ = handle.update(cx, |this, _, _| {
                    if this.window_id == win2_id {
                        this.documents.entry(String::new()).or_default().available = true;
                    }
                });
            }
        }
    });

    // 1. 即使请求先发到窗口 2，携带 caller_terminal=term1 仍应转发给窗口 1 并返回 s1 状态。
    let status = ask(win2_id, json!({ "status": true, "caller_terminal": "term1" }), cx);
    assert_eq!(status["window"], json!(win1_id));
    assert_eq!(status["space"], json!("s1"));

    // 2. 在窗口 2 上收到 caller_terminal=term1 的无参 pane.split（mod 面板），应转发给窗口 1 并切在 s1/p1 旁。
    let split1 = ask(
        win2_id,
        json!({
            "do": "pane.split",
            "args": { "direction": "right", "mod": "caller-probe" },
            "caller_terminal": "term1",
        }),
        cx,
    );
    assert!(split1.get("error").is_none(), "{split1}");
    let new_pane_s1 = split1["pane"].as_str().unwrap().to_owned();
    view1.update(cx, |this, _| {
        assert_eq!(this.model.tab("t1").unwrap().root.panes().len(), 2);
        assert!(this.model.tab("t1").unwrap().root.find(&new_pane_s1).is_some());
        assert_eq!(this.model.tab("t2").unwrap().root.panes().len(), 2);
    });

    // 3. 在窗口 2 内焦点停留在 p3 时，以 caller_terminal=term2 执行 pane.rename（省略 pane），应精准重命名 p2 而非 p3。
    let rename = ask(
        win2_id,
        json!({
            "do": "pane.rename",
            "args": { "name": "worker" },
            "caller_terminal": "term2",
        }),
        cx,
    );
    assert!(rename.get("error").is_none(), "{rename}");
    cx.update(|_, cx| {
        for handle in cx.windows() {
            if let Some(handle) = handle.downcast::<super::AppWindow>() {
                let _ = handle.update(cx, |this, _, _| {
                    if this.window_id == win2_id {
                        let root = &this.model.tab("t2").unwrap().root;
                        assert_eq!(root.find("p2").unwrap().title.as_deref(), Some("worker"));
                        assert_eq!(root.find("p3").unwrap().title, None);
                    }
                });
            }
        }
    });

    // 4. 在窗口 2 上收到 caller_terminal=term1 的 tab.new（省略 space），应建在 s1 而非 s2。
    let tab = ask(
        win2_id,
        json!({
            "do": "tab.new",
            "args": { "name": "dev", "mod": "caller-probe" },
            "caller_terminal": "term1",
        }),
        cx,
    );
    assert_eq!(tab["space"], json!("s1"), "{tab}");

    // 5. 未知终端地址：caller_strict=true 报错，非严格模式回退到目标窗口。
    let strict_err = ask(
        win2_id,
        json!({ "status": true, "caller_terminal": "t_missing", "caller_strict": true }),
        cx,
    );
    assert!(strict_err["error"].as_str().is_some_and(|e| e.contains("t_missing")), "{strict_err}");
    let fallback = ask(win2_id, json!({ "status": true, "caller_terminal": "t_missing" }), cx);
    assert_eq!(fallback["window"], json!(win2_id));
}

#[test]
fn closed_space_stays_closed_on_restart_and_restores_state_on_manual_reopen() {
    in_own_process("closed_space_restart_flow");
}

#[gpui::test]
fn closed_space_restart_flow(cx: &mut gpui::TestAppContext) {
    use crate::layout::{Axis, Content, Node};
    use crate::mirror::{Document, View};
    use crate::mirror_sync::Outcome;
    use serde_json::json;
    if !running_alone("closed_space_restart_flow") {
        return;
    }
    let dir = crate::mods::app_dir();
    crate::mods::write_workspace().unwrap();
    let probe = r#"
import { View, div } from "gpui-kit";
export default class ClosedSpaceProbe extends View {
  render() { return div(); }
}
"#;
    let mod_dir = dir.join("mods/closed-probe");
    std::fs::create_dir_all(&mod_dir).unwrap();
    std::fs::write(mod_dir.join("mod.json"), r#"{ "place": "none" }"#).unwrap();
    std::fs::write(mod_dir.join("main.js"), probe).unwrap();
    let base_layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "closed-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let alt_layout = json!({
        "id": "root",
        "type": "column",
        "children": [
            { "id": "probe", "type": "block", "content": { "mod": "closed-probe" } },
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    std::fs::create_dir_all(dir.join("layouts")).unwrap();
    std::fs::write(dir.join("layouts/test.json"), serde_json::to_string_pretty(&base_layout).unwrap()).unwrap();
    std::fs::write(dir.join("layouts/alt.json"), serde_json::to_string_pretty(&alt_layout).unwrap()).unwrap();

    // 构造包含 2 个 Space 的文档：s2 下含 2 个 Tab，其中 t2b 为左右分屏以便验证聚焦与缩放恢复。
    let mut seed = crate::model::Model::default();
    seed.add_space(
        "s1",
        "Alpha",
        "/alpha",
        super::Tab::with_pane("t1", "one", Node::block("m1", Content::Mod { name: "closed-probe".into(), props: json!({}) })),
    );
    seed.add_space(
        "s2",
        "Beta",
        "/beta",
        super::Tab::with_pane("t2a", "first", Node::block("m2a", Content::Mod { name: "closed-probe".into(), props: json!({}) })),
    );
    let tab_2b = super::Tab {
        id: "t2b".into(),
        name: "second".into(),
        root: Node::container(
            "t2b",
            Axis::Row,
            vec![
                Node::block("m2b", Content::Mod { name: "closed-probe".into(), props: json!({ "pane": "left" }) }),
                Node::block("m2c", Content::Mod { name: "closed-probe".into(), props: json!({ "pane": "right" }) }),
            ],
        ),
        focused: Some("m2b".into()),
        before: Vec::new(),
        zoomed: None,
        settled: None,
        rest: Default::default(),
    };
    seed.add_tab("s2", tab_2b);
    let doc = Document::capture(&seed, None);

    let v1 = View::capture(&seed).with_active("s1".into());
    let v2 = View::capture(&seed).with_active("s2".into());
    let initial_session = json!({
        "windows": [
            { "id": "main", "view": v1, "layout": "test" },
            { "id": "w2", "view": v2, "layout": "test" }
        ]
    });
    std::fs::write(dir.join("app-windows.json"), serde_json::to_string_pretty(&initial_session).unwrap()).unwrap();

    cx.update(crate::mods::init);
    let _ = crate::mods::install_policy();
    crate::mods::set_shared("layout".into(), json!("test"));
    crate::mods::set_shared("frame.welcomed".into(), json!("test"));
    let core = crate::hc::offline();

    let find_handle = |target: u64, cx: &mut gpui::TestAppContext| -> gpui::WindowHandle<super::AppWindow> {
        cx.update(|cx| {
            cx.windows()
                .into_iter()
                .filter_map(|w| w.downcast::<super::AppWindow>())
                .find(|w| w.read(cx).unwrap().window_id == target)
                .unwrap()
        })
    };

    // 1. 打开 s1 与 s2 两扇窗口并灌入初始文档。
    let (win1_id, win2_id) = cx.update(|cx| {
        let session = crate::place::load_session(true);
        assert_eq!(session.len(), 2);
        let mut ids = Vec::new();
        for (index, saved) in session.into_iter().enumerate() {
            let launch = crate::WindowLaunch {
                slot_id: saved.id,
                initial_view: saved.view,
                initial_layout: saved.layout,
                seed_model: None,
                pinned_initial_space: None,
                bounds: crate::place::bounds_for(saved.place.as_ref(), cx),
                is_initial: index == 0,
            };
            ids.push(crate::open_additional_window(core.clone(), launch, cx).unwrap());
        }
        (ids[0], ids[1])
    });
    cx.run_until_parked();

    let h1 = find_handle(win1_id, cx);
    let h2 = find_handle(win2_id, cx);
    for handle in [h1, h2] {
        cx.update(|cx| {
            handle
                .update(cx, |this, window, cx| {
                    this.documents.entry(String::new()).or_default().connection(true, None, None);
                    this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
                    this.sync(window, cx);
                })
                .unwrap();
        });
    }
    cx.run_until_parked();

    // 2. 在窗口 2（s2）中定制状态：切到 alt 布局、选定 t2b、聚焦并缩放 m2c。
    cx.update(|cx| {
        h2.update(cx, |this, window, cx| {
            let r = this.run_as("layout.switch", json!({ "name": "alt" }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            let r = this.run_as("tab.select", json!({ "id": "t2b" }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            let r = this.run_as("pane.focus", json!({ "pane": "m2c" }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            let r = this.run_as("pane.zoom", json!({ "pane": "m2c" }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            assert_eq!(this.layout_name, "alt");
            assert_eq!(this.model.space("s2").unwrap().active.as_deref(), Some("t2b"));
            assert_eq!(this.model.tab("t2b").unwrap().focused.as_deref(), Some("m2c"));
            assert_eq!(this.model.tab("t2b").unwrap().zoomed.as_deref(), Some("m2c"));
        })
        .unwrap();
    });
    cx.run_until_parked();

    // 3. 手动关闭窗口 2（不关闭 s2 本身）：应从 windows 移除，并归档至 closed_spaces。
    crate::mods::request_window(win2_id, crate::mods::Request::Run { name: "window.close".into(), args: json!({}) });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);
    assert!(crate::mods::window_for_space("s2").is_none());
    assert!(crate::place::is_space_closed("s2"));

    let disk_after_close: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("app-windows.json")).unwrap()).unwrap();
    assert_eq!(disk_after_close["windows"].as_array().unwrap().len(), 1);
    assert_eq!(disk_after_close["closed_spaces"]["s2"]["layout"], json!("alt"));
    assert_eq!(disk_after_close["closed_spaces"]["s2"]["view"]["spaces"]["s2"], json!("t2b"));
    assert_eq!(disk_after_close["closed_spaces"]["s2"]["view"]["tabs"]["t2b"]["focused"], json!("m2c"));
    assert_eq!(disk_after_close["closed_spaces"]["s2"]["view"]["tabs"]["t2b"]["zoomed"], json!("m2c"));

    // 4. 模拟应用退出并重启：on_app_quit 保存存活窗口，重开时只拉起退出前打开的 s1，不得自动弹出已关窗的 s2。
    cx.update(|cx| {
        let live_entries: Vec<_> = cx
            .windows()
            .into_iter()
            .filter_map(|w| w.downcast::<super::AppWindow>())
            .filter_map(|h| h.update(cx, |this, window, cx| this.capture_saved_window(window, cx)).ok())
            .collect();
        crate::place::save_session(live_entries);
        // 清理退出前的旧窗口实体。
        h1.update(cx, |this, window, cx| {
            this.close_mods_now(std::time::Instant::now() + std::time::Duration::from_millis(50), window, cx);
            crate::mods::unregister_window(this.window_id);
            window.remove_window();
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 0);

    // 重启加载会话：仅剩 s1 一扇窗口，且 closed_spaces["s2"] 保留。
    let restarted_win1_id = cx.update(|cx| {
        let session = crate::place::load_session(true);
        assert!(crate::place::has_saved_session());
        assert!(crate::place::is_space_closed("s2"));
        assert_eq!(session.len(), 1, "restart must only open previously open window s1");
        let saved = session.into_iter().next().unwrap();
        let launch = crate::WindowLaunch {
            slot_id: saved.id,
            initial_view: saved.view,
            initial_layout: saved.layout,
            seed_model: None,
            pinned_initial_space: None,
            bounds: crate::place::bounds_for(saved.place.as_ref(), cx),
            is_initial: true,
        };
        crate::open_additional_window(core.clone(), launch, cx).unwrap()
    });
    cx.run_until_parked();

    let rh1 = find_handle(restarted_win1_id, cx);
    cx.update(|cx| {
        rh1.update(cx, |this, window, cx| {
            this.documents.entry(String::new()).or_default().connection(true, None, None);
            this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
            this.sync(window, cx);
            // 写入一条最新 recent，验证稍后人工恢复 s2 不会用旧快照覆盖 recent。
            this.model.recent.push(crate::model::Recent {
                name: "KeepRecent".into(),
                folder: "/keep-recent".into(),
                closed_at: Some(42),
                active_tab: Some(0),
                ..Default::default()
            });
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1, "closed space s2 must stay closed after restart");
    assert!(crate::mods::window_for_space("s2").is_none());

    // 5. 人工重新打开 s2（space.select）：应弹出独立窗口并完整还原布局 alt、激活 Tab t2b、聚焦与缩放 m2c。
    cx.update(|cx| {
        rh1.update(cx, |this, window, cx| {
            let r = this.run_as("space.select", json!({ "id": "s2" }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            assert_eq!(this.model.active.as_deref(), Some("s1"));
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    let reopened_w2_id = crate::mods::window_for_space("s2").expect("manual reopen should open s2 window");
    assert!(!crate::place::is_space_closed("s2"));

    let rh2 = find_handle(reopened_w2_id, cx);
    // 模拟新窗拉回 core 文档后状态仍保持还原值。
    cx.update(|cx| {
        rh2.update(cx, |this, window, cx| {
            this.documents.entry(String::new()).or_default().connection(true, None, None);
            this.documents_updated(None, vec![(String::new(), Outcome::Read(doc.clone(), 1))], window, cx);
            this.sync(window, cx);
            assert_eq!(this.layout_name, "alt");
            assert_eq!(this.model.active.as_deref(), Some("s2"));
            assert_eq!(this.model.space("s2").unwrap().active.as_deref(), Some("t2b"));
            assert_eq!(this.model.tab("t2b").unwrap().focused.as_deref(), Some("m2c"));
            assert_eq!(this.model.tab("t2b").unwrap().zoomed.as_deref(), Some("m2c"));
            assert_eq!(this.model.recent.len(), 1);
            assert_eq!(this.model.recent[0].name, "KeepRecent");
        })
        .unwrap();
    });
    cx.run_until_parked();

    // 6. 再次关窗后通过 window.new { space: "s2" }（不传 layout）人工恢复，同样应还原 alt 布局与视图状态。
    crate::mods::request_window(reopened_w2_id, crate::mods::Request::Run { name: "window.close".into(), args: json!({}) });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);
    assert!(crate::place::is_space_closed("s2"));

    let win_new_id = cx.update(|cx| {
        rh1.update(cx, |this, window, cx| {
            let r = this.run_as("window.new", json!({ "space": "s2" }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            assert_eq!(r["layout"], json!("alt"));
            r["window"].as_u64().unwrap()
        })
        .unwrap()
    });
    cx.run_until_parked();
    let rh2_again = find_handle(win_new_id, cx);
    cx.update(|cx| {
        rh2_again
            .update(cx, |this, _, _| {
                assert_eq!(this.layout_name, "alt");
                assert_eq!(this.model.space("s2").unwrap().active.as_deref(), Some("t2b"));
                assert_eq!(this.model.tab("t2b").unwrap().focused.as_deref(), Some("m2c"));
                assert_eq!(this.model.tab("t2b").unwrap().zoomed.as_deref(), Some("m2c"));
            })
            .unwrap();
    });

    // 7. 彻底关闭 s2（space.close）：归档窗口布局到 closed_recent_windows（而非 closed_spaces），
    //    随后 space.reopen 人工恢复时自动还原 alt 布局。
    cx.update(|cx| {
        rh1.update(cx, |this, window, cx| {
            let r = this.run_as("space.close", json!({ "id": "s2", "confirmed": true }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
        })
        .unwrap();
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 1);
    assert!(!crate::place::is_space_closed("s2"));
    let disk_after_space_close: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("app-windows.json")).unwrap()).unwrap();
    assert!(disk_after_space_close.get("closed_spaces").is_none());
    let recent_windows = disk_after_space_close["closed_recent_windows"].as_object().unwrap();
    assert_eq!(recent_windows.len(), 1);
    assert_eq!(recent_windows.values().next().unwrap()["layout"], json!("alt"));

    let reopened_recent_wid = cx.update(|cx| {
        rh1.update(cx, |this, window, cx| {
            let r = this.run_as("space.reopen", json!({ "index": 1 }), false, window, cx);
            assert!(r.get("error").is_none(), "{r}");
            r["window"].as_u64().unwrap()
        })
        .unwrap()
    });
    cx.run_until_parked();
    assert_eq!(crate::mods::window_count(), 2);
    let rh_reopened = find_handle(reopened_recent_wid, cx);
    cx.update(|cx| {
        rh_reopened
            .update(cx, |this, _, _| {
                assert_eq!(this.layout_name, "alt");
            })
            .unwrap();
    });
    let disk_after_reopen: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("app-windows.json")).unwrap()).unwrap();
    assert!(disk_after_reopen.get("closed_recent_windows").is_none());
}

#[test]
fn file_preview_cmd_f_and_file_open_overlay_work_end_to_end() {
    in_own_process("file_preview_search_flow");
}

#[gpui::test]
fn file_preview_search_flow(cx: &mut gpui::TestAppContext) {
    use crate::layout::{Content, Node};
    use serde_json::json;
    if !running_alone("file_preview_search_flow") {
        return;
    }
    // 模拟真实 file-preview：内含 readonly Editor（会拦截 cmd-f 为 gpui_base::input::Search）并监听 nextCommand("search")。
    let preview_probe = r#"import { View, div } from "gpui-kit";
import { Editor, EditorState } from "gpui-base";
import { nextCommand, setShared } from "herdr";

export default class PreviewSearchProbe extends View {
  init(_props, cx) {
    this.count = 0;
    this.editor = EditorState.new({ readonly: true, value: "alpha\nbeta\ngamma" });
    cx.spawn(async () => {
      for (;;) {
        const cmd = await nextCommand();
        if (cmd === null) break;
        if (cmd === "search") {
          this.count += 1;
          setShared("fp.search_count", this.count);
        } else if (cmd === "focus_editor") {
          this.editor.focus();
          setShared("fp.editor_focused", true);
        }
      }
    });
  }
  close() {
    this.editor?.release();
  }
  render() {
    return div().size_full().child(Editor.new(this.editor).size_full());
  }
}
"#;
    let layout = json!({
        "id": "root",
        "type": "row",
        "children": [
            { "id": "main", "type": "block", "content": { "tab": "active" } }
        ]
    });
    let (view, cx) = open_window(cx, "file-preview", preview_probe, layout);

    // 在测试目录放入最小 file-open mod 以验证 mod.open:file-open 开关与模态隔离。
    let fo_dir = crate::mods::app_dir().join("mods/file-open");
    std::fs::create_dir_all(&fo_dir).unwrap();
    std::fs::write(
        fo_dir.join("mod.json"),
        r#"{ "place": "none", "title": "Open File", "overlay": { "kind": "dialog", "width": 580, "height": 520 } }"#,
    )
    .unwrap();
    std::fs::write(
        fo_dir.join("main.js"),
        r#"import { View, div } from "gpui-kit"; export default class FO extends View { render() { return div(); } }"#,
    )
    .unwrap();

    // 安装默认快捷键（含 global cmd-f -> terminal.search 与 cmd-o -> mod.open:file-open）。
    cx.update(|_, cx| {
        let bindings = crate::keys::parse(crate::keys::DEFAULTS, cx).unwrap();
        crate::keys::install(bindings, cx);
    });

    let win_id = view.update_in(cx, |this, window, cx| {
        this.sync_folders(window, cx);
        let tab = super::Tab::with_pane(
            "t_fp",
            "README.md",
            Node::block("p_fp", Content::Mod { name: "file-preview".into(), props: json!({}) }),
        );
        this.model.add_space("s1", "Alpha", "/alpha", tab);
        this.model.active = Some("s1".into());
        this.sync(window, cx);
        this.focus.focus(window, cx);
        this.window_id
    });
    cx.run_until_parked();

    // 1. 焦点仍在窗口根部（尚未点击编辑器内部）时，按 Cmd+F（非 macOS 为 Ctrl+Shift+F）应唤起 file-preview 搜索。
    cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-f" } else { "ctrl-shift-f" });
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("fp.search_count"), Some(json!(1)));

    // 2. 焦点切入 readonly Editor 内部后，按 Cmd+F（非 macOS 为 Ctrl+F）触发 gpui_base::input::Search，
    //    经 AppWindow 承接转发后同样应唤起 file-preview 搜索。
    assert!(crate::mods::send_command_for(win_id, "file-preview", "focus_editor"));
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("fp.editor_focused"), Some(json!(true)));
    cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-f" } else { "ctrl-f" });
    cx.run_until_parked();
    assert_eq!(crate::mods::shared("fp.search_count"), Some(json!(2)));

    // 3. 按 Cmd+O（非 macOS 为 Ctrl+Alt+O）打开 file-open 对话框；弹窗打开期间 Cmd+F 不应穿透触发背后搜索；再次按键关闭。
    cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-o" } else { "ctrl-alt-o" });
    cx.run_until_parked();
    view.update(cx, |this, _| {
        assert!(this.overlays.iter().any(|o| o.id == "mod-file-open"));
        assert!(!this.open_focused_file_preview_search(), "modal overlay must block background file-preview search");
    });
    cx.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-o" } else { "ctrl-alt-o" });
    cx.run_until_parked();
    view.update(cx, |this, _| {
        assert!(!this.overlays.iter().any(|o| o.id == "mod-file-open"));
    });
}
