# Pi 飞书插件设计调研（自研 `@nsyan/feishu`）

- 日期：2026-12-04
- 状态：调研完成，待评审后进入开发；**2026-12-07 按双人交叉评审修订 §1/§2/§3/§4/§5/§6/§7/§8/§9/§10/§11/§12（SDK 按 1.8.0 复核，修订点见 TL;DR #7）；同日二次复核（草图比对）修订 §2.2/§5/§7.2/§8/§9/§10/§12，修订点见 TL;DR #8**
- 目标：**个人自用**的「飞书里的 pi-web」——在飞书里继续驱动 Pi 干活、浏览项目/会话/历史内容、从任意点分叉。
- 方法：一手资料为主——Pi 官方 SDK 文档与 dist 类型声明（调研时本机 pi 1.7.0，**2026-12-07 已按 1.8.0 逐条复核并修订 §4**）、飞书开放平台官方文档、8 个候选插件 npm tarball 源码逐行审计、本机 `~/.pi`（1086 个会话文件；12-07 复核时 1146）实测基准。所有「实测」均有可复现命令，见文末（脚本尚在 `/tmp`，待收编，见 §12）。

---

## 1. 结论（TL;DR）

1. **架构：独立常驻 daemon（内嵌 Pi SDK）+ 可选 TUI 扩展**。daemon 持有飞书 WSClient 与 SDK `AgentSession` 池；Pi 会话文件天然共享 `~/.pi`，不需要复用别人的桥。
2. **飞书侧只用新版长连接**（`im.message.receive_v1` + `card.action.trigger` 均支持 WS 长连接），**零 HTTP 入站端口**。这是官方明确支持的能力，且修掉了 ax/suwenguang 系默认 `0.0.0.0:3001` webhook 的最大安全隐患。
3. **会话浏览 = 只读回放层**。`SessionManager.open()` 实测只读（mtime 不变），任何时刻都能浏览；**接管（写入）需要所有权仲裁**——同一 session 文件同时只能有一个 live AgentSession，否则两个运行时交错 append 会**静默分叉**（文件是 append-only 的 id/parentId 树，不会损坏；但两边各持一个 leaf、上下文各自过期，重载后 leaf 归最后写入者，`session-manager.js:133`）。
4. **安全默认值照抄 zxsctxx 的 `access/policy.ts`**（allowlist 默认、空名单即拒、`accessRiskWarning`），但**不依赖那个包**——它的 GitHub 仓库已 404 且停更 4 个月，只抄设计。
5. **会话索引必须后台化**：`SessionManager.listAll()` 扫本机有效会话实测 4.28s（12-04：1044 个；12-07 复测：1095 个、4.08s），飞书回调要求 3s 内响应，必须用文件监听 + 增量索引（本机 pi-web 的 `pi-web-session-index.json` 已用 `size+mtimeMs` 指纹做同样的事，可作参照）。
6. **富 Web 工作台（真·pi-web 飞书内嵌）放 P2**。P0/P1 用 CardKit 卡片把 pi-web 的核心信息架构（项目→会话→对话→工具详情）映射成分页卡片，已足够「类似 pi-web」。
7. **2026-12-07 交叉评审修订（SDK 按 1.8.0 复核）**：SDK 模式**不自动加载 MCP/codemode/tool_search**（需显式三个 factory + `bindExtensions()`）；SDK 默认 `noOpUIContext`（`confirm→false`、`mode="print"`）使本仓库 db/ssh 的确认流一律被拒——**扩展 UI 宿主从 P1 提为 P0**；7.2.1 in-process 保留，但「已验证」以 uiContext 宿主为前提（pi-web 0.21.0 与 suwenguang `feishu-ui-context.ts` 两个先例都是自写宿主），并钉死 pi 版本、明示进程不隔离；所有权仲裁补**非协作式写入检测**（针对不加载用户级扩展、因而不登记 ownership.json 的运行时：RPC 客户端、自带加载器的 Orca worker、subagent、崩溃后残留的登记）；分叉改 `navigateTree()`、收尾用 `agent_settled`、streaming 时 `prompt()` 必传 `streamingBehavior`。细节见 §2.2「P0 评审增补」、§4 ★ 项、§7.2、§9。
8. **2026-12-07 二次复核（草图比对）修订**：① 登记扩展按 `ctx.mode === "tui"` 门禁（防 daemon 自锁）+ 登记项带 `app`（pi-web 谎报 tui，提示语不能一律说「终端」，§7.2.3）；② 绑定引导补「provisioning 例外」并拆出 `ownerOpenId`（P0 #1/#8、§7.2.8）；③ 指纹不一致从「拒绝」改为「resync 后请用户重发」（P0-C）；④ event_id 去重落盘（P0 #9）；⑤ P0-A 对话框补超时/仅 owner/幂等/挂起期消息归属；⑥ 定案：`/stop` 进 P0、chat 视图含工具单行不含结果、P0 的 cwd 来自 `/new <path>` 或配置默认项目、`/resume` 搜索只查索引字段、占用时「下一条消息接管」不排队、分叉也走仲裁；⑦ 修正流式回调措辞并补 10 分钟自动关闭、长回答截断策略（§5、§7.2.7）；⑧ 更正「probe.mjs 已丢失」（实际仍在）、`listbench.mjs` 路径、导出改用包内 `dist/bundle/cli.js`（§4.9、§6、§12）；⑨ 草图删掉已被砍掉的「代笔模式」整块。

---

## 2. 需求拆解

### 2.1 用户原话转功能

| 诉求 | 功能 |
|---|---|
| 在飞书方便地继续对话开发 | 单聊驱动 Pi；流式卡片输出；附件；断线续聊 |
| 能看项目历史记录 | 项目列表卡片（按 cwd 分组） |
| 能看会话记录 | 会话列表卡片（分页/搜索/命名/时间） |
| 类似 pi-web 的飞书内版本 | 会话内容回放（对话视图 + 工具折叠 + 思考可选）；从任意消息分叉；模型/思考切换；HTML 导出 |
| 自己用 | 安全默认值从严；单 owner 绑定；不做多租户 |

### 2.2 功能清单（P0 = MVP，P1，P2）

