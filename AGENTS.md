# dk —— 项目约定

<!-- dk:begin -->
本仓库有 dk 索引（一行一文件：职责 / 关系 / 契约 / 约束）。
· 找该读的文件：dk_map {task} 按任务查，已知路径就 dk_get {paths}；别搜完才动手。
· 改某个文件前：先 dk_get 看 R（连带要看的文件）与新鲜度；卡 stale 就先重读源码再改。
· 改完：dk_put 写回你改过的文件（F、R 必写；A、S 没有就省）。
<!-- dk:end -->

dk 是给 AI Agent 用的仓库索引：一个仓库一份纯文本索引，一行一个文件写清职责 / 关系 / 契约 / 约束，让 agent 不读全仓也能找到该读的文件、并知道改它要注意什么。本文件是治理域入口，只放每次请求都要知道的判据；细节按指针下沉到 `docs/`。

## 命令

```bash
# 提交前八条（CI 的 test job 就是这里的七条）
cargo fmt --all --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
npm --prefix package run test:unit      # 插件壳单元（文件清单只在 package/package.json）
npm --prefix package run test:e2e
node scripts/check-maintain.mjs          # 文档机检：版本/断言/预算/引用/提示词/roadmap/过程件
cargo build --release --locked           # 重编前先 Stop-Process -Name dk -Force（常驻 dk serve 占着二进制）
cargo run --release --locked -- check    # 本仓库索引自检
```

## 关键红线

1. 核心逻辑全部在 `crates/dk-core`；CLI、`dk mcp`、DSH 插件只做参数与输出。
2. 工具行为只有一个定义处：`crates/dk-core/src/serve.rs` 的 `handle`。任何壳里都不许出现业务判断。
3. 工具名与参数有三处声明必须同步：`serve.rs` 的 `handle`、`mcp.rs` 的 `tool_specs`、`package/index.js` 的 `SPECS`。改一处就改三处。
4. 卡片格式、工具参数与全部判据的唯一权威是 `docs/spec.md`；代码注释里的 `§编号` 都指它。
5. 新增依赖前先问：这能不能用 80 行自己写完？（`tokenize.rs` 就是答案）

## Quality Gates

| 检查项 | 载体 | 期望结果 |
|---|---|---|
| 格式 / 静态检查 / 单测 / 构建 | [机检] `cargo fmt` · `clippy` · `test` · `build` | 退出码 0 |
| 插件壳 | [机检] `npm --prefix package run test:unit` · `test:e2e` | 退出码 0（e2e 81 条断言） |
| 文档一致性 | [机检] `node scripts/check-maintain.mjs` | 退出码 0 |
| 本仓库索引 | [机检] `cargo run --release --locked -- check` | 覆盖率 100%、过期 0 |
| 红线、理由与人读性 | [评] 对抗评审子智能体 | 无 FAIL 项 |

## 能力边界
- 不做跨仓库图谱：看别的仓库用 `dk -C <目录> map` 只读查看，别切过去写卡。
- 不做流程强制：只三层软提醒（AGENTS.md 受管块 / 系统提示词 / `/dk` 技能），不注册任何钩子。
- 机检证明不了文档与代码语义一致；每条判据须能追到对应测试或评审（见 `docs/testing-guide.md`）。
- 本治理域单入口：`package/`（DSH 插件壳）不单列模块 AGENTS——其独立测试已在 Quality Gates、壳红线并入红线 2、三处声明路由并入红线 3，无模块独有项。

## 阅读主线（阅读顺序，非施工步骤）
- 改功能前：`docs/design.md`（当前真相）→ 动手前看 `docs/testing-guide.md`。
- 改协议 / 工具 / 卡片格式：`docs/spec.md`（唯一权威）。
- 改 CI / 发版 / 同步清单：`docs/maintaining.md`。
- 想知道接下来做什么：`docs/roadmap.md`。
- 面向使用者的装法与命令：`docs/usage.md`。

## 过程件
评审记录、工作稿、`changelog.md` / `handoff.md` / `pending.md` 一律放 `docs-work/`（已在 `.gitignore` 排除，不进版本控制）。
