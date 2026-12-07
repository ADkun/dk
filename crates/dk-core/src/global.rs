//! 全局映射配置（~/.dk/config.json）：仓库根 -> 仓库内存储子目录。
//!
//! 配置路径可注入（\`load_from\`/\`save_to\`/\`resolve_dir_in\`）以便并行单测；
//! 生产入口 \`config_path()\` 读 \`$DK_CONFIG_DIR\`，否则 用户目录/.dk/config.json。
use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// 插件自带的存储目录名：用户只给『父目录/子目录』，本名由工具追加，不暴露给用户。
pub const STORE_DIR_NAME: &str = ".dk-idx";

#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub store: String,
    pub source: String,
    pub bound_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GlobalConfig {
    pub version: u32,
    pub strict: bool,
    pub auto_bind: bool,
    pub mappings: BTreeMap<String, Entry>,
}

impl Default for GlobalConfig {
    fn default() -> Self {
        Self {
            version: 1,
            strict: false,
            auto_bind: true,
            mappings: BTreeMap::new(),
        }
    }
}

/// UTC 的 RFC3339 时间戳（无外部依赖，civil-from-days 算法）。
pub fn now_rfc3339() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86400);
    let sod = secs.rem_euclid(86400);
    let (y, m, d) = civil_from_days(days);
    let (hh, mm, ss) = (sod / 3600, (sod % 3600) / 60, sod % 60);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// 生产配置路径。\`$DK_CONFIG_DIR\` 优先，其次 用户目录/.dk/config.json。
pub fn config_path() -> PathBuf {
    if let Ok(d) = std::env::var("DK_CONFIG_DIR") {
        if !d.trim().is_empty() {
            return PathBuf::from(d).join("config.json");
        }
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .unwrap_or_default();
    PathBuf::from(home).join(".dk").join("config.json")
}

/// 读配置（生产路径）。
pub fn load() -> Result<(GlobalConfig, Vec<String>)> {
    load_from(&config_path())
}

/// 读配置（指定路径）。不存在=全默认（合法）；坏 JSON=硬错误（不回落）；字段坏值=告警并忽略该条。
pub fn load_from(path: &Path) -> Result<(GlobalConfig, Vec<String>)> {
    let mut warns = Vec::new();
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok((GlobalConfig::default(), warns))
        }
        Err(e) => return Err(e).with_context(|| format!("读全局配置失败：{}", path.display())),
    };
    let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| {
        anyhow::anyhow!(
            "全局配置损坏（{}）：{e}；请修复（坏配置不回落）",
            path.display()
        )
    })?;
    let obj = v
        .as_object()
        .ok_or_else(|| anyhow::anyhow!("全局配置顶层必须是对象：{}", path.display()))?;
    let version = obj
        .get("version")
        .and_then(|x| x.as_u64())
        .map(|x| x as u32)
        .unwrap_or(1);
    let strict = obj.get("strict").and_then(|x| x.as_bool()).unwrap_or(false);
    let auto_bind = obj
        .get("auto_bind")
        .and_then(|x| x.as_bool())
        .unwrap_or(true);
    let mut mappings = BTreeMap::new();
    if let Some(m) = obj.get("mappings") {
        let mo = m
            .as_object()
            .ok_or_else(|| anyhow::anyhow!("mappings 必须是对象：{}", path.display()))?;
        for (k, val) in mo {
            let key = norm_key_str(k);
            let entry = if let Some(s) = val.as_str() {
                Entry {
                    store: s.to_string(),
                    source: "manual".into(),
                    bound_at: None,
                }
            } else if let Some(o) = val.as_object() {
                let Some(store) = o.get("store").and_then(|x| x.as_str()) else {
                    warns.push(format!("mappings[{k}] 缺 store，已忽略"));
                    continue;
                };
                let source = o
                    .get("source")
                    .and_then(|x| x.as_str())
                    .unwrap_or("manual")
                    .to_string();
                let bound_at = o
                    .get("bound_at")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string());
                Entry {
                    store: store.to_string(),
                    source,
                    bound_at,
                }
            } else {
                warns.push(format!("mappings[{k}] 值类型非法，已忽略"));
                continue;
            };
            mappings.insert(key, entry);
        }
    }
    Ok((
        GlobalConfig {
            version,
            strict,
            auto_bind,
            mappings,
        },
        warns,
    ))
}

