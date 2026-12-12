// 快速打开文件对话框（Cmd+O）：模糊搜索当前 Space 工作区文件、直接输入路径打开，
// 或调起系统文件选择器，最终在当前 Space 的只读 file-preview 大页面 Tab 中打开并自动去重。

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  home,
  pickFiles,
  run,
  theme,
  settings,
  window,
  props,
  shared,
  setShared,
  closeOverlay,
  checking,
} from "herdr";

const SHARED_PANES_KEY = "filePreview.panes";
const SHARED_RECENT_FILES_KEY = "fileOpen.recent";
const MAX_INDEXED_FILES = 8000;
const INDEX_CHUNK_SIZE = 2000;
const MAX_LIST_BYTES = 1048576;
const MAX_SHOWN_MATCHES = 60;
const MAX_TOP_BUFFER = MAX_SHOWN_MATCHES * 4;
const MAX_RECENT_FILES = 20;

// 与 files / file-preview 共用同一 VM 内的运行时注册表，保证跨入口打开同一文件严格去重。
const previewRegistry = (globalThis[Symbol.for("wakin.filePreview.v1")] ??= {
  live: new Map(),
  pending: [],
  lastFolder: new Map(),
});

// 单次 shell 调用优先走 git ls-files（自动遵守 .gitignore），其次 rg --files，最后回退 find。
const UNIX_LIST_SCRIPT = [
  'cd "$1" 2>/dev/null || exit 1',
  'if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then',
  '  git ls-files --cached --others --exclude-standard -z 2>/dev/null | head -c 1048576',
  'elif command -v rg >/dev/null 2>&1; then',
  "  rg --files --hidden --glob '!.git' -0 2>/dev/null | head -c 1048576",
  'else',
  '  find . -maxdepth 8 \\( -name .git -o -name node_modules -o -name target -o -name .venv -o -name dist -o -name build -o -name .next -o -name .DS_Store \\) -prune -o -type f -print0 2>/dev/null | head -c 1048576',
  'fi',
].join("\n");

const UNIX_STAT_SCRIPT = 'if [ -d "$1" ]; then printf d; elif [ -e "$1" ]; then printf f; else printf m; fi';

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

function readRecentFiles() {
  if (typeof shared !== "function") {
    return [];
  }
  const raw = shared(SHARED_RECENT_FILES_KEY);
  return Array.isArray(raw) ? raw.filter((item) => item && typeof item.path === "string") : [];
}

function recordRecentFile(path, on) {
  if (typeof setShared !== "function" || !path) {
    return;
  }
  const next = [
    { path, on: on ?? null, at: Date.now() },
    ...readRecentFiles().filter((item) => !(item.path === path && (item.on ?? null) === (on ?? null))),
  ].slice(0, MAX_RECENT_FILES);
  setShared(SHARED_RECENT_FILES_KEY, next);
}

function normalizePath(path) {
  if (!path) {
    return "";
  }
  let p = String(path).trim().replace(/\\/g, "/");
  if (p.length > 1) {
    p = p.replace(/\/+$/, "");
  }
  return p;
}

function collapseDots(path) {
  const isAbs = path.startsWith("/");
  const winDrive = /^[A-Za-z]:/.test(path) ? path.slice(0, 2) : "";
  const body = winDrive ? path.slice(2) : path;
  const parts = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") {
      continue;
    }
    if (seg === "..") {
      if (parts.length && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!isAbs && !winDrive) {
        parts.push("..");
      }
    } else {
      parts.push(seg);
    }
  }
  if (winDrive) {
    return `${winDrive}/${parts.join("/")}`;
  }
  if (isAbs) {
    return `/${parts.join("/")}`;
  }
  return parts.join("/");
}

function joinUnder(root, rel) {
  const cleanRoot = normalizePath(root);
  const cleanRel = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleanRoot) {
    return cleanRel;
  }
  return cleanRoot === "/" ? `/${cleanRel}` : `${cleanRoot}/${cleanRel}`;
}

