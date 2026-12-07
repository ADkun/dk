//! 工具分发：六个工具的唯一定义处（SPEC §3）。
//!
//! 只做纯函数式的一次调用——没有会话状态、没有待办队列、没有前置阶段。
//! `dk serve` 的 NDJSON 循环与 MCP 壳都调 `handle`，不各写一份。

use crate::agents;
use crate::card::Card;
use crate::check;
use crate::search::{parent_dir, Index};
use crate::store::{PutEntry, Store};
use crate::sweep;
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// 检索默认返回张数（SPEC §5：L1+L2 混合 5–8 张）。
const TOP_K: usize = 6;
/// 扩散张数上限（R 邻居只给一行摘要，不占卡片预算）。
const SPREAD: usize = 5;
/// `matched.absent` 最多列几个词：够换词就够，长查询不该刷屏；总数另给 `absent_n`。
const ABSENT_LIST_MAX: usize = 8;

/// 「这个目录里没有索引」的唯一一句话。四处（map / get / sweep / check）与 CLI 的
/// sweep / check 共用它：原来只有 serve 侧有这句话，CLI 在同一个目录回「一致」——同一个
/// 事实两套答案，其中一套是假绿（审查 P1-2）。
pub const NO_INDEX_HINT: &str = "此目录里没有 dk 索引（dk 不上溯：-C 要指向仓库根，指到子目录也会落到这里）。要在这里建索引先问这个仓库的人；只是要看别的仓库的源码，就只读，别建";

/// CLI 的 sweep / check 与 serve 侧共用这段前置判断：目录不存在 ≠ 没有索引。同一个事实
/// 两套答案会把人引到错误的下一步（审查 P2-3：map 说「工作目录不存在」，check 说「先问这个
/// 仓库的人」）。
/// 长驻/CLI 共用：假定调用方已 reroute；未初始化则发现/自愈。
/// 返回 Some(report)=需上报（未就绪/歧义），None=就绪可继续。
pub fn ensure_ready(store: &mut Store) -> Result<Option<Value>> {
    if store.is_initialized() {
        return Ok(None);
    }
    match crate::discovery::selfheal(store)? {
        crate::discovery::Outcome::Bound => {
            store.reroute()?;
            Ok(None)
        }
        crate::discovery::Outcome::Report(v) if v["event"] != "dk.no_index" => Ok(Some(v)),
        // 0 候选：默认仓库行为不变——不把发现层的诊断劫持成工具答案，
        // 放行后由 handle 回既有的 status:uninitialized / NO_INDEX_HINT（§3）。
        crate::discovery::Outcome::Report(_) => Ok(None),
    }
}

pub fn require_repo(store: &Store) -> Result<()> {
    if !store.root().is_dir() {
        bail!(
            "工作目录不存在：{}（-C / root 要指向真实存在的目录）",
            store.root().display()
        );
    }
    if !store.is_initialized() {
        bail!("{}", NO_INDEX_HINT);
    }
    Ok(())
}

pub const TOOLS: [&str; 7] = [
    "dk_init", "dk_map", "dk_get", "dk_put", "dk_sweep", "dk_check", "dk_store",
];

pub fn handle(store: &Store, tool: &str, args: &Value) -> Result<Value> {
    // 目录不存在时不说「没有索引」：那会让人照着 hint 在错的地方再建一份（审查 S2/G5）。
    if !store.root().is_dir() {
        bail!(
            "工作目录不存在：{}（-C / root 要指向真实存在的目录）",
            store.root().display()
        );
    }
    let name = tool.strip_prefix("dk_").unwrap_or(tool);
    let known = TOOLS
        .iter()
        .any(|t| t.strip_prefix("dk_").unwrap_or(t) == name);
    if !known {
        bail!("未知工具 {name}；可用：{}", TOOLS.join(" / "));
    }
    reject_unknown_args(name, args)?;
    match name {
        "init" => init(store, args),
        "map" => map(store, args),
        "get" => get(store, args),
        "put" => put(store, args),
        "sweep" => sweep_tool(store, args),
        "check" => check_tool(store),
        "store" => store_tool(store, args),
        _ => unreachable!("TOOLS 与上面的分支必须一一对应"),
    }
}

/// 每个工具收哪些参数（与 mcp.rs 的 tool_specs、package/index.js 的 SPECS 同源）。
fn arg_keys(name: &str) -> &'static [&'static str] {
    match name {
        "init" => &["agents"],
        "map" => &[
            "task",
            "hints",
            "paths",
            "dir",
            "level",
            "k",
            "allow_partial",
        ],
        "get" => &["paths"],
        "put" => &["entries", "drop_bad", "dry_run"],
        "sweep" => &["limit"],
        "store" => &["op", "dir"],
        _ => &[],
    }
}

/// 三处声明都写了 additionalProperties: false，实现不真拒就只是句场面话：
/// 拼错一个 hint（少个 s）会被静默丢掉，模型以为给了提示，检索里根本没有。
fn reject_unknown_args(name: &str, args: &Value) -> Result<()> {
    let Some(obj) = args.as_object() else {
        return Ok(());
    };
    let allowed = arg_keys(name);
    for key in obj.keys() {
        if !allowed.contains(&key.as_str()) {
            let takes = if allowed.is_empty() {
                format!("dk_{name} 不收参数")
            } else {
                format!("dk_{name} 只收 {}", allowed.join(" / "))
            };
            // 未知参数别只纠错：想够别的仓库的人最容易在这里撞墙（root / repo / cwd），
            // 光说「不收」他还是没路走。
            let elsewhere = match name {
                "map" => "（要看别的仓库：终端里跑 dk -C <目录> map <任务描述>，只读）",
                "get" => "（要看别的仓库：终端里跑 dk -C <目录> get <路径>，只读）",
                _ => "",
            };
            bail!("未知参数 {key}：{takes}（拼错的参数会被静默忽略，所以这里直接报错）{elsewhere}");
        }
    }
    Ok(())
}