/// 原子写（生产路径）。
pub fn save(cfg: &GlobalConfig) -> Result<()> {
    save_to(&config_path(), cfg)
}

/// 原子写（指定路径）：tmp -> sync -> rename。
pub fn save_to(path: &Path, cfg: &GlobalConfig) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("建 {}", dir.display()))?;
    }
    let mut text = serde_json::to_string_pretty(cfg)?;
    text.push('\n');
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, &text).with_context(|| format!("写 {}", tmp.display()))?;
    std::fs::OpenOptions::new()
        .write(true)
        .open(&tmp)?
        .sync_all()?;
    std::fs::rename(&tmp, path).with_context(|| format!("rename -> {}", path.display()))?;
    Ok(())
}

/// 全局配置跨进程锁：同级 `config.json.lock`，O_EXCL 独占创建；短暂重试+退避；
/// 陈旧锁（mtime 超过 STALE）可清除后重取；Drop 只删自己的锁。
const LOCK_STALE: Duration = Duration::from_secs(60);
const LOCK_WAIT: Duration = Duration::from_secs(5);

pub struct ConfigLock {
    path: PathBuf,
    token: String,
}

fn lock_path_for(cfg_path: &Path) -> PathBuf {
    let mut p = cfg_path.as_os_str().to_owned();
    p.push(".lock");
    PathBuf::from(p)
}

impl ConfigLock {
    pub fn acquire(cfg_path: &Path) -> Result<Self> {
        if let Some(dir) = cfg_path.parent() {
            std::fs::create_dir_all(dir).with_context(|| format!("建 {}", dir.display()))?;
        }
        let path = lock_path_for(cfg_path);
        let token = format!(
            "{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let start = Instant::now();
        let mut wait = Duration::from_millis(5);
        loop {
            match std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(mut f) => {
                    use std::io::Write;
                    let _ = f.write_all(token.as_bytes());
                    let _ = f.sync_all();
                    return Ok(Self { path, token });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let stale = std::fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .ok()
                        .and_then(|t| t.elapsed().ok())
                        .map(|d| d > LOCK_STALE)
                        .unwrap_or(false);
                    if stale {
                        let _ = std::fs::remove_file(&path);
                        continue;
                    }
                    if start.elapsed() > LOCK_WAIT {
                        bail!("全局配置被另一进程锁住（{}），稍后重试", path.display());
                    }
                    std::thread::sleep(wait);
                    wait = (wait * 2).min(Duration::from_millis(80));
                }
                Err(e) => return Err(e).with_context(|| format!("create {}", path.display())),
            }
        }
    }
}

impl Drop for ConfigLock {
    fn drop(&mut self) {
        if let Ok(cur) = std::fs::read_to_string(&self.path) {
            if cur == self.token {
                let _ = std::fs::remove_file(&self.path);
            }
        }
    }
}

/// 持锁的读-改-写：所有全局配置写入（store add/rm、auto-bind）都走这里，
/// 保证多进程并发下不丢更新、不写坏。`f` 在锁内对配置做修改，随后原子落盘。
pub fn modify<R>(cfg_path: &Path, f: impl FnOnce(&mut GlobalConfig) -> Result<R>) -> Result<R> {
    let _lk = ConfigLock::acquire(cfg_path)?;
    let (mut cfg, _warns) = load_from(cfg_path)?;
    let out = f(&mut cfg)?;
    save_to(cfg_path, &cfg)?;
    Ok(out)
}

pub fn norm_key(p: &Path) -> Result<String> {
    let c = std::fs::canonicalize(p).with_context(|| format!("canonicalize {}", p.display()))?;
    Ok(norm_key_str(&c.to_string_lossy()))
}

/// 去 Windows 长路径前缀、反斜杠归正斜杠、盘符小写、去尾斜杠。
pub fn norm_key_str(s: &str) -> String {
    let mut s = s.replace('\\', "/");
    if let Some(rest) = s.strip_prefix("//?/") {
        s = rest.to_string();
    }
    let b = s.as_bytes();
    if b.len() >= 2 && b[1] == b':' && b[0].is_ascii_alphabetic() {
        let mut o = String::new();
        o.push((b[0] as char).to_ascii_lowercase());
        o.push_str(&s[1..]);
        s = o;
    }
    while s.len() > 1 && s.ends_with('/') {
        s.pop();
    }
    s
}

