# dk 使用指南

dk 是一个 CLI：接进 harness 时 DSH 用插件、其它 harness 用 MCP，三者背后是同一份逻辑。本页讲**怎么装、怎么用**；协议与字段的逐字定义见 [spec.md](spec.md)，设计与红线见 [design.md](design.md)，维护与发版见 [maintaining.md](maintaining.md)，插件配置见 [package/README.md](../package/README.md)。

## 安装

| 你要做的 | 何时需要 |
|---|---|
| 装 CLI（下文） | 用 CLI / MCP，或本地 link 装插件时（远程装插件由 postinstall 自动带二进制） |
| 接入 DSH | 想让七个工具以原生名出现，且不用自己起进程 |
| 接入其它 harness（MCP） | 用其它支持 MCP 的 harness |
| 放一份 `/dk` 技能 | 想要主动提醒 |

### 装 CLI
1. **从 Release 装（推荐）**：到 [Releases](https://github.com/ADkun/dk/releases) 下载 `dk-v<版本>-<target>.zip`（tag 带 `v`，例如 `v0.4.4`），按系统 / 架构挑好解压，把 `dk` / `dk.exe` 放进 `PATH` 里的任一目录，`dk --version` 验证。
2. **从源码装**：需要 Rust 1.88+：
   ```bash
   git clone https://github.com/ADkun/dk.git
   cd dk
   cargo install --path crates/dk --locked
   dk --version
   ```
3. 临时试跑、不写进 `PATH`：`cargo build --release --locked`，二进制在 `target/release/dk`。

### 接入 DSH
插件只做三件事：内置拉起 `dk serve`、注册原生工具名、追加一段系统提示词。把插件加进 DSH 的五种方式（dsh-market / 插件页远程 / 插件页本地 / `dsh plugin add` link / github）见 [根 README](../README.md) 的「安装」节；插件配置、二进制探测与一键下载、更新检查见 [package/README.md](../package/README.md)。远程装由 `postinstall` 自动带二进制（无需 Rust），本地 link 前先 `cargo build --release` 或把 `dk` 放进 `PATH`。

放一份 `/dk` 技能副本，DSH 里 `/dk` 才生效：把 `skills/dk/SKILL.md` **复制**（不是链接）到 `~/.dsh/skills/dk/SKILL.md`；改仓库那份要重新同步。

### 接入其它 harness（MCP）
把 `dk mcp` 注册成 stdio MCP server 即可，工具名与参数由 MCP `tools/list` 给出：
```json
{ "mcpServers": { "dk": { "command": "dk", "args": ["-C", "<仓库根目录的绝对路径>", "mcp"] } } }
```
`-C` 是全局选项、固定仓库根；dk 自己不上溯（上溯是壳的职责）。

## 30 秒上手
在要索引的仓库根：
```bash
cd <你的仓库>
dk init        # 建索引（默认 .dk/，已映射则建在子目录 .dk-idx/）与 .dkignore，往 AGENTS.md 追加受管块
dk sweep       # 看还差哪些文件没建卡（只列路径与机器特征，不读源码）
echo '{"entries":[{"path":"AGENTS.md","F":"项目约定与 dk 受管块"}]}' | dk put   # 写卡；省略文件读 stdin
dk map "改会话恢复时的锁竞争"   # 按任务检索卡片；无参给目录树
dk get AGENTS.md               # 取全卡 + 同目录兄弟 + 新鲜度
dk check                       # 全量体检；不干净时 exit 1（--json 给机器读）
```
> 两条边界：写入的 `path` 必须是**已存在且受管**的文件（编一个不存在的会拒）；`dk init` 写的 `AGENTS.md` 自身也受管，所以最小仓库第一次 `dk check` 会报「受管 2 文件 / 1 张卡 / 50%」，给剩下那个文件写卡或 `dk_put` 传 `skip:true` 即回 100%。

## 七个工具速查
一份逻辑、三个壳共用 `dk serve` 的 NDJSON 入口；参数与返回体逐字定义见 [spec.md](spec.md) §3。

| 工具 | 干什么 | 何时用 |
|---|---|---|
| `dk_init` | 建索引目录与 `.dkignore`、写 AGENTS.md 受管块 | 人触发一次，不写卡 |
| `dk_sweep` | 列出还没建卡的文件（路径 + 机器特征，不带源码） | 建库时按批推进 |
| `dk_map` | 按任务描述检索卡片；无参给目录树 | 找该读的文件时 |
| `dk_get` | 按路径取全卡，附同目录兄弟与新鲜度 | 改某个文件前先看 R 与新鲜度 |
| `dk_put` | 写卡；改名用 `from`、删卡用 `remove`/`skip`，批量前可 `dry_run` | 改完立刻写回 |
| `dk_check` | 全量体检：覆盖、过期、失联、坏行、坏 R；`--fix` 就地重签可修复坏行 | 收工前 / CI 里 |
| `dk_store` | 管理零足迹存储目录映射（`<子目录>/.dk-idx`） | 要把索引随分支提交进 git、让仓库根零 dk 产物时 |

## CLI 速查
```text
init  sweep  check  get  put  map  tokens  config  serve  mcp  store
```
- `serve` —— NDJSON，一行一帧 `{id,tool,args}` → `{id,ok,result|error}`
- `mcp` —— MCP stdio 服务器（JSON-RPC 2.0）
- `tokens` —— 统计卡片体量与 token 估算
- `config` —— 打印或写回 `.dk/` 下 `config.json` 的软门阈值（`dk config a=450 total=1000`；原因只写顶层 `_note`）
- `-C <dir>` —— 指定仓库根，默认当前目录（dk 不上溯）

## 卡片长什么样
一行一卡：`<path>@<源码h8>[<tags>]: F:<职责> | R:<关系> | A:<契约> | S:<约束> #<行校验h8>`。四段语义与两个哈希的判据见 [spec.md](spec.md) §2.1。要点：行尾 `#h8` 是这一行正文的 blake3 前 8 位（手改当场报错），`@h8` 是源码指纹（`dk check` 判过期，现算不靠基线）。

## 零足迹重定位（可选）
若想把索引存进仓库内某个你管辖的子目录并提交进 git（随分支走、仓库根零 dk 产物）：
```bash
dk store add <仓库根> libOpenGaussbk   # 登记映射：只给子目录，.dk-idx 由工具自动追加
dk init                                # 在 .dk-idx 下建索引；默认不写根 AGENTS.md
dk store list                          # 查看映射
```
DSH 内直接用工具 `dk_store`（`op=add|list|rm`），与 CLI 同一 core 实现。

## 排除规则
`.dkignore`（`.gitignore` 语法）是唯一的排除声明，人写在顶部；工具判定「不值得建卡」的精确路径追加到末尾 `# dk:proposed` 分节。内置排除四类：七个目录（`.git` `.dk` `node_modules` `target` `.venv` `__pycache__` `.idea`）、二进制扩展名、单个大于 1 MiB 的文件、`.dkignore` 自身。`dist` / `build` / `vendor` 不内置——按生态自己写进 `.dkignore`。

## 三条硬边界
覆盖要么 100%、要么明说没建完；不做流程强制（只三层软提醒）；索引是可删的（删掉 `.dk` 只回到「没有索引」，不留半成品）。展开见 [design.md](design.md) 与 [spec.md](spec.md)。

## 遇到问题
「编不过 / 常驻 dk serve 占着二进制 / macOS runner / npm 发布」等已知会绊人的地方，见 [maintaining.md](maintaining.md) 的「已知会绊人的地方」。
