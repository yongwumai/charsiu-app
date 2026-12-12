# Charsiu 长期维护与上游同步指南

本文档定义 Charsiu 相对上游 Herdr（`herdrdev/herdr-app`）的分支模型、差异范围、标准同步流程与后续开发边界，用于降低长期跟进上游时的合并冲突与回归风险。

---

## 1. 分支模型

| 分支 | 定位 | 规则 |
| --- | --- | --- |
| `master` | 上游 `upstream/master` 只读镜像 | **严禁直接提交 Charsiu 改动**；只通过 fast-forward 同步 `upstream/master`，同步后再推 `origin/master` |
| `master-charsiu` | Charsiu 长期集成与发布主干 | 所有自有功能合入此分支；按上游 Release Tag（或稳定提交）定期 `git merge` 同步上游；基于此分支打 `charsiu-v*` 发布标签 |
| `feature/*` | 功能开发分支（如 `feature/charsiu-multi-window`） | 日常新功能开发与验证，完成后合入 `master-charsiu` |

### 本地一次性 Git 配置

在仓库根目录执行（已为当前本地仓库开启）：

```bash
git config rerere.enabled true
```

开启 `rerere` 后，Git 会记录冲突解法，后续再次遇到同类上下文冲突时可自动复用。

---

## 2. Charsiu 相对上游的核心差异地图

每次合并上游大版本后，对照下表核查关键钩子是否被上游重构静默覆盖：

| 模块 | 主要改动内容 | 涉及核心文件 | 冲突风险 |
| --- | --- | --- | --- |
| 品牌与运行隔离 | 配置目录 `~/.config/charsiu-app`、控制套接字 `charsiu.sock`、`/Applications/Charsiu.app`、`~/.local/bin/charsiu`、独立像素风叉烧饭图标（`Charsiu.icns` / `charsiu-ui-icon.png` / `charsiu-app.ico`） | `src/mods.rs`、`src/control.rs`、`src/core_bin/cli_link.rs`、`src/main.rs`、`src/macos.rs`、`src/setup.rs`、`build.rs`、`assets/icons/Charsiu.icns`、`assets/icons/charsiu-ui-icon.png`、`assets/icons/charsiu-app.ico` | 中 |
| 单窗单 Space 多窗 | `space_per_window` 默认开启、多窗路由、`window_open` 状态、`app-windows.json` 持久化（含已关窗 Space 归档与重启不弹回）、`window-new` 选择器 | `src/window/charsiu_multi_window.rs`、`src/mods/window_router.rs`（主文件薄挂载：`src/window.rs`、`src/mods.rs`）、`src/place.rs`、`src/mirror.rs`、`src/control.rs`、`src/settings.rs`、`defaults/mods/window-new/*` | 中（已模块化抽离） |
| 历史 Space 恢复/清理 | `space.reopen`、`space.forget`、`recentSpaces()` API 与多窗历史同步（含窗口位置与布局恢复） | `src/window/charsiu_reopen.rs`（主文件薄挂载：`src/window.rs`）、`src/model.rs`、`src/mods.rs`、`src/commands.rs`、`defaults/herdr.d.ts`、`api/herdr.d.ts` | 低-中 |
| 侧栏文件树、快速打开与快捷键 | 默认布局左侧常驻 `sidebar-files`、`Cmd+N` 绑定 `window.new`、`Cmd+O` 快速打开文件弹窗（`file-open`）、Charsiu 快捷键基线 | `defaults/layouts/main.json`、`defaults/keys*.json`、`defaults/mods/file-open/*`、`src/keys/shipped/charsiu-v*.json`、`src/macos.rs` | 低 |
| 只读大页面文件预览 | 独立 `file-preview` Mod（一文件一 Tab + 去重、页内 `Cmd+F` 搜索、软换行、Markdown 切换、图片/SVG 预览、热刷新）及标签/标题栏适配 | `defaults/mods/file-preview/*`、`defaults/mods/files/main.js`、`defaults/mods/sheet-tabs/main.js`、`defaults/mods/sheet-pane/main.js`、`defaults/mods/tabs/main.js`、`defaults/mods/pane/main.js`、`defaults/mods/terminals-pane/main.js`、`src/window.rs`（`capture_action` 捕获搜索） | 低 |
| AI Agent 窗格控制 | 终端注入 `CHARSIU_ENV=1`/`CHARSIU_CLI=charsiu`/`TERM_PROGRAM_VERSION`、`charsiu --current` 与 `$HC_TERMINAL_ID` 自动跨窗/跨 Pane 路由、标准 Agent Skill | `src/hc.rs`、`src/control.rs`、`src/window/charsiu_multi_window.rs`、`skills/charsiu/SKILL.md`（同步安装至 `~/.agents/skills/charsiu/SKILL.md`） | 低 |
| 构建签名与发布 | 独立 macOS 安装脚本、Developer ID 签名与公证 DMG 打包脚本、独立 GitHub Actions 发布流 | `scripts/install-macos-charsiu`、`scripts/release-macos-charsiu-dmg`、`.github/workflows/charsiu-release.yml` | 极低（独立文件） |
| 回归测试与维护工具 | 多窗/恢复/预览/搜索单测、上游同步辅助脚本、本文档 | `src/window/charsiu_tests.rs`、`src/mods/window_router.rs`、`src/mods/render_tests.rs`、`scripts/files.test.ts`、`scripts/sync-upstream-charsiu`、`docs/charsiu-maintenance.md` | 极低（独立文件） |

