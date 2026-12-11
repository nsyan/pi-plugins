# 更新记录

本仓库遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

> 暂无未发布改动。

## [ssh 0.1.103] - 2026-12-11

### Changed（packages/ssh）—— 保存主机的四连弹收敛为一个弹框（用户实测反馈）

- 砍掉「保存主机」开场确认：密码输入框本身就是同意门禁（提交 = 同意保存），主机信息并入输入框标题（`登录密码 root@host——当前界面不能掩码…`），防钓鱼上下文不丢
- 砍掉「未知主机密钥」TOFU 确认框：首次连接指纹自动记录、随结果文本展示；真正的防护是指纹钉扎——密钥变化仍硬错，必须显式 acceptNewHostKey 才能重录；原来框里那句写给 AI 的补救指引（先用 ssh_hosts test 带 acceptNewHostKey…）随框消失
- 明文风险告知并入输入框标题，不再单独弹确认；网页模式下保存主机全程只剩一个弹框，sudo 仍是「执行确认 + 密码输入」两框（危险动作门禁保留）

## [ssh 0.1.102] - 2026-12-11

### Fixed（packages/ssh）—— pi-web 谎报 mode="tui"，掩码提示在网页里收不到按键（0.1.101 实测发现）

- 掩码判据接上 confirm.ts 同款探针 `isRealTuiHost()`：pi-web 从 0.10 起就把 mode 谎报成 "tui"，0.1.101 只改判据为 mode 的修法在网页里照样走掩码路径——状态栏出现一个收不到按键的掩码提示，用户没地方输密码（实测保存主机两轮都只能点停止）。pi-web 的 `getAllThemes()` 恒返回空数组、真 TUI 至少含内置主题，据此区分；非真终端退回「明文输入确认 + input 弹框」，网页里有地方输密码
- 点「停止」立即干净收尾的中止出口不变（0.1.101 已实测生效：两轮中止均秒返回，不再永挂）


## [ssh 0.1.101] - 2026-12-11

### Fixed（packages/ssh）—— RPC/web 下掩码输入永久卡死（两次事故判据修正）

- 「能否掩码」的判据从「`onTerminalInput` 是否存在」改为 `ctx.mode === "tui"`：RPC/web 模式下该方法照样存在但返回 no-op 退订函数（回调永不触发），旧判据导致 `ssh_host_save` 写密码时 Promise 永不 resolve，卡死在「正在运行」，点停止也只中止 agent、那个 Promise 没人收，最后只能杀 pi-web；非真终端一律退回「明文输入需确认 + input」
- 掩码输入加 AbortSignal 出口：回车、Esc/Ctrl-C、点「停止」（abort）走同一条出口，关监听、清状态、resolve 一次，不再等一个永远不回来的终端按键
- `ssh_sudo` 把 tool signal 传入 sudo 流程；`ssh_host_save` 每步检查中止，中途停止时删除已写入的密码文件，作废流程不再接着弹框、接着写盘

### Changed（packages/ssh）

- `readSecret` 从 index.ts 抽成 `src/ui/secret.ts`（事故注记随代码走，新增 8 条单测）；`ConfirmUi` 新增 `secretWithSignal`，不提供时退回 `secret`
- 修「持续有输出时不会被 timeoutMs 杀掉」用例偶发失败（发布被 it 挡过一次）：根因是 macOS 对刚写出的新可执行文件首次 exec 有签名校验开销，实测 p50≈55ms 但负载下尖刺到 269ms，60ms 空闲预算必然误杀；预算放宽到 800ms、每 100ms 一拍 × 12 拍，总时长 1.2s 仍大于预算，对旧「总时长」实现的判别力不变（同款竞态的「stderr 有输出同样算进展」一并修）

## [Unreleased]（feishu 待发，单独发布时并回上面）

### Added（packages/feishu）—— 所有回放卡都有「切换绑定」，占用不再算「冲突」

- 看的是 A 会话、绑定的是 B → 回放卡底部给「切换绑定」一键切过去；目标会话被终端 pi / pi-web 占用中也照样能切（自动带 force 强制接管）。心智模型：一个单聊绑定一个会话，切换 = 换写者；会话文件同一时刻只有一个活跃写者，那边下次写入前会走同一套指纹 resync
- 已在看当前绑定会话时不重复给按钮

### Fixed（packages/feishu）—— 翻页丢卡上状态（回归：占用提示/接管按钮翻一页就没了）

- 翻页走 patch 时，卡上附带状态（占用提示、切换按钮）按落地 messageId 记账并原样带回；以前翻一页就退回普通回放卡

### Changed（packages/feishu）—— 「下一页」移到卡片底部

- 阅读动线：顶部「上一页」往回翻老内容，读完一屏在底部点「下一页」看更新内容；底部一行 = 下一页 / 返回列表 / 切换绑定

### Changed（packages/feishu）—— 占用提示文案精简

- 去掉「上下文会失步」的警告（使用方式保证不会两边同时修改，要么飞书要么 pi）；占用说明只说现状与「切换绑定」一键接管

## [feishu 0.1.116] - 2026-12-10

### Added（packages/feishu）—— 外部会话实时镜像到飞书（方案 A）

- 绑定的会话被终端 pi / pi-web 写入时，daemon 自动把最新一页（微信式气泡）推成一张「直播卡」，持续 patch 同一张卡；状态实时显示「外部输出中… / 外部会话已更新 HH:MM」
- 只读不抢写入，发消息即接管；飞书自己生成时镜像自动让位给原生处理中卡
- 排除自激三道闸：自己流式时让位、指纹 match 吸收自己的写入、一个聊天只 patch 一张卡
- 轮询 stat（绑定的文件只有个位数，成本可忽略）而非 fs.watch——mtime+size 双校验，文件被删重建/原子替换也不丢事件；连续写入合并（1.2s patch 最小间隔），不撞飞书 QPS

### Added（packages/feishu）—— 回放改微信式气泡布局；实时回答改发原生消息

- 回放（历史）改为气泡布局：**自己的提问右侧蓝底、Pi 回答左侧通栏**，每条消息带 👤/🤖 灰色小标签；连续同类消息合并成一块；超预算（组件/字节）整体退回平铺
- 实时回答跑完后作为**一条原生消息**发出（post + md 标签，完整 markdown 含代码块/表格），处理中卡就地瘦身为操作卡（生成标题/历史/解除），不再整卡重复一遍正文；消息发送失败自动退回旧的全卡模式

### Changed（packages/feishu）—— 回放阅读动线：默认最新一页 + 顶部翻页 + 每页约一屏

- 所有入口（历史按钮、只读查看、`/replay`、点「继续」）默认打开**最新一页**
- 每页约一屏：`REPLAY_PAGE_MAX_ITEMS = 10`（原来的字节预算一页能滚三屏）
- 「上一页 / 下一页」移到卡片**顶部**（往回翻老内容不用滚到底），底部只留「返回列表 / 接管」

### Changed（packages/feishu）—— 点「继续」直接看最新对话，占用不再给中间卡

- 会话列表点「继续」：成功 → 直接回放最新一页（不再发「已切换」中间卡）；被占用 → 直接只读展示最新对话，接管入口挂在同一张卡上
- 占用登记 30 分钟无动静自动视为释放（pi-web 不清退出登记，「明明没在用」却被拦的实际场景；终端 tui 登记不适用此判定）
- 「会话已创建」卡只显示项目名（basename），删掉裸文件名行

### Removed（packages/feishu）—— 回放卡「从这条重新问」整个删掉

- 它的真实语义（回退对话树、下一条消息替换那条重发）用户从未理解，观察到的只是「绑定了会话」；绑定需求由点「继续」承担
- 连带删除 `fork` / `fork_last` 回调分支与 `#fork`、`#lastUserOnPage`

### Fixed（packages/feishu）—— 改名后回放标题仍是「新会话（未命名）」等三个 bug

- **改名索引断链**：`/new` 刚建的会话不在索引里，`#applySessionName` 的原地更新静默空转——名字其实已写进会话文件，但回放标题永远「新会话（未命名）」（实际踩过）。现在 target 缺失时按文件单文件补录索引
- **「历史」永远从最旧一页看起**：按钮传数字 `last:1` 被 `==="1"` 字符串比较吞掉；且 `#cursorOfLastPage` 返回的是**倒数第二页**（prev 指针在推进前记录）
- **第 2 页丢失「上一页」**：第 1 页的 cursor 是 undefined，被 `prev !== undefined` 条件误杀，回不去第 1 页

### Changed（packages/feishu）—— 列表行与首页按钮整体紧凑化

- 列表行文字 14px → 12px（notation）、行内边距 6px → 4px；行内按钮 large（移动端 48px）→ small（28px）；「进入/继续」不用亮蓝 primary，灰描边即可；行内按钮不再带图标
- 首页两行按钮一律去掉图标：带图标的按钮比纯文字高一截，两行不一样高（实际被指出来）
- 列表行去掉「最近 」前缀（所在列表本身就是最近项目），meta 只留时间

### Removed（packages/feishu）—— 回放里的统计行彻底删除（用户定案）

- `buildReplayDoc` 不再产出任何 `tool` 项：回放只剩 **user / assistant / image** 三类
- 连带删掉只服务统计行的代码：`TurnStats`、`computeTurnStats`、`processSummary`、`formatDuration`、`toolCallsSummary`、`TOOL_LABEL`/`toolLabel`
- 依据：两版都试过（逐工具明细、每轮一行 `8 条消息 · 7 次工具调用 · 耗时 40s`），用户明确「所有对话里都不要这类行」

### Removed（packages/feishu）—— 插话（/steer）整个删掉

- 命令、卡片菜单项、`SessionHost.steer()`、图标、`/help` 与 README 一并移除；`/steer xxx` 现在按未知命令处理（不会静默当普通文本发出去）
- 理由：会话进行中直接发消息就是「插话」的语义（pi 会按 followUp/steer 自行排），单独留一个命令既多一个概念，又要在对话框里再输一遍

### Changed（packages/feishu）—— 首页动作平铺成两行，不再折叠；去掉「停止生成」

- 第 1 行：**新建会话 / 项目列表**；第 2 行：**生成标题 / 解除绑定**。以前后两个塞在 overflow「…」里，手机上要「点… → 再点条目」两步，而且首页根本看不到这些动作存在
- **删掉首页的「停止生成」**：它是**某一条生成**的动作，处理中卡片上已经有红色「停止生成」按钮；挂在首页等于把上下文无关的动作放到无关的卡上
- `/help` 与 README 同步；`HOME_OVERFLOW` 常量改为 `HOME_SECONDARY`（按钮数组）

### Changed（packages/feishu）—— 列表行按钮与「绑定中」对齐；首页按钮改名

- **「绑定中」不再是行小灰字，改成同尺寸的 disabled 按钮**：只放一行 notation 灰字时，这一行比别人矮一截——六行里偏偏「当前这条」最不起眼（实际被指出来过）
- **行内动作按钮与「绑定中」同尺寸对齐**（后来整体改 small 并去图标，见「列表行与首页按钮整体紧凑化」）
- **首页按钮「会话列表」→「项目列表」**：这个按钮打开的就是项目列表那一级（标题也叫「项目列表」），叫会话列表名不副实

### Changed（packages/feishu）—— 已完成卡的三个动作平铺成一行，不再塞进「…」折叠

- **命名 / 历史 / 解除** 三个短词并排一行（`buttonGrid(..., 3)`）：以前「命名会话、解除绑定」塞在 overflow 里，手机上得先点省略号、再点菜单项——两步才做完一件本来一步能做的事
- 按钮文字同步缩短（「命名会话」→「命名」、「解除绑定」→「解除」），标签仍是完整动作
- 删掉 `COMPLETED_OVERFLOW` 常量与 `buildCompletedCard` 的 `overflow` 入参（没有别处再用）

### Fixed（packages/feishu）—— 模型报错被吞成「（无文本输出）」+ 完成卡的「历史」点不动

- **「问答失败但看不出原因」**：截图里 `/new` 后发「测试」，17 秒后卡片显示「（无文本输出）· 0 次工具」。查会话文件发现模型连报 4 次 `429: Trae CN: Your requests have exceeded the quota`（额度超限），而飞书侧只把空正文渲染成「（无文本输出）」，把真实错误整个吞掉
  - 现在捕获 `auto_retry_end.finalError` 与 `message_end.errorMessage`，收尾时优先显示 `⚠️ 模型没有返回内容：<错误>`（用户主动停止的仍显示「已停止」，不算错误）
  - **历史里也看得见**：assistant 条目正文为空但有 `errorMessage` 时渲染成同样的错误行，不然回放就像「这一轮什么也没发生」
- **完成卡的「历史」永远回「会话不存在或尚未落盘」**：`buildCompletedCard` 传的 `sid` 是**会话文件路径**，而 `#replayTo` 一律按**索引 id** 查 → 查不到就报不存在。新增 `#resolveSid()` 统一解析（含 `/` 当路径、否则当 id，最后退回当前绑定），两个入口共用
- 测试：新增「完成卡的 sid 是路径也能开」「模型错误优先于（无文本输出）」「历史里显示错误行」三条回归

### Changed（packages/feishu）—— 列表卡不再显示会话条数

- 删掉所有「N 个会话」：项目行、项目列表副标题（`43 个项目 · 1195 个会话` → `43 个项目`）、「全部项目的最新会话」行（`1195 个会话 · 按最近活跃排序` → `按最近活跃排序`）、会话列表副标题（`pi-plugins · 96 个` → `pi-plugins`）
- 理由：这些计数既不影响点哪一行，也不影响决定，占着行内最值钱的位置；行里只留「最近什么时候活跃过」
- 连带的接口收敛：`ProjectListCardInput.totalSessions`、`ResumeCardInput.total` 两个只用于显示计数的字段一并删除

### Changed（packages/feishu）—— `/help` 去掉三个分组标题，命令平铺

- 删掉 `**会话** / **生成** / **其它**` 三个分组标题，14 条命令合成一段：分组只占版面，还得先看组名再找命令，平铺从上往下扫一遍就到

### Removed（packages/feishu）—— `/switch #序号` 整个删掉

- **为什么删**：`#3` 指的是「最近一次渲染的那一页列表里的第 3 条」——页内序号，翻页换一组、换项目又从 1 开始，与用户心里的「第 3 个会话」根本不是一回事；而且列表行本来就能直接点，这个写法只会让人算错
- `/switch` 只剩 `名称`（支持部分匹配）；连带删掉 `bindings.json` 里的 `lastList` 字段（只服务过这个功能）与会话行行首的 `#N` 编号
- `/replay` 的 `full|chat` 参数也一并删掉：两种渲染早就完全一样（工具只给汇总），多一种写法只是多一个坑

### Changed（packages/feishu）—— 历史卡（/replay）去掉噪音、补齐缺失信息

- **过程汇总行最终整体移除**（走过两版弯路，归档备查）：先做过逐工具明细 `🔧 read {…} · ↳ 工具结果`，又改成每轮一行 `8 条消息 · 7 次工具调用 · 耗时 40s`（照 pi-web `ProcessDetailsGroup` 的口径）——用户反馈两版都不要：对读历史的人零信息量。**现在回放只有「提问 + 回答」**，工具参数、工具结果、消息数/工具数/耗时一律不出现
- **卡片标题改成会话标题**：以前是 `回放 · 2026-12-10T01-06-15-142Z_01a25d7c-…`——「回放」二字多余（这是看历史，不是播放），后面那串是 pi 的存储文件名，对用户零信息量。现在直接显示会话名（如「发布3个插件」）
- **删掉副标题「只读 · chat 视图」**：没用的技术说明
- **删掉「对话 / 完整」视图切换**：两类内容早已完全一致（工具只给汇总、参数与结果都不显示），切过去也没东西看
- **补上「返回列表」**：以前只能 /sessions 重新进，现在直接回该项目的会话列表（没有 cwd 时退回项目列表）
- **「➕ 从本页最后一条 user 消息继续」先改叫「继续」，本版最终整个删除**（见「回放卡『从这条重新问』整个删掉」）
- 已完成卡的「回放」按钮同步改叫「历史」

### Changed（packages/feishu）—— 两级列表改 5 条/页 + 项目行合并成一行

- **每页 5 条**：项目列表与会话列表统一 `LIST_PAGE_SIZE = 5`（上一版会话 6 条、项目按组件预算算 16 条，两处不一致）
- **项目行改成单行**：项目名与「96 个会话 · 最近 今天 14:07」挤在同一行（与会话行同构），一行从双行 10 个组件降到 8 个，一屏能多看几个项目
- 删掉因此失去意义的 `PROJECT_ROW_COMPONENTS` / `listPageSize()` / `LIST_CARD_CHROME_COMPONENTS` 三处死代码（两个列表都固定行数了）

### Changed（packages/feishu）—— 两处有歧义的文案

- **`会话列表 · 选择项目` → `项目列表`**：原标题前半是「会话列表」、后半是「选择项目」，看不出这卡里装的到底是会话还是项目（副标题已有「43 个项目 · 1195 个会话」）
- **`最近（全部项目）` → `全部项目的最新会话`**：列表里其他行都是项目，它却是个跨项目的虚拟行——「最近」到底指最近的项目还是各项目的最新会话？现明写，注也改成「1195 个会话 · 按最近活跃排序」；`/sessions all` 与二级列表的副标题（原先也写「最近（全部项目）」）同步

### 测试

- 270 → **294**：新增镜像决策与端到端（外部写入推卡/patch 同卡/无误发）、气泡布局与说话人标签、默认最新一页与顶部翻页、占用直出回放卡、overflow 预算等回归；其余对齐本轮全部改动

## [feishu 0.1.115] - 2026-12-10

### Fixed（packages/feishu）—— 回放图片一直失败：占位符被套了两层 markdown

- **真 bug，飞书报 `200570 card contains invalid image keys`**：`renderItemMarkdown` 把图片渲染成 `![图片](__pi_img_<hash>__)`，`#resolveImages` 又把 token 换成 `![图片](img_v3_…)` → 最终成了 `![图片](![图片](img_v3_…))`，飞书把整串当成 image_key。现占位符改成**纯 token**（`__pi_img_<hash>__`），替换后才是唯一一层 `![图片](img_key)`
- 回归测试断言「替换结果必须是单个合法 markdown 图片」，不再只断言 token 存在

