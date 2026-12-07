//! 存储：`.dk/` 布局、O_EXCL 锁、CAS 写入、`.dkignore` 追加（SPEC §2.2）。
//!
//! 只有一种状态是合法的：受管范围内每个文件都有卡。所以这里没有「待办队列」，
//! 过期由源码哈希现算（`dk_get` / `dk_check`），不需要另立一份账本。

use crate::card::{short_hash, Card, ParseError};
use crate::ignore_rules::Rules;
use crate::managed::{self, Verdict};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

pub const HEADER: &str = "#dk-tok:v1";
/// 写在 HEADER 之后的一行提醒（`#` 开头，加载时当注释跳过）。map.txt 整行自校验，
/// 手改必致坏行——把「别手改、怎么改」直接写在文件里，比藏在 SPEC 里更容易被看见。
pub const HEADER_NOTE: &str =
    "# 这是 dk 自校验索引（整行 hash 自校验），请勿手改：改卡用 dk put / dk_put，修坏行用 dk check --fix。";
/// `.dkignore` 里「模型提议的排除」分节标记。人可整段删除。
pub const PROPOSED_MARK: &str = "# dk:proposed";
const LOCK_STALE: Duration = Duration::from_secs(60);

pub const DEFAULT_IGNORE: &str = "\
# dk 排除声明（.gitignore 语法）。
# 人在此写目录级排除，一次写清，例如：docs/theory/**
# 工具会把「判定不值得建卡」的精确路径追加到下方的 dk:proposed 分节。
";

/// 坏行：行号 + 原因。
pub type ParseFailure = (usize, ParseError);

/// 一次写入请求中的一条。
/// 拒未知字段：schema 里写了 additionalProperties:false，实现不真拒就只是句场面话——
/// 拼错 Fn/F 会被 serde 静默吞掉，模型以为写进去了（审查 F6）。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct PutEntry {
    pub path: String,
    // 卡片字段是大写的（F/R/A/S）。参数名必须与卡片长得一样，
    // 否则模型照着 SPEC 传 F，只会得到一句「新卡必须有 F」——自相矛盾的错误最难查。
    #[serde(default, rename = "F", alias = "f")]
    pub f: Option<String>,
    #[serde(default, rename = "R", alias = "r")]
    pub r: Option<String>,
    #[serde(default, rename = "A", alias = "a")]
    pub a: Option<String>,
    #[serde(default, rename = "S", alias = "s")]
    pub s: Option<String>,
    #[serde(default)]
    pub tags: Option<String>,
    /// 该文件不需要卡：删掉已有卡，并把路径追加进 `.dkignore`。
    #[serde(default)]
    pub skip: bool,
    /// 删掉旧卡但不写入 `.dkignore`（与 `skip` 的差别）：文件仍受管。
    /// 移动 / 改名后清理旧路径用它——`skip` 会把旧路径赶出受管范围，对「搬家」是错的语义。
    #[serde(default)]
    pub remove: bool,
    /// 显式改名：把卡片从 `from` 指向的旧路径迁到 `path`，保留 F/R/A/S/@hash，
    /// 并把全库指向旧路径的 R 引用改写到新路径。目标须已在磁盘上（先 mv 文件再 dk_put）。
    #[serde(default)]
    pub from: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct PutReport {
    pub added: Vec<String>,
    pub updated: Vec<String>,
    pub removed: Vec<String>,
    /// 本次新写入 `.dkignore` 的路径（人不认可就删掉那几行）。
    pub proposed_ignore: Vec<String>,
    /// 拿不到源码或新建卡缺 F 的条目。
    pub rejected: Vec<String>,
    pub bad_lines_kept: usize,
    /// 本次按 `drop_bad` 清掉的坏行数。
    pub bad_lines_dropped: usize,
    /// 软门告警（SPEC §8），不阻断。
    pub warnings: Vec<String>,
}

/// 写入开关。默认保留坏行——宁可留在文件里让人看见，也不静默删掉别人的东西。
#[derive(Debug, Clone, Copy, Default)]
pub struct PutOpts {
    pub drop_bad: bool,
    /// 只算不写：返回将要 added / updated / removed / dropped 的结果，不落盘、不动 .dkignore。
    pub dry_run: bool,
}

/// 软门默认值（SPEC §8）。可从 `.dk/config.json` 的 `limits` 段覆盖。
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub f: usize,
    pub a: usize,
    pub s: usize,
    pub r_items: usize,
    pub total: usize,
    pub sweep_batch: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            f: 200,
            a: 150,
            s: 400,
            r_items: 8,
            total: 800,
            sweep_batch: 10,
        }
    }
}

impl Limits {
    /// 读 `.dk/config.json` 的 `limits` 段覆盖默认值，并把「看得见的配置问题」一并收集。
    /// 坏配置仍不让 `dk check` 失败（exit 0、不进 is_clean），但不再静默：解析失败 /
    /// 未知键 / 类型不对都回一条 warning，由调用方在「建议（不阻断）」里显示。
    fn from_config(dir: &Path) -> (Limits, Vec<String>) {
        let mut limits = Limits::default();
        let mut warns: Vec<String> = Vec::new();
        // 没有这个文件 = 正常，全部沿用默认。
        let Ok(text) = fs::read_to_string(dir.join("config.json")) else {
            return (limits, warns);
        };
        let value: serde_json::Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                warns.push(format!(
                    ".dk/config.json 不是合法 JSON（{e}），已退回默认阈值"
                ));
                return (limits, warns);
            }
        };
        let Some(obj) = value.as_object() else {
            warns.push(".dk/config.json 顶层必须是对象，已退回默认阈值".to_string());
            return (limits, warns);
        };
        for k in obj.keys() {
            if k == "_note" {
                if !obj["_note"].is_string() {
                    warns.push(
                        ".dk/config.json 顶层 `_note` 需为字符串（只写原因，不参与阈值），已忽略"
                            .to_string(),
                    );
                }
                continue;
            }
            if k != "limits" {
                warns.push(format!(
                    ".dk/config.json 含未知顶层键 `{k}`（说明请写顶层 `_note`；阈值只认 `limits`），已忽略"
                ));
            }
        }
        // `limits` 整段可缺。
        let Some(lv) = obj.get("limits") else {
            return (limits, warns);
        };
        let Some(lobj) = lv.as_object() else {
            warns.push(".dk/config.json 的 limits 必须是对象，已忽略".to_string());
            return (limits, warns);
        };
        for (k, v) in lobj {
            let Some(n) = v.as_u64() else {
                warns.push(format!(
                    ".dk/config.json 的 limits.{k} 需为非负整数，已忽略"
                ));
                continue;
            };
            let n = n as usize;
            match k.as_str() {
                "f" => limits.f = n,
                "a" => limits.a = n,
                "s" => limits.s = n,
                "r_items" => limits.r_items = n,
                "total" => limits.total = n,
                "sweep_batch" => limits.sweep_batch = n,
                other => warns.push(format!(
                    ".dk/config.json 的 limits 含未知键 `{other}`（可用：{}），已忽略",
                    limit_keys().join(", ")
                )),
            }
        }
        (limits, warns)
    }
}

/// `limits` 段的全部合法键（顺序即 `dk config` 打印顺序）。
pub fn limit_keys() -> &'static [&'static str] {
    &["f", "a", "s", "r_items", "total", "sweep_batch"]
}

