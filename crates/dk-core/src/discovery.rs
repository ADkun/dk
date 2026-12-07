//! 发现/自愈：找到仓库内已存在的 .dk-idx，读 root.ref 确认归属，自动绑定映射。
use crate::global::{self, Entry};
use crate::store::Store;
use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub enum Outcome {
    /// 已（自动）绑定到可信候选，调用方应 reroute 后重试原命令一次。
    Bound,
    /// 需上报（结构化事件），不自动绑定。
    Report(Value),
}

const PRUNE: &[&str] = &[
    ".git",
    ".dk",
    "node_modules",
    "target",
    ".venv",
    "__pycache__",
    ".idea",
    "build",
    "dist",
    "out",
];

pub fn selfheal(store: &mut Store) -> Result<Outcome> {
    let root = store.root().to_path_buf();
    let canon_root =
        std::fs::canonicalize(&root).with_context(|| format!("canonicalize {}", root.display()))?;
    let cfg_path = store.cfg_path().to_path_buf();

    // 采集候选（git 快路径 + fs 兜底），canon 去重、排序（确定性）
    let mut set: Vec<PathBuf> = Vec::new();
    git_fastpath(&root, &mut set);
    fs_scan(&root, &mut set);
    let mut uniq: Vec<PathBuf> = Vec::new();
    for p in set {
        if let Ok(c) = std::fs::canonicalize(&p) {
            if !uniq.contains(&c) {
                uniq.push(c);
            }
        }
    }
    uniq.sort();

    let mut claiming: Vec<PathBuf> = Vec::new();
    let mut foreign: Vec<PathBuf> = Vec::new();
    for d in &uniq {
        if claims_root(d, &canon_root) {
            claiming.push(d.clone());
        } else {
            foreign.push(d.clone());
        }
    }

    let (cfg, _warns) = global::load_from(&cfg_path)?;
    let key = global::norm_key(&root)?;
    let old = cfg.mappings.get(&key).cloned();
    let old_dir = old
        .as_ref()
        .and_then(|e| std::fs::canonicalize(root.join(&e.store)).ok());

    if uniq.is_empty() {
        return Ok(Outcome::Report(json!({
            "event": "dk.no_index",
            "root": global::pretty(&root),
            "resolved_dir": global::pretty(store.dir()),
            "candidates": 0,
            "next": {"command": "dk init 或 dk store add <root> <子目录>", "ask_user": true,
                     "note": "无索引；先问用户是否为该仓建索引，不要在仓库根自动建 .dk"}
        })));
    }
    if claiming.is_empty() {
        return Ok(Outcome::Report(json!({
            "event": "dk.store_drift",
            "root": global::pretty(&root),
            "found": foreign.iter().map(|p| global::pretty(p)).collect::<Vec<_>>(),
            "next": {"command": "人工确认后 dk store add <root> <子目录>", "ask_user": true,
                     "note": "有 .dk-idx 但不声称本仓根，可能被意外移动或来自其他仓库"}
        })));
    }

    // 两处都活：旧映射仍指向存在目录，且另有声称本根且不等于它的候选
    if let Some(od) = &old_dir {
        if let Some(d) = claiming.iter().find(|d| **d != *od) {
            return Ok(Outcome::Report(json!({
                "event": "dk.two_indexes",
                "root": global::pretty(&root),
                "mapping_dir": global::pretty(od),
                "discovered": global::pretty(d),
                "next": {"command": "dk store add <root> <你要用的子目录>", "ask_user": true,
                         "note": "两处索引都在，问用户用哪个；不要自动覆盖活映射"}
            })));
        }
        // 旧映射存活且就是唯一可信候选 -> 无需写，直接可用
        return Ok(Outcome::Bound);
    }

    if claiming.len() >= 2 {
        let ev = if claiming.len() == 2 {
            "dk.two_indexes"
        } else {
            "dk.multi_candidates"
        };
        return Ok(Outcome::Report(json!({
            "event": ev,
            "root": global::pretty(&root),
            "candidates": claiming.iter().map(|p| global::pretty(p)).collect::<Vec<_>>(),
            "next": {"command": "dk store add <root> <选定的子目录>", "ask_user": true,
                     "note": "多个候选都声称本根，请指定用哪个"}
        })));
    }

    // 恰一个可信候选
    let d = &claiming[0];
    let rel = rel_between(&canon_root, d)?;
    if !cfg.auto_bind {
        return Ok(Outcome::Report(json!({
            "event": "dk.auto_bind_disabled",
            "root": global::pretty(&root),
            "candidate": global::pretty(d),
            "next": {"command": format!("dk store add {} {}", global::pretty(&root), global::subdir_of(&rel)), "ask_user": true,
                     "note": "auto_bind 已关，仅上报；确认后可手动登记"}
        })));
    }

    // 自动绑定：只写映射，不建目录；读-改-写全程持跨进程锁。
    global::modify(&cfg_path, |cfg2| {
        cfg2.mappings.insert(
            key.clone(),
            Entry {
                store: rel.clone(),
                source: "auto".into(),
                bound_at: Some(global::now_rfc3339()),
            },
        );
        Ok(())
    })?;
    eprintln!(
        "[dk] auto-bound mapping: {} -> {} (source=auto)；auto_bind=false 可关闭",
        global::pretty(&root),
        rel
    );
    Ok(Outcome::Bound)
}