### Changed（packages/feishu）—— 回放只留三类信息（上一版漏了一半）

- **「过程调用」彻底不画了**：0.1.114 仍是每条 `🔧 bash {…}` 一行 + 一条「↳ 工具结果」，一条真实任务就能刷好几屏。现改成**每轮一段汇总**：`🔧 12 次工具调用 · 命令行 ×9 · 读文件 ×3`（同名合并、按次数倒序）；工具参数与工具结果一律不显示，`full` 视图也只多一行工具名
- **工具名统一中文**（`bash`→命令行、`read`→读文件、`query_database`→查数据库……共 33 个，覆盖本机真实会话里出现过的全部工具名），未收录的保留原名；不再中英混排
- 上下文：产品定案是「提问 / 工具调用情况概括 / 回答」三类，中间思考与过程调用一律不显示

### Changed（packages/feishu）—— 收起卡后不用再往下滚

- **翻页/进入项目/返回项目/回放翻页与切视图**全部改成 **patch 原卡**（`#sendOrPatch`）：新内容就在用户当前看的那张卡里变，不再在底部另发一条。飞书客户端**没有「滚到底部」的 API**，发新消息必然落在一屏之外
- patch 失败（卡太旧/被删）自动退回发新消息，不会因为刷新失败丢掉结果

### Changed（packages/feishu）—— 列表行配色：绑定中浅绿、普通行淡灰

- **绑定中** `green-50` 底 + `green-200` 边（#E4FAE1）：一眼能认出当前这条
- **普通行** `grey-50` 底 + `grey-200` 边（#f5f6f7）：以前整页 6 行都是蓝块，看着像 6 个主按钮，反而把「继续」的重点抢走了
- **去重**：「绑定中」以前在行 meta 里写一遍、右侧标签再写一遍，现只留右侧标签（今日/时间仍在 meta）

### 测试

- 267 → **268**：新增「翻页/进入/返回/回放翻页都是 patch 原卡」；回放用例改写成三类信息契约（工具汇总一行、参数与结果不得出现）；图片用例断言替换后不嵌套

## [feishu 0.1.114] - 2026-12-10

### Fixed（packages/feishu）—— 点「回放」没反应：撞飞书「单卡 5 个表格」硬限

- **根因是表格配额，不是按钮坏了**：`daemon.log` 里明确记着 `230099 / ErrCode: 11310 card table number over limit`。飞书除了「≤200 组件 / ≤30KB」之外，还单独限**单卡 ≤5 个 markdown 表格**。回放分页只按字节预算打包，工具结果里带表格时一页会塞 6~12 张表 → 整卡被拒 → 用户看到的就是「点了没反应」（错误只进了日志）
- **分页守住表格配额**：`core/paging.ts` 累计每页表格数，超过 `REPLAY_PAGE_MAX_TABLES`（4，留余量）就把超出的表格降级成纯文本行（`a · b · c`），保留配额内的表格排版。用真实会话（21 张表）验证：修复前第 2 页 12 张表，现在每页 ≤4
- **发卡失败不再静默**：`#replayTo` 包 try/catch，失败时把真实原因回给用户（并提示可先试「对话」视图）

### Changed（packages/feishu）—— 回放只留三类信息：提问 / 工具调用 / 回答

- **思考强度与思考过程全部去掉**：`thinking_level_change` 条目不再渲染，`model_change` 横幅的 ` / high` 后缀删掉，`thinking` part 连 `reasoning` 字段一起不再产出。要改推理档位请去终端 `/thinking`
- **会话内部条目一律不进回放**：`model_change` / `label` / `branch_summary` / `compaction` / `session_info` 以及「分支点」横幅全部移除——它们是会话文件里的内部状态，不是对话内容
- 工具结果（`toolResult`）只在 `full` 视图展开，`chat` 视图不显示

### Fixed（packages/feishu）—— 回放里的图片终于能显示

- **以前只有一个 `[图片]` 文字占位，飞书侧根本没有上传逻辑**。新增 `src/pi/images.ts`（`ImageKeyCache`）：会话里的内联 base64 → `im.v1.image.create` 换 `image_key` → markdown `![图片](img_v2_xxx)`
- **sha1 去重两层**：进程内 Map + 磁盘 `~/.pi/agent/feishu/images/<sha1>.json`，同一张图跨重启也只传一次；只上传当前页用到的图
- **失败绝不拖垮整页**：上传抛错/无 uploader 时降级成「[图片上传失败]」，占位符不会漏到用户面前，回放照样发出

### Changed（packages/feishu）—— 卡片文案去废话

- `/help`：删掉「（先选项目，再选会话）」「（直接出命中列表）」「（推理档位请在终端用 /thinking）」「（本轮中途插入，不排队）」「（不动会话文件）」与整条 footer 说明
- `/home`：「未绑定」原来重复三遍（header 标签 + 副标题 + 正文）现只留正文一处；「最近项目」去掉「点一行进入该项目的会话列表」；删掉底部「命名 / 插话点击后直接回复内容即可」
- 项目列表/会话列表卡删掉「整行点击 = …」提示；模型卡删掉「选择即生效…」「推理档位请在终端 /thinking 调」；排队卡删掉「清空会连同插话一起清（clearQueue 全量清空）」；确认卡/输入卡/回放卡/断线卡同步精简

### Changed（packages/feishu）—— 会话列表固定 6 条/页，不再按「今天/昨天/本周」分段

- 新增 `SESSION_PAGE_SIZE = 6`（替换按组件预算算出的 20 行/页）：一屏看完，剩下的靠「下一页」翻
- 删掉时间分段头与 `groupByTime` 调用；时间仍在每行 meta 里，顺序是 mtime 倒序

### 测试

- 263 → **267**：新增「回放不出现思考强度/模型横幅」「一页塞满表格也不能被拒（≤4 张）」「图片上传失败降级成文字且占位符不漏」「图片缓存命中只传一次」等回归用例

## [feishu 0.1.113] - 2026-12-10

### Fixed（packages/feishu）—— 合盖一夜刷屏 34 张「断开/恢复」卡

- **根因不是网络故障，是 macOS 在睡觉**：合盖后系统进入 Deep Idle，每 15–20 分钟 `DarkWake` 一次（`rtc/SleepService` / `rtc/Maintenance`），每次只醒 2–7 秒。daemon 在那一瞬间连上 ws，系统随即睡回去、连接又断。2026-12-09 19:22 合盖到次日 08:25 的一夜里 `daemon.log` 记录了 **17 轮** reconnecting/reconnected，而 `pmset -g log` 显示其中 10 次重连落在 DarkWake 之后 **1–7 秒内**
- **旧实现每轮发一对卡**（断开 + 恢复）= 34 张，把飞书单聊刷满。而「恢复」卡还是**谎报**：21:19 那次只是 DarkWake 里连上 2 秒，用户还合着盖，卡片却说「已恢复连接，直接发消息即可」
- **走错过的方向（已实测排除）**：把抖动窗口从 60s 调大。窗口调到 600s **仍是 34 张**——因为断线时长本身就 ≈ DarkWake 间隔（15–20 分钟），任何「按断线时长」的阈值都分不开睡眠与真故障
- **正确判据是「机器睡没睡」**：sweeper 每 60s 一次 tick，实际间隔远超预期（> 2×）就判定系统睡过。**睡醒那一刻就把当前挂起的断线标记为「睡眠期断线」，整轮静默**——不能只靠「睡醒后 N 分钟内不通知」，因为 DarkWake 之后断线往往还要持续十几分钟（机器又睡回去），时间窗口一过就照发（上一版就是这样仍发了 22 张）
- **恢复卡改为「确认后才发」**：`onUp` 只记待确认，下一次 tick 确认「没睡过」才发卡；若发现睡过（说明刚才只是 DarkWake 里的一瞬），直接丢弃，不再谎报
- **断线也不再立刻通知**：先挂起，持续超过 `LINK_NOTICE_GRACE_MS`（5 分钟）才发「断开」卡，短抖动两张都不发
- **顺手**：`#notifyLink` 在 ws 已 `failed` 时跳过发卡，不再产生 `link notice failed: getaddrinfo ENOTFOUND` 这类注定失败的日志
- **效果（用真实 17 轮时序验证）**：一夜 **34 → 0 张**；白天真断线 20 分钟仍照常通知（5 分钟断开 / 21 分钟恢复）；真断线后 DarkWake 连上又睡 → 只 1 张断开，**不谎报恢复**
- **测试**：`link-notice` 从 4 条扩到 8 条，含**真实事故回归**（把 17 轮 DarkWake 的真实时间戳写成用例，断言整夜 0 张）+ 对照组（断言旧逻辑同样数据会发 34 张，证明测试有牙）+ 白天灵敏度不许退化。合计 259 → **263**

### Changed（scripts/release.py）—— 新增 --verify，拒绝空版本发布

- **新增 `--verify` 模式**：跑 tsc + 单测 + `npm pack` 产物校验 + `npm publish --dry-run`，**不改版本号、不写 CHANGELOG、不真发**。用来验证发布链路本身
- **拒绝「包代码无改动」的发布**：`src/` / `index.ts` / `bin/` 相对 HEAD 没有任何改动时直接报错并给出两条出路（`--verify` 或 `--force-same-code`）。dry-run 只警告不拦，方便预演
- **动机（真实数据）**：过去验证发布脚本是「用正式版本号真发一次」，结果 feishu **0.1.101 ~ 0.1.108 连续 8 个版本包内容与上一版完全相同**，db 1.3.101/1.3.102、ssh 0.1.100 同理。npm 版本发出去删不掉，用户看到一串内容相同的版本号根本分不清哪个真修了东西
- **订正 `[feishu 0.1.110]` 段**：该段曾被误写成「含命令改名」，实际那批改动发布在 0.1.111；0.1.110 是发布工具链验证版，包代码与 0.1.109 相同

## [feishu 0.1.112] - 2026-12-09

### Changed（packages/feishu）—— 命令名与动作对齐（B 方案）

- **重命名三个词不达意的命令**：`/resume` → **`/sessions`**（出来的是会话列表，不是「恢复」）、`/browse` → **`/replay`**（只读回放，pi 里没有 browse 这个概念）、`/forget` → **`/unbind`**（只解绑、不删会话文件，`forget` 容易被理解成删除）
- **旧名全部保留为别名**：`/resume` `/browse` `/forget` 照旧可用（含大写形式）。**卡片回调也做双向兼容**：旧卡片上的 `browse` / `resume_page` / `resume_projects` / `resume_project` / `cmd:forget` 仍能被新 daemon 处理——只改新卡片的话，用户手机上那些已发出的卡片会点成死按钮（飞书不会重发）
- **`/resume current` 这个空参数删掉**：解析了却从没被用过；现在 `current` 会被当关键词搜索，行为可预期
- **同步面**：`parseInbound` 命令表、`/help` 卡、菜单卡与 overflow、向导就绪提示、机器人原生菜单（`scripts/configure-bot-menu.mjs`）、README 命令表

### Changed（packages/feishu）—— 只保留「斜杠 + 英文单词」，去掉中文别名与纯文本快捷词

- **删掉全部中文别名**：`/菜单` `/帮助` `/项目` `/回放` `/解绑` 等一律不再识别，统一报「未知命令」。原因：中文别名依赖分词，用户少打一个字（`/菜单` 报未知命令，实际发生过）或多打一个「列表」就落到 unknown，比省那几下更烦
- **`菜单` / `帮助` 从「纯文本拦截」改为正式命令**：以前是两条 `if (/^(菜单|menu)$/)` 硬编码拦截，不进命令表、`/help` 里也没写，心智上是「暗号」
- **`/menu` 再改名为 `/home`（`menu` 保留为别名）**：那张卡实际是「当前会话状态 + 快捷入口 + 最近 5 个项目」，不是菜单——`menu` 和 `sessions` 一样词不达意。现在叫 `/home`（回首页），卡片标题也从「Pi 菜单」改成「Pi 首页」，项目区标题改成「最近项目」
- **删除 `/export`（导出 HTML）**：它只回一条本地路径字符串，手机上等于没导出；主代码不再使用，`src/pi/export.ts` 一并删除（`resolvePiCli` 迁到 `src/pi/host-sdk.ts`，`sdk-probe` 测试改为只验宿主 CLI 可定位）
- **删除回放的 `thinking` 视图**：`/replay` 只剩 `chat` / `full`，思考内容在任何视图都不渲染（`reasoning` 字段仍保留但不展开）
- **同步面**：`inbound.ts` 命令表与别名表、`/help` 卡、首页卡 overflow、README 命令表、`docs/feishu/interaction.html`

### Fixed（packages/feishu）—— 停止生成点了没反应

- **根因**：`agent_settled` 是收尾的唯一触发点，但它会丢（daemon 重启、事件在订阅前派发完、`settleTimer` 被清掉后没有新事件）。一旦丢了，卡片就永远停在「处理中」，还挂着「停止生成」按钮——用户点它时 `#activeStreams` 里早已没有这一轮，代码直接 `return`，什么都不做
- **修法**：点停止时先问 SDK「真的还在跑吗」。**没在跑就以 SDK 为准就地修卡片**（`#healStuckCard`：把那张卡改成「已完成」，并说明「这一轮已经结束了，卡片状态没跟上，已修正」），而不是静默返回
- **顺手去掉 5 秒等待**：以前 abort 后靠 5s 定时器等 `agent_settled`，用户得盯着一张「处理中」卡等 5 秒，像按钮坏了。现在 abort 后**立刻**收尾（`#finishStream` 自带 `get(key) !== s` 守卫，重复调用安全）

### Changed（packages/feishu）—— 手机接管：占用不再等于进不去

- **新增 `canTakeOver(sessionPath, { force })`**：`force` 的语义是「用户明确要求接管」。默认（被动检查）仍拒绝，所以你打开列表/刷新状态照样能看到「被谁占着」；只有**主动点接管 / 发消息**才强制拿过来
- **占用卡改成「接管并发送」**：以前是「重发这条」（点了还是被拒，死循环）。现在点一下强制接管 + 把暂存的那句话发出去。这是「电脑上跑着、人走了、手机接着聊」的核心路径
- **`/sessions` 点「继续」遇到占用**：给「只读查看」+「接管这个会话」两个出口，不再只回一行红字
- **`resync` 后不再让你重发**：`precheck` 返回 `resynced` 时，以前是「已同步，请重新发送」（同一句话打两遍）。现在按文件重开后**继续处理这条消息**——这是手机接管的第一条消息，丢一次就等于接管不可用

### Changed（packages/feishu）—— 去掉全部兜底与兼容层

- **命令别名全部删除**：`/resume` `/browse` `/forget` `/menu` 现在一律报「未知命令」。改名就改彻底——留别名会让「命令名 = 动作」这条原则失效（`/resume` 到底出会话列表还是恢复？）。只保留大小写归一（`/SESSIONS` 能用，那是输入容错不是别名）
- **卡片回调的旧动作名分支删除**：`browse` / `resume_page` / `resume_projects` / `resume_project` / `cmd:forget` 的兼容 case 全部去掉
- **`model_set` 的旧 `value.level` 参数**、**`fork_last` 的旧按钮**：相关注释里的「旧卡片上还有，保留以免点成死按钮」说法一并删除

### Fixed（packages/feishu）—— 被占用时的三个具体毛病

- **释放指引按真实占用者给**（`OwnershipRegistry.releaseHint`）：占用者是 pi-web 就说「去 pi-web 关掉那个会话」，是终端才说「终端 /exit」，是另一个 daemon 就说等它跑完。以前一律写「终端 /exit」，而用户根本不在终端
- **回放不受占用仲裁拦截**：回放是纯只读（`readFileSync` + 渲染，不写文件），被占用时照样能看历史
- **占用卡文案**：标题「会话被占用，未发送」→「会话在别处使用中」（不是错误，是状态）

### Changed（packages/feishu）—— 会话列表改单行紧凑 + 时间分段 + 搜索增强

- **会话行改单行**（标题 + 时间同排）：每行组件数 10 → 8，页容量 17 → **20 行/页**，手机上一屏能多扫 3 条；条数/分支/压缩数不再进列表（进回放看）
- **按时间分段**：`今天 / 昨天 / 本周 / 本月 / 更早`（`bucketOf` / `groupByTime`，按**本地日历日**而不是「24 小时前」）。205 个会话的项目靠分段才定位得动
- **搜索增强**（`parseSearchQuery`）：多个词改为 **AND**（`部署 回归` 要求同一字段里都出现，避免名字命中一个词、首条命中另一个也凑成命中）；新增字段限定 `@name` / `@path` / `@first` 与 `is:pinned`；0 命中时把语法说明直接印在回复里
- **组件预算常量修正**：`SESSION_ROW_COMPONENTS` 10 → 8、`PROJECT_ROW_COMPONENTS` 独立为 10、`LIST_CARD_CHROME_COMPONENTS` 30 → 40（给时间分段头留位）

### Added（docs）

- **`docs/feishu/interaction.html`**：把 `src/cards/build.ts` 实际产出的 20 张卡片（命令清单 / 首页 / 两级会话列表（含时间分段与搜索结果）/ 处理中·排队中·已完成·两种占用 / 回放 / 模型 / 四类对话框 / 切换·新建回执）按飞书卡片 2.0 结构渲染成一张交互全图，附命令一览表

### Changed（packages/feishu）—— 按实际使用反馈砍掉三处

- **推理档位（thinking level）从飞书侧整体移除**：`/model` 卡只剩「模型」一个下拉；菜单状态行不再显示 ` / high` 这种档位；`thinking_pick` 回调分支与 `MODEL_LEVELS` 常量一并删掉。理由：飞书里不会去调档位，一个下拉换一个下拉不值；要改请在终端用 `/thinking`（旧卡片上的 `thinking_pick` 回调会落到 `default` 静默忽略，不报错）
- **菜单卡去掉「回放当前会话」「模型 / 思考」两个主按钮**：主按钮从 4 个降到 2 个（新建会话 / 会话列表）。回放走会话列表的行点击，模型走 `/model` 命令，菜单不再重复
- **已完成卡去掉「继续」「从这里重试」，只留「回放」**：
  - 「继续」的实现是把字面量 `继续` 当一条用户消息发出去 —— 等于替用户说话，语义上就是错的，不如直接打字
  - 「从这里重试」= 分叉，回放页里本来就有「从本页最后一条 user 消息继续」入口，不必每张回答卡都重复
  - `fork_last` 回调分支保留（旧卡片上还有这个按钮，不能点成死按钮），新卡片不再生成

