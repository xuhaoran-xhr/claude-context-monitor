# Claude Context Monitor

在 VSCode 底部状态栏实时显示当前 Claude 会话的**模型名称**与**上下文占用率**，提供**会话管理面板**和 **Skills 管理面板**。面向 Claude 官方 VSCode 插件，仅依赖本地数据，Windows 可用。

```
$(dashboard) Opus 4.8 | 28% (282k/1.0M)
```

## 主要功能

### 会话管理面板

活动栏（最左侧图标栏）有一个独立图标，点击展开「Claude 会话」面板；也可**点击状态栏**直接打开。面板把当前工作目录下的每个活跃会话渲染成一张卡片：

每张卡片还带：

- **突出的占用区** — 大号百分比 + `已用 / 上限`（k、M 精确到两位小数，如 `162.45k / 1.00M`）。
- **💭 思考标记** — 该会话最近一轮回复用了思考（transcript 里有 `type:thinking` 块）时显示。注意只能反映「用没用」，思考强度/档位官方未写进会话记录，拿不到。
- **待回答标记** — 该会话调用了 `AskUserQuestion` 正卡着等你选择/回答时显示蓝色「待回答」徽章（判据：transcript 末尾有未被应答的 AskUserQuestion `tool_use`），你回答或用文本打断后自动消失。仅能识别 `AskUserQuestion` 这类结构化提问，普通「回复完等输入」无标记可辨认。
- **Todo 进度** — 该会话写入过 `TodoWrite` 时，在上下文进度条下显示最新一组 todo 的 `已完成/进行中/待处理` 摘要，点击可展开查看条目；后续新的 `TodoWrite` 会随 transcript 刷新自动替换旧进度。
- **计划查看** — 该会话使用过计划模式并写入 `ExitPlanMode` 时，在卡片下方显示 `Claude's Plan` 与 `.claude/plans/*.md` 地址，点击可展开查看完整 Markdown 计划，并可复制计划内容或计划文件地址；仅识别结构化 `ExitPlanMode.input.plan` / `planFilePath`，不猜测普通正文里的计划。
- **复制为 Markdown（⧉）** — 卡片右上角 `⧉` 图标，把该会话导出成 Markdown 写入剪贴板：仅含用户输入（引用块）、助手正文、助手思考（`<details>` 折叠），**自动剔除全部工具调用/结果**与 `<system-reminder>` 注入噪声。Claude 原生 `/export` 只给纯文本、官方 IDE 扩展无导出按钮，故自带此功能。
- **归档按钮** — 把不关心的会话收进底部可折叠的「已归档」区，归档后不计入状态栏会话数、不参与状态栏主会话选取。已归档区点开后每条有**还原**按钮。
- **超限提醒** — 占用达到/超过上限时，卡片红色边框 + 「超出上下文」红徽章，进度条转红；状态栏对应换 `$(error)` 图标并标红，百分比照实显示（可超过 100%）。

> 逐会话的「上下文上限下拉」（自动 / 200k / 1M）当前在面板里隐藏（代码与持久化逻辑保留，置 `SHOW_LIMIT_SELECT = true` 即恢复）。需要临时改某会话上限时，仍可用全局配置 `claudeContextMonitor.contextWindowSize`。

### Skills 管理面板

在面板顶部切换到 **Skills** tab，可管理所有 Claude Skills：

- **卡片展示** — 紧凑卡片设计，每个 Skill 显示名称、描述、类型（官方/自定义）、置顶状态、用户备注
- **搜索** — 支持按 Skill 名称、描述、用户备注实时搜索过滤
- **排序** — 自动排序：置顶 Skill > 用户自定义 > 官方 Skill，同类按名称字母序
- **复制调用** — 点击卡片或点击 📋 按钮，自动复制 `/skill-name` 调用命令到剪贴板
- **置顶** — 点击 ☆/⭐ 按钮将常用 Skill 置顶，置顶状态持久化
- **自定义备注** — 点击 💬 按钮为任意 Skill 添加个人备注，方便搜索和记忆
- **编辑 Skill** — 用户自定义 Skill 显示 ✏️ 按钮，点击直接在 VSCode 中打开 SKILL.md 文件进行编辑
- **统计信息** — 显示 Skill 总数、自定义/官方数量、置顶数量

Skills 来源（按优先级）：
1. 用户全局 Skills：`~/.claude/skills/`（优先级最高）
2. 项目级 Skills：`<项目目录>/.claude/skills/`（中等优先级）
3. 官方 Skills：`~/.claude/plugins/cache/claude-plugins-official/`（优先级最低）

同名 Skill 按优先级去重，用户全局 > 项目级 > 官方。

### reclaude.ai 额度面板

