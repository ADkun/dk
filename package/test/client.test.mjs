import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLIENT = join(HERE, "..", "lib", "client.js");

// 极简 React 替身：apply() 阶段不渲染任何组件，只要 createElement/useState 等存在即可。
const FakeReact = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (v) => [v, () => {}],
  useCallback: (f) => f,
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
};

function loadClient() {
  const code = readFileSync(CLIENT, "utf8");
  let captured = null;
  const win = { __ModuleLoader__: { load: (def) => { captured = def; } } };
  const req = (name) => {
    if (name === "react") return FakeReact;
    throw new Error("unexpected require(" + name + ")");
  };
  // client.js 是手写 UMD：window.__ModuleLoader__.load({ id, factory })；用 Function 注入 window / require。
  new Function("window", "require", code)(win, req);
  return captured;
}

function makeCtx(dictSink) {
  return {
    locale: {
      bind: () => (k) => k,
      register: (ns, dict) => { if (dictSink) dictSink.ns = ns, dictSink.dict = dict; return () => {}; },
    },
    effect: (fn) => { const d = fn(); return typeof d === "function" ? d : () => {}; },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: "ready", value: {}, revision: 1, writable: true }),
        subscribe: () => () => {},
        mutate: async () => true,
      }),
      whileServed: (_ns, cb) => cb(),
    },
    slots: {
      inject: (_name, fn) => fn(),
      register: (defn, _comp) => ({ name: defn.name, id: defn.id, order: defn.order }),
    },
  };
}

test("client bundle：id、exports.apply、inject", () => {
  const def = loadClient();
  assert.equal(def.id, "dsh-dk");
  const mod = def.factory((n) => FakeReact);
  assert.equal(typeof mod.apply, "function");
  assert.ok(mod.inject.includes("slots") && mod.inject.includes("locale") && mod.inject.includes("configForms"));
});

test("client apply：注册设置页 settings.section(+icon)，且保留原有 row/bundle 配置槽", () => {
  const def = loadClient();
  const mod = def.factory((n) => FakeReact);

  const registered = [];
  const sink = {};
  const ctx = makeCtx(sink);
  ctx.slots.register = (defn, _comp) => { registered.push({ name: defn.name, id: defn.id, order: defn.order }); return () => {}; };

  mod.apply(ctx);

  const names = registered.map((r) => r.name);
  assert.ok(names.includes("plugins.row.config"), "保留 row.config");
  assert.ok(names.includes("plugins.bundle.config"), "保留 bundle.config");
  const section = registered.find((r) => r.name === "settings.section");
  assert.ok(section, "应注册 settings.section 设置页");
  assert.equal(section.id, "dsh-dk");
  const icon = registered.find((r) => r.name === "settings.section.icon");
  assert.ok(icon, "应注册 settings.section.icon");
  assert.equal(icon.id, "dsh-dk");
  assert.equal(sink.ns, "dsh-dk", "注册了本地化词典");
});

const h = (type, props, ...children) => ({ type, props: props || {}, children });

function collect(node, pred, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const one of node) collect(one, pred, out); return out; }
  if (pred(node)) out.push(node);
  for (const child of node.children || []) collect(child, pred, out);
  return out;
}
function flatText(node) {
  if (node === null || node === undefined || node === false) return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(flatText);
  if (typeof node === "object") return (node.children || []).flatMap(flatText);
  return [];
}

