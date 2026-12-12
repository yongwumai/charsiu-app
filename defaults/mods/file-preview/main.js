// 只读大页面文件预览 Mod：作为主工作区独立 Tab（Pane）展示文本/代码/Markdown/图片文件。
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState, TextView } from "gpui-base";
import {
  spaces,
  panes,
  focused,
  exec,
  readTextFile,
  watchFolder,
  theme,
  settings,
  window,
  props,
  shared,
  setShared,
  home,
  appHome,
  checking,
  nextCommand,
} from "herdr";

const MAX_DISPLAY_CHARS = 400000;
const MAX_SEARCH_MATCHES = 5000;
const MAX_RENDERED_MD_CHARS = 150000;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const IMAGE_CACHE_SUBDIR = "data/file-preview";
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const IMAGE_BG_MODES = ["auto", "dark", "light"];
const SHARED_PANES_KEY = "filePreview.panes";
const SHARED_WRAP_KEY = "filePreview.softWrap";
const SHARED_MD_MODE_KEY = "filePreview.markdownMode";
const SHARED_SVG_MODE_KEY = "filePreview.svgMode";
const SHARED_IMG_BG_KEY = "filePreview.imageBg";

// 与 files / sheet-tabs / sheet-pane 共享的运行时注册表，用于同一 VM 内的快速去重与状态同步。
const registry = (globalThis[Symbol.for("charsiu.filePreview.v1")] ??= {
  live: new Map(),
  pending: [],
  lastFolder: new Map(),
  nextImageId: 1,
});

// 补充 syntect 默认语法集未直接覆盖的常见扩展名映射。
const LANG_MAP = {
  ts: "js",
  tsx: "js",
  mts: "js",
  cts: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  toml: "yaml",
  jsonc: "json",
  json5: "json",
  svelte: "html",
  vue: "html",
  zsh: "sh",
  bash: "sh",
  fish: "sh",
  env: "sh",
  conf: "ini",
  cfg: "ini",
  properties: "ini",
  scss: "css",
  less: "css",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  kt: "java",
  kts: "java",
  gradle: "groovy",
  dockerfile: "sh",
};

const SPECIAL_NAMES = {
  makefile: "makefile",
  dockerfile: "sh",
  ".zshrc": "sh",
  ".bashrc": "sh",
  ".bash_profile": "sh",
  ".profile": "sh",
  ".env": "sh",
  ".envrc": "sh",
  "cargo.lock": "yaml",
  "go.mod": "go",
};

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "tif",
  "tiff",
  "ico",
  "qoi",
  "tga",
]);

// 本地图片暂存脚本：单次 shell 校验文件存在与 16 MiB 上限、比对 size:mtime 防闪烁、
// 在 appHome/data/file-preview 下建立版本号软链（失败回退复制）并探测像素宽高。
const UNIX_IMAGE_STAGE_SCRIPT = [
  'src="$1"; dir="$2"; name="$3"; prev="$4"; prev_stamp="$5"; is_svg="$6"; limit="$7"',
  'if [ -d "$src" ]; then printf "ERR\\tdirectory\\n"; exit 0; fi',
  'if [ ! -e "$src" ]; then printf "ERR\\tmissing\\n"; exit 0; fi',
  'if [ ! -r "$src" ]; then printf "ERR\\tunreadable\\n"; exit 0; fi',
  'meta=$(stat -f "%z %m" "$src" 2>/dev/null || stat -c "%s %Y" "$src" 2>/dev/null || printf "%s 0" "$(wc -c < "$src" | tr -d " ")")',
  'size=$(printf "%s" "$meta" | awk "{print \\$1}")',
  'mtime=$(printf "%s" "$meta" | awk "{print \\$2}")',
  'if [ -z "$size" ] || [ "$size" -eq 0 ] 2>/dev/null; then printf "ERR\\tempty\\n"; exit 0; fi',
  'if [ "$size" -gt "$limit" ] 2>/dev/null; then printf "ERR\\ttoo_large\\t%s\\n" "$size"; exit 0; fi',
  'stamp="${size}:${mtime}"',
  'if [ -n "$prev_stamp" ] && [ "$prev_stamp" = "$stamp" ] && [ -n "$prev" ] && [ -e "$dir/$prev" ]; then printf "UNCHANGED\\t%s\\t%s\\n" "$size" "$mtime"; exit 0; fi',
  'mkdir -p "$dir" || { printf "ERR\\tstage_failed\\n"; exit 0; }',
  'if [ -n "$prev" ] && [ "$prev" != "$name" ]; then rm -f "$dir/$prev"; fi',
  'ln -sf "$src" "$dir/$name" 2>/dev/null || cp -f "$src" "$dir/$name" 2>/dev/null || { printf "ERR\\tstage_failed\\n"; exit 0; }',
  'w=0; h=0',
  'if [ "$is_svg" != "1" ]; then',
  '  if command -v sips >/dev/null 2>&1; then',
  '    dims=$(sips -g pixelWidth -g pixelHeight "$src" 2>/dev/null | awk "/pixelWidth:/{w=\\$2} /pixelHeight:/{h=\\$2} END{printf \\"%d %d\\", w+0, h+0}")',
  '    w=$(printf "%s" "$dims" | awk "{print \\$1}")',
  '    h=$(printf "%s" "$dims" | awk "{print \\$2}")',
  '  elif command -v identify >/dev/null 2>&1; then',
  '    dims=$(identify -format "%w %h" "${src}[0]" 2>/dev/null)',
  '    w=$(printf "%s" "$dims" | awk "{print \\$1+0}")',
  '    h=$(printf "%s" "$dims" | awk "{print \\$2+0}")',
  '  fi',
  'fi',
  'printf "OK\\t%s\\t%s\\t%s\\t%s\\n" "$size" "$mtime" "$w" "$h"',
].join("\n");

