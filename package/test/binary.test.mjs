import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  binaryName,
  compareVersions,
  detectProxySettings,
  extractZipEntry,
  fetchLatestVersion,
  hostMatchesNoProxy,
  installBinary,
  openProxyTunnel,
  parseProxyUrl,
  parseVersion,
  parseSums,
  probeBinary,
  probeProxyPort,
  releasePageUrl,
  targetTriple,
} from "../lib/binary.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const SELF = join(PKG, "..");
const exe = binaryName();
const VERSION = "9.9.9";
const zipName = "dk-v" + VERSION + "-" + targetTriple() + ".zip";

function pickBinary() {
  if (process.env.DK_BIN) return process.env.DK_BIN;
  for (const profile of ["release", "debug"]) {
    const candidate = join(SELF, "target", profile, exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// 造一个最小 zip（stored，method 0）：extractZipEntry 只读中央目录的 compSize，
// 不校验 CRC，故 CRC 写 0 即可让本用例离线、确定、不依赖真发布。
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const data = e.data;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localOff = offset;
    locals.push(local, name, data);
    offset += 30 + name.length + data.length;
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(localOff, 42);
    centrals.push(cd, name);
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function tmpDest(tag) {
  return join(SELF, "target", "e2e-tmp-" + tag + "-" + process.pid);
}

// 注入式假依赖：urlEnds 为 { "<后缀>": {statusCode,body} 或 () => 抛错 }，记录访问过的 URL。
function fakeDeps(overrides, urlEnds) {
  const calls = [];
  const base = {
    detectProxySettings: () => ({ source: "none" }),
    probeProxyPort: async () => false,
    getBuffer: async (url) => {
      calls.push(url);
      const key = Object.keys(urlEnds).find((k) => url.endsWith(k));
      if (!key) throw Object.assign(new Error("unexpected url " + url), { netKind: "connect" });
      const v = urlEnds[key];
      if (typeof v === "function") return v();
      return v;
    },
  };
  return { calls, deps: Object.assign(base, overrides || {}) };
}

function sumsFor(zipBuf) {
  return { statusCode: 200, headers: {}, body: Buffer.from(sha256(zipBuf) + "  " + zipName + "\n") };
}

function timeoutErr() {
  return Object.assign(new Error("连接或读取超时"), { netKind: "timeout" });
}

// --- probeBinary -----------------------------------------------------------

test("probeBinary：真实二进制 → available，带版本号", () => {
  const real = pickBinary();
  if (!real) return; // 无二进制时跳过（CI 有 cargo build 才跑得到）
  return probeBinary("dk", { pkgRoot: PKG }).then((s) => {
    assert.equal(s.state, "available");
    assert.match(String(s.version), /^\d+\.\d+\.\d+$/);
    assert.ok(s.path && s.source);
  });
});

test("probeBinary：不存在的显式路径 → missing，列出试过的路径", async () => {
  const s = await probeBinary(join(SELF, "target", "no-such-dk-xyz"), { pkgRoot: PKG });
  assert.equal(s.state, "missing");
  assert.ok(Array.isArray(s.tried) && s.tried.length >= 1);
});

test("probeBinary：存在但不可执行的文件 → not-executable", async () => {
  const fake = join(SELF, "target", "e2e-tmp-notexec-" + process.pid + ".txt");
  writeFileSync(fake, "not a program");
  try {
    const s = await probeBinary(fake, { pkgRoot: PKG });
    assert.equal(s.state, "not-executable");
    assert.equal(s.path, fake);
  } finally {
    rmSync(fake, { force: true });
  }
});

// --- 成功路径（本地 http 服务，直连）-----------------------------------------

test("installBinary：直连本地 http 服务下载、校验、解包、落盘", async () => {
  const payload = Buffer.from("FAKE-DK-BINARY-CONTENT");
  const zip = makeZip([{ name: exe, data: payload }]);
  const sha = sha256(zip);
  const server = createServer((req, res) => {
    if (req.url === "/" + zipName) { res.writeHead(200, { "content-type": "application/zip" }); res.end(zip); }
    else if (req.url === "/SHA256SUMS.txt") { res.writeHead(200, { "content-type": "text/plain" }); res.end(sha + "  " + zipName + "\n"); }
    else { res.writeHead(404); res.end("no"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const destDir = tmpDest("install");
  try {
    assert.deepEqual(extractZipEntry(zip, exe), payload);
    const result = await installBinary({
      destDir,
      version: VERSION,
      baseUrl: "http://127.0.0.1:" + port,
      deps: { detectProxySettings: () => ({ source: "none" }) },
    });
    assert.equal(result.verified, true);
    assert.equal(result.sha256, sha);
    assert.equal(result.via, "direct");
    assert.deepEqual(readFileSync(result.path), payload);
  } finally {
    server.close();
    rmSync(destDir, { recursive: true, force: true });
  }
});

// --- 失败分支：每类都要返回准确 code + message + remedies --------------------

test("失败 a：探测到代理但端口连不上 → PROXY_UNREACHABLE + 替代方案", async () => {
  const destDir = tmpDest("proxy-unreach");
  const { deps } = fakeDeps(
    {
      detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 7890, raw: "127.0.0.1:7890" }),
      probeProxyPort: async () => false,
      getBuffer: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { netKind: "connect" }); },
    },
    {},
  );
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "PROXY_UNREACHABLE");
    assert.match(e.message, /127\.0\.0\.1:7890/);
    assert.ok(e.remedies.some((r) => r.url), "应给官方 Release 链接");
    assert.ok(e.remedies.some((r) => r.path), "应给手动放置路径");
    return true;
  });
});

