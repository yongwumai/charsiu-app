---
name: charsiu
description: "控制 Charsiu 桌面终端窗口与分屏（pane/tab/space/window）：在当前窗格右侧或下方分屏、在分屏中启动另一个 AI Agent（如 agy/claude/codex/pi）或命令行任务、打开 file-preview 只读文件预览、新建 Tab/Space 窗口、查看当前窗口与窗格布局。当用户要求分屏、开 pane、在旁边起一个新终端或新模型开发、切换/管理 Charsiu 窗口，或环境中存在 CHARSIU_ENV=1 / HC_TERMINAL_ID 时使用；切勿因 TERM_PROGRAM=ghostty 误判为普通 Ghostty 无法分屏。"
metadata:
  requires:
    bins: ["charsiu"]
  cliHelp: "charsiu --help"
---

# Charsiu 窗口与分屏控制

## 1. 先确认当前就在 Charsiu 中（防止误判为 Ghostty）

只要满足以下任一条件，当前会话就运行在 **Charsiu**（基于 `herdr-core` 的多窗口桌面终端）中：
- 环境变量存在 `CHARSIU_ENV=1` 或 `CHARSIU_CLI=charsiu`
- 环境变量存在 `HC_TERMINAL_ID`（例如 `t8`），且存在 `~/.config/charsiu-app/charsiu.sock`

**严禁误判与踩坑：**
- 即使 `env` 里残留 `TERM_PROGRAM=ghostty` 且没有 `$TMUX`，**也不要判定为裸 Ghostty 或声称“无法通过命令行分屏”**。
- **严禁**使用 AppleScript、osascript 或辅助功能模拟 `Cmd+D` 等按键。
- 必须调用 **`charsiu`**（连接 `~/.config/charsiu-app/charsiu.sock`），不要调用 `herdr-app`（连接旧 Herdr 套接字）。

## 2. 沙箱权限说明

`charsiu` 需要连接工作区外的 Unix 域套接字 `~/.config/charsiu-app/charsiu.sock`（`hc` 连接 `~/.local/state/herdr-core/default/default.sock`）。
- 在沙箱模式下首次执行 `charsiu` 若遇到 `Operation not permitted`（如 `no Charsiu window at .../charsiu.sock: Operation not permitted`），**不代表 Charsiu 未启动**，请直接申请沙箱外权限（如 `BypassSandbox: true`）后重试同一命令。

## 3. 常用命令速查

在 Charsiu 终端内，省略 `--window` / `--pane` 时 `charsiu` 会自动按 `$HC_TERMINAL_ID` 路由到调用者自己所在的窗口与 Pane；加上 `--current` 会严格校验命中（未在 Charsiu 窗格内则报错而非误操作其他窗口）。

### 3.1 在当前 Pane 右侧 / 下方分屏并启动另一个 AI Agent 或命令

```sh
# 在当前 pane 右侧开分屏并启动新 Agent（推荐用 zsh -lic 包一层：加载登录 PATH，且退出后保留交互 shell）
charsiu --current do pane.split --direction right --argv '["zsh","-lic","agy --model <model>; exec zsh -i"]'
charsiu --current do pane.split --direction right --argv '["zsh","-lic","pi --model <provider>/<model>; exec zsh -i"]'

# 在当前 pane 下方开分屏（仅开空白 shell）
charsiu --current do pane.split --direction down
```

- `pane.split` 会把 `--argv` 原样传给 `herdr-core` 执行，**不会**自动包 shell；如果不希望命令结束后 pane 自动关闭，用 `["zsh","-lic","<cmd>; exec zsh -i"]`。
- 启动特定 AI CLI（如 `agy`、`claude`、`codex`、`pi`）前，如不确定模型名或非交互/首条 prompt 参数，先查 `<cli> --help`、`agy models` 或 `pi --list-models` 核实真实参数再启动。
- 成功时返回 JSON：`{ "pane": "p...", "terminal": "t..." }`。

### 3.2 打开只读文件预览（`file-preview` Mod）

```sh
# 在当前 pane 右侧分屏预览文件
charsiu --current do pane.split --direction right --mod file-preview --props '{"path":"/abs/path/to/file.md"}'

# 在当前 Space 新建独立大页面 Tab 预览文件
charsiu --current do tab.new --name "file.md" --mod file-preview --props '{"path":"/abs/path/to/file.md"}'
```

### 3.3 新建 Tab / 新建 Space 独立窗口 / 查看状态

```sh
# 在当前 Space 新建 Tab（tab.new 与 space.new 支持 --argv + --task）
charsiu --current do tab.new --name "dev" --argv '["claude"]' --task "实现功能 X"

# 新建 Space（space_per_window 模式下自动弹出独立窗口）
charsiu do space.new --name "repo-name" --folder "/abs/path/to/repo"

# 查看所有窗口、当前窗口状态与拓扑结构
charsiu windows
charsiu --current status
charsiu --current ls

# 查询全部内置命令与精确参数（无需窗口打开）
charsiu commands
```

### 3.4 旧版运行中 Charsiu 兼容回退

如果当前运行的 `Charsiu.app` 尚未重启升级、CLI 报错不认识 `--current`：
1. 执行 `charsiu windows` 和 `charsiu ls`，按 `$HC_TERMINAL_ID` 查出自己所属的 `window` ID 与 `pane` ID；
2. 显式带上 `--window` 与 `--pane` 执行分屏：
   ```sh
   charsiu --window <win_id> do pane.split --direction right --pane <pane_id> --argv '["zsh","-lic","<cmd>; exec zsh -i"]'
   ```

### 3.5 与分屏里的新终端 / Agent 协同

- `charsiu` 负责窗口、Space、Tab、Pane 的可见编排；
- 如需读取分屏终端屏幕输出、向其发送输入、等待执行完成或管理后台无界面 worker，配合 `herdr-core`（`hc`）使用，具体用法执行 `hc --skill`。

## 4. 安全边界

- **禁止**直接执行无参 `charsiu`（会拉起新窗口或抢占前台焦点）。
- **禁止**停止、杀掉或重启用户正在运行的 `Charsiu.app` 或 `herdr-core`。
- 修改布局或调用不熟悉的命令前，先用 `charsiu commands` 确认参数名，不要猜测。