/// `.dk/config.json` 的 `limits` 模式说明（`dk config` 打印它；SPEC §8 是同一份口径）。
/// 每个键都按「可选、未列即默认」讲，避免让人以为要写全。
pub fn limits_schema_help() -> String {
    let d = Limits::default();
    let rows: [(&str, usize, &str); 6] = [
        ("f", d.f, "F 长度上限（字符）"),
        (
            "a",
            d.a,
            "A 长度上限（字符）；A=契约：导出签名 / CLI 参数 / 协议字段 / 表结构",
        ),
        ("s", d.s, "S 长度上限（字符）；S=约束"),
        ("r_items", d.r_items, "R 关系条数上限"),
        (
            "total",
            d.total,
            "单卡总长上限（字符，总量控制优先于分段控制）",
        ),
        (
            "sweep_batch",
            d.sweep_batch,
            "每批 dk_sweep 取几个文件（批量大小，非告警阈值）",
        ),
    ];
    let mut out = String::from(
        ".dk/config.json 的 limits（6 个键，均可选；未列出的项沿用默认，整段缺省即全默认）\n\n",
    );
    for (k, v, meaning) in rows {
        out.push_str(&format!("  {k:<12}{v:>6}   {meaning}\n"));
    }
    out.push_str("\n示例：.dk/config.json = {\"limits\":{\"a\":450,\"total\":1000}}\n");
    out.push_str(
        "说明：可选顶层 `_note`（字符串）只写为什么这样配阈值，不参与阈值；其它顶层键与 limits 里的未知键仍告警。\n",
    );
    out.push_str(
        "f / a / s / r_items / total 是软门：超了只在「建议（不阻断）」里提示，不阻断、不进 is_clean；sweep_batch 是批量大小。\n",
    );
    out
}

pub struct Store {
    root: PathBuf,
    dir: PathBuf,
    /// 存储目录相对仓库根的路径（relocated 模式为 Some("libOpenGaussbk/.dk-idx")；默认 None）。
    dir_rel: Option<String>,
    /// 是否重定位（dir != root/.dk）。驱动 .dkignore 位置、.dk-idx 排除、AGENTS.md 默认等。
    relocated: bool,
    /// 显式指定的存储目录（--store-dir / env），reroute 时复用。
    store_dir_override: Option<PathBuf>,
    /// 全局映射配置文件路径（生产 config_path()；单测可注入以并行安全）。
    cfg_path: PathBuf,
    /// 本仓生效的软门阈值（默认值被 `.dk/config.json` 覆盖后的结果）。
    limits: Limits,
    /// `.dk/config.json` 的解析问题（未知键 / 类型不对 / 坏 JSON）。只在这里攒着，
    /// 由 `dk_check` 的「建议（不阻断）」段与 `dk config` 显示——坏配置不让 check 失败。
    config_warnings: Vec<String>,
}

