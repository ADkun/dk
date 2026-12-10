---
title: dk 设计（当前真相）
owner: ADkun
status: current
last_reviewed: 2026-12-11
---

# dk 设计

dk 是给 AI Agent 用的仓库索引：一个仓库一份纯文本索引，一行一个文件，写清**职责 · 关系 · 契约 · 约束**；agent 改代码前查它该读哪些文件，改完写回。**本文只写现状（什么是真的）**；协议与字段的逐字定义以 [spec.md](spec.md) 为准，未来意图见 [roadmap.md](roadmap.md)。

## 职责与边界
负责：
- 卡片格式（解析 / 渲染 / 行尾与源码双哈希）、索引存储与并发写、按任务检索（分词 + BM25 + R 扩散 + 字面兜底）、全量体检。
- 七个工具（dk_init / dk_sweep / dk_map / dk_get / dk_put / dk_check / dk_store）的**唯一行为**（`crates/dk-core/src/serve.rs` 的 `handle()`），以及三个壳对它的转发（CLI、`dk mcp`、DSH 插件）。

不负责：
- 不代替 agent 读源码，**从不返回源码**，只回答「该读哪些文件、为什么」。
- 不做跨仓库图谱——看别的仓库用 `dk -C <目录> map` 只读查看，不切过去写卡。
- 不做流程强制（不注册文件系统 watcher / harness 工具钩子），只做三层软提醒（见 [spec.md](spec.md) §6）。
- 不做给人读的地图产物，不做 CI 门禁策略（`dk check` 可被 CI 调用，阈值由项目自定）。

## 依赖关系
- 依赖（纯 Rust、无 C 依赖、单文件分发）：`blake3` `serde` `serde_json` `unicode-segmentation` `unicode-normalization` `clap` `ignore` `anyhow`。新增依赖前先自问：能否用约 80 行自己写完（`tokenize.rs` 即答案）。
- 契约制品：协议、卡片语法、工具参数与返回体的逐字定义只在 [spec.md](spec.md)（唯一权威）；代码注释里的 `§编号` 都指它。
- 被依赖：DSH 插件（`package/`）经 `dk serve` 的 NDJSON 消费七个工具；其它 harness 经 `dk mcp`（JSON-RPC 2.0）消费同一 `handle()`；CLI 用户与脚本。
- 跨模块改动路由：改工具名或参数，先读 [spec.md](spec.md) §3 与本文「非功能红线」的三处同步约束。

## 核心数据模型

### Card（不可变值对象）
- 形态：一行一张卡，`<path>@<h8>[:tags]: F:<...> | R:<...> | A:<...> | S:<...> #<v8>`。逐字语法见 [spec.md](spec.md) §2.1。
- 属性：`path`（仓库相对、正斜杠）、`@<h8>`（源码内容 blake3 前 8 位）、可选 `tags`（AOCI 兼容位，不解析）、`F/R/A/S` 四段（缺省 `-`）、`#<v8>`（整行前半字节 blake3 前 8 位）。
- 不变量：
  - I1: `#<v8>` 恒等于本行 `#` 之前全部字节的 blake3 前 8 位——手改或截断立即失配。
  - I2: `@<h8>` 记录建卡时该文件源码内容的 blake3 前 8 位；`dk_get` / `dk_check` 以「@ 是否等于当前源码 blake3」判 fresh / stale——卡与源码绑定、过期判定的唯一依据。
  - I3: `path` 必须仓库相对、正斜杠、落在受管范围（能被 walk 收到）；否则整条拒收。
  - I4: 四段可按 ` ^[FRAS]: ` 切分，段内允许 ` | `；修改 = 渲染新行，不原地改字节。