/// 路径参数最容易越界，而越界会「成功地空着回去」：dir:"../别处" 回 count:0，
/// paths:["../别处/a.rs"] 回 state:"uncarded"——后者等于断言「这文件没建卡」，是假话。
/// 索引以一个仓库根为界（§3），越界就直说该去哪儿看，别拿一份空结果让人自己猜。
fn repo_relative(kind: &str, raw: &str) -> Result<String> {
    let mut p = raw.trim().replace('\\', "/");
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.to_string();
    }
    let p = p.trim_end_matches('/').to_string();
    if p == "." {
        return Ok(String::new());
    }
    if p.is_empty() {
        bail!("{kind} 里不能有空字符串：给一个仓库内的相对路径");
    }
    // "D:/x"、"//server/share"、"/etc/x"、"https://…" 都是库外；段里有 ".." 就是往上爬。
    // 注意不能拿「含 :」当绝对路径：模型最常给的是带行号的路径（src/a.rs:12），
    // 那种要单独说「别带行号」，否则这句报错在陈述假事实——文件明明就在库内。
    let absolute = p.starts_with('/')
        || p.contains("://")
        || (p.len() >= 2 && p.as_bytes()[1] == b':' && p.as_bytes()[0].is_ascii_alphabetic());
    let climbs = p.split('/').any(|seg| seg == "..");
    if absolute || climbs {
        bail!(
            "{kind} 只认本仓库相对路径（收到 {raw}）：索引以一个仓库根为界，库外读不到也写不进。要看别的仓库：dk -C <目录> map <任务描述> 只读查看"
        );
    }
    Ok(p)
}

/// 单个文件的路径参数：在 `repo_relative` 之上补三条——不许带行号、不许用 "." 冒充文件、
/// 存在就按磁盘正名（Windows 大小写 / 符号链接）。正名要在这里做：`dk_put` 走的是
/// `managed::verify`，会正名；`dk_get` 若只做字符串比较，同一个文件就成了「未建卡」，
/// 调用方于是再补一张卡（白跑一趟）。
fn repo_file(root: &std::path::Path, kind: &str, raw: &str) -> Result<String> {
    let p = repo_relative(kind, raw)?;
    if p.is_empty() {
        bail!("{kind} 要的是文件，不是整个仓库：整库用 dir: \".\"（或给 task）");
    }
    if p.contains(':') {
        bail!("{kind} 里不要带行号（收到 {raw}）：这里只认仓库相对路径，行号请在读源码时用");
    }
    Ok(crate::managed::canonical_rel(root, &p).unwrap_or(p))
}

/// 查不到卡时先验「磁盘上真有这个文件」。对目录、拼错的名字回 uncarded 等于断言
/// 「这文件没建卡」，正是 repo_file 上面那句判词（审查 P1-2）；而正名失败时 repo_file
/// 会退回原字符串，所以这里重跑一次 canonical_rel 才知道它在不在。
fn require_real_file(root: &std::path::Path, kind: &str, rel: &str) -> Result<()> {
    let Some(canon) = crate::managed::canonical_rel(root, rel) else {
        bail!(
            "{kind} 里没有这个文件（收到 {rel}）：磁盘上没有它——拼错了？要看整个目录用 dir: \"<目录>\""
        );
    };
    if root.join(&canon).is_dir() {
        bail!("{kind} 要的是文件，这是目录（收到 {rel}）：看目录用 dir: \"{canon}\"");
    }
    Ok(())
}

/// 存在但不是字符串就报错，不当成「没给」：task 被传成数组时静默退成目录树，
/// 调用方拿回的是一句「要内容就给 task」——问了等于没问（审查 F2）。
fn opt_str(args: &Value, key: &str) -> Result<Option<String>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.trim().to_string())),
        Some(other) => bail!("{key} 必须是字符串（收到 {other}）"),
    }
}

/// 一个参数既接受字符串也接受字符串数组——声明的类型与实现不一致时，
/// 静默丢掉调用方给的提示，比报错更伤人。
fn arg_strs(args: &Value, key: &str) -> Result<Vec<String>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::String(s)) => {
            let s = s.trim();
            Ok(if s.is_empty() {
                Vec::new()
            } else {
                vec![s.to_string()]
            })
        }
        Some(Value::Array(a)) => {
            let mut out = Vec::new();
            for v in a {
                match v.as_str() {
                    Some(s) => {
                        let s = s.trim();
                        if !s.is_empty() {
                            out.push(s.to_string());
                        }
                    }
                    None => bail!("{key} 必须是字符串数组（收到元素 {v}）"),
                }
            }
            Ok(out)
        }
        Some(other) => bail!("{key} 必须是字符串或字符串数组（收到 {other}）"),
    }
}

/// 类型不对就报错，不静默退回默认值：limit 传字符串被当成「没给」比报错更伤人（审查 G1）。
fn arg_usize(args: &Value, key: &str, dflt: usize) -> Result<usize> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(dflt),
        Some(v) => match v.as_u64() {
            Some(n) => Ok(n as usize),
            None => bail!("{key} 必须是非负整数（收到 {v}）"),
        },
    }
}