## [feishu 0.1.111] - 2026-12-09

### Changed（packages/feishu）—— 命令改名与动作对齐

- **重命名三个词不达意的命令**：`/resume` → **`/sessions`**（出来的是会话列表，不是「恢复」）、`/browse` → **`/replay`**（只读回放）、`/forget` → **`/unbind`**（只解绑、不删会话文件）
- **旧名保留为别名**（`/resume` `/browse` `/forget`），卡片回调也做双向兼容，已发出的卡片不会点成死按钮
- **`菜单` / `帮助` 改为正式命令** `/menu` / `/help`（以前是纯文本拦截，不进命令表）
- **中文别名**：`/项目` `/回放` `/新建` `/解绑` 等，与卡片中文按钮对应
- **删除 `/export`**：只回一条本地路径字符串，手机上等于没导出；`src/pi/export.ts` 一并删除
- **删除回放的 `thinking` 视图**：`/replay` 只剩 `chat` / `full`
- **同步面**：`/help` 卡、首页卡 overflow、向导就绪提示、机器人原生菜单、README 命令表

### Fixed（packages/feishu）—— 会话列表空白 / 名字露 id / 模型下拉为空

- **`pathsFromConfigDir()` 算错目录（严重）**：configDir 的 agentDir 被取了 `dirname(dirname(...))` → `~/.pi`，`sessionsDir` 落到不存在的路径 → **索引 0 个会话、会话列表全空**。改为取父目录
- **会话名不再露一串 id**：新增 `displayName()`（命名 > 首条消息摘要 > 有意义的文件名）
- **模型卡下拉为空**：daemon 重启后活会话池为空，模型卡直接读池子 → 空列表 + 误报「当前没有绑定会话」。新增 `#ensureHost()`
- **「菜单」直接带项目列表**：底部补「项目（共 N 个）」前 5 行
- **卡片上的 `help` 动作修错**：之前错误地构建菜单卡，现返回命令清单
- **`/sessions 关键词` 搜不出东西（真 bug）**：关键词只在项目列表页加了句提示、项目本身不过滤，点进项目后 `kw` 也没随回调带下去。现在直接进跨项目命中列表
- **列表卡超飞书 200 组件上限**：写死 20 行/页 = 213 组件，新卡片被飞书拒（`ErrCode 11310`），用户看到的是「点了没反应」。改为按组件预算算页大小 + `trimToComponentBudget()` 兜底

### Added（packages/feishu）

- **会话启动自动拉起 daemon**：以前必须手动 `pi-feishu start`；重启机器/崩溃后用户发消息没人应
- **`pi-feishu service install|status|uninstall`**：注册成系统服务（launchd / systemd），开机自启 + 崩溃自动重启

## [feishu 0.1.109] - 2026-12-09

### Fixed（packages/feishu）—— daemon 不再需要手动启动

- **会话启动自动拉起 daemon**：以前扩展只自动加载（进程内），daemon 是独立常驻进程，必须手动 `pi-feishu start`；重启机器/崩溃后用户发「菜单」没人应（实际发生过）。现在 `session_start` 会检查：有凭据 + 已绑 owner + daemon 没跑 → 自动拉起并提示。开关：`config.json` 的 `autoStartDaemon: false` 或 `FEISHU_NO_AUTOSTART=1`
- **新增 `pi-feishu service install|status|uninstall`**：把 daemon 注册成系统服务（macOS launchd `RunAtLoad`+`KeepAlive`、Linux systemd `Restart=on-failure`），做到**开机自启 + 崩溃自动重启**（自动拉起只在 pi 开着时有效，服务才管重启后）
- **测试**：新增 `autostart.test.ts`（4 条：已在跑/该起/没凭据/开关关闭）与 `service.test.ts`（3 条：plist 关键字段、systemd unit、未注册提示）（231 → 238）

### Fixed（packages/feishu）—— 会话列表空白 / 名字露 id / 模型下拉为空

- **`pathsFromConfigDir()` 算错目录（严重）**：configDir（`~/.pi/agent/feishu`）的 agentDir 被取了 `dirname(dirname(...))` → `~/.pi`，`sessionsDir` 落到 `~/.pi/sessions`（不存在）→ **索引 0 个会话、`/resume` 显示「0 个项目 · 0 个会话」**。改为取父目录；自定义目录用 `<父>/agent` 隔离，另加 `FEISHU_AGENT_DIR` 覆盖；补回归测试
- **会话名不再露一串 id**：新增 `displayName()`（命名 > 首条消息摘要 > 有意义的文件名 > 「新会话（未命名）」）。pi 的会话文件名是 `<ISO>_<uuid>.jsonl`，此前菜单/列表直接显示文件名。菜单前会刷新索引，与 pi-web 侧栏的「生成标题」保持一致（同一个 `session_info`）
- **模型卡下拉为空**：daemon 重启后活会话池为空，模型卡直接读池子 → 空列表 + 误报「当前没有绑定会话」。新增 `#ensureHost()`：绑定还在但池空时按绑定恢复会话，`#prompt` 与模型卡共用
- **「菜单」直接带项目列表**：菜单不再是纯动作面板，底部补「项目（共 N 个）」前 5 行（整行点击进项目）——之前项目列表只挂在 `/resume` 上，与用户直觉不符
- **中文命令别名**：`/项目`、`/会话列表`、`/恢复`、`/回放`、`/新建`、`/模型`、`/停止`、`/命名`、`/切换`、`/插话`、`/导出`、`/解除绑定`、`/帮助` 等，与卡片上的中文按钮对应；英文命令保留
- **回放提示说人话**：未落盘时改为「这个会话还没有产生内容（pi 要等第一次对话后才写盘），先发一条消息再回放」
- **新增 `/feishu reload`**：命令上下文里调 `ctx.reload()`，等价 `/reload`（shell 无法触发，`pi` 无 reload 子命令）
- **卡片上的 `help` 动作修错**：之前错误地构建菜单卡，现返回命令清单
- **测试**：`displayName`/别名矩阵/菜单+项目/`pathsFromConfigDir` 回归，合计 231 → **242**


## [feishu 0.1.110] - 2026-12-09

### Changed（packages/feishu）—— 发布工具链验证版

- 本版只用于验证 `scripts/release.py` 的发布链路；**包代码与 0.1.109 相同**，无行为变更。
  （注：本段最初被误写成「含命令改名」——那批改动实际发布在 0.1.111，此处已订正。）

## [feishu 0.1.108] - 2026-12-09

### Changed（packages/feishu）—— 发布工具链验证版

- 本版只用于验证仓库发布脚本（多包顺序发布、包内百分比、面板轮播）与安装链路；**包代码与 0.1.107 相同**，无行为变更。

## [feishu 0.1.107] - 2026-12-08

- 本版用于验证 `scripts/release.py` 的多包顺序发布（publish 串行、等 registry 生效并行）与单测偶发失败重试；包内容与上一版相同。

## [ssh 0.1.100] - 2026-12-08

- 本版用于验证 `scripts/release.py` 的多包顺序发布（publish 串行、等 registry 生效并行）与单测偶发失败重试；包内容与上一版相同。

## [db 1.3.102] - 2026-12-08

- 本版用于验证 `scripts/release.py` 的多包顺序发布（publish 串行、等 registry 生效并行）与单测偶发失败重试；包内容与上一版相同。

## [db 1.3.101] - 2026-12-08

- 本次发布未在 Unreleased 记录具体改动。

## [feishu 0.1.106] - 2026-12-08

- 本次发布未在 Unreleased 记录具体改动。

## [db 1.3.100] - 2026-12-08

- 本次发布未在 Unreleased 记录具体改动。

## [feishu 0.1.105] - 2026-12-08

- 本次发布未在 Unreleased 记录具体改动。

## [feishu 0.1.104] - 2026-12-08

- 本次发布未在 Unreleased 记录具体改动。

## [feishu 0.1.103] - 2026-12-08

- 本版用于验证发布面板的两个修复：进度面板不再「粘住」旧进度文件（每拍选最新，切换时打日志）、状态栏不再出现 `100% 完成 · 完成` 的重复；包内容与 0.1.102 相同。

## [feishu 0.1.102] - 2026-12-08

- 本版用于验证连续发布（`0.1.101 → 0.1.102`）与发布进度的两个修复：日志/NDJSON 按新版本命名（不再覆盖上一版）、`--dry-run` 不再写文件；包内容与 0.1.101 相同。

## [feishu 0.1.101] - 2026-12-08

- 本版仅用于验证 `scripts/release.py` 的连续发布与三位计数器（`0.1.100 → 0.1.101`），包内容与 0.1.100 相同。

## [feishu 0.1.100] - 2026-12-08

### Fixed（packages/feishu）—— 发布产物与仓库一致（`bin` 字段）

- **`bin` 去掉 `./` 前缀**：`npm publish` 会告警 `npm warn publish "bin[pi-feishu]" script name was cleaned` 并**改写已发布 manifest**，导致线上包的 `bin` 与仓库不一致。改为 `"pi-feishu": "bin/pi-feishu.mjs"` 后不再触发改写；`test/packaging.test.ts` 的断言同步放宽两种写法
- **版本号规则切换**：本版起第三段是**三位计数器**（100–999，不补零），`0.1.3 → 0.1.100` 为一次性基线对齐，之后严格 +1（`0.1.100 → 0.1.101`）；规则由 `scripts/release.py` 强制

## [feishu 0.1.3] - 2026-12-08

> 纠正 0.1.2 的修法：宿主 SDK 不能放 `dependencies`，改回 `peerDependencies: "*"` + 运行时按宿主路径加载，`/reload` 不再弹 host-provided 警告。

### Fixed（packages/feishu）—— 宿主 SDK 回到 peer，daemon 改为按宿主路径加载

- **0.1.2 的修复方式不对**：把 `@earendil-works/pi-coding-agent` 放进 `dependencies` 能让 daemon 解析到，但违反 pi 的 host-provided 规则（`docs/packages.md:112-116`），`/reload` 会弹「Host-provided extension packages must be declared in peerDependencies with a "*" range, not dependencies … create duplicate runtime modules」
- **正确做法**：manifest 恢复 `peerDependencies: { "@earendil-works/pi-coding-agent": "*" }`，`dependencies` 里不留任何宿主包；新增 `src/pi/host-sdk.ts` 在运行时定位**宿主那一份**并动态 import —— 顺序是 `PI_PACKAGE_DIR`（向导/CLI 起 daemon 时注入）→ 直接解析（仓库/同树）→ 全局 npm root → `PATH` 上的 `pi` 反查包根
- **`src/pi/sdk.ts` 去掉静态值导入**（改为 `import type` + `loadHostSdk()`）；`src/pi/export.ts` 的 `resolvePiCli()/resolvePiPackageJson()` 同步改用宿主定位（之前真实安装下 `import.meta.resolve` 也解析不到，`/export` 与 doctor 的版本检查都会失败）
- **`doctor`** 的 SDK 冒烟与版本检查走同一条解析路径，并把该项改名为「宿主 pi SDK 可加载（daemon 就是这么找的）」
- **测试**：`test/packaging.test.ts` 改成钉住 pi 的规则（宿主包只能在 peer 且为 `"*"`、源码不得静态值导入宿主包、非宿主依赖必须在 dependencies），新增 `test/host-sdk.test.ts`（4 条：`PI_PACKAGE_DIR` 优先 / 真的加载那一份 / 无环境变量时 discovery / 坏路径不算命中）（226 → 231）

## [feishu 0.1.2] - 2026-12-08

> 发布阻断修复版：0.1.0/0.1.1 用 `pi install` 装完之后 daemon 起不来（模块解析失败），本版修复。**0.1.1 装过的人请升级。**

### Fixed（packages/feishu）—— `pi install` 装完之后 daemon 起不来

- **`@earendil-works/pi-coding-agent` 从 peerDependencies 移入 dependencies（锁 1.8.0）**：pi 安装插件用的是 `npm install --omit=dev --omit=peer`（pi-coding-agent 的 `package-manager.js:1627/1637/1655`），**peer 永远不会被装**。扩展本体只用 `import type`（运行时被擦除）所以照常加载，但 `src/pi/sdk.ts` 有真正的值导入，daemon 是独立进程 —— 真实安装后一启动就是 `ERR_MODULE_NOT_FOUND: Cannot find package '@earendil-works/pi-coding-agent' imported from …/src/pi/sdk.ts`，表现为「插件能勾上、`/feishu` 能开、服务起不来」。0.1.0/0.1.1 都存在，仓库内跑测试永远发现不了
- **`pi-feishu doctor` 在真实安装下三项恒 ❌**：检查和 `await import("../src/core/config.ts")` 靠 Node 22 的 type stripping，而 Node 明确拒绝给 `node_modules` 下的 `.ts` 剥类型（`Stripping types is currently unsupported for files under node_modules`）→ config 合法 / pi 包同版 / 会话索引可扫全部误报失败。doctor 搬到 `src/setup/doctor-cli.ts`，由 bin 用 tsx 起；顺手加「daemon 单实例锁」一项
- **`pi-feishu start --detach` 把崩溃报成成功**：daemon 抢到锁就写 pid，凭据无效/已有实例时 ~150ms 就退出，原来在循环里一看到 pid 就打印「已后台启动」并自己写 `daemon.pid`（留下假 pid，`stop` 停不掉真正在跑的那个）。改为等一个短稳定期再判定，pid 只由 daemon 自己写；daemon 退出时同时清理 `daemon.lock` 与自己的 pid 文件
- **测试**：新增 `test/packaging.test.ts`（4 条）钉住不变量——源码里每个**运行期**裸导入必须声明在 `dependencies`（忽略 `import type`、支持跨行 import）、pi SDK 必须是 dependency 且锁具体版本、`files` 覆盖所有入口、`prepublishOnly` 必须跑 tsc + 单测（217 → 226）

### 说明

- 已在**模拟真实安装**（`npm install <tarball> --omit=dev --omit=peer`）的副本上跑过 22 项行为验证 + CLI 五项：字节预算、卡片 `initial_option`/nonce/`max`/200 项截断、索引增量（冷 6.0s → 热 5ms）、单实例锁、跨进程文件锁、UI 宿主 28 成员、`editor` 对话框、绑定码 crypto/`lockedUsers`、`transport` 握手超时、`doctor`、`start --detach`、被单实例挡住、`register-app` 出码

## [feishu 0.1.1] - 2026-12-08

> 按 pi 1.8.0 / 飞书 SDK 1.77.0 / pi-web 0.21.0 复核后的修复版。daemon 端有启动时序、回调 ack、字节预算三处会真出事的问题，**建议所有 0.1.0 用户升级**。

### Fixed（packages/feishu）—— 按最新 pi 1.8.0 / SDK 1.77 / pi-web 0.21 复核修复（13 项）

- **启动窗口丢消息**：`daemon` 以前是 `channel.connect()` → `runtime.start()`（其中含全量索引扫描，本机 1149 会话实测 6.3s）→ 最后才 `channel.on(...)`；而 SDK 在没有 handler 时仍会把消息写进 SeenCache（`lib/index.js` pushMessage → finally），等于这段窗口的消息被静默吃掉且飞书不再重推。现在 `runtime.start()` 第一件事就是接事件，daemon 改为先 start 再 connect
- **卡片回调超时**：SDK 的 `safety.pushAction` 是 **await handler 之后**才回响应帧，而回调里有整轮 `session.prompt()`（「继续」/「重发」）和最长 10 分钟的对话框 → 飞书 3s ack 预算必超。`cardAction` handler 改为立刻返回、重活丢后台；`#onMessage` 的「transport 已即时 ack」注释同步订正
- **重复点击被静默丢弃**：SDK 对卡片回调按 `(messageId, openId, tag|name|option|value)` 去重 **12 小时**，同一张卡上的「上一页」「返回项目」、「进入」同一项目行、重选同一个模型，第二次点都没反应。按钮回调值统一加 nonce（`cards/build.ts` 的 `cbNonce`），路由不受影响
- **流式正文按字符截断（中文必炸）**：`STREAM_BODY_BUDGET_BYTES` 是 28K **字节**预算，代码却用 `String.length/slice`（UTF-16 码元）比较 —— 28K 中文字符 ≈ 84KB，patch 必然超 30KB 上限且失败被 `.catch(()=>{})` 吞掉。新增 `core/text.ts` 的 `truncateBytes`（按 UTF-8 字节、不切断代理对），patch 失败首次必记日志
- **索引只建一次**：`INDEX_DEBOUNCE_MS`/`FINGERPRINT_QUIET_MS` 一直是死常量（声明了 fs.watch 增量却没实现），daemon 长跑期间终端/pi-web 新建的会话在 `/resume` 里永远看不到。`scanSessions` 支持增量缓存（未变动文件只 stat），`/resume` 前刷新；`/name` 不再全量重扫
- **单实例**：前台模式不写 pid 文件，`/feishu start` 会再起一个 daemon（两个进程各有自己的去重表 → 同一条消息被回两遍）。新增 `core/instance-lock.ts`（`daemon.lock`，O_EXCL + pid 判活 + 崩溃残留接管），前台模式也写 `daemon.pid`
- **`status.json` 撒谎**：SDK 在握手成功后会把 `onError` 吞掉（`connectWebSocket` 里 `if (settled) return`），WS 永久放弃重连时状态仍是 `wsReady:true`。心跳改为读 `getConnectionStatus()`，连续两拍 `failed` 就退出交给 supervisor 重启；同时补 `handshakeTimeoutMs: 15s`（官方：不设可永久挂起）
- **`FEISHU_CONFIG_DIR` 只在 daemon 生效**：`bin/pi-feishu.mjs` 硬编码 `~/.pi/agent/feishu`，设了环境变量后 CLI 看的是另一份 pid/绑定码/日志。CLI 现在读同一个开关
- **`pi-feishu register-app` / `grant-scopes` 一跑就崩**：两个脚本 import 了已从依赖删除的 `qrcode-terminal`。注册流程收敛到 `src/setup/register-cli.ts`（权限清单只有一份，复用 `core/qr.ts`），`scripts/register-app.mjs` 变成 tsx 薄启动器；`grant-scopes.mjs` 改用 `scripts/qr.mjs`；新增 `test/scripts-imports.test.ts` 校验脚本 import 都可解析
- **`select_static.initial_option` 传了 label**：官方语义是「initial_option 必须等于某个 option 的 value」。模型/思考卡因此永远显示「请选择」；`test/cards.test.ts` 的 linter 之前把错误规则固化成了断言，一并订正
- **`bindExtensions` 缺 `onError`**：扩展抛错在 1.8.0 里只派发给 listener，不接就静默丢弃（daemon 里 db/ssh/MCP 的报错进不了日志）。`sdk.ts` 接上并写进 `FEISHU_LOG_FILE`
- **`steer()` 丢 Promise**：1.8.0 返回 `Promise<QueuedInputDisposition>` 且可能 reject，直接丢弃会变成 unhandled rejection 打死 daemon。改为 catch 后记日志
- **UI 宿主缺 16 个必填成员**：`ui-context.ts` 只实现 12/28 个还用 `as unknown as` 掩盖；`ExtensionRunner.setUIContext` 会包一层 `ui.editor(...)`，任何扩展调用就是 `TypeError`。补齐 stub（含 `editor` 走飞书 input 对话框、最小 `theme`），去掉双重断言；卡片按钮带上来的用户文本改走 `parseInbound`，不再把 `/` 开头的文本直接丢给 `session.prompt()`

