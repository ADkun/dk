// dsh-dk 二进制：探测（probe）与按平台从 GitHub Release 下载安装（install）。
//
// 单一实现处：postinstall（scripts/install-binary.mjs）与运行时设置页（index.js 的
// /api/dsh-dk 路由）都从这里取，避免两份下载逻辑漂移（AGENTS 五条红线之「工具行为只有一个定义处」）。
// 只用 node: 内置模块，零第三方依赖。
//
// 下载走系统代理（Windows 注册表 Internet Settings 或 HTTP(S)_PROXY 环境变量）：
// 探测到代理就用 node:net + node:tls 自己开 CONNECT 隧道，直连作为兜底。每条失败路径都
// 抛带 code 的结构化错误，附人类可读原因与可操作的替代方案（remedies），给设置页展示。
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

/** GitHub 上的发布仓库与下载基址。 */
export const RELEASE_REPO = "ADkun/dk";
export const RELEASE_DOWNLOAD = "https://github.com/ADkun/dk/releases/download";

/** 当前平台的二进制文件名。 */
export function binaryName() {
  return process.platform === "win32" ? "dk.exe" : "dk";
}

/** 平台 → Rust target triple；不支持的平台返回 null。 */
export function targetTriple() {
  const p = process.platform, a = process.arch;
  if (p === "win32" && a === "x64") return "x86_64-pc-windows-msvc";
  if (p === "darwin" && a === "arm64") return "aarch64-apple-darwin";
  if (p === "darwin" && a === "x64") return "x86_64-apple-darwin";
  if (p === "linux" && a === "x64") return "x86_64-unknown-linux-gnu";
  return null;
}

/** 某版本的 Release 下载目录 URL。 */
export function releaseBase(version) {
  return RELEASE_DOWNLOAD + "/v" + version;
}

/** 某版本的 Release 页面 URL（浏览器可打开的下载入口）。 */
export function releasePageUrl(version) {
  return "https://github.com/" + RELEASE_REPO + "/releases/tag/v" + version;
}

/**
 * 从一段文本里取版本号 [major, minor, patch]；解析不出返回 null（`dk --version` 输出形如「dk 0.4.2」）。
 * v 前缀要认：「v0.4.2」里 v 与 0 都是词字符，\b 落不出边界，早先那条 /\bd+\.\d+\.\d+\b/
 * 会把 v 前缀的版本判成「没有版本号」，再被下游当成「版本相等」——界面就会对着一个不认识的二进制说「已是最新」。
 */
export function parseVersion(value) {
  const m = /v?(\d+)\.(\d+)\.(\d+)\b/.exec(String(value === null || value === undefined ? "" : value));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/**
 * 版本比较：a<b 返回 -1，相等 0，a>b 返回 1（按数字比，0.4.10 > 0.4.9）。
 * 不区分预发布（0.5.0-rc.1 按 0.5.0 比）——registry 的 latest 标签本来就不指向预发布。
 * **解析不出时返回 0**（0 同时代表「相等」和「不知道」），所以调用方必须先自己 parseVersion 判一次，
 * 不许把 0 直接当成「确实一样」。
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/**
 * npm 上的发布渠道。插件版本就从这里安装（`npm i dsh-dk`），所以「有没有新版」也问这里：
 * GitHub Release 是同一次发布的资产，npm 的 latest 标签才是用户装得到的那一个。
 */
export const REGISTRY = "https://registry.npmjs.org/";

/**
 * 按 index.js 的 resolveBinary 同一顺序列出候选（只列路径与来源，不判存在）：
 * 显式 pref(≠'dk') → 只用它；否则 target/release、target/debug、vendor、PATH。
 * pkgRoot = 插件 package 目录（含 index.js）；target 在它的上一级（dk 源码仓库根）。
 */
export function binaryCandidates(pref, pkgRoot) {
  const name = binaryName();
  if (pref && pref !== "dk") return [{ path: pref, source: "config" }];
  const list = [];
  if (pkgRoot) {
    list.push({ path: join(pkgRoot, "..", "target", "release", name), source: "targetRelease" });
    list.push({ path: join(pkgRoot, "..", "target", "debug", name), source: "targetDebug" });
    list.push({ path: join(pkgRoot, "vendor", name), source: "vendor" });
  }
  list.push({ path: "dk", source: "path" });
  return list;
}

/** 跑 `bin --version`，把结果归一成 { state, version?, detail? }。 */
function tryVersion(bin, timeoutMs) {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    let child;
    try {
      child = spawn(bin, ["--version"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      finish({ state: "not-executable", detail: (e && e.message) || String(e) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish({ state: "not-executable", detail: "timeout" });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => {
      clearTimeout(timer);
      const code = e && e.code;
      finish({ state: code === "ENOENT" ? "missing" : "not-executable", detail: code || (e && e.message) || String(e) });
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const text = (out || err).trim();
      const found = parseVersion(text);
      if (code === 0) finish({ state: "available", version: found ? found.join(".") : (text.split("\n")[0] || null) });
      else finish({ state: "not-executable", detail: "exit " + code + (text ? ": " + text.slice(0, 200) : "") });
    });
  });
}

/**
 * 探测 dk 二进制可用性。返回：
 *   { state:'available', path, version, source }
 *   { state:'missing', path:null, version:null, source:null, tried:[...] }
 *   { state:'not-executable', path, version:null, source, detail }
 * pref = 插件配置里的 binary（'dk' 或空 = 自动探测）。
 */
export async function probeBinary(pref, options = {}) {
  const { pkgRoot, timeoutMs = 5000 } = options;
  const candidates = binaryCandidates(pref, pkgRoot);
  const tried = [];
  for (const c of candidates) {
    if (c.source === "path") {
      const res = await tryVersion("dk", timeoutMs);
      if (res.state === "available") return { state: "available", path: "dk (PATH)", version: res.version, source: "path" };
      tried.push("PATH:dk" + (res.detail ? " (" + res.detail + ")" : ""));
      continue;
    }
    tried.push(c.path);
    if (!existsSync(c.path)) continue;
    const res = await tryVersion(c.path, timeoutMs);
    return { state: res.state, path: c.path, version: res.version || null, source: c.source, detail: res.detail };
  }
  return { state: "missing", path: null, version: null, source: null, tried };
}

// --- 网络：代理探测 + 经 CONNECT 隧道的下载（零依赖） -------------------------

const PROXY_ENV = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

/** percent 解码，失败就原样返回（代理凭据里常有 @ : 等转义）。 */
function safeDecode(v) {
  try { return decodeURIComponent(v); } catch { return v; }
}

/**
 * 解析代理串：host:port（可带 scheme / 凭据 / 方括号 IPv6），失败返回 null。
 * 保留 scheme 与凭据（认证代理要用）：返回 { scheme, host, port, user, pass }。
 * scheme 缺省按 http；socks 系列交给上层判「不支持」，绝不当 HTTP CONNECT。
 */
export function parseProxyUrl(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;
  let scheme = "";
  const sm = /^([a-z0-9+.-]+):\/\//i.exec(s);
  if (sm) { scheme = sm[1].toLowerCase(); s = s.slice(sm[0].length); }
  const slash = s.indexOf("/");
  if (slash >= 0) s = s.slice(0, slash);
  let user = "", pass = "";
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    const userinfo = s.slice(0, at);
    s = s.slice(at + 1);
    const colon = userinfo.indexOf(":");
    user = safeDecode(colon >= 0 ? userinfo.slice(0, colon) : userinfo);
    pass = safeDecode(colon >= 0 ? userinfo.slice(colon + 1) : "");
  }
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) || /^([^:]+):(\d+)$/.exec(s);
  if (!m) return null;
  const host = m[1];
  const port = Number(m[2]);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { scheme: scheme || "http", host, port, user, pass };
}

/** 代理展示串（去掉凭据，非 http 加 scheme 前缀），用于日志与错误文案，避免泄露密码。 */
function proxyDisplay(scheme, host, port) {
  return (scheme && scheme !== "http" ? scheme + "://" : "") + host + ":" + port;
}

/**
 * host 是否命中 NO_PROXY / ProxyOverride（逗号/分号/空白分隔；支持 *、*.x、.x、x、host:port、<local>）。
 * 命中即不应走代理。
 */
/** 把一条 NO_PROXY 模式（按 Windows 习惯：* 为通配）转成正则体，其余字符按字面量。 */
function noProxyPatternBody(pattern) {
  const specials = ".+?^$(){}|[]\\";
  let out = "";
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (specials.indexOf(ch) >= 0) out += "\\" + ch;
    else out += ch;
  }
  return out;
}

