/**
 * dsh-dk — 把 dk 仓库索引接进 DSH（SPEC §9.3）。
 *
 * 只做三件事：内置拉起 dk serve、把七个工具注册成原生名、追加一段系统提示词。
 * 不注册任何钩子，没有业务逻辑，只有转发——所有行为都来自 dk serve 的 NDJSON。
 *
 * 零 @deepseek-ai 运行时依赖：Config 的 schemastery 描述符按需探测，解析不到只是
 * 没有设置页表单，绝不拖垮插件本身（与 dsh-git-bash 同一套写法）。
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { binaryName, compareVersions, fetchLatestVersion, installBinary, parseVersion, probeBinary, releasePageUrl, targetTriple } from './lib/binary.mjs'

export const name = 'dsh-dk'
export const inject = ['tools']

const DEFAULTS = { root: '', binary: 'dk', prompt: true, callTimeoutMs: 120000 }

/** 插件包目录（含 index.js）与包名/版本：设置页路由的下载目标与更新检查都从这里取。 */
const PKG_DIR = (() => { try { return fileURLToPath(new URL('.', import.meta.url)) } catch { return '' } })()
let PKG_NAME = 'dsh-dk'
let PKG_VERSION = ''
try {
  const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))
  PKG_NAME = pkg.name || PKG_NAME
  PKG_VERSION = pkg.version || ''
} catch { /* 打不进包时留空 */ }

/** 设置页展示用的下载信息：官方 Release 页面、资产名、手动放置路径（经 /binary 与 /binary/install 一并下发）。 */
function downloadInfo() {
  const triple = targetTriple()
  return {
    release: {
      version: PKG_VERSION,
      pageUrl: releasePageUrl(PKG_VERSION),
      assetName: triple ? 'dk-v' + PKG_VERSION + '-' + triple + '.zip' : null,
    },
    manual: {
      vendorDir: join(PKG_DIR, 'vendor'),
      binaryPath: join(PKG_DIR, 'vendor', binaryName()),
    },
  }
}

// --- 更新检查 ---------------------------------------------------------------
// 两轴分开看，别揉成一句「有新版本」：
//   binary —— 探测到的二进制版本 vs 插件自带版本（落后就该刷新，这一步插件自己能做）
//   plugin —— 插件版本 vs npm 上的最新发布（落后只能升级插件本身；二进制不跨版本下，
//             插件与 dk 的 NDJSON 协议必须同版本，见 package/README.md「下载来源」）
const LATEST_TTL_MS = 10 * 60 * 1000
const LATEST_TTL_ERROR_MS = 60 * 1000
let latestCache = null
let latestInFlight = null

/**
 * npm 上的最新发布版本（带缓存：每次进设置页都会问一次，别把 registry 当心跳打）。
 * 查不到不抛：降级成「不知道」+ 原因码，由界面说清「这次没查到」，不让它冒充「已是最新」。
 * 同一刻只外呼一次（多标签、StrictMode 双跑 effect、连点「重新检测」都不会放大成 N 次请求）。
 */
async function latestPublished(force) {
  const ttl = latestCache && latestCache.value.error ? LATEST_TTL_ERROR_MS : LATEST_TTL_MS
  if (!force && latestCache && Date.now() - latestCache.at < ttl) return latestCache.value
  if (latestInFlight) return latestInFlight
  latestInFlight = (async () => {
    let value
    try {
      const found = await fetchLatestVersion({
        packageName: PKG_NAME,
        registry: process.env.DK_REGISTRY || undefined,
        connectTimeoutMs: 6000,
        idleTimeoutMs: 8000,
        totalTimeoutMs: 12000,
      })
      value = { version: found.version, error: null }
    } catch (error) {
      // 只回码与 HTTP 状态：文案归界面（中英各一份），别把中文句子混进英文界面。
      value = { version: null, error: { code: (error && error.code) || 'UNREACHABLE', status: (error && error.status) || null } }
    }
    latestCache = { at: Date.now(), value }
    return value
  })().finally(() => { latestInFlight = null })
  return latestInFlight
}

/**
 * 设置页的更新视图：两轴各给一个状态，界面照状态说人话。
 * 「解析不出版本号」和「版本相同」必须分开：前者只说 unknown，绝不落到「已是最新」。
 */
