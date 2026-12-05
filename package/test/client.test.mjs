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