fn init(store: &Store, args: &Value) -> Result<Value> {
    // 零足迹（relocated）模式默认不写根 AGENTS.md；默认仓库仍写。--agents 可强制。
    let default_block = !store.is_relocated();
    let want_block = match args.get("agents") {
        None => default_block,
        Some(Value::Bool(b)) => *b,
        Some(other) => bail!("agents 必须是布尔值（收到 {other}）"),
    };
    let existed = store.is_initialized();
    store.ensure_layout()?;
    // 重定位模式：写 root.ref（从 .dk-idx 上溯到仓库根的相对路径），供发现/自愈确认归属。
    let mut root_ref = Value::Null;
    if store.is_relocated() {
        if let Some(rel) = store.dir_rel() {
            let depth = rel.split('/').filter(|s| !s.is_empty()).count();
            let mut p = "../".repeat(depth);
            while p.ends_with('/') {
                p.pop();
            }
            let rf = store.dir().join("root.ref");
            std::fs::write(&rf, format!("{p}\n"))
                .with_context(|| format!("写 {}", rf.display()))?;
            root_ref = json!(p);
        }
    }
    let block = if want_block {
        match agents::upsert(store.root()) {
            Ok(o) => o.as_str(),
            Err(e) => {
                return Err(e.context(
                    "存储目录已建；AGENTS.md 受管块没写（索引本身还没建，要靠 dk_put 建卡）",
                ))
            }
        }
    } else {
        "skipped"
    };
    Ok(json!({
        "status": if existed { "exists" } else { "created" },
        "root": store.root().display().to_string(),
        "dir": store.dir().display().to_string(),
        "relocated": store.is_relocated(),
        "index": store.index_file().display().to_string(),
        "ignore": store.ignore_path().display().to_string(),
        "root_ref": root_ref,
        "agents": { "file": agents::FILE, "status": block },
        "next": [
            "人：确认 .dkignore 排除范围（生成物、第三方、理论原文目录等）",
            "模型：dk_sweep 取批 → 读源码 → dk_put 写卡，循环到 remaining 为 0（AGENTS.md 也要一张卡，或 skip）",
        ],
    }))
}