export function hostMatchesNoProxy(host, override) {
  if (!host || !override) return false;
  const debr = (s) => { const m = /^\[([^\]]+)\](?::\d+)?$/.exec(s); return m ? m[1] : s; };
  const h = debr(String(host).toLowerCase());
  for (const token of String(override).split(/[,;\s]+/)) {
    let p = token.trim().toLowerCase();
    if (!p) continue;
    if (p === "<local>") { if (h.indexOf(".") < 0 && h.indexOf(":") < 0) return true; continue; }
    if (p === "*") return true;
    const slash = p.indexOf("/");
    if (slash >= 0) p = p.slice(0, slash);
    // IPv6 字面量：只支持【方括号】写法区分「主机」与「端口」——[::1] 或 [::1]:8080。
    // 无方括号的「IPv6+端口」（如 ::1:8080）不按端口截断：它与 IPv6 地址本身无法无歧义区分
    // （::1:8080 本身就是一个合法 IPv6 地址，末段 8080 既可能是端口也可能是末位 hextet）。
    // 按 RFC 3986 的 IP-literal 规则，带端口的 IPv6 必须写成 [::1]:8080；因此这里只剥方括号，
    // 裸 IPv6（含多冒号）整体当作地址字面量精确匹配，绝不按「主机:端口」截断，避免误伤合法地址。
    p = debr(p);
    if ((p.match(/:/g) || []).length === 1) {
      const colon = p.lastIndexOf(":");
      if (colon > 0 && /^\d+$/.test(p.slice(colon + 1))) p = p.slice(0, colon);
    }
    if (!p) continue;
    if (new RegExp("^" + noProxyPatternBody(p) + "$").test(h)) return true;
  }
  return false;
}