### Index（生命周期型：`map.txt` 与存储目录）
- 形态：默认 `<root>/.dk/map.txt`；已用 `dk_store` 映射时落在 `<子目录>/.dk-idx/map.txt`（零足迹，随分支提交）。`root` 是索引边界与读源码基准，`dir` 只是存放位置，每请求按全局映射重解（[spec.md](spec.md) §2.2.1）。
- 并发与原子：`O_EXCL` 锁 + 心跳；写入用 CAS（新内容 vs 旧内容）原子替换（同目录临时文件 + rename），崩在中间不留半行。
- 不变量：
  - I5: 写入前一次性过全部硬门（行格式、行尾校验、R 指向存在、路径形态/存在/受管，见 [spec.md](spec.md) §8）；任一不过则整条进入 `rejected`，**绝不「先写进去再让 check 报错」**。
  - I6: 坏行单行报错、不污染其余行；`@` 对得上而仅 `#` 失配的归 `repairable`，`dk check --fix` 就地重签。
  - I7: 对已建且 `@` 未变的文件，重复 `dk_sweep` 必跳过（幂等）——重跑即续跑、中断可恢复。

### 卡片与源码的绑定状态（状态机）
`dk_get` / `dk_check` 给每张卡一个状态，迁移只由「重读源码重签 / 文件增删 / 手改」驱动：

```mermaid
stateDiagram-v2
  uncarded --> fresh: dk_put 建卡
  fresh --> stale: 源码变动 @ 失配
  stale --> fresh: 重读源码后 dk_put
  fresh --> repairable: 仅 # 被手改
  repairable --> fresh: dk check --fix
  fresh --> missing: 文件被删或移出受管
  missing --> uncarded: 清理孤儿卡
```

- 每状态「不是什么」：`uncarded`＝受管但无卡（不是坏卡）；`fresh`＝卡与源码一致；`stale`＝源码变了卡没跟（不是格式坏）；`repairable`＝正文合法、`@` 仍对、仅 `#` 手改失配；`missing`＝有卡但文件不在受管范围（孤儿）。
- 迁移唯一入口：`dk_put`（含 `from` / `remove` / `skip`）与 `dk check --fix`；禁止手改 `map.txt` 字节绕过。

## 对外接口
- 七个工具与全部参数 / 返回体：[spec.md](spec.md) §3（唯一权威）；行为实现只有 `crates/dk-core/src/serve.rs` 的 `handle()` 一处。
- 三处声明必须逐字同步：`crates/dk-core/src/serve.rs` 的 `handle`、`crates/dk-core/src/mcp.rs` 的 `tool_specs`、`package/index.js` 的 `SPECS`。
- CLI 子命令（`crates/dk/src/main.rs`）：`init sweep check get put map store tokens config serve mcp`——只做参数与输出，无业务判断。

## 非功能红线
- [机检] **工具名与参数三处声明逐字同步**（serve.rs / mcp.rs / index.js）；e2e 起真 `dk mcp` 逐字对拍。来源：历史上工具数曾写成六个并活了一整版（实际七个）。理由：壳与核心只测一端必然分裂。
- [评] **核心逻辑只在 `crates/dk-core`，任何壳里不许出现业务判断**（`serve.rs` 的 `handle` 是唯一定义处）。理由：三壳共用一份逻辑，否则「CLI 能写、MCP 不能写」。
- [机检] **写入前一次过完硬门、拒收不半写**。来源：审查用破坏实验证明「一个普通文件名就能永久弄坏索引」。
- [评] **不做钩子，只三层软提醒**。理由：钩子要穷举 OS × harness × 文件语义 × 读次数 × 压缩，不可穷举即不可信，不可信的治理工具比没有更糟（[spec.md](spec.md) §6.1）。
- [评] **错的 S 比缺的 S 更有害**：S 段双问（能从 path/F/R/A 推出就不写；不写不会导致改错就不写）。理由：一条过期约束会让下一个模型做出错误决定。

## For Agents
- 动手前先读 [testing-guide.md](testing-guide.md)；改工具 / 参数前再读 [spec.md](spec.md) §3。
- 绝不能：在壳里加业务判断；让三处声明漂移；绕过 `handle()` 另起一套；手改 `map.txt` 字节。
- 拿不准工具的语义边界，停下并升级人类，不要猜。

## 测试与验证
见 [testing-guide.md](testing-guide.md)。
