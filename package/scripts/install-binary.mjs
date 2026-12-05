#!/usr/bin/env node
// dsh-dk postinstall：按平台从 GitHub Release 下载 dk 二进制到 vendor/。
// 真正的下载/解压/SHA256 校验在 lib/binary.mjs（运行时设置页也用它），这里只做 postinstall 特有的门控：
// 已存在 / 源码仓库 / 平台不支持 / DK_SKIP_DOWNLOAD。绝不让下载失败阻断 npm install（只 warn + exit 0）。
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installBinary, targetTriple, binaryName, releaseBase } from "../lib/binary.mjs";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
const destDir = join(pkgRoot, "vendor");
const dest = join(destDir, binaryName());

function log(m) { console.log("[dsh-dk] " + m); }
function warn(m) { console.warn("[dsh-dk] " + m); }

async function main() {
  if (process.env.DK_SKIP_DOWNLOAD) { log("DK_SKIP_DOWNLOAD 已设，跳过下载"); return; }
  if (existsSync(dest)) { log("二进制已存在，跳过：" + dest); return; }
  const parent = join(pkgRoot, "..");
  if (existsSync(join(parent, "Cargo.toml")) && existsSync(join(parent, "crates", "dk-core"))) {
    log("检测到 dk 源码仓库，请用 cargo build --release（postinstall 跳过）");
    return;
  }
  if (!targetTriple()) {
    warn("没有 " + process.platform + "/" + process.arch + " 的预编译二进制。");
    warn("请自行构建 dk 放到 PATH，或在插件配置里把 binary 指向它。");
    return;
  }
  await installBinary({ destDir, version: pkg.version, log, warn });
}

main().then(function () { process.exit(0); }, function (e) {
  warn("自动下载失败" + (e && e.code ? "（" + e.code + "）" : "") + "：" + ((e && e.message) || e));
  if (e && Array.isArray(e.remedies)) {
    for (const r of e.remedies) warn("  · " + (r.label || r.url || r.path || r.command || ""));
  }
  warn("可手动：从 " + releaseBase(pkg.version) + "/ 下载压缩包，解压把 " + binaryName()
    + " 放到 " + dest + " 或 PATH，再把插件配置 binary 指向它。");
  process.exit(0);
});
