# reclaude.ai 额度查看功能 —— 需求文档

> 版本：v2（对应插件 0.8.5） · 日期：2026-07-08 · 状态：已实现，待真机联调

---

## 1. 背景与问题

- 用户购买了 **reclaude.ai**（一个 Claude API 转售 / 代理服务），在 VSCode 里使用。
- 该产品的**用量额度（花费）只在官网显示**，VSCode 里看不到。
- 每次想知道花了多少钱 / 多少 token 都要单独开网页，麻烦。

## 2. 目标

在 VSCode 里**直接看到 reclaude.ai 的用量花费**，不用再开网页；作为一个新入口集成进用户**已有的 `claude-context-monitor` 插件**，放在面板顶部 `会话` / `Skills` 旁边的一个新 tab「额度」。

- **非目标**：不做“剩余额度 / 余额”（该接口只返回已用量，无余额上限字段）；不做消费预算提醒（v1 暂不做，列为后续）。

## 3. 用户与场景

- **用户**：reclaude.ai 付费用户，在 VSCode 里用 Claude。
- **场景**：写代码间隙想瞄一眼这段时间花了多少、哪个模型花得多、每天花多少。

## 4. 方案选型（决策记录）

| 决策点 | 结论 | 理由 |
|---|---|---|
| 数据从哪来 | 复用网页调用的接口 | 产品无开放 API，但网页能显示，说明有接口 |
| 鉴权方式 | 登录态 Cookie（`rc_sid`） | 产品“只能网页登录看”，无 API Key |
| 登录怎么做 | **插件内置登录表单，自己复刻登录请求** | 登录方式是纯邮箱+密码，无验证码/无第三方，可复刻 |
| 为何不嵌网页登录 | 不可行 | 登录页禁止被 iframe 嵌套；且拿不到跨域 Cookie |
| 会话过期怎么办 | **存账密，过期自动重登** | 用户要的是“别老手动弄 Cookie”，无感体验必须存密码 |
| 放哪 | 集成进现有 `claude-context-monitor` 的顶部 tab | 用户明确要求，不做独立插件 |

## 5. 接口（逆向自网页 F12 / Network）

登录后自动串联三步，用户只输入邮箱 + 密码：

**① 登录**
```
POST https://www.reclaude.ai/api/auth/login
Content-Type: application/json
Body: { "email": "...", "password": "..." }
→ 成功响应 Set-Cookie: rc_sid=<会话钥匙>
```

**② 取设备列表（同时是 org_id 来源）**
```
GET https://www.reclaude.ai/api/app/devices
Cookie: rc_sid=<上一步拿到的>
→ [ { "id": 32898, "name": "...", "org_id": 8779, "last_used_at": ..., "revoked_at": null }, ... ]
   # org_id 从这里取；设备列表喂给「设备下拉」
```

**③ 查用量**
```
GET https://www.reclaude.ai/api/app/usage/stats?range={1d|7d|30d}&org_id=<上一步的>[&device_id=<可选>]
Cookie: rc_sid=...
→ JSON：overview(合计) + models.breakdown(按模型) + models.timeseries(按天)
```

> - `device_id` **不传** = 查该 org 下全部设备；传了就只看那台设备。
> - 早期用 `carpool-allocations` 取 org_id，但从插件请求会返回非预期格式，已改用 `/api/app/devices`。
> - `aff_ref`、`cw_conversation` 两个 cookie 与鉴权无关（推广码 / 在线客服），忽略。

## 6. 功能需求（FR）