**P0（能用的闭环）**
1. `/setup` 向导：填 App ID/Secret（扫码自动建应用放 P2，需应用管理 API 权限）；凭据落盘 `chmod 0600`。**引导走 CLI 侧**（`pi-feishu setup`），不是飞书内命令——setup 前机器人尚无凭据，飞书内任何命令都到不了 daemon。setup 末尾在终端打印一次性 6 位绑定码（10 分钟过期；**按 open_id 计**错 5 次即拒绝该用户，全局错 20 次作废该码），首个回码者成为 owner（写入 `ownerOpenId`）。**Provisioning 例外**（与 #8「皆空=拒绝所有人」的衔接）：`ownerOpenId` 未设置期间，daemon 只响应两类输入——用户进入机器人会话事件（`im.chat.access_event.bot.p2p_chat_entered_v1`，推送引导卡）和 6 位码消息；其余消息与卡片回调照常拒绝。owner 绑定完成后，非名单用户私聊回一条「未授权 + 你的 open_id」提示卡（不执行），群聊静默。
2. 单聊 ↔ Pi 会话绑定：默认「一个飞书会话 = 一个 Pi 会话」，创建即 `SessionManager.create(cwd)`。**P0 的 cwd 来源**：`/new <路径>`（支持 `~`，相对路径相对配置的 `defaultCwd` 解析），省略时用 `defaultCwd`；项目选择器卡片是 P1 #15，P0 不做。
3. 消息驱动：文本入 → CardKit 流式卡片出；「停止」按钮与 `/stop` 命令等价（P0）；stop 后流式模式关闭（回调与流式的真实关系见 §5）。
4. 会话管理卡片：`/new`、`/resume`（分页列表 + 搜索 + 「查看」；选中即绑定）、`/switch <名称|#序号>`（不出列表，直接切到最近列表中的某个会话）、`/forget`（解除绑定不动文件）、`/name`。
5. **只读回放**：`/browse` 或 /resume 列表里的「查看」→ 分页卡片：默认对话视图 = user/assistant 正文 + 工具调用折叠为单行（不含工具结果），thinking 默认隐藏可切换；三档视图的精确定义见 §7.2.5。
6. **分叉**：回放卡里任意 user 消息带「从这里继续」→ 活会话用 `AgentSession.navigateTree(entryId, {label})`（与终端 `/tree` 同一条代码路径，自动处理 abort/摘要/标签；`agent-session.d.ts:913`）；未打开的会话先 `SessionManager.open()` 再建会话后 navigateTree；可选 `createBranchedSession(leafId)` 生成全新文件（对齐 pi-web「New session from here」）。**不直接调 `SessionManager.branch()`**（返回 void，绕过上述处理）。语义：对 user 消息分叉 = leaf 移到该条的父节点，**用户的下一条消息取代这条**（`resolveTreeNavigationTarget`，`agent-session.js:93`）；navigateTree 会写文件（branch + label），所以分叉与普通发消息走同一套 ownership 仲裁 + 指纹检测（§8）。
7. 模型/思考强度切换卡片（`model_change` / `thinking_level_change` 是 session 原生条目，回放时渲染）。
8. 鉴权：配置分两个字段——`ownerOpenId`（恰一个；trust 卡、模型卡、所有确认对话框只响应他）与 `allowedOpenIds`（可手改追加，只获得「发消息/回放」权限）；**两者皆空 = 拒绝所有人，含卡片回调**，唯一例外是 #1 的 provisioning；owner 绑定走 CLI 侧 setup 码，**不存在「给 allowlist 首位用户发码」**——名单为空时无人可发；卡片操作校验 `operator.open_id ∈ {ownerOpenId} ∪ allowedOpenIds`，owner-only 卡另校验 `=== ownerOpenId`。
9. 健壮性：event_id 去重（**落盘** `dedupe.log`，TTL ≥ 6h 覆盖飞书重推窗口，退出时冲刷——纯内存 map 在 daemon 重启后会放过 15s/5min/1h/6h 的重推，造成重复 prompt）、事件处理**先 ack 再异步冷启动**（SDK 会话 + MCP 连接不在 3s 响应路径上）、发送带 uuid 幂等、daemon 重启后会话绑定恢复（状态文件）、同会话串行语义**按 SDK 词汇定义**：streaming 中再收到消息 → `prompt(text, {streamingBehavior:"followUp"})`（排到本轮结束后），「插话」用 `steer()`；不传 `streamingBehavior` 会直接 throw（`agent-session.d.ts:583`）。「结束」以 `agent_settled` 为准，不用 `agent_end`（其后可能有重试/队列续跑）。
10. 守护：macOS launchd / Linux systemd 自启动（对齐 larkway 的 `larkway start` 体验）。

**P0 评审增补（2026-12-07，字母编号，不改动既有 # 引用）**
- **P0-A. 扩展 UI 宿主（原 P1 #14 的前置，必须进 MVP）**：实现 `ExtensionUIContext` 的 `select/confirm/input/notify`（`editor/custom` 等 TUI 专用项 no-op），每类对话框渲染为飞书卡片、点选/输入后 resolve 对应 Promise。**对话框状态机**：① 仅 `ownerOpenId` 可作答，他人点击回「仅 owner 可操作」；② 默认超时 10 分钟——confirm 超时按「拒绝」resolve，select/input 超时按 `undefined` resolve，卡片标记「已超时」；③ 幂等：按钮 value 带 `dialogId:nonce`，重复点击/重推只回同一张终态卡；④ 挂起期间到达的普通消息：confirm/select 挂起 → 一律 `followUp` 排队；input 挂起 → 下一条文本消息即作为答案（卡片明示「直接回复即作答」），其余排队；⑤ `select` 选项 >20 分页（上一页/下一页），>200 改为输入序号；⑥ `notify` 合并进当前流式卡的状态行并节流（≤1 条/10s），不单发消息；`session.bindExtensions({ uiContext, mode: "rpc" })`（`agent-session.d.ts:818` 公开方法；`ExtensionBindings` 类型（`:168`）未从包根 re-export，`docs/` 中 `uiContext` 零提及，契约以 d.ts 为准）。**不照 pi-web 谎报 `mode:"tui"`**——本仓库 db/ssh 以 `ctx.mode === "tui"` 决定走 `custom()`（`packages/ssh/src/ui/confirm.ts:239`），报 `"rpc"` 只需实现 confirm/select/input。参照 suwenguang `src/adapters/pi/feishu-ui-context.ts`（为同一坑而写）。不做的后果：默认 `noOpUIContext` 下 `confirm→false`、`select→undefined`、`mode="print"`（`runner.js:133-136`、`agent-session.js:197`），飞书里所有写库/部署/回滚静默被拒。
- **P0-B. SDK 装配显式化**：`DefaultResourceLoader({ extensionFactories: [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()] })` + `session.bindExtensions()`（MCP 在 `session_start` 才连接）；池化用 `createAgentSessionServices` + `createAgentSessionFromServices` 共享 ModelRuntime/Settings（根 `index.d.ts:20` 已导出，pi-web 同款）。
- **P0-C. 非协作式写入检测**（§7.2.3）：每次 `prompt()` 前比对会话文件 `(size, mtimeMs)` 指纹与 daemon 上次 flush 后记录值。不一致**不是拒绝而是 resync**：abort 当前 run（若有）→ `dispose()` → 以文件为准重新 `open()` → 记录新指纹 → 卡片提示「检测到其他运行时写入，已同步最新内容，请重新发送」（不自动重发，避免把用户的话接到未知上下文后）；可选等待 mtime 安静 ≥3s 再 open。**检测边界**：它只能发现「上次 flush 之后文件被写过」，发现不了「对方开着会话但还没写」；daemon 首次打开某会话没有基线指纹，只能记录当前值后放行——这一层是兜底，不是互斥锁。
- **P0-D. 项目 trust 策略**（§7.2.11）：`~/.pi/agent/trust.json` 命中放行；否则 owner-only 飞书确认卡 + 记住；未确认的 cwd 不加载受保护项目资源。**用户级扩展兼容**：daemon 会话用 `agentDir=~/.pi/agent`，会无条件加载 `~/.pi/agent/extensions/*` 与 settings.json 里的包（本机现有 `orca-titlebar-spinner.ts` 调 `ctx.ui.setTitle`、`orca-agent-status.ts` 调 `ctx.ui.onTerminalInput` 等 TUI 向扩展）；在 `mode:"rpc"` + no-op 宿主下多数无害，但原稿只讨论了项目级 trust。配置项 `excludeUserExtensions: string[]` 供排除；README 明示「终端专用扩展请自行按 `ctx.mode`/`ctx.hasUI` 退化」。

**P1**
11. 附件：图片（走多模态模型）、文件下载到 `<cwd>/.pi/feishu/inbox/` 后把路径喂给模型（抄 suwenguang 的 zip-inbox 设计，避免大文件撑爆上下文）。
12. HTML 导出：**只走 `pi --export <jsonl> [out]` 一次性子进程**（`exportFromFile`/`exportSessionToHtml` 虽在 `dist/core/export-html/index.d.ts:31/36`，但包 `exports` 只有 `.` 与 `./rpc-entry`，无法深导入；RPC `export_html` 与 §7.2.1「不用 rpc 子进程」矛盾，弃）；须解析与 daemon 同版的 `pi` 二进制（见 §4.9）；导出后作为文件消息发回（≤30MB 上传限制内）。
13. 消息 steer（插话）的**飞书侧入口**（`/steer`、插话按钮）；`/stop` 已随 P0 #3 进 P0；底层语义已在 P0 #9 定义。
14. 工具审批卡片：危险命令二次确认（复用本仓库 `@nsyan/ssh` 的命令语义解析思路，独立实现）——这是**P0-A UI 宿主之上的策略层**，不是它的替代。
15. 多项目：项目选择器卡片，绑定会话时选 cwd；最近项目置顶。
16. 终端 Pi 联动扩展：在交互式 pi 里装本插件的轻量扩展，会话结束时往 daemon 发一条飞书通知（可选）。

