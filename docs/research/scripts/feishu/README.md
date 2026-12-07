# 调研脚本（2026-12-04 / 12-07 实测基准）

从 `/tmp` 收编（原路径见 `docs/research/2026-12-04-pi-feishu-plugin-design.md` §6/§12）。
均以 `npx tsx` 或 `node` 直接运行，只读本机 `~/.pi/agent/sessions/`，不修改会话文件。

| 脚本 | 用途 |
|---|---|
| `replay.mjs` | 会话回放原型：session JSONL → 飞书卡片分页（树遍历 + 游标） |
| `final.mjs` | 最终回放渲染层原型，含全量断言（§3.3「60 行原型」即此文件） |
| `e2e.mjs` | 端到端：会话 → 分页卡片 → 模拟点「下一页」→ 内容正确推进 |
| `ctxedit.mjs` | `buildSessionProjection` 应用 `context_edit`（replacement:null → 消息清零） |
| `forkcmp.mjs` | 分叉形态对比：`navigateTree` vs `branch` vs `createBranchedSession` |
| `order.mjs` | 条目顺序与 getBranch root→leaf 顺序验证 |
| `perf.mjs` | 3295 条最大会话全量回放渲染耗时（~107ms 基准） |
| `listbench.mjs` | `SessionManager.listAll()` 全量扫描基准（4281ms / 12-07 复测 4078–4098ms） |
| `scan.mjs` | 会话库扫描统计：文件数 / 有效数 / 项目数 / 分叉 / 压缩计数 |
| `probe.mjs` | `SessionManager.open` 只读验证：open + getTree + projection 后 mtime/size 不变 |
| `probe-mtime.mjs` | 12-07 评审探针：同上的独立重测（mtime 断言） |
| `probe2.mjs` | 12-07 评审探针：SDK 装配验证（扩展数 / MCP servers / active tools） |
| `probe-feishu-review.mjs` | 12-07 评审探针：SDK 类型事实核对（navigateTree / bindExtensions / streamingBehavior） |

只读回归进 CI 时以 `probe.mjs` + `probe-mtime.mjs` 的断言为准（§10-4）。