/// 展示用：去 \\?\ 前缀、反斜杠归正斜杠，保留盘符大小写。
pub fn pretty(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    s.strip_prefix("//?/").map(|r| r.to_string()).unwrap_or(s)
}

// ---------- dk store add/list/rm（store 目录名由插件追加，用户只给子目录）----------
/// 由用户给的『父目录（模块/子目录）』推出『仓库内相对 store 目录全路径』= <subdir>/.dk-idx。
/// 空 / "." → 仓库根下的 .dk-idx；已以 /.dk-idx 结尾（或就是 .dk-idx）→ 不重复追加；
/// 否则追加 /.dk-idx。拒绝绝对路径与 ..。
pub fn store_rel_from_subdir(subdir: &str) -> Result<String> {
    validate_rel(subdir)?;
    let s = norm_rel_str(subdir);
    let store = if s.is_empty() {
        STORE_DIR_NAME.to_string()
    } else if s == STORE_DIR_NAME || s.ends_with(&format!("/{STORE_DIR_NAME}")) {
        s
    } else {
        format!("{s}/{STORE_DIR_NAME}")
    };
    Ok(store)
}

/// 从 store 全路径反推『父目录』用于展示（仓库根下返回 "."）。
pub fn subdir_of(store_rel: &str) -> String {
    let suf = format!("/{STORE_DIR_NAME}");
    if store_rel == STORE_DIR_NAME {
        ".".to_string()
    } else if let Some(rest) = store_rel.strip_suffix(&suf) {
        rest.to_string()
    } else {
        store_rel.to_string()
    }
}

/// 登记映射：subdir 是仓库内相对『父目录』，工具自动追加 /{STORE_DIR_NAME}。
pub fn cmd_add(cfg_path: &Path, root: &Path, subdir: &str) -> Result<String> {
    let store_rel = store_rel_from_subdir(subdir)?;
    let dir = root.join(&store_rel);
    ensure_within(root, &dir)?;
    let key = norm_key(root)?;
    modify(cfg_path, |cfg| {
        cfg.mappings.insert(
            key.clone(),
            Entry {
                store: store_rel.clone(),
                source: "manual".into(),
                bound_at: Some(now_rfc3339()),
            },
        );
        Ok(())
    })?;
    Ok(format!(
        "已登记映射：{key} -> {store_rel}  （子目录 {}）",
        subdir_of(&store_rel)
    ))
}

pub fn cmd_list(cfg_path: &Path) -> Result<String> {
    let cfg = load_from(cfg_path)?.0;
    if cfg.mappings.is_empty() {
        return Ok(format!(
            "（无映射）version={} strict={} auto_bind={}",
            cfg.version, cfg.strict, cfg.auto_bind
        ));
    }
    let mut out = format!(
        "version={} strict={} auto_bind={}\n",
        cfg.version, cfg.strict, cfg.auto_bind
    );
    for (k, e) in &cfg.mappings {
        let b = e.bound_at.as_deref().unwrap_or("-");
        out.push_str(&format!(
            "{k}\n    store={}  子目录={}  [{} bound_at={}]\n",
            e.store,
            subdir_of(&e.store),
            e.source,
            b
        ));
    }
    Ok(out)
}

pub fn cmd_rm(cfg_path: &Path, root: &Path) -> Result<String> {
    let key = norm_key(root)?;
    let existed = modify(cfg_path, |cfg| Ok(cfg.mappings.remove(&key).is_some()))?;
    if existed {
        Ok(format!("已删除映射：{key}"))
    } else {
        Ok(format!("无该映射：{key}"))
    }
}

