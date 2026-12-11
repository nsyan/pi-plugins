<div align="center">

# pi-plugins

**Pi 插件集 —— 可复用的 AI 扩展，即装即用**

基于 [pi](https://github.com/earendilofficial/pi) 的插件集合，含数据库接入等实用扩展。

</div>

## 📦 包含的插件

| 包 | 版本 | 描述 | 文档 |
|------|------|------|------|
| [db](./packages/db) | [![npm](https://img.shields.io/npm/v/@nsyan/db?color=cb3837)](https://www.npmjs.com/package/@nsyan/db) | AI 接入数据库 —— 方言化架构，支持 PostgreSQL/MySQL/Oracle/达梦/Redis/Elasticsearch/MongoDB/Neo4j/Hive/Spark 十种数据库，提供查询/表结构/扫描建连工具 | [README](./packages/db/README.md) · [使用手册](./packages/db/docs/USAGE.md) · [CHANGELOG](./CHANGELOG.md) |
| [feishu](./packages/feishu) | [![npm](https://img.shields.io/npm/v/@nsyan/feishu?color=cb3837)](https://www.npmjs.com/package/@nsyan/feishu) | 在飞书里驱动 Pi —— `/feishu` 向导完成绑定（终端画二维码 + 超链接 + 自动开浏览器），单聊对话、流式卡片（节流整卡 patch）、只读回放、分叉、会话所有权仲裁 | [README](./packages/feishu/README.md) · [设计文档](./docs/research/2026-12-04-pi-feishu-plugin-design.md) |
| [ssh](./packages/ssh) | [![npm](https://img.shields.io/npm/v/@nsyan/ssh?color=cb3837)](https://www.npmjs.com/package/@nsyan/ssh) | AI 远程运维 —— SSH/SFTP/FTP：13 个 ssh_* 工具 + `/ssh` 管理面板，危险命令分级确认、JSONL 审计、known_hosts 校验、release+软链部署与自动回滚 | [README](./packages/ssh/README.md) · [设计文档](./docs/superpowers/specs/2026-11-18-ssh-plugin-design.md) · [回归手册](./docs/superpowers/reports/ssh-regression-checklist.md) · [CHANGELOG](./CHANGELOG.md) |

三个包的 README 结构一致：安装 → 绑定/快速开始 → 工具清单 → 命令 → 安全模型 → 故障排查 → 开发。

> 装到 `0.0.0-stage` 是镜像上的占位空壳（无 `index.ts`，工具不注册）：`curl -X PUT https://registry.npmmirror.com/-/package/@nsyan/ssh/syncs` 后 `pi update npm:@nsyan/ssh`。详见 [packages/ssh/README.md](./packages/ssh/README.md#-故障排查)。

## 🚀 安装

使用 pi 命令从 npm 安装（推荐）：

```bash
pi install npm:@nsyan/db     # db —— AI 数据库接入
pi install npm:@nsyan/feishu # feishu —— 在飞书里驱动 Pi（装完在会话里敲 /feishu 走绑定向导）
pi install npm:@nsyan/ssh    # ssh —— AI 远程运维（SSH/SFTP/FTP）
```

仓库开发者走本地路径：

```bash
pi install ./packages/db
pi install ./packages/feishu
pi install ./packages/ssh
```

## 📁 目录结构

```
pi-plugins/
├── packages/
│   ├── db/            # 数据库接入插件
│   │   ├── src/{core,dialects,ui}/
│   │   ├── docs/USAGE.md
│   │   └── test/
│   ├── feishu/        # 飞书桥接插件
│   │   ├── src/{core,setup,ui,cards,feishu,pi}/
│   │   ├── bin/pi-feishu.mjs
│   │   └── test/
│   └── ssh/           # 远程运维插件
│       ├── src/{core,transports,ui,scan}/
│       ├── skills/deploy/
│       └── test/
├── docs/superpowers/  # 设计文档 / 测试报告 / 回归手册
├── pnpm-workspace.yaml
├── package.json
├── CHANGELOG.md
└── README.md
```

## 🔧 开发

```bash
pnpm install                              # 安装 workspace 依赖
pnpm test                                 # 运行全部包的测试

# 单包
pnpm --filter @nsyan/db  test             # 262 项
pnpm --filter @nsyan/feishu test          # 294 项
pnpm --filter @nsyan/ssh test             # 295 项
pnpm --filter @nsyan/db  typecheck
pnpm --filter @nsyan/feishu typecheck
pnpm --filter @nsyan/ssh typecheck
```

> `pnpm` workspace 管理；单测用 `tsx --test` + `node:test`，无构建产物（TypeScript 由 pi/tsx 直接加载）。
> 三个包的 README 都有独立的「开发」与「故障排查」章节，含真机回归要求。

### 发布

三个包共用一个发布脚本（python3 标准库，零依赖）：

```bash
scripts/release.py feishu --dry-run      # 只看计划：改哪些文件、发哪个版本
scripts/release.py feishu --verify       # 验证发布链路：tsc + 单测 + npm pack + publish --dry-run
                                         #   **不改版本号、不写 CHANGELOG、不真发**
scripts/release.py feishu                # 真发：bump → 改 CHANGELOG/README → tsc+单测 → publish → 等生效 → pi install
scripts/release.py db --version 1.3.101  # 指定版本/重入（中途失败重跑用）
scripts/release.py ssh --no-install      # 发完不动本机 pi 插件
scripts/release.py db --force-same-code  # 包代码无改动时强发（默认拒绝，见下）
```

脚本替你守住仓库约定，并处理发布链路上那几个坑：

| 环节 | 脚本做的事 |
|---|---|
| 版本号 | 第三段是**三位计数器**（100–999，不补零）：每次严格 +1（`0.1.325 → 0.1.326`）；第三段 <100 的包**一次性**基线对齐到 `100`；到 `999` 后回卷 `minor+1 / 100`。`0.1.003` 这类补零写法会被拒绝（不是合法 semver）；`--version` 传当前版本时按「重入」处理 |
| 内容校验 | 包代码（`src/` `index.ts` `bin/`）相对 HEAD 无改动 → **拒绝发布**（`--force-same-code` 可绕过）。防止再产生内容相同的空版本 |
| CHANGELOG | 把 `[Unreleased]` 正文搬成 `## [<pkg> <ver>] - <日期>`；章节已存在则跳过 |
| 根 README | 自动替换「当前版本」里的包版本号、回填用例数（**该版本的要点描述仍需人工补一句**） |
| 测试 | `tsc -p tsconfig.typecheck.json` + `npm test -- --test-reporter=tap`（借 TAP 的完成条数算真实百分比），不过就中止并回滚 |
| 发布 | `npm publish --registry=https://registry.npmjs.org`，在 **PTY** 里跑，自动应答 `Press ENTER`，网页授权链接直接打印（也可 `--otp 123456`）；`E409/E403 已发布` 视为幂等成功 |
| 等待生效 | 先查源站（`?write=true`），再等公开路径过 CDN 缓存——否则紧接着的 `pi install` 会 `ETARGET` |
| 收尾 | `pi install npm:<name>@<ver>`，最后打印 `PUBLISHED` / `INSTALLED` 两行版本 |
| 进度卡片 | 脚本把进度写成 NDJSON（`/tmp/<pkg>-release-<ver>.ndjson`），`scripts/release-card.py <ndjson>` 渲染成卡片（`--watch` 逐秒刷新）；适合粘进会话/PR/飞书 |
| 进度 | 每个节点一行 `[ 42%] ▸ 单测`（实时 flush，不用 `\r` 覆盖，pi 会话/CI/`tail -f` 都能按行看）；同一份写进 `/tmp/<pkg>-release-<ver>.log`；等待类阶段（浏览器授权、registry 生效）有 8s 心跳与探测次数上报 |

任何一步失败都会把已改的文件回滚。为什么用 Python 而不是 Node：2FA 下的 `npm publish` 必须有 PTY，Node 标准库拿不到 pty（要原生依赖）。

#### 实时面板（可选扩展，TUI 与 pi-web 都能显示）

发版时想在会话里看到**实时进度条**（而不是翻日志），装一个只读扩展：

```bash
ln -sf ~/01_work/02_code/39_pi/pi-plugins/scripts/pi-release-widget.ts \
       ~/.pi/agent/extensions/pi-release-widget.ts
# 然后在会话里 /reload
```

它 tail `release.py` 写的 `/tmp/<pkg>-release-<ver>.ndjson`，用 `setWidget` 渲染 3 行；面板标题与状态栏前缀固定为 **「pi插件发布」**（中文短标签，pi-web 不会把它截成 `release-pr…`）：

```
发布 feishu 12-09   ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱  66%   进行中 · 已用 01:20
等待 00:54 · 上传到 npm — 等待浏览器确认中…（npm 已静默 24s）
✓准备  ✓计算版本  ✓类型检查  ✓运行单测  ·上传到 npm  ·等待 npm 生效
```

- **与日报/周报面板同一套色板**（`~/.agents/skills/_shared/pi-report-widget.ts`）：进度条实心淡绿 `#81c784` + 未填充暗灰绿 `#3c4641`，状态分色（完成绿 / 失败红 / 等待·停滞琥珀 / 进行中灰），阶段行也按状态着色。两个面板在同一会话里上下挨着时观感一致
- **三种「慢」分得清**：`正在：` 表示在干活；`等待 00:54 · 上传到 npm` 表示本来就该等（浏览器授权 / 等 npm 生效 / 等 daemon 连上）；`已等待 02:01 · 停在「运行单测」` 表示超时没动静（单测阈值 90s，publish 与等待类 30s，其余 20s）
- **阶段行自适应宽度**：完整标签放不下就退成 `✓简称`，再放不下只留符号——pi-web 窄面板里不会折成两行

- **pi-web 也支持**：pi-web 的扩展 UI 上下文实现了 `setWidget`，把 `widgetLines` 下发到聊天面板（默认展开 3 行，所以这里刻意只输出 3 行，开箱即见、不用点开）
- 免配置：自动挑 `/tmp` 里最近 15 分钟更新过的 `*-release-*.ndjson`；也可以 `PI_RELEASE_PROGRESS=/path/to.ndjson pi`
- 空闲时 5s 轮询一次 `/tmp`，跟踪到文件后升到 1s；发布会结束 1 分钟后自动收起
- **每个包单独百分比（轮播）**：多包发布时第三行每 3 秒轮换一个包，显示它**自己的**进度（`第 2/3 个：ssh 100% 已完成`）；全部完成后改为 `全部完成：db 100%、ssh 100%、feishu 100%`
- **只在该会话显示**：`release.py` 把发起会话（`PI_SESSION_ID`）写进每条进度事件，扩展只在这个会话挂面板；别的会话 tick 到会直接跳过并记一行日志（`想看可 /release-progress <path>`）。终端里直接跑发布时没有会话 id → 哪个会话都不显示（终端本来就有进度）
- **发布结束后自动收起**：面板与状态栏在结束 15 秒后自动清空（`PI_RELEASE_HIDE_AFTER_MS` 可调）；新会话只对「2 分钟内刚结束」的发布显示一次，不会每次都挂一条「完成」
- 命令：`/release-progress` 贴卡片、`off` 关面板、`reload` 重载扩展、`<path>` 指定文件
- **关于 `/reload`**：`pi` CLI 没有 reload 子命令，shell（含发布脚本）**无法**触发会话内 reload；只有会话里的命令上下文可以（`/release-progress reload` 或手动 `/reload`）。发版脚本会在装完新版后提示这一点
- 类型检查：`packages/feishu/node_modules/.bin/tsc -p scripts/tsconfig.widget.json`（宿主 SDK 类型取 `packages/feishu` 的 devDep）
- 用 pi 自己的 loader 验证过：`discoverAndLoadExtensions` 加载该扩展 **0 诊断**，命令 `release-progress` 可见


## 🤝 贡献

欢迎提交插件或改进建议。新增插件放在 `packages/` 下，遵循现有包结构与零 pi 运行时依赖的 core/dialects 分层约定。

## 📜 更新记录

见 [CHANGELOG.md](./CHANGELOG.md)。当前版本：db **1.3.102**、ssh **0.1.103**、feishu **0.1.116**（2026-12-11：ssh 0.1.103 收敛保存主机弹框——实测反馈四连弹（开场确认/明文确认/输入框/TOFU）砍成单弹框：密码输入即同意门禁、主机信息并入输入框标题、首次连接指纹自动记录随结果展示，密钥变化仍硬拦（acceptNewHostKey 才能重录）；sudo 保留「执行确认 + 密码输入」两框。上一版：同日 ssh 0.1.102 修 pi-web 谎报 mode="tui" 的掩码死路——0.1.101 实测发现网页里掩码提示收不到按键、没地方输密码，判据接上 confirm.ts 同款 isRealTuiHost 探针（pi-web 的 getAllThemes 恒空、真 TUI 非空），非真终端退回明文输入弹框。上一版：同日 ssh 0.1.101 修 RPC/web 下掩码输入永久卡死——根因是「能否掩码」用 `onTerminalInput` 存在与否探测，而 RPC/web 下该方法存在但返回 no-op 退订函数，`ssh_host_save` 写密码的 Promise 永不 resolve，点停止也收不回，只能杀 pi-web；判据改 `ctx.mode === "tui"`，掩码输入加 AbortSignal 出口（点停止立即收尾），`ssh_host_save` 中止时删除已写的密码文件，`readSecret` 抽成 `src/ui/secret.ts`；另修 openssh 空闲超时两用例偶发失败——macOS 对刚写出的新可执行文件首次 exec 有签名校验尖刺（实测尾刺 269ms），60ms 预算必被误杀，放宽到 800ms/100ms 拍。上一版：2026-12-10：feishu 0.1.115 修三件真会卡的体验问题——①回放图片一直报 `200570 card contains invalid image keys`，根因是占位符被套了两层 markdown（`![图片](![图片](img_v3_…))`），现占位符改成纯 token；②回放仍在逐条画 `🔧 bash {…}` + 「↳ 工具结果」，一条任务就刷好几屏，现改成每轮一段汇总 `🔧 12 次工具调用 · 命令行 ×9 · 读文件 ×3`，工具名全中文不中英混排（33 个映射覆盖本机全部真实工具名），参数与结果一律不显示；③翻页/进入项目/返回项目/回放翻页与切视图改为 patch 原卡，不再在底部另发一条（飞书没有「滚到底部」API，发新消息必然落在一屏外）；另：列表行配色绑定中浅绿 `green-50`、普通行淡灰 `grey-50`，「绑定中」从重复两处减到一处。上一版：feishu **0.1.114**（2026-12-10，修「点回放没反应」——根因是飞书单卡 ≤5 个 markdown 表格的硬限被工具结果里的表格撞满（`11310 card table number over limit`），现分页守表格配额并把超出的表格降级成纯文本行，发卡真失败也会把原因回给用户；回放只留提问/工具调用/回答三类信息，思考强度、模型切换、标签、压缩这些会话内部条目一律不渲染；回放里的图片真正显示出来（内联 base64 → `im.v1.image.create` 换 image_key，sha1 去重两层、失败降级成文字）；会话列表固定 6 条/页不再按今天/昨天/本周分段；卡片文案去掉一批重复与废话。上一版：feishu **0.1.113**（2026-12-10，修合盖一夜刷屏 34 张「断开/恢复」卡——根因是 macOS DarkWake 而非网络故障，改按「机器睡没睡」判定并让恢复卡确认后才发；scripts/release.py 新增 `--verify` 并拒绝空版本发布）、feishu **0.1.3**（2026-12-08：feishu 0.1.3 纠正 0.1.2 的修法——宿主 SDK 不能放 `dependencies`（pi 会判 host-provided 违规并弹「duplicate runtime modules」警告），改回 `peerDependencies: "*"` + 运行时按 `PI_PACKAGE_DIR`/全局 npm root/PATH 上的 `pi` 定位宿主那份动态加载；0.1.2 修发布阻断——pi 用 `npm install --omit=dev --omit=peer` 装插件，peerDependencies 永远不会被安装，而 daemon 是独立进程且要值导入 `@earendil-works/pi-coding-agent`，0.1.0/0.1.1 因此「插件能勾上、`/feishu` 能开、服务起不来」，现改由 dependencies 自带；同版还修了 `doctor` 在 `node_modules` 下三项恒失败的误报，与 `start --detach` 把崩溃报成成功。db/ssh 修复 `ctx.mode` 不可信：pi-web 从 0.10 起把 `mode` 谎报成 `tui`，db/ssh 的确认框因此在网页里退化成裸 ANSI 面板且无按钮，现改用 `ui.getAllThemes()` 探真伪，非真终端一律退回宿主原生 `confirm()` 渲染同一份 Markdown；feishu 的会话登记随之把 pi-web 记为 `owner=other`，拒绝话术从「请先在终端 /exit」改为「被 pi-web(pid …) 使用」。feishu 另按 pi 1.8.0 / 飞书 SDK 1.77.0 / pi-web 0.21.0 复核修了一批真会出事的缺陷：启动窗口丢消息、卡片回调超 3s ack、流式正文按字符截断撞 30KB 字节上限、无单实例锁导致消息回两遍，以及 `register-app` 脚本依赖已删除包一跑就崩；卡片迁移 2.0 与会话列表两级导航也在此版）。上一版：feishu **0.1.2**（2026-12-08，修发布阻断——pi 用 `npm install --omit=dev --omit=peer` 装插件，peerDependencies 永远不会被安装，daemon 因此起不来，现由 dependencies 自带……该修法在 0.1.3 被纠正）、feishu **0.1.1**（2026-12-08，按 pi 1.8.0 / 飞书 SDK 1.77 / pi-web 0.21 复核修 13 项：启动窗口丢消息、卡片回调超 3s ack、流式正文按字符截断撞 30KB、无单实例锁导致消息回两遍、`register-app` 依赖已删除包一跑就崩；卡片迁移 2.0 与会话列表两级导航也在此版）、feishu **0.1.0**（2026-12-08，装完在 pi 会话里跑 `/feishu` 走完整个绑定流程：扫码建应用、起 daemon、6 位码绑 owner；含只读回放、分叉、卡片三态、会话所有权仲裁）、db **1.3.8**（2026-11-19，读写判定改为白名单，只读模式真正拦住 `COPY`/`GRANT`/`SET`/`VACUUM`/`DO`/`EXPLAIN ANALYZE` 等此前漏判的写语句；生产连接写审计改为先落盘再执行；配置改原子写且损坏不再静默当成空列表）、ssh **0.1.7**（2026-12-03，命令分级改按命令位解析，修复 `ls /srv/unlink`、`grep -c shred` 这类文件名/参数位被误判为破坏性；`bash -c` 与 `$()` 内的嵌入命令仍照扫不漏判；断线退出码归一化为 `null` 并新增 `connLost` 区分断线与超时；`ssh_put`/`ssh_get` 进度节流从「时间+增量」改为仅按时间，`ssh_get` 补上下载进度）。

## 📄 许可

[MIT](./LICENSE)