function regQuery(key, name) {
  try {
    return execFileSync("reg", ["query", key, "/v", name], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" });
  } catch { return ""; }
}

/** 读 Windows 注册表的 Internet Settings：ProxyEnable / ProxyServer / ProxyOverride。 */
function readWindowsProxyRegistry() {
  if (process.platform !== "win32") return null;
  const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  const enableOut = regQuery(key, "ProxyEnable");
  const em = /0x([0-9a-fA-F]+)/.exec(enableOut);
  if (!em || parseInt(em[1], 16) === 0) return null;
  const serverOut = regQuery(key, "ProxyServer");
  const sm = /ProxyServer\s+REG_SZ\s+(.+)$/m.exec(serverOut);
  if (!sm) return null;
  const server = sm[1].trim();
  let picked = server;
  let pickedScheme = "";
  if (server.indexOf("=") >= 0) {
    const parts = {};
    for (const piece of server.split(";")) {
      const i = piece.indexOf("=");
      if (i < 0) { parts.generic = piece.trim(); continue; }
      parts[piece.slice(0, i).trim().toLowerCase()] = piece.slice(i + 1).trim();
    }
    // https/http 代理地址本身仍是 HTTP 代理；只有 socks= 才标 socks，交给上层判「不支持」。
    if (parts.https) { picked = parts.https; pickedScheme = "http"; }
    else if (parts.http) { picked = parts.http; pickedScheme = "http"; }
    else if (parts.socks) { picked = parts.socks; pickedScheme = "socks"; }
    else if (parts.generic) { picked = parts.generic; pickedScheme = "http"; }
    else picked = "";
  }
  const parsed = parseProxyUrl(picked);
  if (!parsed) return null;
  const scheme = pickedScheme || parsed.scheme;
  const overrideOut = regQuery(key, "ProxyOverride");
  const om = /ProxyOverride\s+REG_SZ\s+(.+)$/m.exec(overrideOut);
  return { host: parsed.host, port: parsed.port, raw: proxyDisplay(scheme, parsed.host, parsed.port), scheme: scheme, user: parsed.user, pass: parsed.pass, override: om ? om[1].trim() : "" };
}

/**
 * 探测系统代理：环境变量优先，其次 Windows 注册表；都没有返回 source:'none'。
 * 返回 { source:'env'|'registry'|'none', host, port, raw, override }。不做连通性判断。
 */
export function detectProxySettings() {
  for (const name of PROXY_ENV) {
    const value = process.env[name];
    if (value && value.trim()) {
      const parsed = parseProxyUrl(value);
      if (parsed) {
        return {
          source: "env",
          host: parsed.host, port: parsed.port,
          raw: proxyDisplay(parsed.scheme, parsed.host, parsed.port),
          scheme: parsed.scheme, user: parsed.user, pass: parsed.pass,
          override: process.env.NO_PROXY || process.env.no_proxy || "",
        };
      }
    }
  }
  const reg = readWindowsProxyRegistry();
  if (reg) return { source: "registry", host: reg.host, port: reg.port, raw: reg.raw, scheme: reg.scheme, user: reg.user, pass: reg.pass, override: reg.override };
  return { source: "none", host: null, port: null, raw: "", scheme: "", user: "", pass: "", override: "" };
}

/** 用 node:net 探一下代理端口能否连上（默认 1.5s 超时）。 */
export function probeProxyPort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    if (!host || !port) { resolve(false); return; }
    let done = false;
    const socket = net.connect({ host, port });
    const finish = (ok) => { if (done) return; done = true; try { socket.destroy(); } catch { /* ignore */ } resolve(ok); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * 选线路：探测系统代理（环境变量 > 注册表）→ NO_PROXY / SOCKS 判定 → 端口连通性。
 * 下载二进制与查最新版本共用这一套口径：怎么走进网络只有这一个定义处。
 * 返回 { proxy, raw, proxyDetected, proxyReachable, socksDetected, noProxyBypassed }；proxy 为 null = 直连。
 */
async function resolveRoute(base, deps, log) {
  const detectFn = deps.detectProxySettings || detectProxySettings;
  const probeFn = deps.probeProxyPort || probeProxyPort;
  const settings = detectFn() || { source: "none" };
  const route = { proxy: null, raw: "", proxyDetected: false, proxyReachable: false, socksDetected: false, noProxyBypassed: false };
  if (!(settings.source && settings.source !== "none" && settings.host && settings.port)) return route;
  route.proxyDetected = true;
  route.raw = settings.raw || settings.host + ":" + settings.port;
  let targetHost = "";
  try { targetHost = new URL(base).hostname; } catch { /* base 非法时留空，照常探测 */ }
  // NO_PROXY 先判：目标本就该直连，与代理类型无关（即使是 SOCKS 也不该报「不支持」）。
  if (targetHost && hostMatchesNoProxy(targetHost, settings.override)) {
    route.noProxyBypassed = true;
    log("目标主机 " + targetHost + " 命中 NO_PROXY/ProxyOverride，改直连");
    return route;
  }
  const scheme = String(settings.scheme || "").toLowerCase();
  if (scheme.startsWith("socks")) {
    route.socksDetected = true;
    log("检测到 SOCKS 代理 " + route.raw + "，本插件不支持 SOCKS，改直连");
    return route;
  }
  route.proxyReachable = await probeFn(settings.host, settings.port);
  if (route.proxyReachable) {
    route.proxy = { host: settings.host, port: settings.port, scheme: scheme, user: settings.user || "", pass: settings.pass || "" };
    log("检测到系统代理 " + route.raw + "，经代理访问");
  } else {
    log("检测到系统代理 " + route.raw + "，但端口连不上，改直连");
  }
  return route;
}

/**
 * 查 npm 上 dsh-dk 的最新发布版本（registry 的 latest 标签），代理优先、直连兜底。
 * 返回 { version, source, url }；查不到抛带 code 的 BinaryError —— 调用方把它降级成「无法检查更新」，
 * 因为「查不到」不等于「没有更新」。options.registry 可换基址（镜像 / 测试）。
 */
export async function fetchLatestVersion(options = {}) {
  const name = options.packageName || "dsh-dk";
  const deps = options.deps || {};
  const get = deps.getBuffer || getBuffer;
  const log = typeof options.log === "function" ? options.log : () => {};
  const registry = String(options.registry || REGISTRY).replace(/\/+$/, "") + "/";
  const url = registry + encodeURIComponent(name) + "/latest";
  const netOpts = {
    connectTimeoutMs: options.connectTimeoutMs || 15000,
    idleTimeoutMs: options.idleTimeoutMs || 30000,
    totalTimeoutMs: options.totalTimeoutMs || 60000,
  };
  const route = await resolveRoute(url, deps, log);
  async function once(useProxy) {
    const res = await get(url, Object.assign({ proxy: useProxy ? route.proxy : null }, netOpts));
    if (res.statusCode === 404) throw binaryError("PACKAGE_NOT_FOUND", name + " 还没有发布到 npm（" + url + " 返回 404）", [], { status: 404 });
    if (res.statusCode !== 200) {
      // 码与下载那条路同一套（401/403 → HTTP_FORBIDDEN，407 → 代理认证，429 → 限流，5xx → 服务端），
      // 只是不带 remedies：查个版本号不需要「手动下载」那套替代方案，文案由设置页按码本地化。
      const code = res.statusCode === 401 || res.statusCode === 403 ? "HTTP_FORBIDDEN"
        : res.statusCode === 407 ? "PROXY_AUTH_REQUIRED"
        : res.statusCode === 429 ? "RATE_LIMITED"
        : res.statusCode >= 500 && res.statusCode < 600 ? "SERVER_ERROR"
        : "HTTP_ERROR";
      throw binaryError(code, "npm registry 返回 HTTP " + res.statusCode, [], { status: res.statusCode });
    }
    let doc = null;
    try { doc = JSON.parse(res.body.toString("utf8")); } catch (e) { throw binaryError("BAD_RESPONSE", "npm registry 回的不是 JSON", [], { cause: fmtErr(e) }); }
    const parsed = parseVersion(doc && doc.version);
    if (!parsed) throw binaryError("BAD_RESPONSE", "npm registry 没给出可解析的版本号（" + JSON.stringify(doc && doc.version) + "）", []);
    return { version: parsed.join("."), source: "registry", url: url };
  }
  let proxyFailure = null;
  if (route.proxy) {
    try { return await once(true); } catch (e) { if (isBinaryError(e)) throw e; proxyFailure = e; }
  }
  try {
    return await once(false);
  } catch (e) {
    if (isBinaryError(e)) throw e;
    // 代理要认证是最可修的原因，别被「连不上 registry」盖掉（与下载那条路的定性一致）。
    if (proxyFailure && proxyFailure.netKind === "proxy-auth") {
      throw binaryError("PROXY_AUTH_REQUIRED", "系统代理需要认证：HTTP 407", [], { cause: fmtErr(proxyFailure) });
    }
    throw binaryError("NETWORK_UNREACHABLE", "无法连接 npm registry（网络受限或被拦截）", [], {
      cause: fmtErr(e) + (proxyFailure ? "；经代理：" + fmtErr(proxyFailure) : ""),
    });
  }
}

/** 组 CONNECT 请求；代理带凭据时加 Proxy-Authorization: Basic（base64(user:pass)）。 */
function buildConnectRequest(targetHost, targetPort, proxy) {
  let head = "CONNECT " + targetHost + ":" + targetPort + " HTTP/1.1\r\nHost: " + targetHost + ":" + targetPort + "\r\n";
  if (proxy && (proxy.user || proxy.pass)) {
    const cred = Buffer.from(String(proxy.user || "") + ":" + String(proxy.pass || ""), "utf8").toString("base64");
    head += "Proxy-Authorization: Basic " + cred + "\r\n";
  }
  return head + "\r\n";
}

/** 从 CONNECT 响应头首行取状态码，取不到返回 0。 */
function parseConnectStatus(head) {
  const m = /^HTTP\/\d\.\d\s+(\d{3})/.exec(head);
  return m ? Number(m[1]) : 0;
}

/**
 * 与代理建立 CONNECT 隧道，成功 resolve 原始 socket（调用方再做 TLS）。
 * 失败 reject 带 netKind：代理要认证(407)→ "proxy-auth"+status，其他→ "connect"，超时→ "timeout"。
 * 单独抽出来，便于离线单测认证成功 / 407 两条路径（无需真实 TLS 目标）。
 */
export function openProxyTunnel(proxy, targetHost, targetPort, timeout) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxy.host, port: proxy.port });
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      const e = err instanceof Error ? err : new Error(String(err));
      if (!e.netKind) e.netKind = "connect";
      reject(e);
    };
    socket.setTimeout(timeout, () => fail(Object.assign(new Error("代理连接超时"), { netKind: "timeout" })));
    socket.once("error", (e) => fail(e));
    socket.once("connect", () => {
      socket.write(buildConnectRequest(targetHost, targetPort, proxy));
      let buf = Buffer.alloc(0);
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        socket.removeListener("data", onData);
        const head = buf.slice(0, idx).toString("latin1");
        const status = parseConnectStatus(head);
        if (status === 407) { fail(Object.assign(new Error("代理需要认证：HTTP 407"), { netKind: "proxy-auth", status: 407 })); return; }
        if (status !== 200) { fail(Object.assign(new Error("代理 CONNECT 失败：HTTP " + status), { netKind: "connect", status: status })); return; }
        const rest = buf.slice(idx + 4);
        if (rest.length) socket.unshift(rest);
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        resolve(socket);
      };
      socket.on("data", onData);
    });
  });
}