function fileNameOf(path) {
  const clean = normalizePath(path);
  if (!clean) {
    return "";
  }
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function parentDirOf(path) {
  const clean = normalizePath(path);
  if (!clean) {
    return "";
  }
  const idx = clean.lastIndexOf("/");
  if (idx < 0) {
    return "";
  }
  return idx === 0 ? "/" : clean.slice(0, idx);
}

function tilde(path) {
  const clean = normalizePath(path);
  const userHome = normalizePath(home());
  if (!clean) {
    return "";
  }
  if (userHome && (clean === userHome || clean.startsWith(`${userHome}/`))) {
    return `~${clean.slice(userHome.length)}` || "~";
  }
  return clean;
}

function looksLikePath(text) {
  const s = String(text ?? "").trim();
  return (
    s === "~" ||
    s.startsWith("~/") ||
    s.startsWith("/") ||
    s.startsWith("./") ||
    s.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(s)
  );
}

function resolveUserPath(raw, root, on) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    return "";
  }
  if (!on && (trimmed === "~" || trimmed.startsWith("~/"))) {
    const userHome = normalizePath(home());
    return collapseDots(trimmed === "~" ? userHome : `${userHome}${trimmed.slice(1)}`);
  }
  const normalized = trimmed.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return collapseDots(normalized);
  }
  if (root) {
    return collapseDots(joinUnder(root, normalized));
  }
  return collapseDots(normalized);
}

function relativeToRoot(absPath, root) {
  const cleanAbs = normalizePath(absPath);
  const cleanRoot = normalizePath(root);
  if (!cleanRoot) {
    return null;
  }
  const prefix = cleanRoot === "/" ? "/" : `${cleanRoot}/`;
  if (cleanAbs.startsWith(prefix)) {
    return cleanAbs.slice(prefix.length);
  }
  return null;
}

// 与 files/main.js 保持一致的工作区根目录解析：聚焦在预览 Tab 时沿用该 Space 最近终端目录。
function resolveContext() {
  const space = spaces().find((s) => s.active) ?? null;
  const f = focused();
  const allPanes = panes();
  const pane = f?.pane ? allPanes.find((p) => p.pane === f.pane) : null;
  const on =
    f?.pane === null
      ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
      : (space?.machine ?? null);

  let cwd = pane?.cwd || f?.cwd || "";
  if (cwd && space?.id && pane?.terminal !== null) {
    previewRegistry.lastFolder.set(space.id, { cwd, on });
  } else if (!cwd && space?.id) {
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
      space.folder ||
      "";
  }
  if (!cwd) {
    cwd = space?.folder || (!on ? home() : "");
  }
  return {
    space,
    on,
    root: normalizePath(cwd),
  };
}

function rootPrefixOf(root) {
  const cleanRoot = normalizePath(root);
  if (!cleanRoot) {
    return "";
  }
  return cleanRoot === "/" ? "/" : `${cleanRoot}/`;
}

function makeFileItem(rel, rootPrefix = "") {
  let cleanRel = String(rel ?? "");
  if (cleanRel.indexOf("\\") >= 0) {
    cleanRel = cleanRel.replace(/\\/g, "/");
  }
  while (cleanRel.startsWith("./")) {
    cleanRel = cleanRel.slice(2);
  }
  while (cleanRel.startsWith("/")) {
    cleanRel = cleanRel.slice(1);
  }
  const slash = cleanRel.lastIndexOf("/");
  const name = slash >= 0 ? cleanRel.slice(slash + 1) : cleanRel;
  const dir = slash >= 0 ? cleanRel.slice(0, slash) : "";
  // 用原生 indexOf 统计目录深度，避免在 8000 个文件的索引循环里分配临时数组。
  let depth = 0;
  if (dir) {
    depth = 1;
    let p = dir.indexOf("/");
    while (p >= 0) {
      depth += 1;
      p = dir.indexOf("/", p + 1);
    }
  }
  const lowerRel = cleanRel.toLowerCase();
  const lowerName = slash >= 0 ? lowerRel.slice(slash + 1) : lowerRel;
  return {
    rel: cleanRel,
    absPath: rootPrefix ? `${rootPrefix}${cleanRel}` : cleanRel,
    lowerRel,
    name,
    lowerName,
    dir,
    depth,
  };
}

