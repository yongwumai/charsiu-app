// New Window dialog: pick an existing space (switching to its window if already open),
// reopen a recently closed space, or choose a folder to open a new space window.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  spaces,
  panes,
  recentSpaces,
  run,
  hc,
  home,
  pickFolder,
  theme,
  props,
  closeOverlay,
  checking,
} from "herdr";

function normalizePath(path) {
  if (!path) return "";
  let p = String(path).trim().replace(/\\/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

function expandHome(path) {
  const userHome = normalizePath(home());
  const p = String(path ?? "").trim();
  if (p === "~") return userHome;
  if (p.startsWith("~/")) return `${userHome}${p.slice(1)}`;
  return p;
}

function tilde(path) {
  const p = normalizePath(path);
  const h = normalizePath(home());
  if (!p) return "";
  if (h && (p === h || p.startsWith(`${h}/`))) return `~${p.slice(h.length)}` || "~";
  return p;
}

function looksLikePath(text) {
  const s = text.trim();
  return s === "~" || s.startsWith("~/") || s.startsWith("/") || /^[A-Za-z]:[\\/]/.test(s);
}

// 优先用该 Space 第一个存活终端的当前目录，否则回退到 Space 创建目录。
function spaceFolder(space, allPanes) {
  const tabs = new Set((space.tabs ?? []).map((t) => t.id));
  const liveCwd = allPanes.find((p) => tabs.has(p.tab) && p.cwd)?.cwd;
  return liveCwd || space.folder || "";
}

function findMatchingLocalSpace(folder) {
  const want = normalizePath(folder);
  if (!want) return null;
  const allPanes = panes();
  for (const s of spaces()) {
    if (s.machine) continue;
    if (normalizePath(s.folder) === want || normalizePath(spaceFolder(s, allPanes)) === want) {
      return s;
    }
  }
  return null;
}

export default class WindowNew extends View {
  init(_props, cx) {
    this.filter = "";
    this.at = 0;
    this.picking = false;
    this.error = null;
    this.machines = [];
    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.input = InputState.new({ placeholder: "Filter spaces or enter a folder path…" });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = 0;
      this.error = null;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const pickable = this.rows().filter((r) => r.kind !== "head");
      if (pickable[this.at]) this.activate(pickable[this.at], cx);
    });
    this.input.focus();
    cx.timer.after(200, () => this.input.focus());
    if (!checking()) {
      cx.spawn(async (cx) => {
        try {
          const r = await hc(["machine", "ls", "--json"]);
          if (r.code === 0) {
            this.machines = (JSON.parse(r.stdout).machines ?? [])
              .filter((m) => m.state === "connected" && !m.temporary)
              .map((m) => m.name);
            cx.notify();
          }
        } catch {}
      });
    }
  }

  close() {
    closeOverlay(props().overlay);
  }

  openFolder(folder) {
    const target = expandHome(folder);
    if (!target) return;
    // 若选中的目录已对应某个本地 Space，直接切换或打开该 Space 窗口，避免重复创建。
    const existing = findMatchingLocalSpace(target);
    this.close();
    if (existing) {
      run("space.select", { id: existing.id });
    } else {
      run("space.new", { folder: target });
    }
  }

  activate(row, cx) {
    if (!row) return;
    if (row.kind === "path") {
      this.openFolder(row.path);
      return;
    }
    if (row.kind === "pick_folder") {
      if (this.picking) return;
      this.picking = true;
      this.error = null;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          const chosen = await pickFolder({ prompt: "Open Space" });
          this.picking = false;
          if (chosen) {
            this.openFolder(chosen);
            return;
          }
          this.input.focus();
        } catch (err) {
          this.picking = false;
          this.error = String(err?.message ?? err ?? "Could not open folder picker");
        }
        cx.notify();
      });
      return;
    }
    if (row.kind === "space") {
      this.close();
      run("space.select", { id: row.space.id });
      return;
    }
    if (row.kind === "recent") {
      this.close();
      run("space.reopen", { index: row.recent.index });
      return;
    }
    if (row.kind === "machine") {
      this.close();
      run("space.new", { machine: row.machine });
    }
  }

  rows() {
    const raw = this.filter.trim();
    const q = raw.toLowerCase();
    const allPanes = panes();
    const out = [];

    if (raw && looksLikePath(raw)) {
      const expanded = expandHome(raw);
      const existing = findMatchingLocalSpace(expanded);
      out.push({ kind: "path", path: expanded, existing });
    }

    const pickKeywords = "choose folder open new space directory 目录 文件夹 新建";
    if (!q || pickKeywords.includes(q)) {
      out.push({ kind: "pick_folder" });
    }

    const matchedSpaces = spaces().filter((s) => {
      if (!q) return true;
      const folder = spaceFolder(s, allPanes);
      return [s.name, folder, tilde(folder), s.machine ?? "", s.branch ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    if (matchedSpaces.length) {
      out.push({ kind: "head", label: `Spaces (${matchedSpaces.length})` });
      for (const s of matchedSpaces) {
        out.push({ kind: "space", space: s, folder: spaceFolder(s, allPanes) });
      }
    }

    const matchedRecent = recentSpaces().filter((r) => {
      if (!q) return true;
      return [r.display_name, r.name, r.folder, tilde(r.folder), r.machine ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    if (matchedRecent.length) {
      out.push({ kind: "head", label: `Recently closed (${matchedRecent.length})`, action: "clear_recent" });
      for (const r of matchedRecent) {
        out.push({ kind: "recent", recent: r });
      }
    }

    const matchedMachines = this.machines.filter((m) => !q || `new space on ${m}`.toLowerCase().includes(q));
    if (matchedMachines.length) {
      out.push({ kind: "head", label: "Remote machines" });
      for (const m of matchedMachines) {
        out.push({ kind: "machine", machine: m });
      }
    }

    return out;
  }

  statusDot(t, status) {
    if (status === "working") {
      return svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900);
    }
    if (status === "blocked" || status === "done") {
      return div().size(7).rounded_full().flex_none().bg(t[status]);
    }
    return null;
  }

  renderRow(r, index, selected, t, cx) {
    if (r.kind === "head") {
      return h_flex()
        .id(`wn-head-${index}`)
        .px(10)
        .pt(10)
        .pb(4)
        .items_center()
        .justify_between()
        .text_size(11)
        .font_semibold()
        .text_color(t.dim)
        .child(r.label)
        .when(r.action === "clear_recent", (el) =>
          el.child(
            div()
              .id("wn-recent-clear")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .font_normal()
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.ansi1))
              .tooltip("Clear all recently closed spaces")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => {
                cx.stop_propagation();
                run("space.forget", { all: true });
              })
              .child("Clear all"),
          ),
        );
    }

    const base = (id) =>
      h_flex()
        .id(id)
        .h(38)
        .px(10)
        .gap(10)
        .rounded(8)
        .flex_none()
        .items_center()
        .cursor_pointer()
        .when(selected, (el) => el.bg(t.selected))
        .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.activate(r, cx));

    if (r.kind === "path") {
      const hint = r.existing
        ? r.existing.window_open ? "Switch to window" : "Open existing space"
        : "New space window";
      return base("wn-path")
        .child(svg("mods/files/folder.svg").size(15).flex_none().text_color(t.accent))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().truncate().font_medium().text_color(t.foreground).child(`Open ${tilde(r.path)}`))
            .when(Boolean(r.existing), (el) =>
              el.child(div().truncate().text_size(11).text_color(t.dim).child(`Matches space "${r.existing.name}"`)),
            ),
        )
        .child(div().flex_none().text_size(11).text_color(t.accent).child(hint));
    }

    if (r.kind === "pick_folder") {
      return base("wn-pick-folder")
        .child(svg("mods/files/folder.svg").size(15).flex_none().text_color(t.accent))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().font_medium().text_color(t.foreground).child(this.picking ? "Opening folder picker…" : "Choose folder…"))
            .child(div().truncate().text_size(11).text_color(t.dim).child("Start a new space in a new window, or switch if already open")),
        )
        .child(svg("mods/workspace-chrome/plus.svg").size(14).flex_none().text_color(t.dim));
    }

    if (r.kind === "space") {
      const s = r.space;
      const dot = this.statusDot(t, s.status);
      const badge = s.active
        ? div().px(6).py(2).rounded(5).bg(t.hover).text_size(10.5).text_color(t.muted).child("Current")
        : s.window_open
          ? h_flex().px(6).py(2).gap(4).rounded(5).items_center().bg(t.hover).text_size(10.5).text_color(t.foreground)
              .child(div().size(6).rounded_full().bg(t.ansi2))
              .child("Switch")
          : div().text_size(11).text_color(t.dim).child("Open window");
      const closeBtn = h_flex()
        .id(`wn-space-close-${s.id}`)
        .size(22)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(5)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((el) => el.bg(selected ? t.background : t.selected).text_color(t.ansi1))
        .tooltip("Close space (end terminals)")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          // 保留当前弹窗并叠出确认对话框；确认后若关的是其他 Space，列表会即时更新。
          run("space.close", { id: s.id });
        })
        .child(svg("mods/workspace-chrome/x.svg").size(12));
      return base(`wn-space-${s.id}`)
        .tooltip(r.folder || s.name)
        .child(svg(s.machine ? "mods/workspace-chrome/server.svg" : "mods/files/folder.svg").size(15).flex_none().text_color(s.active || s.window_open ? t.foreground : t.muted))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().truncate().font_medium().text_color(t.foreground).child(s.name))
                .when(Boolean(s.machine), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(s.machine)))
                .when(Boolean(s.branch), (el) => el.child(div().truncate().text_size(10.5).text_color(t.dim).child(s.branch))),
            )
            .when(Boolean(r.folder), (el) =>
              el.child(div().truncate().text_size(11).text_color(t.dim).child(tilde(r.folder))),
            ),
        )
        .when(Boolean(dot), (el) => el.child(dot))
        .child(div().flex_none().child(badge))
        .child(closeBtn);
    }

    if (r.kind === "recent") {
      const rec = r.recent;
      const tabs = rec.tabs || 1;
      const panesCount = rec.panes || 1;
      const meta = `${tabs}t · ${panesCount}p`;
      const forgetBtn = h_flex()
        .id(`wn-recent-forget-${rec.index}`)
        .size(22)
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(5)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((el) => el.bg(selected ? t.background : t.selected).text_color(t.ansi1))
        .tooltip("Remove from recently closed")
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("space.forget", { index: rec.index });
        })
        .child(svg("mods/workspace-chrome/x.svg").size(12));
      return base(`wn-recent-${rec.index}`)
        .tooltip(rec.folder || rec.display_name)
        .child(svg(rec.machine ? "mods/workspace-chrome/server.svg" : "mods/workspace-chrome/clock.svg").size(14).flex_none().text_color(t.dim))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().truncate().text_color(t.foreground).child(rec.display_name || rec.name || rec.folder || "Space"))
            .when(Boolean(rec.folder), (el) =>
              el.child(div().truncate().text_size(11).text_color(t.dim).child(tilde(rec.folder))),
            ),
        )
        .child(div().flex_none().text_size(11).text_color(t.dim).child(`Reopen · ${meta}`))
        .child(forgetBtn);
    }

    return base(`wn-machine-${r.machine}`)
      .child(svg("mods/workspace-chrome/server.svg").size(15).flex_none().text_color(t.muted))
      .child(div().flex_1().truncate().text_color(t.foreground).child(`New space on ${r.machine}`))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("New window"));
  }

  render(cx) {
    const t = theme();
    const rows = this.rows();
    const pickable = rows.filter((r) => r.kind !== "head");
    if (pickable.length === 0) {
      this.at = 0;
    } else if (this.at >= pickable.length) {
      this.at = pickable.length - 1;
    }
    const selectedRow = pickable[this.at] ?? null;

    return v_flex()
      .id("window-new")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "escape") {
          this.close();
          cx.stop_propagation();
          return;
        }
        if (pickable.length === 0) return;
        if (k === "down") {
          this.at = (this.at + 1) % pickable.length;
          this.scroll.scroll_to_item(rows.indexOf(pickable[this.at]));
        } else if (k === "up") {
          this.at = (this.at + pickable.length - 1) % pickable.length;
          this.scroll.scroll_to_item(rows.indexOf(pickable[this.at]));
        } else {
          return;
        }
        cx.stop_propagation();
        cx.notify();
      })
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .child(
            v_flex()
              .gap(2)
              .child(div().text_size(15).font_semibold().text_color(t.foreground).child("New Window"))
              .child(div().text_size(11.5).text_color(t.dim).child("Switch to an open space, open a space window, or choose a folder")),
          )
          .child(
            div()
              .id("window-new-esc")
              .px(6)
              .py(2)
              .rounded(5)
              .text_size(11)
              .text_color(t.dim)
              .cursor_pointer()
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.close())
              .child("Esc"),
          ),
      )
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(8)
          .items_center()
          .rounded(9)
          .border_1()
          .border_color(t.accent)
          .bg(t.background)
          .child(svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .when(Boolean(this.error), (el) =>
        el.child(div().px(4).text_size(11.5).text_color(t.blocked).child(this.error)),
      )
      .child(
        v_flex()
          .id("window-new-list")
          .flex_1()
          .min_h(0)
          .gap(2)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          .children(rows.map((r, i) => this.renderRow(r, i, r === selectedRow, t, cx)))
          .when(pickable.length === 0, (el) =>
            el.child(div().p(12).text_size(12).text_color(t.dim).child("No matching spaces or folders")),
          ),
      );
  }
}
