// Terminals pane header; props: { pane, terminal }.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, home, shared } from "herdr";

const SHARED_FILE_PREVIEW_KEY = "filePreview.panes";

function filePreviewMeta(paneId) {
  if (!paneId) {
    return null;
  }
  const live = globalThis[Symbol.for("charsiu.filePreview.v1")]?.live?.get(paneId);
  if (live) {
    return live;
  }
  const stored = shared(SHARED_FILE_PREVIEW_KEY);
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    return stored[paneId] ?? null;
  }
  return null;
}

function fileNameOf(path) {
  if (!path) {
    return "";
  }
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

function parentDirOf(path) {
  if (!path) {
    return "";
  }
  const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) {
    return "";
  }
  return idx === 0 ? "/" : trimmed.slice(0, idx);
}


function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class TerminalsPane extends View {
  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(id, icon, command, args) {
    return div()
      .id(id)
      .p(4)
      .rounded(5)
      .text_color("#5d6168")
      .cursor_pointer()
      .hover((s) => s.bg("#ffffff0d").text_color("#d6d8db"))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(15));
  }

  render() {
    const p = this.me();
    if (!p) return div();
    const pane = p.pane;
    const g = p.program;
    const isFilePreview = p.mod === "file-preview";
    const fileMeta = isFilePreview ? filePreviewMeta(pane) : null;
    const where = isFilePreview
      ? (fileMeta?.on
          ? `${fileMeta.on}:${parentDirOf(fileMeta.path) || fileMeta.path}`
          : folder(parentDirOf(fileMeta?.path) || fileMeta?.root || ""))
      : folder(p.cwd);
    // Shells often put the folder in their title already.
    const title = isFilePreview
      ? (p.name || fileNameOf(fileMeta?.path) || "File")
      : (p.title || "shell");
    const dir = isFilePreview ? where : (where && !title.includes(where) && !/^[~/]/.test(title) ? where : "");
    return h_flex()
      .id(`tm-head-${pane}`)
      .size_full()
      .pl(12)
      .pr(8)
      .gap(8)
      .items_center()
      .text_size(14)
      .on_click(() => run("pane.focus", { pane }))
      .when(Boolean(g?.icon), (el) =>
        el.child(g.tint ? svg(g.icon).size(16).flex_none().text_color("#d6d8db") : image(g.icon).w(15).h(15).flex_none()),
      )
      .when(!g?.icon && isFilePreview, (el) =>
        el.child(svg("mods/workspace-chrome/file-text.svg").size(15).flex_none().text_color("#d6d8db")),
      )
      .child(div().flex_none().max_w(320).truncate().font_semibold().text_color(p.focused ? "#e8e9eb" : "#a9adb3").child(title))
      .child(div().flex_1().truncate().text_color("#8b8f95").child(dir))
      .child(this.button(`th-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
      .child(this.button(`th-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
      .child(this.button(`th-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
      .child(this.button(`th-x-${pane}`, "close", "pane.close", { pane }));
  }
}
