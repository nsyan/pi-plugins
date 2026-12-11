# @nsyan/feishu

> 在飞书里驱动 [pi](https://github.com/earendilofficial/pi) coding agent：单聊对话、只读回放、分叉、卡片三态（处理中/排队中/已完成）。

装完插件后，**在 pi 会话里敲 `/feishu` 就能走完整个绑定流程**——向导会画二维码、把链接显示成可点超链接、并自动打开浏览器。不需要背命令，也不需要开另一个终端。

---

## 目录

- [安装](#安装)
- [绑定（三步，全程在 pi 会话里）](#绑定三步全程在-pi-会话里)
  - [第 ① 步：飞书应用凭据](#第--步飞书应用凭据)
  - [第 ② 步：启动常驻服务](#第--步启动常驻服务)
  - [第 ③ 步：绑定 owner](#第--步绑定-owner)
- [在飞书里怎么用](#在飞书里怎么用)
- [加白同事](#加白同事)
- [终端与飞书的冲突仲裁](#终端与飞书的冲突仲裁)
- [命令行（无 pi 环境时）](#命令行无-pi-环境时)
- [配置与状态文件](#配置与状态文件)
- [故障排查](#故障排查)
- [安全模型](#安全模型)
- [开发](#开发)

---

## 安装

```bash
pi install npm:@nsyan/feishu
```

前置条件：

| 项 | 要求 |
|---|---|
| Node | ≥ 20 |
| pi | ≥ 1.8.0（daemon 依赖该版本的 SDK 契约） |
| 飞书 | 一个**你自己**的飞书账号（要扫码建应用，不能共用别人的 App Secret） |
| 机器 | daemon 与 pi 必须在**同一台机器、同一个用户**下（daemon 要读 `~/.pi/agent/sessions`） |

> ⚠️ 插件装完**不会**自动启动常驻服务。收飞书消息靠一个独立 daemon 进程，由向导的第 ② 步拉起。

---

## 绑定（三步，全程在 pi 会话里）

在任意 pi 会话里：

```
/feishu
```

向导会自己判断从哪一步继续——中断了再敲一次即可，已完成的部分会跳过。

```
/feishu status    只看状态，不进向导
/feishu start     直接启后台服务
/feishu stop      停掉
/feishu logs      看最近日志
/feishu release   释放本会话的所有权（见「冲突仲裁」）
```

### 第 ① 步：飞书应用凭据

向导给两个选项：

**A. 扫码创建新应用（推荐）**

选它之后终端会：

1. 画出二维码（半块字符，任何等宽字体都能扫）；
2. 把确认链接显示成 OSC 8 超链接（终端支持时可点击）；
3. **自动打开浏览器**到同一个确认页（打不开的环境会退化成「请手动点上面的链接」）。

用飞书 App 扫码（或浏览器里点确认）→ 应用自动创建，权限/事件/卡片回调一次配好：

| 类型 | 内容 |
|---|---|
| 应用能力 | 机器人 |
| 权限（tenant） | `im:message:send_as_bot`、`im:message.p2p_msg:readonly`、`im:chat:readonly` |
| 事件 | `im.message.receive_v1` |
| 卡片回调 | `card.action.trigger` |

扫码人会被问一句「扫码人就是你？设为唯一 owner？」——确认即完成 owner 绑定，可以直接跳到第 ② 步。

**B. 手填已有应用**

自己填 App ID（`cli_` 开头）和 App Secret。Secret 只写进本地 `0600` 文件，不回显、不进对话记录。

已有应用权限不全时，补授权：

```bash
node <包目录>/scripts/grant-scopes.mjs
```

### 第 ② 步：启动常驻服务

向导会后台拉起 daemon 并告诉你 pid 与日志路径。

- 没跑起来就绑不了（绑定码要靠它校验），所以这里只能「现在启动」或「稍后再说」。
- 「稍后再说」会退出向导，下次 `/feishu` 从这一步继续。

### 第 ③ 步：绑定 owner

向导在终端打印一个 **一次性 6 位码**（形如 `384 102`），并在输入框上方常驻显示：

```
在飞书里私聊机器人，把下面这 6 位数字发给它，你就成为 owner。

        384 102

有效期还剩 9 分 42 秒（过期选「重新生成」）。
绑定成功前机器人只认这 6 位数字，发别的内容不会响应。
```

然后：

1. 打开飞书，找到你的机器人（向导里可选「打开机器人会话」，会显示深链二维码 + 可点链接 + 自动开浏览器）；
2. **只发这 6 个数字**；
3. 回 pi 会话选「我已在飞书发送，去确认」——向导每 2 秒轮询一次，最多等 3 分钟，绑上就自动继续。

码的限制（`config.json` 的 `bindCode` 可调）：

| 项 | 默认 |
|---|---|
| 有效期 | 10 分钟 |
| 同一 open_id 错几次锁人 | 5 |
| 全局错几次该码作废 | 20 |

**一次只有一个有效码**，重新生成会作废旧码。

绑定成功后向导显示完成面板：App、owner、默认项目、daemon 状态，以及常用命令清单。

---

## 在飞书里怎么用

**一个飞书单聊 = 一个 Pi 会话**。直接发文字就是对话：处理中卡（可停止）流式推进，跑完后**回答作为一条普通消息发出**（完整 markdown 渲染、带头像靠左），处理中卡就地瘦身为操作卡（生成标题 / 历史 / 解除，标题就是会话标题）；排队中的消息各自一张卡（可清空）。卡片是飞书 Card JSON **2.0**（需客户端 ≥7.20），整卡 patch 刷新，不开 `streaming_mode`。

| 命令 | 作用 |
|---|---|
| `/new [路径]` | 新建会话并绑定到这个单聊（不带路径用配置的默认项目） |
| `/sessions [关键词]` | **纯会话列表**：跨项目，按会话时间倒序，**单行紧凑**（标题 + 时间同一行，跨项目时带项目名）、**5 条/页**；卡顶有搜索框（也可直接 `/sessions 关键词`），**只搜会话名 / 首条消息**（多词 AND，支持 `@name` `@first`；不搜项目路径、不含对话全文）。每次进入都重扫索引，外部（pi-web/终端）改名后标题立即是最新 |
| `/project [关键词]` | **纯项目列表**：按项目内最新一条会话的时间倒序，5 条/页；卡顶搜索框**只搜项目名 / 完整路径**（不拿组内会话名凑命中）。点项目 → 该项目的会话列表（同一张卡带搜索框，搜索范围就是该项目）；「返回项目」带回项目关键词 |
| `/sessions all` | **已删除**：`/sessions` 默认就是跨项目最新会话，`all` 与默认态完全等价；现在 `/sessions all` 会按关键词搜「all」 |
| `/switch 名称` | 按名字切换绑定的会话（支持部分匹配；列表里也能直接点行） |
| `/rename 名称` | 手动改会话名（写入会话文件，列表标题立即生效）；`/rename` 不带名称则**自动生成标题**（pi-web「生成标题」同款：读会话内容让当前模型起名）；完成卡上的「生成标题」按钮也是自动生成 |
| `/model` | 切模型 |
| `/replay` | 看当前会话的历史（只读）：只显示提问 / 回答（各自带 👤/🤖 小图标），不含思考与过程调用，也不带统计行；卡片标题就是会话标题；**微信式气泡布局**（自己的提问右侧蓝底，Pi 回答左侧通栏，超长页退回平铺）；**默认打开就是最新一页**，每页约一屏（10 条）；「上一页」在卡片顶部、「下一页」在底部；底部还有「返回列表」和「切换绑定」（所有会话都能一键切过去，占用中自动强制接管） |
| `/stop` | 停止当前生成 |
| `/unbind` | 解除绑定（`/sessions` 可再打开） |
| `/help` | **命令清单**（纯文字） |
| `/home` | **首页**：当前会话状态 + 两行动作（新建会话 / 项目列表 / 生成标题 / 解除绑定）+ 最近 5 个项目 |

**命令名就是动作**：`sessions` 出会话、`project` 出项目、`replay` 只读回放、`unbind` 解除绑定、`home` 回首页。**会话与项目是两条命令、两层搜索**：`/sessions` 不弹项目、`/project` 不搜会话内容——搜索各管自己那一层（历史事故：`/sessions 关键词` 把词丢在项目列表页，什么都没搜出来）。

**只有「斜杠 + 英文单词」一种写法，没有任何别名**（`/菜单` `/项目` `/resume` `/menu` 全部报未知命令）——中文别名依赖分词、旧英文名让「命令名 = 动作」失效，留兜底只会让人猜。改名就改彻底，看 `/help` 就是唯一答案。

`/help` 与 `/home` 是两件事：前者是命令说明书（纯文字），后者是**首页**（状态 + 快捷入口 + 最近项目，可直接点进去）。

输入框左侧的机器人原生菜单（`pnpm --filter @nsyan/feishu bot-menu` 配置一次）把 `/project` `/new` `/sessions` `/replay` `/stop` 钉在聊天里（顺序按使用频率：项目在最前，原生菜单上限 5 项，`/model` 让位：仍可手打，新建会话卡上也有「切换模型」），手机/PC 都是原生控件。

绑定关系存在 `~/.pi/agent/feishu/bindings.json`，daemon 重启后自动恢复。

**手机接管（电脑上跑着 → 人走了 → 手机接着聊）**：同一个会话文件被终端 pi / pi-web 打开时，飞书侧发消息会给一张卡，带 **「接管并发送」**——点一下就把会话强制拿到飞书这边，暂存的那句话自动发出。接管后那边上下文会失步，但会话文件是同一份，不影响继续聊。

**实时镜像（电脑上跑着 → 飞书同步看）**：绑定的会话被终端 pi / pi-web 写入时，daemon 自动把最新一页（微信式气泡）推成一张「直播卡」，持续 patch 同一张卡；状态实时显示「外部输出中… / 已更新 HH:MM」。只读不抢写入，发消息即接管；飞书自己生成时镜像自动让位给原生处理中卡。轮询 + 指纹双重排除自激，自己的写入不会触发镜像。

**看哪个会话就绑哪个**：所有回放卡底部都有「切换绑定」，一键切过去（已在看当前绑定会话时不重复给）；目标会话被终端 pi / pi-web 占用中也没关系，点击即强制接管（一个会话文件同一时刻只有一个活跃写者，切换 = 换写者，那边下次写入前会自动重读文件）。占用登记超过 30 分钟没动静自动视为释放，不拦路。

**回答太长会被截断**（单卡 28KB 预算），卡上会出现「查看完整回复」按钮跳到历史页。

**回放只显示「提问 + 回答」两种内容**：思考过程、思考强度横幅、模型切换/标签/压缩这些会话内部条目，以及工具调用、工具参数、工具结果、统计行（消息数/工具数/耗时）**一律不显示**。用户发的图片会真正显示出来（上传到飞书换 image_key，同一张图只传一次，失败时降级成「[图片上传失败]」而不是让整页发不出去）。

**点按钮不用往下滑**：翻页 / 进入项目 / 返回项目 / 回放翻页与切视图都是 **patch 原来那张卡**（飞书没有「滚到底部」的 API，发新消息必然落在一屏之外）。patch 失败时自动退回发新消息。

**卡片的两条硬限制**已经做了降级：单卡 ≤200 组件、≤5 个 markdown 表格。回放分页按字节预算打包，超出表格配额的表格自动降级成纯文本行；发卡真失败时会把错误原因回给你，不再「点了没反应」。

**危险操作的确认框会推到飞书**：db 写库、ssh 部署这类操作触发 `ctx.ui.confirm` 时，你会收到一张确认卡，**只有 owner 能点**，10 分钟不点按取消处理。

---

## 加白同事

默认只有 owner 能用。想让同事也发消息：

1. 让同事先私聊机器人——会收到一张「未授权」卡，卡上带着他自己的 `open_id`；
2. 你把这串加进 `~/.pi/agent/feishu/config.json`：

```json
"allowedOpenIds": ["ou_xxxxxxxxxxxxxxxx"]
```

3. 重启 daemon 生效：`/feishu stop` 然后 `/feishu start`（daemon 没有配置热重载）。

加白只给「发消息 / 回放」权限。**trust 卡、模型卡、所有确认对话框仍然只响应 owner**。

---

## 终端与飞书的冲突仲裁

同一个会话文件不能两个运行时同时写，所以默认是「一个会话只有一个写入者」：

- 终端 pi / pi-web 正开着某会话时，飞书侧发消息会先给一张卡：说明**谁**占着、**怎么**释放，并给两个出口——
  - **只读查看**：回放是纯只读的，被占用时照样能看历史；
  - **接管并发送**：把会话强制拿到飞书这边，暂存的那句话自动发出。**这就是「电脑上跑着、人走了、手机接着聊」的路径**；
- 终端退出后，飞书侧**下一条消息自动接管**；
- 终端里敲 `/feishu release` 可手动释放本会话所有权。

「被动检查」（打开列表、刷新状态）不带 `force`，所以仍能看到「被谁占着」；只有你**主动点接管 / 发消息**才会强制拿过来。

非协作式写入（RPC 客户端、其他加载器）靠**指纹比对**兜底：`prompt()` 前发现文件被外部改过，会按文件重开（`resync`）然后**继续处理这条消息**，不再让你重发一遍——这是手机接管的第一条消息，丢一次就等于接管不可用。

---

## 命令行（无 pi 环境时）

不想开 pi 的场合（服务器、CI、launchd/systemd 托管）用等价的终端命令。它和向导读写同一份文件，可以交替使用。

```bash
# 装了 npm 包时（bin 已进 PATH）
pi-feishu setup            # 录凭据 → 打印绑定码
pi-feishu bind             # 只重发绑定码（码过期时）
pi-feishu start --detach   # 后台起 daemon
pi-feishu status
pi-feishu logs -n 100
pi-feishu doctor           # 自检
pi-feishu stop
pi-feishu restart
pi-feishu register-app     # 扫码建应用（终端二维码）
pi-feishu grant-scopes     # 增量授权

# 从仓库本地跑
node packages/feishu/bin/pi-feishu.mjs setup
```

`pi-feishu doctor` 会逐项检查：凭据文件 0600、config 合法、TS 运行时可用、pi 包 ≥1.8.0、凭据可连（`bot/v3/info`）、会话索引可扫、Node ≥20。

---

## 更新后谁需要重载

`pi install` 只换磁盘上的代码，**已经在跑的东西不会自己换**：

| 部分 | 需要做什么 | 能否自动 |
|---|---|---|
| **daemon（常驻服务）** | 重启 | ✅ **自动**：`scripts/release.py` 装完会重启（launchd/systemd 已注册时走服务重启，否则调用 `pi-feishu restart`），并轮询到 `ws=connected` |
| **扩展（pi 进程内的 `/feishu`、面板）** | reload | ❌ 不能自动：`pi` 没有 reload 子命令，`reload()` 只在**命令上下文**可用，pi-web 也没暴露可 HTTP 调用的 reload 路由。可选：`/reload`、`/feishu reload`（等价，且会提示），或**新开一个会话**（新会话本来就用新版） |

## 常驻服务怎么起（不用每次手动）

daemon 是**独立常驻进程**（收飞书消息靠它），插件只自动加载「扩展」那一半。三种方式，任选：

| 方式 | 命令 | 效果 |
|---|---|---|
| **自动拉起**（默认开） | 无（pi 启动时自动） | 打开 pi 会话时若发现 daemon 没跑就自动启动；关掉：`config.json` 里 `"autoStartDaemon": false` 或环境变量 `FEISHU_NO_AUTOSTART=1` |
| **注册系统服务**（推荐，一次就好） | `pi-feishu service install` | launchd(macOS)/systemd(Linux) 托管：**开机自启 + 崩溃自动重启**；`status` 查看、`uninstall` 取消 |
| 手动 | `pi-feishu start --detach` | 临时起一次，重启机器后没了 |

```bash
pi-feishu service status      # 已注册并运行？
pi-feishu service install     # 注册（会写 ~/Library/LaunchAgents/ 或 ~/.config/systemd/user/）
```

## 配置与状态文件

全部在 `~/.pi/agent/feishu/`（可用 `FEISHU_CONFIG_DIR` 覆盖；CLI、向导、daemon 现在读同一个开关），原子写 + `chmod 0600`：

| 文件 | 内容 |
|---|---|
| `credentials.json` | App ID / Secret（**永不回显**） |
| `config.json` | `ownerOpenId`、`ownerChatId`、`allowedOpenIds`、`defaultCwd`、`excludeUserExtensions`、`maxLiveSessions`、`idleDisposeMinutes`、`dialogTimeoutMs`、`bindCode` |
| `bind-code.json` | 当前一次性绑定码 + 过期时间 + 失败计数 |
| `bindings.json` | 飞书 chat ↔ Pi 会话绑定 |
| `ownership.json` | 会话所有权登记（终端/daemon/pi-web） |
| `status.json` | daemon 心跳（pid、`wsReady`、`wsState`、`wsReconnectAttempts`、`ownerBound`、`lastSeenAt`） |
| `daemon.pid` | daemon 进程号（前台模式也会写，`/feishu status` 与 `stop` 靠它） |
| `daemon.lock` | 单实例锁：已有 daemon 在跑时，新起的那个会直接退出 |
| `daemon.log` | 运行日志 |
| `dedupe.log` | 事件去重（覆盖飞书 6 小时重推窗口） |

环境变量（CLI / 向导 / daemon 共用同一套）：

| 变量 | 作用 |
|---|---|
| `FEISHU_CONFIG_DIR` | 覆盖配置目录（默认 `~/.pi/agent/feishu`）；多实例/测试/自定义路径都靠它 |
| `FEISHU_DOMAIN` | `lark` = 走国际版（larksuite.com）；缺省飞书 |
| `FEISHU_LOG_FILE` | daemon 日志落盘路径（`pi-feishu start` 会自己设成 `daemon.log`） |

`config.json` 常用项：

```json
{
  "defaultCwd": "/path/to/project",
  "allowedOpenIds": ["ou_xxx"],
  "maxLiveSessions": 5,
  "idleDisposeMinutes": 30,
  "dialogTimeoutMs": 600000,
  "bindCode": { "ttlMinutes": 10, "maxAttemptsPerUser": 5, "maxAttemptsGlobal": 20 }
}
```

---

## 故障排查

| 现象 | 原因与处理 |
|---|---|
| `/feishu` 没反应 | 插件没装到本会话：`pi list` 确认有 `@nsyan/feishu`，或 `/reload` |
| 二维码扫不出来 | 终端字体不是等宽、或窗口太窄把点阵折行了。改用向导里的链接（浏览器会打开同一个确认页） |
| 浏览器没自动打开 | 无 GUI 环境（Linux 无 `DISPLAY`）属预期，手动点链接即可 |
| 发码没反应 | ① daemon 没跑（`/feishu status`）② 码过期（`/feishu` 选「重新生成」）③ 发错会话（要私聊，不能群聊） |
| `bind-code.json` 里的码对不上 | 重跑 `/feishu` 或 `pi-feishu bind` 会覆盖；一次只有一个有效码 |
| 启动报 `Cannot find module 'tsx'` | `tsx` 已挪进 `dependencies`；若仍报错说明装的是旧版，`pi update --extensions` |
| `doctor` 说 pi 版本不够 | 需要 ≥1.8.0：`pi update` |
| daemon 状态「未知（pid 被复用）」 | `daemon.pid` 指向的进程不是 daemon。`/feishu stop` 后重启，或直接删 `daemon.pid` 再 start |
| 同事发消息没回 | 没加白（`allowedOpenIds`），或加了没重启 daemon |
| 群里发消息没反应 | 群聊默认不响应（P2）。只在单聊可用 |

日志优先看：

```bash
/feishu logs          # 最近 60 行
pi-feishu logs -n 200
```

---

## 安全模型

- **飞书侧 = 完全信任**。pi 没有权限系统，通过飞书发来的消息等价于你在终端里输入。能发消息的人能让 agent 读写你机器上的文件、执行命令。
- **凭据不出本机**：App Secret 只写 `~/.pi/agent/feishu/credentials.json`（0600），不进对话上下文、不回显、不打日志。
- **owner 唯一**：绑定码只能在终端生成，只认第一个回码的人；绑定后卡片操作校验 `open_id ∈ {owner} ∪ allowlist`，owner-only 卡（trust/模型/确认框）另校验 `=== owner`。
- **两者皆空 = 拒绝所有人**（含卡片回调），唯一例外是 provisioning 期的 6 位码。
- **对外零监听**：不提供任何 HTTP 服务，只出站连飞书 WS。
- **终端专用扩展**：daemon 会话以 `mode:"rpc"` 装配，TUI 向扩展（调 `ctx.ui.setTitle` / `onTerminalInput` 的）可能不兼容，用 `excludeUserExtensions` 排除。

---

## 开发

```bash
pnpm --filter @nsyan/feishu test        # 159 项
pnpm --filter @nsyan/feishu typecheck

# 单文件
npx tsx --test "test/wizard.test.ts"

# 直接驱动本地源码（不经已安装的包）
npx tsx -e 'import { snapshot } from "./src/setup/wizard.ts"; console.log(snapshot())'
```

目录结构：

```
packages/feishu/
├── index.ts                 # 扩展入口：/feishu 命令、owner 登记
├── bin/pi-feishu.mjs        # 终端 CLI（与向导等价）
├── src/
│   ├── core/                # 纯逻辑，零 pi 运行时依赖
│   │   ├── setup.ts         #   向导状态机 / 清单 / 绑定码展示
│   │   ├── credentials.ts   #   凭据 0600 读写
│   │   ├── daemon-state.ts  #   pid + 心跳判活（不联网）
│   │   ├── qr.ts            #   URL → 半块字符二维码
│   │   ├── policy.ts        #   owner/allowlist/绑定码状态机
│   │   └── ...
│   ├── setup/               # 向导的 I/O 边界
│   │   ├── wizard.ts        #   三段式流程
│   │   ├── register-app.ts  #   扫码建应用（SDK registerApp）
│   │   ├── daemon-control.ts#   启停 daemon
│   │   └── browser.ts       #   跨平台开浏览器
│   ├── ui/render.ts         # OSC 8 超链接 / CJK 宽度 / 面板排版
│   ├── cards/               # 飞书卡片 JSON 构建
│   ├── feishu/              # transport + inbound 解析
│   ├── pi/                  # SDK 装配、会话宿主、所有权
│   ├── runtime.ts           # daemon 编排
│   └── daemon.ts            # daemon 进程入口
└── test/
```

**验证纪律**（见仓库 AGENTS.md）：会话里的 `/feishu` 跑的是**已安装的包**，不是你刚改的源码。改完要验证只能走两条路——用 `tsx` 直接驱动 `src/`，或发版 → 重装 → `/reload`。

---

## 许可

[MIT](../../LICENSE)