fn map(store: &Store, args: &Value) -> Result<Value> {
    if !store.is_initialized() {
        return Ok(json!({"status": "uninitialized", "hint": NO_INDEX_HINT}));
    }
    let (cards, _) = store.load()?;
    let level = opt_str(args, "level")?
        .unwrap_or_else(|| "l2".to_string())
        .to_lowercase();
    if !matches!(level.as_str(), "l0" | "l1" | "l2") {
        bail!("level 只能是 l0 / l1 / l2（收到 {level}）");
    }
    // 类型先严格判定：allow_partial 收到 "true" 会被当成 false，等于悄悄关掉调用方的意图。
    let allow_partial = match args.get("allow_partial") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(other) => bail!("allow_partial 必须是布尔值（收到 {other}）"),
    };
    let task_arg = opt_str(args, "task")?;
    let dir_arg = opt_str(args, "dir")?;
    let has_paths = args.get("paths").is_some_and(|v| !v.is_null());
    let has_dir = dir_arg.as_deref().is_some_and(|d| !d.is_empty());
    let has_task = task_arg.as_deref().is_some_and(|t| !t.is_empty());
    if args.get("task").is_some_and(|v| !v.is_null()) && !has_task {
        bail!("task 是空字符串：想给目录树就别传 task，想检索就给任务描述");
    }
    if has_paths && has_dir {
        bail!("paths 与 dir 只能给一个：paths 按文件取卡，dir 按目录切片");
    }
    if has_task && (has_paths || has_dir) {
        bail!("task 与 paths/dir 只能给一个：路径是直接取卡，不做检索");
    }
    // 四种模式互斥，任务检索专属参数也互斥：同时给、或没有 task 就给 hints/k/level/
    // allow_partial，工具都不能替调用方挑一个然后闭嘴（§3「静默退回默认值会让调用方
    // 以为自己问过了」）。审查实测：task+paths 同给时 task 被无声丢弃，只给 hints 时
    // 直接退成目录树，dir+level:"l0" 照样给全卡——三处都是「问了等于没问」。
    // 但显式传默认值不算「给了」：客户端常把 schema 里所有字段一次发齐，因此只有
    // level 不是 l2、allow_partial 为 true 才拒（审查 F1 的假阳性）。
    if !has_task {
        for key in ["hints", "k"] {
            let given = match args.get(key) {
                None | Some(Value::Null) => false,
                Some(Value::Array(a)) => !a.is_empty(),
                Some(Value::String(s)) => !s.trim().is_empty(),
                Some(_) => true,
            };
            if given {
                bail!("{key} 只属于任务检索：没有 task 它无从生效，别给");
            }
        }
        if level != "l2" {
            bail!("level 只属于任务检索：没有 task 它无从生效，别给");
        }
        if allow_partial {
            bail!("allow_partial 只属于任务检索：没有 task 它无从生效，别给");
        }
    }

    // 显式路径：不做检索，直接按路径取。
    if args.get("paths").is_some_and(|v| !v.is_null()) {
        let want: Vec<String> = arg_strs(args, "paths")?
            .iter()
            .map(|s| repo_file(store.root(), "paths", s))
            .collect::<Result<Vec<_>>>()?;
        // 空数组 / 空字符串都给不出卡片，却会回一份「成功但空」的结果：说清楚比留白好。
        if want.is_empty() {
            bail!("paths 不能为空：给至少一个仓库内路径，或改用 task / dir");
        }
        let mut lines = Vec::new();
        let mut unknown = Vec::new();
        for w in want {
            match cards.iter().find(|c| c.path == w) {
                Some(c) => lines.push(c.render()),
                None => {
                    require_real_file(store.root(), "paths", &w)?;
                    unknown.push(w)
                }
            }
        }
        return Ok(json!({"mode": "paths", "cards": lines, "uncarded": unknown}));
    }

    // 目录切片：把某目录下所有卡原样给出（L1）。
    if let Some(d) = dir_arg.as_deref().filter(|d| !d.is_empty()) {
        // "." 与 "" 是「整个仓库」，不是「匹配不到任何卡」：后者同样是空结果假话。
        let mut d = repo_relative("dir", d)?;
        if !d.is_empty() {
            // 不存在的目录回 count:0 与「这文件没建卡」同类（审查 P2-2）：先验它是库内真目录。
            let Some(canon) = crate::managed::canonical_rel(store.root(), &d) else {
                bail!("dir 只认库内已存在的目录（收到 {d}）：磁盘上没有它——要按任务找卡就直接给 task，别靠猜目录名");
            };
            if !store.root().join(&canon).is_dir() {
                bail!("dir 只认目录（收到 {d}）：这是文件，看单个文件用 paths");
            }
            d = canon;
        }
        let mut lines: Vec<String> = cards
            .iter()
            .filter(|c| {
                d.is_empty() || parent_dir(&c.path) == d || c.path.starts_with(&format!("{d}/"))
            })
            .map(|c| c.render())
            .collect();
        lines.sort();
        // 回显请求的目录而不是归一化后的空串：调用方要能对上自己问的是什么。
        let echo = if d.is_empty() { "." } else { d.as_str() };
        return Ok(json!({"mode": "dir", "dir": echo, "count": lines.len(), "cards": lines}));
    }

    // 无参：L0 目录树，只给形状不给内容。
    let Some(task) = task_arg.filter(|t| !t.is_empty()) else {
        let mut dirs: BTreeMap<String, usize> = BTreeMap::new();
        for c in &cards {
            let top = c.path.split('/').next().unwrap_or(&c.path).to_string();
            let top = if c.path.contains('/') {
                format!("{top}/")
            } else {
                top
            };
            *dirs.entry(top).or_insert(0) += 1;
        }
        let tree: Vec<Value> = dirs
            .iter()
            .map(|(d, n)| json!({"dir": d, "cards": n}))
            .collect();
        return Ok(json!({
            "mode": "tree",
            "cards": cards.len(),
            "dirs": tree,
            "hint": "要内容就给 task（自然语言任务描述），或 paths / dir",
        }));
    };

    // 检索：先看覆盖率，不完整就不给排序结果（部分索引比没有更危险）。
    // 但拒绝必须可操作：告诉人差多少个、差的是哪些，而不是一句「不完整」。
    let cov = coverage(store)?;
    let partial = cov.uncarded > 0;
    if partial && !allow_partial {
        return Ok(json!({
            "status": "incomplete",
            "managed": cov.managed,
            "uncarded": cov.uncarded,
            "uncarded_sample": cov.sample,
            // 只读出路放第一句：这是跨库最常撞到的态（别人家的索引总是「在开发中」），
            // 而原来这句只有「先 dk_sweep 补卡」——照着做就是把卡写进别人的仓库。
            "next": "只是要看源码：加 --allow-partial（MCP 传 allow_partial:true）只读拿走结果。补卡是这个仓库自己的人的事：要补就在本仓库补，别在别人仓库里补",
        }));
    }

    let mut q = task.clone();
    for h in arg_strs(args, "hints")? {
        q.push(' ');
        q.push_str(&h);
    }
    let k = arg_usize(args, "k", TOP_K)?;
    // k=0 时命中被裁空，confidence 与 matched 会跟着说「词面没有匹配」——那是假话。
    // 与其让判断依据被 k 带走，不如直接拒收这个值。
    if k == 0 {
        bail!("k 是返回张数，至少 1（收到 0）：想知道有没有命中看 confidence 与 matched");
    }
    // 只有真正要检索时才建倒排索引：paths / dir / tree 三种模式根本用不到它，
    // 先建一次全卡分词是纯浪费（大仓库上尤其明显）。
    let idx = Index::build(&cards);
    let hits = idx.retrieve(&q, &task, k, SPREAD);
    let terms = Index::query_terms(&q);
    let span = idx.span(&terms);
    // 按披露级别取舍：L0 只给方向，L1 给清单，L2 给全卡（默认）。
    let mut dirs: BTreeMap<String, usize> = BTreeMap::new();
    let mut out = Vec::new();
    let mut seen = BTreeMap::new();
    for h in &hits {
        let c = &cards[h.idx];
        if seen.insert(c.path.clone(), ()).is_some() {
            continue;
        }
        match level.as_str() {
            "l0" => {
                let d = parent_dir(&c.path);
                let d = if d.is_empty() {
                    ".".to_string()
                } else {
                    d.to_string()
                };
                *dirs.entry(d).or_insert(0) += 1;
            }
            "l1" => out.push(format!("{} — {}", c.path, c.f)),
            _ => match h.why {
                "bm25" => out.push(c.render()),
                // 邻居只给一行摘要：省字节，且提示「顺着看哪」而不是「这就是答案」。
                _ => out.push(format!("{} — {}", c.path, c.f)),
            },
        }
    }
    let top_score = hits.first().map(|h| h.score).unwrap_or(0.0);
    // 字面兜底的命中不是结论，单独一档。
    let degraded = hits.first().map(|h| h.why == "cjk").unwrap_or(false);
    // 三档只说「词是怎么对上的」，不承诺「答案在里面」：
    // 实测报 ok 的 142 条里 43 条（30%）正确答案不在前三，且没有任何阈值能把它们分开。
    let confidence = if top_score <= 0.0 {
        "none"
    } else if degraded {
        "fallback"
    } else {
        "surface"
    };
    // 只把有判别力的词算进分母：本仓到处都有的词算进去几乎必然命中，会让 of 天然虚高、
    // 报警饱和（实测报警 precision 只有 37%，一半多是假警报）。没有停用词表：中文虚词靠
    // 「出现在几乎每张卡里」落进 weak，英文虚词因为本仓根本没有这些词而落进 absent。
    let matched: Vec<&str> = hits
        .first()
        .map(|h| idx.hit_terms(h.idx, &span.strong))
        .unwrap_or_default();
    let absent: Vec<&str> = span.absent.iter().take(ABSENT_LIST_MAX).copied().collect();
    // 三档只说「词是怎么对上的」，并且把「你的词根本不在这个仓库里」单独讲出来——
    // 只报「词面没有匹配」，跨语言用户会以为是自己问法不好，而不是换一套词。
    let hint: String = if top_score <= 0.0 {
        // 三种「为什么没对上」必须分开说：本仓没有这些词 / 词太常见没判别力 /
        // 有判别力却一个也没命中。混成一句，小仓库里就会说出「你的词本仓一个也没有」这种谎话。
        let mut h = String::new();
        if !span.absent.is_empty() {
            let sample: Vec<&str> = span.absent.iter().take(3).copied().collect();
            h.push_str(&format!(
                "查询里 {} 个词在本仓卡片中一个也没出现（{}）",
                span.absent.len(),
                sample.join("、")
            ));
        }
        if !span.strong.is_empty() {
            if !h.is_empty() {
                h.push('；');
            }
            h.push_str(&format!(
                "{} 个有判别力的查询词一个也没对上",
                span.strong.len()
            ));
        }
        if h.is_empty() {
            // 走到这里有三种完全不同的原因，不能混成一句：词都太常见；分词后一个词都没有
            // （emoji、纯标点、孤字）；或者词全被当成跨词边界的二元组丢掉了（韩文、泰文这类
            // 无空格文字整句查英文仓库时就是这一种——说「没有能检索的词」等于怪用户乱输）。
            h.push_str(&if !span.weak.is_empty() {
                "查询词在本仓都太常见（过半卡片都有），没有判别力：换成更具体的词，或直接给 paths"
                    .to_string()
            } else if terms.is_empty() {
                // 走到这里的是分词后真一个词都没有的输入（emoji、纯标点、单字母）；
                // 单个汉字会留下一个词元，走下面的 else，别把两件事混成一句。
                "查询里没有能检索的词（emoji、纯标点、单字母都会这样）：换成文字描述，或直接给 paths"
                    .to_string()
            } else {
                let why = if terms.len() == 1 && terms[0].chars().count() == 1 {
                    "单个字不是索引里的词元"
                } else {
                    "无空格文字按相邻二元组切，没逐条列出"
                };
                format!(
                    "查询里 {} 个词在本仓卡片中一个也没出现（{why}）：换成源码/卡片里出现过的词，或直接给 paths",
                    terms.len()
                )
            });
        } else {
            h.push_str("。改用 paths / dir 指定范围，或先自己 rg 一轮再带路径来问");
        }
        h
    } else if degraded {
        "只按字面字符兜底对上的，别当成结论：给 paths / dir 缩小范围，或自己 rg 一轮再来"
            .to_string()
    } else if span.strong.is_empty() {
        // 只剩「本仓到处都有」的词：排序确实动了，但一个判别力都没有，hit 必然为空。
        // 不说清楚，调用方会以为 matched 坏了，或者以为这几张就是答案。
        // l0 返回的是目录不是卡，措辞跟着换（审查 F3）。
        let unit = if level == "l0" {
            "这几个方向"
        } else {
            "这几张"
        };
        format!("查询词在本仓都有、但过半卡片都有（没有判别力）：hit 为空是正常的，{unit}只按常见词排了个序——换成更具体的词，或直接给 paths")
    } else {
        "matched 只数有判别力的词：of 是分母（本仓出现过、且不是过半卡片都有的词），hit 是首张卡踩中的，absent 是本仓没有的词。absent 多就换词（hints 放源码/报错里的标识符），命中少就给 paths。词面重叠不等于答案在里面：卡片是导航，源码仍是事实".to_string()
    };
    let mut body = json!({
        "mode": "task",
        "level": level,
        "query": q,
        "confidence": confidence,
        "matched": {
            "hit": matched,
            "of": span.strong.len(),
            "weak_n": span.weak.len(),
            "absent": absent,
            "absent_n": span.absent.len(),
            "total": terms.len(),
        },
        "coverage": cov.json(),
        "hint": hint,
    });
    if level == "l0" {
        let dirs: Vec<Value> = dirs
            .iter()
            .map(|(d, n)| json!({"dir": d, "hits": n}))
            .collect();
        body["dirs"] = json!(dirs);
    } else {
        body["count"] = json!(out.len());
        body["cards"] = json!(out);
        if partial {
            body["partial"] = json!(format!("本结果不含 {}", cov.sample.join("、")));
        }
    }
    Ok(body)
}