/// 从 .dk-idx 上溯到仓库根的相对路径写入 root.ref；（dir 与 root 都必须存在）。
pub fn write_root_ref(dir: &Path, root: &Path) -> Result<()> {
    let cd =
        std::fs::canonicalize(dir).with_context(|| format!("canonicalize {}", dir.display()))?;
    let cr =
        std::fs::canonicalize(root).with_context(|| format!("canonicalize {}", root.display()))?;
    let mut cur = cd.as_path();
    let mut ups = 0usize;
    loop {
        if cur == cr {
            break;
        }
        cur = cur
            .parent()
            .context("存储目录不在仓库根内，无法写 root.ref")?;
        ups += 1;
        if ups > 256 {
            bail!("存储目录层级过深");
        }
    }
    let s = if ups == 0 {
        ".".to_string()
    } else {
        let mut t = "../".repeat(ups);
        while t.ends_with('/') {
            t.pop();
        }
        t
    };
    std::fs::write(dir.join("root.ref"), format!("{s}\n"))
        .with_context(|| format!("写 {}", dir.join("root.ref").display()))?;
    Ok(())
}

/// 读取 .dk-idx/root.ref 并解析出声称的仓库根（canonical）；读不到或不存在给 None。
pub fn resolve_root_ref(dir: &Path) -> Option<PathBuf> {
    let txt = std::fs::read_to_string(dir.join("root.ref")).ok()?;
    let rel = txt.trim();
    if rel.is_empty() {
        return None;
    }
    std::fs::canonicalize(dir.join(rel)).ok()
}

fn claims_root(d: &Path, canon_root: &Path) -> bool {
    let Some(ct) = resolve_root_ref(d) else {
        return false;
    };
    ct == *canon_root && d.starts_with(canon_root)
}

fn rel_between(canon_root: &Path, d: &Path) -> Result<String> {
    let rel = d
        .strip_prefix(canon_root)
        .with_context(|| "候选不在仓库内")?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect();
    Ok(parts.join("/"))
}

fn is_prune(name: &str) -> bool {
    PRUNE.contains(&name)
}

/// 从 root 向下确定性全扫，找名为 .dk-idx 的目录。不跟符号链接、无时间预算、无硬深度限。
fn fs_scan(root: &Path, out: &mut Vec<PathBuf>) {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        for ent in rd.flatten() {
            let Ok(ft) = ent.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let name = ent.file_name().to_string_lossy().to_string();
            if ft.is_dir() {
                if name == ".dk-idx" {
                    out.push(ent.path());
                    continue;
                }
                if is_prune(&name) {
                    continue;
                }
                stack.push(ent.path());
            }
        }
    }
}

/// git 快路径：已提交的 .dk-idx/map.txt 的父目录（best-effort，非 git 仓库返回空）。
pub fn git_candidates(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let o = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["ls-files", "--", "*/.dk-idx/map.txt"])
        .output();
    if let Ok(o) = o {
        if o.status.success() {
            for line in String::from_utf8_lossy(&o.stdout).lines() {
                if let Some(p) = line.strip_suffix("/map.txt") {
                    let d = root.join(p);
                    if d.is_dir() {
                        out.push(d);
                    }
                }
            }
        }
    }
    out
}