// ---------- 相对路径校验 / 规范化 / 越界 ----------
pub fn validate_rel(rel: &str) -> Result<()> {
    // 盘符前缀在非 Windows 上 Path::is_absolute() 为假、components 也不认 Prefix；
    // 但 .dk-idx 会提交进 git、跨平台共用，带盘符的路径一律拒（与 §2.2.1 一致）。
    let bytes = rel.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        bail!("映射值必须是仓库内相对路径（收到盘符前缀：{rel}）");
    }
    for comp in Path::new(rel).components() {
        match comp {
            Component::Prefix(_) | Component::RootDir => {
                bail!("映射值必须是仓库内相对路径（收到绝对路径：{rel}）")
            }
            Component::ParentDir => bail!("映射值不能含 '..'（收到：{rel}）"),
            _ => {}
        }
    }
    Ok(())
}

pub fn norm_rel_str(rel: &str) -> String {
    let s = rel.replace('\\', "/");
    let parts: Vec<&str> = s
        .split('/')
        .filter(|x| !x.is_empty() && *x != ".")
        .collect();
    parts.join("/")
}

/// dir 必须落在 root 内（对最近已存在祖先 canonicalize 后 starts_with）。
pub fn ensure_within(root: &Path, dir: &Path) -> Result<()> {
    let cr = std::fs::canonicalize(root)
        .with_context(|| format!("canonicalize root {}", root.display()))?;
    let mut anc = dir.to_path_buf();
    loop {
        if anc.exists() {
            break;
        }
        match anc.parent() {
            Some(p) => anc = p.to_path_buf(),
            None => break,
        }
    }
    let ca =
        std::fs::canonicalize(&anc).with_context(|| format!("canonicalize {}", anc.display()))?;
    if !ca.starts_with(&cr) {
        bail!(
            "存储目录越界：{} 不在仓库根 {} 内",
            dir.display(),
            root.display()
        );
    }
    Ok(())
}

fn rel_within(root: &Path, dir: &Path) -> Option<String> {
    let cr = std::fs::canonicalize(root).ok()?;
    let mut anc = dir.to_path_buf();
    loop {
        if anc.exists() {
            break;
        }
        match anc.parent() {
            Some(p) => anc = p.to_path_buf(),
            None => break,
        }
    }
    let ca = std::fs::canonicalize(&anc).ok()?;
    if !ca.starts_with(&cr) {
        return None;
    }
    let rest = ca.strip_prefix(&cr).ok()?;
    let mut parts: Vec<String> = rest
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    if let Ok(tail) = dir.strip_prefix(&anc) {
        for c in tail.components() {
            parts.push(c.as_os_str().to_string_lossy().to_string());
        }
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("/"))
}

/// 解析存储目录（生产：用 config_path()）。
pub fn resolve_dir(root: &Path, explicit: Option<&Path>) -> Result<(PathBuf, Option<String>)> {
    resolve_dir_in(root, explicit, &config_path())
}

/// 解析存储目录（指定配置文件）。优先级：--store-dir/env > 映射 > 默认 root/.dk。
pub fn resolve_dir_in(
    root: &Path,
    explicit: Option<&Path>,
    cfg_path: &Path,
) -> Result<(PathBuf, Option<String>)> {
    if let Some(sd) = explicit {
        return resolve_explicit(root, sd);
    }
    if let Ok(v) = std::env::var("DK_STORE_DIR") {
        if !v.trim().is_empty() {
            return resolve_explicit(root, Path::new(&v));
        }
    }
    let (cfg, warns) = load_from(cfg_path)?;
    for w in &warns {
        eprintln!("[dk] 全局配置告警：{w}");
    }
    let key = norm_key(root)?;
    if let Some(e) = cfg.mappings.get(&key) {
        validate_rel(&e.store)?;
        let dir = root.join(&e.store);
        ensure_within(root, &dir)?;
        return Ok((dir, Some(norm_rel_str(&e.store))));
    }
    if cfg.strict {
        bail!(
            "strict 模式：仓库未映射，拒绝回落（dk store add {} <rel> 登记，或关闭 strict）",
            root.display()
        );
    }
    Ok((root.join(".dk"), None))
}

/// 显式存储目录（--store-dir/env）。生产必须在仓库内；仓库外需 \`DK_STORE_DEBUG_OUTSIDE=1\`。
fn resolve_explicit(root: &Path, raw: &Path) -> Result<(PathBuf, Option<String>)> {
    let dir = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        root.join(raw)
    };
    match ensure_within(root, &dir) {
        Ok(()) => Ok((dir.clone(), rel_within(root, &dir))),
        Err(e) => {
            let allow = std::env::var("DK_STORE_DEBUG_OUTSIDE")
                .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
                .unwrap_or(false);
            if allow {
                Ok((dir, None))
            } else {
                Err(e
                    .context("存储目录必须在仓库内（调试如需仓库外，设 DK_STORE_DEBUG_OUTSIDE=1）"))
            }
        }
    }
}

