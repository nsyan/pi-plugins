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
pnpm --filter @nsyan/feishu test          # 222 项
pnpm --filter @nsyan/ssh test             # 285 项
pnpm --filter @nsyan/db  typecheck
pnpm --filter @nsyan/feishu typecheck
pnpm --filter @nsyan/ssh typecheck
```

> `pnpm` workspace 管理；单测用 `tsx --test` + `node:test`，无构建产物（TypeScript 由 pi/tsx 直接加载）。
> 三个包的 README 都有独立的「开发」与「故障排查」章节，含真机回归要求。

## 🤝 贡献

欢迎提交插件或改进建议。新增插件放在 `packages/` 下，遵循现有包结构与零 pi 运行时依赖的 core/dialects 分层约定。

## 📜 更新记录

见 [CHANGELOG.md](./CHANGELOG.md)。当前版本：db **1.3.9**、ssh **0.1.8**、feishu **0.1.1**（2026-12-08：db/ssh 修复 `ctx.mode` 不可信：pi-web 从 0.10 起把 `mode` 谎报成 `tui`，db/ssh 的确认框因此在网页里退化成裸 ANSI 面板且无按钮，现改用 `ui.getAllThemes()` 探真伪，非真终端一律退回宿主原生 `confirm()` 渲染同一份 Markdown；feishu 的会话登记随之把 pi-web 记为 `owner=other`，拒绝话术从「请先在终端 /exit」改为「被 pi-web(pid …) 使用」。feishu 另按 pi 1.8.0 / 飞书 SDK 1.77.0 / pi-web 0.21.0 复核修了一批真会出事的缺陷：启动窗口丢消息、卡片回调超 3s ack、流式正文按字符截断撞 30KB 字节上限、无单实例锁导致消息回两遍，以及 `register-app` 脚本依赖已删除包一跑就崩；卡片迁移 2.0 与会话列表两级导航也在此版）。上一版：feishu **0.1.0**（2026-12-08，装完在 pi 会话里跑 `/feishu` 走完整个绑定流程：扫码建应用、起 daemon、6 位码绑 owner；含只读回放、分叉、卡片三态、会话所有权仲裁）、db **1.3.8**（2026-11-19，读写判定改为白名单，只读模式真正拦住 `COPY`/`GRANT`/`SET`/`VACUUM`/`DO`/`EXPLAIN ANALYZE` 等此前漏判的写语句；生产连接写审计改为先落盘再执行；配置改原子写且损坏不再静默当成空列表）、ssh **0.1.7**（2026-12-03，命令分级改按命令位解析，修复 `ls /srv/unlink`、`grep -c shred` 这类文件名/参数位被误判为破坏性；`bash -c` 与 `$()` 内的嵌入命令仍照扫不漏判；断线退出码归一化为 `null` 并新增 `connLost` 区分断线与超时；`ssh_put`/`ssh_get` 进度节流从「时间+增量」改为仅按时间，`ssh_get` 补上下载进度）。

## 📄 许可

[MIT](./LICENSE)