test("client updateLines：插件有新版给发布页、二进制落后给「更新到 vX」按钮", () => {
  const mod = loadClient().factory(() => FakeReact);
  const t = (k) => (k === "updateBinaryButton" ? "更新到 v{v}" : k === "updatePluginAvailable" ? "插件有新版本 v{latest}（当前 v{pkg}）" : k === "updatePluginPage" ? "看 v{latest} 的发布页" : k);
  const rows = mod.updateLines({
    t: t, h: h,
    update: { status: "ready", value: { pkg: "0.4.2", latest: "0.5.0", latestUrl: "https://example.com/releases/tag/v0.5.0", current: "0.4.1", binaryState: "outdated", pluginState: "outdated", error: null } },
    available: true,
    release: { pageUrl: "https://example.com/releases" },
    busy: false,
    onInstall: () => "installed!",
  });
  const text = flatText(rows).join(" | ");
  assert.match(text, /插件有新版本 v0\.5\.0（当前 v0\.4\.2）/, "插件那轴要说清「有新版」和「你装的是哪个」");
  assert.match(text, /更新到 v0\.4\.2/, "二进制那轴的目标是插件自带版本，不跨版本下");
  const buttons = collect(rows, (n) => n.type === "button");
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0].props.onClick(), "installed!", "按钮直接走既有的下载安装");
  const links = collect(rows, (n) => n.type === "a");
  assert.equal(links.length, 1);
  assert.equal(links[0].props.href, "https://example.com/releases/tag/v0.5.0", "修不了的那轴给去处，且要指向新版本那一页");
  assert.match(flatText([links[0]]).join(""), /看 v0\.5\.0 的发布页/);
});

test("client updateLines：都最新只说一句；查不到不许冒充最新；检查中给「检查中」", () => {
  const mod = loadClient().factory(() => FakeReact);
  const t = (k) => (k === "updateCurrent" ? "已是最新（v{v}）" : k);
  const current = mod.updateLines({
    t: t, h: h,
    update: { status: "ready", value: { pkg: "0.4.2", latest: "0.4.2", current: "0.4.2", binaryState: "current", pluginState: "current", error: null } },
    available: true, release: {}, busy: false, onInstall: () => {},
  });
  assert.equal(flatText(current).join(""), "已是最新（v0.4.2）");
  assert.equal(collect(current, (n) => n.type === "button").length, 0, "最新时不该有按钮");

  const failed = mod.updateLines({
    t: (k) => k, h: h,
    update: { status: "ready", value: { pkg: "0.4.2", latest: "0.4.2", current: "0.4.2", binaryState: "current", pluginState: "unknown", error: { code: "NETWORK_UNREACHABLE" } } },
    available: true, release: {}, busy: false, onInstall: () => {},
  });
  const failedText = flatText(failed).join(" | ");
  assert.ok(failedText.includes("updateCheckFailed"), "查不到要给原因");
  assert.ok(!failedText.includes("updateCurrent"), "查不到不许说「已是最新」");

  const checking = mod.updateLines({ t: (k) => k, h: h, update: { status: "checking" }, available: true, release: {} });
  assert.deepEqual(flatText(checking), ["updateChecking"]);

  // 整条请求失败（路由 500 / JSON 坏 / 同源栅栏 403 / 响应缺 update）：沉默等于说「这张卡片没有更新检查」。
  const broken = mod.updateLines({ t: (k) => k, h: h, update: { status: "failed" }, available: true, release: {} });
  assert.deepEqual(flatText(broken), ["updateCheckUnavailable"], "失败必须留一句话");

  // 二进制比插件还新（源码构建 / 预发布）：只说一句，不给「更新」按钮——按钮会把它降级。
  const ahead = mod.updateLines({
    t: (k) => k, h: h,
    update: { status: "ready", value: { pkg: "0.4.2", latest: "0.4.2", latestUrl: null, current: "0.5.0", binaryState: "ahead", pluginState: "current", error: null } },
    available: true, release: {}, busy: false, onInstall: () => {},
  });
  assert.deepEqual(flatText(ahead), ["updateBinaryAhead"]);
  assert.equal(collect(ahead, (n) => n.type === "button").length, 0);
});