### Changed（packages/feishu）—— 复核顺带收敛

- **`ownership.json` 加跨进程锁**：终端/pi-web 扩展与 daemon 各自「读→改→整文件 rename」，会互相覆盖登记（丢登记 = 同一会话被两边同时写）。新增 `core/file-lock.ts`（O_EXCL + 短暂重试 + 残留接管），register/release 走锁
- **绑定码改用 `crypto.randomInt`**（原 `Math.random`）；`bind-code.json` 补 `lockedUsers`，重启后按用户锁定不再失效
- **`transport.ts` 删掉两份死配置**：`outbound.streamThrottleMs` 只被 SDK 的 `channel.stream()` 读取（本仓库走 `updateCard` 整卡替换），`safety.batch.text.delayMs` 在 `chatQueue` 关闭时不生效；补 `domain` 支持，daemon 可用 `FEISHU_DOMAIN=lark` 走国际版
- **`configure-bot-menu.mjs` 改用 SDK `Client.request`**：不再手写 fetch + 硬编码 `open.feishu.cn`（Lark 租户会 401）
- **`MODEL_LEVELS` 补 `max`**（pi 1.8.0 的 ThinkingLevel 是 6 档 + `max`）
- **依赖声明**：去掉从未 import 的 `typebox` / `@earendil-works/pi-tui` peer（`*` 会把旧版装进包内），`pi-coding-agent` peer 收紧为 `>=1.8.0`；`doctor` 增加「pi SDK import 冒烟」，光比版本号抓不到 ESM 链接错误
- **测试**：新增 `text` / `file-lock` / `instance-lock` / `scripts-imports` 四组用例（203 → 217），并补 `scanSessions` 增量缓存用例

### Changed（packages/feishu）—— 会话列表改两级导航（项目 → 会话），术语与卡片文案对齐

- **会话列表改两级**：`/resume` 先出**项目列表卡**（`buildProjectListCard`，20 项/页）→ 点项目进**会话列表卡**（`buildResumeCard`，20 条/页，带「返回项目」）。去掉 `select_static` 装项目：本机实测 46 个项目 +「全部」= 47 个选项，第三方实现约 50 个选项即失败（官方无硬上限但不可赌）。会话页 8 条/页 → 20 条/页（1144 个会话下找一条从 140 次翻页降到 57 次）
- **项目排序**：有活跃会话的项目优先（按项目内最新会话 mtime 倒序）；顶部固定「最近（全部项目）」虚拟项——跨项目按 mtime 取前 N，覆盖「接上刚才那条」的高频场景。`/resume all` 直接进该视图；`/resume 关键词` 在项目页标注关键词，进入项目后按名称/首条/项目路径搜索
- **`/switch #序号` 修复**：`lastList` 之前只存 8 条（`slice` 长度），第 9 条永远 `#` 不到；现在存整页 20 条，与卡片可见条目对齐
- **术语收敛（一个动作一个词）**：卡标题「恢复会话」→「会话列表」（与菜单按钮一致）；行内「绑定」→「继续」（= 接着这个会话聊）；「查看回放」→「回放当前会话」（与列表行的「整行=回放」区分）；「模型/思考」「模型与思考」统一为「模型 / 思考」。列表卡 note 修正：原写着「「查看」= 只读回放」但重构后行内已无「查看」按钮，改为「整行点击 = 只读回放 · 「继续」= 接着这个会话聊 · 「返回项目」回上一级」
- **`/help` 与「菜单」拆开**：新增 `buildHelpCard()` 纯文字命令清单（斜杠命令 + 快捷词，零按钮）；`/help`、`帮助` → 命令清单；`菜单`、`menu` → 按钮面板（`buildMenuCard`）。此前三个词指向同一张按钮卡，敲 `/help` 期待命令说明却拿到按钮面板
- **日期标签**：`#dayLabel` 补时分与跨年（「今天 14:06」/「12-05 09:12」/「2025-12-05 09:12」），此前「今天」与「12-05」混排且跨年不显示年份

### Fixed（packages/feishu）—— 会话列表三处「看起来能点、实际没生效」

- **列表空标题**：`title: e.name ?? (e.firstMessage ? … : "（未命名）")` —— `firstMessage` 是空串时 `??` 不兜底，列表出现整行空白（截图第 6 条）；改 `||`
- **「命名会话」不落盘**：此前只写 `bindings.json`，而会话列表标题读的是会话文件里的 `session_info.name`，导致命名后列表标题永远不变。现在走 `session.setSessionName()` 写原生条目（`agent-session.js:3385` → `appendSessionInfo`），并立即 `#rebuildIndex()`；会话未激活时退化为只写本地记录并在回执里说明
- **「从这里重试」是死按钮**：已完成卡的 `fork_last` 回调是空实现（`case "fork_last": return;`），点了没反应。现在回退到最后一条 user 消息之前（`navigateTree`），流式期间提示先 `/stop`

### Changed（packages/feishu）—— 卡片迁移 JSON 2.0，按设计稿 v3.1 重排菜单/列表/模型/确认/消息卡

- **卡片结构**：全面迁移 `schema 2.0`（`body.elements`、按钮 `behaviors` 回调、`config.width_mode`）；废弃的 `note` 改普通文本 `notation`+grey，`tag:"action"` 容器改 `column_set`，按钮不再带 `value`；`flex_mode` 统一 `none`（`stretch` 会把 2×2 按钮在手机上拉成 4 行），删掉 2.0 枚举外的 `horizontal_spacing:"default"`
- **按钮网格**：`buttonGrid()` 改 `none + weighted + width:fill`，单按钮整行；图标改走 `icon:{tag:"standard_icon",token}`（token 逐个核对官方图标库），按钮文字不再带 emoji
- **菜单卡**：9 个动作 → 4 主按钮（2×2）+ `overflow` 5 项（含停止生成）；新增状态块（当前会话/模型）与 header 标签（在线/未绑定/处理中），`#menuState()` 从绑定与活会话注入
- **会话列表卡**：行改 `interactive_container` 描边（`has_border` + blue-100/blue-50，整行=回放）+ 内嵌 `column_set`（左 `weighted` 信息 / 右 `auto`「继续」）；项目维度见上一条两级导航（已不再用 `select_static`）；删除 PC 专属按钮（单份卡片 JSON 无法按设备显隐）
- **模型卡**：按钮墙改双 `select_static`，**选择即生效**（不做暂存+应用：SDK 回调 12h 去重会让 pending 与 UI 不一致），选后 patch 同一张卡刷新副标题与 `initial_option`
- **确认卡**：红 header + red-50 色块；二次确认改**卡内两段**（`dialog_ok` 就地把卡 patch 成确认页 → `dialog_ok2` 才执行），因为 `button.confirm` 只在表单内提交按钮上生效
- **消息卡**：处理中（`buildProcessingCard`，红色全宽停止）+ 已完成（`buildCompletedCard`，3 操作 + overflow 收纳），副标题带耗时/工具次数；`buildQueuedCard` 已备好但轮次切换未接
- **回调路由**：`#onCardAction` 按 `action.tag` 分支——`button` 取 `action.value`，`overflow`/`select_static` 取 `action.option`（`cmd:*` / `m:*` / `l:*` / `p:*`）；不分支这两类组件会静默无响应
- **节流**：`STREAM_MIN_INTERVAL_MS=150`（6.67 QPS，超 `im.v1.message.patch` 单条 5 QPS）→ `CARD_PATCH_MIN_INTERVAL_MS=200`，`#schedulePush` 改用常量并修正注释（原注释引的是 CardKit 的 10 次/秒）
- **测试**：`test/cards.test.ts` 由 7 条断言 1.0 结构改为 15 条，另新增 `card-queue` / `pending-send` / `link-notice` / `log-throttle` 四个纯模块测试与 `runtime-busy` 两条端到端用例（合计 196 条，含项目列表卡/会话列表卡/帮助卡三条新断言），新增 **2.0 结构 lint**（拒绝 schema 1.0 / `tag:action` / `note` / `wide_screen_mode` / 按钮 `value` / `stretch` / `horizontal_spacing:default` / emoji / 非法 `text_size` / 重复 option value / 超 200 组件 / 超 30KB），并先自测 lint 能抓出 1.0 卡片
- **消息三态（#5）**：新增 `core/card-queue.ts` 排队卡账本——一条用户消息一张卡；排队时发「排队中 · 第 N 条」（可清空排队），pi 把 followUp 作为 user 消息 append 时按文本匹配把对应卡 patch 成「处理中」、上一张收尾成「已完成」；不用 `turn_start/turn_end` 判定（一次提问跨多个 turn，会把一个回答拆成多张卡）；abort / clearQueue / settle 都会把滞留卡改成「已取消」；`SessionHost.clearQueue()` 暴露 SDK 的全量清空（单条撤回需重排，暂不做）
- **占用卡重发（#12）**：新增 `core/pending-send.ts`——被占用时把用户刚打的文本按 chatId 暂存 30 分钟（不放按钮 value，长文本会撑爆 30KB），占用卡多一个「重发这条」；取出即删、过期提示重发，反复重试不会丢文本
- **断线通知 + 日志降噪（#7）**：新增 `core/link-notice.ts`（抖动窗口内只发第一张「断开」卡，长时间未恢复由每分钟 tick 补发，恢复时闭环）与 `core/log-throttle.ts`（同一日志窗口内只写一行 + 重复次数汇总，daemon 退出前 flush）；`daemon.ts` 改用 `LogThrottle`，WS 抖动不再把日志刷到几十 MB
- **机器人原生菜单（#8）**：新增 `scripts/configure-bot-menu.mjs`（`pnpm --filter @nsyan/feishu bot-menu`，`--dry-run` 只打印请求体）——走 `POST /open-apis/bot/v3/bot_menu` 千人千面接口，5 项 `/new` `/resume` `/browse` `/model` `/stop`，`behavior.type=send_message` 发的是菜单名，所以 name 直接写命令；`MINIMAL_TENANT_SCOPES` 补 `application:bot.menu:write`（扫码新建的应用不再 403）

## [db 1.3.9 / ssh 0.1.8 / feishu 0.1.0] - 2026-12-08

### Fixed（packages/db、packages/ssh、packages/feishu）—— `ctx.mode` 不可信，确认框在 pi web 里退化成裸 ANSI

- **pi-web 从 0.10 起把 `bindExtensions` 的 `mode` 从 `"rpc"` 改成 `"tui"`**（0.21.0 实测），但它只是个网页壳：`ui.custom()` 会把 TUI 组件 `render()` 成 ANSI 行推给网页。db/ssh 原先只判 `ctx.mode === "tui"` 就调 `custom()`，于是在 pi web 里弹出的确认框变成**裸 ANSI 边框 + dim 提示行，没有按钮、点不了**，SQL/bash 高亮全成乱码色块；而 pi-web 本身的原生确认弹窗（react-markdown + Prism，带高亮/按钮/滚动）被绕过没用上
- **新增 `isRealTuiHost()`**（`db/src/ui/sql-confirm.ts`、`ssh/src/ui/confirm.ts`、`feishu/src/pi/ownership.ts` 各一份）：`mode === "tui"` 且 `ui.custom` 存在，再看 `ui.getAllThemes()` 是否非空——真 TUI 走 `getAvailableThemesWithPaths()`（至少含内置 `system` 主题，实测 3 条），pi-web 恒返回 `[]`。判定为非真 TUI 时退回 `ctx.ui.confirm()`，把同一份 Markdown 交给宿主原生弹窗渲染
- **兼容旧宿主**：没有 `getAllThemes` 的旧版本按 `mode` 兜底（行为与改前一致）；探测抛错或返回非数组也按 `mode` 兜底——宁可当成真终端，也不误判成网页。老的 pi-web 0.9（报 `rpc`）本来就不进该分支，行为不变
- **feishu 会话登记话术修正**：此前 pi-web 会话被登记成 `owner=tui, app=pi`，daemon 想接管时回「该会话正在终端运行，请先在终端 /exit」——用户根本不在终端。新增 `ownershipForHost()`，谎报 `tui` 的 web 壳登记成 `owner=other, mode=web, app=pi-web`，提示语改为「该会话正被 pi-web(pid …) 使用」
- **测试**：db 新增 `isRealTuiHost` 判定矩阵与「pi-web 上下文不走 custom、confirm 收 Markdown」端到端用例（255 → 262）；ssh 同构用例（284 → 285）；feishu 新增判定矩阵、`ownershipForHost` 与「拒绝话术是 pi-web 而非终端」（156 → 159）

### Added（packages/feishu）—— 装完即可在 pi 会话里完成绑定

- **`/feishu` 绑定向导**：装完插件后不再需要背命令或另开终端。向导按三段推进（凭据 → daemon → owner），中断后重进自动跳过已完成部分
- **终端二维码**：`core/qr.ts` 用半块字符（`▀▄█`）把 URL 画成点阵，每字符宽 1 列、高 2 模块，等宽字体下不会错位；已用 `cv2.QRCodeDetector` 实测可解码。取代原先 `qrcode-terminal` 的 ANSI 背景色方案（在 pi 的 TUI 里会被 Markdown/Text 组件的换行处理弄乱）
- **超链接与自动开浏览器**：`ui/render.ts` 输出 OSC 8 超链接（遵循 `PI_HYPERLINKS`，不支持的终端退化成纯文本 URL）；`setup/browser.ts` 按平台 `open` / `cmd /c start` / `xdg-open` 自动打开确认页，无 GUI 环境（Linux 无 `DISPLAY`）优雅退化
- **扫码建应用进向导**：`setup/register-app.ts` 把 `scripts/register-app.mjs` 的能力搬进会话，权限/事件/卡片回调清单与脚本版一致；扫码人可一键设为 owner
- **`pi-feishu bind`**：只重发绑定码（码过期时的常见操作），不再需要重跑整个 `setup`
- **README**：新增 `packages/feishu/README.md`（安装 → 绑定三步 → 飞书内用法 → 加白 → 冲突仲裁 → CLI → 故障排查 → 安全模型）

### Fixed（packages/feishu）—— 装完跑不起来的四个阻断点

- **`tsx` 在 `devDependencies` 里**：`pi install npm:` 只装 `dependencies`，daemon 用 `node --import tsx src/daemon.ts` 启动时直接 `ERR_MODULE_NOT_FOUND`。已挪进 `dependencies`；`bin` 侧另加了 jiti 回退与可执行的修复提示
- **缺 `bin` 字段**：`bin/pi-feishu.mjs` 装完不进 PATH。已补 `"bin": { "pi-feishu": "./bin/pi-feishu.mjs" }`
- **`files` 里的 `README.md` 不存在**：`npm publish` 会报缺文件。已补 README 与 `LICENSE`（`LICENSE` 同样在 `files` 里但目录内没有）
- **`doctor` 把 pi 版本写死成 `=== 1.8.0`**：用新版 pi 的人一律被判 ❌。改为「≥ 1.8.0」

### Fixed（packages/feishu）—— 绑定链路的两个真实缺陷

- **daemon 只在启动时读一次绑定码**：向导与 CLI 都是「先起服务、再发码」，而 daemon 的 `#loadBindState` 只在 `start()` 里调一次，导致启动后生成的码永远校验不过（报「无进行中的绑定码」）。现在每次校验前从磁盘重读；该契约抽到 `core/bind-code.ts` 并补了回归用例（含反证：沿用旧状态机必然失败）
- **daemon 忽略传入的配置目录**：`defaultPaths()` 硬编码 `~/.pi/agent/feishu`，向导/测试传自定义目录时 daemon 仍读写默认位置，`status.json` 落不到预期路径。新增 `FEISHU_CONFIG_DIR` 与 `pathsFromConfigDir()`
- **`status.json` 从未被写入**：`/feishu status` 与向导要的「真在线」证据（`wsReady` / `lastSeenAt` / `ownerBound`）此前无人写。daemon 现在在启动、WS ready、退出、每分钟心跳时原子写
- **`#handleMessage` 里重复 `saveConfig` 两次**：绑定成功时同一份配置写了两遍。已去重

### Changed（packages/feishu）—— 包元数据对齐 db/ssh

- `@earendil-works/pi-coding-agent` 从 `dependencies` 移到 `peerDependencies: "*"`（宿主提供，实装副本会产生重复运行时模块，pi 会对这种 manifest 报警告），补 `@earendil-works/pi-tui`、`typebox`
- 新增依赖 `qrcode-generator`（纯 JS 无依赖，只有编码，不含终端渲染）；移除 `qrcode-terminal`
- **测试**：新增 `qr` / `setup` / `wizard` / `render` / `credentials` / `bind-code` 六个测试文件，测试 80 → 156

### Fixed（packages/db）—— Redis 切库误判与结果形状