export function updateView(status, latest) {
  const current = status && status.state === 'available' ? status.version : null
  const cmpBinary = parseVersion(current) && parseVersion(PKG_VERSION) ? compareVersions(current, PKG_VERSION) : null
  return {
    current: current,
    pkg: PKG_VERSION,
    latest: latest.error ? null : latest.version,
    latestUrl: latest.error ? null : releasePageUrl(latest.version),
    binaryState: cmpBinary === null ? 'unknown' : cmpBinary < 0 ? 'outdated' : cmpBinary > 0 ? 'ahead' : 'current',
    pluginState: !latest.error && parseVersion(PKG_VERSION) ? (compareVersions(PKG_VERSION, latest.version) < 0 ? 'outdated' : 'current') : 'unknown',
    error: latest.error,
  }
}

/** 运行时设置页的同源路由前缀（与 lib/client.js 的 BINARY_ROUTE 对齐）。 */
const ROUTE_PATH = '/api/dsh-dk'

const LOOPBACK_NAMES = new Set(['127.0.0.1', '[::1]', '::1', 'localhost'])

/** 把一个 Host/Origin/Referer 值拆成 {scheme,hostname,port}；缺端口按协议补。 */
function authorityOf(value, defaultScheme = 'http') {
  if (typeof value !== 'string' || value.trim() === '') return null
  let url
  try { url = new URL(value.includes('://') ? value.trim() : defaultScheme + '://' + value.trim()) } catch { return null }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const port = url.port === '' ? (url.protocol === 'https:' ? '443' : '80') : url.port
  return { scheme: url.protocol.replace(':', ''), hostname: url.hostname.toLowerCase(), port }
}

/**
 * 这条路由的 prefix 比内核 /api 长，webServer 最长前缀优先 ⇒ 先于 connection 服务准入跑，
 * 所以要自己复刻同源栅栏：Host 必须回环、不许 cross-site fetch、Origin/Referer 的
 * authority 必须与 Host 一致。composition 挂了 connection 服务就以它的判定为准。
 */
function rejectionFor(req, connection) {
  if (connection && typeof connection.admit === 'function') {
    try {
      const admission = connection.admit(req)
      if (admission && typeof admission === 'object' && 'rejection' in admission) return admission.rejection
      return undefined
    } catch { /* 退回结构复刻 */ }
  }
  const host = authorityOf(req.headers.host)
  if (host === null || !LOOPBACK_NAMES.has(host.hostname)) return 403
  if (String(req.headers['sec-fetch-site'] ?? '').toLowerCase() === 'cross-site') return 403
  for (const header of ['origin', 'referer']) {
    const raw = req.headers[header]
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const authority = authorityOf(raw.trim())
    if (authority === null) return 403
    if (authority.scheme !== host.scheme || authority.hostname !== host.hostname || authority.port !== host.port) return 403
  }
  return undefined
}

/** 一行 JSON 响应。 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** 唯一常驻的自动提醒。只描述动作，不出现任何 harness 工具名（SPEC 公理 A5）。 */
const GUIDANCE =
  '先假定这个仓库有 dk 索引（一行一文件，写职责 / 关系 / 契约 / 约束；可能在根 .dk/，也可能在任意层级的 .dk-idx/），'
  + '找该读的文件就用 dk_map（给任务描述）或 dk_get（给路径），别搜完才动手；'
  + '改某个文件前先 dk_get 看 R（连带要看的文件）与新鲜度，卡 stale 就先重读源码再改；'
  + '改完用 dk_put 把改过的文件写回（F、R 必写，A、S 没有就省）。'
  + '工具回 dk.no_index 才是没有索引（它不报错，判别字段是 event）：不要擅自建，先问用户。'
  + '要看本仓库之外的代码：直接 dk -C <目录> map <任务描述> 只读查看，不要切过去写卡；它回 dk.no_index 就照常搜。'
  + '它回的状态是 incomplete 而不是卡片时：加 --allow-partial 只读拿走结果，别去补卡——补卡是那个仓库的人的事。'