**P2**
17. 飞书网页应用内嵌富工作台（复用 pi-web 前端或自研 H5；需公网可达或内网穿透 + 免登）。
18. 定时任务（`/cron`，抄 suwenguang 的 scheduler）。
19. 群聊/话题多会话（mention 策略、`im:message.group_msg` 敏感权限默认不开）。
20. 扫码创建飞书应用（`register.ts` 式 provisioning）。

---

## 3. 现有插件经验综合（源码审计结论）

> 审计对象：`/tmp/fs` 下 8 个 tarball 源码 + `/tmp/fx` 3 个，逐文件 grep/阅读，非 README 印象。

### 3.1 血缘

```
AX1202/ax-feishu-bridge 0.4.9 (60★, 8-27 停更, 无 LICENSE)
├── @kismet2496/pi-feishu-bridge 1.0.2   patch fork（修重复消息/丢消息/分叉可见性 3 个 bug，有 LICENSE）
└── @suwenguang/pi-feishu-bridge 0.8.38  大力分叉（8.5k→25.3k 行），仅 pi
AX1202/pi-feishu-lark → @caichengle/omp-feishu-lark（OMP 专用，跳过）
pi-feishu-bridge 3.1.1 (zxsctxx)          独立实现，安全设计最佳，仓库 404
@amaster.ai/pi-channels / pi-lark         独立实现，dist-only，通道抽象层
@tunglam/pi-lark-cli / cx-feishu          方向相反（pi 操作飞书），跳过
agent-loft / herdrchat / larkway          不同物种（见 3.4）
```

### 3.2 必须吸收

| 经验 | 来源（文件证据） |
|---|---|
| **SDK 内嵌、复用 `~/.pi` 资源**（extensions/skills/凭据/会话；**MCP/codemode 不在其列**，见下行），一个飞书会话 key 一个 `AgentSession` | suwenguang `src/adapters/pi/PiConversationRuntime.ts:1275-1330`（`DefaultResourceLoader({agentDir: getAgentDir()})` + `createAgentSession`）。**更正（12-07）**：suwenguang tarball 全文无 `createMcpExtension/createCodemodeExtension/createToolSearchExtension`，初稿「suwenguang 已验证 MCP 加载」不成立 |
| **扩展 UI 宿主**：自写 `ExtensionUIContext`，`bindExtensions({ uiContext, mode: "rpc" })`，select/input/confirm/notify → 飞书卡片，TUI 专用方法 no-op | suwenguang `src/adapters/pi/feishu-ui-context.ts:1-67`（头注释原话：以前 `bindExtensions({})` 不传 uiContext，落到 noOpUIContext）；pi-web 0.21.0 `.next/server/chunks/6429.js`（`createAgentSessionFromServices` + 自建 uiContext，但 `mode:"tui"` 谎报，不抄） |
| CardKit 流式 + **三级降级**（CardKit 流式 → 静态卡 → 纯文本必达） | suwenguang README + `config.ts` 的 `streamMaxBodyChars:12000` |
| **会话回放的数据源就是 `SessionManager.list/listAll` + `getBranch()`**，`/resume` 分页卡片（scope=current/all 切换） | suwenguang `PiConversationRuntime.ts:492-588, 1384-1389`、`cards.ts:181-278` |
| **凭据/状态落盘 chmod 0600**、原子写 | suwenguang `config.ts:226`、`runtime-config.ts:177`；agent-loft `src/home.ts:30-35` |
| **allowlist 默认拒绝 + 空名单拒绝所有人 + open 模式显式告警 + 拒绝时回显自身 ID** | zxsctxx `src/access/policy.ts:14-57`（60 行，本设计直接实现同名语义） |
| **卡片回调走 WS 长连接，零本地端口** | zxsctxx `src/feishu-client.ts:229`（`card.action.trigger` 注册在 ws client 上，全 src 无 `createServer`）+ 飞书官方文档确认新版回调支持长连接 |
| 回调返回卡片 = 原地更新（分页翻页不发新消息） | suwenguang `card-action-webhook.ts:54-58`；官方「3 秒内响应 card.raw」 |
| zip 附件落 inbox 让模型自己解压 | suwenguang README + `attachment-processor.ts` |
| 事件 event_id 去重、发送 uuid 幂等 | 飞书官方文档（见 §5） |
| daemon 重启恢复绑定；同会话串行链 | suwenguang `bridge-store.ts` / `messages.ts` chains map |

### 3.3 可以借鉴

- **suwenguang 的 `/sched` 定时任务引擎**（`scheduler.ts`+`schedule-store.ts`，P2 抄思路）。
- **agent-loft 的 `/web`⇄`/detach`**：同一会话 Web/飞书两侧可见、一侧处理后另一侧同步（`bot.ts:837`）。本插件 P1 的「终端 pi ↔ 飞书」交还可以参考其所有权模型——但它本身不读 `~/.pi`（`agents/pi/sdk.ts:20-23` 用独立 `data/pi`），**不能当它的用户**。
- **herdrchat 的 pi 扩展探针**：`lib/hooks/pi-session.js` 用 `pi.on('session_start')` + `pi.exec('hc label')` 把 session 文件路径标到终端——本插件 P1 的通知联动用同样机制（写状态文件即可，不依赖 herdr）。
- **larkway 的 pi backend 诚实声明**：pi 无权限系统、`--approve` 信任项目即全量加载 `.pi/extensions`——本插件要在系统提示与 README 里同样明示。
- **回放渲染层**：前一轮已在本机写就原型 `/tmp/replay/final.mjs`（60 行，全部断言通过，见 §6）；`/tmp` 产物不可长期复现，开工第一步迁入 `docs/research/scripts/feishu/`（12-07 二次复核：`/tmp/replay/` 8 个脚本与 `/tmp/scan.mjs`、`/tmp/probe.mjs` 均在）。

### 3.4 明确不要抄

| 问题 | 来源 |
|---|---|
| `cardActionMode:"webhook"` 默认 + `0.0.0.0:3001` 监听 | ax / kismet / suwenguang `config.ts` 三家一致（WS 模式已实现但非默认）——本插件**只支持 WS** |
| 默认 `groupPolicy:"open"`、无发送者白名单 | 同上三家——本插件默认私聊 + allowlist |
| 把公司私有流程（/req /pool /deploy-test 22 个 pool-*.ts，~17k 行）打包进通用桥 | suwenguang（它是个人工作流开源，不是通用产品） |
| 分叉后丢失许可证文件 | ax 与 suwenguang tarball 均无 LICENSE |
| dist-only 闭源分发、无 CardKit 流式、无发送者鉴权 | @amaster.ai/pi-channels（`.map` 可反推但无 src） |
| 独立会话目录、不加载用户扩展（等于第二个 pi） | agent-loft `session.ts:265` + `sdk.ts:20` |
| 把上游已停更且默认最危险的包当依赖 | ax-feishu-bridge 原版 |
| in-process 宿主向扩展谎报 `mode:"tui"` 却不实现 `custom()` | pi-web 0.21.0 `.next/server/chunks/6429.js`——本插件报 `"rpc"` |
| 把「传 agentDir 即加载 MCP」当成已验证 | 本文档初稿 §4.8（12-07 更正） |

---

## 4. Pi SDK 关键事实（已验证）

来源：`/Users/sny/.npm/_npx/2453649666e7772c/node_modules/@earendil-works/pi-coding-agent/`（**v1.8.0**，`pi --version` 实测；初稿写 1.7.0 已过时）的 `docs/sdk.md`、`docs/session-format.md`、`docs/extensions.md`、`docs/security.md`、`docs/rpc-extension-ui.md`、`docs/rpc-commands.md`、`dist/core/{session-manager,agent-session,sdk,resource-loader}.d.ts`、`dist/core/extensions/runner.js`、`dist/core/agent-session.js`、`package.json` exports，以及本机实测。**2026-12-07 按 1.8.0 逐条复核，修订处标 ★。**