- **`SELECT <db>` 切库被误判为写**：`SELECT` 不在读白名单里，于是可写模式下索要 `reason`、只读模式下直接被拦。现将其列为**会话命令**：既不算写、也不被只读模式拦
- **`SELECT` 前缀夹带写命令被整体放行**：`SELECT 15 FLUSHALL` 此前只要认了前缀就整条放行。现改为**先剥前缀、再按剩余命令判定**，`FLUSHALL` 仍命中恒拒
- **`SSCAN` / `HSCAN` / `ZSCAN` 未进只读白名单**：只读模式下对 hash / set / zset 做增量遍历被误判为写。三者已补入白名单
- **`SELECT` 前缀没落到本次建连的 `dbIndex`**：插件每次查询都新建连接，此前切库只打了标签、实际仍连原库。现 `SELECT n` 真正作用于本次建连

### Added（packages/db）—— Redis 结果按命令成形

- 新增 `shapeResult`：`SCAN`/`SSCAN`/`HSCAN`/`ZSCAN` 把**游标单独一列、元素逐行展开**（此前游标与 key 数组挤在一格 JSON 里）；`HGETALL` / `ZRANGE ... WITHSCORES` 配对成列；`INFO` 按行拆分
- **测试**：新增 `SELECT` 判定矩阵、`shapeResult` 形状与 `executeOn` 切库回归用例，测试 238 → 255

### Changed（packages/ssh）—— `timeoutSec` 改为空闲超时

- **超时语义从「总时长上限」改为「空闲超时」**：此前是一个从命令启动开始计时的 `setTimeout`，到点就杀，于是持续有输出的长任务（构建、`logrotate -d`、服务启动日志）会在总时长到达那一刻被误杀，而真卡住的命令又要白等满整个上限——模型只能靠猜一个大值（300 / 900）来规避前者，代价是后者更严重。现在收到任何输出（stdout 与 stderr）都重新计时，只有连续 N 秒一个字都没有才判定卡住并杀进程组
- **默认值 120s → 60s**：绝大多数命令几十毫秒就返回，命令退出即返回，`timeoutSec` 是上限而非等待时长；上限仍为 3600s，另加 **1 小时绝对硬顶**（防止 `tail -f` 这类永远有输出的命令无限占着通道）
- **新增 `core/timeout.ts`**：`idleTimeoutMs`（秒入参，给 runtime 用）与 `clampIdleMs`（毫秒入参，给传输层用）两个收口函数，加 `startIdleTimer` 看门狗。两条入口单位不同是有意为之——早期直接把毫秒喂给按秒解析的函数，80ms 被当成 80s
- **`ExecOutcome.timeoutReason`**：`idle` / `ceiling` 两种原因分开上报，结果文案从笼统的「超时或中止」改为「空闲超时：连续 Ns 没有任何输出，已杀进程组」/「撞到 1 小时硬顶」
- **openssh 传输到期自行 settle**：本地 `ssh` 进程被 `SIGTERM` 后，它派生的子进程可能仍占着 stdout/stderr 管道，`close` 要等管道 EOF 才触发，调用方会一直挂着。现在到期立即收尾，2s 后补 `SIGKILL`
- **`waitFor.timeoutSec` 改为可选**，缺省 60s；确认框与 `ssh_exec` 描述/guideline 同步说明「这是空闲超时，不确定就省略，不要填大值」
- **测试**：新增 `timeout.test.ts` 13 条（默认值、非法值退回、上限、touch 续期、续期后静默仍到期、硬顶报 `ceiling`、stop 后不复活、毫秒/秒单位）；`ssh2.test.ts` 新增 4 条（持续输出不杀、静默才报 `idle`、stderr 也算进展、断线不误报 `timeoutReason`）；`openssh.test.ts` 用假 `ssh` 脚本驱动真实 spawn 路径新增 3 条；测试 264 → 284
- **已知瑕疵**：「撞到硬顶时报 ceiling」这条用例是时间敏感的（`idleMs: 20` / `ceilingMs: 100`，靠 20 次 `tick(10)` 累加），事件循环抖动时定时器会提前一拍判成 `idle`，实测约 10% 偶发失败。与被测逻辑无关，待后续改用假定时器或放宽阈值

### Changed（packages/ssh）—— 传输进度带 MB 与百分比

- 新增 `core/format.ts` 的 `formatBytes` / `formatProgress`，按 1024 进制输出 MB 并带百分比
- `ssh_put` 进度与结果文案从裸字节数改为「已传 12.0 MB / 40.0 MB (31%)」
- `ssh_get` 进度文案改用「已下载」动词，结果改为「已下载 40.0 MB」
- `ssh_deploy` 上传步骤与 5% 进度统一走同一格式化，不再只报百分比
- **测试**：新增 `format.test.ts` 9 条，覆盖单位边界、99% 不提前满、超报收口与 total 未知，测试 255 → 264

## [ssh 0.1.7] - 2026-12-03

### Fixed（packages/ssh）—— 命令分级误判与进度节流

- **文件名/参数位被当成命令，误判为破坏性**：`pkill`/`killall`/`shred`/`unlink`/`rsync`/`docker exec`/`git push` 这批规则是用全文子串匹配写的，于是 `ls /srv/unlink`、`cat unlink.conf`、`grep -c shred /etc/app.conf`、`grep -r "docker exec" /var/log/syslog`、`find / -name '*.tar'` 全部被判成破坏性/写——只读模式下正常排查直接被拒。现新增**命令位解析**（`segmentInvocations`）：按 `;` `&&` `||` `|` 切段，剥掉 `VAR=x` 赋值与 `sudo`/`nohup`/`env`/`nice`/`time`/`command`/`exec` 前缀，取 basename 作动词，动词型规则一律按 `verb + args` 匹配
- **限定命令位后不能漏判混淆绕过**：`bash -c "pkill -f java"`、`nohup sh -c 'rsync -a --delete /a/ /b/'`、`echo $(rm -rf /var)` 这类把命令藏在引号或 `$()` 里的写法，仍按嵌入命令继续扫（`embeddedCommands`），回归用例已固定
- **边界判定修正**：`rsync --dry-run` 不落盘、`wget --spider` 只探测、`wget -O /dev/null`、`curl -o/tmp/f` 贴写形式（旧正则的 `(?:\s|$)` 边界会漏判）、`curl -sfo /dev/null` 健康检查用法——前者不再判破坏性，后者不再误判为写
- **`ssh_put`/`ssh_get` 进度节流失效**：节流条件是「时间 < 100ms **且** 增量 < 8KB」，而 SFTP 块 32~64KB 远超增量阈值，增量条件恒真 → 每块都上报一次（实测刷屏）。现只按时间节流（约 10 次/秒），完成时必报最后一次；`total` 未知时不再渲染 `已传 5/0`
- **`ssh_get` 补下载进度**：此前下载全程无输出，大文件「看起来卡死」。现走 ssh2 `fastGet` 的 `step` 回调；`ssh_deploy` 上传按每 5% 报一步

### Fixed（packages/ssh）—— 断线退出码

- **通道无 exit-status 关闭时渲染出「退出码 undefined」**：ssh2 的 `_exit.code` 初始是 `undefined` 而非 `null`，没收到 exit-status 就关通道时 `close` 事件不带参数，而上层靠 `exitCode === null` 判超时——判定全部漏掉，模型看到的是 `退出码 undefined`。现传输层归一化为 `null`，审计侧再补 `?? null` 防 `JSON.stringify` 静默丢字段
- **新增 `connLost` 断线感知**：连接断开时 client 的 `close` 先于 channel 的 `close`（ssh2 的 socket close 处理里 `emit('close')` 在 `chanMgr.cleanup` 之前），用这个顺序区分「连接中断（结果未知，远端命令可能仍在运行）」与「超时或中止」。openssh 传输侧 `connLost` 恒为 `false`——`ssh` 进程断线固定以 255 退出（例外：被 SIGKILL 时 `code` 为 null，会渲染成超时，低概率接受，已在注释写明）
- **`ssh_exec` 的 `timeoutSec` 说明补默认值**：默认 120s、上限 3600s，超时会杀掉远端命令的进程组

### Changed（packages/ssh）

- **测试**：`policy.test.ts` 新增误判回归（9 条文件名/参数位用例）与只读用法（4 条 `--spider`/`/dev/null`/`-o/tmp/f`）、嵌入命令命中（3 条）；`ssh2.test.ts` 新增断线归一化用例；测试 214 → 255

## [db 1.3.8] - 2026-11-19

### Fixed（packages/db）—— 真机测试抓到的 P0

- **`EXPLAIN ANALYZE <DML>` 在 `confirm_before_exec=never` 下会被直接执行**：`EXPLAIN` 属于读白名单首关键字，`isHighRiskStatement` 于是走了「读语句副作用」分支，而该分支没有 `EXPLAIN ANALYZE` 规则 → `highRisk=false` → never 策略直执行。**`EXPLAIN ANALYZE DELETE/UPDATE` 会真正执行删除与更新**。只读模式（`isAllowed` 内的 `isWriteStatement`）拦得住，所以纯单测没暴露；必须断言「可写 + never」这条路径才能复现。现已把 `EXPLAIN` 单列进高风险判定
- **测试**：`sql-write-detection.test.ts` 新增「EXPLAIN ANALYZE：可写模式下也不得直执行」三组用例（含 `EXPLAIN (ANALYZE, BUFFERS)` 变体、`EXPLAIN <SELECT>` 不误伤、普通 DML 豁免未被误扩大），测试 235 → 238

## [db 1.3.7] - 2026-11-19

### Security（packages/db）—— 只读模式真的拦得住写

- **读写判定从「写黑名单」改为「读白名单」**（`src/core/sql-text.ts`）：此前只认 15 个写关键字，实测 `COPY … FROM` / `COPY … TO PROGRAM` / `GRANT` / `REVOKE` / `SET`（含解除只读）/ `RESET` / `VACUUM` / `ANALYZE` / `DO $$…$$` / `SELECT … INTO OUTFILE` / `EXPLAIN ANALYZE <DML>` / `ATTACH DATABASE` / `COMMENT ON` / `USE` / `BEGIN` 等**全部被判成读**——`ai_readonly=true` 时直接执行、`confirm_before_exec=write` 时连确认框都不弹。现在只有 `SELECT`/`WITH…SELECT`/`SHOW`/`DESCRIBE`/`EXPLAIN <SELECT>`/`VALUES`/`TABLE`/`HELP` 算读，白名单之外一律按写（与 MongoDB、Neo4j 家族早已采用的白名单姿态对齐）
- **读语句的副作用单独收口**：`SELECT … INTO OUTFILE`/`INTO <表>`、`FOR UPDATE`/`FOR SHARE`/`LOCK IN SHARE MODE`、`EXPLAIN ANALYZE <DML>`，以及 `nextval()/setval()/pg_read_file()/lo_import()/dblink_exec()/pg_terminate_backend()` 这类带服务端副作用的函数一律按写
- **高风险写不吃「不确认」豁免**：新增 `Verdict.highRisk`，DDL / 授权 / 会话设置 / 写文件 / 副作用函数在 `confirm_before_exec=never` 下**仍会弹确认框**（普通 DML 仍按 `never` 直执行）。MongoDB 侧只有 `insert/update/delete/findAndModify/bulkWrite` 算普通写，索引/用户/权限/重命名/未知命令均按高风险；Neo4j 侧 `CREATE/DROP/MERGE/DETACH/FOREACH/TERMINATE/LOAD CSV` 按高风险
- **拒绝理由带判定依据**：只读拦截不再是裸的「非查询语句」，而是「（写语句 GRANT）」/「（EXPLAIN ANALYZE 会真正执行被分析的语句）」/「（查询语句带有写副作用…）」
- **文档口径与实现对齐**：「DROP TABLE 始终禁止」改为「DROP TABLE/DATABASE/SCHEMA 恒拒；其余 DDL/授权/会话设置属高风险写，`never` 策略也确认」（系统提示、工具 description、USAGE.md 三处同步）

### Fixed（packages/db）

- **写审计改为生产连接 fail-closed**：`appendAuditLog` 现在返回是否真的落盘；`envTag=prod` 与强制只读连接的写操作**先写审计再执行**，写盘失败则拒绝执行（此前审计失败静默降级，「可追溯」只是配置项）。普通连接仍按 `audit_enabled` 开关，失败不阻断主流程
- **`/db` 菜单的「执行查询」补上审计**：此前菜单路径改数据完全无记录，现在与工具路径共用同一份审计入口
- **配置落盘改原子写**：`saveConfigs` 走 tmp → chmod 0600 → rename，内容未变则跳过（此前直接 `writeFileSync`，写一半崩溃就留下截断 JSON）；新增 `loadConfigsStrict()`，文件损坏时**抛错而非返回空数组**——否则用户随手保存一次就把全部连接（含明文密码）覆盖掉。所有写盘入口（新增/复制/编辑/删除/设默认/扫描建连）已切到严格读
- **导出文件改 0600**：查询结果落盘 `/tmp` 的 CSV/JSON 此前是默认 0644（内容可能含身份证号、手机号），与 `db-configs.json` 同等级别处理
- **`recordLastUsed` 节流 60 秒**：此前每次查询成功都全量重写含明文密码的 JSON，高频查询下是纯写放大且无锁并发有丢更新风险
- **关系型驱动补连接超时**：pg 加 `connectionTimeoutMillis`/`query_timeout`，mysql 加 `connectTimeout`，DM 加 `connectTimeout`（此前 `doConnect(config, _timeoutMs)` 把超时参数整个丢掉，内网防火墙丢包时会挂到 TCP 默认超时，用户只看到「正在执行查询…」）
- **ES 信封不再丢条件**：`_count` 此前忽略信封里的 `query`（恒返回全量文档数），`_mget` 的 `docs` 恒为空（永远返回空结果）；信封顶层的 `index`/`size` 现在是通用字段，送给端点前摘掉

### Changed（packages/db）

- **删除死代码**：`Dialect.fingerprints`（urlPatterns + configKeys）在扫描改 AI 驱动后已零消费者，10 个方言还在维护它，已整体移除；`BigDataDialect.sessionPrefix` 声明后从未被读取，一并删除
- **测试**：新增 `sql-write-detection.test.ts`（白名单姿态 / 高风险标记 / dollar-quoted 块 / 四家族只读拦截，20 例）、`policy-hardening.test.ts`（highRisk 通道 / auditRequired / 审计 fail-closed，12 例）、`config-atomic.test.ts`（原子写 / 损坏检测 / 导出权限，5 例），测试 189 → 226
- **e2e 脚本**：新增 `scripts/e2e-live.mts`（用本机真实连接跑测试连接/列表/结构/查询/只读拦截）、`scripts/e2e-tools.mts`（mock 宿主装载扩展，验证工具层拦截、理由校验、审计顺序）、`scripts/e2e-write.mts`（临时 schema 内跑完整 DDL+DML 并清理，确认收紧后合法写仍能执行）

## [ssh 0.1.6] - 2026-11-19

### Fixed（packages/ssh）—— 随包的两个 skill 从未生效

- **两个 skill 都缺 frontmatter，被 pi 的 loader 静默丢弃**：`skills/deploy/SKILL.md` 与 `skills/remote-ops/SKILL.md` 自 0.1.0 起就没有 YAML frontmatter，而 loader 对没有 `description` 的 skill 只产出一条 `description is required` 诊断后丢弃（**不抛错**）——启动时那两行 warning 就是它们，部署与远端操作纪律从未进过模型上下文。现已补齐 `name` + 写明「何时使用」的 `description`
- **删除 `remote-ops` skill**：8 条内容里 4 条与工具常驻提示逐字重复（`ssh_exec`/`ssh_put`/`ssh_sudo` 的 `promptGuidelines`），2 条是运行时自己会说的话（`core/guard.ts` 的「没有 job control 也没有 setsid」警告、`transports/ssh2.ts` 的 50KB/2000 行截断），边际价值接近零。其独有的两条规则改为常驻提示：`ssh_host_save` 补「未知主机密钥先核对 SHA256，别用 `acceptNewHostKey` 跳过」，`ssh_exec` 补「FTP/FTPS 主机只能传文件」
- **`deploy` skill 瘦身为 5 条**：只留真正独有且会造成事故的纪律（不要用 `ssh_exec` 拼 `rm` 冒充部署、先 `dryRun` 看剧本、布局只从主机配置读且改布局用 `/ssh edit`、自动回退后不要盲重试同一个包、`release`/`file` 两种回滚与 FTP 无部署能力），去掉 `60s`、`50KB/2000 行`、`.pi-ssh-backup` 这类会随代码漂移的写死常量；其中旧文案里 `.pi-ssh-backup` 的查找顺序本就是反的（`runtime.ts` 实为先同目录 `.bak.*` 再 `.pi-ssh-backup/`）
- **测试**：新增 `test/skills.test.ts`，用 pi 自己的 `loadSkillsFromDir`（真实 loader，不是手写 YAML 校验）断言只加载到 `deploy`、`diagnostics` 为空，并校验 `description` 写明何时使用——「缺 description 被静默丢弃」从此有回归拦截，测试 212 → 214
- **文档**：根 `README.md` 目录树 `skills/{remote-ops,deploy}/` 同步为 `skills/deploy/`

## [ssh 0.1.5] - 2026-11-18

### Fixed（packages/ssh）

- **部署失败后残留半成品 release 目录**：`ssh_deploy` 上传成功后、切软链之前的任何一步失败（压缩包成员越界、解包失败、`tar -tzf` 读不出成员），此前直接抛错走人，远端留下 `releases/<ts>` 与 `releases/<ts>.part`。**守卫本身是对的**（越界包在解包前就被拒绝，实测无文件逃逸），但残留的空 release 目录会被 `ssh_rollback` 当成有效候选、也会被 `keepReleases` 算进配额——下次回滚可能切到一个空目录。现新增 `discardPartialCommand(plan)` 并在该区间包 `try/catch`，失败即清掉**本次** `releaseDir` 与 `.part`；只针对本次 `releaseId`，不用通配、不碰 `releases/` 里的其他版本
- 回归测试：新增 3 条（只删本次两个路径且不含通配、自定义 `releasesDir` 跟着走、路径含单引号时正确转义），测试 209 → 212；真机复测：越界包被拒后 `releases/` 残留 0、无逃逸文件

## [ssh 0.1.4] - 2026-11-18

### Fixed（packages/ssh）—— `/ssh` 面板代码审查发现的 8 个缺陷

面板 0.1.2/0.1.3 的 33 项单测全绿，但**没有一条覆盖「实测失败 / 同名冲突 / 复制后改名」这些组合路径**。用脚本把写盘路径逐条实跑后发现问题：