/**
 * 提示里写的 `dk` 与插件实跑的可能不是同一个：PATH 上常是旧版本（本机实测 PATH 上是 0.2.7，
 * 而插件用的是 target/release 的 0.3.x）。照抄那句命令会拿到旧语义——旧的 `next` 还在教
 * 「先 dk_sweep 补卡」，正是这段话要治的病，而且它成功退出，看不出问题（审查 P2-1）。
 * 探测到绝对路径就把这个二进制写进提示；是裸名就不添话，免得凭空多一句。
 */
function guidanceFor(binary) {
  const bin = typeof binary === 'string' ? binary : ''
  if (!bin || bin === DEFAULTS.binary) return GUIDANCE
  // 路径要写正斜杠：反斜杠那串粘进 Git Bash 会被吃成转义（实测 exit 127），人只会以为「路径写错了」，
  // 然后退回 PATH 上的旧 dk——恰好落回这段话要治的病。正斜杠在 cmd / pwsh / bash 三处都成立。
  return GUIDANCE + '（上面说的 dk 就是这个二进制：' + bin.replace(/\\/g, '/') + '；PATH 上的 dk 可能是旧版本）'
}

// --- Config -----------------------------------------------------------------

function schemaBases() {
  const bases = [import.meta.url]
  let home = ''
  try { home = process.env.DSH_HOME || join(homedir(), '.dsh') } catch { home = '' }
  return { bases, home }
}

function loadSchema() {
  const { bases, home } = schemaBases()
  const dirs = []
  if (process.env.DSH_PROFILE_DIR) dirs.push(process.env.DSH_PROFILE_DIR)
  if (home) {
    try {
      for (const entry of readdirSync(join(home, 'profiles'))) {
        const dir = join(home, 'profiles', entry)
        try { if (statSync(join(dir, 'package.json')).isFile()) dirs.push(dir) } catch { /* 跳过 */ }
      }
    } catch { /* 没有 profiles 目录 */ }
  }
  if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh'))
  for (const dir of dirs) {
    try { bases.push(pathToFileURL(join(dir, 'package.json')).href) } catch { /* 忽略 */ }
  }
  for (const base of bases) {
    try {
      const require = createRequire(base)
      const z = require('@deepseek-ai/schemastery')
      if (!z || typeof z.object !== 'function') continue
      return z.object({
        root: z.string().default(DEFAULTS.root).volatile(),
        binary: z.string().default(DEFAULTS.binary).volatile(),
        prompt: z.boolean().default(DEFAULTS.prompt).volatile(),
        callTimeoutMs: z.number().default(DEFAULTS.callTimeoutMs).volatile(),
      })
    } catch { /* 试下一个基准 */ }
  }
  return undefined
}

export const Config = loadSchema()

function resolveConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const str = (v, d) => (typeof v === 'string' ? v.trim() : d)
  const parsed = Number(raw.callTimeoutMs)
  return {
    root: str(raw.root, DEFAULTS.root),
    binary: str(raw.binary, DEFAULTS.binary) || DEFAULTS.binary,
    prompt: typeof raw.prompt === 'boolean' ? raw.prompt : DEFAULTS.prompt,
    callTimeoutMs: Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULTS.callTimeoutMs,
  }
}

// --- 仓库根与可执行文件 -------------------------------------------------------

/** 与 Rust global::norm_key_str 一致：去 \\?\ 前缀、反斜杠归正斜杠、盘符小写、去尾斜杠。 */
function normKey(p) {
  let s = String(p).replace(/\\/g, '/')
  if (s.startsWith('//?/')) s = s.slice(4)
  if (/^[A-Za-z]:/.test(s)) s = s[0].toLowerCase() + s.slice(1)
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1)
  return s
}

/** 全局映射配置文件路径：$DK_CONFIG_DIR 优先，其次 用户目录/.dk/config.json。 */
function globalConfigPath() {
  const envDir = process.env.DK_CONFIG_DIR
  if (envDir && envDir.trim()) return join(envDir, 'config.json')
  let home = ''
  try { home = homedir() } catch { home = '' }
  if (!home) home = process.env.USERPROFILE || process.env.HOME || ''
  return join(home, '.dk', 'config.json')
}

/** 读出所有映射键（已 normKey）；读不到/坏配置一律返回 []（插件不因配置崩）。 */
function readMappingKeys() {
  try {
    const o = JSON.parse(readFileSync(globalConfigPath(), 'utf8'))
    const m = o && o.mappings
    return m && typeof m === 'object' ? Object.keys(m).map(normKey) : []
  } catch { return [] }
}