test("失败 b：代理可用但下载超时 → PROXY_TIMEOUT + 替代方案", async () => {
  const destDir = tmpDest("proxy-timeout");
  const { deps } = fakeDeps(
    {
      detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 7890, raw: "127.0.0.1:7890" }),
      probeProxyPort: async () => true,
      getBuffer: async () => { throw timeoutErr(); },
    },
    {},
  );
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "PROXY_TIMEOUT");
    assert.match(e.message, /超时/);
    assert.ok(e.remedies.some((r) => r.url));
    return true;
  });
});

test("失败 c：无代理、直连也超时 → NETWORK_UNREACHABLE + 替代方案", async () => {
  const destDir = tmpDest("net-unreach");
  const { deps } = fakeDeps({ getBuffer: async () => { throw timeoutErr(); } }, {});
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "NETWORK_UNREACHABLE");
    assert.match(e.message, /GitHub/);
    assert.ok(e.remedies.some((r) => r.url));
    return true;
  });
});

test("失败 d：版本资产不存在（404）→ ASSET_NOT_FOUND + releases 页面", async () => {
  const destDir = tmpDest("asset-404");
  const { deps } = fakeDeps({}, { "SHA256SUMS.txt": { statusCode: 404, headers: {}, body: Buffer.from("") } });
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "ASSET_NOT_FOUND");
    assert.match(e.message, /不存在/);
    assert.ok(e.remedies.some((r) => r.url && r.url === releasePageUrl(VERSION)));
    return true;
  });
});

test("失败 e：SHA256 不符 → CHECKSUM_MISMATCH + 重新下载建议", async () => {
  const destDir = tmpDest("checksum");
  const zip = makeZip([{ name: exe, data: Buffer.from("payload") }]);
  const { deps } = fakeDeps({}, {
    "SHA256SUMS.txt": { statusCode: 200, headers: {}, body: Buffer.from("deadbeef  " + zipName + "\n") },
    [zipName]: { statusCode: 200, headers: {}, body: zip },
  });
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "CHECKSUM_MISMATCH");
    assert.match(e.message, /校验失败/);
    assert.ok(e.remedies.length > 0);
    return true;
  });
});

test("失败 f：写 vendor/ 失败（路径被文件挡住）→ WRITE_FAILED + 路径提示", async () => {
  const blocker = join(SELF, "target", "e2e-tmp-wf-blocker-" + process.pid);
  writeFileSync(blocker, "x");
  const destDir = join(blocker, "vendor");
  const zip = makeZip([{ name: exe, data: Buffer.from("payload") }]);
  const { deps } = fakeDeps({}, { "SHA256SUMS.txt": sumsFor(zip), [zipName]: { statusCode: 200, headers: {}, body: zip } });
  try {
    await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
      assert.equal(e.code, "WRITE_FAILED");
      assert.match(e.message, /写入/);
      assert.ok(e.remedies.some((r) => r.path === destDir || (r.label && r.label.indexOf(destDir) >= 0)), "应提到 vendor 路径");
      return true;
    });
  } finally {
    rmSync(blocker, { force: true });
  }
});

test("失败 g：不是 zip / 缺 exe → EXTRACT_FAILED", async () => {
  const destDir = tmpDest("extract");
  const garbage = Buffer.from("this is definitely not a zip archive");
  const { deps } = fakeDeps({}, {
    "SHA256SUMS.txt": sumsFor(garbage),
    [zipName]: { statusCode: 200, headers: {}, body: garbage },
  });
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "EXTRACT_FAILED");
    assert.match(e.message, /解压失败/);
    assert.ok(e.remedies.length > 0);
    return true;
  });
});

// --- 并发：同一 destDir+version 只下载一次 ----------------------------------

