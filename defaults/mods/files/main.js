// 面向当前聚焦工作区目录的懒加载文件树，点击文件在主工作区打开只读大页面预览 Tab。
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, watchFolder, theme, settings, window, props, layout, run, shared, openOverlay } from "herdr";

const SHARED_PANES_KEY = "filePreview.panes";

function findNode(node, id) {
  if (node?.id === id) {
    return node;
  }
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) {
      return found;
    }
  }
  return null;
}

// The panels share data in one VM, but their host tasks belong to separate copies.
const scans = (globalThis[Symbol.for("herdr.repoStatus.v2")] ??= new Map());
const previewRegistry = (globalThis[Symbol.for("charsiu.filePreview.v1")] ??= {
  live: new Map(),
  pending: [],
  lastFolder: new Map(),
});

function readSharedPanes() {
  if (typeof shared !== "function") {
    return {};
  }
  const raw = shared(SHARED_PANES_KEY);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  return {};
}

async function repoStatus(root, on, { after, visiting, urgent, allowInactive }, cx, current) {
  const repo = JSON.stringify([on, root]);
  const now = Date.now();
  for (const [key, scan] of scans) {
    if (scan.pollAt <= now || (!scan.pollAt && scan.task.is_done())) {
      scans.delete(key);
    }
  }
  while (current()) {
    let scan = scans.get(repo);
    const pending = scan && !scan.pollAt && !scan.task.is_done();
    const reusable =
      scan?.status?.code === 0 &&
      Date.now() < scan.pollAt &&
      (scan.started >= after || (!urgent && Date.now() < scan.watchAt));
    if (!reusable && (!pending || (visiting && scan.started !== undefined && scan.started < after))) {
      if (!allowInactive && window()?.active === false) {
        return null;
      }
      const next = {};
      next.task = cx.spawn(async (cx) => {
        await cx.sleep(25); // Let both listeners for a watch batch join before starting Git.
        if (!allowInactive && window()?.active === false) {
          return;
        }
        next.started = Date.now();
        try {
          next.status = await exec(
            "git",
            ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"],
            { cwd: root, on },
          );
        } catch (error) {
          next.error = error;
        } finally {
          const finished = Date.now();
          const duration = finished - next.started;
          const delay = duration < 500 ? 0 : Math.min(60000, 5 * duration);
          next.watchAt = finished + delay;
          next.pollAt = finished + Math.max(10000, delay);
          if (next.status?.code !== 0 && scans.get(repo) === next) {
            scans.delete(repo);
          }
        }
      });
      scans.set(repo, next);
      scan = next;
    }
    // Resume through our own host task, so another copy's close cannot cancel our follow-up work.
    while (current() && !scan.pollAt && !scan.task.is_done()) {
      await cx.sleep(50);
    }
    if (!current()) {
      return null;
    }
    if (!scan.pollAt) {
      continue; // The scanning copy closed or reloaded.
    }
    return scan;
  }
  return null;
}

function location() {
  const space = spaces().find((s) => s.active);
  const f = focused();
  const allPanes = panes();
  const pane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
      : (space?.machine ?? null);

  let cwd = pane?.cwd || f?.cwd;
  if (cwd && space?.id && pane?.terminal !== null) {
    previewRegistry.lastFolder.set(space.id, { cwd, on });
  } else if (!cwd && space?.id) {
    // 焦点位于只读预览等非终端 Mod Pane 时，保持当前 Space 最近一次终端目录，
    // 避免点击文件切到预览 Tab 后左侧目录树跳回根路径或重置展开状态。
    const activeMeta =
      pane?.mod === "file-preview"
        ? (previewRegistry.live.get(pane.pane) ?? readSharedPanes()[pane.pane])
        : null;
    const remembered = previewRegistry.lastFolder.get(space.id);
    const spaceTabs = new Set((space.tabs ?? []).map((t) => t.id));
    const termPane = allPanes.find((p) => p.terminal && p.cwd && spaceTabs.has(p.tab));
    cwd =
      (remembered && (remembered.on ?? null) === (on ?? null) ? remembered.cwd : null) ||
      activeMeta?.root ||
      termPane?.cwd ||
      space.folder;
  }
  return { cwd: cwd || space?.folder, on, space: space?.id };
}

