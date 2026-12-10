<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" width="76" height="76" alt="dk">
  </picture>
</p>

<h1 align="center">dk —— 轻量级仓库索引</h1>

<p align="center">
  给 AI Agent 用的仓库索引：一个仓库一份纯文本索引，一行一个文件，<br>
  写清 <b>职责 · 关系 · 契约 · 约束</b>。改代码前查它，改完写回。
</p>

<p align="center"><sub>简体中文 · <a href="README.en.md">English</a></sub></p>

<p align="center">
  <a href="https://github.com/ADkun/dk/actions/workflows/ci.yml"><img src="https://github.com/ADkun/dk/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/rust-1.88%2B-orange.svg" alt="Rust 1.88+"></a>
</p>

dk 不代替 agent 读源码，只回答一个问题：**该读哪些文件，为什么。** 一个仓库一份纯文本索引，一行一个文件，写清职责、关系、契约、约束；改代码前查它，改完写回——把「这个仓库长什么样」从每次重新发现，变成一份便携、可机检的索引。

## 安装

### CLI
从 [Releases](https://github.com/ADkun/dk/releases) 下载对应平台的 `dk-v<版本>-<target>.zip`，解压把 `dk`（Windows 为 `dk.exe`）放进 `PATH`；`dk --version` 验证。从源码装（需 Rust 1.88+）：`cargo install --path crates/dk --locked`。

### DSH 插件 `dsh-dk`
往 DSH 里加这个插件，指向含插件清单 `package/cordis.patch.yml` 的目录（本仓库是 `package/`），五种方式任选：
1. **dsh-market**：收录后，在 dsh-market 里直接点安装。
2. **插件页 · 远程**：DSH 插件页 → 添加插件 → 填 Git 仓库含该清单的子目录，如 `https://github.com/ADkun/dk#path:package`。
3. **插件页 · 本地**：DSH 插件页 → 添加插件 → 填本地含该清单的目录，如你克隆目录下的 `package/`（源码装前先 `cargo build --release`）。
4. **命令行 · 本地**：`dsh plugin add --profile <profile名> link:<本地package路径>`
5. **命令行 · 远程**：`dsh plugin add --profile <profile名> github:<作者名>/<仓库名>#path:package`

远程装（1、2、5）由插件 `postinstall` 按平台自动下载对应 `dk`，无需预装 Rust；本地 link（3、4）需自备二进制。二进制下载 / 代理 / 更新检查见 [package/README.md](package/README.md)。

### 其它 harness（MCP）
把 `dk mcp` 注册成 stdio MCP server，工具名与参数与插件一致；命令与参数见 [使用指南](docs/usage.md)。

## 文档

- 怎么用：[docs/usage.md](docs/usage.md)
- 设计与红线：[docs/design.md](docs/design.md)
- 协议与判据（唯一权威）：[docs/spec.md](docs/spec.md)
- 未来计划：[docs/roadmap.md](docs/roadmap.md)

## License

MIT，见 [LICENSE](LICENSE)。