struct Coverage {
    managed: usize,
    uncarded: usize,
    /// 未建卡的样例路径：拒绝服务时给得出「差的是哪些」，人才能判断要不要管。
    sample: Vec<String>,
}

impl Coverage {
    fn json(&self) -> Value {
        let carded = self.managed.saturating_sub(self.uncarded);
        let pct = if self.managed == 0 {
            100.0
        } else {
            carded as f64 * 100.0 / self.managed as f64
        };
        json!({
            "managed": self.managed,
            "carded": carded,
            "uncarded": self.uncarded,
            "pct": (pct * 10.0).round() / 10.0,
        })
    }
}

/// 覆盖率 + 未建卡样例。只走目录树与已建卡集合，不哈希（10 万文件约 0.6 s）。
fn coverage(store: &Store) -> Result<Coverage> {
    let rules = crate::ignore_rules::Rules::load(store.root(), &store.ignore_path())?;
    let all = sweep::walk(store.root(), &rules, store.dir_rel())?.files;
    let (cards, _) = store.load()?;
    let carded: std::collections::BTreeSet<String> = cards.into_iter().map(|c| c.path).collect();
    let mut sample = Vec::new();
    let mut uncarded = 0usize;
    for p in &all {
        if !carded.contains(p) {
            uncarded += 1;
            if sample.len() < 5 {
                sample.push(p.clone());
            }
        }
    }
    Ok(Coverage {
        managed: all.len(),
        uncarded,
        sample,
    })
}