#[cfg(test)]
mod tests {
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

    #[test]
    fn norm_key_normalizes_prefix_case_sep() {
        assert_eq!(norm_key_str("D:\\work\\Repo\\"), "d:/work/Repo");
        assert_eq!(norm_key_str("\\\\?\\D:\\work\\Repo"), "d:/work/Repo");
        assert_eq!(norm_key_str("d:/work/repo/"), "d:/work/repo");
        // 非盘符路径不受盘符小写影响
        assert_eq!(norm_key_str("/home/user/repo/"), "/home/user/repo");
    }

    #[test]
    fn pretty_strips_prefix_keeps_case() {
        let p = Path::new("\\\\?\\D:\\BOT\\x");
        assert_eq!(pretty(p), "D:/BOT/x");
    }

    #[test]
    fn validate_rel_rejects_abs_and_dotdot() {
        assert!(validate_rel("mod/.dk-idx").is_ok());
        assert!(validate_rel("D:/abs").is_err());
        assert!(validate_rel("../up").is_err());
        assert!(validate_rel("a/../b").is_err());
    }

    #[test]
    fn ensure_within_rejects_outside() {
        let root = tmp("global_within");
        // 根内目录 ok
        assert!(ensure_within(&root, &root.join("mod/.dk-idx")).is_ok());
        // 仓库外目录（root 的父）被拒
        let outside = root.parent().unwrap().join("definitely_outside_dir");
        assert!(ensure_within(&root, &outside).is_err());
    }

    #[test]
    fn resolve_priority_and_strict() {
        let root = tmp("global_resolve");
        fs::create_dir_all(root.join("mod/.dk-idx")).unwrap();
        let cfg = root.join("cfg/config.json");
        // 无映射 -> 默认 root/.dk
        let (d, rel) = resolve_dir_in(&root, None, &cfg).unwrap();
        assert_eq!(d, root.join(".dk"));
        assert!(rel.is_none());

        // 有映射 -> 用映射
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
        let (d, rel) = resolve_dir_in(&root, None, &cfg).unwrap();
        assert_eq!(d, root.join("mod/.dk-idx"));
        assert_eq!(rel.as_deref(), Some("mod/.dk-idx"));

        // strict + 无映射 -> 报错
        let root2 = tmp("global_resolve_strict");
        let cfg2 = root2.join("cfg/config.json");
        let c2 = GlobalConfig {
            strict: true,
            ..Default::default()
        };
        save_to(&cfg2, &c2).unwrap();
        assert!(resolve_dir_in(&root2, None, &cfg2).is_err());
    }

    #[test]
    fn explicit_outside_rejected_without_debug_flag() {
        let root = tmp("global_explicit");
        let outside = root.parent().unwrap().join("explicit_outside_dir");
        // 未设调试开关：拒绝
        std::env::remove_var("DK_STORE_DEBUG_OUTSIDE");
        assert!(resolve_explicit(&root, &outside).is_err());
        // 设调试开关：允许
        std::env::set_var("DK_STORE_DEBUG_OUTSIDE", "1");
        assert!(resolve_explicit(&root, &outside).is_ok());
        std::env::remove_var("DK_STORE_DEBUG_OUTSIDE");
    }

    #[test]
    fn rfc3339_looks_right() {
        let s = now_rfc3339();
        // YYYY-MM-DDTHH:MM:SSZ
        assert_eq!(s.len(), 20, "{s}");
        assert!(s.ends_with('Z'));
        assert_eq!(&s[4..5], "-");
        assert_eq!(&s[10..11], "T");
    }
}