面板顶部第三个 tab **「额度」**，直接在 VSCode 里查看 [reclaude.ai](https://www.reclaude.ai) 的用量花费，不用再开网页。

- **只填邮箱 + 密码** — 首次点进去是登录页，填账密即可，**别的什么都不用填**。`org_id` 与设备列表登录后自动获取。账密**加密存于系统钥匙串**（Windows 凭据管理器），不写进任何明文文件。
- **自动重登** — 登录后插件持有 `rc_sid` 会话去查 `usage/stats`；会话过期时用存好的账密**自动重新登录**，你无需再手动贴 Cookie。
- **设备下拉** — 「全部设备」或某台设备（未吊销、按最近使用排序），选某台就按 `device_id` 过滤。
- **周额度进度条** — 一个 `Weekly (7 day)` 进度条：显示近 7 天总花费及其占 **$2000 周额度**的百分比（<70% 绿 / ≥70% 黄 / ≥90% 红）。右上角可一键刷新、退出登录。

登录后自动串起：`POST /api/auth/login` 拿 `rc_sid` → `GET /api/app/devices` 拿 `org_id` 和设备列表 → `GET /api/app/usage/stats?range&org_id[&device_id]` 取用量。

> 所有网络请求都在扩展（Node）侧发起并**只发往 reclaude.ai**，webview 只收算好的展示数据。凭据存 VSCode `SecretStorage`。

## 工作原理


Claude 官方 VSCode 插件的聊天面板**不走 statusLine 机制**（statusLine 只在终端 CLI 的全屏界面里触发），所以拿不到官方预计算的 `context_window.used_percentage`。但官方插件会把完整会话实时写入 `~/.claude/projects/<编码目录>/*.jsonl`。本插件据此工作：

1. 按**当前 VSCode 窗口的工作目录**定位会话：优先读 `~/.claude/sessions/<pid>.json`（每个运行中的 Claude 进程一个，含 `cwd` + `sessionId`），用 `cwd` 精确匹配出 `sessionId`，直接锁定 `~/.claude/projects/<编码目录>/<sessionId>.jsonl`。匹配不到时回退到「该目录下 mtime 最新的 .jsonl」。
2. 读该 transcript 的**最后一条带 `usage` 的 assistant 消息**。
3. 占用 = `(input_tokens + cache_read + cache_creation + output_tokens) / context上限`。这只取最近一次 API response 的真实 usage，与官方 `used_percentage` 同源同算法，**不逐条累加、不估算**。
4. `fs.watch` 监听该目录（Claude 回复后追加写 jsonl 即触发，300ms 防抖）+ 5 秒兜底轮询，刷新状态栏。解析结果按文件 mtime 缓存，文件未变直接复用，避免重复全量解析大 transcript。

### context 上限判定

逐会话计算，优先级从高到低：

1. **该会话的上限下拉覆盖**（面板里手动选的 200k / 1M）。
2. 全局配置 `claudeContextMonitor.contextWindowSize`（>0 时生效）。
3. 物理证据：transcript 出现过含 `1m` 的 model 名（如 `claude-opus-4-8-beta-1m`），或任一次输入 > 200,000 → 1,000,000。
4. **模型族默认：Opus / Fable → 1,000,000，Sonnet / Haiku → 200,000。**
5. 都不满足兜底 200,000。

> 注意第 4 条：干净的 `claude-opus-4-8` / `claude-fable-5`（无 1m 标记、占用还小）也会按 1M 显示，所以早期百分比偏低。若某个 Opus/Fable 会话其实是 200k，用卡片上的下拉强制 200k 即可。


> 盲区：有些会话的 model 名是干净的 `claude-opus-4-8`（不带标记）。这类 1M 会话在输入涨过 200k 前无法自动识别，会暂按 200k 算（占用偏高），涨过后自动修正，或手动设 `contextWindowSize`。

## 多会话

同一目录可能同时跑多个 Claude 会话。插件按 `cwd` 匹配出该目录所有活跃会话，状态栏显示**最近回复的那个**，并在末尾标注会话数（如 `·3会话`）；鼠标悬停可看每个会话的占用明细。会话名用 Claude 自动生成的标题（`ai-title`），新会话还没标题时回退显示 sessionId 短码。官方插件未暴露「哪个 VSCode 窗口绑定哪个会话」，所以同目录多会话时状态栏数字会随最近回复的会话切换——用悬停明细区分。

## 显示与阈值

图标用 VSCode 原生 codicon，随主题色：

- `< 70%`：`$(dashboard)`（仪表盘）`Opus 4.8 | 28% (282k/1.0M)`（默认色）
- `>= 70%`：`$(warning)`（警告）`72% (...)`（黄）
- `>= 90%`：`$(flame)`（火焰）`91% (...)`（红）
- 同目录多会话时末尾追加 `·N会话`

## 配置项

- `claudeContextMonitor.displayMode`：`full`（`🧠 Opus 4.8 | 28% (282k/1.0M)`）/ `compact`（`O4.8 | 28% 282k/1.0M`）/ `percent`（`28% (282k/1.0M)`）。
- `claudeContextMonitor.pollIntervalSeconds`：兜底轮询间隔，默认 5 秒。
- `claudeContextMonitor.contextWindowSize`：context 上限（tokens），0=自动判定，可填 200000 / 1000000 强制。

## 局限

- 占用百分比取最后一次 API 调用的 usage，因此**在 Claude 下一次回复前不会变化**——这与上下文的真实状态一致（两次回复之间上下文未变）。
- 1M 判定见「context 上限判定」的盲区说明。
- 仅在「VSCode 打开的项目目录」==「Claude 会话的 cwd」时匹配。
- 同目录多会话时状态栏只主显示一个（最近活跃），其余在悬停明细里。

## 开发

```bash
npm install
npm run compile
# F5 启动扩展宿主调试（需先用 VSCode 打开本工程文件夹）
npx @vscode/vsce package   # 产出 .vsix
```