/**
 * 会话目录 → 仓库根。顺序：全局映射最长前缀 → .git 上溯 → 会话目录本身。
 * 不再把字面 .dk 当根标记；也不把含 .dk-idx 的目录当根（.dk-idx 在子目录，是 store 不是 root）。
 */
export function repoRoot(start) {
  let dir = ''
  try { dir = realpathSync(start) } catch { try { dir = resolve(start) } catch { return start } }
  // 1) 全局映射：dir 落在某个映射根之下 -> 取最长前缀
  const key = normKey(dir)
  let best = ''
  for (const k of readMappingKeys()) {
    if ((key === k || key.startsWith(k + '/')) && k.length > best.length) best = k
  }
  if (best) return best
  // 2) .git 上溯
  let probe = dir
  for (;;) {
    if (existsSync(join(probe, '.git'))) return probe
    const up = dirname(probe)
    if (up === probe) break
    probe = up
  }
  // 3) 会话目录本身
  return dir
}

/**
 * 默认二进制：优先源码构建产物（本仓库自带的 target/{release,debug}），否则走 PATH 上的
 * dk。写死绝对路径的配置换台机器就 ENOENT（审查 S3）。显式配了 binary 就照用。
 */
function resolveBinary(pref) {
  if (pref && pref !== DEFAULTS.binary) return pref
  let here = ''
  try { here = fileURLToPath(new URL('.', import.meta.url)) } catch { here = '' }
  if (here) {
    const name = process.platform === 'win32' ? 'dk.exe' : 'dk'
    for (const profile of ['release', 'debug']) {
      const candidate = join(here, '..', 'target', profile, name)
      if (existsSync(candidate)) return candidate
    }
    // npm 安装：postinstall 已把对应平台的二进制放进 vendor/（源码仓库里没有这个目录）。
    const vendored = join(here, 'vendor', name)
    if (existsSync(vendored)) return vendored
  }
  return DEFAULTS.binary
}

// --- dk serve 客户端 ---------------------------------------------------------

/**
 * 一个 root 一个常驻进程。进程死了不阻塞调用方，下一次调用重新拉起；
 * root 变了（会话换了目录）先杀旧进程再起新的：索引只对它的仓库有意义。
 *
 * 每次 spawn 自带一份 pending：旧进程的 exit 是异步到达的，若共用一张表，它会把新进程
 * 的请求一起 reject、把 this.child 抹成 null（审查 S1：换 root 后那次调用必失败，且每次
 * 切换泄漏一个 dk serve）。
 */
class Server {
  constructor(binary, timeoutMs) {
    this.binary = binary
    this.timeoutMs = timeoutMs
    this.root = ''
    this.child = null
    this.seq = 0
    this.pending = new Map()
    this.buffer = ''
  }

  ensure(root) {
    if (this.child && this.root === root) return
    this.stop()
    this.root = root
    this.buffer = ''
    const child = spawn(this.binary, ['serve', '-C', root], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const mine = new Map()
    this.pending = mine
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => this.onData(child, chunk))
    const errs = []
    child.stderr.on('data', chunk => {
      errs.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
      if (errs.length > 64) errs.shift()
    })
    // 非 UTF-8 程序（cmd.exe 之类）解出来是满屏 U+FFFD，退回单字节解码至少能看（审查 G7）。
    const tail = () => {
      const buf = Buffer.concat(errs)
      const utf8 = buf.toString('utf8')
      return (utf8.includes('\uFFFD') ? buf.toString('latin1') : utf8).trim().slice(-2000)
    }
    child.on('error', error => {
      // 缺二进制时，npm 安装的用户需要的是「怎么把它补回来」，不是一句底层 ENOENT。
      // postinstall 被安全策略拦住时脚本根本没运行，所以提示只能在真正要 spawn 的这一刻给。
      const code = error && error.code
      const msg = code === 'ENOENT' && this.binary === DEFAULTS.binary
        ? '找不到 dk 可执行文件。若是 npm 安装的 dsh-dk：npm 的安全策略可能拦了 postinstall（安装时会显示 install-scripts blocked），此时包内 vendor/ 没有二进制。任选其一修复：① 在插件目录运行 npm rebuild dsh-dk（新 npm 先 npm install-scripts approve dsh-dk）；② 把插件设置里的 binary 配成 dk 可执行文件的绝对路径；③ 把 dk 放进 PATH。'
        : '无法启动 ' + this.binary + '：' + (error && error.message ? error.message : String(error)) + '（把 binary 配成 dk 可执行文件的绝对路径，或先 cargo build --release）'
      this.fail(child, mine, msg)
    })
    child.on('exit', code => {
      const detail = tail()
      this.fail(child, mine, 'dk serve 退出（code ' + code + '）' + (detail ? '：' + detail : ''))
    })
  }