impl Store {
    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        Self::open_opts(root, None)
    }

    /// 带显式存储目录的构造；全局配置用生产路径 config_path()。
    pub fn open_opts(root: impl AsRef<Path>, store_dir: Option<&Path>) -> Result<Self> {
        Self::open_with_cfg(root, store_dir, crate::global::config_path())
    }

    /// 带显式存储目录 + 显式全局配置路径的构造（单测注入，避开进程级 env）。
    pub fn open_with_cfg(
        root: impl AsRef<Path>,
        store_dir: Option<&Path>,
        cfg_path: impl AsRef<Path>,
    ) -> Result<Self> {
        let root = root.as_ref().to_path_buf();
        let cfg_path = cfg_path.as_ref().to_path_buf();
        let (dir, dir_rel) = crate::global::resolve_dir_in(&root, store_dir, &cfg_path)?;
        let relocated = dir != root.join(".dk");
        let (limits, config_warnings) = Limits::from_config(&dir);
        Ok(Self {
            root,
            dir,
            dir_rel,
            relocated,
            store_dir_override: store_dir.map(|p| p.to_path_buf()),
            cfg_path,
            limits,
            config_warnings,
        })
    }

    /// 全局映射配置文件路径（自愈时读写映射用）。
    pub fn cfg_path(&self) -> &Path {
        &self.cfg_path
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// 存储目录相对仓库根的路径（默认仓库返回 None）。
    pub fn dir_rel(&self) -> Option<&str> {
        self.dir_rel.as_deref()
    }

    /// 是否重定位模式（dir 不在 root/.dk）。
    pub fn is_relocated(&self) -> bool {
        self.relocated
    }

    /// 按当前映射/显式值重新解析 dir（serve 每请求、自愈后调用）。并重读阈值。
    pub fn reroute(&mut self) -> Result<()> {
        let (dir, dir_rel) = crate::global::resolve_dir_in(
            &self.root,
            self.store_dir_override.as_deref(),
            &self.cfg_path,
        )?;
        self.relocated = dir != self.root.join(".dk");
        self.dir = dir;
        self.dir_rel = dir_rel;
        self.reload_config();
        Ok(())
    }

    /// 本仓生效的软门阈值（`.dk/config.json` 覆盖后的结果）。
    pub fn limits(&self) -> &Limits {
        &self.limits
    }

    /// `.dk/config.json` 解析时攒下的问题（未知键 / 类型不对 / 坏 JSON）。
    pub fn config_warnings(&self) -> &[String] {
        &self.config_warnings
    }

    /// 按磁盘上当前的 `.dk/config.json` 重新加载软门阈值与配置告警。
    /// 长驻进程（`dk serve` / `dk mcp`）在每个请求前调用一次：配置与每次新进程的
    /// CLI 行为一致，改配置无需重启（否则阈值被缓存在进程启动那一刻，两条路漂移）。
    pub fn reload_config(&mut self) {
        let (limits, config_warnings) = Limits::from_config(&self.dir);
        self.limits = limits;
        self.config_warnings = config_warnings;
    }

    /// 把若干 `键=值` 写进 `.dk/config.json` 的 `limits` 段：读现有对象、只覆盖给定键、
    /// 保留其它键，漂亮打印后落盘。`pairs` 由 CLI 校验为合法键与非负整数。
    /// 写完请调用方 `reload_config()` 让新阈值立即生效。坏 JSON 不静默覆盖——
    /// 报错让人先修，免得把用户手写的别的内容冲掉。
    pub fn set_limits(&self, pairs: &[(&str, usize)]) -> Result<()> {
        let path = self.dir.join("config.json");
        let mut root: serde_json::Value = if path.exists() {
            let text =
                fs::read_to_string(&path).with_context(|| format!("读 {} 失败", path.display()))?;
            serde_json::from_str(&text).with_context(|| {
                format!(
                    "{} 不是合法 JSON，先修好或删掉它再用 `dk config` 设值",
                    path.display()
                )
            })?
        } else {
            serde_json::json!({})
        };
        let obj = root
            .as_object_mut()
            .with_context(|| format!("{} 顶层必须是对象", path.display()))?;
        let limits = obj.entry("limits").or_insert_with(|| serde_json::json!({}));
        if !limits.is_object() {
            *limits = serde_json::json!({});
        }
        let lmap = limits.as_object_mut().unwrap();
        for (k, v) in pairs {
            lmap.insert((*k).to_string(), serde_json::json!(v));
        }
        fs::create_dir_all(&self.dir)
            .with_context(|| format!("建目录 {} 失败", self.dir.display()))?;
        let mut text = serde_json::to_string_pretty(&root)?;
        text.push('\n');
        fs::write(&path, text).with_context(|| format!("写 {} 失败", path.display()))?;
        Ok(())
    }

    /// `dk config` 的完整输出：模式说明 + 本仓生效阈值 + 配置问题。
    /// 这是「按需可查的那一处」——常驻提示（GUIDANCE / 工具描述）都不放这些参数。
    pub fn config_report(&self) -> String {
        let mut out = limits_schema_help();
        out.push_str(&format!(
            "\n本仓生效阈值：f={} a={} s={} r_items={} total={} sweep_batch={}\n",
            self.limits.f,
            self.limits.a,
            self.limits.s,
            self.limits.r_items,
            self.limits.total,
            self.limits.sweep_batch
        ));
        if self.config_warnings.is_empty() {
            out.push_str("（.dk/config.json 未报问题；没有此文件即全部用默认）\n");
        } else {
            out.push_str(
                "\n⚠ .dk/config.json 有问题（已按默认或所列项生效，不影响 check 通过）：\n",
            );
            for w in &self.config_warnings {
                out.push_str(&format!("  - {w}\n"));
            }
        }
        out
    }

    pub fn ignore_path(&self) -> PathBuf {
        if self.relocated {
            self.dir.join(".dkignore")
        } else {
            self.root.join(".dkignore")
        }
    }

    /// 主索引路径。分片模式（M4）会在这里按 `path` 顶层目录路由到
    /// `.dk/map/<top>.txt`；调用方拿到的仍是一个 `PathBuf`，接口不变。
    pub fn index_file(&self) -> PathBuf {
        self.dir.join("map.txt")
    }

    pub fn is_initialized(&self) -> bool {
        self.dir.is_dir()
    }

    pub fn ensure_layout(&self) -> Result<()> {
        fs::create_dir_all(&self.dir).with_context(|| format!("mkdir {}", self.dir.display()))?;
        let ignore = self.ignore_path();
        if !ignore.exists() {
            fs::write(&ignore, DEFAULT_IGNORE)?;
        }
        if self.relocated {
            let gi = self.dir.join(".gitignore");
            if !gi.exists() {
                fs::write(&gi, "lock\n*.tmp\n")?;
            }
        }
        Ok(())
    }

    fn read_map_raw(&self) -> Result<String> {
        let f = self.index_file();
        if !f.exists() {
            return Ok(String::new());
        }
        // 索引里混进一个坏字节，不该让 check / map / sweep 全部瘫痪：
        // 降级成 U+FFFD 读进来，该行自然变成坏行进坏行容器，check 仍是救命的工具。
        let bytes = fs::read(&f).with_context(|| format!("read {}", f.display()))?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// 读全部卡片。坏行不中断整体读取，行号收在 `errors` 里。
    pub fn load(&self) -> Result<(Vec<Card>, Vec<ParseFailure>)> {
        let raw = self.read_map_raw()?;
        let mut cards = Vec::new();
        let mut errors = Vec::new();
        for (i, line) in raw.lines().enumerate() {
            let t = line.trim_end();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            match Card::parse(t) {
                Ok(c) => cards.push(c),
                Err(e) => errors.push((i + 1, e)),
            }
        }
        Ok((cards, errors))
    }

    /// `.dkignore` 的 `# dk:proposed` 分节里列出的路径。
    pub fn proposed_ignore(&self) -> Result<Vec<String>> {
        let Ok(text) = fs::read_to_string(self.ignore_path()) else {
            return Ok(Vec::new());
        };
        let mut in_section = false;
        let mut out = Vec::new();
        for line in text.lines() {
            let t = line.trim();
            if t == PROPOSED_MARK {
                in_section = true;
                continue;
            }
            if !in_section || t.is_empty() || t.starts_with('#') {
                continue;
            }
            out.push(t.to_string());
        }
        Ok(out)
    }

    /// 把路径追加进 `.dkignore` 的 `# dk:proposed` 分节（已存在则跳过）。
    pub fn append_proposed(&self, paths: &[String]) -> Result<()> {
        let mut text =
            fs::read_to_string(self.ignore_path()).unwrap_or_else(|_| DEFAULT_IGNORE.into());
        let existing = self.proposed_ignore()?;
        let fresh: Vec<&String> = paths.iter().filter(|p| !existing.contains(p)).collect();
        if fresh.is_empty() {
            return Ok(());
        }
        if !text.contains(PROPOSED_MARK) {
            if !text.ends_with('\n') {
                text.push('\n');
            }
            text.push('\n');
            text.push_str(PROPOSED_MARK);
        }
        if !text.ends_with('\n') {
            text.push('\n');
        }
        for p in fresh {
            text.push_str(p);
            text.push('\n');
        }
        fs::write(self.ignore_path(), text)?;
        Ok(())
    }

    /// 写卡。语义：传了的字段覆盖，没传的保留；新路径补全创建。
    pub fn put(&self, entries: &[PutEntry], opts: PutOpts) -> Result<PutReport> {
        if entries.is_empty() {
            bail!("entries 不能为空");
        }
        self.ensure_layout()?;
        let rules = Rules::load(self.root(), &self.ignore_path())?;
        let before_raw = self.read_map_raw()?;

        let mut map: BTreeMap<String, Card> = BTreeMap::new();
        let mut bad: Vec<String> = Vec::new();
        for line in before_raw.lines() {
            let t = line.trim_end();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            match Card::parse(t) {
                Ok(c) => {
                    map.insert(c.path.clone(), c);
                }
                Err(_) => bad.push(t.to_string()),
            }
        }

        let mut report = PutReport::default();
        let mut to_ignore: Vec<String> = Vec::new();
        let mut seen: BTreeMap<String, usize> = BTreeMap::new();

        for (idx, e) in entries.iter().enumerate() {
            let raw = managed::normalize(&e.path);
            // skip 只做形态校验：它最常见的用途恰恰是「这个文件不受管，别再来问我」，
            // 因此不能要求它先通过受管判定。
            if raw.is_empty()
                || raw.starts_with('/')
                || raw.contains(':')
                || raw.contains('@')
                || raw.split('/').any(|s| s == "..")
            {
                report.rejected.push(format!("{}（路径不合法）", e.path));
                continue;
            }
            // remove：删卡但不进 .dkignore（与 skip 的差别）。移动 / 改名后的旧路径用它清理，
            // 文件仍受管——skip 会把旧路径永久赶出索引范围，对「搬家」是错的语义。
            if e.remove {
                if map.remove(&raw).is_some() {
                    report.removed.push(raw.clone());
                }
                continue;
            }
            if e.skip {
                if map.remove(&raw).is_some() {
                    report.removed.push(raw.clone());
                }
                to_ignore.push(raw.clone());
                report.proposed_ignore.push(raw.clone());
                continue;
            }
            // 一次收口：形态 / 是否在库内 / walk 会不会收它 / 正名，全在 managed 里判。
            // 少了这一步就会造出「写得进索引、检索永远看不到」的失联卡，并让 check 永久报错。
            let path = match managed::verify(self.root(), &rules, &e.path, self.dir_rel()) {
                Verdict::Managed { rel } => rel,
                Verdict::Rejected(why) => {
                    report.rejected.push(format!("{}（{why}）", e.path));
                    continue;
                }
            };
            if path != raw {
                report
                    .warnings
                    .push(format!("{} → {}（按磁盘正名）", e.path, path));
            }
            if seen.insert(path.clone(), idx).is_some() {
                report
                    .warnings
                    .push(format!("{path}（同批出现多次，后一条生效）"));
            }
            // SPEC §8 硬门：R 指向必须存在。写进去再让 check 报错，等于把错误推给下一个受害者。
            if let Some(r) = &e.r {
                let bad: Vec<String> = r
                    .split(',')
                    .map(|s| s.trim())
                    .filter_map(|s| s.strip_prefix("code:"))
                    .map(|s| s.trim().to_string())
                    .filter(|p| !managed::exists_in_repo(self.root(), p))
                    .collect();
                if !bad.is_empty() {
                    report
                        .rejected
                        .push(format!("{path}（R 指向不存在：{}）", bad.join(", ")));
                    continue;
                }
                // code: 有硬门，其余前缀与裸文本只当自由文本——于是「跨库文件」写成裸路径也照样
                // 写进去：不校验、连不上邻居、永远不新鲜，看起来记下来了其实什么都没记。
                for item in r.split(',').map(str::trim) {
                    // 「不带命名空间」不能拿「含 :」判：Windows 盘符（D:/other/x.rs）与 URL 都带 :，
                    // 而前者恰恰是最常见的跨库写法，被这条判成有命名空间就静默写进卡（审查 P2-1）。
                    let namespaced = item.starts_with("code:") || item.starts_with("database://");
                    let bare = !item.is_empty() && !namespaced && item.contains('/');
                    if bare && !managed::exists_in_repo(self.root(), item) {
                        report.warnings.push(format!(
                            "{path}（R 里的 {item} 不是库内文件：不带 code: / database:// 前缀的项只当自由文本，不连邻居也不校验；跨库或远程的东西写进卡片正文才算记下来）"
                        ));
                    }
                }
            }
            let Ok(bytes) = fs::read(self.root.join(&path)) else {
                report.rejected.push(format!("{path}（读不到源码）"));
                continue;
            };
            let h = short_hash(&bytes);
            // from：显式改名。把旧路径的卡迁到 path，保留 F/R/A/S，@hash 跟着新源码走，
            // 并把全库指向旧路径的 R 引用一起改到新路径（否则留下悬空 R——诚实 mv 后
            // check 报「坏 R」，mv 必须同时改引用，不能只改卡片自己）。
            if let Some(from_in) = e.from.clone() {
                let old_raw = managed::normalize(&from_in);
                if old_raw == path {
                    // 同名：当普通更新处理，别把卡删了又插回去。
                } else if old_raw.is_empty()
                    || old_raw.starts_with('/')
                    || old_raw.contains(':')
                    || old_raw.contains('@')
                    || old_raw.split('/').any(|s| s == "..")
                {
                    report
                        .rejected
                        .push(format!("{path}（from 路径不合法：{from_in}）"));
                    continue;
                } else {
                    let Some(old) = map.get(&old_raw).cloned() else {
                        report
                            .rejected
                            .push(format!("{path}（from 指向不存在的卡片：{old_raw}）"));
                        continue;
                    };
                    let mut card = old;
                    card.path = path.clone();
                    card.src_hash = h.clone();
                    if let Some(v) = &e.f {
                        card.f = v.clone();
                    }
                    if let Some(v) = &e.r {
                        card.r = v.clone();
                    }
                    if let Some(v) = &e.a {
                        card.a = v.clone();
                    }
                    if let Some(v) = &e.s {
                        card.s = v.clone();
                    }
                    if e.tags.is_some() {
                        card.tags = e.tags.clone().filter(|t| !t.is_empty());
                    }
                    // 回环校验：改名字段同样可能引入换行 / 分段标记。
                    let line = card.render();
                    let round_trip = !line.contains(['\n', '\r'])
                        && matches!(Card::parse(&line), Ok(back) if back.body() == card.body());
                    if !round_trip {
                        report
                            .rejected
                            .push(format!("{path}（from 改名后字段会把卡片行切坏）"));
                        continue;
                    }
                    map.remove(&old_raw);
                    map.insert(path.clone(), card);
                    report.removed.push(old_raw.clone());
                    report.added.push(path.clone());
                    let mut moved_refs = Vec::new();
                    for (p, c) in map.iter_mut() {
                        if rewrite_r(c, &old_raw, &path) {
                            moved_refs.push(p.clone());
                        }
                    }
                    if !moved_refs.is_empty() {
                        report.warnings.push(format!(
                            "{path}（改名自 {old_raw}）：同时改写了 {} 张卡的 R 引用：{}",
                            moved_refs.len(),
                            moved_refs.join("、")
                        ));
                    }
                    continue;
                }
            }
            let orig = map.get(&path).cloned();
            match map.get_mut(&path) {
                Some(c) => {
                    if let Some(v) = &e.f {
                        c.f = v.clone();
                    }
                    if let Some(v) = &e.r {
                        c.r = v.clone();
                    }
                    if let Some(v) = &e.a {
                        c.a = v.clone();
                    }
                    if let Some(v) = &e.s {
                        c.s = v.clone();
                    }
                    if e.tags.is_some() {
                        c.tags = e.tags.clone().filter(|t| !t.is_empty());
                    }
                    c.src_hash = h;
                    report.updated.push(path.clone());
                }
                None => {
                    let Some(f) = e.f.clone().filter(|s| !s.trim().is_empty()) else {
                        report.rejected.push(format!("{path}（新卡必须有 F）"));
                        continue;
                    };
                    map.insert(
                        path.clone(),
                        Card {
                            path: path.clone(),
                            src_hash: h,
                            tags: e.tags.clone().filter(|t| !t.is_empty()),
                            f,
                            r: e.r.clone().unwrap_or_else(|| "-".into()),
                            a: e.a.clone().unwrap_or_else(|| "-".into()),
                            s: e.s.clone().unwrap_or_else(|| "-".into()),
                        },
                    );
                    report.added.push(path.clone());
                }
            }
            // 回环校验：渲染出的行必须能原样解析回同一张卡。
            // 字段里有换行、或出现「 | R:」这类分段标记，都会把这行切成两条：
            // 写进去就是一条永久坏行，而原卡也随之消失。这与「文件名带 @」是同类入口，
            // 所以它必须和别的硬门一样在写入前判，不能留给 check 事后报。
            if let Some(c) = map.get(&path) {
                let line = c.render();
                // 换行不会让 parse 失败（校验和覆盖的是含换行的整串），但写进 map.txt 后
                // 一张卡就变成两条物理行，第二条必然成坏行。所以单行性必须单独判。
                let round_trip = !line.contains(['\n', '\r'])
                    && matches!(Card::parse(&line), Ok(back) if back.body() == c.body());
                if !round_trip {
                    report.added.retain(|p| p != &path);
                    report.updated.retain(|p| p != &path);
                    report.rejected.push(format!(
                        "{path}（字段里有换行或「 | F:」这类分段标记，会把卡片行切坏）"
                    ));
                    match orig {
                        Some(prev) => {
                            map.insert(path.clone(), prev);
                        }
                        None => {
                            map.remove(&path);
                        }
                    }
                }
            }
        }

        // 软门只跑本批动过的卡：一次 put 改 16 个文件却回吐全仓 100+ 条既有告警，
        // 真正该看的 16 条反而被淹掉。全库软门体检归 dk_check（见 check::run 的 soft_warnings）。
        let touched: Vec<String> = report
            .added
            .iter()
            .chain(report.updated.iter())
            .cloned()
            .collect();
        for p in &touched {
            if let Some(c) = map.get(p) {
                report.warnings.extend(soft_gate(c, &self.limits));
            }
        }
        let mut out = String::new();
        out.push_str(HEADER);
        out.push('\n');
        out.push_str(HEADER_NOTE);
        out.push('\n');
        for c in map.values() {
            out.push_str(c.render().trim_end());
            out.push('\n');
        }
        if !bad.is_empty() {
            if opts.drop_bad {
                report.bad_lines_dropped = bad.len();
            } else {
                out.push_str("# 以下为无法解析的历史行，未纳入索引，请人工处理\n");
                for b in &bad {
                    out.push_str(b);
                    out.push('\n');
                }
                report.bad_lines_kept = bad.len();
            }
        }

        // dry_run：算完就返回，不落盘、不动 .dkignore。并发安全仍靠下面正式写入前的 CAS。
        if !opts.dry_run {
            // CAS：从读到写之间若被别的进程改过，直接失败，不做合并猜测。
            if self.read_map_raw()? != before_raw {
                bail!("索引在写入期间被其他进程修改，请重试");
            }
            let idx = self.index_file();
            let tmp = self.dir.join("map.txt.tmp");
            {
                let mut f = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(true)
                    .open(&tmp)
                    .with_context(|| format!("open {}", tmp.display()))?;
                f.write_all(out.as_bytes())?;
                f.sync_all()?;
            }
            fs::rename(&tmp, &idx).with_context(|| format!("rename -> {}", idx.display()))?;

            if !to_ignore.is_empty() {
                self.append_proposed(&to_ignore)?;
            }
        }
        // 同批里同一个 path 出现两次时，added/updated 会各记一次。索引本身没错（后一条生效），
        // 但报告说「写了两个文件」是假话——而这份报告是 agent 判断「还差什么」的唯一依据。
        // 两个列表各用一个集合：共用一个集合会让 added 把 updated 里的同名路径吞掉。
        let mut seen_added = std::collections::HashSet::new();
        report.added.retain(|p| seen_added.insert(p.clone()));
        let mut seen_updated = std::collections::HashSet::new();
        report.updated.retain(|p| seen_updated.insert(p.clone()));
        Ok(report)
    }

    /// 读源码现算指纹。文件不存在返回 None。
    pub fn source_hash(&self, rel: &str) -> Option<String> {
        fs::read(self.root.join(rel)).ok().map(|b| short_hash(&b))
    }

    /// 原始行（供 check 判定坏行能否就地重签；load 只给错误、不给行文）。
    pub fn raw_lines(&self) -> Result<Vec<String>> {
        Ok(self
            .read_map_raw()?
            .lines()
            .map(|s| s.to_string())
            .collect())
    }
}

/// 把一张卡 R 里指向 `old` 的引用改到 `new`：裸路径 == old 的整条替换，
/// code:old 的换成 code:new。返回是否改动。重渲染时 #hash 会随之重算。
fn rewrite_r(card: &mut Card, old: &str, new: &str) -> bool {
    if card.r == "-" {
        return false;
    }
    let mut changed = false;
    let tokens: Vec<String> = card
        .r
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|t| {
            if t == old {
                changed = true;
                new.to_string()
            } else if let Some(rest) = t.strip_prefix("code:") {
                if rest.trim() == old {
                    changed = true;
                    format!("code:{new}")
                } else {
                    t.to_string()
                }
            } else {
                t.to_string()
            }
        })
        .collect();
    if changed {
        card.r = tokens.join(", ");
    }
    changed
}