1. **会话存储**：`~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<id>.jsonl`，v3 树形格式（`id`/`parentId`）。`SessionManager` 是持久化上下文的唯一权威。
2. **只读打开**：`SessionManager.open(path)` 实测不改 mtime（12-04 的 `/tmp/probe.mjs` 仍在；12-07 两份独立探针 `/tmp/probe-mtime.mjs`、`probe2.mjs` 重测 open + getTree + buildSessionProjection 后 mtime 一致）。回放/列表任何时候可做。★ 更硬的保证是类型：回放层只接受 `ReadonlySessionManager` 形状（`session-manager.d.ts:178` 的 `Pick<SessionManager, getCwd|getSessionFile|getLeafId|getEntry|getBranch|buildSessionProjection|getEntries|getTree|…>`，未从包根导出，自抄一份即可），编译期就杜绝 append。
3. **当前分支**：`getBranch()` 返回 root→leaf 顺序；分叉会话里被丢弃分支不出现（实测：29 条 entries / 当前分支 24 / 2 个叶子各自 8、24 条路径）。
4. **模型可见 vs 原始历史**：`buildSessionProjection(entries)` 应用 `context_edit`（实测：`replacement:null` 的目标投影后 messages=0）；`getLatestCompactionEntry` 处理压缩点。回放默认用 projection 语义，另提供「原始历史」开关。
5. **列表 API**：`SessionManager.list(cwd)` / `listAll()` 返回 `SessionInfo{path,id,cwd,name,created,modified,messageCount,firstMessage,allMessagesText}`。
6. **分叉**：★ `AgentSession.navigateTree(targetId, {summarize?, label?})` 是终端 `/tree` 的同路径 API（注释原话 "Unlike fork() which creates a new session file, this stays in the same file"，`agent-session.d.ts:913`），返回 `{editorText?, cancelled, aborted?, summaryEntry?}`；目标为 user 消息时 leaf 移到 `entry.parentId`（`resolveTreeNavigationTarget`，`agent-session.js:93`），即下一条消息**取代**该条；`summarize` 缺省时只 `branch(newLeafId)` + `appendLabelChange(targetId, label)`（`agent-session.js:3527-3533`），**不产生 `branch_summary`**——回放的分支横幅不能依赖 branch_summary，要从树推导（§7.2.5）；`SessionManager.branch(id)` 只移 leaf 且返回 `void`，`branchWithSummary()` 额外追加 branch_summary；`resetLeaf()` 回到首条前；`createBranchedSession(leafId)` 提取单路径新文件；`getUserMessagesForForking()` 给分叉选择器供料。
7. **驱动 Agent**：`createAgentSession({cwd, sessionManager, modelRuntime, resourceLoader, customTools})`，或 ★ `createAgentSessionServices()` + `createAgentSessionFromServices()` 共享 ModelRuntime/Settings（pi-web 同款，池化首选）；`prompt(text, {images?, streamingBehavior?})` / `steer(text, images?)` / `followUp()` / `abort()` / `waitForIdle()`；★ streaming 中 `prompt()` **必传 `streamingBehavior`**，否则 throw（`agent-session.d.ts:583`）；事件订阅 `message_update`、`message_end`（权威完整消息）、`agent_end`、★ `agent_settled`（真正空闲信号，收尾用它）。
8. **资源加载**：`DefaultResourceLoader({cwd, agentDir, settingsManager, extensionFactories})` 传 `~/.pi/agent` 可加载用户级扩展/skills/凭据，**但 ★ CLI 内建的 `codemode`/`tool_search`/MCP 扩展 SDK 会话默认不加载**（`docs/sdk.md` codemode-mcp 段原话 "SDK sessions do not"），须手动 `extensionFactories: [createMcpExtension(), createCodemodeExtension(), createToolSearchExtension()]`，且 MCP 在 `session_start` 才连接 → 要调 `session.bindExtensions()`。12-07 探针：默认 loader 8 个扩展、`mcpServers={}`、30 个 active tools 里 `mcp__*`/`codemode`/`tool_search` 均为 0；加三个 factory 后 8→11。`codemode`/`tool_search` 注册为 inactive，由 `defaultTools`（本机 `["+grep","+find","+ls"]`）或 MCP 暴露配置激活。
8a. ★ **扩展 UI 与 mode**：`CreateAgentSessionOptions` 无 UI 注入项，默认 `noOpUIContext`（`runner.js:133-136`：`select→undefined`、`confirm→false`、`input→undefined`；`agent-session.js:197` 默认 `mode="print"`、`hasUI=false`）。宿主通过公开方法 `session.bindExtensions({uiContext, mode})` 注入（`agent-session.d.ts:818`）；`ExtensionBindings` 类型（`:168`）未从包根 re-export，`docs/*.md` 对 `uiContext` 零提及——契约以 d.ts 与两个先例（pi-web、suwenguang `feishu-ui-context.ts`）为准。对比 RPC 模式有 `docs/rpc-extension-ui.md` 完整协议文档，in-process 宿主要靠自己维护这层。
8b. ★ **项目 trust**：`docs/security.md:75-80`——非交互模式无法弹 trust 提示，未在 `~/.pi/agent/trust.json`（本机仅 4 条）保存决策的 cwd 一律**跳过受保护项目资源**（`.pi/extensions`、skills、settings 等）；钩子 `ResourceLoader.reload({resolveProjectTrust})`（`resource-loader.d.ts:25`）与 `project_trust` 事件。
8c. ★ **版本钉死**：pi 包 `exports` 仅 `.` 与 `./rpc-entry`，无法深导入；会话格式随版本演进（根导出 `CURRENT_SESSION_VERSION`）。pi-web 的做法是把 `@earendil-works/pi-coding-agent` 钉死为精确版本 `"1.8.0"`（`@agegr/pi-web/package.json:54`）——本插件照做，并在 daemon 启动时比对会话头版本，高于 SDK 支持即**拒绝打开该会话（读写都不做，只读解析也可能因未知条目类型失败）并卡片提示升级 daemon**。
9. **内置导出**：`/export`（HTML/JSONL）、`pi --export <input> [output]`（CLI 直出 HTML）、RPC `export_html`。★ 库函数 `exportSessionToHtml`/`exportFromFile` 在 `dist/core/export-html/index.d.ts:31/36` 但根未导出、包 `exports` 不开放深导入 → daemon **只能走 `pi --export` 子进程**。同版解析不必找 `pi` 二进制：daemon 已依赖钉版包，`package.json#bin` 指向 `dist/bundle/cli.js`，在 ESM 里 `import.meta.resolve('@earendil-works/pi-coding-agent')` 得到 `dist/index.js`，取 `../bundle/cli.js` 后 `node <该文件> --export …` 即与 SDK 严格同版（已实测 `--version` → 1.8.0；注意 `require.resolve` 会因 `exports` 只含 `import` 条件而报 `ERR_PACKAGE_PATH_NOT_EXPORTED`）。回放「完整版」直接复用，不重写渲染器。
10. **HTML 导出也是 tool renderer 的消费者**（`extensions.md:2527`）——导出质量与 TUI 渲染器一致。

## 5. 飞书能力边界（官方文档，已核对）

> 评审 C2 曾指出「来源」列只有文档标题、无 URL。12-07 二次复核把核实过的 7 篇路径补在表后（均为 `https://open.feishu.cn` 前缀）；其余行开工前补齐。