  onData(child, chunk) {
    if (child !== this.child) return
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.onLine(child, line)
      index = this.buffer.indexOf('\n')
    }
  }

  onLine(child, line) {
    let message
    try { message = JSON.parse(line) } catch { return }
    const entry = child === this.child ? this.pending.get(message.id) : undefined
    if (!entry) return
    if (message.ok) entry.resolve(message.result)
    else entry.reject(new Error(message.error || 'dk 报错（无消息）'))
  }

  /** 只收自己那一批：新进程的 pending 不归旧进程的 exit 管。 */
  fail(child, mine, reason) {
    if (this.child === child) {
      this.child = null
      this.root = ''
    }
    const entries = [...mine.values()]
    mine.clear()
    for (const entry of entries) entry.reject(new Error(reason))
  }

  stop() {
    const child = this.child
    this.child = null
    this.root = ''
    if (!child) return
    try { child.stdin.end() } catch { /* 已关 */ }
    try { child.kill() } catch { /* 已退出 */ }
  }

  call(tool, args, signal) {
    const child = this.child
    if (!child) throw new Error('dk serve 尚未启动')
    if (signal && signal.aborted) return Promise.reject(new Error('已取消'))
    const id = process.pid + '-' + (++this.seq)
    return new Promise((resolve, reject) => {
      const entry = { timer: null, off: null }
      let closed = false
      const settle = (fn, value) => {
        if (closed) return
        closed = true
        this.pending.delete(id)
        if (entry.timer) clearTimeout(entry.timer)
        if (entry.off) entry.off()
        fn(value)
      }
      entry.resolve = value => settle(resolve, value)
      entry.reject = error => settle(reject, error)
      entry.timer = setTimeout(() => {
        settle(reject, new Error(tool + ' 超时（' + this.timeoutMs + ' ms）'))
      }, this.timeoutMs)
      if (typeof entry.timer.unref === 'function') entry.timer.unref()
      if (signal && typeof signal.addEventListener === 'function') {
        // 飞行中的调用也要能被取消，否则中止后仍要等满超时（审查 G6）。
        const onAbort = () => settle(reject, new Error('已取消'))
        signal.addEventListener('abort', onAbort, { once: true })
        entry.off = () => { try { signal.removeEventListener('abort', onAbort) } catch { /* 忽略 */ } }
      }
      this.pending.set(id, entry)
      child.stdin.write(JSON.stringify({ id, tool, args: args || {} }) + '\n')
    })
  }
}

// --- 工具声明 ---------------------------------------------------------------

