---
title: dk 测试指南
owner: ADkun
status: current
last_reviewed: 2026-12-11
---

# dk 测试指南

本表用例主要从 [design.md](design.md) 的不变量与红线穷举而来，每条 T 标注对应不变量（I ← T 单向，非每条 I 都反指）。当前门禁：`cargo test`、插件壳 `npm --prefix package run test:unit` 与 `test:e2e`（e2e 81 条断言）、`node scripts/check-maintain.mjs`、`dk check` 覆盖率 100% 且过期 0。

## 用例总表
| 用例ID | 对象 | 断言内容 | 对应不变量/迁移 | 载体 |
|---|---|---|---|---|
| T1 | Card | 解析/渲染往返一致；缺段补 `-` | I4 | [机检] `card.rs` 单测 |
| T2 | Card | 手改或截断一行 → 行尾 `#h8` 失配被拒 | I1 | [机检] `card.rs` 单测 |
| T3 | Card | 源码变、`@h8` 对不上 → `dk_get` 回 `stale` | I2 | [机检] `store.rs` / e2e |
| T4 | Card | 绝对路径、含 `:`/`@`/`..`、内置目录、二进制扩展 → 拒收 | I3 | [机检] `managed.rs` 单测 + e2e |
| T5 | Index | 硬门不过 → 整条 `rejected`，索引不留半写 | I5 | [机检] e2e 写链路 |
| T6 | Index | 坏行单报、不污染其余行；`repairable` 可 `--fix` 重签 | I6 | [机检] `store.rs` / `check.rs` |
| T7 | Index | 并发两进程写不撕裂（`O_EXCL` 锁 + CAS） | I5 | [机检] `store.rs` 单测 |
| T8 | Sweep | 重跑即续跑：已建且 `@` 未变的自动跳过 | I7 | [机检] `sweep.rs` 单测 |
| T9 | 检索 | 分词（拉丁整词 / CJK 二元组 / 标识符拆分）、BM25 召回不退化 | spec §4 | [机检] `cargo run --release --example statbench` |
| T10 | 工具面 | `dk_map` 四模式互斥：task/paths/dir 同给、空串、`k:0`、类型不符一律报错 | spec §3 | [机检] e2e 断言 |
| T11 | 工具面 | 三处声明（serve / mcp / index.js）工具名与参数逐字一致 | 设计红线① | [机检] e2e 起真 `dk mcp` 对拍 |
| T12 | 零足迹 | `dk store add/list/rm` 与 `dk_store` 同 core；越界 dir 报错 | spec §2.2.1 | [机检] `global.rs` 单测 |
| T13 | L1 块 | AGENTS.md / agents.rs / spec §6.2 三处逐字同；`dk init` 幂等 | spec §6.2 | [机检] `scripts/check-maintain.mjs` |
| T14 | 壳 | 插件提示词含两时机、以 `dk.no_index` 推翻、`ctx.inject` 晚到也补 | spec §6 / §9.3 | [机检] `package/test/prompt.test.mjs` |

## 迁移矩阵（卡片↔源码绑定状态，对应 design.md 的状态机）
| 源\\事件 | dk_put 建/重签 | 源码变动 | 手改 # | 文件删除/移出受管 |
|---|---|---|---|---|
| uncarded | fresh | uncarded | uncarded | uncarded |
| fresh | fresh | stale | repairable | missing |
| stale | fresh | stale | stale | missing |
| repairable | fresh | stale | repairable | missing |
| missing | missing | missing | missing | missing |

> `missing` 只能靠把文件重新放回受管范围、或清理孤儿卡来离开；单靠 `dk_put` 建卡不会复活一张指向不存在文件的卡。

## 消费方契约测试
- DSH 插件与 MCP 是两个消费方，都以 `crates/dk-core/src/serve.rs` 的 `handle()` 为契约。`package/test/e2e.mjs` 起真 `dk mcp` 逐字对拍工具名与参数——契约一改，这里是第一道防线。
- CLI（`crates/dk/src/main.rs`）与核心的约定两端各测一次：e2e 只测 serve 路径，CLI 裸命令（如 `dk map` 无参出目录树）须另有断言（v0.3.2 曾因此漏检）。

## 人工 review 项
| 项 | 验收判据 | 决策人 |
|---|---|---|
| 卡片语义质量（卡写得准不准） | 工具只保证「可检索」不保证「写得对」（axiom A2），无法机检；按 [spec.md](spec.md) §10 抽样复核召回与解释是否可用 | ADkun |
| 三层软提醒是否真降低跳过率 | 抽一次真实会话，看模型是否照 `dk_map` / `dk_get` / `dk_put` 走；不达标不阻塞发版，记入 roadmap | ADkun |
| 壳无业务判断（架构结构） | 代码评审确认 `crates/dk-core/src/serve.rs` 的 `handle()` 是唯一定义处，CLI / `dk mcp` / 插件壳只做参数与输出、无业务分支 | ADkun |
