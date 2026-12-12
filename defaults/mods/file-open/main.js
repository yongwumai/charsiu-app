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
const MAX_SEARCH_BYTES = 131072;
const MAX_SEARCH_FILES = 500;
const MAX_SHOWN_MATCHES = 60;
const MAX_TOP_BUFFER = MAX_SHOWN_MATCHES * 4;
const MAX_RECENT_FILES = 20;
const PROBE_DEBOUNCE_MS = 40;
const SEARCH_DEBOUNCE_MS = 160;

// 与 files / file-preview 共用同一 VM 内的运行时注册表，保证跨入口打开同一文件严格去重。
const previewRegistry = (globalThis[Symbol.for("charsiu.filePreview.v1")] ??= {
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

// 超大工作区初始索引被截断时，按查询词的目录/文件名片段实时检索全量工作区路径（优先 rg --files，回退 find -ipath）。
const UNIX_SEARCH_SCRIPT = [
  'cd "$1" 2>/dev/null || exit 1',
  'if command -v rg >/dev/null 2>&1; then',
  "  rg --files --hidden --glob '!.git' --iglob \"$2\" -0 2>/dev/null | head -c 131072",
  'else',
  '  find . \\( -name .git -o -name node_modules -o -name target -o -name .venv -o -name dist -o -name build -o -name .next -o -name .DS_Store \\) -prune -o -type f -ipath "$3" -print0 2>/dev/null | head -c 131072',
  'fi',
].join("\n");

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

function stripOuterQuotes(text) {
  const s = String(text ?? "").trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

// 兼容从终端/编译器/日志复制的带行号路径（如 xxx/a.java:42 或 xxx/a.java:42:10）。
function stripLineColSuffix(text) {
  const match = /^(.+[\\/][^\\/:]+):\d+(?::\d+)?$/.exec(text);
  return match ? match[1] : text;
}

// 显式路径前缀（绝对路径、家目录、./、../、Windows 盘符）：始终优先提供直接打开入口。
function looksLikeExplicitPath(text) {
  const s = stripLineColSuffix(stripOuterQuotes(text));
  return (
    s === "~" ||
    s.startsWith("~/") ||
    s.startsWith("/") ||
    s.startsWith("./") ||
    s.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(s)
  );
}

// 不带 ./ 前缀但包含目录分隔符的相对路径（如 xxx/a.java、src/main/App.java）。
function looksLikeRelativePath(text) {
  const s = stripLineColSuffix(stripOuterQuotes(text));
  if (!s || looksLikeExplicitPath(s)) {
    return false;
  }
  if (!/[\\/]/.test(s)) {
    return false;
  }
  // 末尾是目录分隔符说明用户仍在输入目录，不将其当成可直接打开的文件路径。
  if (/[\\/]$/.test(s)) {
    return false;
  }
  return true;
}

function resolveUserPath(raw, root, on) {
  const trimmed = stripLineColSuffix(stripOuterQuotes(raw));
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

function escapeGlobSegment(seg) {
  return seg.replace(/[\\*?[\]{}]/g, "\\$&");
}

function normalizeQueryToken(rawToken) {
  let token = stripLineColSuffix(stripOuterQuotes(rawToken)).replace(/\\/g, "/").toLowerCase();
  while (token.startsWith("./")) {
    token = token.slice(2);
  }
  return token;
}

// 为截断的大工作区构造 ripgrep / find 的路径匹配通配符：优先选用带目录分隔符的 token，否则取最长 token。
function buildSearchPatterns(rawQuery) {
  const tokens = stripOuterQuotes(rawQuery)
    .split(/\s+/)
    .map((t) => stripLineColSuffix(stripOuterQuotes(t)).replace(/\\/g, "/").replace(/^(?:\.\/)+/, ""))
    .filter(Boolean);
  if (!tokens.length) {
    return null;
  }
  let chosen = tokens[0];
  for (let i = 1; i < tokens.length; i++) {
    const curHasSlash = chosen.indexOf("/") >= 0;
    const nextHasSlash = tokens[i].indexOf("/") >= 0;
    if ((nextHasSlash && !curHasSlash) || (nextHasSlash === curHasSlash && tokens[i].length > chosen.length)) {
      chosen = tokens[i];
    }
  }
  const segs = chosen
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6);
  if (!segs.length) {
    return null;
  }
  const escaped = segs.map(escapeGlobSegment);
  return {
    rgGlob: `**/*${escaped.join("*/**/*")}*`,
    findPattern: `*${escaped.join("*/*")}*`,
  };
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

function letterMask(lowerStr) {
  let mask = 0;
  for (let i = 0; i < lowerStr.length; i++) {
    const c = lowerStr.charCodeAt(i);
    if (c >= 97 && c <= 122) {
      mask |= 1 << (c - 97);
    }
  }
  return mask;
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
  // 预计算路径与文件名的 26 位 ASCII 字母位掩码，筛选时 O(1) 排除不可能命中的候选，防止大仓库单帧超时。
  let relMask = 0;
  let nameMask = 0;
  for (let i = 0; i < lowerRel.length; i++) {
    const c = lowerRel.charCodeAt(i);
    if (c >= 97 && c <= 122) {
      const bit = 1 << (c - 97);
      relMask |= bit;
      if (i > slash) {
        nameMask |= bit;
      }
    }
  }
  return {
    rel: cleanRel,
    absPath: rootPrefix ? `${rootPrefix}${cleanRel}` : cleanRel,
    lowerRel,
    name,
    lowerName,
    dir,
    depth,
    relMask,
    nameMask,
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
  const c = text.charCodeAt(idx - 1);
  return c === 47 || c === 95 || c === 45 || c === 46 || c === 32;
}

// 借助 QuickJS 原生 C 实现的 indexOf 跳跃匹配子序列，避免逐字符 JS 循环触发单帧超时中断。
// 分数按 token 长度归一化并设上限，防止长查询的松散子序列反超连续子串或完整路径匹配。
function subsequenceScore(token, text) {
  const tLen = token.length;
  let pos = 0;
  let prevIdx = -2;
  let hits = 0;
  let boundaries = 0;
  let contiguous = 0;
  for (let ti = 0; ti < tLen; ti++) {
    const idx = text.indexOf(token[ti], pos);
    if (idx < 0) {
      return -1;
    }
    hits += 1;
    if (isBoundary(text, idx)) {
      boundaries += 1;
    }
    if (idx === prevIdx + 1) {
      contiguous += 1;
    }
    prevIdx = idx;
    pos = idx + 1;
  }
  const ratio = (boundaries * 40 + contiguous * 35) / Math.max(1, hits);
  return Math.max(0, Math.min(80, 15 + ratio - Math.min(text.length, 160) * 0.08));
}

// 多词模糊评分：先用位掩码 O(1) 剪枝，再按带目录查询（完整路径/后缀/子串）或纯文件名查询阶梯打分。
function scoreFile(tokens, item) {
  let total = 0;
  const lowerName = item.lowerName;
  const lowerRel = item.lowerRel;
  const relMask = item.relMask;
  const nameMask = item.nameMask;
  for (let ti = 0; ti < tokens.length; ti++) {
    const spec = tokens[ti];
    const mask = spec.mask;
    if ((relMask & mask) !== mask) {
      return -1;
    }
    const token = spec.text;
    if (spec.hasSlash) {
      if (lowerRel === token) {
        total += 700;
        continue;
      }
      if (
        lowerRel.length > token.length &&
        lowerRel.endsWith(token) &&
        lowerRel.charCodeAt(lowerRel.length - token.length - 1) === 47
      ) {
        total += 600 - Math.min(item.depth, 20) * 2;
        continue;
      }
      if (lowerRel.startsWith(token)) {
        total += 480 - Math.min(lowerRel.length, 100) * 0.5;
        continue;
      }
      const relPos = lowerRel.indexOf(token);
      if (relPos >= 0) {
        const boundaryBonus = isBoundary(lowerRel, relPos) ? 40 : 0;
        const endBonus = relPos + token.length === lowerRel.length ? 50 : 0;
        total += 380 - Math.min(relPos, 80) + boundaryBonus + endBonus;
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

    if ((nameMask & mask) === mask) {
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
        total += 260 - Math.min(namePos, 60) * 2 + (isBoundary(lowerName, namePos) ? 35 : 0);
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
    }
    const relPos = lowerRel.indexOf(token);
    if (relPos >= 0) {
      total += 120 - Math.min(relPos, 60) + (isBoundary(lowerRel, relPos) ? 20 : 0);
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
    this.searchFiles = [];
    this.searchVersion = 0;
    this.searchSeq = 0;
    this.searching = false;
    this.probedPath = "";
    this.probedKind = "";
    this.probeSeq = 0;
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
      this.scheduleLookup(cx);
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
            // 若输出达到字节截断上限或尾部未以 NUL 结束（含多字节 UTF-8 路径被按字节截断），标记截断并丢弃残缺尾项。
            if (raw.length >= MAX_LIST_BYTES || !raw.endsWith("\0")) {
              truncated = true;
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
          if (this.filter.trim()) {
            this.scheduleLookup(cx);
          }
          cx.notify();
        }
      }
    });
  }

  canRunUnixShell() {
    return !checking() && (Boolean(this.on) || window()?.platform !== "windows" || settings()?.wsl);
  }

  // 用户输入带目录相对路径或超大工作区被截断时，异步探测相对路径是否存在并按需触发全量检索。
  scheduleLookup(cx) {
    if (this.closed || !this.root) {
      return;
    }
    const raw = this.filter.trim();
    if (!raw) {
      this.probeSeq += 1;
      this.probedPath = "";
      this.probedKind = "";
      this.searchSeq += 1;
      this.searching = false;
      if (this.searchFiles.length > 0) {
        this.searchFiles = [];
        this.searchVersion += 1;
      }
      return;
    }

    if (!this.canRunUnixShell()) {
      return;
    }

    if (looksLikeRelativePath(raw)) {
      const resolved = resolveUserPath(raw, this.root, this.on);
      if (resolved && !this.fileAbsSet.has(resolved) && resolved !== this.probedPath) {
        const probeSeq = ++this.probeSeq;
        cx.timer.after(PROBE_DEBOUNCE_MS, () => {
          if (!this.closed && probeSeq === this.probeSeq) {
            this.probeRelativePath(resolved, probeSeq, cx);
          }
        });
      }
    } else {
      this.probeSeq += 1;
      this.probedPath = "";
      this.probedKind = "";
    }

    if (this.truncated && !looksLikeExplicitPath(raw) && raw.length >= 2) {
      const patterns = buildSearchPatterns(raw);
      if (patterns) {
        const searchSeq = ++this.searchSeq;
        cx.timer.after(SEARCH_DEBOUNCE_MS, () => {
          if (!this.closed && searchSeq === this.searchSeq) {
            this.searchWorkspace(patterns, searchSeq, cx);
          }
        });
        return;
      }
    }
    this.searchSeq += 1;
    this.searching = false;
  }

  probeRelativePath(absPath, seq, cx) {
    cx.spawn(async (cx) => {
      try {
        const res = await exec("sh", ["-c", UNIX_STAT_SCRIPT, "file-open-stat", absPath], {
          on: this.on,
          timeout: 2500,
        });
        if (this.closed || seq !== this.probeSeq) {
          return;
        }
        this.probedPath = absPath;
        this.probedKind = res.code === 0 ? res.stdout.trim() : "";
        this.cachedRowsKey = null;
        cx.notify();
      } catch {
        // 探测失败不阻断列表展示，用户仍可直接回车由 openManualPath 处理。
      }
    });
  }

  searchWorkspace(patterns, seq, cx) {
    const root = this.root;
    const on = this.on;
    this.searching = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const res = await exec(
          "sh",
          ["-c", UNIX_SEARCH_SCRIPT, "file-open-search", root, patterns.rgGlob, patterns.findPattern],
          { on, timeout: 6000 },
        );
        if (this.closed || seq !== this.searchSeq) {
          return;
        }
        const rootPrefix = rootPrefixOf(root);
        const items = [];
        const seen = new Set();
        if (res.code === 0 && res.stdout) {
          const raw = res.stdout;
          const parts = raw.split("\0");
          if (raw.length >= MAX_SEARCH_BYTES || !raw.endsWith("\0")) {
            if (!raw.endsWith("\0")) {
              parts.pop();
            }
          }
          for (let i = 0; i < parts.length; i++) {
            const rel = parts[i];
            if (!rel) {
              continue;
            }
            const item = makeFileItem(rel, rootPrefix);
            if (!item.rel || seen.has(item.rel)) {
              continue;
            }
            seen.add(item.rel);
            items.push(item);
            if (items.length >= MAX_SEARCH_FILES) {
              break;
            }
          }
        }
        this.searchFiles = items;
        this.searchVersion += 1;
        this.cachedRowsKey = null;
      } catch {
        // 实时检索失败时保留现有内存索引结果与直接路径打开能力。
      } finally {
        if (!this.closed && seq === this.searchSeq) {
          this.searching = false;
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
    const cacheKey = `${raw}\x01${this.filesVersion}\x01${this.searchVersion}\x01${this.truncated ? 1 : 0}\x01${this.probedPath}:${this.probedKind}\x01${openSig}\x01${recentSig}`;
    if (this.cachedRowsKey === cacheKey && this.cachedRows !== null) {
      return this.cachedRows;
    }

    const recentRank = new Map();
    for (let i = 0; i < recentList.length; i++) {
      recentRank.set(normalizePath(recentList[i].path), i);
    }

    const out = [];
    const seenPaths = new Set();

    // 1. 显式输入路径前缀时在顶部提供一步打开入口（如 ~/.zshrc、/tmp/a.md、./src/main.rs）。
    if (raw && looksLikeExplicitPath(raw)) {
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

    // 4. 非空查询：直接遍历预计算好的工作区文件 + 全量检索补充结果 + 少量跨目录已打开/最近文件，用有界 Top-K 剪枝避免全量排序超时。
    const tokens = stripOuterQuotes(raw)
      .split(/\s+/)
      .map(normalizeQueryToken)
      .filter(Boolean)
      .map((text) => ({
        text,
        mask: letterMask(text),
        hasSlash: text.indexOf("/") >= 0,
      }));
    const compareMatch = (a, b) => b.score - a.score || compareStrings(a.lowerName, b.lowerName);
    const top = [];
    let minScore = -Infinity;
    let totalMatches = 0;

    const consider = (absPath, item, dirLabel) => {
      if (!tokens.length) {
        return;
      }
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
    for (let i = 0; i < this.searchFiles.length; i++) {
      const item = this.searchFiles[i];
      if (!this.fileAbsSet.has(item.absPath) && !extraSeen.has(item.absPath)) {
        extraSeen.add(item.absPath);
        consider(item.absPath, item, item.dir);
      }
    }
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

    // 5. 带目录分隔符的相对路径（如 xxx/a.java）未出现在匹配结果中时，允许按当前工作区根目录直接打开。
    let relativePathRow = null;
    let relativePathOnTop = false;
    if (this.root && looksLikeRelativePath(raw)) {
      const resolved = resolveUserPath(raw, this.root, this.on);
      if (resolved) {
        let alreadyListed = false;
        for (let i = 0; i < shownCount; i++) {
          if (top[i].absPath === resolved) {
            alreadyListed = true;
            break;
          }
        }
        if (!alreadyListed) {
          const confirmedFile = this.probedPath === resolved && this.probedKind === "f";
          const confirmedMissing = this.probedPath === resolved && this.probedKind === "m";
          if (shownCount === 0 || confirmedFile) {
            relativePathRow = {
              kind: "path",
              path: resolved,
              isOpen: openMap.has(resolved),
            };
            relativePathOnTop = true;
          } else if (!confirmedMissing) {
            relativePathRow = {
              kind: "path",
              path: resolved,
              isOpen: openMap.has(resolved),
            };
          }
        }
      }
    }

    if (relativePathRow && relativePathOnTop) {
      out.push(relativePathRow);
    }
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
    if (relativePathRow && !relativePathOnTop) {
      out.push(relativePathRow);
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
            this.loading || this.searching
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
                .child(
                  this.loading
                    ? "Indexing workspace files…"
                    : this.searching
                      ? "Searching workspace files…"
                      : "No matching files",
                ),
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
          .child(
            this.searching
              ? "Searching all files…"
              : this.truncated
                ? `Indexed first ${this.files.length} files`
                : `${this.files.length} files`,
          ),
      );
  }
}