fn freshness(store: &Store, c: &Card) -> &'static str {
    match store.source_hash(&c.path) {
        None => "missing",
        Some(h) if h == c.src_hash => "fresh",
        _ => "stale",
    }
}

fn get(store: &Store, args: &Value) -> Result<Value> {
    if !store.is_initialized() {
        return Ok(json!({"status": "uninitialized", "hint": NO_INDEX_HINT}));
    }
    let want = arg_strs(args, "paths")?;
    if want.is_empty() {
        bail!("需要 paths：仓库相对路径的字符串数组，例如 [\"src/store.rs\"]");
    }
    let (cards, _) = store.load()?;
    let mut out = Vec::new();
    for w in want {
        let w = repo_file(store.root(), "paths", &w)?;
        match cards.iter().position(|c| c.path == w) {
            None => {
                require_real_file(store.root(), "paths", &w)?;
                out.push(
                    json!({"path": w, "state": "uncarded", "hint": "无卡。读源码后 dk_put 补一张"}),
                )
            }
            Some(i) => {
                let c = &cards[i];
                // 同目录兄弟：直接在卡片数组里按父目录过滤，不必为了一次 get 建整份倒排索引。
                let dir = parent_dir(&c.path);
                let mut sib: Vec<Value> = cards
                    .iter()
                    .enumerate()
                    .filter(|(j, cc)| *j != i && parent_dir(&cc.path) == dir)
                    .take(SPREAD)
                    .map(|(_, cc)| json!({"path": cc.path, "F": cc.f}))
                    .collect();
                sib.sort_by_key(|v| v["path"].as_str().unwrap_or("").to_string());
                out.push(json!({
                    "path": c.path,
                    "state": freshness(store, c),
                    "card": c.render(),
                    // 结构化字段：agent 不用再自己解析卡片行，直接读 F/R/A/S/tags。
                    "F": c.f.clone(),
                    "R": c.r.clone(),
                    "A": c.a.clone(),
                    "S": c.s.clone(),
                    "tags": c.tags.clone(),
                    // 同目录兄弟：命中一个文件后，这一族往往要一起动。
                    "siblings": sib,
                }));
            }
        }
    }
    Ok(json!({"count": out.len(), "cards": out}))
}

fn put(store: &Store, args: &Value) -> Result<Value> {
    let raw = args
        .get("entries")
        .and_then(|v| v.as_array())
        .ok_or_else(|| {
            anyhow::anyhow!(
                "需要 entries: [{{path, F?, R?, A?, S?, tags?, skip?, remove?, from?}}]"
            )
        })?;
    let entries: Vec<PutEntry> = serde_json::from_value(Value::Array(raw.clone()))
        .map_err(|e| anyhow::anyhow!("entries 格式错误：{e}"))?;
    // 先建目录再拿锁：否则没 init 的仓库会得到「create .dk\lock: 系统找不到指定的路径」。
    store.ensure_layout()?;
    let _lock = crate::store::Lock::acquire(store.dir(), std::time::Duration::from_secs(30))?;
    let opts = crate::store::PutOpts {
        drop_bad: args
            .get("drop_bad")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        dry_run: args
            .get("dry_run")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
    };
    let rep = store.put(&entries, opts)?;
    let cov = coverage(store)?;
    Ok(json!({
        "added": rep.added,
        "updated": rep.updated,
        "removed": rep.removed,
        "proposed_ignore": rep.proposed_ignore,
        "rejected": rep.rejected,
        "bad_lines_kept": rep.bad_lines_kept,
        "bad_lines_dropped": rep.bad_lines_dropped,
        "warnings": rep.warnings,
        "dry_run": opts.dry_run,
        "coverage": cov.json(),
        "next": if opts.dry_run {
            "dry_run：未落盘，去掉 dry_run 再跑一次才真正写入"
        } else if cov.uncarded > 0 {
            "dk_sweep 继续补齐"
        } else {
            "覆盖完整"
        },
    }))
}