**P0（丢数据 / 让主机连不上）**

- **编辑时输错密码 → 旧密码被永久销毁**：`finishDraft` 在实测**之前**就把新密码写进 `ssh-secrets.json` 的正式键，实测失败后 `deleteSecret(finalName)` 删掉的正是那个键——而配置里原有的 `secretRef` 指向同一键，主机直接失去凭据（实测：`OLDPW` → `undefined`，配置仍是 `file:...#web`）。`updateCredentialInteractive` 同病。现改为**先写 `<name>.pending-<随机>` 临时键 → 实测通过才转正 → 失败只删临时键**，旧密码全程不动
- **「从现有复制」静默覆盖同名主机**：`delete next.hosts[name]; next.hosts[name] = copy` 等于无确认覆盖（实测把 `db` 复制成 `web`，原 `web` 的地址与 id 全被换掉，活动主机指针还指着它）。现走 `resolveName`，与新增/编辑一致（覆盖 / 自动改名 / 跳过）
- **复制出的主机共用同一个 `secretRef`**：复制只换 `name`/`id`，凭据引用原样带过去，两台机器指向同一个 `#web`。接着编辑副本改名并「沿用已保存的密码」时，`deleteSecret(oldName)` 把来源主机的密码删了（实测：`web` 密码变 `undefined`，副本拿到了密码）；`/ssh rm web` 同样会连带删掉副本的凭据。现新增 `secretRefKey`/`otherReferences`/`migrateSecret`：复制时把密码复制成新键，改名迁移前先查还有谁在用旧键，**有别人用就只复制不删**

**P1（功能不对 / 会崩）**

- **新增 FTP/FTPS 主机从不问密码**：`askAuth` 对 ftp/ftps 直接 `return { authKind: "password" }`，不带密码字段，`readSecret` 一次都没调用——存下来的主机没有任何凭据，`testProfile` 却报成功。现 ftp/ftps 也走掩码输入（编辑时可选「沿用已保存的密码」），没密码就不保存
- **编辑时清空端口无法回到默认 22**：`port: port ?? current.port` 把空输入回落成旧值，2222 永远改不回 22。现 `port` 区分「没动过（undefined）」与「清空了（null）」，`buildProfile` 用 `"port" in input` 判断
- **审计文件末尾被截断 → 面板抛未捕获异常**：`readAudit` 逐行 `JSON.parse`，进程被杀/磁盘满留下的半行会抛 `SyntaxError`，`/ssh log` 与面板「审计日志」直接崩且无提示。现 `showAudit` 捕获并给出可操作提示（文件路径 + 可能原因 + 处理建议）
- **单主机 + 无活动主机时 `/ssh exec` 空跑**：`name ?? file.activeHost ?? pickHost(...)` 会弹出选择框，而旧版靠 `runtime.allowActive` 直接打唯一那台（实测：弹框 = true，执行次数 = 0）。现补上「只有一台时直接用它」，与旧行为一致
- **编辑时无法取消 prod 标签**（安全相关）：`withProdTag(..., false)` 算出 `undefined`，但 `buildProfile` 的 `tags: input.tags ?? existing?.tags` 把 `undefined` 当「没传」回落成旧值——用户以为取消了生产标记，实际破坏性操作仍走强制 reason + 禁止写授权。现 `buildProfile` 用 `"tags" in input` 判断

**其他**

- **`parseHostSpec` 放过畸形输入**：`host:abc` → 整串当主机名、`a@b@c` → user=`a@b`、`host:` → 主机名带冒号，全部静默接受。现非数字端口、用户名含 `@`、未闭合方括号一律返回 `null`；裸 IPv6（`::1`）仍正常接受
- **策略菜单每轮刷一条 notify**：进出 4 轮产生 5 条消息（pi web 下是 5 个 toast），当前值已在 `select` 选项里。现只在保存后提示一次
- **`buildHostList` 的映射存 `profile.name` 而不是 hosts 键名**：手改 JSON 或旧版迁移后键名与 `name` 不一致时，选中后查不到 `hosts[...]`，操作静默 no-op。现按 hosts 键名索引
- **`runHostPanel` 用 `endsWith("活动主机")` 同时命中两个选项**：靠 `setActiveInteractive` 内部再判当前状态兜住，改为显式分支

### Changed（packages/ssh）

- **测试**：`test/panel.test.ts` 32 → 47 项，新增 15 条回归——实测失败不销毁旧密码（编辑 / 更新凭据两路）、成功时临时键转正且无残留、复制到同名先问（跳过 / 自动改名两路）、复制不共用凭据、副本改名不带走来源密码、删除不删别台在用的凭据、FTP 必问密码（成功 / 拒绝两路）、端口清空回默认、坏审计行不崩、单主机 exec 不弹框、取消 prod 标签、键名与 name 不一致时正确索引；测试 194 → 209
- 版本号 0.1.3 → 0.1.4

## [ssh 0.1.3] - 2026-11-18

### Fixed（packages/ssh）—— 第二轮真机全功能回归发现的 4 个 bug

同一台真机（Ubuntu 20.04 + dash + root + setsid，`10.2.9.58`）按设计文档 §8/§9 逐项跑 13 个工具与两条传输，覆盖部署/回滚/看门狗/策略/审计/隧道。完整记录见 `docs/superpowers/reports/2026-11-18-ssh-e2e-test-report.md` §10。

- **确认框不显示执行理由**：`runtime.ts` 的 `ask(ui, title, message)` **签名里没有 reason 参数**——`ssh_exec`/`ssh_sudo`/`ssh_deploy`/`ssh_rollback` 拿到 `params.reason` 后只往审计里写，确认框正文只有标题和命令。用户被要求确认一个动作，却看不到「为什么执行」。现 `ask()` 改为收结构化 `RemoteConfirmInfo`，9 个调用点全部透传 `reason`；回退路径 `plainMessage()` 也保证理由排在最前
- **确认框把多行命令挤成一行**：`ask()` 把命令当**纯文本**塞进 `ctx.ui.confirm`，而宿主确认框是 SelectList，单个换行会被折叠成空格——`set -e\nTS=...\nrm -rf ...` 糊成一坨，人没法核对多行脚本。现新增 `src/ui/confirm.ts`（展示层纯函数 + 弹窗）：TUI 走 `ctx.ui.custom` + pi-tui `Markdown` → `highlightCode`（Enter 执行 / Esc 取消），RPC/pi-web 走**同一份 Markdown**（react-markdown + Prism 同样高亮）；结构为 引用块(理由) + 列表(分级/主机/影响/传输/超时) + 代码块(命令，带 `bash` 语言标记、换行完整保留) + 引用块(警告)；围栏按内容最长反引号串自动加长防撑破
- **中文输出被切成替换符（U+FFFD）**：SFTP/exec 的 data 块边界与字符边界无关，逐块 `chunk.toString("utf8")` 会把一个 3 字节汉字切成两半、两块各解出一个替换符。实测 `ssh_read` 读 600KB 中文返回 174762 字符且含大量 U+FFFD（根因**不是** `clipUtf8`，它本身正确）。现 `ssh2` 的 read/exec/stdout/stderr 与 `openssh` 的 exec/scp/sftp 全部改用 `StringDecoder` 续接，`close` 时 `end()` 冲掉残留半字符；修复后同一文件读出 174762 个完整汉字、零替换符
- **只读模式漏放写命令**：`classify()` 没识别 `mkdir`/`touch`/`ln`/`git checkout -- .`，**只读模式下 `mkdir -p /tmp/x1` 直接执行成功**，等于「只读」承诺失效。现补 4 条规则；`git checkout` 区分切分支（读）与覆盖工作区文件（`-- .`、`-- file` 为写）

### Added（packages/ssh）

- **openssh 传输的 `test` 报出真实指纹**：此前恒返回空串（代码注释写的是「指纹不经我们手」），用户在用 openssh 时无法对照 `ssh-keygen -lf`。现新增 `scanHostKeyFingerprint()` 用 `ssh-keyscan` 取密钥原文，再算与 ssh2 同一个 SHA256；**按 ed25519 → ecdsa → rsa 排序**——同机多把密钥时 `ssh-keyscan` 的输出顺序不保证，不排序会让两条传输报出不同指纹，用户会误以为密钥变了。实测两条传输现在报出完全一致的 `SHA256:Gi3H0…`

### Changed（packages/ssh）

- `package.json` 补 `@earendil-works/pi-tui` peer/dev 依赖（TUI 自定义弹窗的组件来源，与 db 插件一致）
- **测试**：新增 `test/confirm.test.ts`（10 项：理由前置、多行理由合并、命令换行保留、围栏加长、反引号转义、标题拼接）与 `test/utf8.test.ts`（5 项：钉住「朴素逐块 toString 确实会坏」这个前提 + `StringDecoder` 在 1/2/3/5/7/11/13 字节切块下均无损 + 600KB 中文）；`test/policy.test.ts` 补 6 条漏判回归；`test/openssh.test.ts` 补密钥类型偏好；测试 149 → 182
- 版本号 0.1.2 → 0.1.3

### Docs（回归基线）

- **新增 `docs/superpowers/reports/ssh-regression-checklist.md`**：升级回归手册——每次发版前用**真实安装的插件 + 真实服务器**逐条勾选。含环境要求（必须是 dash 远端，bash 测不出 `set -m` 假成功）、凭据纪律（全程用密钥，不把密码写进命令/对话）、装真包并验证「不是占位空壳」的步骤，以及 10 个章节的可勾选清单：主机管理与面板（10 小节）、执行与输出、**确认框渲染（人眼检查）**、策略与审计、传输（ssh2/openssh/FTP）、部署与回滚、看门狗、隧道、扫描建连、收尾
- **测试报告补 §11**：明确交代 `0.1.2` 面板的验证边界——33 项单测覆盖逻辑与路由（含 4 条写盘边界回归），但**交互与渲染没有真机记录**（假 `ctx.ui` 测不出菜单分支错位、pi web 降级、掩码退化、多级菜单死循环、长标题撑破）。这是已知验证缺口，已列入手册 §1 而不是假装覆盖过

### 已知限制（本轮未修，已写进报告）

- **命令内部自己 `setsid` 派生的进程会逃出看门狗进程组**：普通超时、`nohup`、`&` 派生都能清掉，但 `setsid sh -c '…' &` 建了新会话，`kill -TERM -$pid` 打不到它。彻底解决需要 cgroup 或 `pkill -P` 递归，代价与收益待权衡

## [ssh 0.1.2] - 2026-11-18

### Added（packages/ssh）—— `/ssh` 管理面板（对齐 db 插件）

此前 `/ssh` 无参数只发一条 `ctx.ui.notify`，在 pi web 里就是右上角一个瞬时 toast，没有任何可点的东西，用户只能背子命令（截图反馈）。db 插件用的是 `ctx.ui.select`，TUI 与 pi web 都会渲染成可选的对话框。现补齐同形态的面板：

- **新增 `src/ui/panel.ts`**（不 import 任何 pi 模块，只用 `ctx.ui` 的 select/confirm/input/notify，TUI 与 RPC 走同一份代码）
  - **两级菜单**：`SSH 管理（N 台，活动 xxx）` → 主机列表 / 切换活动 / 新增 / 扫描建连引导 / 测试全部 / 策略设置 / 审计日志 / 本机体检；选中主机进二级菜单：测试、详情、设为或取消活动、加/去 prod 标签、更新凭据、编辑连接信息、编辑部署布局、执行命令、会话写授权、该主机审计、删除
  - **子命令与面板同一套流程**：`handleSshCommand` 统一路由，`/ssh add|edit|rm|use|test|log|config|doctor|grant|exec` 全部复用面板函数，不再出现「命令能改、面板不能改」的分叉
  - **新增子命令**：`/ssh config`（只读模式 / 确认级别 / 恢复默认，写回 `policy` 并与 `runtime.policyOf` 同缺省）、`/ssh doctor`、`/ssh testall`、`/ssh scan`（引导语）、`/ssh log [主机|条数]`
  - **新增主机支持传输选择**：auto / ssh2 / openssh / ftp / ftps（含隐式 TLS 与跳过证书校验），新增「从现有复制」——此前 FTP/FTPS 只能手改 JSON
  - **认证可选**：密钥 / 密码（掩码输入，不进口语记录）/ ssh-agent；换认证方式时清掉另一路的引用，不留孤儿
  - **写盘纪律与工具侧一致**：先实测连接再写盘，未知指纹先摆出来核对（拒绝 = 不保存）；密码先落 0600 文件，失败或改名时对齐/回滚凭据引用，不残留孤儿密码；改名时旧键与活动主机指针一并迁移
  - **编辑不抹配置**：`buildProfile` 以 `existing` 为底，改地址不会丢掉 `id`/`createdAt`/`deploy`/`defaults`/`tags`
  - **部署布局可视化编辑**：root / releasesDir / currentLink / sharedDir / restartCmd / healthCmd / keepReleases；留空 root = 清除布局
  - **审计按主机过滤**：不带参数先选范围（全部 / 单台），长命令截断到 80 字符
- **纯函数与路由单测**：新增 `test/panel.test.ts`（32 项）——`parseHostSpec`（含 IPv6 `[::1]:22` 与端口越界）、`withProdTag`、`hostSummaryLine`/`buildHostList`（活动主机置顶）、`authSummary`（密码只说有没有保存）、`hostDetailLines`、`policyLines`/`effectivePolicy`、`auditLines`（过滤/截断/退出码）、`buildProfile`（编辑保留字段、换认证清引用）、`describeTestResult`，以及用假 `ctx.ui` 跑通 `/ssh` 无参开面板、`ls`/`config`/`rm`/`use`/`grant`/未知子命令的路由与写盘；另有 4 条写盘边界回归——同名冲突改名时密码只落最终名字、编辑改名时密码条目与活动指针一起迁移、传输方式按名字解析（不被「（当前）」后缀带偏）、实测失败不写盘且回滚已写入的密码；测试 149 → 181
- **文档**：`packages/ssh/README.md` 的 `/ssh` 章节改为面板两级菜单树 + 子命令表，「已知限制」删掉已实现的 `scan`/`config` 与手改 JSON 两条

### Fixed / Added（packages/ssh）—— 确认弹窗对齐 db 那份并补上滚动

`src/ui/confirm.ts` 此前只在工作区，未随包发布；已发布的 0.1.1 里没有 `src/ui/`，所以线上看到的仍是纯文本 `confirm`。本版补齐并反向借鉴 db 的 `confirmSqlExecution`：

- **视口滚动**（db 那份没有）：`deploy`/`rollback` 的剧本 + notes 常超一屏，挤在编辑器槽里会把转录区顶走。新增 `sliceViewport`/`viewportHeight` 纯函数（offset 夹取、上下剩余行数），↑↓/PgUp/PgDn/Home/End 与 `j/k/g/G` 均可滚，页脚显示 `(起-止/总)`；内容不足一屏时不显示滚动提示
- **键位走宿主注入的 KeybindingsManager**：此前硬编码 `matchesKey(data, "enter"/"escape")`，用户改过键位后确认框就按不动。现在 `tui.select.confirm|cancel|up|down|pageUp|pageDown` 优先，未知键位名退回默认键
- **每行裁到宽度**：`truncateToWidth` 兜底，长命令不再让终端折行把弹窗撑坏
- **`blocked` 状态**：`ctx.ui.custom(..., { blocked: { kind: "permission", message: title } })`，支持 program status 的终端会显示 pi 正卡在「等你授权」
- **回归测试**：`test/confirm.test.ts` 13 → 22 项，新增视口滚动（不足一屏/越界夹取/上下计数/非法高度）、`viewportHeight` 兜底、真实 TUI 组件（Enter/Esc、标题与正文、PgDn 后起始行前进、短内容无滚动提示、每行不超宽）、RPC 回退与 custom 抛错回退；测试 181 → 194

### Changed（packages/ssh）

- `/ssh` 无参数从「列主机」改为「打开面板」（列主机仍由 `/ssh ls` 提供）；`testWithTofu` 从 `index.ts` 移入面板模块，`index.ts` 只保留运行时注入
- 版本号 0.1.1 → 0.1.2

## [ssh 0.1.1] - 2026-11-18

### Fixed（packages/ssh）—— 真机 E2E 测试暴露的 5 个 P0 + 13 个 P1

真机（Ubuntu 20.04 + dash + OpenSSH 22 + 本地 `ftp-srv`）直接驱动 `createRuntime()`/`Ssh2Pool`/`transports/*` 全量跑测，发现「默认路径」直接不可用或崩溃的缺陷。完整复现与复测见 `docs/superpowers/reports/2026-11-18-ssh-e2e-test-report.md`。

**P0（阻塞级）**

- **`ssh_deploy` 默认 `kind: "tar"` 100% 失败**：`rejectArchiveMembers` 对 `tar -tzf` 输出直接 split，末尾空串被当越界成员，**任何合法 tar 包都被整包拒绝**（错误信息还是空的 `压缩包成员越界：`）。现先 `map(trim)` 再 `filter(v => v !== "")`，空行不参与判定，越界成员仍逐个点名
- **`ssh_put` 传目录 → 进程崩溃**：`sha256File` 里 `readableWebStream()` 对目录抛的 `EISDIR` 逃成 unhandledRejection，在长驻宿主里直接把进程打掉。现 `stat().isDirectory()` 先拒绝并提示「先打包」，流读取改用 `createReadStream` 异步迭代，错误落回 `await`
- **FTP 密码完全不可用**：`ftp.open()` 读的是 `auth.secretRef`（`file:...#name` 引用），而 `resolveProfile` 把明文放在 `auth.password`，服务端收到的是引用字符串 → 必然 530。生产路径（新密码一律落 0600 文件）就是这一种。现 `open()` 用 `auth.password`（仅对裸串 `secretRef` 兼容），runtime 四处 `withPassword` 全部换成 `resolveProfile`
- **openssh 在 ControlMaster 生效后返回 143 + 空输出（复现率 4/5）**：`execOpenSsh` 用 `stdio: ["ignore", ...]`，而看门狗第一句是 `exec 3<&0`，fd 0 是 `/dev/null` 致 fd 3 立刻 EOF，watcher 立即 `kill -TERM -$pid` 把命令自杀。现 stdin 改 `pipe` 且不 `end()`（`copyOpenSsh` 同）
- **`ssh_deploy`/`ssh_rollback` 只走 ssh2**：openssh 主机被静默改走 ssh2 直连（ProxyJump/agent/证书主机根本连不上，看起来却「成功」），FTP 主机报无关的 `ECONNREFUSED`。现新增 `runnerFor(host)` 按 transport 分流：openssh → `opensshRunner` + `scpPutVerified`，ssh2 → `poolRunner` + `pool.put`，FTP → `UnsupportedError`