#[cfg(test)]
mod lock_tests {
    use super::*;
    use std::fs;
    fn tmp(tag: &str) -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }
    #[test]
    fn modify_writes_under_lock_and_releases() {
        let root = tmp("glock_mod");
        let cfg = root.join("cfg/config.json");
        modify(&cfg, |c| {
            c.mappings.insert(
                "k".into(),
                Entry {
                    store: "m/.dk-idx".into(),
                    source: "manual".into(),
                    bound_at: None,
                },
            );
            Ok(())
        })
        .unwrap();
        assert_eq!(load_from(&cfg).unwrap().0.mappings.len(), 1);
        assert!(!lock_path_for(&cfg).exists(), "锁应已释放");
    }
    #[test]
    fn lock_exclusive_file_lifecycle() {
        let root = tmp("glock_life");
        let cfg = root.join("cfg/config.json");
        fs::create_dir_all(cfg.parent().unwrap()).unwrap();
        {
            let _l = ConfigLock::acquire(&cfg).unwrap();
            assert!(lock_path_for(&cfg).exists(), "持锁期间锁文件应在");
        }
        assert!(!lock_path_for(&cfg).exists(), "Drop 后锁文件应删");
    }
}

#[cfg(test)]
mod store_iface_tests {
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
    #[test]
    fn subdir_appends_store_dir() {
        assert_eq!(
            store_rel_from_subdir("libOpenGaussbk").unwrap(),
            "libOpenGaussbk/.dk-idx"
        );
        assert_eq!(store_rel_from_subdir("a/b").unwrap(), "a/b/.dk-idx");
        assert_eq!(store_rel_from_subdir(".").unwrap(), ".dk-idx");
        assert_eq!(store_rel_from_subdir("").unwrap(), ".dk-idx");
    }
    #[test]
    fn subdir_already_full_not_doubled() {
        let full = "os_public/App/sdatad/backup/opengauss/.dk-idx";
        assert_eq!(store_rel_from_subdir(full).unwrap(), full);
        assert_eq!(store_rel_from_subdir(".dk-idx").unwrap(), ".dk-idx");
    }
    #[test]
    fn subdir_rejects_abs_and_dotdot() {
        assert!(store_rel_from_subdir("D:/abs").is_err());
        assert!(store_rel_from_subdir("../up").is_err());
    }
    #[test]
    fn subdir_of_roundtrip() {
        assert_eq!(subdir_of("libOpenGaussbk/.dk-idx"), "libOpenGaussbk");
        assert_eq!(subdir_of(".dk-idx"), ".");
        assert_eq!(subdir_of("a/b/.dk-idx"), "a/b");
    }
    #[test]
    fn cmd_add_writes_subdir_slash_dkidx() {
        let root = tmp("si_add");
        let cfg = root.join("cfg/config.json");
        cmd_add(&cfg, &root, "mod").unwrap();
        let e = load_from(&cfg)
            .unwrap()
            .0
            .mappings
            .get(&norm_key(&root).unwrap())
            .cloned()
            .unwrap();
        assert_eq!(e.store, "mod/.dk-idx");
        let (dir, rel) = resolve_dir_in(&root, None, &cfg).unwrap();
        assert_eq!(dir, root.join("mod/.dk-idx"));
        assert_eq!(rel.as_deref(), Some("mod/.dk-idx"));
    }
    #[test]
    fn cmd_add_backward_compat_full_for_native() {
        let root = tmp("si_native");
        let cfg = root.join("cfg/config.json");
        let full = "os_public/App/sdatad/backup/opengauss/.dk-idx";
        cmd_add(&cfg, &root, full).unwrap();
        let e = load_from(&cfg)
            .unwrap()
            .0
            .mappings
            .get(&norm_key(&root).unwrap())
            .cloned()
            .unwrap();
        assert_eq!(e.store, full);
        let (dir, rel) = resolve_dir_in(&root, None, &cfg).unwrap();
        assert_eq!(rel.as_deref(), Some(full));
        assert_eq!(dir, root.join(full));
    }
    #[test]
    fn cmd_rm_removes() {
        let root = tmp("si_rm");
        let cfg = root.join("cfg/config.json");
        cmd_add(&cfg, &root, "mod").unwrap();
        assert_eq!(load_from(&cfg).unwrap().0.mappings.len(), 1);
        assert!(cmd_rm(&cfg, &root).unwrap().contains("已删除"));
        assert_eq!(load_from(&cfg).unwrap().0.mappings.len(), 0);
    }
}