/// 映射管理工具：薄封装 crate::global 的 cmd_add/cmd_list/cmd_rm（与 CLI dk store 同一实现）。
/// root = 服务端已解析的仓库根，故调用方只给 dir=<子目录>（工具自动追加 .dk-idx）。
fn store_tool(store: &Store, args: &Value) -> Result<Value> {
    let op = args
        .get("op")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("需要 op: add | list | rm"))?;
    let cfg = store.cfg_path();
    match op {
        "add" => {
            let dir = args.get("dir").and_then(|v| v.as_str()).ok_or_else(|| {
                anyhow::anyhow!(
                    "add 需要 dir=<子目录>（只给父目录，工具自动追加 /{}）",
                    crate::global::STORE_DIR_NAME
                )
            })?;
            let msg = crate::global::cmd_add(cfg, store.root(), dir)?;
            Ok(json!({"op": "add", "ok": true, "message": msg}))
        }
        "list" => {
            let msg = crate::global::cmd_list(cfg)?;
            Ok(json!({"op": "list", "ok": true, "message": msg}))
        }
        "rm" => {
            let msg = crate::global::cmd_rm(cfg, store.root())?;
            Ok(json!({"op": "rm", "ok": true, "message": msg}))
        }
        other => bail!("op 只能是 add / list / rm（收到 {other}）"),
    }
}

fn sweep_tool(store: &Store, args: &Value) -> Result<Value> {
    if !store.is_initialized() {
        return Ok(json!({"status": "uninitialized", "hint": NO_INDEX_HINT}));
    }
    let limit = arg_usize(args, "limit", store.limits().sweep_batch)?;
    let b = sweep::sweep(store, limit)?;
    Ok(json!({
        "total": b.total,
        "done": b.done,
        "remaining": b.remaining,
        // 不带源码：读文件是模型自己该做的动作，工具只回答「轮到谁」。
        "batch": b.batch,
        "hint": "flags 只是机器特征（minified/vendor/generated/lockfile/large/binary），值不值得建卡由你判断；不值得就 dk_put {path, skip:true}",
    }))
}