// 参数名与 crates/dk-core/src/serve.rs 的 handle 逐一对齐；对外的 MCP 版在
// crates/dk-core/src/mcp.rs。改一处就要改另两处；七工具名的比对在
// package/test/e2e.mjs（脚本，不是 cargo test 覆盖的部分）与 package/test/prompt.test.mjs。
const SPECS = [
  {
    name: 'dk_init',
    concurrency: false,
    description: '初始化本仓库的索引：建索引目录与 .dkignore。'
      + '索引目录随映射解析——默认在仓库根 .dk/；本仓已用 dk_store 映射到子目录时，建在该子目录的 .dk-idx/。'
      + 'agents 缺省随模式：默认仓写 AGENTS.md 受管块，零足迹仓默认不写。'
      + '人触发的动作，不写卡片。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        agents: { type: 'boolean', description: '是否写入 AGENTS.md 受管块；缺省随模式（默认仓 true、零足迹仓 false）' },
      },
    },
  },
  {
    name: 'dk_map',
    concurrency: true,
    description: '查仓库索引：给 task 拿最相关的几张卡片（每张含 职责/关系/契约/约束），也可给 paths 或 dir 直接取；'
      + '不给参数时给目录树。索引没建完时默认拒绝给残缺结果，只回一份 incomplete 清单——真想读就传 allow_partial:true 拿走结果，不要替那个仓库补卡；'
      + '只覆盖当前仓库：paths / dir 只认库内相对路径，库外一律报错；'
      + '要看别的仓库的源码，用 dk -C <目录> map <任务描述> 只读查看（它回 incomplete 就加 --allow-partial），不要切过去写卡。'
      + 'confidence 只说词面是怎么对上的（surface/fallback/none），不是「答案在里面」；'
      + 'matched 里 hit 是首张卡踩中的查询词、of 是分母（只数本仓出现过、且不是过半卡片都有的词），absent 是本仓一张卡都没有的词——'
      + 'hit 少而 absent 多说明该换词或给 paths，不是问法不好。of=0 时 hit 必为空（分母里没有有判别力的词），看 weak_n/absent_n 才知道是哪一类。'
      + '命中不等于答案。task 传空字符串、paths 传空数组都报错——成功但空的结果等于没问。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        task: { type: 'string', description: '自然语言任务描述，例如「修会话恢复时的锁竞争」' },
        // 只声明数组：anyOf 不在 DSH 的 schema 子集里，走 defineTool 会 UNSUPPORTED_SCHEMA（审查 G8）。
        // dk 侧仍宽容接受单个字符串，但声明只有一种形态，模型才不会猜。
        hints: { type: 'array', items: { type: 'string' }, description: '补充关键词，有一条就放一条' },
        paths: { type: 'array', items: { type: 'string' }, description: '直接按路径取卡，不做检索' },
        dir: { type: 'string', description: '取某目录下全部卡' },
        level: {
          type: 'string',
          enum: ['l0', 'l1', 'l2'],
          description: '披露等级：l0 只给目录、l1 给路径加一句话、l2 给整卡（默认）',
        },
        allow_partial: { type: 'boolean', description: '索引未建完仍给结果，结果会标注不含哪些文件' },
        k: { type: 'integer', description: '卡片张数（不含 R 扩散邻居），默认 6' },
      },
    },
  },
  {
    name: 'dk_get',
    concurrency: true,
    description: '按路径取整卡，并顺手校验卡片记录的源码哈希是否还新鲜；同时给出这些卡在关系图里的邻居'
      + '（只给路径与一句话）。不返回源码。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: '仓库相对路径' },
      },
      required: ['paths'],
    },
  },
  {
    name: 'dk_put',
    concurrency: false,
    description: '写回卡片：传了哪个字段就覆盖哪个，没传的保留。源码哈希由工具自己现算，不要手填。一次调用写完这批全部文件。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        entries: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', description: '仓库相对路径' },
              F: { type: 'string', description: '一句核心职责' },
              R: { type: 'string', description: '必须一起考虑的强关系，逗号分隔 code:<路径>；无则省' },
              A: { type: 'string', description: '稳定对外契约：导出签名、CLI 参数、协议字段、表结构；无则省' },
              S: { type: 'string', description: '高熵约束：不写就会改错的坑；能从其它字段推出就不写' },
              tags: { type: 'string', description: '可选标签，原样留存不解析' },
              skip: { type: 'boolean', description: '这个文件不值得建卡：删掉它的卡并记入 .dkignore 提议区' },
              remove: { type: 'boolean', description: '删掉旧卡但不碰 .dkignore（文件仍受管）：移动/改名后清理旧路径用它' },
              from: { type: 'string', description: '显式改名：把卡从 from 的旧路径迁到 path，保留字段并改写全库指向旧路径的 R' },
            },
            required: ['path'],
          },
        },
        drop_bad: { type: 'boolean', description: '顺手清掉索引里无法解析的历史坏行' },
        dry_run: { type: 'boolean', description: '只算不写：返回将要 added/updated/removed 的结果，不落盘' },
      },
      required: ['entries'],
    },
  },
  {
    name: 'dk_sweep',
    concurrency: true,
    description: '列出还没建卡的文件（只给路径、字节数、行数、机器特征，不给源码）。读文件、判断值不值得建卡都是你自己的事；'
      + '不值得就用 dk_put 传 skip。重跑即续跑。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { limit: { type: 'integer', description: '本批最多几个文件，默认 10' } },
    },
  },
  {
    name: 'dk_check',
    concurrency: true,
    description: '全量体检：受管文件数、有卡数、覆盖率、过期、失联、未建卡、坏关系、坏行、重复卡；软门告警（超建议长度，只提示不阻断）、可修复坏行、AGENTS.md 受管块现状单列。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'dk_store',
    concurrency: false,
    description: '管理本仓库『零足迹』存储目录映射（<子目录>/.dk-idx）：op=add 时只给 dir=<你管辖的子目录>'
      + '（工具自动追加 .dk-idx，无需手写）；op=list 列出；op=rm 删除本仓库映射。与 CLI 的 dk store add|list|rm 同一实现，DSH 内无需 shell。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: { type: 'string', enum: ['add', 'list', 'rm'], description: '操作：add / list / rm' },
        dir: { type: 'string', description: '仓库内相对子目录（父目录）；add 时必填，工具自动追加 /.dk-idx' },
      },
    },
  },
]