| 项 | 限制/事实 | 来源 |
|---|---|---|
| 长连接收事件 | 企业自建应用；需公网出网；无需公网 IP/域名；**3 秒内处理**；每应用 ≤50 连接；集群模式随机投递 | open.feishu.cn「处理事件」 |
| 长连接收回调 | **新版 `card.action.trigger` 支持长连接**（旧版 v1 不支持）；同样 3s 限制 | 「使用长连接接收回调」 |
| 用户进入机器人会话 | `im.chat.access_event.bot.p2p_chat_entered_v1`（卡片交互机器人教程默认订阅），用于未绑定时主动推送引导卡（P0 #1） | 「开发一个卡片交互机器人」 |
| 事件重推 | 15s/5min/1h/6h 重试 4 次；v2 用 `header.event_id` 去重 | 「事件订阅概述/FAQ」 |
| 卡片回调响应 | 3s 内 HTTP 200；`card.raw` 原地更新；`token` 30 分钟有效、最多更新 2 次；卡片可更新窗口 14 天、交互有效期 30 天 | 「处理卡片回调」 |
| CardKit 流式 | 需 JSON 2.0；`streaming_mode`；流式更新文本 API；**单卡 10 次/秒**；卡片 ≤30KB、≤200 组件；实体 14 天有效、**只能发送一次**；**流式模式下不能通过响应回调来更新卡片，回调本身会送达，需先 `streaming_mode=false` 再用 CardKit API 更新**；流式模式在**最后一次激活 10 分钟后自动关闭**（工具调用超 10 分钟无文本推送时，下一次推送前要重新开启或走全量更新）；流式卡不可转发 | 「流式更新卡片」「创建卡片实体」 |
| 消息体 | 文本 ≤150KB；卡片/富文本 ≤30KB | 「发送消息」 |
| 媒体 | 图片上传 ≤10MB（JPG/PNG/WEBP/GIF/BMP/ICO/TIFF/HEIC）；文件上传 ≤30MB；消息资源下载 ≤100MB（分片 32MB） | 「消息 FAQ」「上传文件」「获取消息中的资源文件」 |
| 幂等 | 发送/回复支持 `uuid` 去重（同 uuid 1h 内至多成功一次） | 「发送消息」「回复消息」 |
| 限频 | 同用户/同群 5 QPS（群内机器人共享） | 「发送消息」 |
| 群消息接收 | 默认只有 @机器人；`im:message.group_msg`（获取群组中所有消息）是敏感权限，默认不申请 | 「消息 FAQ」 |
| 网页应用 | H5 容器 + JSSDK；免登用 `requestAccess`→`user_access_token`；弱网体验差；官方推荐替代已停止迭代的小程序 | 「网页应用概述」 |

> 已核实 URL（12-07 二次复核，前缀 `https://open.feishu.cn`）：
> - 步骤三：接收回调（长连接可收 `card.action.trigger`、3 秒内响应）：`/document/event-subscription-guide/callback-subscription/receive-and-handle-callbacks`
> - 处理卡片回调：`/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/handle-card-callbacks`
> - 流式更新卡片（单卡 10 次/秒、不能靠回调响应更新、10 分钟自动关闭、不可转发）：`/document/cardkit-v1/streaming-updates-openapi-overview`
> - 创建卡片实体（只能发送一次、14 天）：`/document/uAjLw4CM/ukTMukTMukTM/cardkit-v1/card/create`
> - 事件概述 / 事件订阅 FAQ（3 秒、重推、event_id 去重）：`/document/server-docs/event-subscription-guide/overview`、`/document/faq/server-side-generic-questions/event-subscriptions`
> - 开发一个卡片交互机器人（`im.chat.access_event.bot.p2p_chat_entered_v1`）：`/document/uAjLw4CM/ukzMukzMukzM/feishu-cards/quick-start/develop-a-card-interactive-bot`

## 6. 本机基准（实测，可复现）

命令与脚本见 `/tmp/replay/*.mjs`（含 `listbench.mjs`、`perf.mjs`）、`/tmp/scan.mjs`、`/tmp/probe.mjs`（**临时产物，开工第一步迁入仓库**）。12-04 取样；12-07 复核复测见备注。

| 指标 | 数值 | 设计含义 |
|---|---|---|
| 会话文件总数 | 1086（listAll 有效 1044；初稿的 1046 为另一次取样）→ 12-07：1146 文件 / listAll 有效 1095（草图与下文统一用 **1095**，1146 是文件数） | 索引必须后台化；三天 +60 |
| 项目数 / 命名会话 | 41 / 580 | 项目分组卡片可行 |
| `listAll()` 全量扫描 | **4281ms**（12-07 复测 4078–4098ms） | 禁止在回调路径同步调用 |
| 最大会话 | 3295 条 message | 必须游标分页 + 截断 |
| 有分叉 / 有压缩 / 有 context_edit 的会话 | 237 / 28 / 存在 | 回放必须基于树+projection |
| 全量回放渲染（3295 条） | ~107ms | 渲染本身便宜，瓶颈在体积 |
| 回放体积（不截断） | ~1.9MB / 267 页 | 默认对话视图 63 页 + 工具截断 600 字 → 单卡可控 |
| `SessionManager.open` 只读 | mtime 前后一致（12-07 两份独立探针复测一致） | 浏览层零风险；配合 `ReadonlySessionManager` 类型约束（§4.2） |

## 7. 架构

### 7.1 总体形态

```
┌──────────────┐   WS 长连接（出网）   ┌──────────────────────────────────┐
│  飞书开放平台  │ ◄──────────────────► │  pi-feishu daemon（本机常驻进程）     │
│  (事件+卡片回调)│                      │                                    │
└──────────────┘                      │  ┌ feishu/   WSClient、入站分发、去重   │
                                      │  ├ cards/    卡片构建（纯函数）        │
                                      │  ├ core/    ★零 Pi 依赖★            │
                                      │  │   replay / index / policy /      │
                                      │  │   state-store / config / paging  │
                                      │  ├ pi/      SDK 适配：会话宿主池、     │
                                      │  │           所有权仲裁、导出         │
                                      │  └ runtime/ 装配、生命周期           │
                                      └──────────┬───────────────────────┘
                                                 │ 只读：SessionManager.open
                                                 │ 写入：唯一 live AgentSession
                                      ┌──────────▼───────────────────────┐
                                      │  ~/.pi/agent/sessions/*.jsonl      │
                                      │  ~/.pi/agent/ 凭据/扩展/skills/MCP │
                                      └──────────────────────────────────┘
```

### 7.2 关键决策