fn git_fastpath(root: &Path, out: &mut Vec<PathBuf>) {
    out.extend(git_candidates(root));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::global::{norm_key, save_to, Entry, GlobalConfig};
    use std::fs;

    fn tmp(tag: &str) -> PathBuf {
        let p = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../target/tmp")
            .join(tag);
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join("src")).unwrap();
        p
    }

    fn mk_idx(dir: &Path, root_ref: &str) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join("map.txt"), "#dk-tok:v1\n").unwrap();
        fs::write(dir.join("root.ref"), format!("{root_ref}\n")).unwrap();
    }

    fn store_with_cfg(root: &Path, cfg: &Path) -> Store {
        Store::open_with_cfg(root, None, cfg).unwrap()
    }

    #[test]
    fn root_ref_roundtrip() {
        let root = tmp("disc_rootref");
        let dir = root.join("mod/.dk-idx");
        fs::create_dir_all(&dir).unwrap();
        write_root_ref(&dir, &root).unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("root.ref")).unwrap().trim(),
            "../.."
        );
        assert_eq!(
            resolve_root_ref(&dir).unwrap(),
            fs::canonicalize(&root).unwrap()
        );
    }

    #[test]
    fn claims_root_true_and_false() {
        let root = tmp("disc_claims");
        let cr = fs::canonicalize(&root).unwrap();
        let good = root.join("mod/.dk-idx");
        mk_idx(&good, "../..");
        assert!(claims_root(&fs::canonicalize(&good).unwrap(), &cr));
        let bad = root.join("x/.dk-idx");
        mk_idx(&bad, "../../.."); // 指到根之上，不声称本根
        assert!(!claims_root(&fs::canonicalize(&bad).unwrap(), &cr));
    }

    #[test]
    fn state_no_index() {
        let root = tmp("disc_noindex");
        let cfg = root.join("cfg/config.json");
        let mut s = store_with_cfg(&root, &cfg);
        match selfheal(&mut s).unwrap() {
            Outcome::Report(v) => assert_eq!(v["event"], "dk.no_index"),
            _ => panic!("expect report"),
        }
    }

    #[test]
    fn state_single_autobind_and_idempotent() {
        let root = tmp("disc_single");
        let cfg = root.join("cfg/config.json");
        mk_idx(&root.join("mod/.dk-idx"), "../..");
        let mut s = store_with_cfg(&root, &cfg);
        assert!(matches!(selfheal(&mut s).unwrap(), Outcome::Bound));
        let c = global::load_from(&cfg).unwrap().0;
        assert_eq!(c.mappings.len(), 1);
        let e = c.mappings.get(&norm_key(&root).unwrap()).unwrap();
        assert_eq!(e.store, "mod/.dk-idx");
        assert_eq!(e.source, "auto");
        // 幂等：再跑一次仍 Bound，不新增条目
        let mut s2 = store_with_cfg(&root, &cfg);
        assert!(matches!(selfheal(&mut s2).unwrap(), Outcome::Bound));
        assert_eq!(global::load_from(&cfg).unwrap().0.mappings.len(), 1);
    }

    #[test]
    fn state_drift_when_not_claiming() {
        let root = tmp("disc_drift");
        let cfg = root.join("cfg/config.json");
        mk_idx(&root.join("x/.dk-idx"), "../../.."); // 不声称本根
        let mut s = store_with_cfg(&root, &cfg);
        match selfheal(&mut s).unwrap() {
            Outcome::Report(v) => assert_eq!(v["event"], "dk.store_drift"),
            _ => panic!("expect drift"),
        }
    }

    #[test]
    fn state_two_claiming() {
        let root = tmp("disc_two");
        let cfg = root.join("cfg/config.json");
        mk_idx(&root.join("mod/.dk-idx"), "../..");
        mk_idx(&root.join("other/.dk-idx"), "../..");
        let mut s = store_with_cfg(&root, &cfg);
        match selfheal(&mut s).unwrap() {
            Outcome::Report(v) => assert_eq!(v["event"], "dk.two_indexes"),
            _ => panic!("expect two_indexes"),
        }
        // 未自动绑定
        assert!(global::load_from(&cfg).unwrap().0.mappings.is_empty());
    }

    #[test]
    fn state_two_alive_old_mapping() {
        let root = tmp("disc_twoalive");
        let cfg = root.join("cfg/config.json");
        mk_idx(&root.join("mod/.dk-idx"), "../..");
        mk_idx(&root.join("other/.dk-idx"), "../..");
        // 预置一个活的旧映射指向 mod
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
        let mut s = store_with_cfg(&root, &cfg);
        match selfheal(&mut s).unwrap() {
            Outcome::Report(v) => assert_eq!(v["event"], "dk.two_indexes"),
            _ => panic!("expect two_indexes (two alive)"),
        }
    }

    #[test]
    fn git_candidates_finds_committed_idx() {
        let root = tmp("disc_git");
        mk_idx(&root.join("mod/.dk-idx"), "../..");
        // 建真 git 仓并提交
        let run = |args: &[&str]| {
            let st = std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(args)
                .status()
                .unwrap();
            assert!(st.success(), "git {args:?} failed");
        };
        run(&["init", "-q"]);
        run(&[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "add",
            "mod/.dk-idx/map.txt",
        ]);
        run(&[
            "-c",
            "user.email=t@t",
            "-c",
            "user.name=t",
            "commit",
            "-qm",
            "x",
        ]);
        let cands = git_candidates(&root);
        let canon = fs::canonicalize(root.join("mod/.dk-idx")).unwrap();
        assert!(
            cands
                .iter()
                .any(|c| fs::canonicalize(c).ok().as_deref() == Some(canon.as_path())),
            "{cands:?}"
        );
    }
}

#[cfg(test)]
mod concurrency_tests {
    use super::*;
    use crate::store::Store;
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
    fn autobind_concurrent_idempotent() {
        let root = tmp("disc_conc");
        fs::create_dir_all(root.join("mod/.dk-idx")).unwrap();
        fs::write(root.join("mod/.dk-idx/map.txt"), "#dk-tok:v1\n").unwrap();
        fs::write(root.join("mod/.dk-idx/root.ref"), "../..\n").unwrap();
        let cfg = root.join("cfg/config.json");
        let mut hs = Vec::new();
        for _ in 0..4 {
            let root = root.clone();
            let cfg = cfg.clone();
            hs.push(std::thread::spawn(move || {
                let mut s = Store::open_with_cfg(&root, None, &cfg).unwrap();
                let _ = selfheal(&mut s);
            }));
        }
        for h in hs {
            h.join().unwrap();
        }
        assert_eq!(crate::global::load_from(&cfg).unwrap().0.mappings.len(), 1);
    }
}