/**
 * 造一个 https.Agent，把每个连接先 CONNECT 到代理，再在该隧道上做 TLS。
 * 纯 node:net + node:tls，零依赖；失败回调带 netKind（connect / timeout / proxy-auth）便于上层分类。
 */
function makeProxyAgent(proxy, connectTimeoutMs) {
  const timeout = Math.max(1000, connectTimeoutMs || 15000);
  class TunnelAgent extends https.Agent {
    createConnection(options, cb) {
      const targetHost = options.host;
      const targetPort = options.port || 443;
      openProxyTunnel(proxy, targetHost, targetPort, timeout).then((socket) => {
        let done = false;
        const tlsSocket = tls.connect({ socket, servername: targetHost });
        tlsSocket.once("error", (e) => { if (!done) { done = true; cb(e); } });
        tlsSocket.once("secureConnect", () => { if (!done) { done = true; cb(null, tlsSocket); } });
      }, (e) => cb(e));
    }
  }
  return new TunnelAgent({ keepAlive: false, maxSockets: 1 });
}

/**
 * GET 一个 URL（http/https 皆可），跟随重定向（最多 8 次），返回完整 Buffer。
 * 传 proxy（仅 https 生效）则走 CONNECT 隧道；带超时与进度回调。网络错误带 netKind。
 */