1. **daemon 内嵌 SDK，不用 `pi --mode rpc` 子进程（2026-12-07 评审后保留，但附条件）**。in-process 路线有两个活先例：pi-web 0.21.0（`.next/server/chunks/6429.js`：`createAgentSessionServices` + `createAgentSessionFromServices` + 自建 uiContext；`bin/pi-web.js:130` spawn 的是 Next 不是 pi）与 suwenguang（`PiConversationRuntime.ts:1331` + `feishu-ui-context.ts`）。**两者都是靠自写 `ExtensionUIContext` 宿主才跑起来的**——所以「in-process 已验证」的真实命题是「in-process + uiContext 宿主可行」，P0-A 就是这个宿主。评审曾考虑改走 RPC 子进程（内建扩展/UI 子协议/trust 提示由 CLI 原生提供、版本天然与终端一致、扩展崩溃不带走飞书连接），权衡后不采用：每活会话一个常驻子进程、回放/分叉要绕 RPC 命令。**明示接受的三项代价**：① 必须手动补齐三个 extension factory + `bindExtensions({uiContext, mode:"rpc"})` + trust 解析（P0-B / P0-A / P0-D）；② **pi 版本钉死为精确版本**（同 pi-web），daemon 启动时比对会话头版本与 `CURRENT_SESSION_VERSION`，不匹配拒绝写——用户的 `pi` 走 npx 缓存会静默升级，daemon 不能跟着漂；③ 进程不隔离：扩展崩溃会断开飞书 WS，恢复靠 launchd/systemd 拉起 + 事件重推（15s/5min/1h/6h）兜底。daemon 自身用 `tsx`/编译产物跑，与用户交互式 pi 完全解耦。
2. **遵守仓库 AGENTS.md 边界**：`src/core/**` 不 import 任何 pi 运行时模块（replay/index/policy/paging 全部操作纯 JSONL 数据结构），为将来抽 MCP server 留口子；`src/pi/**` 才碰 `@earendil-works/pi-coding-agent`。执行逻辑放 `src/runtime.ts`，`index.ts` 只做注册。
3. **所有权仲裁（本设计新增，所有现成插件都没有）**——分两层，缺一不可：
   - **协作层**（快速路径）：状态文件 `~/.pi/agent/feishu/ownership.json`：`{sessionPath: {owner: "daemon"|"tui"|"other", mode, app, pid, pidStartedAt, since}}`（`pidStartedAt` 防 pid 复用；`mode`/`app` 由登记方填写）。终端 pi 侧装本插件扩展：`session_start` 登记 owner=tui，`session_shutdown` 释放（**注意**：SIGKILL/终端关闭不触发 shutdown，故必须配 pid 存活检查）；`session_before_switch` 可做切换前释放。**登记必须门禁 `ctx.mode === "tui"`**（`ExtensionMode = "tui"|"rpc"|"json"|"print"`，`types.d.ts:237`）：用户级扩展会被**每个**以 `agentDir=~/.pi/agent` 装配的运行时加载，`bindExtensions()` 就会触发 `session_start`（`agent-session.js:2816`）——不加门禁，daemon 自己的会话会登记成 owner=tui、pid=daemon 然后拒绝自己。门禁拦不住 pi-web：它谎报 `mode:"tui"`，会以 tui 身份登记、pid=pi-web——所以登记项还要带 `app`（按宿主识别：`process.argv[1]` 含 `pi-web` → "pi-web"，否则 "pi"；本机 pi-web 进程即 `node …/.bin/pi-web`），提示语按 `app` 生成。daemon 自己登记 owner=daemon。
   - **非协作层**（兜底，★ 2026-12-07 新增）：**不加载用户级扩展的运行时**不会登记——RPC 客户端、自带加载器的 Orca worker、subagent，以及崩溃后残留的登记；本机 pi-web 0.21.0（pid 79072，`~/.pi/agent/pi-web-run/79072.json`）在装了登记扩展并加门禁后**会**登记，但门禁失效或旧版本 pi-web 仍属此列。所以每次 `prompt()` 前比对会话文件 `(size, mtimeMs)` 指纹与 daemon 上次 flush 后记录值；**不一致 → resync**（abort → dispose → 按文件重新 open → 记录新指纹 → 卡片提示「已同步最新内容，请重新发送」），不自动重发、不无限拒绝。边界：只能发现「上次 flush 后被写过」，发现不了「对方开着但未写」，首次打开无基线只能放行。pi-web 自己的索引 `pi-web-session-index.json` 就是 `fp:{size,mtimeMs}` 指纹，做法已验证。
   - 浏览/回放：**永远允许**（只读）。
   - 飞书侧要对某 session 发消息（含分叉这种写操作）：无 owner / owner=daemon 自己 / owner 进程已死 → 接管；owner 非 daemon 且 pid 存活 → **拒绝并按 `app` 提示**（pi：「该会话正在终端运行，请先在终端 /exit 或切换会话」；其他：「该会话正被 <app>(pid) 使用」）。释放后飞书侧**下一条消息自动接管**，不排队、不自动重发；`fs.watch` 盯 `ownership.json` 只用于把「被占用」卡原地更新为「已释放，可以发送了」。`/steal` 强制接管**不进 P0**（§11-3 的答案）：强制接管要靠 TUI 扩展用 `input` 钩子拦截后续输入，脆且易误伤。
4. **会话索引后台化**：`fs.watch` 监听 sessions 目录树（防抖 2s；macOS 需 Node ≥19 的 recursive watch）+ 启动时全量一次，产出轻量 JSON 索引（id/cwd/name/mtime/`(size,mtimeMs)` 指纹/messageCount/首条摘要/`branchCount`/`compactionCount`——后两项在索引阶段解析条目时顺带统计，不额外读盘），`/resume`、项目列表、搜索全部查索引；**`/resume 关键词` 只搜索引字段（名称、首条摘要、项目路径）**，消息全文搜索不在 P0（索引里不放 `allMessagesText`，4.6MB 级会话库放大 10 倍不划算；P1 可做「打开会话后搜当前会话」）；点击具体会话时才 `SessionManager.open` 读全文。已知本机 pi-web 同时在 watch 同一棵树并维护 `~/.pi/agent/pi-web-session-index.json`（4.66MB）——**不读它的私有格式**（耦合风险），但可把它的指纹字段当交叉验证源。
5. **回放 = 游标分页，不是页码**：卡片按钮带 `{file, entryCursor, view}`，每页从 cursor 往后渲染至 ~28KB 预算（卡片上的「第 n 页」只是给用户的位置提示，翻页仍按 cursor）。视图三档：`chat`（默认：user/assistant 正文 + 工具调用折叠为单行，不含工具结果）/ `full`（工具结果展开，截断 600 字）/ `thinking`（chat + reasoning）。**横幅来源**：压缩点（`compaction`）、分支点（从树推导——有两个及以上子节点的节点，附 label 变更记录如 `feishu-fork`）、分支摘要（仅当存在 `branch_summary` 条目，即终端 `/tree` 带摘要的分叉；飞书侧 `{label}` 分叉不产生它，见 §4.6）、模型/思考切换。完整版用 pi 自带 `--export` 生成 HTML 发文件消息。
6. **分叉语义**：回放卡里每条 user 消息附「➕ 从这里继续」→ 确认卡（明示「你的下一条消息将取代这条」）→ 先走 §7.2.3 的 ownership 仲裁 + 指纹检测（navigateTree 会写文件）→ 活会话 `AgentSession.navigateTree(entryId, {label:"feishu-fork"})`（与终端 `/tree` 同路径，自动 abort 当前 run；不带 summarize，故无 branch_summary），未打开的会话 `open()` + 建会话后同样 navigateTree；用户的下一条消息成为该条的兄弟节点，旧分支保留在树里。最终卡上的「从这里重试」= 对最后一条 user 消息做同样操作。可选 `createBranchedSession` 生成全新文件（对齐 pi-web「New session from here」）。默认前者（同文件内分支，保留树）。
7. **流式输出**：CardKit `streaming_mode=true`，`message_update` 的 text_delta 聚合后按 **≥150ms 令牌桶**节流全量推 `markdown_1`（官方单卡 10 次/秒，100ms 贴着上限零余量）。**与回调的真实关系**（官方原话）：流式模式下**不能通过响应回调来更新卡片**，回调本身会送达——所以「停止」= 收到回调即 `abort()` → `streaming_mode=false` → 用 CardKit API 把卡片更新为终态；工具调用超过 10 分钟没有文本推送时流式模式会自动关闭，下一次推送前重新开启或改走全量更新。以 **`agent_settled`** 或 stop 为「结束」关流式并追加按钮行：「继续」（等价于用户发送「继续」，`followUp` 语义）、「查看完整过程」（切到回放 full 视图最后一页）、「从这里重试」（见 §7.2.6）；P1 加「导出 HTML」；已结束的卡不放「停止」（不用 `agent_end`，其后可能有重试/队列续跑）；最终权威文本取 `message_end`。**长回答**：累计正文接近 28KB 时停止推送，尾部加「内容较长，已截断 · 查看完整回复」按钮，跳到该会话回放最后一页（full 视图），不发第二张卡。降级链：CardKit → 静态卡 → 纯文本（suwenguang 三级降级）。
8. **鉴权**：配置 `ownerOpenId: ""` + `allowedOpenIds: []`（默认皆空=拒绝所有人，照 zxsctxx）；owner 绑定走 **CLI 侧 setup**：`pi-feishu setup` 在终端打印一次性 6 位码（10 分钟过期、按 open_id 错 5 次拒绝、全局错 20 次作废），用户在飞书里回码，daemon 把回码者写入 `ownerOpenId`——**不存在「启动时给 allowlist 首位用户发码」**（名单为空时无人可发，初稿自相矛盾）。**Provisioning 例外**：`ownerOpenId` 为空时，daemon 响应 `im.chat.access_event.bot.p2p_chat_entered_v1`（推引导卡）与 6 位码消息，其余照旧拒绝；绑定后非名单私聊回一条「未授权 + 你的 open_id」提示卡，群聊静默。卡片回调校验 `operator.open_id ∈ {ownerOpenId} ∪ allowedOpenIds`，owner-only 卡（trust、模型/思考、所有确认对话框）另校验 `=== ownerOpenId`；群聊（P2）默认 mention 才响应。
9. **配置与状态**：`~/.pi/agent/feishu/`（config.json：`ownerOpenId`/`allowedOpenIds`/`defaultCwd`/`excludeUserExtensions`/`maxLiveSessions`；bindings.json、ownership.json、session-index.json、`dedupe.log`、`bind-code.json`），全部原子写 + chmod 0600，与本仓库 db/ssh 插件的落盘约定一致。
10. **对外零监听**：不提供任何 HTTP 服务。P2 的网页应用若做，是独立的可选组件（反向隧道或内网），不改变主链路。终端扩展 ↔ daemon 的释放通知用 `fs.watch` 盯 `ownership.json`，只用来把「被占用」卡原地更新为「已释放」，不触发自动发送；不开本地 socket（Unix domain socket 也不算「对外」，但没必要）。
11. ★ **项目 trust（P0-D）**：`DefaultResourceLoader.reload({resolveProjectTrust})`：`trust.json` 命中 → true；否则向 owner 发飞书确认卡（带「记住」按钮 → 写 `trust.json`），超时/拒绝 → false。P1 #15 的项目选择器只列「已受信或已确认」的 cwd；绝不因飞书侧选了某个目录就静默加载其 `.pi/extensions`。
12. ★ **会话池上限**：每个活会话一套 ResourceLoader ⇒ 内建 MCP 扩展按实例在 `session_start` 连接（`mcp.json` 每个服务器一份子进程）、db 插件一份连接池。默认 `maxLiveSessions: 5`，空闲 30 分钟 `dispose()`（触发 `session_shutdown` 释放 MCP）；`/forget`、`/switch` 先 `abort()` 再 dispose；超出上限时 LRU 驱逐并卡片告知。