test("client updateLines：失败原因按码本地化（英文界面里不许嵌中文）", () => {
  const def = loadClient();
  const mod = def.factory(() => FakeReact);
  const sink = {};
  mod.apply(makeCtx(sink));
  const render = (lang, error) => flatText(mod.updateLines({
    t: (k) => (sink.dict[lang] && sink.dict[lang][k]) || k,
    h: h, available: true, release: {}, busy: false,
    update: { status: "ready", value: { pkg: "0.4.2", latest: null, latestUrl: null, current: "0.4.2", binaryState: "current", pluginState: "unknown", error: error } },
  })).join("");

  const zhNet = render("zh", { code: "NETWORK_UNREACHABLE", status: null });
  assert.match(zhNet, /连不上 registry/);
  assert.ok(!/NETWORK_UNREACHABLE/.test(zhNet), "别把码丢给人看：" + zhNet);

  const enHttp = render("en", { code: "HTTP_ERROR", status: 503 });
  assert.match(enHttp, /HTTP 503/);
  assert.ok(!/[\u4e00-\u9fa5]/.test(enHttp), "英文界面里不许出现中文：" + enHttp);

  assert.match(render("en", { code: "PROXY_AUTH_REQUIRED", status: 407 }), /proxy needs credentials/);
  assert.match(render("zh", { code: "PACKAGE_NOT_FOUND", status: 404 }), /还没发布到 npm/);
});

// 极简渲染器：只够跑这个组件树（函数组件展开 + useState/useRef/useCallback + 只跑一次 effect）。
// 依赖值稳定的 effect（本文件里三处都是）与真实 React 行为一致；依赖会变的用法这里不支持——用到再换真 React。
function mountPanel(Component, props, routes) {
  const slots = [];
  const seenEffects = new Set();
  const fetches = [];
  let cursor = 0;
  let dirty = false;
  let queued = [];
  const element = (type, elProps, ...children) => ({ type, props: elProps || {}, children });
  const React = {
    createElement: element,
    useState(init) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { value: typeof init === "function" ? init() : init };
      const slot = slots[i];
      return [slot.value, (next) => { slot.value = typeof next === "function" ? next(slot.value) : next; dirty = true; }];
    },
    useRef(init) { const i = cursor++; if (!(i in slots)) slots[i] = { current: init }; return slots[i]; },
    useCallback(fn) { const i = cursor++; if (!(i in slots)) slots[i] = fn; return slots[i]; },
    useEffect(fn) { queued.push({ i: cursor++, fn: fn }); },
  };
  globalThis.fetch = (url) => {
    fetches.push(String(url));
    const hit = Object.keys(routes).filter((k) => String(url).startsWith(k)).sort((a, b) => b.length - a.length)[0];
    const payload = hit ? routes[hit] : { ok: false };
    return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
  };
  function expand(node) {
    if (Array.isArray(node)) return node.map(expand).flat();
    if (!node || typeof node !== "object") return node;
    if (typeof node.type === "function") return expand(node.type(Object.assign({}, node.props, { children: node.children })));
    return { type: node.type, props: node.props, children: (node.children || []).map(expand) };
  }
  function pass() {
    cursor = 0;
    queued = [];
    const tree = expand(Component(props));
    for (const item of queued) {
      if (seenEffects.has(item.i)) continue;
      seenEffects.add(item.i);
      const cleanup = item.fn();
      if (typeof cleanup === "function") seenEffects.add(-item.i - 1);
    }
    return tree;
  }
  return {
    react: React,
    fetches,
    async run() {
      let tree = pass();
      for (let round = 0; round < 8; round += 1) {
        await new Promise((r) => setTimeout(r, 0)); // 放行 fetch 的微任务
        if (!dirty) break;
        dirty = false;
        tree = pass();
      }
      return tree;
    },
  };
}