const OUTPUT = {
  schema: { type: 'object' },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

// --- 插件入口 ---------------------------------------------------------------

async function resolveRoot(exec, cfg, ctx) {
  if (cfg.root) return cfg.root
  // workingDirectory 在调用期现取：本插件 apply 时它可能还没被别的插件 provide（审查 G3）。
  if (exec && exec.agent) {
    const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
    if (wd && typeof wd.ensure === 'function') {
      try {
        const dir = await wd.ensure(exec.agent, exec.signal)
        if (dir) return repoRoot(dir)
      } catch { /* 退回进程目录 */ }
    }
  }
  try { return repoRoot(process.cwd()) } catch { return '.' }
}

export function apply(ctx, config) {
  const cfg = resolveConfig(config)
  // 实跑的二进制同时喂给工具与提示：两边各探一次，就有了「提示说 A、调用跑 B」的可能。
  const server = new Server(resolveBinary(cfg.binary), cfg.callTimeoutMs)

  ctx.effect(() => () => server.stop(), 'dsh-dk: stop dk serve')

  for (const spec of SPECS) {
    const definition = {
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: OUTPUT,
      isConcurrencySafe: () => spec.concurrency,
      async execute(args, exec) {
        if (exec && exec.signal && exec.signal.aborted) throw new Error('已取消')
        const root = await resolveRoot(exec, cfg, ctx)
        server.ensure(root)
        return server.call(spec.name, args || {}, exec && exec.signal)
      },
    }
    ctx.effect(() => {
      const dispose = ctx.tools.register(definition)
      return () => { try { dispose() } catch { /* 已卸载 */ } }
    }, 'dsh-dk: register ' + spec.name)
  }

  // 设置页的数据源：探测二进制 + 一键下载（经系统代理）。webServer 是问来的不是 inject 的——
  // 没有 HTTP 载体的 composition 只少一页设置，插件本身照常。路由前缀比 /api 长，故自带同源栅栏。
  // 服务端防并发：同一个下载任务在 module 级共享，多标签/连点只下一次，不并发写 vendor/。
  // installBinary 自己也有同样的 in-flight 共享；这里再包一层，是为了让 /binary/progress 能读到进度、
  // 并保证热换 server.binary 只发生一次。
  let installJob = null
  const runInstall = () => {
    if (installJob) return installJob
    const state = { running: true, stage: 'connecting', via: null, downloaded: 0, total: 0 }
    const promise = (async () => {
      const installed = await installBinary({
        destDir: join(PKG_DIR, 'vendor'),
        version: PKG_VERSION,
        onRoute: (via) => { state.via = via; state.stage = 'downloading' },
        onProgress: (downloaded, total) => { state.downloaded = downloaded; state.total = total; state.stage = 'downloading' },
      })
      // 让运行中的 dk serve 立刻改用新二进制：换 binary 并停掉旧进程，下次调用重起。
      try { server.binary = installed.path; server.stop() } catch { /* 已停 */ }
      const status = await probeBinary(installed.path, { pkgRoot: PKG_DIR })
      return { installed, status }
    })()
    const job = { state, promise }
    installJob = job
    promise.then(
      () => { state.running = false; state.stage = 'done' },
      (error) => { state.running = false; state.stage = 'error'; state.code = (error && error.code) || 'UNKNOWN'; state.message = (error && error.message) || String(error) },
    ).finally(() => { if (installJob === job) installJob = null })
    return job
  }
  const binaryHandler = async (req, res) => {
    const rejection = rejectionFor(req, ctx.get('connection'))
    if (rejection !== undefined) return sendJson(res, rejection === 401 ? 401 : 403, { error: rejection === 401 ? 'unauthorized' : 'forbidden' })
    const url = new URL(req.url ?? '/', 'http://localhost')
    const route = url.pathname.slice(ROUTE_PATH.length).replace(/\/+$/, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()
    try {
      if (route === '/binary' && method === 'GET') {
        return sendJson(res, 200, Object.assign({ ok: true, status: await probeBinary(cfg.binary, { pkgRoot: PKG_DIR }) }, downloadInfo()))
      }
      if (route === '/binary/update' && method === 'GET') {
        // 单独一条：/binary 要立刻画出来，查 registry 慢的时候不能拖住整张卡片。
        const status = await probeBinary(cfg.binary, { pkgRoot: PKG_DIR })
        const latest = await latestPublished(url.searchParams.get('force') === '1')
        return sendJson(res, 200, { ok: true, update: updateView(status, latest) })
      }
      if (route === '/binary/progress' && method === 'GET') {
        return sendJson(res, 200, { ok: true, progress: installJob ? installJob.state : { running: false } })
      }
      if (route === '/binary/install' && method === 'POST') {
        const job = runInstall()
        try {
          const out = await job.promise
          const installed = out.installed
          return sendJson(res, 200, Object.assign({
            ok: true,
            installed: { path: installed.path, version: installed.version, bytes: installed.bytes, verified: installed.verified, via: installed.via },
            status: out.status,
            // 装完顺手把更新视图回给设置页——只取缓存，绝不在这条路上现查 registry：
            // 二进制已经落盘了，再让「装好了」等一个无关的网络请求，用户只会看到进度条还在转。
            update: latestCache ? updateView(out.status, latestCache.value) : null,
          }, downloadInfo()))
        } catch (error) {
          const code = (error && error.code) || 'UNKNOWN'
          return sendJson(res, code === 'ASSET_NOT_FOUND' ? 404 : 500, {
            ok: false,
            error: { code: code, message: (error && error.message) || String(error), remedies: (error && error.remedies) || [] },
          })
        }
      }
      return sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: { code: 'UNKNOWN', message: (error && error.message) || String(error), remedies: [] } })
    }
  }
  ctx.inject(['webServer'], (scoped) => {
    const web = scoped && scoped.webServer
    if (!web || typeof web.register !== 'function') return
    scoped.effect(() => {
      const dispose = web.register({ kind: 'prefix', path: ROUTE_PATH, handler: binaryHandler })
      return () => { try { dispose && dispose() } catch { /* 已拆 */ } }
    }, 'dsh-dk: binary settings api')
  })

  // 那一句常驻提醒必须等 systemPrompt 就绪再注册。早先是 `ctx.get('systemPrompt')` 探一次：
  // apply 若跑在 dsh-system-prompt 之前，那一刻是 undefined，于是静默跳过、此后永不重试 ——
  // 表现就是「有时注入、有时整段提示词里没有」。对照 dsh-adg-ptc 的 skill-inject：它用
  // `export const inject = ['systemPrompt']` 等依赖；我们是 host 插件、又不该要求每个 profile
  // 都有 systemPrompt（没有它工具也照用），所以用 ctx.inject 惰性等，服务一到就注册。
  if (cfg.prompt) {
    ctx.effect(() => {
      let fiber
      try {
        fiber = ctx.inject(['systemPrompt'], (childCtx) => {
          const prompt = childCtx.systemPrompt
          if (!prompt || typeof prompt.section !== 'function') return
          // 注册挂在 childCtx 上，随 fiber 一起拆；这里不再单独拆 section。
          prompt.section({ name: 'dk:index', order: 11500, text: guidanceFor(server.binary) })
        })
      } catch { /* 没有注入能力时，工具照样可用，只是少一句提示 */ }
      return () => { try { if (fiber && typeof fiber.dispose === 'function') fiber.dispose() } catch { /* 已拆 */ } }
    }, 'dsh-dk: prompt section')
  }
}