### 7.3 目录规划（新增 `packages/feishu`）

```
packages/feishu/
├── package.json            # name @nsyan/feishu, pi.extensions→index.ts, bin pi-feishu；dependencies 钉死 @earendil-works/pi-coding-agent 精确版本（daemon 无宿主可 peer 解析，与 db/ssh 的 peerDependencies:"*" 形态不同）
├── index.ts                # 扩展入口（TUI 内：/feishu 状态、owner 登记——仅 ctx.mode === "tui" 时、完成通知）
├── bin/pi-feishu.mjs       # daemon CLI: setup/start/stop/status/logs/doctor
├── src/
│   ├── runtime.ts          # daemon 装配与生命周期（ssh 包已有同款收敛模式）
│   ├── core/               # ★ 零 Pi 运行时依赖（AGENTS.md 边界）
│   │   ├── replay.ts       # 已投影的纯 JSON entries→markdown 块（本设计的可测核心）；projection 由 pi/ 层用 SDK 的 buildSessionProjection 算好再传入，core 不重实现 context_edit 语义（防与 SDK 漂移）
│   │   ├── paging.ts       # 字节预算游标分页
│   │   ├── policy.ts       # ownerOpenId/allowlist/操作校验/绑定码状态机（zxsctxx 语义）
│   │   ├── session-index.ts# 索引结构、增删改、搜索（纯数据）
│   │   ├── state-store.ts  # 原子写 + 0600 + 备份
│   │   └── config.ts
│   ├── pi/
│   │   ├── session-host.ts # AgentSession 池（key→session）、prompt/steer/abort、事件→流
│   │   ├── ownership.ts    # 仲裁读写
│   │   ├── sdk.ts          # createAgentSessionServices 共享 ModelRuntime/Settings；ResourceLoader 装配（agentDir=~/.pi/agent，extensionFactories=[mcp,codemode,tool_search]，resolveProjectTrust）
│   │   ├── ui-context.ts    # ExtensionUIContext 宿主：select/confirm/input/notify → 飞书卡片；bindExtensions({uiContext, mode:"rpc"})
│   │   ├── fingerprint.ts   # 会话文件 (size,mtimeMs) 指纹，prompt 前非协作写入检测 + 不一致时 resync
│   │   └── export.ts       # 只包装 `pi --export` 子进程（import.meta.resolve 定位包内 dist/bundle/cli.js）
│   ├── feishu/
│   │   ├── client.ts       # Lark Client + WSClient（事件+回调单连接复用）
│   │   ├── inbound.ts      # im.message.receive_v1 解析、命令路由
│   │   ├── dedupe.ts       # event_id / message_id 去重（dedupe.log 落盘，TTL ≥ 6h）
│   │   ├── outbound.ts     # 发送/回复（uuid 幂等）、附件上下行
│   │   └── stream.ts       # CardKit 流式节流器（10/s 预算、28KB 截断→回放）
│   └── cards/              # 纯函数卡片构建（列表/回放/设置/确认）
└── test/                   # 对齐 db/ssh：tsx --test
    ├── replay.test.ts      # 手工合成的 JSONL fixture（分叉/压缩/context_edit 三形状）；不用真实会话「脱敏拷贝」——会话含真实代码与对话，脱敏不可靠
    ├── paging.test.ts
    ├── policy.test.ts
    ├── ownership.test.ts   # 登记门禁、指纹 resync、释放后下一条接管
    ├── ui-context.test.ts  # 超时/仅 owner/幂等/挂起期消息归属
    ├── dedupe.test.ts        # 含「重启后同 event_id 不二次 prompt」
    └── index.test.ts
```

## 8. 数据流（核心场景）

**飞书继续对话**：`im.message.receive_v1` → **3s 内 ack**（校验 + 查 binding，重活异步）→ 去重（dedupe.log）→ policy 校验 open_id → ownership 仲裁（协作层 + ★ 指纹比对；不一致走 P0-C 的 resync 并提示重发；无 owner/无外部写入则 open + `createAgentSessionFromServices` + `bindExtensions({uiContext, mode:"rpc"})`，daemon 登记 owner=daemon）→ `session.prompt(text, {streamingBehavior:"followUp"})` → `message_update` 节流推 CardKit → 工具调用若触发扩展 `ctx.ui.confirm/select`（如 db 写库、ssh 部署）→ **UI 宿主发确认卡（仅 owner 可答，10 分钟超时）→ 点选后 resolve** → `agent_settled` 关流式、追加操作按钮 → 记录新指纹 → leaf 前进（SDK 自动落盘）。

**浏览历史**：卡片回调「查看」→ 3s 内返回第一页（索引+open 都在百毫秒内）→ 「下一页/展开工具/看原始」回调原地更新。

**分叉**：回放页点「从这里继续」→ 确认卡（「下一条消息将取代这条」）→ ownership 仲裁 + 指纹检测（同上）→ `navigateTree(entryId, {label})` → 绑定切到该会话 → 用户下一条消息成为该条的兄弟节点。

**终端冲突**：终端 pi 开着该会话（owner=tui 且 pid 存活）→ 飞书侧发消息被拒 + 卡片提示「请在终端 /exit 或切换会话」→ `ownership.json` 变化时该卡原地更新为「已释放」→ 飞书侧**下一条消息**自动接管（不排队、不自动重发）。不登记的运行时写过文件 → `prompt()` 前指纹比对发现 → resync 并提示重发。

## 9. 风险与对策