// 远端图片元信息校验脚本：在目标机器上检查存在性、大小上限与修改时间戳。
const UNIX_REMOTE_IMAGE_STAT_SCRIPT = [
  'src="$1"; prev_stamp="$2"; limit="$3"',
  'if [ -d "$src" ]; then printf "ERR\\tdirectory\\n"; exit 0; fi',
  'if [ ! -e "$src" ]; then printf "ERR\\tmissing\\n"; exit 0; fi',
  'if [ ! -r "$src" ]; then printf "ERR\\tunreadable\\n"; exit 0; fi',
  'meta=$(stat -f "%z %m" "$src" 2>/dev/null || stat -c "%s %Y" "$src" 2>/dev/null || printf "%s 0" "$(wc -c < "$src" | tr -d " ")")',
  'size=$(printf "%s" "$meta" | awk "{print \\$1}")',
  'mtime=$(printf "%s" "$meta" | awk "{print \\$2}")',
  'if [ -z "$size" ] || [ "$size" -eq 0 ] 2>/dev/null; then printf "ERR\\tempty\\n"; exit 0; fi',
  'if [ "$size" -gt "$limit" ] 2>/dev/null; then printf "ERR\\ttoo_large\\t%s\\n" "$size"; exit 0; fi',
  'stamp="${size}:${mtime}"',
  'if [ -n "$prev_stamp" ] && [ "$prev_stamp" = "$stamp" ]; then printf "UNCHANGED\\t%s\\t%s\\n" "$size" "$mtime"; exit 0; fi',
  'printf "OK\\t%s\\t%s\\n" "$size" "$mtime"',
].join("\n");

// 远端图片拉取落盘脚本：在本地经 hc exec 流式传输 base64 并解码写入缓存目录，规避 JS 内存和 1 MiB 文本写入限制。
const UNIX_REMOTE_IMAGE_FETCH_SCRIPT = [
  'machine="$1"; src="$2"; dir="$3"; name="$4"; prev="$5"; is_svg="$6"',
  'mkdir -p "$dir" || { printf "ERR\\tstage_failed\\n"; exit 0; }',
  'tmp="$dir/.tmp-$name"',
  '(hc exec --on "$machine" -- sh -c \'base64 < "$1"\' _ "$src" | (base64 -d 2>/dev/null || base64 -D 2>/dev/null)) > "$tmp"',
  'if [ ! -s "$tmp" ]; then rm -f "$tmp"; printf "ERR\\tstage_failed\\n"; exit 0; fi',
  'mv -f "$tmp" "$dir/$name" || { rm -f "$tmp"; printf "ERR\\tstage_failed\\n"; exit 0; }',
  'if [ -n "$prev" ] && [ "$prev" != "$name" ]; then rm -f "$dir/$prev"; fi',
  'w=0; h=0',
  'if [ "$is_svg" != "1" ]; then',
  '  if command -v sips >/dev/null 2>&1; then',
  '    dims=$(sips -g pixelWidth -g pixelHeight "$dir/$name" 2>/dev/null | awk "/pixelWidth:/{w=\\$2} /pixelHeight:/{h=\\$2} END{printf \\"%d %d\\", w+0, h+0}")',
  '    w=$(printf "%s" "$dims" | awk "{print \\$1}")',
  '    h=$(printf "%s" "$dims" | awk "{print \\$2}")',
  '  elif command -v identify >/dev/null 2>&1; then',
  '    dims=$(identify -format "%w %h" "$dir/${name}[0]" 2>/dev/null)',
  '    w=$(printf "%s" "$dims" | awk "{print \\$1+0}")',
  '    h=$(printf "%s" "$dims" | awk "{print \\$2+0}")',
  '  fi',
  'fi',
  'printf "OK\\t%s\\t%s\\n" "$w" "$h"',
].join("\n");

function fileNameOf(path) {
  if (!path) {
    return "";
  }
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : path;
}

function parentDirOf(path) {
  if (!path) {
    return null;
  }
  const trimmed = path.length > 1 ? path.replace(/[\\/]+$/, "") : path;
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) {
    return null;
  }
  if (idx === 0) {
    return "/";
  }
  return trimmed.slice(0, idx);
}

function extensionOf(path) {
  const name = fileNameOf(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) {
    return "";
  }
  return name.slice(dot + 1).toLowerCase();
}

function languageFor(path) {
  const lowerName = fileNameOf(path).toLowerCase();
  if (SPECIAL_NAMES[lowerName]) {
    return SPECIAL_NAMES[lowerName];
  }
  const ext = extensionOf(path);
  if (!ext) {
    return "txt";
  }
  return LANG_MAP[ext] ?? ext;
}

function languageLabel(path) {
  const ext = extensionOf(path);
  if (ext) {
    return ext.toUpperCase();
  }
  const lowerName = fileNameOf(path).toLowerCase();
  if (SPECIAL_NAMES[lowerName]) {
    return SPECIAL_NAMES[lowerName].toUpperCase();
  }
  return "TEXT";
}

function isMarkdownFile(path) {
  return MARKDOWN_EXTS.has(extensionOf(path));
}

function isImageFile(path) {
  return IMAGE_EXTS.has(extensionOf(path));
}

function isSvgFile(path) {
  return extensionOf(path) === "svg";
}

function imageErrorMessage(reason, rawSize) {
  if (reason === "missing") {
    return "This file is no longer available";
  }
  if (reason === "directory") {
    return "That path is a folder, not an image";
  }
  if (reason === "empty") {
    return "Image file is empty";
  }
  if (reason === "too_large") {
    const bytes = Number(rawSize) || 0;
    return bytes > 0
      ? `Image is too large to preview (${formatSize(bytes)} > ${formatSize(MAX_IMAGE_BYTES)})`
      : `Image exceeds the ${formatSize(MAX_IMAGE_BYTES)} preview limit`;
  }
  if (reason === "unreadable") {
    return "Cannot read this image file (permission denied)";
  }
  return "Cannot preview this image file";
}

function countLines(text) {
  if (!text) {
    return 0;
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
    }
  }
  if (text.endsWith("\n")) {
    lines--;
  }
  return Math.max(1, lines);
}

function formatSize(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function utf8ByteLength(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function shortenPath(path) {
  if (!path) {
    return "";
  }
  const h = home();
  if (path === h) {
    return "~";
  }
  if (h && path.startsWith(h + "/")) {
    return "~" + path.slice(h.length);
  }
  return path;
}

function readSharedPanes() {
  const raw = shared(SHARED_PANES_KEY);
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  return {};
}

function findMatches(text, query) {
  if (!text || !query) {
    return [];
  }
  const haystack = text.toLowerCase();
  const needle = query.toLowerCase();
  const out = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length && out.length < MAX_SEARCH_MATCHES) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) {
      break;
    }
    out.push({ start: idx, end: idx + needle.length });
    pos = idx + Math.max(1, needle.length);
  }
  return out;
}

function syntaxPalette(t) {
  return {
    keyword: t.ansi5,
    string: t.ansi2,
    comment: t.dim,
    function: t.ansi4,
    type: t.ansi3,
    number: t.ansi1,
    constant: t.ansi6,
    heading: t.accent,
    strong: t.foreground,
    code: t.ansi2,
    quote: t.dim,
    list: t.ansi5,
    link: t.ansi4,
  };
}