test("并发：两个 installBinary 同 destDir+version 共享一次下载", async () => {
  const destDir = tmpDest("concurrent");
  const payload = Buffer.from("CONCURRENT-BINARY");
  const zip = makeZip([{ name: exe, data: payload }]);
  let calls = 0;
  const deps = {
    detectProxySettings: () => ({ source: "none" }),
    probeProxyPort: async () => false,
    getBuffer: async (url) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      if (url.endsWith("SHA256SUMS.txt")) return sumsFor(zip);
      return { statusCode: 200, headers: {}, body: zip };
    },
  };
  try {
    const [a, b] = await Promise.all([
      installBinary({ destDir, version: VERSION, deps }),
      installBinary({ destDir, version: VERSION, deps }),
    ]);
    assert.equal(calls, 2, "一次下载只应有 SHA256SUMS + zip 两次请求");
    assert.equal(a.verified, true);
    assert.equal(a.path, b.path);
    assert.deepEqual(readFileSync(a.path), payload);
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

// --- 代理探测 ---------------------------------------------------------------

test("detectProxySettings：环境变量优先，解析出 host:port", () => {
  const old = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
  try {
    const s = detectProxySettings();
    assert.equal(s.source, "env");
    assert.equal(s.host, "127.0.0.1");
    assert.equal(s.port, 7890);
  } finally {
    if (old === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = old;
  }
});

test("probeProxyPort：能连 true、关闭后的端口 false", async () => {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const okTrue = await probeProxyPort("127.0.0.1", port, 800);
  server.close();
  await new Promise((r) => server.on("close", r));
  const okFalse = await probeProxyPort("127.0.0.1", port, 500);
  assert.equal(okTrue, true);
  assert.equal(okFalse, false);
});

// --- 更新检查：版本比较 + npm registry ----------------------------------------

test("update-1 parseVersion / compareVersions：按数字比（0.4.10 > 0.4.9），解析不出的不比大小", () => {
  assert.deepEqual(parseVersion("dk 0.4.2"), [0, 4, 2]);
  assert.equal(parseVersion("no version here"), null);
  assert.equal(compareVersions("0.4.9", "0.4.10"), -1, "字符串比会把 0.4.10 判成更小");
  assert.equal(compareVersions("0.4.10", "0.4.9"), 1);
  // v 前缀必须真解析出来：认不出时下游会拿到 compareVersions 的 0，把它当「版本相同」。
  assert.deepEqual(parseVersion("v0.4.2"), [0, 4, 2], "v 与数字都是词字符，\\b 落不出边界");
  assert.deepEqual(parseVersion("dk v0.4.2"), [0, 4, 2]);
  assert.equal(compareVersions("v0.4.2", "0.4.2"), 0);
  assert.equal(compareVersions("1.0.0", "0.9.9"), 1);
  assert.equal(compareVersions(null, "0.4.2"), 0, "一侧解析不出时不比大小");
});

test("update-1b updateView：版本号读不懂只说 unknown，绝不许落到「已是最新」", async () => {
  const { updateView } = await import("../index.js");
  // 插件自己的版本从 package.json 现读，夹具版本用「必然更旧 / 必然更新」的两端：
  // 硬编码 0.4.2 的写法在每次发版都会翻车一次（本次发版就撞上了）。
  const V = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  const nextMajor = (v) => (Number(v.split(".")[0]) + 1) + ".0.0";
  const LATEST = nextMajor(V);
  const latest = { version: LATEST, error: null };
  assert.equal(updateView({ state: "available", version: "dev" }, latest).binaryState, "unknown");
  assert.equal(updateView({ state: "missing" }, latest).binaryState, "unknown");
  assert.equal(updateView({ state: "available", version: "v" + V }, latest).binaryState, "current");
  assert.equal(updateView({ state: "available", version: "0.0.1" }, latest).binaryState, "outdated");
  assert.equal(updateView({ state: "available", version: LATEST }, latest).binaryState, "ahead");
  const view = updateView({ state: "available", version: V }, { version: LATEST, error: null });
  assert.equal(view.pluginState, "outdated", "插件落后于 npm 上的最新版");
  assert.ok(new RegExp("/v" + LATEST + "$").test(view.latestUrl), "链接要指向新版本的 tag，不是当前版本：" + view.latestUrl);
  const failed = updateView({ state: "available", version: V }, { version: null, error: { code: "NETWORK_UNREACHABLE", status: null } });
  assert.equal(failed.latest, null, "查不到就没有「最新版本」这个东西");
  assert.equal(failed.latestUrl, null);
  assert.equal(failed.pluginState, "unknown");
});

const registryDeps = (impl) => ({
  detectProxySettings: () => ({ source: "none" }),
  probeProxyPort: async () => false,
  getBuffer: impl,
});

test("update-2 fetchLatestVersion：取 registry 的 latest 标签；404 / 坏 JSON / 连不上各有 code", async () => {
  const seen = [];
  const ok = await fetchLatestVersion({
    registry: "http://127.0.0.1:9/",
    deps: registryDeps(async (url) => {
      seen.push(url);
      return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({ name: "dsh-dk", version: "0.5.1" })) };
    }),
  });
  assert.deepEqual(ok, { version: "0.5.1", source: "registry", url: "http://127.0.0.1:9/dsh-dk/latest" });
  assert.equal(seen[0], "http://127.0.0.1:9/dsh-dk/latest");

  await assert.rejects(fetchLatestVersion({ deps: registryDeps(async () => ({ statusCode: 404, headers: {}, body: Buffer.from("") })) }), (e) => {
    assert.equal(e.code, "PACKAGE_NOT_FOUND");
    return true;
  });

  await assert.rejects(fetchLatestVersion({ deps: registryDeps(async () => ({ statusCode: 200, headers: {}, body: Buffer.from("not json") })) }), (e) => {
    assert.equal(e.code, "BAD_RESPONSE");
    return true;
  });

  await assert.rejects(fetchLatestVersion({ deps: registryDeps(async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { netKind: "connect" }); }) }), (e) => {
    assert.equal(e.code, "NETWORK_UNREACHABLE");
    return true;
  });
});