function getBuffer(url, opts = {}) {
  const connectTimeoutMs = opts.connectTimeoutMs || 15000;
  const idleTimeoutMs = opts.idleTimeoutMs || 30000;
  const totalTimeoutMs = opts.totalTimeoutMs || 180000;
  const proxy = opts.proxy || null;
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const redirectsLeft = opts._redirects === undefined ? 8 : opts._redirects;
  const deadline = opts._deadline || (Date.now() + totalTimeoutMs);
  return new Promise((resolve, reject) => {
    let u;
    try { u = url instanceof URL ? url : new URL(String(url)); } catch (e) { reject(Object.assign(e, { netKind: "resolve" })); return; }
    const isHttps = u.protocol === "https:";
    const lib = isHttps ? https : http;
    const reqOptions = { headers: { "user-agent": "dsh-dk", accept: "*/*", "accept-encoding": "identity" } };
    if (isHttps && proxy) reqOptions.agent = makeProxyAgent(proxy, Math.min(connectTimeoutMs, Math.max(1000, deadline - Date.now())));
    const req = lib.get(u, reqOptions, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) { reject(Object.assign(new Error("重定向次数过多（疑似成环）"), { netKind: "redirect", status: status })); return; }
        const next = new URL(res.headers.location, u).toString();
        getBuffer(next, Object.assign({}, opts, { _redirects: redirectsLeft - 1, _deadline: deadline })).then(resolve, reject);
        return;
      }
      const total = Number(res.headers["content-length"]) || 0;
      let downloaded = 0;
      const chunks = [];
      res.on("data", (chunk) => {
        downloaded += chunk.length;
        if (status < 400) chunks.push(chunk);
        if (onProgress) { try { onProgress(downloaded, total); } catch { /* 回调异常不影响下载 */ } }
      });
      res.on("end", () => resolve({ statusCode: status, headers: res.headers, body: Buffer.concat(chunks), url: u.toString() }));
      res.on("error", (e) => reject(Object.assign(e, { netKind: "timeout" })));
    });
    const remain = Math.max(1000, deadline - Date.now());
    const overall = setTimeout(() => req.destroy(Object.assign(new Error("下载总时长超时"), { netKind: "timeout" })), remain);
    req.setTimeout(idleTimeoutMs, () => req.destroy(Object.assign(new Error("连接或读取超时"), { netKind: "timeout" })));
    const clear = () => clearTimeout(overall);
    req.on("close", clear);
    req.on("error", (e) => {
      clear();
      const kind = e.netKind || (e.code === "ECONNREFUSED" ? "connect" : e.code === "ENOTFOUND" ? "resolve" : "connect");
      reject(Object.assign(e, { netKind: kind }));
    });
  });
}

// --- 解压 / 安装 -------------------------------------------------------------

/** 纯 JS 解 zip：定位 EOCD，遍历中央目录，inflateRaw 取目标文件名（basename 匹配）的字节。 */
export function extractZipEntry(buf, wanted) {
  let eocd = -1;
  const floor = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是 zip（找不到 EOCD）");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  let exact = null, exactCount = 0, base = null, baseCount = 0;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("中央目录损坏");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    const info = { method, compSize, localOff };
    if (name === wanted) { exact = info; exactCount += 1; }
    else if (name.split("/").pop() === wanted) { base = info; baseCount += 1; }
    off += 46 + nameLen + extraLen + commentLen;
  }
  // 确定性：优先整名精确匹配；否则基名匹配必须唯一，多个候选直接拒绝，绝不「取第一个」。
  let pick;
  if (exactCount === 1) pick = exact;
  else if (exactCount > 1) throw new Error("压缩包内存在多个同名条目 " + wanted + "，拒绝解压（防歧义/穿越）");
  else if (baseCount === 1) pick = base;
  else if (baseCount > 1) throw new Error("压缩包内有多处 " + wanted + "（" + baseCount + " 个），拒绝随意选择（防歧义/穿越）");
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

/** 结构化下载错误：带 code、人类可读 message、可操作 remedies（数组）。 */
function binaryError(code, message, remedies, extra) {
  const err = new Error(message);
  err.name = "BinaryError";
  err.code = code;
  err.remedies = Array.isArray(remedies) ? remedies : [];
  if (extra && typeof extra === "object") Object.assign(err, extra);
  return err;
}

/** 是否本模块抛出的结构化错误（带 code + remedies）——这类与走不走代理无关，应直接上抛。 */
function isBinaryError(e) {
  return !!(e && e.name === "BinaryError" && e.code);
}