function compareStrings(a, b) {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function isBoundary(text, idx) {
  if (idx === 0) {
    return true;
  }
  const prev = text[idx - 1];
  return prev === "/" || prev === "_" || prev === "-" || prev === "." || prev === " ";
}

// 借助 QuickJS 原生 C 实现的 indexOf 跳跃匹配子序列，避免逐字符 JS 循环触发单帧超时中断。
function subsequenceScore(token, text) {
  const tLen = token.length;
  let pos = 0;
  let prevIdx = -2;
  let score = 0;
  let run = 0;
  for (let ti = 0; ti < tLen; ti++) {
    const idx = text.indexOf(token[ti], pos);
    if (idx < 0) {
      return -1;
    }
    if (idx === prevIdx + 1) {
      run += 1;
    } else {
      run = 0;
    }
    score += 10 + (isBoundary(text, idx) ? 14 : 0) + run * 8;
    prevIdx = idx;
    pos = idx + 1;
  }
  return score - Math.min(text.length, 120) * 0.1;
}

// 多词模糊评分：优先命中文件名（完全匹配 > 前缀 > 连续子串 > 子序列），其次完整相对路径。
function scoreFile(tokens, item) {
  let total = 0;
  for (let ti = 0; ti < tokens.length; ti++) {
    const token = tokens[ti];
    const lowerName = item.lowerName;
    if (lowerName === token) {
      total += 500;
      continue;
    }
    if (lowerName.startsWith(token)) {
      total += 360 - Math.min(lowerName.length, 80);
      continue;
    }
    const namePos = lowerName.indexOf(token);
    if (namePos >= 0) {
      total += 260 - namePos * 2 + (isBoundary(lowerName, namePos) ? 35 : 0);
      continue;
    }
    // 单字符查询若未命中 indexOf 则不可能命中子序列，直接跳过子序列计算。
    if (token.length > 1) {
      const nameSub = subsequenceScore(token, lowerName);
      if (nameSub >= 0) {
        total += 160 + nameSub;
        continue;
      }
    }
    const lowerRel = item.lowerRel;
    const relPos = lowerRel.indexOf(token);
    if (relPos >= 0) {
      total += 120 - Math.min(relPos, 80) + (isBoundary(lowerRel, relPos) ? 20 : 0);
      continue;
    }
    if (token.length > 1) {
      const relSub = subsequenceScore(token, lowerRel);
      if (relSub >= 0) {
        total += 40 + relSub;
        continue;
      }
    }
    return -1;
  }
  return total - item.depth * 3 - Math.min(item.rel.length, 160) * 0.05;
}

export default class FileOpen extends View {
  init(_props, cx) {
    const ctx = resolveContext();
    this.spaceId = ctx.space?.id ?? null;
    this.spaceName = ctx.space?.name ?? "";
    this.on = ctx.on;
    this.root = ctx.root;

    this.filter = "";
    this.at = 0;
    this.files = [];
    this.fileAbsSet = new Set();
    this.filesVersion = 0;
    this.cachedRowsKey = null;
    this.cachedRows = null;
    this.loading = false;
    this.truncated = false;
    this.picking = false;
    this.checkingPath = false;
    this.error = null;
    this.closed = false;

    this.scroll = ScrollHandle.new();
    this.handle = cx.focus_handle();
    this.input = InputState.new({
      placeholder: this.root ? "Type a file name or path…" : "Enter a file path or click Browse…",
    });
    this.input.on("change", (_e, cx) => {
      this.filter = this.input.value();
      this.at = 0;
      this.error = null;
      this.scroll.scroll_to_item(0);
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      const pickable = this.rows().filter((r) => r.kind !== "head");
      if (pickable[this.at]) {
        this.activate(pickable[this.at], cx);
      }
    });
    this.input.focus();
    cx.timer.after(150, () => {
      if (!this.closed) {
        this.input.focus();
      }
    });

    if (this.root && !checking()) {
      this.loadFiles(cx);
    }
  }

  close() {
    this.closed = true;
    this.input?.release();
    this.input = null;
  }

  dismiss() {
    closeOverlay(props().overlay);
  }

  loadFiles(cx) {
    const root = this.root;
    const on = this.on;
    if (!root) {
      return;
    }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const useWindows = !on && window()?.platform === "windows" && !settings()?.wsl;
        let entries = [];
        let truncated = false;
        if (useWindows) {
          const ps =
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) $skip = '\\.(git|venv|next)\\\\|\\\\(node_modules|target|dist|build)\\\\'; Get-ChildItem -LiteralPath $p -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.FullName -notmatch $skip } | Select-Object -First 4001 | ForEach-Object { $_.FullName.Substring($p.Length).TrimStart('\\','/') } } '" +
            root.replace(/['‘’‚‛]/g, "$&$&") +
            "'";
          const res = await exec("powershell", ["-NoProfile", "-Command", ps], { on, timeout: 8000 });
          if (res.code === 0) {
            entries = res.stdout.split(/\r?\n/).filter(Boolean);
            if (entries.length > 4000) {
              entries = entries.slice(0, 4000);
              truncated = true;
            }
          }
        } else {
          const res = await exec("sh", ["-c", UNIX_LIST_SCRIPT, "file-open", root], { on, timeout: 8000 });
          if (res.code === 0 && res.stdout) {
            const raw = res.stdout;
            let parts = raw.split("\0");
            // 若输出达到字节截断上限且尾部未以 NUL 结束，丢弃最后一条可能被截断的残缺路径。
            if (raw.length >= MAX_LIST_BYTES || !raw.endsWith("\0")) {
              truncated = raw.length >= MAX_LIST_BYTES;
              if (!raw.endsWith("\0")) {
                parts.pop();
              }
            }
            entries = parts.filter(Boolean);
          }
        }
        if (this.closed) {
          return;
        }
        const rootPrefix = rootPrefixOf(root);
        const seen = new Set();
        const absSet = new Set();
        const items = [];
        const needYield = entries.length > INDEX_CHUNK_SIZE;
        for (let i = 0; i < entries.length; i++) {
          const rawRel = entries[i];
          if (!rawRel) {
            continue;
          }
          const item = makeFileItem(rawRel, rootPrefix);
          if (!item.rel || seen.has(item.rel)) {
            continue;
          }
          seen.add(item.rel);
          absSet.add(item.absPath);
          items.push(item);
          if (items.length >= MAX_INDEXED_FILES) {
            truncated = true;
            break;
          }
          // 超大仓库索引时按批让出主线程，避免一次性解析 8000 条路径触发 QuickJS 执行超时。
          if (needYield && (i + 1) % INDEX_CHUNK_SIZE === 0) {
            await new Promise((resolve) => cx.timer.after(1, resolve));
            if (this.closed) {
              return;
            }
          }
        }
        // 默认空查询按浅层目录优先、字典序稳定排序，使用简单码点比较替代慢速 localeCompare。
        items.sort((a, b) => a.depth - b.depth || compareStrings(a.lowerRel, b.lowerRel));
        this.files = items;
        this.fileAbsSet = absSet;
        this.filesVersion += 1;
        this.cachedRowsKey = null;
        this.cachedRows = null;
        this.truncated = truncated;
      } catch {
        // 索引失败时仍允许用户输入路径或点 Browse 选择文件，不阻塞弹窗使用。
      } finally {
        if (!this.closed) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  openPreviewSet() {
    const activeSpace = spaces().find((s) => s.id === this.spaceId) ?? spaces().find((s) => s.active);
    const spaceTabIds = new Set((activeSpace?.tabs ?? []).map((t) => t.id));
    const stored = readSharedPanes();
    const openMap = new Map();
    for (const p of panes()) {
      if (p.mod !== "file-preview" || !spaceTabIds.has(p.tab)) {
        continue;
      }
      const meta = previewRegistry.live.get(p.pane) ?? stored[p.pane];
      if (!meta?.path || (meta.on ?? null) !== (this.on ?? null)) {
        continue;
      }
      const abs = normalizePath(meta.path);
      if (!openMap.has(abs)) {
        openMap.set(abs, { pane: p.pane, tab: p.tab, path: abs, rel: meta.rel || fileNameOf(abs) });
      }
    }
    return openMap;
  }

  // 在当前 Space 的 file-preview Tab 中打开目标文件；若该文件已打开则直接切换焦点并去重。
  openFileInPreview(absPath, focus = true) {
    const cleanPath = normalizePath(absPath);
    if (!cleanPath) {
      return false;
    }
    const activeSpace = spaces().find((s) => s.id === this.spaceId) ?? spaces().find((s) => s.active);
    if (!activeSpace) {
      this.error = "No active space to open the file in";
      return false;
    }
    const on = this.on ?? null;
    const allPanes = panes();
    const spaceTabs = activeSpace.tabs ?? [];
    const spaceTabIds = new Set(spaceTabs.map((t) => t.id));
    const stored = readSharedPanes();

    const existing = allPanes.find((p) => {
      if (p.mod !== "file-preview" || !spaceTabIds.has(p.tab)) {
        return false;
      }
      const meta = previewRegistry.live.get(p.pane) ?? stored[p.pane];
      return Boolean(meta && normalizePath(meta.path) === cleanPath && (meta.on ?? null) === on);
    });
    if (existing) {
      recordRecentFile(cleanPath, on);
      if (focus) {
        run("tab.select", { id: existing.tab });
        run("pane.focus", { pane: existing.pane });
      }
      return true;
    }

    const now = Date.now();
    previewRegistry.pending = previewRegistry.pending.filter((item) => now - item.at < 800);
    const duplicatePending = previewRegistry.pending.some(
      (item) => item.space === activeSpace.id && normalizePath(item.path) === cleanPath && (item.on ?? null) === on,
    );
    if (duplicatePending) {
      return true;
    }

    const relInRoot = relativeToRoot(cleanPath, this.root);
    const relPath = relInRoot || fileNameOf(cleanPath);
    const rootDir = relInRoot ? this.root : parentDirOf(cleanPath) || this.root;

    const baseName = fileNameOf(cleanPath) || relPath;
    let tabName = baseName;
    if (spaceTabs.some((t) => t.name === baseName)) {
      const segments = (relInRoot || cleanPath).split("/").filter(Boolean);
      if (segments.length >= 2) {
        const shortRel = segments.slice(-2).join("/");
        tabName = spaceTabs.some((t) => t.name === shortRel) ? relPath : shortRel;
      }
    }

    previewRegistry.pending.push({
      space: activeSpace.id,
      on,
      path: cleanPath,
      rel: relPath,
      root: rootDir,
      at: now,
    });
    recordRecentFile(cleanPath, on);

    run("tab.new", {
      space: activeSpace.id,
      name: tabName,
      mod: "file-preview",
      props: {
        path: cleanPath,
        rel: relPath,
        root: rootDir,
        on,
        space: activeSpace.id,
      },
      focus,
    });
    return true;
  }

  browseNative(cx) {
    if (this.picking || this.on) {
      return;
    }
    this.picking = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const chosen = await pickFiles({ prompt: "Open File", multiple: true });
        if (this.closed) {
          return;
        }
        this.picking = false;
        if (Array.isArray(chosen) && chosen.length > 0) {
          let openedAny = false;
          for (let i = 0; i < chosen.length; i++) {
            if (this.openFileInPreview(chosen[i], i === chosen.length - 1)) {
              openedAny = true;
            }
          }
          if (openedAny) {
            this.dismiss();
            return;
          }
        }
        this.input?.focus();
      } catch (err) {
        if (this.closed) {
          return;
        }
        this.picking = false;
        this.error = String(err?.message ?? err ?? "Could not open file picker");
      }
      cx.notify();
    });
  }

  openManualPath(absPath, cx) {
    if (this.checkingPath) {
      return;
    }
    const useUnixStat = !checking() && (Boolean(this.on) || window()?.platform !== "windows" || settings()?.wsl);
    if (!useUnixStat) {
      if (this.openFileInPreview(absPath, true)) {
        this.dismiss();
      } else {
        cx.notify();
      }
      return;
    }
    this.checkingPath = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await exec("sh", ["-c", UNIX_STAT_SCRIPT, "file-open-stat", absPath], {
          on: this.on,
          timeout: 3000,
        });
        if (this.closed) {
          return;
        }
        this.checkingPath = false;
        const kind = res.code === 0 ? res.stdout.trim() : "";
        if (kind === "d") {
          this.error = "That path is a folder, not a file";
          this.input?.focus();
          cx.notify();
          return;
        }
        if (kind === "m") {
          this.error = `File not found: ${tilde(absPath)}`;
          this.input?.focus();
          cx.notify();
          return;
        }
        if (this.openFileInPreview(absPath, true)) {
          this.dismiss();
          return;
        }
      } catch {
        if (this.closed) {
          return;
        }
        this.checkingPath = false;
        if (this.openFileInPreview(absPath, true)) {
          this.dismiss();
          return;
        }
      }
      cx.notify();
    });
  }

  activate(row, cx) {
    if (!row) {
      return;
    }
    if (row.kind === "browse") {
      this.browseNative(cx);
      return;
    }
    if (row.kind === "path") {
      this.openManualPath(row.path, cx);
      return;
    }
    if (row.kind === "file") {
      if (this.openFileInPreview(row.absPath, true)) {
        this.dismiss();
      } else {
        cx.notify();
      }
    }
  }

  rows() {
    const raw = this.filter.trim();
    const q = raw.toLowerCase();
    const openMap = this.openPreviewSet();
    const recentList = readRecentFiles().filter((r) => (r.on ?? null) === (this.on ?? null));

    // 仅当筛选词、索引版本或已打开/最近文件列表变化时重新计算行，避免上下键导航与重绘重复全量打分。
    let openSig = "";
    for (const abs of openMap.keys()) {
      openSig += `${abs}\0`;
    }
    let recentSig = "";
    for (let i = 0; i < recentList.length; i++) {
      recentSig += `${recentList[i].path}\0`;
    }
    const cacheKey = `${raw}\x01${this.filesVersion}\x01${this.truncated ? 1 : 0}\x01${openSig}\x01${recentSig}`;
    if (this.cachedRowsKey === cacheKey && this.cachedRows !== null) {
      return this.cachedRows;
    }

    const recentRank = new Map();
    for (let i = 0; i < recentList.length; i++) {
      recentRank.set(normalizePath(recentList[i].path), i);
    }

    const out = [];
    const seenPaths = new Set();

    // 1. 直接输入路径时在顶部提供一步打开入口（如 ~/.zshrc、/tmp/a.md、./src/main.rs）。
    if (raw && looksLikePath(raw)) {
      const resolved = resolveUserPath(raw, this.root, this.on);
      if (resolved) {
        out.push({
          kind: "path",
          path: resolved,
          isOpen: openMap.has(resolved),
        });
      }
    }

    // 2. 空输入或显式搜索“选择/browse”时，本地 Space 提供系统原生文件选择框入口。
    const browseKeywords = "browse choose pick file open disk finder 选择 本地 文件 浏览 打开";
    if (!this.on && (!q || browseKeywords.includes(q))) {
      out.push({ kind: "browse" });
    }

    // 3. 空查询视图：优先展示当前 Space 已打开的预览文件、最近打开文件，再展示当前目录文件列表。
    if (!q) {
      const openRows = [...openMap.values()];
      if (openRows.length) {
        out.push({ kind: "head", label: `Open in space (${openRows.length})` });
        for (const item of openRows) {
          seenPaths.add(item.path);
          const relInRoot = relativeToRoot(item.path, this.root);
          const dir = relInRoot ? parentDirOf(relInRoot) : tilde(parentDirOf(item.path));
          out.push({
            kind: "file",
            id: `open-${item.path}`,
            absPath: item.path,
            name: fileNameOf(item.path),
            dir,
            badge: "Open",
            accentBadge: true,
          });
        }
      }

      const recentRows = recentList.filter((r) => !seenPaths.has(normalizePath(r.path))).slice(0, 6);
      if (recentRows.length) {
        out.push({ kind: "head", label: `Recently opened (${recentRows.length})` });
        for (const r of recentRows) {
          const abs = normalizePath(r.path);
          seenPaths.add(abs);
          const relInRoot = relativeToRoot(abs, this.root);
          const dir = relInRoot ? parentDirOf(relInRoot) : tilde(parentDirOf(abs));
          out.push({
            kind: "file",
            id: `recent-${abs}`,
            absPath: abs,
            name: fileNameOf(abs),
            dir,
            badge: "Recent",
            accentBadge: false,
          });
        }
      }

      const workspaceFiles = [];
      for (let i = 0; i < this.files.length; i++) {
        const item = this.files[i];
        const abs = item.absPath;
        if (seenPaths.has(abs)) {
          continue;
        }
        seenPaths.add(abs);
        workspaceFiles.push({
          kind: "file",
          id: `ws-${item.rel}`,
          absPath: abs,
          name: item.name,
          dir: item.dir,
          badge: null,
          accentBadge: false,
        });
        if (workspaceFiles.length >= MAX_SHOWN_MATCHES) {
          break;
        }
      }
      if (workspaceFiles.length) {
        const suffix = this.truncated ? `${this.files.length}+` : `${this.files.length}`;
        out.push({ kind: "head", label: `Workspace files (${suffix})` });
        out.push(...workspaceFiles);
      }
      this.cachedRowsKey = cacheKey;
      this.cachedRows = out;
      return out;
    }

    // 4. 非空查询：直接遍历预计算好的工作区文件 + 少量跨目录已打开/最近文件，用有界 Top-K 剪枝避免全量排序超时。
    const tokens = q.split(/\s+/).filter(Boolean);
    const compareMatch = (a, b) => b.score - a.score || compareStrings(a.lowerName, b.lowerName);
    const top = [];
    let minScore = -Infinity;
    let totalMatches = 0;

    const consider = (absPath, item, dirLabel) => {
      let s = scoreFile(tokens, item);
      if (s < 0) {
        return;
      }
      const isOpen = openMap.has(absPath);
      const recIdx = recentRank.get(absPath);
      if (isOpen) {
        s += 30;
      } else if (recIdx !== undefined) {
        s += Math.max(5, 20 - recIdx);
      }
      totalMatches += 1;
      if (top.length >= MAX_SHOWN_MATCHES && s < minScore) {
        return;
      }
      top.push({
        score: s,
        absPath,
        name: item.name,
        lowerName: item.lowerName,
        dir: dirLabel,
        badge: isOpen ? "Open" : recIdx !== undefined ? "Recent" : null,
        accentBadge: isOpen,
      });
      if (top.length >= MAX_TOP_BUFFER) {
        top.sort(compareMatch);
        top.length = MAX_SHOWN_MATCHES;
        minScore = top[MAX_SHOWN_MATCHES - 1].score;
      }
    };

    for (let i = 0; i < this.files.length; i++) {
      const item = this.files[i];
      consider(item.absPath, item, item.dir);
    }

    const extraSeen = new Set();
    for (const abs of openMap.keys()) {
      if (!this.fileAbsSet.has(abs) && !extraSeen.has(abs)) {
        extraSeen.add(abs);
        consider(abs, makeFileItem(tilde(abs)), tilde(parentDirOf(abs)));
      }
    }
    for (let i = 0; i < recentList.length; i++) {
      const abs = normalizePath(recentList[i].path);
      if (!this.fileAbsSet.has(abs) && !extraSeen.has(abs)) {
        extraSeen.add(abs);
        consider(abs, makeFileItem(tilde(abs)), tilde(parentDirOf(abs)));
      }
    }

    top.sort(compareMatch);
    const shownCount = Math.min(top.length, MAX_SHOWN_MATCHES);
    if (shownCount > 0) {
      out.push({ kind: "head", label: `Matches (${totalMatches})` });
      for (let i = 0; i < shownCount; i++) {
        const m = top[i];
        out.push({
          kind: "file",
          id: `match-${m.absPath}`,
          absPath: m.absPath,
          name: m.name,
          dir: m.dir,
          badge: m.badge,
          accentBadge: m.accentBadge,
        });
      }
    }
    this.cachedRowsKey = cacheKey;
    this.cachedRows = out;
    return out;
  }

  renderRow(r, index, selected, t, cx) {
    if (r.kind === "head") {
      return h_flex()
        .id(`fo-head-${index}`)
        .px(10)
        .pt(10)
        .pb(4)
        .items_center()
        .justify_between()
        .text_size(11)
        .font_semibold()
        .text_color(t.dim)
        .child(r.label);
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
      return base("fo-path")
        .tooltip(r.path)
        .child(svg("mods/workspace-chrome/file-text.svg").size(15).flex_none().text_color(t.accent))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().truncate().font_medium().text_color(t.foreground).child(`Open ${tilde(r.path)}`))
            .child(
              div()
                .truncate()
                .text_size(11)
                .text_color(t.dim)
                .child(this.checkingPath ? "Checking path…" : r.isOpen ? "Already open in this space" : "Open path in read-only preview"),
            ),
        )
        .child(div().flex_none().text_size(11).text_color(t.accent).child(r.isOpen ? "Switch" : "Open"));
    }

    if (r.kind === "browse") {
      return base("fo-browse")
        .child(svg("mods/workspace-chrome/folder.svg").size(15).flex_none().text_color(t.accent))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .child(div().font_medium().text_color(t.foreground).child(this.picking ? "Opening file picker…" : "Choose file…"))
            .child(div().truncate().text_size(11).text_color(t.dim).child("Pick one or more files from this computer")),
        )
        .child(div().flex_none().text_size(11).text_color(t.dim).child("Finder"));
    }

    return base(`fo-${r.id}`)
      .tooltip(r.absPath)
      .child(
        svg(r.badge === "Recent" ? "mods/workspace-chrome/clock.svg" : "mods/files/file.svg")
          .size(14)
          .flex_none()
          .text_color(r.accentBadge ? t.accent : t.muted),
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(div().truncate().font_medium().text_color(t.foreground).child(r.name))
          .when(Boolean(r.dir), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(r.dir))),
      )
      .when(Boolean(r.badge), (el) =>
        el.child(
          div()
            .flex_none()
            .px(6)
            .py(2)
            .rounded(5)
            .bg(t.hover)
            .text_size(10.5)
            .text_color(r.accentBadge ? t.accent : t.dim)
            .child(r.badge),
        ),
      );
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

    const subtitle = this.root
      ? `${this.on ? `${this.on} · ` : ""}${tilde(this.root)}`
      : "Search files or enter a path to preview";

    return v_flex()
      .id("file-open")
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
          this.dismiss();
          cx.stop_propagation();
          return;
        }
        if (pickable.length === 0) {
          return;
        }
        const ctrl = Boolean(e.modifiers?.control);
        if (k === "down" || (ctrl && k === "n")) {
          this.at = (this.at + 1) % pickable.length;
          this.scroll.scroll_to_item(rows.indexOf(pickable[this.at]));
        } else if (k === "up" || (ctrl && k === "p")) {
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
          .gap(8)
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(2)
              .child(div().text_size(15).font_semibold().text_color(t.foreground).child("Open File"))
              .child(div().truncate().text_size(11.5).text_color(t.dim).child(subtitle)),
          )
          .child(
            h_flex()
              .flex_none()
              .items_center()
              .gap(6)
              .when(!this.on, (el) =>
                el.child(
                  h_flex()
                    .id("file-open-browse-btn")
                    .px(8)
                    .py(3)
                    .gap(5)
                    .rounded(6)
                    .items_center()
                    .bg(t.hover)
                    .text_size(11.5)
                    .text_color(t.foreground)
                    .cursor_pointer()
                    .hover((s) => s.bg(t.selected))
                    .tooltip("Choose file from Finder")
                    .on_click((_e, cx) => this.browseNative(cx))
                    .child(svg("mods/workspace-chrome/folder.svg").size(12).text_color(t.accent))
                    .child(this.picking ? "Opening…" : "Browse…"),
                ),
              )
              .child(
                div()
                  .id("file-open-esc")
                  .px(6)
                  .py(3)
                  .rounded(5)
                  .text_size(11)
                  .text_color(t.dim)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click(() => this.dismiss())
                  .child("Esc"),
              ),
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
          .child(
            this.loading
              ? svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.dim).spin(900)
              : svg("mods/workspace-chrome/search.svg").size(15).text_color(t.dim),
          )
          .child(Input.new(this.input).flex_1().h_full().text_size(12.8).text_color(t.foreground)),
      )
      .when(Boolean(this.error), (el) =>
        el.child(div().px(4).text_size(11.5).text_color(t.blocked).child(this.error)),
      )
      .child(
        v_flex()
          .id("file-open-list")
          .flex_1()
          .min_h(0)
          .gap(2)
          .overflow_y_scrollbar()
          .mode("hover")
          .track_scroll(this.scroll)
          .children(rows.map((r, i) => this.renderRow(r, i, r === selectedRow, t, cx)))
          .when(pickable.length === 0, (el) =>
            el.child(
              div()
                .p(12)
                .text_size(12)
                .text_color(t.dim)
                .child(this.loading ? "Indexing workspace files…" : "No matching files"),
            ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .pt(4)
          .items_center()
          .justify_between()
          .text_size(11)
          .text_color(t.dim)
          .child("↑↓ Navigate · Enter Open preview · Esc Close")
          .child(this.truncated ? `Indexed first ${this.files.length} files` : `${this.files.length} files`),
      );
  }
}