test("update-3 fetchLatestVersion：代理可连就先用代理，失败再直连兜底", async () => {
  const seen = [];
  const deps = {
    detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 7890, raw: "127.0.0.1:7890", scheme: "http", override: "" }),
    probeProxyPort: async () => true,
    getBuffer: async (url, opts) => {
      seen.push(opts && opts.proxy ? "proxy" : "direct");
      if (opts && opts.proxy) throw Object.assign(new Error("proxy down"), { netKind: "connect" });
      return { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify({ version: "0.6.0" })) };
    },
  };
  const got = await fetchLatestVersion({ deps });
  assert.equal(got.version, "0.6.0");
  assert.deepEqual(seen, ["proxy", "direct"], "代理失败必须降级直连");
});

// --- 设置页路由 -------------------------------------------------------------

/** 装上插件、拿回设置页路由的 handler（同源栅栏与真实 ctx 形状都照 e2e 的最小替身）。 */
async function mountRoutes() {
  const mod = await import("../index.js");
  const captured = { handler: null };
  const systemPrompt = { section: () => () => {} };
  const ctx = {
    get(key) {
      if (key === "workingDirectory") return { ensure: async () => SELF };
      if (key === "systemPrompt") return systemPrompt;
      return undefined;
    },
    effect(fn) { return fn(); },
    inject(_keys, cb) {
      const child = {
        systemPrompt,
        tools: ctx.tools,
        effect: ctx.effect,
        get: ctx.get,
        webServer: { register(opts) { captured.handler = opts.handler; return () => {}; } },
      };
      const d = cb(child);
      return { dispose() { try { d && d(); } catch { /* 忽略 */ } } };
    },
    tools: { register() { return () => {}; } },
  };
  mod.apply(ctx, { binary: "dk" });
  return captured.handler;
}

const call = (handler, req) =>
  new Promise((resolve) => {
    const res = { statusCode: 0, headers: {}, body: "", writeHead(s, h) { this.statusCode = s; if (h) this.headers = h; }, end(b) { this.body = b; resolve(this); } };
    handler(req, res);
  });

test("路由：GET /binary 返回探测结果 + 下载信息、未知子路由 404、跨站 Host 403", async () => {
  const handler = await mountRoutes();
  assert.equal(typeof handler, "function", "webServer 路由应已注册");

  const ok = await call(handler, { method: "GET", url: "/api/dsh-dk/binary", headers: { host: "127.0.0.1:3080" } });
  assert.equal(ok.statusCode, 200);
  const payload = JSON.parse(ok.body);
  assert.equal(payload.ok, true);
  assert.ok(payload.status && typeof payload.status.state === "string");
  assert.ok(payload.release && typeof payload.release.pageUrl === "string", "应下发 Release 页面 URL");
  assert.ok(payload.manual && typeof payload.manual.binaryPath === "string", "应下发手动放置路径");

  const notFound = await call(handler, { method: "GET", url: "/api/dsh-dk/nope", headers: { host: "127.0.0.1:3080" } });
  assert.equal(notFound.statusCode, 404);

  const crossSite = await call(handler, { method: "GET", url: "/api/dsh-dk/binary", headers: { host: "evil.example.com" } });
  assert.equal(crossSite.statusCode, 403);
});

test("路由：GET /binary/update 查最新发布并与插件版本比对（force 绕开缓存；查不到降级而不是冒充最新）", async () => {
  const pkg = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  const handler = await mountRoutes();
  let mode = "ok";
  const server = createServer((req, res) => {
    if (req.url === "/dsh-dk/latest" && mode === "ok") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ name: "dsh-dk", version: "9.9.9" }));
      return;
    }
    res.writeHead(500);
    res.end("boom");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const saved = process.env.DK_REGISTRY;
  process.env.DK_REGISTRY = "http://127.0.0.1:" + port + "/";
  try {
    const fresh = await call(handler, { method: "GET", url: "/api/dsh-dk/binary/update?force=1", headers: { host: "127.0.0.1:3080" } });
    assert.equal(fresh.statusCode, 200);
    const up = JSON.parse(fresh.body).update;
    assert.equal(up.pkg, pkg.version, "对照的是插件自己的版本");
    assert.equal(up.latest, "9.9.9");
    assert.equal(up.pluginState, "outdated", "9.9.9 > 插件版本，应提示有新版");
    assert.ok(/\/v9\.9\.9$/.test(up.latestUrl), "发布页链接要指向 9.9.9 那一版");
    assert.equal(up.error, null);

    mode = "down";
    const degraded = await call(handler, { method: "GET", url: "/api/dsh-dk/binary/update?force=1", headers: { host: "127.0.0.1:3080" } });
    const down = JSON.parse(degraded.body).update;
    assert.equal(down.pluginState, "unknown", "查不到就不许说「已是最新」");
    assert.equal(down.latest, null, "查不到时没有「最新版本」，别拿插件版本冒充");
    assert.equal(down.latestUrl, null);
    assert.ok(down.error && down.error.code, "应带回失败原因");
    assert.ok(!("message" in down.error), "原因归界面本地化，服务端只给码与 HTTP 状态");
  } finally {
    server.close();
    if (saved === undefined) delete process.env.DK_REGISTRY;
    else process.env.DK_REGISTRY = saved;
  }
});

