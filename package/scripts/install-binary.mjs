#!/usr/bin/env node
// dsh-dk postinstall：按平台从 GitHub Release 下载对应 dk 二进制到 vendor/。
// 零依赖：纯 JS 解 zip（zlib.inflateRawSync）。失败不阻断 npm install，只打印手动方式。
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
const isWin = process.platform === "win32";
const binName = isWin ? "dk.exe" : "dk";
const destDir = join(pkgRoot, "vendor");
const dest = join(destDir, binName);
const base = "https://github.com/ADkun/dk/releases/download/v" + pkg.version;

function log(m) { console.log("[dsh-dk] " + m); }
function warn(m) { console.warn("[dsh-dk] " + m); }

function targetTriple() {
  const p = process.platform, a = process.arch;
  if (p === "win32" && a === "x64") return "x86_64-pc-windows-msvc";
  if (p === "darwin" && a === "arm64") return "aarch64-apple-darwin";
  if (p === "darwin" && a === "x64") return "x86_64-apple-darwin";
  if (p === "linux" && a === "x64") return "x86_64-unknown-linux-gnu";
  return null;
}

function get(url, redirects) {
  const left = redirects === undefined ? 8 : redirects;
  return new Promise(function (resolve, reject) {
    httpsGet(url, { headers: { "User-Agent": "dsh-dk-postinstall" } }, function (res) {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (left <= 0) { reject(new Error("重定向次数过多")); return; }
        resolve(get(new URL(res.headers.location, url).toString(), left - 1));
        return;
      }
      if (code !== 200) { res.resume(); reject(new Error("HTTP " + code + " " + url)); return; }
      const chunks = [];
      res.on("data", function (d) { chunks.push(d); });
      res.on("end", function () { resolve(Buffer.concat(chunks)); });
    }).on("error", reject);
  });
}

// 纯 JS 解 zip：定位 EOCD，遍历中央目录，inflateRaw 取目标文件的字节。
function extractFirst(buf, wanted) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是 zip（找不到 EOCD）");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  let pick = null;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("中央目录损坏");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    const parts = name.split("/");
    if (parts[parts.length - 1] === wanted && !pick) pick = { method: method, compSize: compSize, localOff: localOff };
    off += 46 + nameLen + extraLen + commentLen;
  }
  if (!pick) throw new Error("压缩包里找不到 " + wanted);
  const lo = pick.localOff;
  if (buf.readUInt32LE(lo) !== 0x04034b50) throw new Error("本地文件头损坏");
  const lnameLen = buf.readUInt16LE(lo + 26);
  const lextraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + lnameLen + lextraLen;
  const data = buf.subarray(start, start + pick.compSize);
  if (pick.method === 0) return Buffer.from(data);
  if (pick.method === 8) return inflateRawSync(data);
  throw new Error("不支持的压缩方式 " + pick.method);
}

async function main() {
  if (process.env.DK_SKIP_DOWNLOAD) { log("DK_SKIP_DOWNLOAD 已设，跳过下载"); return; }
  if (existsSync(dest)) { log("二进制已存在，跳过：" + dest); return; }
  const parent = join(pkgRoot, "..");
  if (existsSync(join(parent, "Cargo.toml")) && existsSync(join(parent, "crates", "dk-core"))) {
    log("检测到 dk 源码仓库，请用 cargo build --release（postinstall 跳过）");
    return;
  }
  const triple = targetTriple();
  if (!triple) {
    warn("没有 " + process.platform + "/" + process.arch + " 的预编译二进制。");
    warn("请自行构建 dk 放到 PATH，或在插件配置里把 binary 指向它。");
    return;
  }
  const zipName = "dk-v" + pkg.version + "-" + triple + ".zip";
  log("下载 " + zipName);
  const zip = await get(base + "/" + zipName);
  try {
    const sums = await get(base + "/SHA256SUMS.txt");
    const lines = sums.toString("utf8").split("\n");
    let want = "";
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (t.length > 0 && t.endsWith(zipName)) { want = t.split(" ")[0]; break; }
    }
    if (want) {
      const got = createHash("sha256").update(zip).digest("hex");
      if (want.toLowerCase() !== got) throw new Error("SHA256 不符：期望 " + want + " 实得 " + got);
      log("SHA256 校验通过");
    } else {
      warn("发布里没有该文件的校验行，跳过校验");
    }
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (msg.indexOf("SHA256 不符") === 0) throw e;
    warn("校验文件取不到，跳过校验（" + msg + "）");
  }
  const bin = extractFirst(zip, binName);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(dest, bin);
  if (!isWin) chmodSync(dest, 0o755);
  log("已安装二进制 -> " + dest);
}

main().then(function () { process.exit(0); }, function (e) {
  warn("自动下载失败：" + ((e && e.message) || e));
  warn("可手动：从 " + base + "/ 下载压缩包，解压把 " + binName + " 放到 " + dest + " 或 PATH，再把插件配置 binary 指向它。");
  process.exit(0);
});