---

## 3. 上游同步标准流程（SOP）

建议**按上游正式 Release Tag（如 `v0.1.22`）同步**，减少追逐上游未稳定主干带来的重复解冲突。

### 步骤 1：检查上游新版本与差异

```bash
./scripts/sync-upstream-charsiu --status
```

确认最新上游 `v*` 标签和待合并提交范围。

### 步骤 2：快进本地只读 `master` 镜像

```bash
./scripts/sync-upstream-charsiu --sync-master
git push origin master
```

### 步骤 3：在 `master-charsiu` 上发起非自动提交合并

```bash
git checkout master-charsiu
./scripts/sync-upstream-charsiu --merge v0.1.22
# 或合并最新上游主干：
# ./scripts/sync-upstream-charsiu --merge master
```

### 步骤 4：解决冲突与语义复核清单

合并冲突解决后，重点核对以下容易发生“静默语义回归”的位置：

1. **`src/window.rs` 与 `src/window/charsiu_*.rs` 终端创建与路由**：确认 `space.new`、跨 Space `tab.new`（含终端 Tab 与 Mod Tab）仍遵循 `space_per_window` 路由；确认 `src/window/charsiu_reopen.rs` 中 `space.reopen` 使用的 `spawn` 路径正常编译运行。
2. **`src/window.rs` 上游新增单窗测试**：Charsiu 默认 `Person::default().space_per_window == true`，上游新增的测试如果直接在同一窗口反复 `space.select`，通常需要在测试初始化处补充 `this.person.space_per_window = false;`。
3. **`src/control.rs`**：确认 `--window <id>`、`--current`、`$HC_TERMINAL_ID` 自动路由与上游最新超时/命令逻辑同时保留。
4. **`defaults/herdr.d.ts` 与 `api/herdr.d.ts`**：
   - 若上游更新了 `defaults/herdr.d.ts` 或 `api/herdr.d.ts`，合并后取双方并集，并执行以下命令刷新 `api/` 基线：
     ```bash
     cargo test --locked -p herdr-app --test api_lock update_api_baseline -- --ignored --nocapture
     ```
   - 如新增了 `export function`（例如 `recentSpaces()`），需同步在 `tests/kitchen_sink.rs` 与 `tests/fixtures/kitchen-sink/main.js` 补齐测试桩和调用。
   - 保持 `api/released/` 跟随上游发布基线，不主动执行 `api-bless` 覆盖上游兼容基线。
5. **自定义 Mods**：确认 `defaults/mods/sheet-tabs/main.js`、`files/main.js`、`file-preview/main.js`、`file-open/main.js` 等文件中 Charsiu 的 `sidebar-files` 按钮过滤与 `file-preview` 展示逻辑未被覆盖。
6. **`THIRD-PARTY-NOTICES`**：Charsiu 针对 exFAT 外置卷构建修改了 `crates/ghostty-sys/build.rs`，若上游更新 `THIRD-PARTY-NOTICES` 覆盖了该行 `Input-SHA256`，合并后需同步刷新该行校验值（不涉及新增第三方许可证时仅更新其 SHA-256 即可）。

### 步骤 5：全量校验与提交

```bash
git diff --check
cargo test --locked -p herdr-app
```

如果修改了 `defaults/mods/*`，按需对受影响 Mod 执行 `charsiu check <mod-dir>`，并记得清理 `charsiu check` 自动生成的临时 `gpui-kit.d.ts` 与 `jsconfig.json`。

确认全部通过后提交并推送：

```bash
git commit -m "merge: sync master (herdr v0.1.22) into master-charsiu"
git push origin master-charsiu
```

本地构建安装验证（不中断正在运行的 Charsiu 进程，安装后手动重启生效）：

```bash
bash scripts/install-macos-charsiu
```

---

## 4. 后续开发边界与收敛约定

1. **优先 Mod 扩展，克制改动 Rust 核心**：UI 面板、预览、弹窗、快捷工具优先作为独立 `defaults/mods/<name>/` 实现。
2. **必须改 Rust 核心时，尽量“独立模块 + 薄挂载点”**：新增 Rust 能力单独建文件（如 `src/window/charsiu_*.rs`、`src/mods/window_router.rs`），在 `src/window.rs` / `src/mods.rs` 主文件仅保留最小调用入口。
3. **脚本、CI 与文档全部使用 `charsiu` 独立命名**：不修改上游 `scripts/install-macos`、`.github/workflows/release.yml` 等文件，避免无意义的构建配置冲突。
4. **每个核心自有功能附带回归测试**：同步上游后靠 `cargo test --locked -p herdr-app` 第一时间发现破坏。
5. **第二阶段演进（已完成）**：已将 Charsiu 独有的多窗路由（`src/window/charsiu_multi_window.rs`）、历史 Space 重开/遗忘（`src/window/charsiu_reopen.rs`）、专项回归测试（`src/window/charsiu_tests.rs`）及多窗路由器（`src/mods/window_router.rs`）抽离为独立子模块，`src/window.rs` 与 `src/mods.rs` 仅保留薄挂载点与必要的字段/钩子。后续新增 Rust 能力继续沿用该子模块组织方式。