// --- 新增：认证代理 / NO_PROXY / SOCKS / HTTP 状态码 / 平台提示 -----------------

test("item1 parseProxyUrl：保留 scheme 与凭据（认证代理）", () => {
  const a = parseProxyUrl("http://user:p%40ss@127.0.0.1:8080");
  assert.deepEqual(a, { scheme: "http", host: "127.0.0.1", port: 8080, user: "user", pass: "p@ss" });
  const plain = parseProxyUrl("user:secret@10.0.0.1:3128");
  assert.equal(plain.user, "user");
  assert.equal(plain.pass, "secret");
  assert.equal(plain.scheme, "http");
  const s5 = parseProxyUrl("socks5://127.0.0.1:1080");
  assert.equal(s5.scheme, "socks5");
  assert.equal(s5.host, "127.0.0.1");
  assert.equal(s5.port, 1080);
  assert.equal(s5.user, "");
});

test("item3 hostMatchesNoProxy：Windows 风格通配 + 命中/未命中", () => {
  const list = "*zhihu.com;*jd.com;localhost;*.local;127.*;10.*;172.2*;192.168.*;<local>";
  assert.equal(hostMatchesNoProxy("github.com", list), false);
  assert.equal(hostMatchesNoProxy("127.0.0.1", list), true);
  assert.equal(hostMatchesNoProxy("10.1.2.3", list), true);
  assert.equal(hostMatchesNoProxy("localhost", list), true);
  assert.equal(hostMatchesNoProxy("foo.local", list), true);
  assert.equal(hostMatchesNoProxy("www.zhihu.com", list), true);
  assert.equal(hostMatchesNoProxy("172.25.1.1", list), true);
  assert.equal(hostMatchesNoProxy("172.32.1.1", list), false);
  assert.equal(hostMatchesNoProxy("github.com", ""), false);
  assert.equal(hostMatchesNoProxy("github.com", "*"), true);
});

test("item1 openProxyTunnel：认证成功带正确 Basic 头；无凭据 407 → proxy-auth", async () => {
  const seen = [];
  const server = net.createServer((sock) => {
    let buf = "";
    const onData = (d) => {
      buf += d.toString("latin1");
      if (buf.indexOf("\r\n\r\n") < 0) return;
      sock.removeListener("data", onData);
      const m = /Proxy-Authorization:\s*Basic\s+(\S+)/i.exec(buf);
      seen.push(m ? m[1] : null);
      if (m) sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      else sock.write("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
    };
    sock.on("data", onData);
    sock.on("error", () => {});
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const s = await openProxyTunnel({ host: "127.0.0.1", port, user: "user", pass: "p@ss" }, "example.com", 443, 3000);
    assert.ok(s, "认证成功应 resolve socket");
    s.destroy();
    assert.equal(seen[0], Buffer.from("user:p@ss").toString("base64"), "应带正确 Basic 授权头");
    await assert.rejects(openProxyTunnel({ host: "127.0.0.1", port }, "example.com", 443, 3000), (e) => {
      assert.equal(e.netKind, "proxy-auth");
      assert.equal(e.status, 407);
      return true;
    });
  } finally {
    server.close();
  }
});

test("item1 installBinary：认证代理 407 → PROXY_AUTH_REQUIRED + 认证建议", async () => {
  const destDir = tmpDest("proxy-407");
  const { deps } = fakeDeps(
    {
      detectProxySettings: () => ({ source: "env", host: "127.0.0.1", port: 7890, raw: "127.0.0.1:7890", scheme: "http" }),
      probeProxyPort: async () => true,
      getBuffer: async () => { throw Object.assign(new Error("代理需要认证：HTTP 407"), { netKind: "proxy-auth", status: 407 }); },
    },
    {},
  );
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "PROXY_AUTH_REQUIRED");
    assert.match(e.message, /407/);
    assert.ok(e.remedies.some((r) => /认证|用户名|密码/.test(r.label || "")));
    return true;
  });
});