**P1（高危）**

- **回滚**：候选过滤 `.part` 残留（显式传入也拒绝，此前会把 `releases/zz.part` 当 release 切上去导致站点 404）；`ssh_rollback` 补健康检查并在确认框写明；文件回滚同时查找 `<root>/.pi-ssh-backup/<rel>.<ts>` 与同目录 `<path>.bak.*`，失败时列出找过的位置
- **部署**：重启命令失败也走与健康检查同一条 `fallback`（此前 `current` 停在新版本、未健康检查），回退时的重启用 `tryRun`，不掩盖「已回退」这个事实
- **可观测性**：连接池新增 `fingerprintOf()`，已连接后再 `ssh_hosts test` 不再返回空指纹；传输层预算改按「加上本块之后」判定、runtime 回填 `spillPath`（此前 2000 行上限实际失效、`spillPath` 恒 `undefined`）；生产主机 destructive 一次动作只写一条审计；`put`/`get` 审计补 `bytes`/`sha256`/`backupPath`
- **openssh 补齐**：新增 `getOpenSsh`（scp 后双端 sha256 比对，此前返回 `{bytes:0, sha256:""}`）、`onData` 流式回传（此前回调次数 0）、输出经 `tail()` 统一截断落盘
- **看门狗**：改判 `$-` 而非 `set -m` 退出码（dash 下 `set -m` 假成功致组杀失效、`setsid` 派生的子进程必然残留），无 job control 时用 `setsid` 建独立进程组，两者都没有时写 stderr 警告并置 `PI_SSH_NO_GROUP`
- **sudo**：`wrapSudo` 的 heredoc 原先嵌在 `sh -c '...'` 引号内，`$PI_SSH_PW` 到不了内层 shell（未 export），改挂最外层调用（子 shell 或 `setsid`）
- **openssh 噪音**：新增 `stripSshNoise` 过滤老服务器的 4 行 post-quantum 警告，避免「退出码 0 看起来像失败」
- **测试**：新增看门狗 `$-` 分支、`setsid`、sudo heredoc 位置、噪音过滤、`sha256File` 拒目录、`rejectArchiveMembers` 尾空行、备份位置两套规则七组用例，测试 113 → 128


### Added（packages/ssh）

- **openssh 传输补齐（列目录/读文件/上传/ControlMaster）**：此前 openssh 只跑命令，现在与 ssh2 对齐
  - `listOpenSsh`/`readOpenSsh`：走 `sftp -b` 批处理，`parseSftpLongNames` 解析长格式（名称/大小/是否目录）
  - `putOpenSsh`：`scp` 上传，sha256 校验、可带远端备份；跨文件系统 `mv` 报 EXDEV 时降级为复制
  - `ensureControlMaster`/`closeControlMasters`：复用同一条连接，避免每次握手；会话关闭时统一释放
  - 修复 stdin 必须保持 pipe：`exec 3<&0` 的看门狗靠这条通道判断客户端是否放弃，`stdio: "ignore"` 会让 fd 3 立刻 EOF、命令被自己的 watcher 秒杀（exit 143 + 空输出）
- **首次连接 TOFU 指纹确认**：未知主机密钥先失败并摆出指纹，人确认后才写 known_hosts；`confirmUnknownKey`/`testWithTofu`/`testProfileWithTofu` 统一这一路径，拒绝指纹 = 不保存
- **`ssh_doctor` 改为按 PATH 探测**：新增 `which()`，不再写死 `/usr/bin`（Homebrew/`/usr/local/bin`/NixOS 都不在那里，写死会把可用的 ssh 报成不可用）；openssh 三件套 `ssh`/`scp`/`sftp` 逐个报告缺失项

### Changed（packages/ssh）

- **文档**：`packages/ssh/README.md` 由 11 行占位补全为完整文档（特性/安装与镜像占位包排查/工具清单/`/ssh` 命令/凭据文件表/安全模型/部署与回滚剧本/已知限制）；根 README 与设计文档 §16 同步口径
- **健康检查改为远端循环**：新增 `healthLoopCommand`，把 `healthCmd` 包成 `while` 循环一次往返（默认 60s 预算），最后一轮输出留在 stdout 供失败报告；预算至少一轮
- **传输池重构**：`runtime` 抽出 `RemoteRunner` 接口与 `poolRunner`/`opensshRunner` 两个实现，`remoteLines`/`checked` 统一入口；新增 `pruneBackups` 统一清理旧备份
- **测试**：新增 `openssh.test.ts`（sftp 长格式解析），`rejectArchiveMembers` 补空行用例（`tar -tzf` 输出尾空串曾被当成成员，导致合法包全被判越界），测试 100 → 113

## [ssh 0.1.0] - 2026-11-18

### Added（packages/ssh）

- **新包 `@nsyan/ssh`**：pi 的远程运维扩展，SSH/SFTP/FTP 一套工具覆盖「连、看、改、传、部署、回滚、转发」。设计见 `docs/superpowers/specs/2026-11-18-ssh-plugin-design.md`
  - **13 个工具**：`ssh_hosts`（主机清单）/`ssh_exec`/`ssh_sudo`/`ssh_ls`/`ssh_read`/`ssh_put`/`ssh_get`/`ssh_deploy`/`ssh_rollback`/`ssh_tunnel`/`ssh_doctor`/`ssh_scan_sources`/`ssh_host_save`，管理命令 `/ssh`
  - **危险命令分级确认**：policy 按 §6.1 全表分类，危险动作走确认弹窗（用户拒绝后不重试）
  - **审计**：远端动作追加 JSONL（`~/.pi/agent/ssh-audit.jsonl`），单文件超 1MB 滚动、保留最近 7 份，stdin 永不落明文
  - **凭据不入模型上下文**：工具 schema 无 password 字段；密码只经掩码弹窗进 0600 文件或钥匙串（钥匙串只读，macOS 不用 `security -w` 传新密码）
  - **部署一等公民**：只认主机配置里的 `deploy` 布局，重启命令与健康检查不可调用时临时传入；tar/目录上传到 `releases/<ts>/` 后切软链，健康检查失败自动切回上一版，`ssh_rollback` 手动回退
  - **known_hosts 校验 + `ssh_doctor` 体检**：Node 版本、ssh2、本机 ssh、known_hosts 可写、钥匙串可用性、审计可写
  - **自动建连**：`ssh_scan_sources` 扫 `~/.ssh/config` 与项目部署文件出候选，`ssh_host_save` 逐个确认后写盘
  - **双传输**：ssh2（纯 JS 跨平台，含 SFTP）与 openssh（继承 ProxyJump/agent/MFA）；FTP/FTPS 走同一传输抽象
  - **零 pi 运行时依赖的 core 层**：`src/core` 与 `src/transports` 不 import 任何 pi 模块，为将来输出 MCP server 铺路
  - **发布配置**：`files` 白名单含 `index.ts`/`src/`/`skills/`/`README.md`/`LICENSE`，附 LICENSE 与 `engines.node >= 18`，keywords 补 `scp`/`remote`/`devops`/`rollback`
  - 测试 100 项全绿，`tsc` 类型检查零错误
- 版本号 0.1.0（首个公开版，API 未冻结）

## [1.3.5] - 2026-10-21

### Fixed（packages/db）

- **修复 hive/spark 依赖链缺 `ws` 导致整个扩展加载失败**：依赖链 `hive-driver → thrift → isomorphic-ws`，其中 isomorphic-ws 把 `ws` 声明为 **peerDependencies**（自身无实体依赖）。npm 扁平安装时 thrift 自带的 `ws@5` 可能只嵌套在 `thrift/node_modules` 而未提升到安装根，此时被提升到根的 isomorphic-ws `require('ws')` 直接 `Cannot find module 'ws'`——而 `index.ts` 顶层静态 import 全部方言（含 Hive/Spark），一条链炸掉整个扩展（6 工具 + `/db` 全部注册不上，且 pi 静默记 "Failed to load extension"、插件页仍显示"已加载"，极具迷惑性）。本地 pnpm 因严格布局 + auto-install-peers 把 peer 自动补齐，开发期完全无感。修复：
  - `package.json` dependencies **显式声明 `ws@^8.22.0`**（npm 对顶层包的直接依赖保证提升到安装根；isomorphic-ws 的 peer 规范为 `*`，可解析任意版本）
  - 新增 `test/hive-driver-load.test.ts` 回归：在任一包管理器下 `import("ws")` 与 `import("hive-driver")` 必须可解析，移除 ws 依赖时测试先红；测试 187 → 189
- 版本号 1.3.5

## [1.3.4] - 2026-09-23

### Added（packages/db）

- **确认弹窗 SQL 格式化 + 语法高亮 + 标签排版**：写操作确认框此前把 AI 生成的单行 SQL 原样贴出（如 `UPDATE users SET a=1,b=2 WHERE c=3`），而且 pi web 的 Markdown 会把单换行折叠成空格，长语句几乎不可读。现新增 `src/core/sql-format.ts` + `src/ui/sql-confirm.ts`（展示层纯函数，含单测）：
  - **格式化**（`formatSql`）：按子句换行（SELECT/FROM/WHERE/SET/VALUES/JOIN/…）、逗号拆列、`AND`/`OR`/`ON` 缩进、子查询收尾括号单独成行、多语句留空行，关键字统一大写；**长括号组**（`CREATE TABLE(...)` 列定义、长 `IN(...)` 列表）按显示宽度自动拆成块状列表（CJK 按 2 列计宽），短括号组（`count(*)`、`IN (1,2,3)`）保持内联；字符串字面量、注释与标识符原样保留
  - **语法高亮**：方言映射到高亮语言（关系型/大数据/图 → `sql`，MongoDB/Elasticsearch → `json`，Redis 无同类语法走代码块配色）
  - **标签排版**：确认框正文改为 Markdown——`> **📝 执行理由**：…`（引用块）+ `- **📋 影响摘要**：\`…\``、`- **🗄️ 数据库**：\`…\``（列表 + 行内代码）+ 带方言标记的 SQL 代码块；颜色靠主题对 引用/加粗/行内代码/代码块 的默认着色（Markdown 无法任意指定颜色，pi-web 的 rehype-sanitize 会剥内联样式）
  - **双端同源渲染**：TUI 走 `ctx.ui.custom` 自定义弹窗（pi-tui `Markdown` → `highlightCode`，Enter 执行 / Esc 取消）；**RPC/pi web 走同一份 Markdown**——已核对 pi-web 0.9.x 前端：确认弹窗正文用 react-markdown 渲染，代码围栏走 Prism（`react-syntax-highlighter`，已注册 `sql`/`json`），所以 **pi web 里同样高亮**，并自带语言标签、行号、复制按钮与正文原生滚动。`ctx.ui.confirm` 本身是 SelectList（纯文本、无法高亮），故 TUI 必须走 custom；UI 异常时回退 confirm（仍发同一份 Markdown），确认环节绝不被静默跳过
  - **围栏安全**：SQL 内含反引号时自动加长围栏（≥ 内容最长反引号串 + 1），避免撑破代码块
  - **红线**：美化只作用于「看到什么」，实际执行始终是原始 `params.sql`（美化失败时原样回退）
  - 已知边界：RPC 的 `confirm` 请求只有 `title`/`message`/`timeout`，**弹窗尺寸由 pi-web 写死**（560×760），插件层改不了；内容过长靠正文滚动。另：全局安装的旧版 pi-web 0.8.9 的确认弹窗不走 Markdown，不会高亮（建议固定 0.9.x）
  - 新增 `@earendil-works/pi-tui` peer 依赖（TUI 组件来源）；测试 160 → 187
- 版本号 1.3.4

## [1.3.3] - 2026-09-14

### Changed（packages/db）

- **发布元数据优化（可检索性/可发现性）**：description 精简至 npm 255 字符上限内——此前 348 字符被 npm 截断，尾部英文数据库清单（PostgreSQL/MySQL/…/Spark）整段丢失，npm 搜索与 pi.dev 目录站内搜索都命不中；现在十种数据库清单、pi coding agent、扫描建连等核心检索词完整保留在截断线内
- **keywords 补全检索词**：新增 pi / pi-coding-agent / agent / ai-agent / jdbc——pi.dev 目录的站内搜索串由包名+描述+作者+关键词拼接而成，npm 搜索同权重计入
- **发布包附 LICENSE**：packages/db 增加 LICENSE 并加入 files，发布 tarball 此前无许可证文本（仅 license: MIT 字段）
- **补 engines.node >= 18**：与仓库根一致，不兼容环境安装时 npm 能提前告警
- 版本号 1.3.3

## [1.3.2] - 2026-09-14

### Fixed（packages/db）

- **扫描越界红线可用仓库内软链绕过**：`resolveRoot` 曾只比对「扫描根的 realpath 与其子项」，扫描根本身是软链时自我授权——`dbconf -> /etc` 配合 `path="dbconf"` 会把子树外目录整棵树列给模型（实测返回 `secret-application.yml`、`deep/.env`）。现加第二道闸：`anchor` 与目标都取 realpath 再比对真实子树（字面路径合法 ≠ 真实位置合法），项目本身位于软链路径下（如 macOS `/tmp → /private/tmp`）仍正常放行
- **文件树随文件系统而变（同一项目不同结果）**：`walk` 曾用全局 realpath 去重目录，真目录与软链别名按 readdir 顺序互相吞掉（APFS 插入序 / ext4 哈希序不同），回归用例因此是顺序相关的假通过。现改为「祖先链 realpath 断环 + 目录项排序」：别名与真目录两条路径都保留，同一目录重复扫描输出一致
- **`depthCapped` 误报**：置位发生在 realpath/断环检查之前，超深处的软链别名（或空目录）也会报「文件树可能不完整」；现移到检查之后，并同时覆盖目录访问预算（新增 `MAX_DIRS`）
- **`ctx.cwd` 缺失时静默回落 `process.cwd()`（fail-open）**：等于把红线重新钉在宿主进程目录上，正是本版修掉的错锚点。`scan_project_configs` 现 fail-closed 并说明原因；审计的 `project` 字段回落值改为 `(会话目录未知)`，不再记录错误项目
- **扫描建连在 pi-web/RPC 下锚错目录（红线失效，双向）**：`resolveRoot` 用 `process.cwd()` 当信任锚，而扩展与 pi 同进程——pi-web 下宿主 cwd 是 `@agegr/pi-web` 包目录、TUI 下是 pi 启动目录，都与会话 cwd（存在 session header，`/resume` 后可变）不同源。后果三态：传绝对路径 → 项目路径全被判越界（`scan path out of scope`）；传 `path="."` → **静默扫描宿主 cwd（pi-web 包目录）并把它的文件树当项目返回给模型**；宿主 cwd 恰为用户目录时 → 反而放行不相干的目录树。现 `resolveRoot(input, anchor)` / `collectTree(rootInput, anchor)` 显式接收锚点，`scan_project_configs` 取 `ctx.cwd`（此前连 `ctx` 形参都没接）
- **越界报错不可诊断**：`scan path out of scope: X` 不含允许根目录，调用方（模型）无法自我纠正；现补 `（允许根目录: Y）`
- **`..` 前缀假阳性误杀**：`rel.startsWith("..")` 会把会话目录内合法的 `..foo/`、`..hidden` 判为越界；改为 `rel === ".." || rel.startsWith(".." + sep)`
- **写操作审计记错项目**：`project` 字段取 `process.cwd()`，与扫描同一个错误锚点，跨项目区分失真；改用 `ctx.cwd`

### Added（packages/db）

- **候选「来源可信度」评级**（新增 `src/core/scan/trust.ts`，确定性规则 + 单测）：`db_scan_save` 原先唯一的客观闸门是 `testConnection`，而「能连通」只证明库存在、凭据有效，**不证明它属于当前环境**——同仓库并存 dev/test/devops/prod/dm 多套配置 + 签入的配置中心副本会漂移，模型很容易提取到废弃库名或别的环境地址，而且照样能测通。现按 `source` 评级并在确认框/候选清单/工具返回里显式展示：🟢 source 含**远端检索证据**（URL / `dataId=` / 显式「远端」）/ 🟡 本地文件带环境标识（附「请核对生效 profile，Maven `@xxx@` 占位符真值在 `pom.xml` 的 `<profile><properties>` 里」）或**仅自述配置中心产品名**（仓库里签入的副本会命中产品名，恰恰是会漂移的那个，不再升级为可信）/ 🔴 无环境标识或本批次跨多个环境（含环境冲突清单）；检出 prod/release 时附「保存后建议标记 prod 启用强制只读」。评级不改变 `status`、不拒绝候选——把环境判断交回用户。**边界已在模块注释与文档中明说**：输入是模型自述的 `source` 文本而非独立取证，它只提高「误连环境」的被发现概率，闸门仍是 `testConnection` + 用户确认

### Changed（packages/db）

- **walk() 三处静默行为改为「不猜、如实上报」**：① 不再跳过 `.` 开头的目录——`.config/db.yml` 这类配置此前永远扫不到，改为靠 `IGNORED_DIRS` 排噪（并把 `docs` 从忽略表移出：本模块不对「目录名是否与配置有关」做猜测，漏扫代价大于多扫）；② 软链不再静默忽略：目标 realpath 在 root 子树内则按真实类型跟随（子树外的忽略——扫描不能成为越界的第二个入口），断环用「祖先链 realpath」（别名与真目录两条路径都保留；全局去重会按 readdir 顺序吞掉一个），目录项排序保证输出确定，软链文件名与目标名任一像配置即归入配置段；③ `MAX_DEPTH` 8 → 16（实测本类工程可达 14 层：`.../service/mapper/impl`），超限通过新增的 `TreeResult.depthCapped` 如实上报（工具输出附“可把更深的子目录作为 path 再扫”，层数取同一个常量、不再硬编码；该标志同时覆盖目录预算 `MAX_DIRS`），不再静默漏扫