const key = () => JSON.stringify(location());
const under = (root, path) => `${root.endsWith("/") ? root : root + "/"}${path}`;
const PER_FOLDER = 500;
const TOTAL = 5000;

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    const r = await exec(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType -or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) | ConvertTo-Json -Compress } '" +
          path.replace(/['‘’‚‛]/g, "$&$&") +
          "'",
      ],
      { on },
    );
    if (r.code !== 0) {
      throw new Error(r.stderr || "Cannot list this folder");
    }
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows" && !settings()?.wsl) {
    return windowsDirectory();
  }
  const script =
    'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  let r;
  try {
    r = await exec("sh", ["-c", script, "files", path], { on });
  } catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) {
      return windowsDirectory();
    }
    throw e;
  }
  if (r.code !== 0) {
    throw new Error(r.stderr || "Cannot list this folder");
  }
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  }
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.marks = {};
    this.refresh(cx);
    cx.timer.every(500, (cx) => this.refreshIfDue(cx));
  }

  refreshIfDue(cx) {
    const active = window()?.active !== false;
    const context = this.context;
    const refocused = active && this.windowActive === false;
    this.windowActive = active;
    if (!context) {
      return;
    }
    if (refocused && (context.dirtyAt || !context.watch)) {
      context.catchUp = true;
    }
    if (!active || this.loading) {
      return;
    }
    const now = Date.now();
    if (context.catchUp || (context.dirtyAt && now >= context.watchAt) || now >= context.pollAt) {
      this.refresh(cx);
    }
  }

  watch(root, context, cx) {
    if (context.on || context.watch?.root === root) {
      return;
    }
    context.watch?.pending?.cancel();
    const watch = { root };
    context.watch = watch;
    cx.spawn(async (cx) => {
      try {
        while (this.context === context && context.watch === watch) {
          watch.pending = watchFolder(root);
          const paths = await watch.pending;
          if (paths.length && context.watch === watch && this.current(context)) {
            context.dirtyAt = Date.now() + 1;
            this.refreshIfDue(cx);
          }
        }
      } catch {
        if (context.watch === watch) {
          context.watch = null;
        }
      }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? under(root, path) : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) {
      return;
    }
    const used = [...this.entries.entries()]
      .filter(([p]) => p !== path)
      .reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(
      path,
      entries
        .slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)),
    );
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) {
      this.limited = true;
    }
  }

  refresh(cx) {
    const { cwd, on } = location();
    const next = key();
    const visiting = next !== this.context?.key;
    if (visiting) {
      if (this.context) {
        this.saved.set(this.context.key, { folders: this.folders });
        this.context.watch?.pending?.cancel();
      }
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on, dirtyAt: 0 };
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.folders = new Set(saved?.folders);
      this.pending = new Set();
      this.marks = {};
      this.error = null;
      this.limited = false;
      this.loading = false;
    }
    const context = this.context;
    const now = Date.now();
    if (!cwd) {
      context.catchUp = false;
      context.dirtyAt = 0;
      context.pollAt = now + 10000;
      return;
    }
    if (this.loading) {
      return;
    }
    if (context.catchUp && !context.dirtyAt) {
      context.dirtyAt = now + 1;
    }
    const request = {
      after: visiting ? now + 1 : context.dirtyAt || (context.lastStatus ?? -1) + 1,
      visiting,
      urgent: visiting || context.catchUp,
      allowInactive: visiting,
    };
    context.catchUp = false;
    context.pollAt = context.watchAt = now + 10000;
    this.loading = true;
    this.limited = false;
    cx.spawn(async (cx) => {
      try {
        this.watch(cwd, context, cx);
        const dirtyAtListing = context.dirtyAt;
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) {
            return;
          }
          await this.loadFolder(path, context);
        }
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        if (!this.current(context)) {
          return;
        }
        const marks = {};
        let covered = dirtyAtListing;
        if (top?.code === 0) {
          const root = top.stdout.trim();
          const scan = await repoStatus(root, on, request, cx, () => this.context === context);
          if (!scan || !this.current(context)) {
            return;
          }
          const { status, started, pollAt, watchAt } = scan;
          context.lastStatus = started;
          context.pollAt = pollAt;
          context.watchAt = watchAt;
          covered = Math.min(dirtyAtListing, started);
          if (request.urgent && request.after > started) {
            context.catchUp = true;
          }
          if (status?.code === 0) {
            for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
              const xy = entry.slice(0, 2);
              marks[under(root, entry.slice(3))] =
                xy === "??" || xy.includes("A")
                  ? "A"
                  : xy.includes("U")
                    ? "U"
                    : xy.includes("D")
                      ? "D"
                      : "M";
            }
          }
        } else {
          context.watchAt = Date.now();
        }
        if (!this.current(context)) {
          return;
        }
        if (context.dirtyAt <= covered) {
          context.dirtyAt = 0;
        }
        this.marks = marks;
        this.error = null;
      } catch (e) {
        if (this.current(context)) {
          this.error = String(e);
        }
      } finally {
        if (this.context === context) {
          this.loading = false;
        }
        cx.notify();
      }
    });
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) {
        if (folder === path || folder.startsWith(path + "/")) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async (cx) => {
          try {
            await this.loadFolder(path, context);
          } catch (e) {
            if (this.current(context)) {
              this.error = String(e);
            }
          } finally {
            if (this.context === context) {
              this.pending.delete(path);
            }
            cx.notify();
          }
        });
      }
    }
    cx.notify();
  }

  // 在主工作区以独立只读 Tab 打开文件；若当前 Space 已打开同一文件则直接激活对应 Tab。
  openFile(relPath) {
    if (!this.root || !relPath) {
      return;
    }
    const absPath = under(this.root, relPath);
    const activeSpace = spaces().find((s) => s.active);
    if (!activeSpace) {
      return;
    }
    const on = this.on ?? null;
    const allPanes = panes();
    const spaceTabs = activeSpace.tabs ?? [];
    const spaceTabIds = new Set(spaceTabs.map((t) => t.id));
    const stored = readSharedPanes();

    // 与当前实际存活的 panes() 取交集，确保已关闭的 Tab 不会被误判为仍打开。
    const existing = allPanes.find((p) => {
      if (p.mod !== "file-preview" || !spaceTabIds.has(p.tab)) {
        return false;
      }
      const meta = previewRegistry.live.get(p.pane) ?? stored[p.pane];
      return Boolean(meta && meta.path === absPath && (meta.on ?? null) === on);
    });
    if (existing) {
      run("tab.select", { id: existing.tab });
      run("pane.focus", { pane: existing.pane });
      return;
    }

    // 防止在新建 Tab 尚未完成首帧挂载前连续双击触发重复创建。
    const now = Date.now();
    previewRegistry.pending = previewRegistry.pending.filter((item) => now - item.at < 800);
    const duplicatePending = previewRegistry.pending.some(
      (item) => item.space === activeSpace.id && item.path === absPath && (item.on ?? null) === on,
    );
    if (duplicatePending) {
      return;
    }

    // 若当前 Space 已有同名标签页，追加父目录名区分，便于辨认不同路径下的同名文件。
    const baseName = relPath.split("/").pop() || relPath;
    let tabName = baseName;
    if (spaceTabs.some((t) => t.name === baseName)) {
      const segments = relPath.split("/").filter(Boolean);
      if (segments.length >= 2) {
        const shortRel = segments.slice(-2).join("/");
        tabName = spaceTabs.some((t) => t.name === shortRel) ? relPath : shortRel;
      }
    }

    previewRegistry.pending.push({
      space: activeSpace.id,
      on,
      path: absPath,
      rel: relPath,
      root: this.root,
      at: now,
    });

    run("tab.new", {
      space: activeSpace.id,
      name: tabName,
      mod: "file-preview",
      props: {
        path: absPath,
        rel: relPath,
        root: this.root,
        on,
        space: activeSpace.id,
      },
      focus: true,
    });
  }

  activePreviewPath() {
    const f = focused();
    if (!f?.pane) {
      return null;
    }
    const pane = panes().find((p) => p.pane === f.pane);
    if (pane?.mod !== "file-preview") {
      return null;
    }
    const meta = previewRegistry.live.get(pane.pane) ?? readSharedPanes()[pane.pane];
    if (!meta || (meta.on ?? null) !== (this.on ?? null)) {
      return null;
    }
    return meta.path ?? null;
  }

  rows(prefix, depth, out, t, activePreviewPath) {
    if (out.length >= TOTAL || depth > 40) {
      return out;
    }
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) {
        break;
      }
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const fullPath = this.root ? under(this.root, path) : path;
      const open = this.folders.has(path);
      const mark = this.marks[fullPath];
      const selected = !entry.dir && Boolean(activePreviewPath && activePreviewPath === fullPath);
      out.push(
        h_flex()
          .id(`file-${path}`)
          .h(28)
          .flex_none()
          .pl(8 + depth * 18)
          .pr(8)
          .gap(7)
          .items_center()
          .rounded(7)
          .cursor_pointer()
          .when(selected, (el) => el.bg(t.selected))
          .hover((s) => s.bg(selected ? t.selected : t.hover))
          .on_click((_e, cx) => (entry.dir ? this.toggle(path, cx) : this.openFile(path)))
          .child(
            entry.dir
              ? svg(`mods/files/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim)
              : div().w(12).flex_none(),
          )
          .child(
            svg(`mods/files/${entry.dir ? "folder" : "file"}.svg`)
              .size(14)
              .flex_none()
              .text_color(selected ? t.foreground : t.muted),
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .when(selected, (el) => el.font_medium().text_color(t.foreground))
              .child(entry.name),
          )
          .when(Boolean(mark), (el) =>
            el.child(
              div()
                .text_size(11)
                .text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked)
                .child(mark),
            ),
          ),
      );
      if (entry.dir && open) {
        this.rows(path, depth + 1, out, t, activePreviewPath);
      }
    }
    return out;
  }

  render(cx) {
    if (key() !== this.context?.key) {
      this.refresh(cx);
    } else {
      this.refreshIfDue(cx);
    }
    const t = theme();
    const p = props();
    const bare = p?.bare === true;
    const sidebar = p?.sidebar === true;
    const sidebarNode = sidebar ? findNode(layout(), "sidebar") : null;
    const sidebarWidth = sidebarNode?.size?.px;
    const narrow = sidebar && typeof sidebarWidth === "number" && sidebarWidth < 160;
    const activeSpace = spaces().find((s) => s.active);
    const rootName = activeSpace?.name || this.root?.split(/[\\/]/).pop() || "Files";

    if (narrow) {
      const expand = () => {
        const keyName = JSON.stringify(["sidebar.width", shared("layout")]);
        const remembered = shared(keyName) ?? shared("sidebar.width");
        run("layout.resize", {
          id: "sidebar",
          px: typeof remembered === "number" && remembered >= 160 ? remembered : 268,
        });
      };
      return v_flex()
        .id("files")
        .size_full()
        .items_center()
        .pt(6)
        .gap(6)
        .child(
          h_flex()
            .id("files-rail-expand")
            .size(30)
            .rounded(7)
            .items_center()
            .justify_center()
            .text_color(t.muted)
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .cursor_pointer()
            .tooltip(`${rootName} — Expand files`)
            .on_click(expand)
            .child(svg("mods/files/folder.svg").size(15)),
        );
    }

    const header = sidebar
      ? h_flex()
          .h(32)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .text_size(12.5)
          .child(
            h_flex()
              .id("files-space-switch")
              .flex_1()
              .min_w(0)
              .h(26)
              .px(6)
              .gap(6)
              .items_center()
              .rounded(6)
              .hover((s) => s.bg(t.hover))
              .cursor_pointer()
              .tooltip(
                this.root
                  ? `${rootName} (${this.root}) — Click to switch window · Right-click for space menu`
                  : "Click to switch window · Right-click for space menu",
              )
              .on_click(() => run("window.new"))
              .when(Boolean(activeSpace), (el) =>
                el.on_mouse_down("right", () =>
                  openOverlay({
                    mod: "sheet-side",
                    kind: "popup",
                    width: 216,
                    height: 260,
                    props: { menu: "space", space: activeSpace.id },
                  }),
                ),
              )
              .child(svg("mods/files/folder.svg").size(14).flex_none().text_color(t.muted))
              .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(rootName))
              .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).flex_none().text_color(t.dim)),
          )
          .child(
            h_flex()
              .id("files-palette")
              .size(24)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(6)
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .cursor_pointer()
              .tooltip("Search or run")
              .on_click(() => run("app.palette"))
              .child(svg("mods/workspace-chrome/search.svg").size(13)),
          )
      : h_flex()
          .h(bare ? 32 : 42)
          .flex_none()
          .px(14)
          .gap(8)
          .items_center()
          .when(bare, (el) => el.text_size(12.5))
          .when(!bare, (el) => el.border_b(1).border_color(t.border))
          .child((bare ? div().font_medium() : div().font_semibold()).child("Files"))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_right()
              .text_size(bare ? 12.5 : 12)
              .text_color(t.dim)
              .child(this.root?.split(/[\\/]/).pop() ?? ""),
          );

    const activePreviewPath = this.activePreviewPath();
    return v_flex()
      .id("files")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .text_color(t.foreground)
      .text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border_1().border_color(t.border))
      .child(header)
      .child(
        v_flex()
          .id("files-tree")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(6)
          .children(this.rows("", 0, [], t, activePreviewPath))
          .when(Boolean(this.error) || !this.entries.get("")?.length, (el) =>
            el.child(
              div()
                .p(8)
                .text_size(12)
                .text_color(t.dim)
                .child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder")),
            ),
          )
          .when(this.limited, (el) =>
            el.child(
              div()
                .p(8)
                .text_size(11)
                .text_color(t.dim)
                .child("File list limited to 500 entries per folder and 5,000 total"),
            ),
          ),
      );
  }
}