| 风险 | 对策 |
|---|---|
| 双运行时同写一会话静默分叉（两个 leaf、上下文过期、重载后 leaf 归最后写入者） | ownership 仲裁 + 终端扩展登记（本设计核心新增）+ 指纹 resync |
| 飞书 3s 回调超时 | 回调内只做「校验+取数据+返回卡片」，一切重活异步；索引常驻内存 |
| 流式中用户点按钮 | 官方限制：流式期间不能通过响应回调更新卡片（回调会送达）——「停止」= 回调即 abort → 关流式 → CardKit API 更新卡片；其余按钮流式期间不下发 |
| daemon 崩溃丢绑定 | 状态文件原子写 + 启动时校验 session 文件存在性，失效绑定给出恢复卡片 |
| 卡片 30KB/200 组件超限 | 渲染前预算检查（`paginate` 已按 8KB/元素保守切分）；流式回答 28KB 截断并引导到回放（§7.2.7） |
| 敏感权限最小化 | 默认不申请 `im:message.group_msg`；可用范围设为仅自己 |
| pi 无权限系统（larkway 已明示） | README 明示：飞书侧=完全信任；危险命令审批（P1）作为可选 policy gate |
| ★ 扩展 UI 静默被拒（默认 noOpUIContext） | P0-A UI 宿主；启动自检：bindExtensions 后断言 `hasUI()===true`，否则拒绝启动 |
| ★ SDK 会话缺 MCP/codemode | P0-B 三个 factory；启动自检：active tools 含 `mcp__*`/`codemode`（若 `mcp.json`/`defaultTools` 要求） |
| ★ pi 版本漂移（用户 npx 升级、daemon 钉死） | 精确钉版 + 启动比对会话头版本 vs `CURRENT_SESSION_VERSION`，不匹配拒绝打开（只读解析也可能失败）+ 卡片提示升级 daemon |
| ★ 非协作写入者（RPC 客户端、Orca worker、未装/旧版登记扩展的 pi-web） | `prompt()` 前 `(size,mtimeMs)` 指纹比对 → 不一致 resync（§7.2.3、P0-C） |
| ★ daemon 自己 / pi-web 被登记扩展反向锁死 | 登记门禁 `ctx.mode === "tui"` + 登记项带 `mode/app`（§7.2.3） |
| ★ 用户级 TUI 向扩展在 daemon 会话里加载 | `excludeUserExtensions` 配置 + README 提示按 `ctx.mode`/`hasUI` 退化（P0-D） |
| ★ 未受信 cwd 静默少加载资源 | P0-D trust 卡；项目选择器只列受信/已确认 cwd |
| ★ 池化导致 MCP/连接池翻倍 | `maxLiveSessions` + 空闲 dispose（§7.2.12） |
| ★ 扩展崩溃带走飞书 WS | 已接受的取舍（§7.2.1 ③）；launchd/systemd 拉起 + 事件重推兜底 |

## 10. 验证计划（对齐 AGENTS.md「声称已验证必须可复现」）

1. **单测**（`pnpm --filter @nsyan/feishu test`）：replay/paging/policy/dedupe/index 全矩阵；fixture 为**手工合成**的 JSONL（分叉、压缩、context_edit 三形状），不用真实会话脱敏拷贝（含真实代码与对话，脱敏不可靠）。
2. **daemon 本地验证**：fake feishu client（录制事件/回调 JSON）跑通收消息→流式→落盘全链路，用 tsx 直接驱动本地源码（不用已安装的旧包）。
3. **真机联调**：自建飞书应用（手工建，P0 不扫码）；手机端收发、回放翻页、分叉、重启恢复。
4. **只读回归**：`probe.mjs` 式 mtime 断言进 CI（原脚本 `/tmp/probe.mjs` 仍在，收编后按 §4.2 改写：open + getTree + buildSessionProjection 后 mtime/size 不变），防止未来某次改动让回放变写入。
5. ★ **SDK 装配探针进 CI**（tsx 直接驱动本地源码，按 AGENTS.md 规矩）：① 默认 `DefaultResourceLoader` 下 `mcpServers={}` 且无 `mcp__*` 工具 → 加三个 factory 后出现；② `bindExtensions({})` 后 `hasUI()===false`、`ctx.ui.confirm()===false`、`mode==="print"` → 换 P0-A 宿主后 `hasUI()===true` 且 confirm 能被飞书卡片 resolve；③ `prompt()` streaming 中不传 `streamingBehavior` 必 throw；④ pi 包 `exports` 仍只有 `.`/`./rpc-entry`（前提变了要重审 §4.9）。
6. ★ **调研脚本收编**：`/tmp/replay/*.mjs`、`/tmp/scan.mjs`、`/tmp/probe.mjs` 与 12-07 评审探针（`/tmp/probe-feishu-review.mjs`、`probe2.mjs`、`probe-mtime.mjs`）迁入 `docs/research/scripts/feishu/`，README 写明运行方式。
7. ★ **二次复核新增用例**：① policy：`ownerOpenId` 为空时 6 位码可入、其余拒绝；绑定后非名单私聊回提示卡、群聊静默；owner-only 卡对 `allowedOpenIds` 成员拒绝；② 登记扩展：`ctx.mode` 为 `rpc`/`json`/`print` 时不写 ownership.json；③ ownership：指纹不一致 → resync 后指纹更新且不自动重发；④ dedupe：重启后同一 event_id 不二次 prompt（矩阵覆盖 TTL 内/外）；⑤ ui-context：confirm 超时 resolve false、select/input 超时 resolve undefined、非 owner 点击被拒、重复点击幂等、input 挂起期文本消息作答；⑥ replay：从树推导分支点、label 横幅、无 branch_summary 的飞书分叉不渲染摘要横幅；⑦ paging：28KB 截断按钮的 cursor 指向回放最后一页。

## 11. 开放问题（开工前需你拍板）

1. **包名**：`@nsyan/feishu`？（与 db/ssh 并列；版本从 0.1.0 起，按 AGENTS.md 0.x patch+1 规则）。★ 落地时要把 `packages/feishu` 加进 AGENTS.md「版本号与发布」的适用范围（现只写了 db 与 ssh），README「当前版本」行同步；另：db/ssh 的 devDependencies 仍是 `^0.85.1`，运行时已 1.8.0，顺手对齐。
2. **群聊要不要进 P1**（默认建议 P2，权限敏感）
3. **终端↔飞书交还的具体 UX**：~~「拒绝 + /steal」还是「自动让位」？~~ → **评审建议（已采纳进 §7.2.3）：「拒绝 + 提示终端释放」，`/steal` 不进 P0**。
4. **P2 网页工作台**：反向嵌入 pi-web 前端 vs 纯自研 H5。★ 不必等网络调研：pi-web 0.21.0 已装在本机 `~/.npm/_npx/2453649666e7772c/node_modules/@agegr/pi-web`（Next 应用，agent 侧 in-process SDK + 自建 uiContext，`.next/server/chunks/6429.js`），其前端与 UI 宿主实现可直接本地审读。
5. 是否需要 `/share` 式外传（gist/radius）——默认不做，导出 HTML 发文件即可。

## 12. 附：主要来源

- Pi SDK/会话/扩展/RPC：`@earendil-works/pi-coding-agent@1.8.0`（12-07 复核版；初稿 1.7.0）本机 `docs/{sdk,session-format,message-types,extensions,security,rpc-extension-ui,rpc,rpc-commands,sessions,cli}.md`、`dist/core/{session-manager,agent-session,sdk,resource-loader}.d.ts`、`dist/core/extensions/runner.js`、`dist/core/agent-session.js`、`package.json` exports
- in-process 宿主先例：`@agegr/pi-web@0.21.0`（`bin/pi-web.js`、`.next/server/chunks/6429.js`、`package.json:54` 钉死 1.8.0）；suwenguang `src/adapters/pi/feishu-ui-context.ts`、`PiConversationRuntime.ts:1331`
- 本机运行态：`~/.pi/agent/pi-web-run/79072.json`（pi-web 运行中）、`~/.pi/agent/pi-web-session-index.json`、`~/.pi/agent/trust.json`、`~/.pi/agent/settings.json`、`~/.pi/agent/extensions/*`
- 飞书官方：处理事件、使用长连接接收回调、卡片回传交互回调、处理卡片回调、流式更新卡片、创建卡片实体、发送/回复消息、消息 FAQ、获取消息中的资源文件、网页应用概述（open.feishu.cn；**URL 未归档**，见 §5 头注）
- 插件源码：npm tarball 解包审计（包名/版本见 §3.1）
- 本机基准：`/tmp/replay/{final,e2e,ctxedit,forkcmp,order,perf,listbench}.mjs`、`/tmp/scan.mjs`、`/tmp/probe.mjs`（12-07 评审探针 `/tmp/probe-feishu-review.mjs`、`probe2.mjs`、`probe-mtime.mjs`）——**均为 `/tmp` 临时产物，开工第一步迁入 `docs/research/scripts/feishu/`**（§10-6），实现期将核心逻辑收编进 `packages/feishu/src/core/` 并补测试