/** 非 200 的 HTTP 状态 → 更准确的结构化错误（按状态码分流，不再一律 NETWORK_UNREACHABLE）。 */
function httpStatusToError(status, ctx, what) {
  const tail = what ? "（" + what + "）" : "";
  if (status === 401 || status === 403) {
    return binaryError("HTTP_FORBIDDEN", "GitHub 拒绝下载：HTTP " + status + tail + "，可能被网络或公司网关拦截", buildRemedies("HTTP_FORBIDDEN", ctx), { status: status });
  }
  if (status === 407) {
    return binaryError("PROXY_AUTH_REQUIRED", "代理需要认证：HTTP 407" + tail, buildRemedies("PROXY_AUTH_REQUIRED", ctx), { status: 407 });
  }
  if (status === 429) {
    return binaryError("RATE_LIMITED", "GitHub 请求被限流：HTTP 429" + tail, buildRemedies("RATE_LIMITED", ctx), { status: 429 });
  }
  if (status >= 500 && status < 600) {
    return binaryError("SERVER_ERROR", "GitHub 服务端错误：HTTP " + status + tail, buildRemedies("SERVER_ERROR", ctx), { status: status });
  }
  return binaryError("HTTP_ERROR", "下载请求失败：HTTP " + status + tail, buildRemedies("HTTP_ERROR", ctx), { status: status });
}