test("item3 installBinary：目标命中 NO_PROXY → 直连、完全不探测代理", async () => {
  const destDir = tmpDest("noproxy");
  const payload = Buffer.from("NOPROXY-BIN");
  const zip = makeZip([{ name: exe, data: payload }]);
  let probeCalls = 0;
  let sawProxy = "unset";
  const deps = {
    detectProxySettings: () => ({ source: "registry", host: "10.9.9.9", port: 8080, raw: "10.9.9.9:8080", scheme: "http", override: "127.0.0.1;localhost" }),
    probeProxyPort: async () => { probeCalls += 1; return true; },
    getBuffer: async (url, opts) => {
      sawProxy = opts && opts.proxy;
      if (url.endsWith("SHA256SUMS.txt")) return sumsFor(zip);
      return { statusCode: 200, headers: {}, body: zip };
    },
  };
  try {
    const result = await installBinary({ destDir, version: VERSION, baseUrl: "http://127.0.0.1:65000", deps });
    assert.equal(result.via, "direct");
    assert.equal(probeCalls, 0, "命中 NO_PROXY 不该探测代理端口");
    assert.equal(sawProxy, null, "命中 NO_PROXY 不该把 proxy 传给 getBuffer");
    assert.deepEqual(readFileSync(result.path), payload);
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test("item4 installBinary：SOCKS 代理识别为不支持，不当 HTTP 塞给 getBuffer", async () => {
  const destDir = tmpDest("socks");
  let sawProxy = "unset";
  const deps = {
    detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 1080, raw: "socks://127.0.0.1:1080", scheme: "socks", override: "" }),
    probeProxyPort: async () => true,
    getBuffer: async (url, opts) => { sawProxy = opts && opts.proxy; throw Object.assign(new Error("boom"), { netKind: "connect" }); },
  };
  await assert.rejects(installBinary({ destDir, version: VERSION, baseUrl: "http://127.0.0.1:65001", deps }), (e) => {
    assert.equal(e.code, "SOCKS_UNSUPPORTED");
    assert.match(e.message, /SOCKS/);
    return true;
  });
  assert.equal(sawProxy, null, "SOCKS 不该当 HTTP 代理塞给 getBuffer");
});

test("item2 installBinary：HTTP 状态码按码分流", async () => {
  const cases = [
    { status: 403, code: "HTTP_FORBIDDEN" },
    { status: 401, code: "HTTP_FORBIDDEN" },
    { status: 429, code: "RATE_LIMITED" },
    { status: 500, code: "SERVER_ERROR" },
    { status: 400, code: "HTTP_ERROR" },
  ];
  for (const c of cases) {
    const destDir = tmpDest("http-" + c.status);
    const { deps } = fakeDeps({}, { "SHA256SUMS.txt": { statusCode: c.status, headers: {}, body: Buffer.from("") } });
    await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
      assert.equal(e.code, c.code, "HTTP " + c.status + " 应映射 " + c.code);
      assert.match(e.message, new RegExp("HTTP " + c.status));
      assert.ok(Array.isArray(e.remedies) && e.remedies.length > 0);
      return true;
    });
  }
});

test("item5 UNSUPPORTED_PLATFORM：提示列出支持的平台（无 win-arm64）", async () => {
  const savedArch = process.arch;
  let patched = true;
  try { Object.defineProperty(process, "arch", { value: "mips", configurable: true, writable: true }); }
  catch { patched = false; }
  if (!patched) return; // 运行环境不允许改写 process.arch 时跳过
  try {
    await assert.rejects(installBinary({ destDir: tmpDest("unsupported"), version: VERSION }), (e) => {
      assert.equal(e.code, "UNSUPPORTED_PLATFORM");
      assert.match(e.message, /win-arm64|Windows x64|macOS|Linux x64/);
      assert.ok(e.remedies.length >= 2, "item5: 应给出自行构建与官方资产清单两条替代方案");
      return true;
    });
  } finally {
    Object.defineProperty(process, "arch", { value: savedArch, configurable: true, writable: true });
  }
});

test("item3 installBinary：代理端口死掉 → 自动直连兜底成功", async () => {
  const payload = Buffer.from("FALLBACK-BIN");
  const zip = makeZip([{ name: exe, data: payload }]);
  const sha = sha256(zip);
  const server = createServer((req, res) => {
    if (req.url === "/" + zipName) { res.writeHead(200, { "content-type": "application/zip" }); res.end(zip); }
    else if (req.url === "/SHA256SUMS.txt") { res.writeHead(200); res.end(sha + "  " + zipName + "\n"); }
    else { res.writeHead(404); res.end("no"); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const destDir = tmpDest("fallback");
  try {
    const result = await installBinary({
      destDir, version: VERSION, baseUrl: "http://127.0.0.1:" + port,
      deps: {
        detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 7891, raw: "127.0.0.1:7891", scheme: "http" }),
        probeProxyPort: async () => false,
      },
    });
    assert.equal(result.via, "direct", "死代理应降级直连");
    assert.deepEqual(readFileSync(result.path), payload);
  } finally {
    server.close();
    rmSync(destDir, { recursive: true, force: true });
  }
});

// --- W77 对抗审查收尾：6 项低危/信息修复 ------------------------------------

test("W77-1：SOCKS 与 NO_PROXY 同时命中，直连失败应 NETWORK_UNREACHABLE（而非 SOCKS_UNSUPPORTED）", async () => {
  const destDir = tmpDest("w77-socks-noproxy");
  const deps = {
    detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 1080, raw: "socks://127.0.0.1:1080", scheme: "socks", override: "*" }),
    probeProxyPort: async () => { throw new Error("命中 NO_PROXY 不应探测代理端口"); },
    getBuffer: async () => { throw Object.assign(new Error("connect ECONNREFUSED"), { netKind: "connect" }); },
  };
  await assert.rejects(installBinary({ destDir, version: VERSION, baseUrl: "http://127.0.0.1:65010", deps }), (e) => {
    assert.equal(e.code, "NETWORK_UNREACHABLE", "NO_PROXY 命中走直连，直连失败应报网络不可达");
    assert.notEqual(e.code, "SOCKS_UNSUPPORTED");
    return true;
  });
});