export default class FilePreview extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.path = typeof p.path === "string" && p.path.trim() ? p.path.trim() : null;
    this.rel = typeof p.rel === "string" && p.rel.trim() ? p.rel.trim() : fileNameOf(this.path);
    this.root = typeof p.root === "string" && p.root.trim() ? p.root.trim() : parentDirOf(this.path);
    this.on = typeof p.on === "string" && p.on.trim() ? p.on.trim() : null;
    this.spaceId = typeof p.space === "string" && p.space.trim() ? p.space.trim() : null;

    this.paneId = null;
    this.tabId = null;
    this.code = null;
    this.rawText = null;
    this.displayText = "";
    this.truncated = false;
    this.lineCount = 0;
    this.byteSize = 0;
    this.loading = Boolean(this.path);
    this.error = null;
    this.dirty = false;
    this.watch = null;
    this.windowActive = window()?.active !== false;
    this.lastLoadAt = 0;
    this.updatedAt = 0;
    this.copiedAt = 0;
    this.loadSeq = 0;
    this.closed = false;

    this.softWrap = shared(SHARED_WRAP_KEY) === true;
    this.isMarkdown = isMarkdownFile(this.path);
    this.mdMode = this.isMarkdown && shared(SHARED_MD_MODE_KEY) === "rendered" ? "rendered" : "source";
    this.isImage = isImageFile(this.path);
    this.isSvg = isSvgFile(this.path);
    this.svgMode = this.isSvg && shared(SHARED_SVG_MODE_KEY) === "source" ? "source" : "preview";

    this.imageInstanceId = (registry.nextImageId = (registry.nextImageId ?? 0) + 1);
    this.imageAssetPath = null;
    this.imageCacheFile = null;
    this.imageStamp = null;
    this.imageWidth = 0;
    this.imageHeight = 0;
    this.imageBytes = 0;
    this.zoomMode = "fit";
    this.zoomScale = 1;
    const savedBg = shared(SHARED_IMG_BG_KEY);
    this.imageBg = IMAGE_BG_MODES.includes(savedBg) ? savedBg : "auto";

    this.searchOpen = false;
    this.searchQuery = "";
    this.searchMatches = [];
    this.searchIndex = -1;
    this.searchFocused = false;
    this.handle = cx.focus_handle();
    this.searchInput = InputState.new({ placeholder: "Find in file…" });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      this.recomputeMatches(true);
      cx.notify();
    });
    this.searchInput.on("submit", (e, cx) => {
      this.stepMatch(e?.shift ? -1 : 1, cx);
    });
    this.searchInput.on("focus", (_e, cx) => {
      this.searchFocused = true;
      cx.notify();
    });
    this.searchInput.on("blur", (_e, cx) => {
      this.searchFocused = false;
      cx.notify();
    });

    // 响应 pane.go 切入焦点命令，确保键盘导航无缝进入预览页；check 模式下不挂起后台常驻任务。
    if (!checking()) {
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (this.closed) {
            return;
          }
          if (cmd === "focus") {
            if (this.searchOpen) {
              this.searchInput.focus();
            } else if (!this.showingImage() && this.code && this.mdMode !== "rendered") {
              this.code.focus();
            } else {
              this.handle.focus();
            }
            cx.notify();
          } else if (cmd === "search") {
            this.openSearch(cx);
          }
        }
      });
    }

    if (!this.path) {
      return;
    }

    this.claimPane();
    this.loadFile(cx, false, true);
    this.startWatch(cx);

    // 周期检查窗口回到前台、热重载防抖及临时状态标签（Updated / Copied）自动消失。
    cx.timer.every(500, (cx) => {
      if (this.closed) {
        return;
      }
      const active = window()?.active !== false;
      const refocused = active && this.windowActive === false;
      this.windowActive = active;
      const now = Date.now();

      let changed = false;
      if (this.updatedAt && now - this.updatedAt >= 2500) {
        this.updatedAt = 0;
        changed = true;
      }
      if (this.copiedAt && now - this.copiedAt >= 1500) {
        this.copiedAt = 0;
        changed = true;
      }

      if (active && !this.loading) {
        if (this.dirty) {
          this.dirty = false;
          this.loadFile(cx, true);
          return;
        }
        if (refocused && now - this.lastLoadAt >= 2000) {
          this.loadFile(cx, true);
          return;
        }
      }

      if (changed) {
        cx.notify();
      }
    });
  }

  close() {
    this.closed = true;
    this.watch?.cancel();
    this.watch = null;
    this.code?.release();
    this.code = null;
    this.searchInput?.release();
    this.searchInput = null;
    // 关闭图片预览 Tab 时顺手清理对应的软链/临时缓存，避免在 data/file-preview 下累积过期文件。
    if (this.imageCacheFile && !checking()) {
      const cachePath = `${appHome()}/${IMAGE_CACHE_SUBDIR}/${this.imageCacheFile}`;
      this.imageCacheFile = null;
      exec("rm", ["-f", cachePath]).catch(() => {});
    }
    // 只移除内存态实时映射，不清理持久化 shared("filePreview.panes")，
    // 否则应用正常退出触发 close() 时会清空重启恢复去重所需的映射。
    if (this.paneId) {
      registry.live.delete(this.paneId);
    }
  }

  showingImage() {
    return this.isImage && (!this.isSvg || this.svgMode === "preview");
  }

  // 解析当前实例对应的 paneId/tabId，并同步到内存注册表与持久化 shared 存储，
  // 以便跨点击与跨重启复用已有 Tab，并让 Tab 栏和 Pane 标题栏读取真实文件名。
  claimPane() {
    if (!this.path) {
      return;
    }
    const allPanes = panes();
    if (this.paneId) {
      const existing = allPanes.find((p) => p.pane === this.paneId && p.mod === "file-preview");
      if (existing) {
        this.tabId = existing.tab;
        return;
      }
      registry.live.delete(this.paneId);
      this.paneId = null;
      this.tabId = null;
    }

    const stored = readSharedPanes();
    const f = focused();
    const focusedPane = f?.pane ? allPanes.find((p) => p.pane === f.pane && p.mod === "file-preview") : null;
    const targetSpace = this.spaceId
      ? spaces().find((s) => s.id === this.spaceId)
      : spaces().find((s) => s.active);
    const spaceTabIds = new Set((targetSpace?.tabs ?? []).map((t) => t.id));
    const candidates = allPanes.filter(
      (p) => p.mod === "file-preview" && (!spaceTabIds.size || spaceTabIds.has(p.tab)),
    );

    const sameFile = (meta) =>
      meta && meta.path === this.path && (meta.on ?? null) === (this.on ?? null);

    let chosen = null;
    if (focusedPane && (!registry.live.has(focusedPane.pane) || sameFile(stored[focusedPane.pane]))) {
      chosen = focusedPane;
    }
    if (!chosen) {
      chosen = candidates.find((p) => sameFile(stored[p.pane]) && !registry.live.has(p.pane)) ?? null;
    }
    if (!chosen) {
      chosen = candidates.find((p) => !registry.live.has(p.pane) && !stored[p.pane]) ?? null;
    }
    if (!chosen) {
      return;
    }

    this.paneId = chosen.pane;
    this.tabId = chosen.tab;
    const effectiveSpace = targetSpace?.id ?? this.spaceId ?? null;
    const meta = {
      tab: this.tabId,
      space: effectiveSpace,
      path: this.path,
      rel: this.rel,
      root: this.root,
      on: this.on,
    };
    registry.live.set(this.paneId, meta);
    registry.pending = registry.pending.filter(
      (item) => !(item.path === this.path && (item.on ?? null) === (this.on ?? null) && item.space === effectiveSpace),
    );

    if (checking()) {
      return;
    }

    // 仅回收当前已加载 Space 中已关闭的 Pane 记录，避免误删离线远端机器的记录。
    const loadedSpaces = new Set(spaces().map((s) => s.id));
    const livePaneIds = new Set(allPanes.filter((p) => p.mod === "file-preview").map((p) => p.pane));
    const next = {};
    for (const [id, entry] of Object.entries(stored)) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      if (!entry.space || !loadedSpaces.has(entry.space) || livePaneIds.has(id)) {
        next[id] = entry;
      }
    }
    next[this.paneId] = meta;
    if (JSON.stringify(next) !== JSON.stringify(stored)) {
      setShared(SHARED_PANES_KEY, next);
    }
  }

  startWatch(cx) {
    if (this.on || !this.path) {
      return;
    }
    const dir = parentDirOf(this.path);
    // 避免直接监听用户主目录或根目录，减少无关文件变更事件风暴。
    if (!dir || dir === "/" || dir === home()) {
      return;
    }
    cx.spawn(async (cx) => {
      try {
        while (!this.closed) {
          this.watch = watchFolder(dir);
          const changedPaths = await this.watch;
          if (this.closed) {
            return;
          }
          if (
            Array.isArray(changedPaths) &&
            changedPaths.some((p) => p === this.path || p === dir)
          ) {
            if (window()?.active !== false && !this.loading) {
              await cx.sleep(120);
              if (!this.closed) {
                this.loadFile(cx, true);
              }
            } else {
              this.dirty = true;
            }
          }
        }
      } catch {
        this.watch = null;
      }
    });
  }

  loadFile(cx, silent, fromInit = false) {
    if (!this.path) {
      return;
    }
    if (this.showingImage()) {
      this.loadImageFile(cx, silent, fromInit);
      return;
    }
    this.loadTextFile(cx, silent, fromInit);
  }

  loadImageFile(cx, silent, fromInit = false) {
    const seq = ++this.loadSeq;
    const targetPath = this.path;
    const on = this.on;
    const ext = extensionOf(targetPath) || "png";
    const cacheDir = `${appHome()}/${IMAGE_CACHE_SUBDIR}`;
    const cacheName = `img-${this.imageInstanceId}-${seq}.${ext}`;
    const prevName = this.imageCacheFile ?? "";
    const prevStamp = silent ? (this.imageStamp ?? "") : "";
    const isSvgFlag = this.isSvg ? "1" : "0";
    if (!silent) {
      this.loading = true;
      this.error = null;
      if (!fromInit) {
        cx.notify();
      }
    }
    cx.spawn(async (cx) => {
      try {
        let size = 0;
        let mtime = "0";
        let width = 0;
        let height = 0;
        let unchanged = false;

        if (!on) {
          const res = await exec(
            "sh",
            [
              "-c",
              UNIX_IMAGE_STAGE_SCRIPT,
              "file-preview-image",
              targetPath,
              cacheDir,
              cacheName,
              prevName,
              prevStamp,
              isSvgFlag,
              String(MAX_IMAGE_BYTES),
            ],
            { timeout: 10000 },
          );
          if (this.closed || seq !== this.loadSeq) {
            return;
          }
          const parts = (res.stdout ?? "").trim().split("\t");
          if (res.code !== 0 || parts.length === 0) {
            this.imageAssetPath = null;
            this.error = "Cannot preview this image file";
            return;
          }
          if (parts[0] === "ERR") {
            this.imageAssetPath = null;
            this.error = imageErrorMessage(parts[1], parts[2]);
            return;
          }
          if (parts[0] === "UNCHANGED") {
            unchanged = true;
            size = Number(parts[1]) || this.imageBytes;
            mtime = parts[2] ?? "0";
          } else if (parts[0] === "OK") {
            size = Number(parts[1]) || 0;
            mtime = parts[2] ?? "0";
            width = Number(parts[3]) || 0;
            height = Number(parts[4]) || 0;
          } else {
            this.imageAssetPath = null;
            this.error = "Cannot preview this image file";
            return;
          }
        } else {
          const statRes = await exec(
            "sh",
            [
              "-c",
              UNIX_REMOTE_IMAGE_STAT_SCRIPT,
              "file-preview-image-remote-stat",
              targetPath,
              prevStamp,
              String(MAX_IMAGE_BYTES),
            ],
            { on, timeout: 10000 },
          );
          if (this.closed || seq !== this.loadSeq) {
            return;
          }
          const statParts = (statRes.stdout ?? "").trim().split("\t");
          if (statRes.code !== 0 || statParts.length === 0) {
            this.imageAssetPath = null;
            this.error = "Cannot preview remote image file";
            return;
          }
          if (statParts[0] === "ERR") {
            this.imageAssetPath = null;
            this.error = imageErrorMessage(statParts[1], statParts[2]);
            return;
          }
          if (statParts[0] === "UNCHANGED" && this.imageAssetPath) {
            unchanged = true;
            size = Number(statParts[1]) || this.imageBytes;
            mtime = statParts[2] ?? "0";
          } else if (statParts[0] === "OK") {
            size = Number(statParts[1]) || 0;
            mtime = statParts[2] ?? "0";
            const fetchRes = await exec(
              "sh",
              [
                "-c",
                UNIX_REMOTE_IMAGE_FETCH_SCRIPT,
                "file-preview-image-remote-fetch",
                on,
                targetPath,
                cacheDir,
                cacheName,
                prevName,
                isSvgFlag,
              ],
              { timeout: 25000 },
            );
            if (this.closed || seq !== this.loadSeq) {
              return;
            }
            const fetchParts = (fetchRes.stdout ?? "").trim().split("\t");
            if (fetchRes.code !== 0 || fetchParts[0] !== "OK") {
              this.imageAssetPath = null;
              this.error = "Cannot fetch remote image file";
              return;
            }
            width = Number(fetchParts[1]) || 0;
            height = Number(fetchParts[2]) || 0;
          } else {
            this.imageAssetPath = null;
            this.error = "Cannot preview remote image file";
            return;
          }
        }

        this.lastLoadAt = Date.now();
        this.error = null;
        if (unchanged && this.imageAssetPath) {
          return;
        }
        const hadImage = Boolean(this.imageAssetPath);
        this.imageCacheFile = cacheName;
        this.imageAssetPath = `${IMAGE_CACHE_SUBDIR}/${cacheName}`;
        this.imageStamp = `${size}:${mtime}`;
        this.imageBytes = size;
        this.imageWidth = width;
        this.imageHeight = height;
        if (silent && hadImage) {
          this.updatedAt = Date.now();
        }
      } catch {
        if (!this.closed && seq === this.loadSeq) {
          this.imageAssetPath = null;
          this.error = "Cannot preview this image file";
        }
      } finally {
        if (!this.closed && seq === this.loadSeq) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  loadTextFile(cx, silent, fromInit = false) {
    const seq = ++this.loadSeq;
    const targetPath = this.path;
    const on = this.on;
    if (!silent) {
      this.loading = true;
      this.error = null;
      if (!fromInit) {
        cx.notify();
      }
    }
    cx.spawn(async (cx) => {
      try {
        const text = await readTextFile(targetPath, { on });
        if (this.closed || seq !== this.loadSeq) {
          return;
        }
        this.lastLoadAt = Date.now();
        if (text === null) {
          this.code?.release();
          this.code = null;
          this.rawText = null;
          this.displayText = "";
          this.error = "This file is no longer available";
          return;
        }
        if (text.includes("\0")) {
          this.code?.release();
          this.code = null;
          this.rawText = null;
          this.displayText = "";
          this.error = "Binary file · no text preview";
          return;
        }
        // 热刷新时若文件内容未发生变化，跳过重置以保留当前滚动位置与选区。
        if (silent && this.rawText === text && this.code) {
          this.error = null;
          return;
        }
        const hadText = this.rawText !== null;
        this.rawText = text;
        this.truncated = text.length > MAX_DISPLAY_CHARS;
        this.displayText = this.truncated
          ? text.slice(0, MAX_DISPLAY_CHARS) + "\n… (file truncated at 400,000 chars)"
          : text;
        this.lineCount = countLines(text);
        this.byteSize = utf8ByteLength(text);
        this.error = null;
        if (this.isMarkdown && this.displayText.length > MAX_RENDERED_MD_CHARS) {
          this.mdMode = "source";
        }
        if (this.code) {
          this.code.set_value(this.displayText);
        } else {
          this.code = EditorState.new({
            language: languageFor(targetPath),
            readonly: true,
            line_numbers: true,
            folding: true,
            soft_wrap: this.softWrap,
            value: this.displayText,
            syntax: syntaxPalette(theme()),
          });
        }
        if (silent && hadText) {
          this.updatedAt = Date.now();
        }
        if (this.searchOpen && this.searchQuery) {
          this.recomputeMatches(false);
        }
      } catch {
        if (!this.closed && seq === this.loadSeq) {
          this.code?.release();
          this.code = null;
          this.error = "Cannot preview this file (binary, over 1 MiB, or unreadable)";
        }
      } finally {
        if (!this.closed && seq === this.loadSeq) {
          this.loading = false;
          cx.notify();
        }
      }
    });
  }

  openSearch(cx) {
    // 光栅图片不支持文本搜索；SVG 在图像预览模式下按 Cmd+F 自动切到源码模式并加载文本后打开搜索。
    if (this.isImage && !this.isSvg) {
      return;
    }
    if (this.isSvg && this.svgMode === "preview") {
      this.setSvgMode("source", cx);
      this.searchOpen = true;
      this.searchInput.focus();
      cx.timer.after(20, () => {
        if (!this.closed && this.searchOpen) {
          this.searchInput?.focus();
        }
      });
      cx.notify();
      return;
    }
    if (!this.code) {
      return;
    }
    // Markdown 处于渲染视图时按下搜索快捷键，自动切回源码模式以精确定位并高亮匹配区间。
    if (this.isMarkdown && this.mdMode === "rendered") {
      this.mdMode = "source";
    }
    this.searchOpen = true;
    this.searchInput.focus();
    if (this.searchQuery) {
      this.searchInput.set_selected_range({ start: 0, end: this.searchQuery.length });
      this.recomputeMatches(true);
    }
    // 搜索栏首次挂载当帧 Input 元素尚未入树，下一拍补聚焦确保光标稳定落入搜索框。
    cx.timer.after(20, () => {
      if (!this.closed && this.searchOpen) {
        this.searchInput?.focus();
      }
    });
    cx.notify();
  }

  closeSearch(cx) {
    if (!this.searchOpen) {
      return;
    }
    this.searchOpen = false;
    this.searchFocused = false;
    if (this.code && this.mdMode !== "rendered") {
      this.code.focus();
    } else {
      this.handle.focus();
    }
    cx.notify();
  }

  recomputeMatches(jump) {
    this.searchMatches = findMatches(this.displayText, this.searchQuery);
    if (!this.searchMatches.length) {
      this.searchIndex = -1;
      return;
    }
    if (jump && this.code) {
      const sel = this.code.selected_range();
      const cursor = sel?.start ?? 0;
      const found = this.searchMatches.findIndex((m) => m.start >= cursor);
      this.searchIndex = found >= 0 ? found : 0;
      this.selectCurrentMatch();
    } else {
      this.searchIndex = Math.min(Math.max(0, this.searchIndex), this.searchMatches.length - 1);
    }
  }

  selectCurrentMatch() {
    if (!this.code || this.searchIndex < 0 || this.searchIndex >= this.searchMatches.length) {
      return;
    }
    const match = this.searchMatches[this.searchIndex];
    this.code.set_selected_range({ start: match.start, end: match.end });
  }

  stepMatch(delta, cx) {
    if (!this.searchMatches.length) {
      if (this.searchQuery) {
        this.recomputeMatches(true);
      }
      cx.notify();
      return;
    }
    const count = this.searchMatches.length;
    this.searchIndex = ((this.searchIndex < 0 ? 0 : this.searchIndex) + delta + count) % count;
    this.selectCurrentMatch();
    cx.notify();
  }

  toggleWrap(cx) {
    this.softWrap = !this.softWrap;
    if (this.code) {
      this.code.set_soft_wrap(this.softWrap);
    }
    if (!checking()) {
      setShared(SHARED_WRAP_KEY, this.softWrap);
    }
    cx.notify();
  }

  setMarkdownMode(mode, cx) {
    if (!this.isMarkdown || this.mdMode === mode) {
      return;
    }
    if (mode === "rendered" && this.displayText.length > MAX_RENDERED_MD_CHARS) {
      return;
    }
    this.mdMode = mode;
    if (mode === "rendered" && this.searchOpen) {
      this.searchOpen = false;
    }
    if (!checking()) {
      setShared(SHARED_MD_MODE_KEY, mode);
    }
    cx.notify();
  }

  setSvgMode(mode, cx) {
    if (!this.isSvg || this.svgMode === mode) {
      return;
    }
    this.svgMode = mode;
    if (mode === "preview" && this.searchOpen) {
      this.searchOpen = false;
    }
    if (!checking()) {
      setShared(SHARED_SVG_MODE_KEY, mode);
    }
    if (mode === "source" && !this.code) {
      this.loadTextFile(cx, false);
      return;
    }
    if (mode === "preview" && !this.imageAssetPath) {
      this.loadImageFile(cx, false);
      return;
    }
    cx.notify();
  }

  stepZoom(delta, cx) {
    if (!this.showingImage()) {
      return;
    }
    const current = this.zoomMode === "fit" ? 1 : this.zoomScale;
    let next = current;
    if (delta > 0) {
      next = ZOOM_STEPS.find((z) => z > current + 0.001) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
    } else {
      for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
        if (ZOOM_STEPS[i] < current - 0.001) {
          next = ZOOM_STEPS[i];
          break;
        }
      }
    }
    this.zoomMode = "scale";
    this.zoomScale = next;
    cx.notify();
  }

  setZoomFit(cx) {
    if (!this.showingImage()) {
      return;
    }
    this.zoomMode = "fit";
    this.zoomScale = 1;
    cx.notify();
  }

  toggleZoomFitOrActual(cx) {
    if (!this.showingImage()) {
      return;
    }
    if (this.zoomMode === "fit") {
      this.zoomMode = "scale";
      this.zoomScale = 1;
    } else {
      this.zoomMode = "fit";
      this.zoomScale = 1;
    }
    cx.notify();
  }

  cycleImageBg(cx) {
    if (!this.showingImage()) {
      return;
    }
    const idx = IMAGE_BG_MODES.indexOf(this.imageBg);
    this.imageBg = IMAGE_BG_MODES[(idx + 1) % IMAGE_BG_MODES.length];
    if (!checking()) {
      setShared(SHARED_IMG_BG_KEY, this.imageBg);
    }
    cx.notify();
  }

  copyPath(cx) {
    if (!this.path) {
      return;
    }
    cx.write_to_clipboard(this.path);
    this.copiedAt = Date.now();
    cx.notify();
  }

  openExternal(cx) {
    if (!this.path || this.on) {
      return;
    }
    const platform = window()?.platform ?? "macos";
    const target = this.path;
    cx.spawn(async () => {
      try {
        if (platform === "macos") {
          await exec("open", [target]);
        } else if (platform === "windows") {
          await exec("cmd", ["/c", "start", "", target]);
        } else {
          await exec("xdg-open", [target]);
        }
      } catch {
        // 外部打开失败不影响只读预览本身。
      }
    });
  }

  onKey(e, cx) {
    const isMac = window()?.platform === "macos";
    const stroke = e.keystroke;
    if (stroke === "cmd-f" || (!isMac && stroke === "ctrl-f")) {
      this.openSearch(cx);
      cx.stop_propagation();
      return;
    }
    if (stroke === "cmd-r" || (!isMac && stroke === "ctrl-r")) {
      this.loadFile(cx, false);
      cx.stop_propagation();
      return;
    }
    if (this.showingImage()) {
      if (stroke === "cmd-=" || stroke === "cmd-+" || stroke === "ctrl-=" || stroke === "ctrl-+" || e.key === "=" || e.key === "+") {
        this.stepZoom(1, cx);
        cx.stop_propagation();
        return;
      }
      if (stroke === "cmd--" || stroke === "ctrl--" || e.key === "-") {
        this.stepZoom(-1, cx);
        cx.stop_propagation();
        return;
      }
      if (stroke === "cmd-0" || stroke === "ctrl-0" || e.key === "0") {
        this.setZoomFit(cx);
        cx.stop_propagation();
        return;
      }
      if (stroke === "cmd-1" || stroke === "ctrl-1" || e.key === "1") {
        this.toggleZoomFitOrActual(cx);
        cx.stop_propagation();
        return;
      }
      return;
    }
    if (stroke === "alt-z") {
      this.toggleWrap(cx);
      cx.stop_propagation();
      return;
    }
    if (this.searchOpen) {
      if (e.key === "escape") {
        this.closeSearch(cx);
        cx.stop_propagation();
        return;
      }
      if (stroke === "cmd-g" || stroke === "f3") {
        this.stepMatch(1, cx);
        cx.stop_propagation();
        return;
      }
      if (stroke === "cmd-shift-g" || stroke === "shift-f3") {
        this.stepMatch(-1, cx);
        cx.stop_propagation();
        return;
      }
    }
  }

  toolButton(t, id, label, tooltip, active, onClick, iconPath = null) {
    return h_flex()
      .id(id)
      .h(22)
      .px(7)
      .gap(4)
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .text_size(11.5)
      .when(active, (el) => el.bg(t.selected).text_color(t.foreground).font_medium())
      .when(!active, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .tooltip(tooltip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click(onClick)
      .when(Boolean(iconPath), (el) => el.child(svg(iconPath).size(12).flex_none()))
      .when(Boolean(label), (el) => el.child(label));
  }

  renderToolbar(t) {
    const isMac = window()?.platform === "macos";
    const findHint = isMac ? "Find in file (⌘F)" : "Find in file (Ctrl+F)";
    const reloadHint = isMac ? "Reload from disk (⌘R)" : "Reload from disk (Ctrl+R)";
    const inImageView = this.showingImage();
    const metaParts = [languageLabel(this.path)];
    if (inImageView) {
      if (this.imageWidth > 0 && this.imageHeight > 0) {
        metaParts.push(`${this.imageWidth} × ${this.imageHeight}`);
      }
      if (this.imageBytes > 0) {
        metaParts.push(formatSize(this.imageBytes));
      }
    } else if (this.rawText !== null) {
      metaParts.push(`${this.lineCount} lines`);
      metaParts.push(formatSize(this.byteSize));
    }
    const canRenderMd = this.isMarkdown && this.displayText.length <= MAX_RENDERED_MD_CHARS;
    const zoomLabel = this.zoomMode === "fit" ? "Fit" : `${Math.round(this.zoomScale * 100)}%`;
    const bgLabel = this.imageBg === "dark" ? "Bg: Dark" : this.imageBg === "light" ? "Bg: Light" : "Bg: Auto";

    return h_flex()
      .id("fp-toolbar")
      .h(34)
      .flex_none()
      .px(12)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface)
      .text_size(12)
      .child(
        div()
          .px(5)
          .py(1)
          .flex_none()
          .rounded(4)
          .border_1()
          .border_color(t.border)
          .text_size(10.5)
          .text_color(t.muted)
          .child("Read-only"),
      )
      .when(Boolean(this.on), (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .flex_none()
            .rounded(4)
            .bg(t.raised)
            .text_size(10.5)
            .text_color(t.muted)
            .child(this.on),
        ),
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11.5)
          .text_color(t.dim)
          .tooltip(this.path ? `${shortenPath(this.path)}` : "")
          .child(metaParts.join(" · ")),
      )
      .when(this.truncated, (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .flex_none()
            .rounded(4)
            .bg(t.blocked + "22")
            .text_size(10.5)
            .text_color(t.blocked)
            .child("Truncated"),
        ),
      )
      .when(Boolean(this.updatedAt), (el) =>
        el.child(
          div()
            .px(5)
            .py(1)
            .flex_none()
            .rounded(4)
            .bg(t.ansi2 + "22")
            .text_size(10.5)
            .text_color(t.ansi2)
            .child("Updated"),
        ),
      )
      .when(canRenderMd, (el) =>
        el.child(
          h_flex()
            .id("fp-md-toggle")
            .h(22)
            .p(1)
            .gap(2)
            .flex_none()
            .items_center()
            .rounded(6)
            .bg(t.raised)
            .child(
              div()
                .id("fp-md-source")
                .h(20)
                .px(7)
                .flex()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .text_size(11)
                .when(this.mdMode === "source", (b) => b.bg(t.selected).text_color(t.foreground).font_medium())
                .when(this.mdMode !== "source", (b) => b.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => this.setMarkdownMode("source", cx))
                .child("Source"),
            )
            .child(
              div()
                .id("fp-md-rendered")
                .h(20)
                .px(7)
                .flex()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .text_size(11)
                .when(this.mdMode === "rendered", (b) => b.bg(t.selected).text_color(t.foreground).font_medium())
                .when(this.mdMode !== "rendered", (b) => b.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => this.setMarkdownMode("rendered", cx))
                .child("Preview"),
            ),
        ),
      )
      .when(this.isSvg, (el) =>
        el.child(
          h_flex()
            .id("fp-svg-toggle")
            .h(22)
            .p(1)
            .gap(2)
            .flex_none()
            .items_center()
            .rounded(6)
            .bg(t.raised)
            .child(
              div()
                .id("fp-svg-source")
                .h(20)
                .px(7)
                .flex()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .text_size(11)
                .when(this.svgMode === "source", (b) => b.bg(t.selected).text_color(t.foreground).font_medium())
                .when(this.svgMode !== "source", (b) => b.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => this.setSvgMode("source", cx))
                .child("Source"),
            )
            .child(
              div()
                .id("fp-svg-preview")
                .h(20)
                .px(7)
                .flex()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .text_size(11)
                .when(this.svgMode === "preview", (b) => b.bg(t.selected).text_color(t.foreground).font_medium())
                .when(this.svgMode !== "preview", (b) => b.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
                .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
                .on_click((_e, cx) => this.setSvgMode("preview", cx))
                .child("Preview"),
            ),
        ),
      )
      .when(inImageView && Boolean(this.imageAssetPath), (el) =>
        el
          .child(
            this.toolButton(
              t,
              "fp-zoom-out",
              "",
              "Zoom out (-)",
              false,
              (_e, cx) => this.stepZoom(-1, cx),
              "mods/workspace-chrome/minus.svg",
            ),
          )
          .child(
            this.toolButton(
              t,
              "fp-zoom-fit",
              zoomLabel,
              "Toggle Fit / 100% (0 for Fit, 1 for 100%)",
              this.zoomMode === "fit",
              (_e, cx) => this.toggleZoomFitOrActual(cx),
            ),
          )
          .child(
            this.toolButton(
              t,
              "fp-zoom-in",
              "",
              "Zoom in (+)",
              false,
              (_e, cx) => this.stepZoom(1, cx),
              "mods/workspace-chrome/plus.svg",
            ),
          )
          .child(
            this.toolButton(
              t,
              "fp-img-bg",
              bgLabel,
              "Switch canvas background (Auto / Dark / Light)",
              this.imageBg !== "auto",
              (_e, cx) => this.cycleImageBg(cx),
            ),
          ),
      )
      .when(!inImageView && Boolean(this.code), (el) =>
        el
          .child(
            this.toolButton(
              t,
              "fp-find",
              "Find",
              findHint,
              this.searchOpen,
              (_e, cx) => (this.searchOpen ? this.closeSearch(cx) : this.openSearch(cx)),
              "mods/workspace-chrome/search.svg",
            ),
          )
          .child(
            this.toolButton(
              t,
              "fp-wrap",
              "Wrap",
              "Toggle soft wrap (⌥Z)",
              this.softWrap,
              (_e, cx) => this.toggleWrap(cx),
            ),
          ),
      )
      .child(
        this.toolButton(
          t,
          "fp-reload",
          this.loading ? "Loading…" : "Reload",
          reloadHint,
          false,
          (_e, cx) => this.loadFile(cx, false),
        ),
      )
      .child(
        this.toolButton(
          t,
          "fp-copy-path",
          this.copiedAt ? "Copied" : "Copy path",
          "Copy full path to clipboard",
          Boolean(this.copiedAt),
          (_e, cx) => this.copyPath(cx),
          this.copiedAt ? "mods/workspace-chrome/check.svg" : null,
        ),
      )
      .when(!this.on, (el) =>
        el.child(
          this.toolButton(
            t,
            "fp-open-external",
            "Open",
            "Open in default external app",
            false,
            (_e, cx) => this.openExternal(cx),
          ),
        ),
      );
  }

  renderSearchBar(t) {
    const total = this.searchMatches.length;
    const countLabel = !this.searchQuery
      ? ""
      : total === 0
        ? "No matches"
        : `${this.searchIndex + 1} / ${total >= MAX_SEARCH_MATCHES ? `${MAX_SEARCH_MATCHES}+` : total}`;

    return h_flex()
      .id("fp-search-bar")
      .h(36)
      .flex_none()
      .px(12)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .bg(t.surface)
      .child(
        h_flex()
          .id("fp-search-box")
          .w(280)
          .h(26)
          .px(8)
          .gap(6)
          .items_center()
          .rounded(6)
          .border_1()
          .border_color(this.searchFocused ? t.accent : t.border)
          .bg(t.background)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(svg("mods/workspace-chrome/search.svg").size(12).flex_none().text_color(t.dim))
          .child(
            Input.new(this.searchInput)
              .flex_1()
              .min_w(0)
              .h_full()
              .text_size(12)
              .text_color(t.foreground),
          ),
      )
      .when(Boolean(countLabel), (el) =>
        el.child(
          div()
            .flex_none()
            .text_size(11.5)
            .text_color(total === 0 ? t.ansi1 : t.muted)
            .child(countLabel),
        ),
      )
      .child(
        this.toolButton(
          t,
          "fp-search-prev",
          "Prev",
          "Previous match (Shift+Enter)",
          false,
          (_e, cx) => this.stepMatch(-1, cx),
        ),
      )
      .child(
        this.toolButton(
          t,
          "fp-search-next",
          "Next",
          "Next match (Enter)",
          false,
          (_e, cx) => this.stepMatch(1, cx),
        ),
      )
      .child(div().flex_1())
      .child(
        div()
          .id("fp-search-close")
          .size(22)
          .flex()
          .items_center()
          .justify_center()
          .rounded(5)
          .cursor_pointer()
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Close search (Esc)")
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => this.closeSearch(cx))
          .child(svg("mods/workspace-chrome/x.svg").size(12)),
      );
  }

  renderImageBody(t) {
    if (!this.imageAssetPath) {
      return h_flex()
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .gap(8)
        .text_color(t.dim)
        .child(svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.muted).spin(900))
        .child(div().text_size(12.5).child("Loading image…"));
    }

    const canvasBg =
      this.imageBg === "dark" ? "#14161a" : this.imageBg === "light" ? "#f4f4f0" : t.background;

    // Fit 模式自适应完整展示：SVG 铺满以便查看小矢量图标，光栅图以原像素尺寸为上限避免小图被强行放大糊掉。
    if (this.zoomMode === "fit") {
      const pic =
        this.isSvg || this.imageWidth <= 0 || this.imageHeight <= 0
          ? image(this.imageAssetPath).id("fp-image").size_full()
          : image(this.imageAssetPath).id("fp-image").max_w_full().max_h_full();
      return div()
        .id("fp-image-stage")
        .flex_1()
        .min_h(0)
        .size_full()
        .p(20)
        .flex()
        .items_center()
        .justify_center()
        .bg(canvasBg)
        .child(pic);
    }

    const baseW = this.imageWidth > 0 ? this.imageWidth : 640;
    const baseH = this.imageHeight > 0 ? this.imageHeight : 640;
    const scaledW = Math.max(16, Math.round(baseW * this.zoomScale));
    const scaledH = Math.max(16, Math.round(baseH * this.zoomScale));
    return div()
      .id("fp-image-scroll")
      .flex_1()
      .min_h(0)
      .size_full()
      .overflow_scrollbar()
      .mode("hover")
      .bg(canvasBg)
      .child(
        div()
          .min_w_full()
          .min_h_full()
          .p(24)
          .flex()
          .items_center()
          .justify_center()
          .child(image(this.imageAssetPath).id("fp-image").w(scaledW).h(scaledH).flex_none()),
      );
  }

  renderBody(t) {
    if (!this.path) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .gap(6)
        .text_color(t.dim)
        .child(svg("mods/workspace-chrome/file-text.svg").size(24).text_color(t.dim))
        .child(div().text_size(13).child("Select a file in the sidebar to preview"));
    }
    if (this.error) {
      return v_flex()
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .gap(8)
        .p(24)
        .text_color(t.muted)
        .child(svg("mods/workspace-chrome/file-text.svg").size(22).text_color(t.dim))
        .child(div().text_size(13).child(this.error))
        .child(div().text_size(11.5).text_color(t.dim).child(shortenPath(this.path)));
    }
    if (this.showingImage()) {
      return this.renderImageBody(t);
    }
    if (!this.code) {
      return h_flex()
        .flex_1()
        .min_h(0)
        .items_center()
        .justify_center()
        .gap(8)
        .text_color(t.dim)
        .child(svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.muted).spin(900))
        .child(div().text_size(12.5).child("Loading file…"));
    }
    if (this.isMarkdown && this.mdMode === "rendered") {
      return v_flex()
        .id("fp-md-scroll")
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .px(28)
        .py(20)
        .bg(t.background)
        .child(
          div()
            .w_full()
            .max_w(860)
            .text_size(14)
            .text_color(t.foreground)
            .child(
              TextView.markdown(`fp-md-${this.paneId ?? "doc"}`, this.displayText)
                .selectable(true)
                .scrollable(false)
                .raw_html(false)
                .on_link_click((url, cx) => {
                  if (/^https?:\/\//i.test(url)) {
                    cx.open_url(url);
                  }
                }),
            ),
        );
    }
    const s = settings();
    return Editor.new(this.code)
      .font_family(s?.font_family ?? "JetBrains Mono")
      .text_size(s?.font_size ?? 13)
      .flex_1()
      .min_h(0);
  }

  render() {
    this.claimPane();
    const t = theme();
    return v_flex()
      .id("file-preview")
      .size_full()
      .min_h(0)
      .overflow_hidden()
      .bg(t.background)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .when(Boolean(this.path), (el) => el.child(this.renderToolbar(t)))
      .when(Boolean(this.path && this.searchOpen), (el) => el.child(this.renderSearchBar(t)))
      .child(this.renderBody(t));
  }
}
