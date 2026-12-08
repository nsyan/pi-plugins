# 仓库约定（AGENTS.md）

本文件是给 AI agent 与会话模型的硬约束。与代码注释冲突时以本文件为准。

---

## 版本号与发布（强制）

适用于 `packages/db` 与 `packages/ssh`。

### 1. 版本号：第三段是三位计数器，每次 +1

- 版本形态固定为 `主.次.三位计数器`，第三段是 **100–999 的三位整数**，每次发布严格 +1：`0.1.325 → 0.1.326`。
- **不补零**：`0.1.003` 不是合法 semver（npm/semver 会拒绝，并把 `@0.1.003` 当成 `0.1.3`）。
- **基线对齐**：当前第三段 < 100 的包（如 `0.1.3`、`1.3.9`）下一次发布**一次性**对齐到 `100`，之后严格 +1。这是唯一允许的「跳号」。
- **回卷**：第三段到 `999` 后，下一次发布 `minor + 1`、第三段回 `100`（`1.3.999 → 1.4.100`），CHANGELOG 里要写明回卷。
- **禁止**其它跳号、回退、跨段（不得 `1.3.100 → 1.3.102`、`1.3.100 → 1.5.100`）。
- 这些规则由 `scripts/release.py` 强制执行（`check_version` 会直接拒绝非法版本）。

### 2. 不得自行决定版本号

- **必须等用户明确指示**才改 `package.json` 的 `version`。
- 「改完了」「优化一下」「顺手修了 bug」**都不构成升级授权**。
- 用户说「升版本」「发版」时，按 §1 在当前版本上 +0.0.1。
- 未经指示改了版本号 = 违规，必须回退。

### 3. 发布同样需要明确指示

- `npm publish` 只能由用户授权后执行。
- 发布统一用仓库脚本 `scripts/release.py <db|ssh|feishu>`（bump → CHANGELOG/README → tsc+单测 → publish → 等 registry 生效 → `pi install`）；它按 §1 的 +0.0.1 规则与官方 registry 执行，不要绕过它手改版本号。
- 发布前必须：`npx tsc -p tsconfig.typecheck.json` 通过 + 全量单测通过。
- 发布命令必须显式指定官方 registry（本机全局 registry 是镜像站，会 ENEEDAUTH）：

  ```bash
  npm publish --registry=https://registry.npmjs.org
  ```

### 4. 版本号改动必须同步的位置

改 `version` 时，以下位置要一起改，缺一个都算没改完：

| 位置 | 内容 |
|---|---|
| `packages/<pkg>/package.json` | `"version"` |
| `CHANGELOG.md` | 新增 `## [<pkg> <ver>] - YYYY-MM-DD` 章节 |
| 根 `README.md` | 「当前版本：db **x.y.z** … ssh **x.y.z**」 |
| 源码/测试注释里的版本标记 | 如 `v1.3.8` 这类引用 |

---

## 验证要求（强制）

- 改动策略层（`src/core/policy.ts`、`src/core/sql-text.ts`、方言 `isAllowed`）时，测试矩阵**必须覆盖真实配置组合**，不能只测最严格那一档。
  - db 的确认策略是 `never / write / always` × 只读开关 × 连接级强制只读。
  - 历史事故：`EXPLAIN ANALYZE DELETE` 在「可写 + never」下直执行，而所有测试都跑在只读模式，纯单测完全没暴露。
- 声称「已验证」必须给出可复现的命令与输出，不接受「应该没问题」。

### 验证刚改的代码：先确认跑的是哪一份

会话里的工具调用（`query_database`、`ssh_exec` 等）跑的是**已安装的包**，不是你刚改的本地源码。两者不是同一份代码。

- 改完代码后要验证，只能走两条路之一：
  1. **用 tsx 直接驱动本地源码**（如 `npx tsx -e 'import ... from "./src/..."'`，或在包目录内写临时脚本）；
  2. **发版 → 重装 → `/reload`**，之后才用工具调用验证。
- **禁止**用未重载的工具验证刚改的代码——那验证的是旧版本，会把缺陷放过去。
- 历史事故：`0.1.4` 的「部署失败残留半成品目录」修复已写进本地源码，但用会话工具复测（实际跑 0.1.4）得到“残留 0”，误判为已修；发 `0.1.5` 后才发现工具没加载新代码，缺陷仍存在。
- 判断工具跑的是哪一版：`grep '"version"' ~/.pi/agent/npm/node_modules/<pkg>/package.json`，再用 `diff -rq` 对比包内 `src/` 与仓库源码。

---

## 代码边界

- `packages/*/src/core`、`src/dialects`（db）/ `src/transports`（ssh）**不得 import 任何 pi 运行时模块**，为将来输出 MCP server 保留零依赖边界。
- `index.ts` 只做注册与 UI 编排，执行逻辑放 `src/runtime.ts`（ssh 已如此，db 待收敛）。
