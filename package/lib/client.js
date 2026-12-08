window.__ModuleLoader__.load({
	id: "dsh-dk",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;

		//#region locales
		const en = {
			title: "dk repository index",
			summary: "Configure the dk binary, repository root, system prompt, and call timeout.",
			description: "Where dk runs from and how the index tools behave. Leave binary and root blank to auto-detect; the rest control the system prompt and per-call timeout.",
			binary: "dk binary path",
			binaryHint: "Full path to the dk executable. Leave blank to auto-detect: this repo's target/release or target/debug/dk, then the npm-installed vendor/dk, then PATH.",
			root: "Repository root",
			rootHint: "Leave blank to follow the session directory and walk up to the nearest .dk/. Set it to pin one repository.",
			prompt: "Inject system prompt",
			promptHint: "Append the dk usage guidance (dk_map / dk_put / dk -C) to the system prompt.",
			callTimeoutMs: "Call timeout (ms)",
			callTimeoutMsHint: "How long a single dk tool call may run before it fails.",
			save: "Save",
			saving: "Saving\u2026",
			discard: "Discard",
			loading: "Loading configuration\u2026",
			unavailable: "This plugin is not loaded right now, so it cannot be configured.",
			readOnly: "These settings are read-only in this deployment.",
			saveFailed: "The deployment did not accept these values; they were left for you to correct.",
			saved: "Saved",
			invalidNumber: "Enter a positive whole number.",
			overridden: "Overridden",
			nav: "dk repository index",
			binarySectionTitle: "dk binary",
			binarySectionDesc: "The seven index tools run through a live dk process. If the binary is missing or cannot run, download the release that matches this plugin (routed through your system proxy).",
			binaryRefresh: "Re-check",
			binaryChecking: "Checking\u2026",
			binaryPath: "Path",
			binaryVersion: "Version",
			binarySource: "Source",
			binaryStateAvailable: "Available",
			binaryStateMissing: "Missing",
			binaryStateNotExecutable: "Not executable",
			binarySourceConfig: "plugin config",
			binarySourceTargetRelease: "source build (target/release)",
			binarySourceTargetDebug: "source build (target/debug)",
			binarySourceVendor: "bundled download (vendor)",
			binarySourcePath: "system PATH",
			binaryDownload: "Download dk binary",
			binaryDownloading: "Downloading\u2026",
			binaryViaProxy: "via system proxy",
			binaryViaDirect: "direct",
			binaryDownloadHint: "Downloads the matching dk release from GitHub into the plugin's vendor/ folder, verifies its SHA-256, and points the plugin at it.",
			binaryDownloaded: "Downloaded and configured.",
			binaryUnavailableHint: "Without a working binary the seven index tools will fail. Download it, or set an absolute binary path below.",
			binaryProbeFailed: "Could not read the binary status.",
			binaryRetry: "Retry",
			binaryErrorTitle: "Download failed",
			binaryDownloadFailed: "Download failed",
			binaryRemedyLabel: "What you can do:",
			binaryCopyCmd: "Copy command",
			binaryCopied: "Copied",
			binaryManualTitle: "Manual download (fallback)",
			binaryManualRelease: "Open the official release page",
			binaryManualPlace: "Unzip and place it here:",
			binaryManualRefreshHint: "Placed it yourself? Click \u201cRe-check\u201d above.",
			updateChecking: "Checking for updates\u2026",
			updateCurrent: "Up to date (v{v})",
			updateBinaryOutdated: "The binary is v{current}, older than the plugin\u2019s v{pkg}.",
			updateBinaryButton: "Update to v{v}",
			updateBinaryAhead: "The binary is v{current}, ahead of the plugin\u2019s v{pkg} (source build or pre-release).",
			updatePluginAvailable: "New dsh-dk release: v{latest} (you have v{pkg})",
			updatePluginHow: "Update dsh-dk in the plugin manager, then reopen this page.",
			updatePluginPage: "See the v{latest} release",
			updateCheckFailed: "Could not check for a newer release, so only the plugin\u2019s v{pkg} was compared: {reason}.",
			updateCheckUnavailable: "Could not check for updates \u2014 click \u201cRe-check\u201d to try again.",
			updateFailNotPublished: "dsh-dk is not published on npm yet",
			updateFailHttp: "the registry answered HTTP {status}",
			updateFailProxyAuth: "the system proxy needs credentials (HTTP 407)",
			updateFailNetwork: "cannot reach the registry (offline or blocked)",
			updateFailBadResponse: "the registry returned an unreadable version"
		};
		const zh = {
			title: "dk 仓库索引",
			summary: "配置 dk 二进制、仓库根、系统提示词与调用超时。",
			description: "决定 dk 从哪里运行、索引工具怎么表现。binary 与 root 留空即自动探测；其余控制系统提示词与单次调用超时。",
			binary: "dk 二进制路径",
			binaryHint: "dk 可执行文件的完整路径。留空则依次找本仓库 target/release 或 target/debug/dk、npm 安装的 vendor/dk，再走 PATH。",
			root: "仓库根目录",
			rootHint: "留空则跟随会话目录：先按全局映射（~/.dk）做仓库根最长前缀匹配，再向上找 .git；填死则固定只索引那一个仓库。",
			prompt: "注入系统提示词",
			promptHint: "把 dk 的使用说明（dk_map / dk_put / dk -C）追加进系统提示词。",
			callTimeoutMs: "单次调用超时（毫秒）",
			callTimeoutMsHint: "单次 dk 工具调用允许运行多久，超时报错。",
			save: "保存",
			saving: "保存中\u2026",
			discard: "放弃修改",
			loading: "正在加载配置\u2026",
			unavailable: "该插件当前未加载，暂时无法配置。",
			readOnly: "本部署的设置为只读。",
			saveFailed: "本部署没有接受这些值，已保留供你修改。",
			saved: "已保存",
			invalidNumber: "请填一个正整数。",
			overridden: "已覆盖",
			nav: "dk 仓库索引",
			binarySectionTitle: "dk 二进制",
			binarySectionDesc: "七个索引工具都靠一个常驻的 dk 进程运行。若二进制缺失或跑不起来，就在下面下载与本插件配套的版本（经系统代理）。",
			binaryRefresh: "重新检测",
			binaryChecking: "检测中\u2026",
			binaryPath: "路径",
			binaryVersion: "版本",
			binarySource: "来源",
			binaryStateAvailable: "可用",
			binaryStateMissing: "缺失",
			binaryStateNotExecutable: "不可执行",
			binarySourceConfig: "插件配置",
			binarySourceTargetRelease: "源码构建（target/release）",
			binarySourceTargetDebug: "源码构建（target/debug）",
			binarySourceVendor: "随包下载（vendor）",
			binarySourcePath: "系统 PATH",
			binaryDownload: "下载 dk 二进制",
			binaryDownloading: "下载中\u2026",
			binaryViaProxy: "经系统代理",
			binaryViaDirect: "直连",
			binaryDownloadHint: "从 GitHub 下载与本插件配套的 dk 版本到插件的 vendor/ 目录，校验 SHA-256，并把插件指向它。",
			binaryDownloaded: "已下载并配置完成。",
			binaryUnavailableHint: "没有可用的二进制，七个索引工具都会失败。请下载，或在下面填一个绝对的二进制路径。",
			binaryProbeFailed: "读取二进制状态失败。",
			binaryRetry: "重试",
			binaryErrorTitle: "下载失败",
			binaryDownloadFailed: "下载失败",
			binaryRemedyLabel: "可以这样处理：",
			binaryCopyCmd: "复制命令",
			binaryCopied: "已复制",
			binaryManualTitle: "手动下载（备用）",
			binaryManualRelease: "打开官方 Release 页面",
			binaryManualPlace: "解压后放到这里：",
			binaryManualRefreshHint: "已自己放好？点上方的「重新检测」。",
			updateChecking: "检查更新中\u2026",
			updateCurrent: "已是最新（v{v}）",
			updateBinaryOutdated: "二进制是 v{current}，落后于插件的 v{pkg}。",
			updateBinaryButton: "更新到 v{v}",
			updateBinaryAhead: "二进制是 v{current}，高于插件的 v{pkg}（自建或预发布）。",
			updatePluginAvailable: "插件有新版本 v{latest}（当前 v{pkg}）",
			updatePluginHow: "在插件管理器里更新 dsh-dk，再重开本页。",
			updatePluginPage: "看 v{latest} 的发布页",
			updateCheckFailed: "没查到最新版本，只能与插件版本 v{pkg} 比较：{reason}。",
			updateCheckUnavailable: "暂时没能检查更新，点「重新检测」重试。",
			updateFailNotPublished: "dsh-dk 还没发布到 npm",
			updateFailHttp: "registry 返回 HTTP {status}",
			updateFailProxyAuth: "系统代理需要认证（HTTP 407）",
			updateFailNetwork: "连不上 registry（离线或被拦截）",
			updateFailBadResponse: "registry 回的版本号读不懂"
		};
		//#endregion

		//#region fields
		const FIELDS = [
			{ key: "binary", kind: "text" },
			{ key: "root", kind: "text" },
			{ key: "prompt", kind: "bool" },
			{ key: "callTimeoutMs", kind: "number" }
		];
		function norm(v, kind) {
			if (kind === "bool") return v === true || v === "true";
			if (kind === "number") {
				if (v === undefined || v === null || v === "") return "";
				return String(v);
			}
			return v === undefined || v === null ? "" : String(v);
		}
		function same(a, b, kind) {
			return norm(a, kind) === norm(b, kind);
		}
		//#endregion

		const NS = "dsh-dk";
		const inject = ["slots", "locale", "configForms"];
		const BINARY_ROUTE = "/api/dsh-dk/binary";
		const INSTALL_ROUTE = "/api/dsh-dk/binary/install";
		const PROGRESS_ROUTE = "/api/dsh-dk/binary/progress";
		const UPDATE_ROUTE = "/api/dsh-dk/binary/update";

		const styles = {
			root: { display: "flex", flexDirection: "column", gap: "10px" },
			head: { display: "flex", flexDirection: "column", gap: "4px" },
			title: { fontSize: "13px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" },
			desc: { fontSize: "12px", lineHeight: "1.5", color: "var(--dsw-alias-label-tertiary)" },
			grid: { display: "flex", flexDirection: "column", gap: "12px" },
			field: { display: "flex", flexDirection: "column", gap: "4px" },
			labelRow: { display: "flex", alignItems: "center", gap: "6px" },
			label: { fontSize: "12px", fontWeight: 500, color: "var(--dsw-alias-label-secondary)" },
			badge: {
				fontSize: "10px",
				padding: "1px 6px",
				borderRadius: "999px",
				color: "var(--dsw-alias-state-business-primary)",
				border: "1px solid var(--dsw-alias-state-business-primary)"
			},
			hint: { fontSize: "11px", lineHeight: "1.5", color: "var(--dsw-alias-label-dimmed)" },
			input: {
				boxSizing: "border-box",
				width: "100%",
				padding: "6px 9px",
				fontSize: "12px",
				fontFamily: "var(--dsw-font-family)",
				color: "var(--dsw-alias-label-primary)",
				background: "var(--dsw-alias-bg-layer-2)",
				border: "1px solid var(--dsw-alias-border-l4)",
				borderRadius: "var(--dsw-radius-md)",
				outline: "none"
			},
			checkRow: { display: "flex", alignItems: "center", gap: "8px" },
			footer: { display: "flex", alignItems: "center", gap: "10px" },
			btn: {
				fontSize: "12px",
				padding: "5px 14px",
				borderRadius: "var(--dsw-radius-md)",
				border: "1px solid transparent",
				cursor: "pointer"
			},
			primary: {
				color: "var(--dsw-alias-label-primary-foreground)",
				background: "var(--dsw-alias-state-business-primary)"
			},
			ghost: {
				color: "var(--dsw-alias-label-secondary)",
				background: "transparent",
				border: "1px solid var(--dsw-alias-border-l4)"
			},
			note: { fontSize: "11px", color: "var(--dsw-alias-label-dimmed)" },
			err: { fontSize: "11px", color: "var(--dsw-alias-state-error-primary)" },
			ok: { fontSize: "11px", color: "var(--dsw-alias-state-success-primary)" },
			card: { display: "flex", flexDirection: "column", gap: "10px", padding: "12px", border: "1px solid var(--dsw-alias-border-l4)", borderRadius: "var(--dsw-radius-md)", background: "var(--dsw-alias-bg-layer-2)" },
			cardHead: { display: "flex", alignItems: "center", gap: "8px" },
			cardTitle: { fontSize: "12px", fontWeight: 600, color: "var(--dsw-alias-label-primary)" },
			pill: { fontSize: "11px", padding: "1px 8px", borderRadius: "999px", border: "1px solid transparent" },
			pillOk: { color: "var(--dsw-alias-state-success-primary)", borderColor: "var(--dsw-alias-state-success-primary)" },
			pillWarn: { color: "var(--dsw-alias-state-warning-primary)", borderColor: "var(--dsw-alias-state-warning-primary)" },
			pillBad: { color: "var(--dsw-alias-state-error-primary)", borderColor: "var(--dsw-alias-state-error-primary)" },
			kv: { display: "flex", flexDirection: "column", gap: "2px" },
			kvKey: { fontSize: "11px", color: "var(--dsw-alias-label-tertiary)" },
			kvVal: { fontSize: "12px", color: "var(--dsw-alias-label-primary)", wordBreak: "break-all" },
			actions: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }
		};
		const listStyle = { margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", lineHeight: "1.5", color: "var(--dsw-alias-label-secondary)" };
		const linkStyle = { color: "var(--dsw-alias-state-business-primary)" };

		function ConfigCard(props) {
			const t = props.t || ((k) => k);
			const cfg = props.cfg;
			const headless = !!props.headless;
			if (props.view === "summary") return t("summary");

			const [snap, setSnap] = React.useState(() => cfg.getSnapshot());
			React.useEffect(() => {
				return cfg.subscribe(() => setSnap(cfg.getSnapshot()));
			}, [cfg]);
			const [edits, setEdits] = React.useState({});
			const [busy, setBusy] = React.useState(false);
			const [error, setError] = React.useState(null);
			const [saved, setSaved] = React.useState(false);

			if (snap.status === "loading") return h("div", { style: styles.note }, t("loading"));
			if (snap.status !== "ready") return h("div", { style: styles.note }, t("unavailable"));

			const value = snap.value || {};
			const disabled = !snap.writable || busy;
			const getv = (f) => (Object.prototype.hasOwnProperty.call(edits, f.key) ? edits[f.key] : norm(value[f.key], f.kind));

			function setField(key, v) {
				setSaved(false);
				setError(null);
				setEdits((prev) => {
					const next = Object.assign({}, prev);
					next[key] = v;
					return next;
				});
			}

			const dirty = FIELDS.some((f) => {
				if (!Object.prototype.hasOwnProperty.call(edits, f.key)) return false;
				return !same(edits[f.key], value[f.key], f.kind);
			});

			async function save() {
				const ops = [];
				for (const f of FIELDS) {
					if (!Object.prototype.hasOwnProperty.call(edits, f.key)) continue;
					const raw = edits[f.key];
					if (same(raw, value[f.key], f.kind)) continue;
					let out = raw;
					if (f.kind === "number") {
						const n = Number(String(raw).trim());
						if (!Number.isFinite(n) || n <= 0) {
							setError(t("invalidNumber"));
							return;
						}
						out = Math.floor(n);
					}
					if (f.kind === "text" && String(raw).trim() === "") {
						ops.push({ op: "unset", path: [f.key] });
					} else {
						ops.push({ op: "set", path: [f.key], value: out });
					}
				}
				if (ops.length === 0) {
					setEdits({});
					return;
				}
				setBusy(true);
				setError(null);
				try {
					const ok = await cfg.mutate(ops, snap.revision);
					if (ok) {
						setEdits({});
						setSaved(true);
					} else {
						setError(t("saveFailed"));
					}
				} catch (err) {
					setError((err && err.message) || t("saveFailed"));
				} finally {
					setBusy(false);
				}
			}

			const isOverridden = (f) => {
				const user = snap.user;
				return !!(user && Object.prototype.hasOwnProperty.call(user, f.key) && user[f.key] !== undefined);
			};

			const fields = FIELDS.map((f) => {
				const label = t(f.key);
				const hint = t(f.key + "Hint");
				if (f.kind === "bool") {
					return h(
						"div",
						{ key: f.key, style: styles.field },
						h(
							"div",
							{ style: styles.checkRow },
							h("input", {
								id: NS + "-" + f.key,
								type: "checkbox",
								checked: !!getv(f),
								disabled,
								onChange: (e) => setField(f.key, e.target.checked)
							}),
							h("label", { htmlFor: NS + "-" + f.key, style: styles.label }, label),
							isOverridden(f) ? h("span", { style: styles.badge }, t("overridden")) : null
						),
						h("div", { style: styles.hint }, hint)
					);
				}
				return h(
					"div",
					{ key: f.key, style: styles.field },
					h(
						"div",
						{ style: styles.labelRow },
						h("label", { htmlFor: NS + "-" + f.key, style: styles.label }, label),
						isOverridden(f) ? h("span", { style: styles.badge }, t("overridden")) : null
					),
					h("input", {
						id: NS + "-" + f.key,
						type: f.kind === "number" ? "number" : "text",
						value: getv(f),
						disabled,
						spellCheck: false,
						autoComplete: "off",
						placeholder: f.kind === "text" ? t(f.key + "Hint") : "",
						onChange: (e) => setField(f.key, e.target.value),
						style: styles.input
					}),
					h("div", { style: styles.hint }, hint)
				);
			});

			return h(
				"div",
				{ style: styles.root },
				headless ? null : h(
					"div",
					{ style: styles.head },
					h("div", { style: styles.title }, t("title")),
					h("div", { style: styles.desc }, t("description"))
				),
				h("div", { style: styles.grid }, fields),
				h(
					"div",
					{ style: styles.footer },
					h(
						"button",
						{
							type: "button",
							disabled: disabled || !dirty,
							onClick: save,
							style: Object.assign({}, styles.btn, styles.primary, disabled || !dirty ? { opacity: 0.5, cursor: "default" } : {})
						},
						busy ? t("saving") : t("save")
					),
					h(
						"button",
						{
							type: "button",
							disabled: disabled || !dirty,
							onClick: () => {
								setEdits({});
								setError(null);
								setSaved(false);
							},
							style: Object.assign({}, styles.btn, styles.ghost, disabled || !dirty ? { opacity: 0.5, cursor: "default" } : {})
						},
						t("discard")
					),
					!snap.writable ? h("span", { style: styles.note }, t("readOnly")) : null,
					error ? h("span", { style: styles.err }, error) : null,
					!error && saved ? h("span", { style: styles.ok }, t("saved")) : null
				)
			);
		}

		function statePillStyle(state) {
			if (state === "available") return Object.assign({}, styles.pill, styles.pillOk);
			if (state === "missing") return Object.assign({}, styles.pill, styles.pillWarn);
			return Object.assign({}, styles.pill, styles.pillBad);
		}
		function stateLabel(t, state) {
			if (state === "available") return t("binaryStateAvailable");
			if (state === "missing") return t("binaryStateMissing");
			return t("binaryStateNotExecutable");
		}
		function sourceLabel(t, source) {
			const map = { config: "binarySourceConfig", targetRelease: "binarySourceTargetRelease", targetDebug: "binarySourceTargetDebug", vendor: "binarySourceVendor", path: "binarySourcePath" };
			return map[source] ? t(map[source]) : String(source || "");
		}
		function formatBytes(n) {
			const v = Number(n) || 0;
			if (v < 1024) return v + " B";
			if (v < 1024 * 1024) return (v / 1024).toFixed(1) + " KB";
			return (v / (1024 * 1024)).toFixed(1) + " MB";
		}

		// 文案里的版本号用 {pkg} / {current} / {latest} 占位：拼字符串会把词序写死在中英各一份里。
		function fill(template, vars) {
			const values = vars || {};
			return String(template === undefined || template === null ? "" : template).replace(/\{(\w+)\}/g, function (whole, key) {
				return values[key] === undefined || values[key] === null ? whole : String(values[key]);
			});
		}

		// 服务端只回错误码与 HTTP 状态（它是给多处消费者看的），句子归这里：否则英文界面会嵌一句中文。
		const FAIL_REASON = {
			PACKAGE_NOT_FOUND: "updateFailNotPublished",
			HTTP_FORBIDDEN: "updateFailHttp",
			RATE_LIMITED: "updateFailHttp",
			SERVER_ERROR: "updateFailHttp",
			HTTP_ERROR: "updateFailHttp",
			PROXY_AUTH_REQUIRED: "updateFailProxyAuth",
			NETWORK_UNREACHABLE: "updateFailNetwork",
			UNREACHABLE: "updateFailNetwork",
			BAD_RESPONSE: "updateFailBadResponse",
		};
		function reasonOf(t, error) {
			const err = error || {};
			const key = FAIL_REASON[err.code];
			if (!key) return String(err.code || "");
			return fill(t(key), { status: err.status === null || err.status === undefined ? "?" : err.status });
		}

		// 更新行：每个状态只说一次——能用插件自己修的（二进制落后）给按钮，修不了的（插件落后）给去处。
		// 与组件状态无关的纯渲染，单独成函数：逐状态可测，组件里也不用堆一屏三元。
		function updateLines(props) {
			const t = props.t || ((k) => k);
			const h = props.h;
			const update = props.update || {};
			const release = props.release || {};
			const out = [];
			if (update.status === "checking") out.push(h("div", { key: "checking", style: styles.hint }, t("updateChecking")));
			// 整条请求失败也得说话：沉默会让人以为这张卡片压根没有更新检查。
			if (update.status === "failed") out.push(h("div", { key: "unavailable", style: styles.hint }, t("updateCheckUnavailable")));
			const upd = update.status === "ready" ? update.value || {} : null;
			if (!upd || !upd.pkg) return out;
			if (upd.pluginState === "outdated") {
				out.push(h("div", { key: "plugin", style: styles.field },
					h("div", { style: styles.kvVal }, fill(t("updatePluginAvailable"), { latest: upd.latest, pkg: upd.pkg })),
					h("div", { style: styles.hint },
						fill(t("updatePluginHow")),
						upd.latestUrl || release.pageUrl ? " \u00b7 " : null,
						// 指向「新版本」的发布页，不是当前版本的 tag 页。
						upd.latestUrl || release.pageUrl
							? h("a", { href: upd.latestUrl || release.pageUrl, target: "_blank", rel: "noreferrer", style: linkStyle }, fill(t("updatePluginPage"), { latest: upd.latest }))
							: null)));
			}
			if (props.available && upd.binaryState === "outdated") {
				out.push(h("div", { key: "binary", style: styles.actions },
					h("span", { style: styles.hint }, fill(t("updateBinaryOutdated"), { current: upd.current, pkg: upd.pkg })),
					h("button", {
						type: "button",
						disabled: !!props.busy,
						style: Object.assign({}, styles.btn, styles.ghost, props.busy ? { opacity: 0.5, cursor: "default" } : {}),
						onClick: props.onInstall
					}, fill(t("updateBinaryButton"), { v: upd.pkg }))));
			} else if (props.available && upd.binaryState === "ahead") {
				out.push(h("div", { key: "ahead", style: styles.hint }, fill(t("updateBinaryAhead"), { current: upd.current, pkg: upd.pkg })));
			} else if (props.available && upd.binaryState === "current" && upd.pluginState === "current") {
				out.push(h("div", { key: "current", style: styles.ok }, fill(t("updateCurrent"), { v: upd.pkg })));
			}
			if (upd.error) {
				out.push(h("div", { key: "error", style: styles.hint }, fill(t("updateCheckFailed"), { reason: reasonOf(t, upd.error), pkg: upd.pkg })));
			}
			return out;
		}

		function CopyButton(props) {
			const t = props.t || ((k) => k);
			const [done, setDone] = React.useState(false);
			function copy() {
				const text = props.text || "";
				try {
					if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
						navigator.clipboard.writeText(text).then(function () { setDone(true); }, function () {});
					}
				} catch (e) { /* 忽略复制失败 */ }
			}
			return h("button", { type: "button", style: Object.assign({}, styles.btn, styles.ghost), onClick: copy }, done ? t("binaryCopied") : t("binaryCopyCmd"));
		}

		// 渲染结构化失败里的替代方案：url 给链接，path 给路径，command 给命令 + 复制按钮，其余给文字。
		function RemedyList(props) {
			const t = props.t || ((k) => k);
			const list = props.remedies || [];
			if (!list.length) return null;
			const items = list.map(function (r, i) {
				if (r && r.url) {
					return h("li", { key: i }, h("a", { href: r.url, target: "_blank", rel: "noreferrer", style: linkStyle }, r.label || r.url));
				}
				if (r && r.path) {
					return h("li", { key: i }, h("span", null, (r.label || "") + "："), h("code", { style: styles.kvVal }, String(r.path)));
				}
				if (r && r.command) {
					return h("li", { key: i }, h("span", null, r.label || ""), h("div", { style: { display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", marginTop: "2px" } }, h("code", { style: styles.kvVal }, String(r.command)), h(CopyButton, { t: t, text: r.command })));
				}
				return h("li", { key: i }, (r && r.label) || String(r));
			});
			return h("div", { style: styles.field },
				h("div", { style: styles.hint }, t("binaryRemedyLabel")),
				h("ul", { style: listStyle }, items));
		}

		// 缺失/不可用时的常驻「手动下载」块：官方 Release 链接 + vendor 放置路径 + 重新检测提示。
		function ManualBlock(props) {
			const t = props.t || ((k) => k);
			const release = props.release || {};
			const manual = props.manual || {};
			const items = [];
			if (release.pageUrl) {
				items.push(h("li", { key: "r" },
					h("a", { href: release.pageUrl, target: "_blank", rel: "noreferrer", style: linkStyle }, t("binaryManualRelease")),
					release.assetName ? h("span", { style: styles.hint }, "  " + release.assetName) : null));
			}
			if (manual.binaryPath) {
				items.push(h("li", { key: "p" }, h("span", null, t("binaryManualPlace")), h("code", { style: styles.kvVal }, String(manual.binaryPath))));
			}
			items.push(h("li", { key: "ref" }, t("binaryManualRefreshHint")));
			return h("div", { style: styles.field },
				h("div", { style: styles.cardTitle }, t("binaryManualTitle")),
				h("ul", { style: listStyle }, items));
		}

		function BinaryPanel(props) {
			const t = props.t || ((k) => k);
			const cfg = props.cfg;
			const [state, setState] = React.useState({ status: "loading" });
			const [busy, setBusy] = React.useState(false);
			const [message, setMessage] = React.useState("");
			const [error, setError] = React.useState(null);
			const [progress, setProgress] = React.useState({ running: false });
			const pollRef = React.useRef(null);

			const load = React.useCallback(() => {
				let alive = true;
				setState({ status: "loading" });
				fetch(BINARY_ROUTE, { headers: { accept: "application/json" } })
					.then((r) => r.json())
					.then((payload) => { if (alive) setState({ status: "ready", value: payload }); })
					.catch((e) => { if (alive) setState({ status: "failed", error: String((e && e.message) || e) }); });
				return () => { alive = false; };
			}, []);
			React.useEffect(() => load(), [load]);

			// 更新检查另起一条：进设置页就自动问一次（服务端缓存 10 分钟），慢也不拖住上面那张卡。
			// 两轴：二进制落后于插件（点一下就换掉，插件自己能做）/ 插件有新发布（只能去升级插件）。
			const [update, setUpdate] = React.useState({ status: "idle" });
			const checkUpdate = React.useCallback((force) => {
				let alive = true;
				setUpdate({ status: "checking" });
				fetch(UPDATE_ROUTE + (force ? "?force=1" : ""), { headers: { accept: "application/json" } })
					.then((r) => r.json())
					.then((payload) => {
						if (!alive) return;
						setUpdate(payload && payload.update ? { status: "ready", value: payload.update } : { status: "failed" });
					})
					.catch(() => { if (alive) setUpdate({ status: "failed" }); });
				return () => { alive = false; };
			}, []);
			React.useEffect(() => checkUpdate(false), [checkUpdate]);

			function stopPolling() {
				if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; }
			}
			function startPolling() {
				stopPolling();
				pollRef.current = setInterval(() => {
					fetch(PROGRESS_ROUTE, { headers: { accept: "application/json" } })
						.then((r) => r.json())
						.then((payload) => { if (payload && payload.progress) setProgress(payload.progress); })
						.catch(() => {});
				}, 500);
			}
			React.useEffect(() => function () { stopPolling(); }, []);

			function persist(value) {
				try {
					if (!cfg || !value) return;
					const snap = cfg.getSnapshot();
					if (snap && snap.status === "ready" && snap.writable) {
						cfg.mutate([{ op: "set", path: ["binary"], value: value }], snap.revision).catch(() => {});
					}
				} catch (e) { /* 写回失败不阻断下载结果展示 */ }
			}
			function install() {
				setBusy(true); setError(null); setMessage("");
				setProgress({ running: true, stage: "connecting", via: null, downloaded: 0, total: 0 });
				startPolling();
				fetch(INSTALL_ROUTE, { method: "POST", headers: { accept: "application/json" } })
					.then((r) => r.json().then((p) => ({ ok: r.ok, payload: p })))
					.then((out) => {
						const p = out.payload || {};
						if (out.ok) {
							setState({ status: "ready", value: p });
							setMessage(t("binaryDownloaded"));
							if (p && p.update) setUpdate({ status: "ready", value: p.update });
							if (p && p.installed && p.installed.path) persist(p.installed.path);
						} else {
							const err = (p && p.error) || {};
							setError({ code: err.code || "UNKNOWN", message: err.message || t("binaryDownloadFailed"), remedies: err.remedies || [] });
						}
					})
					.catch((e) => setError({ code: "UNKNOWN", message: String((e && e.message) || e), remedies: [] }))
					.finally(() => { stopPolling(); setBusy(false); });
			}

			const head = h("div", { style: styles.cardHead },
				h("span", { style: styles.cardTitle }, t("binarySectionTitle")),
				state.status === "ready" && state.value && state.value.status
					? h("span", { style: statePillStyle(state.value.status.state) }, stateLabel(t, state.value.status.state))
					: null);
			if (state.status === "loading") {
				return h("div", { style: styles.card }, head, h("div", { style: styles.note }, t("binaryChecking")));
			}
			if (state.status === "failed") {
				return h("div", { style: styles.card }, head,
					h("div", { style: styles.err }, t("binaryProbeFailed") + (state.error ? " (" + state.error + ")" : "")),
					h("div", { style: styles.actions }, h("button", { type: "button", style: Object.assign({}, styles.btn, styles.ghost), onClick: load }, t("binaryRetry"))));
			}
			const info = state.value || {};
			const st = info.status || { state: "missing" };
			const release = info.release || {};
			const manual = info.manual || {};
			const available = st.state === "available";
			const rows = [
				st.path ? h("div", { key: "p", style: styles.kv }, h("span", { style: styles.kvKey }, t("binaryPath")), h("code", { style: styles.kvVal }, String(st.path))) : null,
				st.version ? h("div", { key: "v", style: styles.kv }, h("span", { style: styles.kvKey }, t("binaryVersion")), h("span", { style: styles.kvVal }, String(st.version))) : null,
				st.source ? h("div", { key: "s", style: styles.kv }, h("span", { style: styles.kvKey }, t("binarySource")), h("span", { style: styles.kvVal }, sourceLabel(t, st.source))) : null
			];
			const updateRows = updateLines({ t: t, h: h, update: update, available: available, release: release, busy: busy, onInstall: install });
			const viaLabel = progress.via === "proxy" ? t("binaryViaProxy") : progress.via === "direct" ? t("binaryViaDirect") : "";
			const bytes = progress.total ? formatBytes(progress.downloaded) + " / " + formatBytes(progress.total) : (progress.downloaded ? formatBytes(progress.downloaded) : "");
			const progressLine = busy ? h("div", { style: styles.note }, t("binaryDownloading") + (viaLabel ? "（" + viaLabel + "，较慢）" : "") + (bytes ? "  " + bytes : "")) : null;
			return h("div", { style: styles.card }, head,
				h("div", { style: styles.hint }, t("binarySectionDesc")),
				h("div", { style: styles.grid }, rows),
				available ? null : h("div", { style: styles.err }, t("binaryUnavailableHint")),
				updateRows.length ? h("div", { style: styles.grid }, updateRows) : null,
				h("div", { style: styles.actions },
					available ? null : h("button", { type: "button", disabled: busy, style: Object.assign({}, styles.btn, styles.primary, busy ? { opacity: 0.5, cursor: "default" } : {}), onClick: install }, busy ? t("binaryDownloading") : t("binaryDownload")),
					h("button", { type: "button", disabled: busy, style: Object.assign({}, styles.btn, styles.ghost, busy ? { opacity: 0.5 } : {}), onClick: () => { load(); checkUpdate(true); } }, t("binaryRefresh"))),
				progressLine,
				error ? h("div", { style: styles.field },
					h("div", { style: styles.err }, t("binaryErrorTitle") + "：" + error.message + (error.code ? "（" + error.code + "）" : "")),
					h(RemedyList, { t: t, remedies: error.remedies })) : null,
				!error && message ? h("div", { style: styles.ok }, message) : null,
				available ? null : h(ManualBlock, { t: t, release: release, manual: manual }));
		}

		function DkSettingsPage(props) {
			const t = props.t || ((k) => k);
			const cfg = props.cfg;
			return h("div", { style: { display: "flex", flexDirection: "column", gap: "16px", maxWidth: "760px" } },
				h("div", { style: styles.head },
					h("div", { style: styles.title }, t("title")),
					h("div", { style: styles.desc }, t("description"))),
				h(BinaryPanel, { t: t, cfg: cfg }),
				cfg ? h(ConfigCard, { t: t, cfg: cfg, headless: true }) : null);
		}

		function DkIcon(props) {
			const size = (props && props.size) || 20;
			return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
				h("rect", { x: 4, y: 3, width: 16, height: 18, rx: 2 }),
				h("path", { d: "M8 8h8M8 12h8M8 16h5" }));
		}

		function apply(ctx) {
			const t = ctx.locale.bind(NS);
			ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-dk: client dictionaries");
			const cfg = ctx.configForms.get(NS);
			// 1) The bundle's component row: turns the row title into a button that
			// opens a dedicated configuration page (view: "page").
			ctx.effect(
				() =>
					ctx.slots.inject("plugins.row.config", () =>
						ctx.slots.register(
							{
								name: "plugins.row.config",
								key: NS + "#" + NS,
								locale: NS,
								inject: () => ({ cfg })
							},
							ConfigCard
						)
					),
				"dsh-dk: row config page"
			);
			// 2) An inline configuration section on the bundle's own page, shown once
			// the Host serves this plugin's settings namespace.
			ctx.effect(
				() =>
					ctx.configForms.whileServed([NS], () =>
						ctx.slots.inject("plugins.bundle.config", () =>
							ctx.slots.register(
								{
									name: "plugins.bundle.config",
									key: NS,
									locale: NS,
									inject: () => ({ cfg })
								},
								ConfigCard
							)
						)
					),
				"dsh-dk: bundle config section"
			);
			// 3) A dedicated page under 「更多 → 设置」: binary status + one-click download,
			//    plus the same config fields inline. id = NS so nav and page share one identity.
			const settingsPage = (p) => h(DkSettingsPage, Object.assign({ t: t, cfg: cfg }, p));
			ctx.effect(
				() =>
					ctx.slots.inject("settings.section", () =>
						ctx.slots.register(
							{
								name: "settings.section",
								id: NS,
								order: 120,
								locale: NS,
								label: () => t("nav"),
								inject: () => ({ cfg })
							},
							settingsPage
						)
					),
				"dsh-dk: settings section"
			);
			ctx.effect(
				() =>
					ctx.slots.inject("settings.section.icon", () =>
						ctx.slots.register({ name: "settings.section.icon", id: NS }, DkIcon)
					),
				"dsh-dk: settings section icon"
			);
			void t;
		}

		exports.NS = NS;
		exports.apply = apply;
		exports.inject = inject;
		exports.updateLines = updateLines;
		return module.exports;
	}
});