pub fn soft_gate(c: &Card, l: &Limits) -> Vec<String> {
    let mut w = Vec::new();
    let n = |s: &str| if s == "-" { 0 } else { s.chars().count() };
    if n(&c.f) > l.f {
        w.push(format!("{}: F 超过 {} 字符", c.path, l.f));
    }
    if n(&c.a) > l.a {
        w.push(format!("{}: A 超过 {} 字符", c.path, l.a));
    }
    if n(&c.s) > l.s {
        w.push(format!("{}: S 超过 {} 字符", c.path, l.s));
    }
    if c.r_paths().len() > l.r_items {
        w.push(format!("{}: R 超过 {} 条", c.path, l.r_items));
    }
    if c.char_len() > l.total {
        w.push(format!("{}: 单卡超过 {} 字符", c.path, l.total));
    }
    w
}

/// 单文件锁。O_EXCL 创建；持有者持续心跳，心跳停了超过 `LOCK_STALE` 才算陈旧。
///
/// 只看 mtime 不够：十万文件首次建卡实测 73 s，超过任何固定阈值，
/// 第二个进程就会误判持有者已死并接管，然后双方 CAS 撞车。
pub struct Lock {
    path: PathBuf,
    /// 本进程写进锁文件的唯一令牌（pid + 纳秒）。Drop 时比对：只删自己创建的锁。
    token: String,
    stop: Arc<AtomicBool>,
}