/** 针对每类失败给可操作的替代方案（设置页直接渲染）。 */
function buildRemedies(code, ctx) {
  const openRelease = { label: "在浏览器打开官方 Release 页面下载", url: ctx.releasePage };
  const placeFile = { label: "解压后把 " + binaryName() + " 放到下面的路径，再点「重新检测」", path: ctx.manualPath };
  const copyCmd = { label: "或复制命令，把已下载的 " + binaryName() + " 放到 vendor/", command: process.platform === "win32" ? 'Move-Item -Force ".\\' + binaryName() + '" "' + String(ctx.manualPath).replace(/\\/g, "/") + '"' : 'cp -f "./' + binaryName() + '" "' + String(ctx.manualPath) + '"' };
  if (code === "PROXY_UNREACHABLE") {
    return [
      { label: "启动或检查代理软件（系统代理 " + ctx.proxyRaw + " 连不上）" },
      { label: "或在系统网络设置里关闭代理、改为直连后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "PROXY_TIMEOUT") {
    return [
      { label: "重试一次（代理线路偶发超时）" },
      { label: "确认代理软件工作正常，或换一个节点后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "NETWORK_UNREACHABLE") {
    return [
      { label: "检查网络连接或代理设置后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "ASSET_NOT_FOUND") {
    return [
      { label: "核对插件版本 v" + ctx.version + " 的 Release 是否已发布对应平台的压缩包" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "CHECKSUM_MISMATCH") {
    return [
      { label: "重新下载一次（上次的文件可能不完整）" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "WRITE_FAILED") {
    return [
      { label: "检查该目录的写权限与磁盘剩余空间：" + ctx.vendorDir },
      { label: "若插件装在只读位置，改用源码构建（cargo build --release）或把 binary 指向可写路径" },
      copyCmd,
    ];
  }
  if (code === "EXTRACT_FAILED") {
    return [
      { label: "重新下载压缩包（可能不完整或不是 zip）" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "PROXY_AUTH_REQUIRED") {
    return [
      { label: "系统代理需要认证：在 HTTP(S)_PROXY / ALL_PROXY 里写成 http://用户名:密码@主机:端口，或关闭代理后重试" },
      { label: "确认代理账号密码正确（含 @ : 等字符请 URL 编码）后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "SOCKS_UNSUPPORTED") {
    return [
      { label: "当前只支持 HTTP/HTTPS 代理；检测到 SOCKS 代理（" + ctx.proxyRaw + "），请改用 HTTP 代理或关闭代理直连" },
      { label: "或设 NO_PROXY 把该主机排除后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "HTTP_FORBIDDEN") {
    return [
      { label: "GitHub 拒绝了下载请求（可能被网络或公司网关拦截），换网络或稍后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "RATE_LIMITED") {
    return [
      { label: "GitHub 请求过于频繁被限流，等几分钟后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "SERVER_ERROR") {
    return [
      { label: "GitHub 服务端暂时出错，稍后重试" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "HTTP_ERROR") {
    return [
      { label: "下载请求失败，稍后重试或用浏览器直接下载" },
      openRelease,
      placeFile,
    ];
  }
  if (code === "REDIRECT_LOOP") {
    return [
      { label: "下载地址被反复重定向（疑似重定向成环），检查代理或公司网关是否篡改跳转后重试" },
      openRelease,
      placeFile,
    ];
  }
  return [openRelease, placeFile];
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * 从 SHA256SUMS 文本里取出 zipName 的 sha256，取不到返回 null。
 * 稳健匹配，兼容这几种上游写法：
 *   1. GNU sha256sum 的「<hash>  <文件名>」（哈希与文件名之间两空格）；
 *   2. 二进制模式的「<hash> *<文件名>」（文件名前带 * 标记）；
 *   3. 文件名带路径前缀（如 dist/dk-v….zip）或含空格。
 * 做法：每行取「哈希之后的整个剩余部分」为文件名，去掉可选前导 *，再取 basename（去路径前缀）
 * 与目标文件名精确比对——因此 not-dk-….zip 这类更长诱饵名不会误命中，dist/dk-….zip 这类
 * 带前缀的真名也不会漏命中。首个非空白字段即哈希（不额外校验其长度/字符，保留原实现的宽容度）。
 */
export function parseSums(text, zipName) {
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\S+)\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const base = m[2].replace(/^\*/, "").trim().split(/[\\/]/).pop();
    if (base === zipName) return m[1].toLowerCase();
  }
  return null;
}

function fmtErr(e) {
  return e && e.message ? e.message : String(e);
}

/** 代理线路失败 → 结构化错误。认证(407)→PROXY_AUTH_REQUIRED，超时→PROXY_TIMEOUT，其余→PROXY_UNREACHABLE。 */
function proxyFailureToError(err, ctx) {
  const detail = fmtErr(err);
  if (err && err.netKind === "proxy-auth") {
    return binaryError("PROXY_AUTH_REQUIRED", "系统代理 " + ctx.proxyRaw + " 需要认证（HTTP 407），凭据缺失或错误", buildRemedies("PROXY_AUTH_REQUIRED", ctx), { cause: detail, status: 407 });
  }
  if (err && err.netKind === "timeout") {
    return binaryError("PROXY_TIMEOUT", "经代理下载超时", buildRemedies("PROXY_TIMEOUT", ctx), { cause: detail });
  }
  return binaryError("PROXY_UNREACHABLE", "检测到系统代理 " + ctx.proxyRaw + " 但无法连接（" + detail + "）", buildRemedies("PROXY_UNREACHABLE", ctx), { cause: detail });
}

/** 重定向成环 → 专门错误码（区别于网络不可达）。 */
function redirectError(ctx, err) {
  return binaryError("REDIRECT_LOOP", "下载被反复重定向，疑似重定向成环（超过最大跳转次数）", buildRemedies("REDIRECT_LOOP", ctx), { cause: fmtErr(err) });
}

// 同一 destDir+version 的下载在 module 级共享一次 Promise：多标签、连点只下一次，不并发写 vendor/。
const inflightInstalls = new Map();

/**
 * 下载并安装对应版本的 dk 二进制到 destDir/dk(.exe)。
 * 返回 { path, version, bytes, sha256, verified, via }；失败抛带 code/remedies 的 BinaryError。
 * options: destDir, version, baseUrl?, log?, onProgress?(downloaded,total), onRoute?(via), deps?（测试注入）
 */
export function installBinary(options) {
  const key = (options && options.destDir ? options.destDir : "?") + "@" + (options && options.version ? options.version : "?");
  if (inflightInstalls.has(key)) return inflightInstalls.get(key);
  const running = doInstallBinary(options).finally(() => { inflightInstalls.delete(key); });
  inflightInstalls.set(key, running);
  return running;
}

async function doInstallBinary(options) {
  const opts = options || {};
  const destDir = opts.destDir;
  const version = opts.version;
  const base = opts.baseUrl || releaseBase(version);
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const onRoute = typeof opts.onRoute === "function" ? opts.onRoute : null;
  const connectTimeoutMs = opts.connectTimeoutMs || 15000;
  const idleTimeoutMs = opts.idleTimeoutMs || 30000;
  const totalTimeoutMs = opts.totalTimeoutMs || 180000;
  const deps = opts.deps || {};
  const get = deps.getBuffer || getBuffer;

  const triple = targetTriple();
  if (!triple) {
    throw binaryError("UNSUPPORTED_PLATFORM", "没有 " + process.platform + "/" + process.arch + " 的预编译二进制（官方只提供 Windows x64、macOS x64、macOS arm64、Linux x64 四种，无 win-arm64 与 32 位）", [
      { label: "请自行 cargo build --release，或把插件配置 binary 指向已有的 dk 可执行文件" },
      { label: "官方 Release 资产：dk-v<版本>-x86_64-pc-windows-msvc.zip / -x86_64-apple-darwin.zip / -aarch64-apple-darwin.zip / -x86_64-unknown-linux-gnu.zip" },
    ]);
  }
  if (!destDir || !version) {
    throw binaryError("BAD_OPTIONS", "installBinary 需要 destDir 与 version", []);
  }
  const name = binaryName();
  const zipName = "dk-v" + version + "-" + triple + ".zip";
  const manualPath = join(destDir, name);
  const ctx = { version: version, zipName: zipName, manualPath: manualPath, vendorDir: destDir, releasePage: releasePageUrl(version), proxyRaw: "" };

  // 1) 线路：代理探测 → NO_PROXY / SOCKS 判定 → 端口连通性（见 resolveRoute，与查版本同一套）。
  const route = await resolveRoute(base, deps, log);
  const proxy = route.proxy;
  const proxyDetected = route.proxyDetected;
  const proxyReachable = route.proxyReachable;
  const socksDetected = route.socksDetected;
  const noProxyBypassed = route.noProxyBypassed;
  ctx.proxyRaw = route.raw;

  const netOpts = { connectTimeoutMs: connectTimeoutMs, idleTimeoutMs: idleTimeoutMs, totalTimeoutMs: totalTimeoutMs };

  // 一次取回「校验文件 + zip」；线路级错误（网络/超时/http）原样抛出，资产级（404）结构化抛出。
  async function fetchAsset(useProxy) {
    const p = useProxy ? proxy : null;
    if (onRoute) { try { onRoute(useProxy ? "proxy" : "direct"); } catch { /* ignore */ } }
    log("下载 " + zipName + "（" + (useProxy ? "经代理 " + ctx.proxyRaw : "直连") + "）");
    const sums = await get(base + "/SHA256SUMS.txt", Object.assign({ proxy: p }, netOpts));
    if (sums.statusCode === 404) throw binaryError("ASSET_NOT_FOUND", "版本 " + version + " 的 release 资产不存在（SHA256SUMS.txt 返回 404）", buildRemedies("ASSET_NOT_FOUND", ctx));
    if (sums.statusCode !== 200) throw httpStatusToError(sums.statusCode, ctx, "SHA256SUMS.txt");
    const expected = parseSums(sums.body.toString("utf8"), zipName);
    if (!expected) throw binaryError("ASSET_NOT_FOUND", "版本 " + version + " 的 SHA256SUMS 未列出 " + zipName, buildRemedies("ASSET_NOT_FOUND", ctx));
    const zip = await get(base + "/" + zipName, Object.assign({ proxy: p, onProgress: onProgress }, netOpts));
    if (zip.statusCode === 404) throw binaryError("ASSET_NOT_FOUND", "版本 " + version + " 的 " + zipName + " 不存在（404）", buildRemedies("ASSET_NOT_FOUND", ctx));
    if (zip.statusCode !== 200) throw httpStatusToError(zip.statusCode, ctx, zipName);
    return { zip: zip.body, expectedSha: expected.toLowerCase(), via: useProxy ? "proxy" : "direct" };
  }

  // 2) 下载：代理优先 → 直连兜底。资产级错误与线路无关，直接抛。
  let got = null;
  let proxyFailure = null;
  if (proxyReachable) {
    try { got = await fetchAsset(true); }
    catch (e) {
      if (isBinaryError(e)) throw e; // 资产/服务端级错误与走不走代理无关，直接上抛
      proxyFailure = e;
    }
  }
  if (!got) {
    try { got = await fetchAsset(false); }
    catch (e2) {
      if (isBinaryError(e2)) throw e2; // 资产/服务端级错误与走不走代理无关，直接上抛
      // 线路级错误聚合：能走到这里说明代理（若有）与直连都失败了。直连是最后兜底，它自身的失败
      // 最能代表真实可达性，按下面的优先级挑主错误，避免最终错误偏离直连实际错误——
      // ① 直连自己重定向成环：真实成环，直接报 REDIRECT_LOOP。
      if (e2 && e2.netKind === "redirect") throw redirectError(ctx, e2);
      // ② 代理要认证（407）是最可修的原因，优先于其它线路错误（直连若也报 407 同样按认证处理）。
      if (proxyFailure && proxyFailure.netKind === "proxy-auth") throw proxyFailureToError(proxyFailure, ctx);
      if (e2 && e2.netKind === "proxy-auth") throw proxyFailureToError(e2, ctx);
      // ③ 代理侧成环、直连另有明确失败：不让代理的重定向环盖过直连的真实错误——经代理看到的成环
      //    很可能来自代理/网关篡改，直连失败才是用户要面对的原因。按直连错误定性（解析/超时/拒绝
      //    都归「连不上 GitHub」），代理成环只写进 cause。
      if (proxyFailure && proxyFailure.netKind === "redirect") {
        const why = e2 && e2.netKind === "resolve" ? "无法解析 GitHub 域名（DNS 受限或被劫持）"
          : e2 && e2.netKind === "timeout" ? "直连 GitHub 超时（网络受限或被防火墙拦截）"
          : "直连 GitHub 被拒绝（网络受限或被防火墙/网关拦截）";
        const cause = "直连：" + fmtErr(e2) + "；代理侧：" + fmtErr(proxyFailure) + "（重定向成环）";
        throw binaryError("NETWORK_UNREACHABLE", "无法连接 GitHub：" + why, buildRemedies("NETWORK_UNREACHABLE", ctx), { cause: cause });
      }
      // ④ 其余按代理侧错误定性（超时→PROXY_TIMEOUT；认证之外的连接失败→PROXY_UNREACHABLE）。
      if (proxyFailure) throw proxyFailureToError(proxyFailure, ctx);
      if (socksDetected) throw binaryError("SOCKS_UNSUPPORTED", "检测到 SOCKS 代理 " + ctx.proxyRaw + "，本插件只支持 HTTP/HTTPS 代理", buildRemedies("SOCKS_UNSUPPORTED", ctx), { cause: fmtErr(e2) });
      if (proxyDetected && !proxyReachable && !noProxyBypassed) throw binaryError("PROXY_UNREACHABLE", "检测到系统代理 " + ctx.proxyRaw + " 但无法连接", buildRemedies("PROXY_UNREACHABLE", ctx), { cause: fmtErr(e2) });
      throw binaryError("NETWORK_UNREACHABLE", "无法连接 GitHub（网络受限或被防火墙拦截）", buildRemedies("NETWORK_UNREACHABLE", ctx), { cause: fmtErr(e2) });
    }
  }

  // 3) 校验
  const sha256 = sha256Hex(got.zip);
  if (got.expectedSha && sha256 !== got.expectedSha) {
    throw binaryError("CHECKSUM_MISMATCH", "校验失败，文件可能损坏或被篡改（期望 " + got.expectedSha + "，实得 " + sha256 + "）", buildRemedies("CHECKSUM_MISMATCH", ctx));
  }
  log("SHA256 校验通过");

  // 4) 解压
  let binaryBytes;
  try { binaryBytes = extractZipEntry(got.zip, name); }
  catch (e) { throw binaryError("EXTRACT_FAILED", "解压失败：" + fmtErr(e), buildRemedies("EXTRACT_FAILED", ctx), { cause: fmtErr(e) }); }

  // 5) 落盘（先写临时文件再改名，避免半截文件）
  let dest;
  try {
    mkdirSync(destDir, { recursive: true });
    dest = manualPath;
    const tmp = dest + ".tmp-" + process.pid;
    writeFileSync(tmp, binaryBytes);
    rmSync(dest, { force: true });
    renameSync(tmp, dest);
    if (process.platform !== "win32") chmodSync(dest, 0o755);
  } catch (e) {
    throw binaryError("WRITE_FAILED", "写入 " + manualPath + " 失败：" + fmtErr(e) + "（目录可能无权限或磁盘已满）", buildRemedies("WRITE_FAILED", ctx), { cause: fmtErr(e), path: manualPath });
  }

  log("已安装二进制 -> " + dest);
  return { path: dest, version: version, bytes: binaryBytes.length, sha256: sha256, verified: true, via: got.via };
}