fn check_tool(store: &Store) -> Result<Value> {
    if !store.is_initialized() {
        return Ok(json!({"status": "uninitialized", "hint": NO_INDEX_HINT}));
    }
    let r = check::run(store)?;
    Ok(json!({
        "managed": r.managed,
        "cards": r.cards,
        "complete": r.complete,
        "stale": r.stale,
        "missing": r.missing,
        "uncarded": r.uncarded,
        "uncarded_sample": r.uncarded_sample,
        "bad_r": r.bad_r,
        "malformed": r.malformed,
        "repairable": r.repairable,
        "soft_warnings": r.soft_warnings,
        "config_warnings": r.config_warnings,
        "duplicate": r.duplicate,
        "agents_block": r.agents_block,
        "summary": r.summary(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    fn tmp(tag: &str) -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    /// 越界矩阵：这些写法要么是库外，要么会被当成别的文件。任何一条能穿过去，
    /// 结果都是「成功地空着回去」——比报错更难被发现。
    #[test]
    fn repo_relative_rejects_everything_outside_the_repo() {
        for bad in [
            "..",
            "../x",
            "../..",
            "a/../../b",
            "crates/../..",
            "src/../../other/a.rs",
            "/etc/passwd",
            "//server/share/x",
            "\\\\server\\share\\x",
            "C:/Windows/x",
            "D:",
            "c:",
            "https://example.com/a.rs",
            "file:///d/x",
            "..//",
        ] {
            let got = repo_relative("paths", bad);
            assert!(got.is_err(), "{bad} 应被拒，实际 {got:?}");
            let msg = got.unwrap_err().to_string();
            assert!(
                msg.contains("只认本仓库相对路径"),
                "{bad} 的报错要说清边界：{msg}"
            );
        }
        // 库内写法必须放行，且归一掉 ./ 与重复的 /
        for (raw, want) in [
            ("src/a.rs", "src/a.rs"),
            ("./src/a.rs", "src/a.rs"),
            ("src//a.rs", "src//a.rs"),
            ("src\\a.rs", "src/a.rs"),
            ("src/a.rs/", "src/a.rs"),
            (".", ""),
        ] {
            assert_eq!(repo_relative("paths", raw).unwrap(), want, "raw={raw}");
        }
    }

    /// 文件路径比目录路径多三条：不许 "."、不许带行号、存在就按磁盘正名。
    #[test]
    fn repo_file_normalizes_and_refuses_sloppy_input() {
        let root = tmp("serve_repo_file");
        fs::write(root.join("Alpha.rs"), "x\n").unwrap();
        // Windows 上大小写不敏感：同一份文件必须归一到磁盘上的名字。
        let got = repo_file(&root, "paths", "alpha.rs");
        if cfg!(windows) {
            assert_eq!(got.unwrap(), "Alpha.rs");
        }
        assert!(repo_file(&root, "paths", ".")
            .unwrap_err()
            .to_string()
            .contains("不是整个仓库"));
        assert!(repo_file(&root, "paths", "Alpha.rs:12")
            .unwrap_err()
            .to_string()
            .contains("不要带行号"));
        // 库外文件不因不存在就静默放过：越界判定在 repo_relative 里先发生
        assert!(repo_file(&root, "paths", "../outside.rs").is_err());
    }

    #[test]
    fn init_writes_the_block_and_can_skip_it() {
        let root = tmp("serve_init_agents");
        let store = Store::open(&root).unwrap();

        let v = handle(&store, "dk_init", &json!({ "agents": false })).unwrap();
        assert_eq!(v["agents"]["status"], "skipped");
        assert!(!root.join(agents::FILE).exists());

        let v = handle(&store, "dk_init", &json!({})).unwrap();
        assert_eq!(v["agents"]["status"], "created");

        let v = handle(&store, "dk_init", &json!({ "agents": true })).unwrap();
        assert_eq!(v["agents"]["status"], "unchanged");

        // 字符串 "false" 不许被当成 true 静默放过。
        assert!(handle(&store, "dk_init", &json!({ "agents": "false" })).is_err());
    }

    #[test]
    fn init_refuses_a_broken_block() {
        let root = tmp("serve_init_broken");
        let store = Store::open(&root).unwrap();
        fs::write(root.join(agents::FILE), "<!-- dk:begin -->\n用户正文\n").unwrap();
        // anyhow 的 Display 只给最外层 context，{:#} 才是完整链。
        let err = format!("{:#}", handle(&store, "dk_init", &json!({})).unwrap_err());
        assert!(err.contains("不成对"), "{err}");
    }
}

#[cfg(test)]
mod portability_tests {
    use super::*;
    use crate::global::{norm_key, save_to, Entry, GlobalConfig};
    use crate::store::Store;
    use serde_json::json;
    use std::fs;
    fn tmp(tag: &str) -> std::path::PathBuf {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join("src")).unwrap();
        p
    }
    // T13: 重定位 init 三件套（不写根 AGENTS.md、写 root.ref 与 .gitignore）
    #[test]
    fn init_relocated_zero_footprint() {
        let root = tmp("sv_init_reloc");
        fs::create_dir_all(root.join("mod/.dk-idx")).unwrap();
        let cfg = root.join("cfg/config.json");
        let mut c = GlobalConfig::default();
        c.mappings.insert(
            norm_key(&root).unwrap(),
            Entry {
                store: "mod/.dk-idx".into(),
                source: "manual".into(),
                bound_at: None,
            },
        );
        save_to(&cfg, &c).unwrap();
        let store = Store::open_with_cfg(&root, None, &cfg).unwrap();
        let v = handle(&store, "dk_init", &json!({})).unwrap();
        assert_eq!(v["relocated"], true);
        assert_eq!(v["agents"]["status"], "skipped");
        assert!(!root.join("AGENTS.md").exists(), "零足迹不写根 AGENTS.md");
        assert_eq!(
            fs::read_to_string(root.join("mod/.dk-idx/root.ref"))
                .unwrap()
                .trim(),
            "../.."
        );
        assert!(root.join("mod/.dk-idx/.gitignore").exists());
    }
    // T11: ensure_ready 单候选自动绑定 + 就绪
    #[test]
    fn ensure_ready_autobinds_and_initialized() {
        let root = tmp("sv_ready");
        fs::create_dir_all(root.join("mod/.dk-idx")).unwrap();
        fs::write(root.join("mod/.dk-idx/map.txt"), "#dk-tok:v1\n").unwrap();
        fs::write(root.join("mod/.dk-idx/root.ref"), "../..\n").unwrap();
        let cfg = root.join("cfg/config.json");
        let mut store = Store::open_with_cfg(&root, None, &cfg).unwrap();
        assert!(!store.is_initialized());
        let r = ensure_ready(&mut store).unwrap();
        assert!(r.is_none());
        assert!(store.is_initialized());
        assert_eq!(store.dir(), root.join("mod/.dk-idx"));
        assert_eq!(crate::global::load_from(&cfg).unwrap().0.mappings.len(), 1);
    }
}

#[cfg(test)]
mod store_tool_tests {
    use super::*;
    use crate::store::Store;
    use serde_json::json;
    use std::fs;
    fn tmp(tag: &str) -> std::path::PathBuf {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join("src")).unwrap();
        p
    }
    #[test]
    fn dk_store_add_list_rm_via_handle() {
        let root = tmp("sv_store");
        let cfg = root.join("cfg/config.json");
        let store = Store::open_with_cfg(&root, None, &cfg).unwrap();
        let v = handle(&store, "dk_store", &json!({"op":"add","dir":"mod"})).unwrap();
        assert_eq!(v["op"], "add");
        let c = crate::global::load_from(&cfg).unwrap().0;
        assert_eq!(
            c.mappings
                .get(&crate::global::norm_key(&root).unwrap())
                .unwrap()
                .store,
            "mod/.dk-idx"
        );
        let l = handle(&store, "dk_store", &json!({"op":"list"})).unwrap();
        assert!(l["message"].as_str().unwrap().contains("mod/.dk-idx"));
        let r = handle(&store, "dk_store", &json!({"op":"rm"})).unwrap();
        assert!(r["message"].as_str().unwrap().contains("已删除"));
    }
    #[test]
    fn dk_store_add_requires_dir() {
        let root = tmp("sv_store_nodir");
        let cfg = root.join("cfg/config.json");
        let store = Store::open_with_cfg(&root, None, &cfg).unwrap();
        assert!(handle(&store, "dk_store", &json!({"op":"add"})).is_err());
    }
    #[test]
    fn dk_store_bad_op_errors() {
        let root = tmp("sv_store_badop");
        let cfg = root.join("cfg/config.json");
        let store = Store::open_with_cfg(&root, None, &cfg).unwrap();
        assert!(handle(&store, "dk_store", &json!({"op":"nope"})).is_err());
    }
}