impl Lock {
    pub fn acquire(dir: &Path, timeout: Duration) -> Result<Self> {
        let path = dir.join("lock");
        let start = SystemTime::now();
        loop {
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut f) => {
                    // 令牌唯一标识「这一次加锁」：心跳停顿被别人接管后，本进程结束时
                    // 绝不能把接管者的锁删掉（那会让第三个进程同时进来）。
                    let token = format!(
                        "{}-{}",
                        std::process::id(),
                        SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .map(|d| d.as_nanos())
                            .unwrap_or(0)
                    );
                    let _ = write!(f, "{token}");
                    let _ = f.sync_all();
                    let stop = Arc::new(AtomicBool::new(false));
                    let hb_path = path.clone();
                    let hb_token = token.clone();
                    let hb_stop = Arc::clone(&stop);
                    std::thread::spawn(move || loop {
                        // 每 10 s 摸一次 mtime；stop 置位后 250 ms 内退出。
                        for _ in 0..40 {
                            if hb_stop.load(Ordering::Relaxed) {
                                return;
                            }
                            std::thread::sleep(Duration::from_millis(250));
                        }
                        // 只刷新「还是自己的」锁：被接管后（内容已换成别人的 token）立即停手，
                        // 免得僵尸心跳把别人的锁一直焐热、让它永不过期。
                        match fs::read_to_string(&hb_path) {
                            Ok(cur) if cur.trim() == hb_token => {
                                if let Ok(f) = OpenOptions::new().write(true).open(&hb_path) {
                                    if hb_stop.load(Ordering::Relaxed) {
                                        return;
                                    }
                                    let _ = f.set_modified(SystemTime::now());
                                }
                            }
                            Ok(_) => return,
                            // 读不到（可能正被重建）：这一拍跳过，不误判。
                            Err(_) => {}
                        }
                    });
                    return Ok(Self { path, token, stop });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    // 陈旧锁：mtime 超过 60s 视为持有者已死，接管。
                    let stale_of = |p: &Path| {
                        fs::metadata(p)
                            .and_then(|m| m.modified())
                            .ok()
                            .and_then(|t| t.elapsed().ok())
                            .map(|d| d > LOCK_STALE)
                            .unwrap_or(false)
                    };
                    if stale_of(&path) {
                        // 两次 stat 之间若持有者刷新了 mtime，第二次会返回 false 而不删——缩小窗口。
                        // 真正的原子性靠下面的 create_new；mtime 判活本身有 TOCTOU，本地单用户下可接受。
                        if stale_of(&path) {
                            let _ = fs::remove_file(&path);
                        }
                        continue;
                    }
                    if start.elapsed().unwrap_or_default() > timeout {
                        bail!("索引被另一个进程锁住（{}），稍后重试", path.display());
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
                Err(e) => return Err(e).with_context(|| format!("create {}", path.display())),
            }
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        // 只删自己写的锁：心跳停顿被别人接管后，此文件已是别人的令牌，
        // 无条件 remove_file 会把别人的互斥一起删掉（三方同时进临界区）。
        if let Ok(cur) = fs::read_to_string(&self.path) {
            if cur.trim() == self.token {
                let _ = fs::remove_file(&self.path);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(tag: &str) -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join("src")).unwrap();
        p
    }

    /// 长驻进程每请求调 `reload_config`：同一份 Store 必须先看到默认值，
    /// 改了 `.dk/config.json` 之后无需重开也能立刻反映新阈值与告警（serve/mcp 与 CLI 一致）。
    #[test]
    fn reload_config_reflects_file_changes_without_reopening() {
        let root = tmp("store_reload");
        fs::create_dir_all(root.join(".dk")).unwrap();
        let mut s = Store::open(&root).unwrap();
        assert_eq!(s.limits().a, Limits::default().a);
        assert!(s.config_warnings().is_empty());

        fs::write(
            root.join(".dk/config.json"),
            r#"{"limits":{"a":450,"bogus":1}}"#,
        )
        .unwrap();
        s.reload_config();
        assert_eq!(s.limits().a, 450, "改配置后应看到新阈值");
        assert!(!s.config_warnings().is_empty(), "未知键应可见");

        fs::write(root.join(".dk/config.json"), r#"{"limits":{"a":99}}"#).unwrap();
        s.reload_config();
        assert_eq!(s.limits().a, 99);
        assert!(s.config_warnings().is_empty());
    }

    /// `dk config 键=值` 的写回：读现有对象、只覆盖给定键、保留其它键（含未知顶层键），
    /// 落盘后 reload 生效；坏 JSON 不静默覆盖，报错让人先修。
    #[test]
    fn set_limits_merges_and_refuses_bad_json() {
        let root = tmp("store_set_limits");
        fs::create_dir_all(root.join(".dk")).unwrap();
        fs::write(
            root.join(".dk/config.json"),
            r#"{"_note":"keep","limits":{"s":111}}"#,
        )
        .unwrap();
        let mut s = Store::open(&root).unwrap();
        s.set_limits(&[("a", 450), ("total", 1000)]).unwrap();
        let txt = fs::read_to_string(root.join(".dk/config.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&txt).unwrap();
        assert_eq!(v["limits"]["a"], 450);
        assert_eq!(v["limits"]["total"], 1000);
        assert_eq!(v["limits"]["s"], 111, "未指定的旧键应保留");
        assert_eq!(v["_note"], "keep", "顶层说明应保留");
        s.reload_config();
        assert_eq!(s.limits().a, 450);
        assert!(
            s.config_warnings().is_empty(),
            "顶层字符串 `_note` 不该告警"
        );
        // 坏 JSON：报错而不是把用户别的内容冲掉
        fs::write(root.join(".dk/config.json"), "{ not json ]").unwrap();
        assert!(s.set_limits(&[("a", 1)]).is_err(), "坏 JSON 应报错不覆盖");
    }

    /// `_note` 是顶层说明的唯一写法：字符串可用、非字符串与 limits._note 仍告警。
    #[test]
    fn note_key_is_documented_not_a_threshold() {
        let root = tmp("store_note_key");
        fs::create_dir_all(root.join(".dk")).unwrap();

        fs::write(
            root.join(".dk/config.json"),
            r#"{"_note":"a=500 是本仓自然断点","limits":{"a":500}}"#,
        )
        .unwrap();
        let s = Store::open(&root).unwrap();
        assert_eq!(s.limits().a, 500);
        assert!(
            s.config_warnings().is_empty(),
            "顶层字符串 `_note` 不该告警"
        );

        fs::write(
            root.join(".dk/config.json"),
            r#"{"_note":123,"limits":{"a":501}}"#,
        )
        .unwrap();
        let s = Store::open(&root).unwrap();
        assert_eq!(s.limits().a, 501);
        assert_eq!(s.config_warnings().len(), 1);
        assert!(s.config_warnings()[0].contains("`_note` 需为字符串"));

        fs::write(
            root.join(".dk/config.json"),
            r#"{"_limits":{},"limits":{"a":502}}"#,
        )
        .unwrap();
        let s = Store::open(&root).unwrap();
        assert_eq!(s.config_warnings().len(), 1);
        let w = &s.config_warnings()[0];
        assert!(w.contains("说明请写顶层 `_note`") && w.contains("阈值只认 `limits`"));

        fs::write(
            root.join(".dk/config.json"),
            r#"{"limits":{"_note":"x","a":503}}"#,
        )
        .unwrap();
        let s = Store::open(&root).unwrap();
        assert_eq!(s.config_warnings().len(), 1);
        assert!(s.config_warnings()[0].contains("limits._note 需为非负整数"));
    }

    /// R 里写成库外路径时只给 warning、不拒收；但「库外」必须真被认出来——
    /// Windows 盘符与 URL 都带 `:`，拿「含 :」判命名空间会把它们放过（审查 P2-1）。
    #[test]
    fn put_warns_on_outside_r_but_keeps_code_hard_gate() {
        let root = tmp("store_r_outside");
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        fs::write(root.join("src/b.rs"), "fn b(){}\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let put = |r: &str| {
            s.put(
                &[PutEntry {
                    path: "src/a.rs".into(),
                    f: Some("甲".into()),
                    r: Some(r.into()),
                    a: None,
                    s: None,
                    tags: None,
                    skip: false,
                    ..Default::default()
                }],
                PutOpts {
                    drop_bad: false,
                    ..Default::default()
                },
            )
            .unwrap()
        };

        // 库内：不吵
        let rep = put("code:src/b.rs");
        assert!(rep.warnings.is_empty(), "{:?}", rep.warnings);
        assert!(rep.rejected.is_empty());

        // 库外裸路径（含 Windows 盘符 / URL / 相对爬升）：告警但写进去
        for r in [
            "../other/a.rs",
            "D:/other/repo/x.rs",
            "https://github.com/x/y.rs",
            "/etc/passwd",
        ] {
            let rep = put(r);
            assert!(
                rep.warnings.iter().any(|w| w.contains("不是库内文件")),
                "{r} 应给 warning，实际 {:?}",
                rep.warnings
            );
            assert!(rep.rejected.is_empty(), "{r} 不该被拒收");
        }

        // code: 仍是硬门：整条拒收，不写半张卡
        let rep = put("code:D:/other/x.rs");
        assert!(rep.warnings.is_empty());
        assert!(rep.rejected.iter().any(|e| e.contains("R 指向不存在")));
    }

    #[test]
    fn put_creates_and_merges() {
        let root = tmp("store_merge");
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let rep = s
            .put(
                &[PutEntry {
                    path: "src/a.rs".into(),
                    f: Some("甲".into()),
                    r: Some("src/b.rs".into()),
                    a: None,
                    s: None,
                    tags: None,
                    skip: false,
                    ..Default::default()
                }],
                PutOpts::default(),
            )
            .unwrap();
        assert_eq!(rep.added.len(), 1);
        // 只改 F，R 必须保留
        s.put(
            &[PutEntry {
                path: "src/a.rs".into(),
                f: Some("乙".into()),
                r: None,
                a: None,
                s: None,
                tags: None,
                skip: false,
                ..Default::default()
            }],
            PutOpts::default(),
        )
        .unwrap();
        let (cards, errs) = s.load().unwrap();
        assert!(errs.is_empty());
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].f, "乙");
        assert_eq!(cards[0].r, "src/b.rs");
    }

    #[test]
    fn skip_removes_card_and_lands_in_ignore() {
        let root = tmp("store_skip");
        fs::write(root.join("src/gen.js"), "x\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        s.put(
            &[PutEntry {
                path: "src/gen.js".into(),
                f: Some("生成物".into()),
                r: None,
                a: None,
                s: None,
                tags: None,
                skip: false,
                ..Default::default()
            }],
            PutOpts::default(),
        )
        .unwrap();
        let rep = s
            .put(
                &[PutEntry {
                    path: "src/gen.js".into(),
                    f: None,
                    r: None,
                    a: None,
                    s: None,
                    tags: None,
                    skip: true,
                    ..Default::default()
                }],
                PutOpts::default(),
            )
            .unwrap();
        assert_eq!(rep.removed.len(), 1);
        assert_eq!(s.load().unwrap().0.len(), 0);
        assert_eq!(s.proposed_ignore().unwrap(), vec!["src/gen.js".to_string()]);
    }

    #[test]
    fn new_entry_without_f_is_rejected() {
        let root = tmp("store_nof");
        fs::write(root.join("src/a.rs"), "x\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let rep = s
            .put(
                &[PutEntry {
                    path: "src/a.rs".into(),
                    f: None,
                    r: None,
                    a: None,
                    s: None,
                    tags: None,
                    skip: false,
                    ..Default::default()
                }],
                PutOpts::default(),
            )
            .unwrap();
        assert_eq!(rep.rejected.len(), 1);
        assert!(s.load().unwrap().0.is_empty());
    }

    #[test]
    fn lock_is_exclusive() {
        let root = tmp("store_lock");
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let _a = Lock::acquire(s.dir(), Duration::from_millis(50)).unwrap();
        let b = Lock::acquire(s.dir(), Duration::from_millis(50));
        assert!(b.is_err());
    }

    /// Drop 不能删掉「已被别人接管」的锁：心跳停顿 >60s 被接管后，原持有者结束时
    /// 无脑 remove_file 会把接管者的锁删掉，第三个进程随即也能进临界区。
    #[test]
    fn drop_leaves_a_lock_that_was_taken_over() {
        let root = tmp("store_lock_takeover");
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let a = Lock::acquire(s.dir(), Duration::from_millis(50)).unwrap();
        // 模拟 B 接管：把锁文件内容换成别人的令牌。
        fs::write(s.dir().join("lock"), "someone-else-token").unwrap();
        drop(a);
        assert!(
            s.dir().join("lock").exists(),
            "A 结束时不该删掉已被接管的锁"
        );
    }

    fn entry(path: &str) -> PutEntry {
        PutEntry {
            path: path.into(),
            f: Some("职责".into()),
            r: None,
            a: None,
            s: None,
            tags: None,
            skip: false,
            ..Default::default()
        }
    }

    #[test]
    fn rejects_paths_that_would_break_the_index() {
        let root = tmp("store_bad_paths");
        fs::write(root.join("src/a.rs"), "x\n").unwrap();
        fs::create_dir_all(root.join("img")).unwrap();
        fs::write(root.join("img/logo@2x.png"), "x").unwrap();
        fs::write(root.join("img/plain.png"), "x").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let rep = s
            .put(
                &[
                    entry("img/logo@2x.png"),
                    entry("C:/Windows/win.ini"),
                    entry("img/plain.png"),
                    entry("src/missing.rs"),
                    entry("src/a.rs"),
                ],
                PutOpts::default(),
            )
            .unwrap();
        assert_eq!(rep.added, vec!["src/a.rs".to_string()]);
        assert_eq!(rep.rejected.len(), 4, "{:?}", rep.rejected);
        // 关键：索引没被写坏。写进去再让 check 报错，等于把错误推给下一个受害者。
        let (cards, errs) = s.load().unwrap();
        assert!(errs.is_empty());
        assert_eq!(cards.len(), 1);
    }

    #[test]
    fn rejects_r_pointing_nowhere() {
        let root = tmp("store_bad_r");
        fs::write(root.join("src/a.rs"), "x\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        let mut e = entry("src/a.rs");
        e.r = Some("code:src/nope.rs".into());
        let rep = s.put(&[e], PutOpts::default()).unwrap();
        assert_eq!(rep.rejected.len(), 1);
        assert!(s.load().unwrap().0.is_empty());
    }

    #[test]
    fn report_lists_do_not_double_count_a_path() {
        let root = tmp("dedup");
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        let mut one = entry("src/a.rs");
        one.f = Some("一".into());
        let mut two = entry("src/a.rs");
        two.f = Some("二".into());
        let rep = s.put(&[one, two], PutOpts::default()).unwrap();
        assert_eq!(rep.added.len(), 1);
        assert_eq!(rep.updated.len(), 1);
        assert!(rep.warnings.iter().any(|w| w.contains("同批出现多次")));
        assert_eq!(s.load().unwrap().0[0].f, "二", "后一条生效");
    }
    #[test]
    fn rejects_cards_whose_text_would_break_the_line() {
        let root = tmp("round_trip");
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        std::fs::write(s.root().join("src/a.rs"), "fn a() {}\n").unwrap();
        // 字段里出现「 | R:」会被行解析当成新字段起点：写进去就是永久坏行。
        let mut e = entry("src/a.rs");
        e.f = Some("甲 | R:乙".into());
        let rep = s.put(&[e], PutOpts::default()).unwrap();
        assert_eq!(rep.rejected.len(), 1, "{:?}", rep.rejected);
        assert!(rep.added.is_empty());
        assert!(s.load().unwrap().0.is_empty());
    }

    #[test]
    fn rejects_cards_with_newlines_and_keeps_the_old_card() {
        let root = tmp("newline_card");
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        std::fs::write(s.root().join("src/a.rs"), "fn a() {}\n").unwrap();
        let mut good = entry("src/a.rs");
        good.f = Some("甲".into());
        s.put(&[good], PutOpts::default()).unwrap();
        let mut bad = entry("src/a.rs");
        bad.f = Some("甲\n乙".into());
        let rep = s.put(&[bad], PutOpts::default()).unwrap();
        assert_eq!(rep.rejected.len(), 1);
        let (cards, errs) = s.load().unwrap();
        assert!(errs.is_empty(), "{errs:?}");
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].f, "甲", "旧卡必须保留，不能被一次坏更新吞掉");
    }
    #[test]
    fn broken_bytes_degrade_to_bad_lines_and_can_be_dropped() {
        let root = tmp("store_broken_bytes");
        fs::write(root.join("src/a.rs"), "x\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        s.put(&[entry("src/a.rs")], PutOpts::default()).unwrap();
        // 往索引里塞一个非 UTF-8 字节：读不能崩，坏行要能被看见、也能被清掉。
        let mut raw = fs::read(s.index_file()).unwrap();
        raw.extend_from_slice(b"\xff\xfe bad\n");
        fs::write(s.index_file(), &raw).unwrap();
        let (cards, errs) = s.load().unwrap();
        assert_eq!(cards.len(), 1);
        assert_eq!(errs.len(), 1);
        let rep = s
            .put(
                &[entry("src/a.rs")],
                PutOpts {
                    drop_bad: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(rep.bad_lines_dropped, 1);
        assert!(s.load().unwrap().1.is_empty());
    }

    /// remove：删卡但不碰 .dkignore（文件仍受管）。这是移动/改名后清理旧路径的对称操作，
    /// 与 skip（删卡 + 记入提议忽略）语义相反。
    #[test]
    fn remove_drops_card_without_touching_ignore() {
        let root = tmp("store_remove");
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        s.put(&[entry("src/a.rs")], PutOpts::default()).unwrap();
        assert_eq!(s.load().unwrap().0.len(), 1);
        let rep = s
            .put(
                &[PutEntry {
                    path: "src/a.rs".into(),
                    remove: true,
                    ..Default::default()
                }],
                PutOpts::default(),
            )
            .unwrap();
        assert_eq!(rep.removed, vec!["src/a.rs".to_string()]);
        assert!(rep.proposed_ignore.is_empty(), "remove 不该写 .dkignore");
        assert!(s.load().unwrap().0.is_empty());
        let ignore = fs::read_to_string(s.ignore_path()).unwrap_or_default();
        assert!(
            !ignore.contains("src/a.rs"),
            ".dkignore 不该出现 {ignore:?}"
        );
    }

    /// from：显式改名——保留字段、重算 #hash，并把全库指向旧路径的 R 一起改写。
    #[test]
    fn from_renames_card_and_rewrites_references() {
        let root = tmp("store_from");
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        fs::write(root.join("src/b.rs"), "fn b(){}\n").unwrap();
        fs::write(root.join("src/c.rs"), "fn c(){}\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        // a 有卡；b 通过 code: 依赖 a。
        s.put(
            &[
                PutEntry {
                    path: "src/a.rs".into(),
                    f: Some("甲".into()),
                    ..Default::default()
                },
                PutEntry {
                    path: "src/b.rs".into(),
                    f: Some("乙".into()),
                    r: Some("code:src/a.rs".into()),
                    ..Default::default()
                },
            ],
            PutOpts::default(),
        )
        .unwrap();
        // 把 a 的卡改名为 c2（真名 src/c.rs 已在盘上）。
        let rep = s
            .put(
                &[PutEntry {
                    path: "src/c.rs".into(),
                    from: Some("src/a.rs".into()),
                    ..Default::default()
                }],
                PutOpts::default(),
            )
            .unwrap();
        assert!(rep.removed.contains(&"src/a.rs".to_string()));
        assert!(rep.rejected.is_empty(), "{:?}", rep.rejected);
        let cards = s.load().unwrap().0;
        let by = |p: &str| cards.iter().find(|c| c.path == p).cloned();
        assert!(by("src/a.rs").is_none(), "旧路径的卡应已消失");
        let c = by("src/c.rs").expect("新路径应有卡");
        assert_eq!(c.f, "甲", "from 应保留 F");
        // 另一张卡原来指向 src/a.rs 的 R 应被改写成 src/c.rs。
        let refer = cards
            .iter()
            .find(|x| x.r.contains("code:src/c.rs"))
            .expect("指向旧路径的 R 应被改写为新路径");
        assert!(!refer.r.contains("src/a.rs"));
    }

    /// dry_run：只算不写——报告照出，但索引与 .dkignore 一个字节都不动。
    #[test]
    fn dry_run_reports_but_writes_nothing() {
        let root = tmp("store_dry");
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        fs::write(root.join("src/b.rs"), "fn b(){}\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        s.put(&[entry("src/a.rs")], PutOpts::default()).unwrap();
        let before = fs::read(s.index_file()).unwrap();
        let rep = s
            .put(
                &[PutEntry {
                    path: "src/b.rs".into(),
                    f: Some("乙".into()),
                    ..Default::default()
                }],
                PutOpts {
                    dry_run: true,
                    ..Default::default()
                },
            )
            .unwrap();
        assert_eq!(rep.added, vec!["src/b.rs".to_string()]);
        let after = fs::read(s.index_file()).unwrap();
        assert_eq!(before, after, "dry_run 不该改索引");
        assert_eq!(s.load().unwrap().0.len(), 1, "dry_run 后仍只有一张卡");
    }

    /// 索引头有一行「请勿手改」提醒，新写入的索引必须带上它。
    #[test]
    fn index_header_carries_a_do_not_edit_note() {
        let root = tmp("store_header_note");
        fs::write(root.join("src/a.rs"), "fn a(){}\n").unwrap();
        let s = Store::open(&root).unwrap();
        s.ensure_layout().unwrap();
        s.put(&[entry("src/a.rs")], PutOpts::default()).unwrap();
        let raw = fs::read_to_string(s.index_file()).unwrap();
        assert!(raw.contains(HEADER_NOTE), "索引头应含提醒：{raw}");
    }
}

#[cfg(test)]
mod portability_tests {
    use super::*;
    use std::fs;
    fn tmp(tag: &str) -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join("src")).unwrap();
        p
    }
    // T14: reroute 感知映射变更（热更）
    #[test]
    fn reroute_picks_new_mapping() {
        let root = tmp("st_reroute");
        fs::create_dir_all(root.join("modA/.dk-idx")).unwrap();
        fs::create_dir_all(root.join("modB/.dk-idx")).unwrap();
        let cfg = root.join("cfg/config.json");
        let mut c = crate::global::GlobalConfig::default();
        c.mappings.insert(
            crate::global::norm_key(&root).unwrap(),
            crate::global::Entry {
                store: "modA/.dk-idx".into(),
                source: "manual".into(),
                bound_at: None,
            },
        );
        crate::global::save_to(&cfg, &c).unwrap();
        let mut s = Store::open_with_cfg(&root, None, &cfg).unwrap();
        assert!(s.is_relocated());
        assert_eq!(s.dir(), root.join("modA/.dk-idx"));
        c.mappings
            .get_mut(&crate::global::norm_key(&root).unwrap())
            .unwrap()
            .store = "modB/.dk-idx".into();
        crate::global::save_to(&cfg, &c).unwrap();
        s.reroute().unwrap();
        assert_eq!(s.dir(), root.join("modB/.dk-idx"));
    }
    // T15: 默认仓库向后兼容
    #[test]
    fn default_backward_compat() {
        let root = tmp("st_compat");
        let cfg = root.join("cfg/config.json");
        let s = Store::open_with_cfg(&root, None, &cfg).unwrap();
        assert!(!s.is_relocated());
        assert_eq!(s.dir(), root.join(".dk"));
        assert_eq!(s.ignore_path(), root.join(".dkignore"));
        assert!(s.dir_rel().is_none());
    }
}
