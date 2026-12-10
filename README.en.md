<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" width="76" height="76" alt="dk">
  </picture>
</p>

<h1 align="center">dk — a lightweight repository index</h1>

<p align="center">
  A repository index for AI agents: one plain-text index per repository, one line per file,<br>
  recording <b>responsibility · relations · contracts · constraints</b>. Query it before changing code, write back after.
</p>

<p align="center"><sub><a href="README.md">简体中文</a> · English</sub></p>

<p align="center">
  <a href="https://github.com/ADkun/dk/actions/workflows/ci.yml"><img src="https://github.com/ADkun/dk/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="License: MIT"></a>
  <a href="Cargo.toml"><img src="https://img.shields.io/badge/rust-1.88%2B-orange.svg" alt="Rust 1.88+"></a>
</p>

dk does not replace the agent reading source; it answers one question: **which files to read, and why.** One plain-text index per repository, one line per file, recording responsibility, relations, contracts and constraints — query it before you change code, write back after. It turns “what this repository looks like” from repeated rediscovery into one portable, machine-checkable index.

## Install

### CLI
Download `dk-v<version>-<target>.zip` for your platform from [Releases](https://github.com/ADkun/dk/releases), unzip and put `dk` (`dk.exe` on Windows) on your `PATH`; verify with `dk --version`. From source (Rust 1.88+): `cargo install --path crates/dk --locked`.

### DSH plugin `dsh-dk`
Add the plugin to DSH by pointing at the directory that contains its manifest `package/cordis.patch.yml` (this repo: `package/`), any of five ways:
1. **dsh-market**: once listed, click install in dsh-market.
2. **Plugins page · remote**: DSH Plugins page → Add plugin → enter the Git subdirectory containing the manifest, e.g. `https://github.com/ADkun/dk#path:package`.
3. **Plugins page · local**: DSH Plugins page → Add plugin → enter the local directory containing the manifest, e.g. `package/` under your clone (run `cargo build --release` first for a source install).
4. **CLI · local**: `dsh plugin add --profile <profile> link:<local package path>`
5. **CLI · remote**: `dsh plugin add --profile <profile> github:<owner>/<repo>#path:package`

Remote installs (1, 2, 5) fetch the matching `dk` binary automatically via the plugin's `postinstall`, no Rust needed; local link (3, 4) needs a local binary. See [package/README.md](package/README.md) for binary download / proxy / update checks.

### Other harnesses (MCP)
Register `dk mcp` as a stdio MCP server; same tool names and parameters as the plugin — see the [usage guide](docs/usage.md).

## Docs

- Usage: [docs/usage.md](docs/usage.md)
- Design & red lines: [docs/design.md](docs/design.md)
- Protocol & criteria (single source of truth): [docs/spec.md](docs/spec.md)
- Roadmap: [docs/roadmap.md](docs/roadmap.md)

## License

MIT, see [LICENSE](LICENSE).
