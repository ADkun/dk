# dsh-dk —— DSH 插件壳

把 [dk](../README.md) 的七个索引工具接进 DSH。**只做三件事**，没有第四件：

1. **内置拉起** `dk serve`：不需要配 `.mcp.json`，不需要自己起进程；进程死了下次调用自动重起。
2. **原生工具名**：注册成 `dk_map` 而不是 `mcp__dk__dk_map`。
3. **一段系统提示词**（约 300 字，末两个分句是跨库）：用 `dk_map`/`dk_get` 找该读的文件、改某个文件前先 `dk_get` 看 R 与新鲜度，改完 `dk_put` 写回；要看别的仓库就 `dk -C <目录> map <任务描述>` 只读查看，别切过去写卡；那个仓库的索引不全会回 `incomplete`，那就加 `--allow-partial` 只读拿走结果，别替它补卡。它靠
   `ctx.inject(['systemPrompt'], …)` 等宿主服务就绪再注册——加载顺序反过来时会补上，不会静默丢失。

不注册任何钩子，不监听文件系统，不看工具调用。所有行为都来自 `dk serve` 的 NDJSON
（[SPEC §9.2](../SPEC.md)）——这里没有第二份逻辑，只有转发。

## 安装

**推荐：从 npm 安装（自动带二进制）**

按包名 `dsh-dk` 安装（DSH 插件管理器里按名安装，或 `npm install dsh-dk` 后加进 profile）。安装时 `postinstall` 会按平台从 [GitHub Releases](https://github.com/ADkun/dk/releases) 下载对应的 `dk` 二进制放进 `vendor/`，**无需预装 Rust**。若你的 npm / pnpm 默认不跑构建脚本（会提示 build scripts 被拦截），批准一次即可：npm 用 `npm install-scripts approve dsh-dk` 再 `npm rebuild dsh-dk`；pnpm（DSH 插件管理器的默认）用 `pnpm approve-builds` 勾上 `dsh-dk`；也可直接手动执行 `node node_modules/dsh-dk/scripts/install-binary.mjs`。离线 / 想跳过下载可设 `DK_SKIP_DOWNLOAD=1`。

**从源码 / 本机 profile 安装（开发用）**

1. 先有二进制：`cd ../ && cargo build --release`（产出 `target/release/dk.exe`）。
2. 在 `~/.dsh/profiles/<profile>/package.json` 的 `dependencies` 加一行：

   `"dsh-dk": "link:<本仓库绝对路径>/package"`（Windows 上写 `/` 或 JSON 里转义后的双反斜杠，别用单个裸反斜杠）

3. 同一个文件的 `dsh.profile.bundles` 数组里加一行：`"dsh-dk"`。
4. `pnpm install`（在 profile 目录），重启 DSH。

## 配置（插件页设置表单或 `cordis.patch.yml`）

在 DSH 插件页里，dsh-dk 这张卡片会直接内嵌配置表单（或在组件行上点「配置」打开独立页）；改完点「保存」即写回，无需手改文件。也可以直接编辑 `cordis.patch.yml` 的 `config`。改了本插件的 `package.json`（如 `dsh` 清单、`exports`、`files`）后，需重启 DSH 或把该插件行关掉再打开，才会加载新的配置界面——纯刷新页面不够。

| 键 | 默认 | 说明 |
|---|---|---|
| `binary` | 空（自动） | 留空 = 依次找本仓库 `target/{release,debug}/dk`、npm 安装的 `vendor/dk`，再走 PATH；也可写绝对路径 |
| `root` | 空 | 空 = 跟随会话目录：先按全局映射（`~/.dk`）做仓库根最长前缀匹配，再向上找 `.git`；填死则固定那个仓库 |
| `prompt` | `true` | 是否追加那一段系统提示词 |
| `callTimeoutMs` | `120000` | 单次工具调用超时 |

## 设置页：二进制探测与一键下载

「更多 → 设置」里有一张 **dk 仓库索引** 设置页（与插件页配置表单同一套字段）：

- **dk 二进制** 卡片实时探测 dk 是否可用：显示 **可用 / 缺失 / 不可执行**、探测到的路径、版本号与来源（插件配置 / 源码构建 target/release、target/debug / 随包下载 vendor / 系统 PATH），点「重新检测」即重新探测。
- 不可用时，点「下载 dk 二进制」会从 [GitHub Releases](https://github.com/ADkun/dk/releases) 下载与本插件**同版本**的二进制到插件的 `vendor/` 目录，校验 SHA-256，写回插件配置的 `binary` 路径，并让运行中的 `dk serve` 立刻改用新二进制——无需手动放文件或改 PATH。下载时显示「下载中…（经系统代理 / 直连）」与「已下载 / 总字节」。
- 下载默认**走系统代理**：先读 `HTTPS_PROXY` / `HTTP_PROXY` 环境变量，其次读 Windows 注册表 Internet Settings（`ProxyEnable` / `ProxyServer`）；探测到且端口可连就经 `CONNECT` 隧道下载，否则自动**直连兜底**。支持**带账号密码的代理**（`CONNECT` 自动加 `Proxy-Authorization: Basic`，代理回 407 则报「需要认证」），**尊重 `NO_PROXY` / `ProxyOverride`**（命中即直连），识别到 **SOCKS 代理**会明确报「不支持」而不是误当 HTTP。不再依赖 `gh`。
- 失败时不只报「下载失败」，而是给出**具体原因 + 可操作替代方案**，按类别区分：代理连不上 / 经代理下载超时 / 代理需要认证(407) / SOCKS 不支持 / 无法连接 GitHub / 该版本资产不存在(404) / GitHub 拒绝(403) 或限流(429) / 服务端错误(5xx) / 重定向成环(超过跳转上限) / SHA256 校验失败 / 写 `vendor/` 失败 / 解压失败。HTTP 状态码按码分流成更准确的错误码，不再一律「网络不可达」。设置页会直接给出官方 Release 链接、`vendor/` 手动放置路径、必要时可复制的命令——手动放好后点「重新检测」即可。
- 下面复用同一套配置表单（binary / root / prompt / callTimeoutMs），改完点「保存」即写回。

下载来源固定为官方发布（`github.com/ADkun/dk/releases`，版本 = 写进 `package.json` 的 `version`，与 `dk` 版本同号）。刻意**不**追「比插件更新的最新版」：插件与二进制的 NDJSON 协议（SPEC §9.2）必须同版本，跨版可能语义不一致。

## 换个 harness 怎么办

不用这个插件，直接把 `dk mcp` 注册成 MCP server（stdio）即可，工具名与参数完全一致。
非 DSH、非 MCP 的场合用 `dk serve` 的 NDJSON。

## 这个壳刻意不做的事

- 不注入「你还欠一张卡」之类的状态提醒——那需要监听工具调用，边界不可穷举（[SPEC §6.1](../SPEC.md)）。
- 不缓存、不重试、不改写参数：`dk` 说错就原样报给模型，让它自己改。
- 不替你决定哪个目录是仓库：`root` 跟随会话，而不是写死在插件里。