test("W77-2：hostMatchesNoProxy 支持裸 IPv6 与方括号形式（不再把冒号当端口剥）", () => {
  assert.equal(hostMatchesNoProxy("::1", "::1"), true);
  assert.equal(hostMatchesNoProxy("[::1]", "::1"), true);
  assert.equal(hostMatchesNoProxy("::1", "[::1]"), true);
  assert.equal(hostMatchesNoProxy("fe80::1", "fe80::1"), true);
  assert.equal(hostMatchesNoProxy("::1", "example.com"), false);
  assert.equal(hostMatchesNoProxy("example.com", "::1"), false);
  // 端口剥离仍只对「单冒号 + 端口」生效
  assert.equal(hostMatchesNoProxy("example.com", "example.com:443"), true);
  assert.equal(hostMatchesNoProxy("127.0.0.1", "127.0.0.1:8080"), true);
});

test("W77-3：重定向成环 → REDIRECT_LOOP + 替代方案（真实 getBuffer 跟随）", async () => {
  const destDir = tmpDest("w77-redirect");
  const server = createServer((req, res) => { res.writeHead(302, { location: req.url || "/loop" }); res.end(); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    await assert.rejects(installBinary({ destDir, version: VERSION, baseUrl: "http://127.0.0.1:" + port, deps: { detectProxySettings: () => ({ source: "none" }) } }), (e) => {
      assert.equal(e.code, "REDIRECT_LOOP");
      assert.match(e.message, /重定向/);
      assert.ok(e.remedies.some((r) => r.url), "应给官方 Release 链接");
      return true;
    });
  } finally {
    server.close();
    rmSync(destDir, { recursive: true, force: true });
  }
});

test("W77-4：parseSums 精确匹配文件名（后缀相同的更长文件名不误命中）", async () => {
  const payload = Buffer.from("PARSE-SUMS-BIN");
  const zip = makeZip([{ name: exe, data: payload }]);
  const goodSum = sha256(zip);
  const decoy = "0".repeat(64);
  const sums = Buffer.from(decoy + "  not-" + zipName + "\n" + goodSum + "  " + zipName + "\n");
  const deps = {
    detectProxySettings: () => ({ source: "none" }),
    probeProxyPort: async () => false,
    getBuffer: async (url) => (url.endsWith("SHA256SUMS.txt") ? { statusCode: 200, headers: {}, body: sums } : { statusCode: 200, headers: {}, body: zip }),
  };
  const destDir = tmpDest("w77-parsesums");
  try {
    const result = await installBinary({ destDir, version: VERSION, deps });
    assert.equal(result.sha256, goodSum, "应取精确匹配行的 hash，而非诱饵行");
    assert.deepEqual(readFileSync(result.path), payload);
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
});

test("W77-5：压缩包内多个候选 exe → 拒绝选择（EXTRACT_FAILED），唯一嵌套仍可取", async () => {
  const payload = Buffer.from("UNIQ");
  const ambiguous = makeZip([
    { name: "a/" + exe, data: Buffer.from("first") },
    { name: "b/" + exe, data: Buffer.from("second") },
  ]);
  assert.throws(() => extractZipEntry(ambiguous, exe), /多处|多个|拒绝/);
  // 唯一嵌套条目仍正常解出（基名唯一）
  assert.deepEqual(extractZipEntry(makeZip([{ name: "dir/" + exe, data: payload }]), exe), payload);
  const destDir = tmpDest("w77-ambiguous");
  const deps = {
    detectProxySettings: () => ({ source: "none" }),
    probeProxyPort: async () => false,
    getBuffer: async (url) => (url.endsWith("SHA256SUMS.txt") ? sumsFor(ambiguous) : { statusCode: 200, headers: {}, body: ambiguous }),
  };
  await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
    assert.equal(e.code, "EXTRACT_FAILED");
    assert.match(e.message, /解压失败/);
    return true;
  });
});

test("W77-6：WRITE_FAILED 的复制命令按平台给出（非硬编码 PowerShell）", async () => {
  const blocker = join(SELF, "target", "w77-wf-blocker-" + process.pid);
  writeFileSync(blocker, "x");
  const destDir = join(blocker, "vendor");
  const zip = makeZip([{ name: exe, data: Buffer.from("payload") }]);
  const { deps } = fakeDeps({}, { "SHA256SUMS.txt": sumsFor(zip), [zipName]: { statusCode: 200, headers: {}, body: zip } });
  try {
    await assert.rejects(installBinary({ destDir, version: VERSION, deps }), (e) => {
      assert.equal(e.code, "WRITE_FAILED");
      const cmd = e.remedies.find((r) => r.command);
      assert.ok(cmd, "应有复制命令 remedy");
      if (process.platform === "win32") assert.match(cmd.command, /Move-Item/);
      else assert.match(cmd.command, /cp -f/);
      return true;
    });
  } finally {
    rmSync(blocker, { force: true });
  }
});