test("client 渲染：进设置页自动问一次更新，二进制落后时给出「更新到 v<插件版本>」按钮", async () => {
  const def = loadClient();
  let mod = null;
  let page = null;
  const mount = mountPanel(
    (props) => page(props),
    null,
    {
      "/api/dsh-dk/binary": { ok: true, status: { state: "available", path: "C:/dk/dk.exe", version: "0.4.1", source: "vendor" }, release: { pageUrl: "https://example.com/r" }, manual: {} },
      "/api/dsh-dk/binary/update": { ok: true, update: { current: "0.4.1", pkg: "0.4.2", latest: "0.4.2", latestUrl: "https://example.com/r/v0.4.2", binaryState: "outdated", pluginState: "current", error: null } },
    },
  );
  const ctx = makeCtx({});
  // 组件里的 require("react") 由工厂给：这里换成极简渲染器的 React。
  mod = def.factory(() => mount.react);
  ctx.slots.register = (defn, comp) => { if (defn.name === "settings.section") page = comp; return () => {}; };
  mod.apply(ctx);
  assert.equal(typeof page, "function", "设置页组件应已注册");

  const tree = await mount.run();
  const text = flatText(tree).join(" | ");
  assert.ok(mount.fetches.includes("/api/dsh-dk/binary"), "挂载即探测二进制");
  assert.ok(mount.fetches.some((u) => u.startsWith("/api/dsh-dk/binary/update")), "挂载即自动查更新");
  assert.match(text, /updateBinaryOutdated/, "二进制落后要出现在卡片里");
  const buttons = collect(tree, (n) => n.type === "button");
  assert.equal(buttons.filter((b) => flatText(b).join("") === "updateBinaryButton").length, 1, "落后时给一个更新按钮");
  assert.ok(!text.includes("updatePluginAvailable"), "插件没落后就别多一句");
  void mod;
});

test("client locale：中英词典都含更新检查的文案键", () => {
  const def = loadClient();
  const mod = def.factory((n) => FakeReact);
  const sink = {};
  mod.apply(makeCtx(sink));
  const dict = sink.dict;
  const keys = ["updateChecking", "updateCurrent", "updateBinaryOutdated", "updateBinaryButton", "updateBinaryAhead", "updatePluginAvailable", "updatePluginHow", "updatePluginPage", "updateCheckFailed", "updateCheckUnavailable", "updateFailNotPublished", "updateFailHttp", "updateFailProxyAuth", "updateFailNetwork", "updateFailBadResponse"];
  for (const k of keys) {
    assert.ok(dict && dict.zh && dict.zh[k], "zh 缺 " + k);
    assert.ok(dict && dict.en && dict.en[k], "en 缺 " + k);
  }
});

test("client 源码：进设置页自动查更新，「重新检测」绕开缓存", () => {
  const code = readFileSync(CLIENT, "utf8");
  assert.ok(code.includes("/api/dsh-dk/binary/update"), "应有更新检查路由");
  assert.match(code, /React\.useEffect\(\(\) => checkUpdate\(false\), \[checkUpdate\]\)/, "挂载即自动查一次");
  assert.match(code, /checkUpdate\(true\)/, "「重新检测」要强制绕过缓存");
});

test("client locale：中英词典都含下载进度 / 失败替代方案 / 手动下载的文案键", () => {
  const def = loadClient();
  const mod = def.factory((n) => FakeReact);
  const sink = {};
  mod.apply(makeCtx(sink));
  const dict = sink.dict;
  for (const k of ["binaryRemedyLabel", "binaryErrorTitle", "binaryManualTitle", "binaryViaProxy", "binaryCopyCmd", "binaryDownloaded"]) {
    assert.ok(dict && dict.zh && dict.zh[k], "zh 缺 " + k);
    assert.ok(dict && dict.en && dict.en[k], "en 缺 " + k);
  }
});

test("client 源码：含进度轮询路由与 remedy 渲染", () => {
  const code = readFileSync(CLIENT, "utf8");
  assert.ok(code.includes("/api/dsh-dk/binary/progress"), "应有进度轮询路由");
  assert.ok(code.includes("RemedyList") && code.includes("ManualBlock"), "应渲染替代方案与手动下载块");
});