- **FR1** 面板顶部新增「额度」tab（会话 / Skills 之后）。
- **FR2 未登录态**：tab 内显示登录页——**只有邮箱、密码两个输入** + 登录按钮 + 说明。不让用户填任何 URL / ID。
- **FR3 登录**：点登录 → 插件依次 登录→取 org_id→拉用量 → 成功则存凭据并展示；失败回显错误（账密错等）。
- **FR4 已登录态展示（v2 精简为周额度进度条）**：
  - 一个 `Weekly (7 day)` 进度条：**近 7 天总花费**（美元）+ 其占 **$2000 周额度**的百分比 + 进度条 + 更新时间；
  - 百分比很小时给 2 位小数（如 `0.26%`）；进度条按占比变色：`<70%` 绿 / `≥70%` 黄 / `≥90%` 红；
  - `$2000` 周额度**写死**在代码常量 `WEEKLY_QUOTA_USD`，产品调整时改此处；
  - v1 的「按模型 / 按天 / 概览小卡」及 `1d/7d/30d` 范围切换已移除，固定看 7 天。
- **FR5 设备下拉**：`全部设备` + 每台设备（来自 `/api/app/devices`，未吊销、按最近使用降序）。选某台即带 `device_id`，进度条只算该设备的 7 天用量；选择持久化。
- **FR5b 全部设备逐台明细**：选 `全部设备` 时，总进度条下方列出**每台设备各自近 7 天花费**（按花费降序、条形按最大值归一化）。实现为并发对每个 `device_id` 各查一次 `usage/stats`，单台失败记 0 不影响整体。
- **FR6** 右上角：刷新、退出登录。
- **FR7 自动重登**：查用量遇 401 / 被重定向 / 非 JSON → 判定会话失效 → 用存好的账密自动重登一次并重试；重登也失败（账密变了）→ 回登录页并提示。
- **FR8** 错误态：网络错 / 接口非 200 有明确文案 + 重试按钮。

## 7. 非功能需求（NFR）

- **NFR1 安全**：邮箱、密码、`rc_sid` 存 VSCode `SecretStorage`（Windows 凭据管理器，加密），**不写进明文 settings/文件**。
- **NFR2 网络边界**：所有请求在扩展（Node）侧发起，**只发往 reclaude.ai**；webview 不联网，只收算好的展示数据。
- **NFR3 无侵入**：不影响原有「会话占用」「Skills」功能与状态栏。
- **NFR4 只读**：只读取用量，不修改用户在 reclaude 的任何数据。

## 8. 数据映射（网页悬浮框 ↔ 接口字段）

| 界面元素 | 接口字段 |
|---|---|
| 合计花费 `$5.24` | `overview.total_usd` |
| 合计 tokens `4.11m` | `overview.total_tokens` |
| 按模型 `Opus 4.8 $5.2407 (4.11m)` | `models.breakdown[].{model,total_usd,total_tokens,percent}` |
| 某天 `7月8日` | `models.timeseries[].ts`（毫秒时间戳） |
| 某天各模型花费 | `models.timeseries[].per_model_usd` |
| 某天各模型 tokens | `models.timeseries[].per_model` |
| 常用模型 | `overview.favorite_model` |

## 9. 遗留问题 / 风险

- ~~**device_id 绑定风险**~~ —— 已解决：`device_id` 不传即查全部设备，无需获取。
- ~~**org_id 需手填**~~ —— 已解决：登录后从 `carpool-allocations` 自动取。
- **多 org 情况**：`carpool-allocations` 若返回多个不同 `org_id`，当前取第一个。若用户有多个组织需切换，后续再加选择器。
- **Cookie 有效期未知**：已用“过期自动重登”兜底，用户基本无感。
- **登录方式变更**：若 reclaude 日后加验证码 / 改第三方登录，复刻登录方案需调整（退回手动贴 Cookie 或内置浏览器）。
- **安全提示**：需要存密码才能做到自动重登；用户若不接受，可后续加开关改成“过期弹框重输”。

## 10. 验收标准

- 安装 0.8.1 后，「额度」tab 登录能成功，展示的花费 / 按模型 / 按天数据与 reclaude 网页一致。
- 切换 1d/7d/30d、刷新、退出登录均正常。
- 会话过期后无需手动操作即自动恢复。
- 单元测试通过（`test/reclaudeVM.test.js` 用真实接口样例覆盖展示逻辑）。