// --- W82 对抗审查收尾：双路径错误优先级 / parseSums 稳健匹配 / IPv6+端口 明确口径 -----

test("W81-1：代理侧成环 + 直连 connect 失败 → 报直连真实错误 NETWORK_UNREACHABLE（不偏离成环）；两路都成环才报 REDIRECT_LOOP", async () => {
  const redirectErr = () => Object.assign(new Error("重定向次数过多（疑似成环）"), { netKind: "redirect" });
  const connectErr = () => Object.assign(new Error("connect ECONNREFUSED 140.82.112.3:443"), { netKind: "connect" });
  const mkDeps = (getBuffer) => ({
    detectProxySettings: () => ({ source: "registry", host: "127.0.0.1", port: 7890, raw: "127.0.0.1:7890", scheme: "http", override: "" }),
    probeProxyPort: async () => true,
    getBuffer,
  });

  // 主场景：代理路成环、直连 connect 失败 → 最终错误应反映直连的真实失败，而不是代理侧 REDIRECT_LOOP
  await assert.rejects(
    installBinary({ destDir: tmpDest("w81-priority"), version: VERSION, deps: mkDeps(async (url, opts) => { throw (opts && opts.proxy) ? redirectErr() : connectErr(); }) }),
    (e) => {
      assert.equal(e.code, "NETWORK_UNREACHABLE", "应反映直连的真实失败，而非代理侧 REDIRECT_LOOP");
      assert.notEqual(e.code, "REDIRECT_LOOP");
      assert.match(e.message, /GitHub/);
      assert.match(String(e.cause || ""), /重定向成环/, "代理侧成环应保留在 cause 里");
      return true;
    },
  );

  // 边界：代理与直连都重定向成环 → 直连自己是真实成环，报 REDIRECT_LOOP
  await assert.rejects(
    installBinary({ destDir: tmpDest("w81-both-redirect"), version: VERSION, deps: mkDeps(async () => { throw redirectErr(); }) }),
    (e) => {
      assert.equal(e.code, "REDIRECT_LOOP");
      return true;
    },
  );
});

test("W81-2：parseSums 稳健匹配——两空格/* 二进制标记/路径前缀/含空格，且不被更长诱饵名误命中", () => {
  const h1 = "a".repeat(64), h2 = "b".repeat(64), h3 = "c".repeat(64);
  const name = "dk-v0.3.15-x86_64-pc-windows-msvc.zip";
  // 两空格标准写法
  assert.equal(parseSums(h1 + "  " + name + "\n", name), h1);
  // 路径前缀（dist/）不得漏匹配
  assert.equal(parseSums(h2 + "  dist/" + name + "\n", name), h2);
  // * 二进制标记（可带路径前缀）
  assert.equal(parseSums(h3 + " *" + name + "\n", name), h3);
  assert.equal(parseSums(h1 + "  *mirror/" + name + "\n", name), h1);
  // 混入更长诱饵名、含空格文件名，只命中精确 basename 的真行
  const mixed = h1 + "  not-" + name + "\n"
    + h1 + "  some file with spaces.zip\n"
    + h2 + "  " + name + "\n";
  assert.equal(parseSums(mixed, name), h2);
  // 无匹配 → null
  assert.equal(parseSums(h1 + "  not-" + name + "\n", name), null);
  // CRLF 行尾也能解析
  assert.equal(parseSums(h3 + "  " + name + "\r\n", name), h3);
});

test("W81-3：hostMatchesNoProxy 对 IPv6+端口只认方括号写法（[::1]:8080 命中；裸 ::1:8080 不拆端口）", () => {
  // 方括号写法（RFC 3986 IP-literal）：IPv6 与端口可区分
  assert.equal(hostMatchesNoProxy("::1", "[::1]:8080"), true);
  assert.equal(hostMatchesNoProxy("[::1]", "[::1]:8080"), true);
  // 裸 IPv6 无端口仍按地址字面量命中
  assert.equal(hostMatchesNoProxy("::1", "::1"), true);
  assert.equal(hostMatchesNoProxy("fe80::1", "fe80::1"), true);
  // 无方括号的「IPv6+端口」不拆端口（文档明确的限制）：::1:8080 整体是地址，与 ::1 不相等
  assert.equal(hostMatchesNoProxy("::1", "::1:8080"), false);
  // 该字面量整体匹配自身，证明被当作地址而非「主机:端口」
  assert.equal(hostMatchesNoProxy("::1:8080", "::1:8080"), true);
  // 普通「主机:端口」仍正常剥端口
  assert.equal(hostMatchesNoProxy("example.com", "example.com:443"), true);
});