- **扫描流程约束从返回文本搬到系统提示**：原先「配置指向配置中心（nacos/apollo）时必须拉远端、远端优先」只写在 `scan_project_configs` 的**成功返回文本**里——工具一失败（catch 只回一行 `扫描失败: …`）整条指引就消失，`description`/`promptSnippet` 也从未提及。现改由 `promptGuidelines` 承载：①先定位生效 profile（Maven `@xxx@` 占位符真值在 `pom.xml` 的 `<profile><properties>`）②配置中心以远端为准（仓库里签入的副本常已过期）③`source` 写清「生效 profile + 来源文件/dataId」④来源可疑先问用户，不直接提交
- `docs/USAGE.md`：补充「能连通 ≠ 属于当前环境」提示、生效 profile / 配置中心优先级（本地与远端冲突时以远端为准）、来源可信度新规则，以及越界按**真实路径**判定（仓库内指向子树外的软链同样拒绝）；`README.md` 安全模型表补「扫描越界」行
- `db_scan_save` 结果行回传 trust 理由（此前只回 🟢/🟡/🔴 而 promptGuidelines 又要求模型「如实转述理由」，模型看不到就无从转述）；`SCAN_TRIGGER_HINT` 的「当前工作目录」统一为「会话工作目录（ctx.cwd）」
- `test/scan-ai.test.ts`：新增锚点 ≠ `process.cwd()`（pi-web 场景）、`..` 前缀回归、软链扫描根逃逸、readdir 顺序无关、软链文件名按目标名识别、不存在路径诊断用例；软链用例改为断言真目录与别名都在清单内（去掉顺序相关的假通过）。测试 155 → 160

## [1.3.1] - 2026-09-11

### Fixed（packages/db）

- **类型标签补全**：`shortTypeLabel` / `fullTypeLabel` 补齐 dm/redis/elasticsearch/hive/spark——此前这五种静默 fallback 成原始小写 id，污染 AI 系统提示与 `db_connections` 输出（如 Redis 显示为 `名称[redis] - redis`）。键类型改用 `Record<DbTypeId, ...>`，新增方言漏补标签将在类型检查阶段报错，不再静默降级
- **AI 系统提示家族语义补全**：`familyHint` 补齐 redis（SCAN 提示）/elasticsearch（仅读端点）/hive/spark，并将**达梦（dm）归入关系型**
- **package.json**：删除重复声明的 `neo4j-driver` 依赖
- **Elasticsearch 聚合结果不可见**：`hitsToRows` 只取 `hits`，聚合桶被丢弃；且插件注入的顶层 `size=maxRows` 会覆盖 body 里的 `size`，使 `size:0` 纯聚合查询退化成普通搜索返回文档。现：body 显式带数字 `size` 时不再注入顶层 size；无命中但有 `aggregations` 时展开为行（列 `aggregation/key/doc_count/value`，桶内子聚合折叠为 `value` 列 JSON，metric 取值）
- **ES `_count` 行数误导**：“返回 N 行”里的 N 原来是计数值本身（如「返回 88 行」却只给一行），现改为 1 行（计数值在单元格里）
- **结果截断无提示、不导出（ES + 关系型五方言）**：ES 与 PG/MySQL/DM/Oracle 都没设 `truncated`（仅 bigdata 方言有），而工具层导出/提示条件是 `rows.length > 50`，恰好等于 maxRows 时永远不触发——超限查询少给数据却无任何提示。现：关系型基类按「有列结果集 且 rowCount > rows.length」标 `truncated`（写操作不误标）；ES 按「total > 取回行数」标注；工具层与 `/db` 菜单改为在**截断或超 50 行**时落盘导出并提示“服务端仍有更多数据未取回”
- **25 项既有类型错误清零**（`pnpm typecheck` 首跑 25 → 0），全部为类型层修复、**运行时行为不变**。其中有实际意义的两处：
  - `core/scan/validate.ts`：`bag` 由 `Partial<CandidateInput>` 改为 `Partial<ConnConfig>`，避免端口范围校验退化为字符串比较
  - `dialects/oracle.ts`：`listTables` 显式标注 `TableInfo[]`，修复泛型回退丢失 `type`/`description` 字段的问题
- 其余类型修复：`index.ts` 工具返回补 `details: undefined`（与「不提供该字段」运行时等价，刻意不用 `{}`）；mysql/dm/hive/spark/redis/es/neo4j 方言补最小类型断言（上游类型定义缺失，均附注释）；新增 `types/upstream-shims.d.ts` 为无类型的 `oracledb` 声明最小契约

### Added

- **类型检查落地**：`pnpm --filter @nsyan/db typecheck`（新增 devDeps `typescript` / `@types/node` / `@earendil-works/pi-coding-agent` + `tsconfig.typecheck.json`）。刻意使用非默认配置名——`tsx --test` 会读取默认 `tsconfig.json`，导致测试解析被破坏。`--frozen-lockfile` 已可跑通，具备接入 CI 的条件（workflow 尚未添加）
- **回归测试**：类型标签遍历断言（新增方言漏补即失败）+ Redis SCAN 调用形态断言。测试总数 128 → 133

## [1.3.0] - 2026-09-11

### Changed（packages/db）—— 扫描建连重构为会话 AI 驱动

**Breaking**：正则提取层整体废弃（v1.2 及以前的 Spring 键映射/baomidou 解析/占位符 `.env` 回退/docker 镜像识别/通用 URL 正则删除），文件发现与配置提取全部交给会话模型：

- **`scan_project_configs` 重构**：不再返回掩码候选，改为返回项目文件树（语言无关，Java/Py/Go/TS/Rust 均覆盖）；会话 AI 自行判断哪些文件含连接配置并用自带读文件工具阅读、提取候选
- **新增 `db_scan_save` 工具**：AI 提交提取的候选，工具逐个弹确认框（确认 → 补录缺字段 → 测试连接通过才写盘；同名三选一），扫描建连全程会话内闭环，无需终端
- **`/db scan` 参数**：支持自然语言类型筛选——「/db scan 配置pg」「只看 redis 和 neo4j」由会话模型理解并过滤（无参数 = 全类型）；终端 `/db scan` 命令改为引导提示（提取已迁移会话）
- **防幻觉校验**（`validate.ts` 纯函数）：dialectId 必须在注册表内；带 url 的候选必须能被方言 parseUrl 解析（claim 与 url 矛盾整条拒绝，解析成功后以 URL 为准）；host 必填、port 1~65535；同名候选标 exists
- **修复（随重构消失）**：baomidou dynamic-datasource URL 含 `${POSTGRES-IP:10.2.12.50}` 占位符时旧正则路由失败导致 PG/DM 整库漏扫的 Bug（AI 提取不受占位符影响，根因消除）
- **隐私行为变化（用户知情接受）**：配置文件原文（含密码）随 AI 阅读进入会话上下文；v1.2 及以前"密码不进模型上下文"的承诺不再适用于扫描场景
- 确定性设施保留：walker 目录遍历（排除 node_modules/target 等）、方言 parseUrl（粘贴连接串与防幻觉校验共用）、各家族 REQUIRED 必填字段表
- 测试：新增候选校验/防幻觉/文件树单测（128 条全绿）；旧正则提取测试随代码删除
- **配置中心支持（Route A，零代码）**：scan_project_configs 指令引导 AI 两跳提取——发现 bootstrap.yml 指向 Nacos/Apollo/Spring Cloud Config 时，用其地址凭据调 Open API（Nacos：login 拿 accessToken → cs/configs 拉 dataId 原文）拉取远端配置后再提取候选，校验/确认流程照常

## [1.2.1] - 2026-09-11

### Fixed（packages/db）

- ES方言: 修复 parseUrl 不支持带凭据 URL（`http://user:pass@host:port`，密码 URL 编码自动解码），userinfo 解出后归一化到 username/password——此前这类 URL 会被扫描校验层当幻觉拒绝

### Changed（packages/db）

- 发布元数据: description 改中英双语，补 database access/query/schema browsing/scan 等英文检索词
- 发布元数据: keywords 新增 达梦/sql/llm（覆盖中文检索与高频词）
- 发布元数据: package.json 补 repository 字段指向 GitHub 仓库，pi.dev gallery 详情页可展示 repo 链接
- 发布配置: 版本号 1.2.1，重发触发 pi.dev 目录重索引（issue #6991 实测重发后约 2.5h 收录）

## [1.2.0] - 2026-09-11

### Added（packages/db）

**Neo4j 支持（graph 家族，第十种数据库、第六家族）**：

- `query_database` 的 `sql` 参数接受 Cypher 原文，支持分号分隔多语句（逐条执行取最后一条结果，对齐关系型方言）
- 驱动 `neo4j-driver@^5.28`（纯 JS 零原生编译）；按官方兼容矩阵声明 server **4.4 ~ 2025.x**，已验证 **4.4.29 community** 真连冒烟
- 连接串支持 `bolt://`/`neo4j://` 及 `+s`/`+ssc` TLS 变体；建连统一 Bolt 直连——单机社区版无路由服务，`neo4j://` 路由 scheme 会报 No routing servers available；URL 路径段 = 图数据库名（缺省 `neo4j`）
- 图结构语义：`list_tables` 返回 node label（NODE LABEL）+ 关系类型（RELATIONSHIP，`rel:` 前缀）；`describe_table` 目标填 label 名或 `rel:类型`，返回实体计数 + `SHOW INDEXES/CONSTRAINTS` + 采样 ≤100 推断属性键（对齐 Mongo Q5 共识；只依赖核心过程，不依赖 APOC）
- 安全（Cypher 读写分类器）：CREATE/MERGE/DELETE/DETACH/SET/REMOVE/DROP/FOREACH/LOAD CSV 任意深度出现即按写（读外壳夹写拦得住）；字符串字面量/注释/反引号标识符内写词不误判；`CALL dbms.*` 管理过程**恒拒**；未知 CALL 过程（含 apoc.*）保守按写；SHOW 类目白名单
- 体验：Node/Relationship/Path 结果拍平为展示原语；无返回记录的写语句回显变更计数；limit 客户端截断对齐关系型方言
- 扫描建连：Spring `spring.neo4j.uri`（Boot 3）/ `spring.data.neo4j.uri`（Boot 2）+ authentication 账号密码键、`.env` `NEO4J_URI`/`NEO4J_URL`/`BOLT_URL`、docker-compose `neo4j` 镜像、通用 URL 正则补 bolt/neo4j scheme
- 反引号引用 Cypher 标识符（数字名 label 如 `0` 可安全查询）

## [规划中]

来源：MCP 生态调研中识别但暂不实现的高价值项——

- 系统 keychain 凭据存储（macOS Keychain / Windows 凭据管理器 / libsecret）
- SSH 隧道建连（DBHub 已支持）
- 自定义参数化 SQL 工具（DBHub custom tools：配置文件中定义可复用查询，LLM 按名调用）
- 连接量大时的搜索过滤选择器
- 审计日志保留期自动清理配置（当前按天分文件，手动 `find -mtime +N -delete` 即可）
- 全表扫描拦截类护栏（MongoDB 官方 MCP `indexCheck` 思路；对 OLTP 小库误伤率高，需白名单化后再评估）

## [1.1.1] - 2026-09-11

### Fixed（packages/db）

- **MySQL**：事务控制等语句（`START TRANSACTION`/`BEGIN`/`COMMIT`/`ROLLBACK`）在 mysql2 prepared 协议下报 `ER_UNSUPPORTED_PS`，现自动降级 `query()` 执行（插件从不绑定参数，语义等价）
- **扫描建连**：识别 baomidou dynamic-datasource 布局（`spring.datasource.dynamic.datasource.<name>.url/username/password`），每个具名数据源独立成候选
- **扫描建连**：walker 不再被大仓库普通文件挤爆——配置类文件（yml/yaml/properties/.env）单独收集、遍历始终走完整棵树（此前 2000 文件配额被 src 源码灌满后，后遍历目录里的配置文件永远收不到）
- **达梦**：`parseUrl` 支持 `jdbc:dm://host:port?schema=x`（无路径段）形态，库名回退取 `schema=` 参数；无路径也无 schema 时 database 可选
- **达梦**：`listTables`/`describeTable` 列名全部加表前缀，修复 DM 报 `[-2112] 有歧义的列名`；`describeTable` 支持限 schema，缺省用连接 schema 限定 OWNER，消除同名表跨 schema 列重复
- **达梦**：`doConnect` 传 `loginEncrypt: false`，修复 Node≥17（OpenSSL 3）登录报 `digital envelope routines::unsupported`（服务端强制加密时请以 `NODE_OPTIONS=--openssl-legacy-provider` 启动宿主，错误信息已带指引）
- **Redis**：`sendCommand` 返回的 Buffer 统一递归解码为 UTF-8（此前 INFO/SCAN/GET/TYPE 按字节逐行渲染）；读白名单补充 `PING`/`TIME`/`ECHO`/`LOLWUT`/`LASTSAVE`（不再误判为写）
- **Elasticsearch**：写端点早期明确拒绝（原先可写模式放行到用户确认后才报"仅执行读查询"）；aggs-only 等纯检索体（`aggs`/`size`/`sort` 等无 `query` 键）按读分类，不再误判为写
- **MongoDB**：`count`/`insert` 等单文档响应剥掉协议噪声字段 `ok:1`，少一列无信息量输出
- **Elasticsearch**：兼容 ES 7.0~7.13——v8/v9 客户端的产品校验（`X-elastic-product` 头，7.14+ 才有）会拒绝低版本实例并抛 "unknown product"，现探测失败自动回退 v7 客户端；v7 响应 `{body,...}` 包裹形状统一解包（此前 v7 分支即使连上也只会返回空结果）

## [1.1.0] - 2026-09-10

### Added（packages/db）

**MongoDB 支持（document 家族，第九种数据库）**：

- `query_database` 的 `sql` 参数接受 JSON 命令信封（`db.runCommand` 文档形态），如 `{"find":"users","filter":{}}`
- 驱动 `mongodb@^6`（纯 JS 零原生编译）；已验证主流区 **6.0 / 7.0 / 8.0**，server 4.2~5.x 可用未验证
- 连接串支持 `mongodb://` 与 Atlas `mongodb+srv://`（默认 TLS）；`authSource`/`replicaSet`/`authMechanism`/`tls` 等经 `options` 贯通，`authSource` 缺省 `admin`
- 安全：读命令白名单（find/count/distinct/aggregate 等）；`insert/update/delete/findAndModify` 走写确认；`drop*`/`create*` 等管理 DDL 与服务端 JS（`$where`/`$function`/`$accumulator`）**恒拒**；aggregate 含 `$out`/`$merge` 按写分类；未知命令保守按写
- 体验：读命令无 limit 自动补 `maxRows`（aggregate 自动追加 `$limit` 阶段）；结果拍平为列（顶层字段并集，封顶 50 列，嵌套转 JSON 字符串）；`list_tables` → `listCollections`；`describe_table` → `collStats` + 索引 + `$jsonSchema` validator，缺失时采样 ≤100 文档推断字段
- 代码扫描建连：Spring `spring.data.mongodb.uri`（独立分组）、`.env` `MONGODB_URI`、docker-compose `mongo` 镜像 + `MONGO_INITDB_*` 环境变量、通用 URL 正则

**连接管理体验升级**（调研 DBHub / MongoDB 官方 MCP / Postgres MCP Pro 后设计）：

- **状态摘要列表**：连接选择器升级为 `名称 [类型] ⭐默认 [prod·强制只读] · 上次使用 2 天前 · 测试 ✓45ms`；最近使用时间与测试结果自动回写
- **⚡ 切换默认**：一级菜单直达，选中即切（原三层路径变两层）
- **🧪 测试连接**：连接动作菜单独立入口；**编辑保存后自动回测**；扫描/向导建连结果同步回写
- **📋 从现有复制**：新增第三条建连路径，复制全部设置（含 options/环境标签），仅需改名，可选立即编辑
- **环境标签 + 连接级强制只读**：连接可标 `dev/test/prod`；`forceReadonly` 连接无视全局只读开关永远只读，AI 侧写入被拒并提示原因；prod 标签建连时主动建议开启
- **`db_connections` 工具**：第五个工具，AI 可自查连接清单/类型/环境标签/测试状态（不含密码），识别生产库后再查询
- **凭据降险**：连接配置保存时自动 `chmod 0600`（仅当前用户可读写）
- **文档重构**：主 README 重构为着陆页（特性/安装/快速开始/安全模型表），使用细节拆分至 `docs/USAGE.md`（npm 包内含）
- **写操作执行理由与审计**：AI 发起写操作必须附 `reason`（动机+影响范围），确认框首行展示并随结果回显；写成功可追加本地审计 `~/.pi/agent/db-audit/<YYYY-MM-DD>.jsonl`（按本地日期一天一个文件，含项目路径/连接/理由/完整 SQL 不截断，0600；**默认关闭**，`/db config → 审计日志` 开启），审计失败不阻断主流程

### Fixed（packages/db）

- 扫描建连：`pushUrl` 先以完整 URL 路由、失败再回退剥离 query——修复 MongoDB 连接串中 `authSource`/`replicaSet` 等参数在扫描场景下被整体剥掉的问题（JDBC 带查询参数行为不变）
- MongoDB 查询：结果数**恰好等于** `maxRows` 时也标 `truncated`（对齐 bigdata 方言语义；此前 find 被 limit 注入封顶后该标记永不生效）
- MongoDB 查询：信封 `limit: 0`（Mongo 语义为"不限"）与负数 limit 视为未提供，收敛到 `maxRows`（此前被错误收敛为 1 行）
- MongoDB 查询：Binary/UUID 等 BSON 值序列化优先 `toJSON()`（此前 UUID 字段显示为 `[object Object]`）
- MongoDB 连接：IPv6 字面量主机（`[::1]:27017`）不再被重复追加端口

## [1.0.0] - 初始版本

- **八种数据库**（关系型 / KV / 搜索 / 大数据四大家族）：PostgreSQL · MySQL · Oracle · 达梦 DM8 · Redis · Elasticsearch · Hive · Spark（Thrift Server）
- 方言化架构（`core/` + `dialects/` 零 pi 运行时依赖）
- 查询 / 表结构 / 扫描建连 / 一键连接串 / 默认连接 / 结果导出 / 安全策略（只读 + 确认 + 白名单 + 硬限制）
