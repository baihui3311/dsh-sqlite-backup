// dsh-sqlite-backup 浏览器面板（功能稿 v3 §14）：五视图（扫描勾选/新建任务/任务与历史/恢复/设置）。
// 单文件手写，无前端构建链；React 只从宿主平台模块表 require（不自带副本）。
// 数据链路：同源相对路径 sqlite-backup/api/<op> → glue 同源路由 → 既有 19 工具（候选 C）。
// 视觉：全部宿主 --dsw-alias-* CSS 变量带兜底；恢复用面板内显式确认对话框；
// 定时绑定/改绑/解绑不做面板直绑——深链预填提示词引导回会话（软探测降级为文字指引）。
window.__ModuleLoader__.load({
	id: "dsh-sqlite-backup",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const React = require("react");
		const h = React.createElement;
		const useState = React.useState;
		const useEffect = React.useEffect;
		const useRef = React.useRef;
		const useCallback = React.useCallback;
		const NS = "sqlite-backup";
		const PANEL_ID = "sqlite-backup";
		const inject = ["slots", "locale"];

		// ---------- locale（内联，M10 同款） ----------
		const zh = { panel: "SQLite 备份", scan: "扫描结果", newtask: "新建任务", tasks: "任务与历史", restore: "恢复", settings: "设置" };
		const en = { panel: "SQLite Backup", scan: "Scan", newtask: "New Task", tasks: "Tasks & History", restore: "Restore", settings: "Settings" };

		// ---------- 视觉 token（宿主变量 + 兜底；界面稿色值仅作兜底参考） ----------
		const C = {
			text: "var(--dsw-alias-label-primary, #0f1115)",
			sub: "var(--dsw-alias-label-secondary, #4b5563)",
			caption: "var(--dsw-alias-label-caption, #6b7280)",
			faint: "var(--dsw-alias-label-tertiary, #9ca3af)",
			bg: "var(--dsw-alias-bg-layer-1, #f5f6f7)",
			layer2: "var(--dsw-alias-bg-layer-2, #fafbfc)",
			card: "var(--dsw-alias-bg-layer-3, #ffffff)",
			border: "var(--dsw-alias-border-l2, rgba(15,17,21,.10))",
			borderStrong: "var(--dsw-alias-border-l3, rgba(15,17,21,.18))",
			primary: "var(--dsw-alias-state-business-primary, #4176e6)",
			onPrimary: "var(--dsw-alias-label-primary-foreground, #ffffff)",
			danger: "var(--dsw-alias-state-error-primary, #d64545)",
			warn: "var(--dsw-alias-state-warn-label, #b45309)",
			warnBg: "var(--dsw-alias-state-warn-tertiary, #fdf3e3)",
			ok: "var(--dsw-alias-state-success-primary, #1a7f4b)",
			okBg: "var(--dsw-alias-state-success-secondary, #e5f4ec)",
			hover: "var(--dsw-alias-interactive-bg-hover, rgba(15,17,21,.05))"
		};
		const MONO = "ui-monospace, SFMono-Regular, Consolas, 'Courier New', monospace";
		const S = {
			page: { height: "100%", boxSizing: "border-box", overflow: "auto", background: C.bg, color: C.text, font: "13px/1.6 -apple-system, 'Segoe UI', 'Microsoft YaHei', sans-serif" },
			inner: { maxWidth: 1080, margin: "0 auto", padding: "16px 20px 48px" },
			head: { display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", marginBottom: 14 },
			h1: { fontSize: 17, fontWeight: 600, margin: 0 },
			tabs: { display: "flex", gap: 4, flexWrap: "wrap" },
			tab: (on) => ({ padding: "5px 12px", borderRadius: 8, border: "1px solid " + (on ? C.borderStrong : "transparent"), background: on ? C.card : "transparent", color: on ? C.text : C.sub, cursor: "pointer", fontSize: 13 }),
			card: { background: C.card, border: "1px solid " + C.border, borderRadius: 12, padding: "14px 16px", marginBottom: 12 },
			row: { display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" },
			btn: (kind) => ({
				padding: "5px 14px", borderRadius: 8, cursor: "pointer", fontSize: 13, lineHeight: 1.6,
				border: "1px solid " + (kind === "primary" ? "transparent" : C.borderStrong),
				background: kind === "primary" ? C.primary : kind === "danger" ? C.danger : C.card,
				color: kind === "primary" || kind === "danger" ? C.onPrimary : C.text
			}),
			input: { padding: "5px 10px", borderRadius: 8, border: "1px solid " + C.borderStrong, background: C.card, color: C.text, fontSize: 13, boxSizing: "border-box" },
			label: { display: "block", fontSize: 12, color: C.caption, marginBottom: 3 },
			th: { textAlign: "left", padding: "6px 10px", fontSize: 12, color: C.caption, borderBottom: "1px solid " + C.border, whiteSpace: "nowrap", fontWeight: 500 },
			td: { padding: "6px 10px", borderBottom: "1px solid " + C.border, verticalAlign: "middle" },
			mono: { fontFamily: MONO, fontSize: 12 },
			badge: (tone) => ({
				display: "inline-block", padding: "1px 8px", borderRadius: 999, fontSize: 11, whiteSpace: "nowrap",
				color: tone === "ok" ? C.ok : tone === "danger" ? C.danger : tone === "warn" ? C.warn : tone === "info" ? C.primary : C.caption,
				background: tone === "ok" ? C.okBg : tone === "warn" ? C.warnBg : C.hover
			}),
			muted: { color: C.caption, fontSize: 12 },
			err: { background: C.card, border: "1px solid " + C.danger, borderRadius: 12, padding: "12px 16px", marginBottom: 12, color: C.danger },
			warnCard: { background: C.warnBg, border: "1px solid " + C.warn, borderRadius: 12, padding: "10px 14px", marginBottom: 12, color: C.warn, fontSize: 12 },
			modalMask: { position: "fixed", inset: 0, background: "rgba(15,17,21,.45)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000, padding: 16 },
			modal: { background: C.card, color: C.text, borderRadius: 14, border: "1px solid " + C.border, padding: "18px 20px", maxWidth: 640, width: "100%", maxHeight: "85vh", overflow: "auto", boxSizing: "border-box" },
			drawer: { position: "fixed", top: 0, right: 0, bottom: 0, width: 380, maxWidth: "92vw", background: C.card, borderLeft: "1px solid " + C.border, boxShadow: "-8px 0 24px rgba(15,17,21,.12)", zIndex: 900, overflow: "auto", padding: "16px 18px", boxSizing: "border-box", color: C.text },
			progressTrack: { height: 6, borderRadius: 3, background: C.hover, overflow: "hidden", flex: 1, minWidth: 120 },
			progressBar: (pct) => ({ height: "100%", width: pct + "%", background: C.primary, transition: "width .4s" })
		};

		// ---------- API 封装（同源相对路径 + capability token 双通道：header 或 HttpOnly cookie） ----------
		// v0.3.3：页面加载即请求 auth 端点建立 cookie 通道（宿主注入失效时令牌仍可送达）；
		// header 通道保留（window.__SQLITE_BACKUP_TOKEN__ 存在时照旧回传），服务端双通道任一命中即可。
		// v0.3.4 热安装时序加固（真机复现）：市场装插件后宿主热加载窗口内（实测 0~6s）auth 可能 404/405
		// （路由未注册）、API 可能 404/405/宿主层 401（非 JSON）/glue invalid_token（cookie 未及建立）/
		// 200+tool_error（MCP stdio 连接中）——均为瞬态。启动窗口（60s）内按指数退避重试（0.5s 起步、
		// 上限 8s），期间调用方处于加载态不闪错误卡；窗口耗尽才按原语义抛错。
		// 窗口时长可经 window.__SQLITE_BACKUP_BOOT_WINDOW__ 覆盖（测试 seam；宿主运行期不设置）。
		const BOOT_WINDOW_MS = Number(window.__SQLITE_BACKUP_BOOT_WINDOW__) || 60000;
		const bootTime = Date.now();
		const bootSleep = (ms) => new Promise((r) => setTimeout(r, ms));
		const TRANSIENT_CODES = ["http_404", "http_405", "invalid_token", "http_401", "tool_error", "backend_unavailable"];
		const inBootWindow = () => Date.now() - bootTime < BOOT_WINDOW_MS;
		let authReady = (async () => {
			for (let attempt = 0; ; attempt++) {
				try {
					const r = await fetch("sqlite-backup/auth", { cache: "no-store" });
					if (r.ok) return;
					if (![404, 405, 401, 403].includes(r.status)) return;
				} catch (e) { /* 网络瞬断同样走重试窗口 */ }
				if (!inBootWindow()) return;
				await bootSleep(Math.min(8000, 500 * 2 ** attempt));
			}
		})();
		async function api(op, args) {
			try { await authReady; } catch { /* auth 失败不阻塞——header 通道或既有 cookie 仍可命中 */ }
			let attempt = 0;
			for (;;) {
				let resp;
				try {
					const token = window.__SQLITE_BACKUP_TOKEN__ || "";
					const opts = {
						method: "POST", cache: "no-store",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(args || {})
					};
					if (token) opts.headers["x-sqlite-backup-token"] = token;
					// W-3：fetch 兜底超时（65s，略大于宿主 60s 工具超时），避免请求永久悬挂占用轮询
					if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") opts.signal = AbortSignal.timeout(65000);
					resp = await fetch("sqlite-backup/api/" + op, opts);
				} catch (e) {
					if (inBootWindow()) { await bootSleep(Math.min(8000, 500 * 2 ** attempt++)); if (inBootWindow()) continue; }
					const err = new Error("后端不可用：无法连接宿主同源路由（" + String((e && e.message) || e) + "）");
					err.code = "backend_unavailable";
					throw err;
				}
				const j = await resp.json().catch(() => null);
				if (resp.status === 200 && j && j.ok !== false) return j;
				const e = (j && j.error) || {};
				const code = e.code || "http_" + resp.status;
				let message = e.message || (resp.status === 401
					? "capability token 缺失或不符（已尝试 cookie 通道仍被拒：请刷新页面重建凭据；若仍失败请检查插件版本与宿主重启状态）"
					: resp.status === 403 ? "跨源请求被拒绝" : "请求失败 HTTP " + resp.status);
				// 热装/初始化窗口内的瞬态失败 → 退避重试；窗口耗尽保留末次错误语义抛出
				if (TRANSIENT_CODES.includes(code) && inBootWindow()) {
					await bootSleep(Math.min(8000, 500 * 2 ** attempt++));
					if (inBootWindow()) continue;
					message = "插件初始化中（宿主热加载窗口已超时）：" + message;
				}
				const err = new Error(message);
				err.code = code;
				throw err;
			}
		}

		// 轮询助手：返回取消函数；组件卸载时必须取消。
		// W-3：fn 收到 guard 对象——取消后 in-flight 请求返回时先查 guard.stopped 再 setState，防卸载后写状态。
		function poll(fn, isDone, intervalMs, maxTicks) {
			const guard = { stopped: false };
			let ticks = 0;
			const tick = () => {
				if (guard.stopped) return;
				Promise.resolve().then(() => fn(guard)).then((v) => {
					if (guard.stopped) return;
					ticks++;
					if (isDone(v) || ticks >= (maxTicks || 300)) return;
					setTimeout(tick, intervalMs);
				}).catch(() => { if (!guard.stopped) setTimeout(tick, intervalMs * 2); });
			};
			setTimeout(tick, intervalMs);
			return () => { guard.stopped = true; };
		}

		// ---------- 通用小组件 ----------
		function Btn(props) {
			return h("button", { style: Object.assign({}, S.btn(props.kind), props.style || {}), disabled: props.disabled, onClick: props.onClick, title: props.title }, props.children);
		}
		function Badge(props) { return h("span", { style: S.badge(props.tone) }, props.children); }
		function ErrorCard(props) {
			return h("div", { style: S.err }, h("div", { style: { fontWeight: 600, marginBottom: 4 } }, "出错了"), h("div", null, String(props.error && props.error.message || props.error)), props.onRetry ? h("div", { style: { marginTop: 8 } }, h(Btn, { onClick: props.onRetry }, "重试")) : null);
		}
		function Empty(props) { return h("div", { style: { textAlign: "center", padding: "28px 0", color: C.faint } }, props.children || "暂无数据"); }
		function Field(props) {
			return h("div", { style: { marginBottom: 10, minWidth: props.wide ? "100%" : 180, flex: props.wide ? "1 1 100%" : "0 1 auto" } },
				h("label", { style: S.label }, props.label), props.children);
		}
		function TextInput(props) {
			return h("input", { style: Object.assign({}, S.input, { width: props.width || 220 }, props.style || {}), value: props.value, placeholder: props.placeholder, type: props.type || "text", onChange: (e) => props.onChange(e.target.value) });
		}
		function Select(props) {
			return h("select", { style: Object.assign({}, S.input, { width: props.width || 160 }), value: props.value, onChange: (e) => props.onChange(e.target.value) },
				props.options.map((o) => h("option", { key: o[0], value: o[0] }, o[1])));
		}
		function Modal(props) {
			return h("div", { style: S.modalMask, onClick: (e) => { if (e.target === e.currentTarget && props.onClose) props.onClose(); } },
				h("div", { style: S.modal, role: "dialog", "aria-modal": true },
					h("div", { style: { fontSize: 15, fontWeight: 600, marginBottom: 12 } }, props.title),
					props.children,
					h("div", { style: Object.assign({}, S.row, { justifyContent: "flex-end", marginTop: 16 }) }, props.footer)));
		}
		function Pager(props) {
			const pages = Math.max(1, Math.ceil((props.total || 0) / props.pageSize));
			return h("div", { style: Object.assign({}, S.row, { justifyContent: "flex-end", marginTop: 8 }) },
				h("span", { style: S.muted }, "共 " + (props.total || 0) + " 条 · 第 " + props.page + "/" + pages + " 页"),
				h(Btn, { disabled: props.page <= 1, onClick: () => props.onPage(props.page - 1) }, "上一页"),
				h(Btn, { disabled: props.page >= pages, onClick: () => props.onPage(props.page + 1) }, "下一页"));
		}
		function fmtSize(n) {
			n = Number(n) || 0;
			if (n < 1024) return n + " B";
			if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
			if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB";
			return (n / 1073741824).toFixed(2) + " GB";
		}
		const DB_STATUS = { ok: ["ok", "ok"], encrypted: ["加密", "danger"], corrupt: ["损坏", "danger"], missing: ["丢失", "warn"] };
		function DbStatusBadge(props) { const m = DB_STATUS[props.status] || [props.status, ""]; return h(Badge, { tone: m[1] }, m[0]); }
		const RUN_STATUS = { completed: ["成功", "ok"], partial: ["部分成功", "warn"], failed: ["失败", "danger"], running: ["运行中", "info"], interrupted: ["已中断", "warn"] };
		function RunStatusBadge(props) { const m = RUN_STATUS[props.status] || [props.status, ""]; return h(Badge, { tone: m[1] }, m[0]); }
		const PHASE_LABEL = { queued: "排队", copy: "一致性复制", verify: "校验", compress: "gzip 压缩", place: "落位", done: "完成", failed: "失败", safety: "留底", stage: "暂存", swap: "替换" };

		// ---------- 深链桥（软探测，缺失降级文字指引；§14.9 第 7 条） ----------
		function makeBridge(ctx) {
			return function openSession(prompt) {
				try {
					const layout = ctx.get("layout");
					if (layout && typeof layout.selectPanel === "function") layout.selectPanel(null);
				} catch (e) { /* 降级 */ }
				try {
					const ws = ctx.get("uiWorkspace");
					if (ws && typeof ws.startSession === "function") {
						ws.startSession(undefined, { prompt: prompt, clearPreviousDraft: true });
						return true;
					}
				} catch (e) { /* 降级 */ }
				return false;
			};
		}
		// 深链失败时的文字指引对话框（可复制提示词）
		function GuideModal(props) {
			const ref = useRef(null);
			const copy = () => {
				try { navigator.clipboard.writeText(props.prompt); } catch (e) { /* ignore */ }
				if (ref.current) { ref.current.focus(); ref.current.select(); }
			};
			return h(Modal, {
				title: "请回到会话完成此操作", onClose: props.onClose,
				footer: [h(Btn, { key: "c", onClick: copy }, "复制提示词"), h(Btn, { key: "x", kind: "primary", onClick: props.onClose }, "知道了")]
			},
				h("p", { style: { color: C.sub, marginTop: 0 } }, "当前宿主未提供会话跳转桥（或跳转失败）。请切换到会话视图，把下面的提示词粘贴发送："),
				h("textarea", { ref: ref, readOnly: true, value: props.prompt, style: Object.assign({}, S.input, { width: "100%", height: 140, fontFamily: MONO, fontSize: 12, resize: "vertical" }) }));
		}

		// ================= P1 扫描与勾选 =================
		function ScanView(props) {
			const [rows, setRows] = useState([]);
			const [total, setTotal] = useState(0);
			const [page, setPage] = useState(1);
			const [query, setQuery] = useState("");
			const [status, setStatus] = useState("");
			const [scan, setScan] = useState(null);
			const [scanId, setScanId] = useState(null);
			const [stopping, setStopping] = useState(false);
			const [rootsEmpty, setRootsEmpty] = useState(false);
			const [info, setInfo] = useState(null);
			const [err, setErr] = useState(null);
			const [loading, setLoading] = useState(false);
			const cancelRef = useRef(null);
			const PAGE_SIZE = 20;
			const load = useCallback((p, q, st) => {
				setLoading(true);
				const args = { page: p || page, page_size: PAGE_SIZE };
				const qq = q === undefined ? query : q;
				const ss = st === undefined ? status : st;
				if (qq) args.query = qq;
				if (ss) args.status = ss;
				api("list_databases", args).then((r) => { setRows(r.items || []); setTotal(r.total || 0); setErr(null); })
					.catch(setErr).finally(() => setLoading(false));
			}, [page, query, status]);
			useEffect(() => { load(page); }, [page, status]);
			// v3.1 §15.3：挂载拉 scan_config，roots 为空显示软提示（不阻断扫描，D5 默认全盘语义不变）
			useEffect(() => {
				api("scan_config", { action: "get" }).then((r) => setRootsEmpty(((r.config && r.config.roots) || []).length === 0)).catch(() => { });
			}, []);
			useEffect(() => () => { if (cancelRef.current) cancelRef.current(); }, []);
			const startScan = (mode) => {
				setErr(null);
				api("scan_start", { mode }).then((r) => {
					setScanId(r.scan_id);
					setStopping(false);
					setScan({ status: "running", progress: {} });
					if (cancelRef.current) cancelRef.current();
					cancelRef.current = poll((g) => api("scan_status", { scan_id: r.scan_id }).then((s) => {
						if (g.stopped) return s;
						setScan(s);
						if (s.status !== "running") { setStopping(false); load(1); setPage(1); }
						return s;
					}), (s) => s.status !== "running", 1000, 600);
				}).catch(setErr);
			};
			// v3.1 §15.1：显式 scan_cancel 才取消（页面关闭/断连不取消，R5 语义保持）；
			// stopping 防重入，轮询至 canceled 终态后恢复按钮。
			const cancelScan = () => {
				if (!scanId || stopping) return;
				setStopping(true);
				api("scan_cancel", { scan_id: scanId }).catch((e) => { setStopping(false); setErr(e); });
			};
			const toggle = (id) => {
				const has = props.selected.includes(id);
				props.setSelected(has ? props.selected.filter((x) => x !== id) : props.selected.concat([id]));
			};
			const openInfo = (id) => api("database_info", { db_id: id }).then(setInfo).catch(setErr);
			const running = scan && scan.status === "running";
			const prog = (scan && scan.progress) || {};
			return h("div", null,
				rootsEmpty ? h("div", { style: { background: C.hover, border: "1px solid " + C.border, borderRadius: 12, padding: "10px 14px", marginBottom: 12, color: C.sub, fontSize: 12, display: "flex", alignItems: "center", gap: 10 } },
					h("span", { style: { flex: 1 } }, "扫描前请先在设置中设置扫描路径（当前默认=全部本地固定盘）"),
					h(Btn, { onClick: () => props.goto("settings") }, "去设置 →")) : null,
				h("div", { style: S.card },
					h("div", { style: S.row },
						h(Btn, { kind: "primary", disabled: running, onClick: () => startScan("incremental") }, "增量扫描"),
						h(Btn, { disabled: running, onClick: () => startScan("full") }, "全量扫描"),
						h(Btn, { disabled: !running || stopping, onClick: cancelScan, title: running ? "协作式取消：已入库部分结果保留" : "仅扫描进行中可取消" }, stopping ? "停止中…" : "结束扫描"),
						h("span", { style: S.muted }, "缓存共 " + total + " 个数据库"),
						running ? h("div", { style: S.progressTrack }, h("div", { style: S.progressBar(Math.min(95, ((prog.files_checked || 0) % 100) + 5)) })) : null),
					scan ? h("div", { style: Object.assign({}, S.muted, { marginTop: 8 }) },
						scan.status === "canceled"
							? "已取消 · 部分结果保留（目录 " + (prog.dirs_visited || 0) + " / 文件 " + (prog.files_checked || 0) + " / 候选 " + (prog.candidates_found || 0) + "）"
							: "状态 " + scan.status + " · 目录 " + (prog.dirs_visited || 0) + " · 文件 " + (prog.files_checked || 0) + " · 候选 " + (prog.candidates_found || 0),
						scan.summary ? (scan.status === "canceled"
							? " · 新增 " + scan.summary.new + " / 变更 " + scan.summary.changed + "（部分统计，未标丢失）"
							: " · 新增 " + scan.summary.new + " / 变更 " + scan.summary.changed + " / 丢失 " + scan.summary.missing) : "",
						scan.error ? " · 错误：" + JSON.stringify(scan.error) : "") : null),
				err ? h(ErrorCard, { error: err, onRetry: () => load(page) }) : null,
				h("div", { style: S.card },
					h("div", { style: Object.assign({}, S.row, { marginBottom: 10 }) },
						h(TextInput, { value: query, placeholder: "路径/名称关键词", width: 240, onChange: setQuery }),
						h(Btn, { onClick: () => { setPage(1); load(1, query); } }, "筛选"),
						h(Select, { value: status, width: 130, onChange: (v) => { setStatus(v); setPage(1); }, options: [["", "全部状态"], ["ok", "ok"], ["encrypted", "加密"], ["corrupt", "损坏"], ["missing", "丢失"]] }),
						h("span", { style: { flex: 1 } }),
						h("span", { style: S.muted }, "已勾选 " + props.selected.length + " 个"),
						h(Btn, { kind: "primary", disabled: props.selected.length === 0, onClick: () => props.goto("newtask", { db_ids: props.selected }) }, "建任务 →")),
					h("div", { style: { overflowX: "auto" } },
						h("table", { style: { width: "100%", borderCollapse: "collapse" } },
							h("thead", null, h("tr", null,
								h("th", { style: S.th }, ""), h("th", { style: S.th }, "名称"), h("th", { style: S.th }, "路径"),
								h("th", { style: S.th }, "大小"), h("th", { style: S.th }, "状态"), h("th", { style: S.th }, "WAL"),
								h("th", { style: S.th }, "任务引用"), h("th", { style: S.th }, ""))),
							h("tbody", null, rows.map((r) => {
								const selectable = r.status === "ok";
								return h("tr", { key: r.db_id, style: selectable ? null : { opacity: .55 } },
									h("td", { style: S.td }, h("input", {
										type: "checkbox", disabled: !selectable, checked: props.selected.includes(r.db_id),
										title: selectable ? "勾选加入备份任务" : "状态 " + r.status + "，不可备份（D6）",
										onChange: () => toggle(r.db_id)
									})),
									h("td", { style: S.td }, r.name),
									h("td", { style: Object.assign({}, S.td, S.mono, { maxWidth: 320, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), title: r.path }, r.path),
									h("td", { style: Object.assign({}, S.td, { whiteSpace: "nowrap" }) }, fmtSize(r.size)),
									h("td", { style: S.td }, h(DbStatusBadge, { status: r.status })),
									h("td", { style: S.td }, r.has_wal ? h(Badge, { tone: "info" }, "WAL") : ""),
									h("td", { style: S.td }, r.in_tasks || 0),
									h("td", { style: S.td }, h(Btn, { onClick: () => openInfo(r.db_id) }, "详情")));
							})))),
					!loading && rows.length === 0 ? h(Empty, null, "无匹配的数据库；先触发扫描或调整筛选") : null,
					h(Pager, { total, page, pageSize: PAGE_SIZE, onPage: setPage })),
				info ? h("div", { style: S.drawer },
					h("div", { style: Object.assign({}, S.row, { justifyContent: "space-between", marginBottom: 10 }) },
						h("b", null, "数据库详情"), h(Btn, { onClick: () => setInfo(null) }, "关闭")),
					h("div", { style: Object.assign({}, S.mono, { wordBreak: "break-all", marginBottom: 10 }) }, info.path),
					h("div", null, "状态 ", h(DbStatusBadge, { status: info.status }), info.has_wal ? h(Badge, { tone: "info" }, "WAL") : null),
					h("p", { style: S.muted }, "大小 " + fmtSize(info.size) + " · page_size " + (info.page_size || "?") + " · journal " + (info.journal_mode || "?") + (info.encoding ? " · 编码 " + info.encoding : "")),
					info.evidence ? h("div", { style: S.warnCard }, info.evidence) : null,
					info.schema_summary ? h("pre", { style: Object.assign({}, S.mono, { background: C.layer2, padding: 10, borderRadius: 8, overflow: "auto", maxHeight: 260 }) }, typeof info.schema_summary === "string" ? info.schema_summary : JSON.stringify(info.schema_summary, null, 2)) : null,
					h("p", { style: S.muted }, "任务引用：" + ((info.task_refs || []).join(", ") || "无")),
					h("p", { style: S.muted }, "最近备份：" + (info.last_backup ? info.last_backup.created_at + "（" + info.last_backup.verify_status + "）" : "无"))) : null);
		}

		// ================= P2 新建任务 =================
		const TZ_DEFAULT = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai"; } catch (e) { return "Asia/Shanghai"; } })();
		const WEEK_LABEL = ["一", "二", "三", "四", "五", "六", "日"];
		function bindPrompt(taskId, name, schedule) {
			return "请为 SQLite 备份任务 " + taskId + "（" + name + "）绑定宿主定时：按标准流程调用宿主 schedule_create（平铺 title/prompt + 恰一个选择器键，time 为 HH:mm:ss；prompt 用「执行 SQLite 备份任务 " + taskId + "」固定措辞），任务周期定义：" + JSON.stringify(schedule) + "。拿到 ScheduleId 后调用 mcp__sqlite_backup__update_task(task_id=\"" + taskId + "\", host_schedule_id=\"<ScheduleId>\") 回填绑定。";
		}
		function NewTaskView(props) {
			const preset = (props.payload && props.payload.db_ids) || [];
			const [ids, setIds] = useState(preset);
			const [candidates, setCandidates] = useState([]);
			const [name, setName] = useState("");
			const [targetDir, setTargetDir] = useState("");
			const [dirPick, setDirPick] = useState(false);
			const [kind, setKind] = useState("daily");
			const [time, setTime] = useState("02:30");
			const [tz, setTz] = useState(TZ_DEFAULT);
			const [weekdays, setWeekdays] = useState([1]);
			const [every, setEvery] = useState("3600");
			const [cron, setCron] = useState("30 2 * * *");
			const [compression, setCompression] = useState("gzip");
			const [verify, setVerify] = useState("quick");
			const [keepCount, setKeepCount] = useState("30");
			const [enabled, setEnabled] = useState(true);
			const [result, setResult] = useState(null);
			const [err, setErr] = useState(null);
			const [busy, setBusy] = useState(false);
			const [guide, setGuide] = useState(null);
			useEffect(() => { api("list_databases", { status: "ok", page_size: 200 }).then((r) => setCandidates(r.items || [])).catch(setErr); }, []);
			const toggleWd = (d) => setWeekdays(weekdays.includes(d) ? weekdays.filter((x) => x !== d) : weekdays.concat([d]).sort());
			const submit = () => {
				setErr(null); setBusy(true);
				const schedule = { kind };
				if (kind === "daily" || kind === "weekly") { schedule.time = time; schedule.time_zone = tz; }
				if (kind === "weekly") schedule.weekdays = weekdays;
				if (kind === "every") schedule.every_seconds = Number(every);
				if (kind === "cron") { schedule.expression = cron; schedule.time_zone = tz; }
				api("create_task", {
					name, db_ids: ids, target_dir: targetDir, schedule,
					options: { compression, verify },
					retention: { keep_count: Number(keepCount) },
					enabled
				}).then((r) => { setResult(r); props.notify("任务已创建：" + r.task.name); })
					.catch(setErr).finally(() => setBusy(false));
			};
			if (result) {
				const t = result.task;
				const prompt = bindPrompt(t.task_id, t.name, t.schedule);
				return h("div", null,
					h("div", { style: S.card },
						h("div", { style: { fontWeight: 600, marginBottom: 6 } }, "✅ 任务已创建：" + t.name + "（" + t.task_id + "）"),
						h("div", { style: S.muted }, t.schedule_summary + " · 目标目录 " + t.target_dir),
						(result.rejected || []).length ? h("div", { style: S.warnCard }, "被拒绝纳入：" + result.rejected.map((x) => x.db_id + "（" + x.reason + "）").join("；")) : null),
					t.enabled ? h("div", { style: S.warnCard }, "⚠ 定时未绑定：任务定义已保存，但宿主定时义务尚未建立（DSH 不会自动备份）。请去会话完成 schedule_create + update_task 回填。") : null,
					h("div", { style: S.row },
						t.enabled ? h(Btn, { kind: "primary", onClick: () => { if (!props.bridge(prompt)) setGuide(prompt); } }, "去会话绑定定时 →") : null,
						h(Btn, { onClick: () => props.goto("tasks") }, "查看任务列表"),
						h(Btn, { onClick: () => { setResult(null); setIds([]); setName(""); } }, "再建一个")),
					h("details", { style: { marginTop: 12 } },
						h("summary", { style: S.muted }, "host_schedule_request 预览（模型原样传入 schedule_create）"),
						h("pre", { style: Object.assign({}, S.mono, { background: C.layer2, padding: 10, borderRadius: 8, overflow: "auto" }) }, JSON.stringify(result.host_schedule_request, null, 2))),
					guide ? h(GuideModal, { prompt: guide, onClose: () => setGuide(null) }) : null);
			}
			return h("div", null,
				err ? h(ErrorCard, { error: err }) : null,
				h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "1. 选择数据库（已选 " + ids.length + "）"),
					candidates.length === 0 ? h(Empty, null, "无可备份（ok）库；请先到「扫描结果」触发扫描") :
						h("div", { style: { maxHeight: 220, overflow: "auto", border: "1px solid " + C.border, borderRadius: 8 } },
							candidates.map((r) => h("label", { key: r.db_id, style: { display: "flex", gap: 8, alignItems: "center", padding: "5px 10px", borderBottom: "1px solid " + C.border, cursor: "pointer" } },
								h("input", { type: "checkbox", checked: ids.includes(r.db_id), onChange: () => setIds(ids.includes(r.db_id) ? ids.filter((x) => x !== r.db_id) : ids.concat([r.db_id])) }),
								h("span", null, r.name),
								h("span", { style: Object.assign({}, S.mono, { color: C.faint, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }), title: r.path }, r.path),
								h("span", { style: S.muted }, fmtSize(r.size))))),
					h("div", { style: Object.assign({}, S.row, { marginTop: 6 }) }, h(Btn, { onClick: () => props.goto("scan") }, "← 去扫描页勾选更多"))),
				h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "2. 任务定义"),
					h("div", { style: S.row },
						h(Field, { label: "任务名" }, h(TextInput, { value: name, onChange: setName, placeholder: "例如：工作库每日备份" })),
						h(Field, { label: "目标目录（绝对路径；可浏览选择，保留手输兜底）", wide: true },
							h("div", { style: S.row },
								h("div", { style: { flex: 1 } }, h(TextInput, { value: targetDir, onChange: setTargetDir, width: "100%", placeholder: "D:\\Backups\\sqlite" })),
								h(Btn, { onClick: () => setDirPick(true) }, "浏览…"))))),
					h("div", { style: S.row },
						h(Field, { label: "周期" }, h(Select, { value: kind, onChange: setKind, options: [["daily", "每天 daily"], ["weekly", "每周 weekly"], ["every", "每 N 秒 every"], ["cron", "cron 表达式"]] })),
						(kind === "daily" || kind === "weekly") ? h(Field, { label: "时间 HH:mm" }, h(TextInput, { value: time, onChange: setTime, width: 100 })) : null,
						(kind === "daily" || kind === "weekly" || kind === "cron") ? h(Field, { label: "时区（IANA）" }, h(TextInput, { value: tz, onChange: setTz, width: 170 })) : null,
						kind === "every" ? h(Field, { label: "间隔秒数（≥60）" }, h(TextInput, { value: every, onChange: setEvery, width: 110, type: "number" })) : null,
						kind === "cron" ? h(Field, { label: "五字段 Vixie 表达式" }, h(TextInput, { value: cron, onChange: setCron, width: 170 })) : null),
					kind === "weekly" ? h("div", { style: Object.assign({}, S.row, { marginBottom: 10 }) },
						h("span", { style: S.label }, "星期（ISO 周一=1）"),
						WEEK_LABEL.map((w, i) => h(Btn, { key: i, kind: weekdays.includes(i + 1) ? "primary" : undefined, onClick: () => toggleWd(i + 1) }, "周" + w))) : null,
					h("div", { style: S.row },
						h(Field, { label: "压缩（D3 默认 gzip）" }, h(Select, { value: compression, onChange: setCompression, options: [["gzip", "gzip（默认）"], ["none", "不压缩"]] })),
						h(Field, { label: "校验级别" }, h(Select, { value: verify, onChange: setVerify, options: [["quick", "quick（默认）"], ["full", "full"], ["off", "off"]] })),
						h(Field, { label: "保留份数（保底 1 份不可关）" }, h(TextInput, { value: keepCount, onChange: setKeepCount, width: 100, type: "number" })),
						h(Field, { label: "启用" }, h("input", { type: "checkbox", checked: enabled, onChange: (e) => setEnabled(e.target.checked) }))),
					h("div", { style: S.muted }, "调度语义（方案 A）：DSH 关闭期间不备份；启动后只补最近一次错过时点；投递成功 ≠ 备份成功。创建后需去会话绑定宿主定时。"),
					h("div", { style: Object.assign({}, S.row, { marginTop: 12 }) },
						h(Btn, { kind: "primary", disabled: busy || !name || !targetDir || ids.length === 0, onClick: submit }, busy ? "创建中…" : "创建任务")),
					dirPick ? h(DirPicker, { title: "选择备份目标目录", onPick: (p) => { setTargetDir(p); setDirPick(false); }, onClose: () => setDirPick(false) }) : null);
		}

		// ================= P3 任务与历史 =================
		function TasksView(props) {
			const [sub, setSub] = useState("tasks");
			const [tasks, setTasks] = useState([]);
			const [hist, setHist] = useState([]);
			const [histTotal, setHistTotal] = useState(0);
			const [histPage, setHistPage] = useState(1);
			const [histStatus, setHistStatus] = useState("");
			const [backups, setBackups] = useState([]);
			const [bkTotal, setBkTotal] = useState(0);
			const [bkPage, setBkPage] = useState(1);
			const [run, setRun] = useState(null);
			const [err, setErr] = useState(null);
			const [edit, setEdit] = useState(null);
			const [del, setDel] = useState(null);
			const [prune, setPrune] = useState(null);
			const [guide, setGuide] = useState(null);
			const [busy, setBusy] = useState(false);
			const cancelRef = useRef(null);
			// list_history/list_backups 无 page_size 参数，服务端固定每页 50
			const PAGE_SIZE = 50;
			const loadTasks = useCallback(() => api("list_tasks", { include_disabled: true }).then((r) => { setTasks(r.items || []); setErr(null); }).catch(setErr), []);
			const loadHist = useCallback((p, st) => {
				const args = { page: p || histPage };
				if (st === undefined ? histStatus : st) args.status = st === undefined ? histStatus : st;
				return api("list_history", args).then((r) => { setHist(r.items || []); setHistTotal(r.total || 0); }).catch(setErr);
			}, [histPage, histStatus]);
			const loadBackups = useCallback((p) => api("list_backups", { page: p || bkPage, reconcile: true }).then((r) => { setBackups(r.items || []); setBkTotal(r.total || 0); }).catch(setErr), [bkPage]);
			useEffect(() => { loadTasks(); }, []);
			useEffect(() => { if (sub === "history") loadHist(histPage); }, [sub, histPage, histStatus]);
			useEffect(() => { if (sub === "backups") loadBackups(bkPage); }, [sub, bkPage]);
			useEffect(() => () => { if (cancelRef.current) cancelRef.current(); }, []);
			const runNow = (t) => {
				setErr(null);
				api("run_backup_now", { task_id: t.task_id }).then((r) => {
					setRun({ status: "running", items: [], task: t.name });
					if (cancelRef.current) cancelRef.current();
					cancelRef.current = poll((g) => api("run_status", { run_id: r.run_id }).then((s) => {
						if (g.stopped) return s;
						setRun(Object.assign({ task: t.name }, s));
						if (s.status !== "running") { loadTasks(); if (sub === "history") loadHist(); }
						return s;
					}), (s) => s.status !== "running", 1000, 600);
				}).catch(setErr);
			};
			const doVerify = (b) => {
				setBusy(true);
				api("verify_backup", { backup_id: b.backup_id, level: "quick" })
					.then((r) => { props.notify("校验完成：sha256 " + (r.sha256_ok ? "一致" : "不符") + " · integrity " + r.integrity); loadBackups(); })
					.catch(setErr).finally(() => setBusy(false));
			};
			const openPrune = (t) => api("prune_backups", { task_id: t.task_id, dry_run: true }).then((r) => setPrune({ task: t, preview: r })).catch(setErr);
			const execPrune = () => {
				setBusy(true);
				api("prune_backups", { task_id: prune.task.task_id, dry_run: false })
					.then((r) => { props.notify("清理完成：删除 " + ((r.deleted || []).length) + " 份" + (r.kept_min_guard ? "（保底 1 份生效）" : "")); setPrune(null); if (sub === "backups") loadBackups(); })
					.catch(setErr).finally(() => setBusy(false));
			};
			const execDelete = () => {
				setBusy(true);
				api("delete_task", { task_id: del.task_id }).then((r) => {
					setDel(null); loadTasks();
					if (r.host_schedule_id) {
						setGuide("SQLite 备份任务 " + del.task_id + "（" + del.name + "）的定义已删除，但宿主定时 " + r.host_schedule_id + " 仍存在。请调用宿主 schedule_delete 清除该定时义务（需原会话绑定），避免孤儿定时继续投递。");
					} else props.notify("任务已删除（无宿主绑定，无需额外清理）");
				}).catch(setErr).finally(() => setBusy(false));
			};
			const saveEdit = () => {
				setBusy(true);
				const args = { task_id: edit.task_id, name: edit.name, target_dir: edit.target_dir, options: { compression: edit.compression, verify: edit.verify }, retention: { keep_count: Number(edit.keep_count) } };
				if (!edit.bound) {
					args.enabled = edit.enabled;
					if (edit.scheduleJson) {
						try { args.schedule = JSON.parse(edit.scheduleJson); } catch (e) { setErr(new Error("schedule JSON 不合法：" + e.message)); setBusy(false); return; }
					}
				}
				api("update_task", args).then(() => { props.notify("任务已更新"); setEdit(null); loadTasks(); }).catch(setErr).finally(() => setBusy(false));
			};
			const openEdit = (t) => api("task_info", { task_id: t.task_id }).then((r) => {
				const tk = r.task;
				setEdit({
					task_id: tk.task_id, name: tk.name, target_dir: tk.target_dir,
					compression: tk.options.compression || "gzip", verify: tk.options.verify || "quick",
					keep_count: String(tk.retention.keep_count ?? 30), enabled: tk.enabled,
					bound: Boolean(tk.host_schedule_id), host_schedule_id: tk.host_schedule_id,
					scheduleJson: JSON.stringify(tk.schedule), schedule_summary: tk.schedule_summary
				});
			}).catch(setErr);
			const running = run && run.status === "running";
			return h("div", null,
				h("div", { style: S.tabs }, [["tasks", "任务"], ["history", "历史"], ["backups", "备份库存"]].map(([k, label]) =>
					h("button", { key: k, style: S.tab(sub === k), onClick: () => setSub(k) }, label))),
				err ? h(ErrorCard, { error: err, onRetry: loadTasks }) : null,
				run ? h("div", { style: S.card },
					h("div", { style: S.row }, h("b", null, "立即备份 · " + run.task), h(RunStatusBadge, { status: run.status }),
						run.summary ? h("span", { style: S.muted }, "✓" + run.summary.ok_count + " ✗" + run.summary.fail_count) : null,
						!running ? h(Btn, { onClick: () => setRun(null) }, "收起") : null),
					(run.items || []).map((it) => h("div", { key: it.db_id, style: Object.assign({}, S.row, { marginTop: 6 }) },
						h("span", { style: Object.assign({}, S.mono, { minWidth: 120 }) }, it.db_id),
						h(Badge, { tone: it.phase === "done" ? "ok" : it.phase === "failed" ? "danger" : "info" }, PHASE_LABEL[it.phase] || it.phase),
						it.retries ? h("span", { style: S.muted }, "重试 " + it.retries) : null,
						it.error ? h("span", { style: { color: C.danger, fontSize: 12 } }, it.error.message) : null)),
					run.error_brief ? h("div", { style: { color: C.danger, fontSize: 12, marginTop: 6 } }, run.error_brief) : null) : null,
				sub === "tasks" ? h("div", null,
					tasks.length === 0 ? h(Empty, null, "还没有任务；到「新建任务」创建") : tasks.map((t) => h("div", { key: t.task_id, style: S.card },
						h("div", { style: S.row },
							h("b", null, t.name),
							h(Badge, { tone: t.enabled ? "ok" : "" }, t.enabled ? "启用" : "停用"),
							t.enabled && !t.host_schedule_id ? h(Badge, { tone: "warn" }, "⚠ 定时未绑定") : null,
							t.last_run_status ? h(RunStatusBadge, { status: t.last_run_status }) : null,
							h("span", { style: { flex: 1 } }),
							h(Btn, { kind: "primary", disabled: running, onClick: () => runNow(t) }, "立即备份"),
							h(Btn, { onClick: () => openEdit(t) }, "编辑"),
							h(Btn, { onClick: () => openPrune(t) }, "清理"),
							h(Btn, { onClick: () => setDel(t) }, "删除")),
						h("div", { style: S.muted }, t.schedule_summary + " · " + t.db_count + " 个库 · 目标 " + t.target_dir + " · " + t.task_id),
						t.enabled && !t.host_schedule_id ? h("div", { style: Object.assign({}, S.row, { marginTop: 8 }) },
							h("span", { style: { color: C.warn, fontSize: 12 } }, "定时未生效：需宿主 schedule_create + update_task 回填"),
							h(Btn, { onClick: () => api("task_info", { task_id: t.task_id }).then((r) => { const p = bindPrompt(t.task_id, t.name, r.task.schedule); if (!props.bridge(p)) setGuide(p); }).catch(setErr) }, "去会话绑定 →")) : null)),
					h(Btn, { onClick: loadTasks }, "刷新")) : null,
				sub === "history" ? h("div", { style: S.card },
					h("div", { style: Object.assign({}, S.row, { marginBottom: 8 }) },
						h(Select, { value: histStatus, width: 150, onChange: (v) => { setHistStatus(v); setHistPage(1); }, options: [["", "全部状态"], ["completed", "completed"], ["partial", "partial"], ["failed", "failed"], ["interrupted", "interrupted"]] }),
						h(Btn, { onClick: () => loadHist() }, "刷新")),
					h("div", { style: { overflowX: "auto" } }, h("table", { style: { width: "100%", borderCollapse: "collapse" } },
						h("thead", null, h("tr", null, ["开始时间", "任务", "触发", "状态", "✓/✗", "失败摘要"].map((x) => h("th", { key: x, style: S.th }, x)))),
						h("tbody", null, hist.map((r) => h("tr", { key: r.run_id },
							h("td", { style: Object.assign({}, S.td, { whiteSpace: "nowrap" }) }, r.started_at),
							h("td", { style: S.td }, r.task_name || "（临时）"),
							h("td", { style: S.td }, r.trigger),
							h("td", { style: S.td }, h(RunStatusBadge, { status: r.status })),
							h("td", { style: S.td }, r.ok_count + "/" + r.fail_count),
							h("td", { style: Object.assign({}, S.td, { color: C.danger, fontSize: 12, maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), title: r.error_brief || "" }, r.error_brief || "")))))),
					hist.length === 0 ? h(Empty, null, "无历史记录") : null,
					h(Pager, { total: histTotal, page: histPage, pageSize: PAGE_SIZE, onPage: setHistPage })) : null,
				sub === "backups" ? h("div", { style: S.card },
					h("div", { style: Object.assign({}, S.row, { marginBottom: 8 }) }, h(Btn, { onClick: () => loadBackups() }, "刷新（核对磁盘）")),
					h("div", { style: { overflowX: "auto" } }, h("table", { style: { width: "100%", borderCollapse: "collapse" } },
						h("thead", null, h("tr", null, ["创建时间", "文件", "大小", "压缩", "sha256", "校验", "磁盘", ""].map((x, i) => h("th", { key: i, style: S.th }, x)))),
						h("tbody", null, backups.map((b) => h("tr", { key: b.backup_id, style: b.exists_on_disk === false ? { opacity: .55 } : null },
							h("td", { style: Object.assign({}, S.td, { whiteSpace: "nowrap" }) }, b.created_at),
							h("td", { style: Object.assign({}, S.td, S.mono, { maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), title: b.file_path }, b.file_path),
							h("td", { style: Object.assign({}, S.td, { whiteSpace: "nowrap" }) }, fmtSize(b.size)),
							h("td", { style: S.td }, b.compressed),
							h("td", { style: Object.assign({}, S.td, S.mono), title: b.sha256 }, String(b.sha256 || "").slice(0, 12)),
							h("td", { style: S.td }, h(Badge, { tone: b.verify_status === "quick_ok" || b.verify_status === "full_ok" ? "ok" : "warn" }, b.verify_status)),
							h("td", { style: S.td }, b.exists_on_disk === false ? h(Badge, { tone: "danger" }, "缺失") : h(Badge, { tone: "ok" }, "在")),
							h("td", { style: Object.assign({}, S.td, { whiteSpace: "nowrap" }) },
								h(Btn, { disabled: busy || b.exists_on_disk === false, onClick: () => doVerify(b) }, "校验"), " ",
								h(Btn, { disabled: b.exists_on_disk === false, onClick: () => props.goto("restore", { backup_id: b.backup_id }) }, "恢复"))))))),
					backups.length === 0 ? h(Empty, null, "暂无备份文件") : null,
					h(Pager, { total: bkTotal, page: bkPage, pageSize: PAGE_SIZE, onPage: setBkPage })) : null,
				edit ? h(Modal, {
					title: "编辑任务 · " + edit.task_id, onClose: () => setEdit(null),
					footer: [h(Btn, { key: "x", onClick: () => setEdit(null) }, "取消"), h(Btn, { key: "s", kind: "primary", disabled: busy, onClick: saveEdit }, "保存")]
				},
					h("div", { style: S.row },
						h(Field, { label: "任务名" }, h(TextInput, { value: edit.name, onChange: (v) => setEdit(Object.assign({}, edit, { name: v })) })),
						h(Field, { label: "目标目录", wide: true }, h(TextInput, { value: edit.target_dir, width: "100%", onChange: (v) => setEdit(Object.assign({}, edit, { target_dir: v })) }))),
					h("div", { style: S.row },
						h(Field, { label: "压缩" }, h(Select, { value: edit.compression, onChange: (v) => setEdit(Object.assign({}, edit, { compression: v })), options: [["gzip", "gzip"], ["none", "none"]] })),
						h(Field, { label: "校验" }, h(Select, { value: edit.verify, onChange: (v) => setEdit(Object.assign({}, edit, { verify: v })), options: [["quick", "quick"], ["full", "full"], ["off", "off"]] })),
						h(Field, { label: "保留份数" }, h(TextInput, { value: edit.keep_count, width: 90, type: "number", onChange: (v) => setEdit(Object.assign({}, edit, { keep_count: v })) }))),
					edit.bound ? h("div", null,
						h("div", { style: S.warnCard }, "该任务已绑定宿主定时（" + edit.host_schedule_id + "）。改周期/启停涉及宿主 schedule_update/delete，须回会话完成（面板不直绑）。"),
						h(Btn, { onClick: () => { const p = "SQLite 备份任务 " + edit.task_id + " 需要变更定时（当前定义：" + edit.schedule_summary + "，宿主绑定 " + edit.host_schedule_id + "）。请先调用 mcp__sqlite_backup__task_info 获取定义，与我确认新周期后按标准流程完成宿主 schedule_update（或停用 schedule_delete），并用 mcp__sqlite_backup__update_task 同步任务定义与绑定。"; if (!props.bridge(p)) setGuide(p); } }, "去会话改周期/启停 →"))
						: h("div", null,
							h(Field, { label: "周期定义 JSON（未绑定，可直接改）", wide: true }, h("textarea", { style: Object.assign({}, S.input, { width: "100%", height: 64, fontFamily: MONO, fontSize: 12 }), value: edit.scheduleJson, onChange: (e) => setEdit(Object.assign({}, edit, { scheduleJson: e.target.value })) })),
							h("label", { style: S.row }, h("input", { type: "checkbox", checked: edit.enabled, onChange: (e) => setEdit(Object.assign({}, edit, { enabled: e.target.checked })) }), "启用"))) : null,
				del ? h(Modal, {
					title: "删除任务 · " + del.name, onClose: () => setDel(null),
					footer: [h(Btn, { key: "x", onClick: () => setDel(null) }, "取消"), h(Btn, { key: "d", kind: "danger", disabled: busy, onClick: execDelete }, "确认删除任务定义")]
				},
					h("p", { style: { marginTop: 0 } }, "只删除任务定义，不删历史与备份文件。"),
					del.host_schedule_id ? h("div", { style: S.warnCard }, "⚠ 该任务已绑定宿主定时 " + del.host_schedule_id + "。删除定义后宿主定时仍存在，会继续投递——删除后请按指引去会话 schedule_delete，防止孤儿定时。") : null) : null,
				prune ? h(Modal, {
					title: "保留清理预览 · " + prune.task.name, onClose: () => setPrune(null),
					footer: [h(Btn, { key: "x", onClick: () => setPrune(null) }, "取消"), h(Btn, { key: "p", kind: "danger", disabled: busy || (prune.preview.candidates || []).length === 0, onClick: execPrune }, "确认删除 " + (prune.preview.candidates || []).length + " 份")]
				},
					h("p", { style: { marginTop: 0, color: C.sub } }, "dry-run 预览：只删登记且校验成功的文件，保底至少留最新 1 份成功备份" + (prune.preview.kept_min_guard ? "（本次保底已生效）" : "") + "。"),
					(prune.preview.candidates || []).length === 0 ? h(Empty, null, "没有可清理的备份") :
						h("div", { style: { maxHeight: 240, overflow: "auto" } }, prune.preview.candidates.map((c) => h("div", { key: c.backup_id, style: { padding: "4px 0", borderBottom: "1px solid " + C.border } },
							h("div", { style: Object.assign({}, S.mono, { wordBreak: "break-all" }) }, c.file_path), h("div", { style: S.muted }, c.reason)))) ) : null,
				guide ? h(GuideModal, { prompt: guide, onClose: () => setGuide(null) }) : null);
		}

		// ================= P4 恢复（两段式 + 面板内显式确认对话框） =================
		const RESTORE_PHASES = ["verify", "safety", "stage", "swap", "done"];
		function RestoreView(props) {
			const [backups, setBackups] = useState([]);
			const [sel, setSel] = useState((props.payload && props.payload.backup_id) || "");
			const [mode, setMode] = useState("original");
			const [target, setTarget] = useState("");
			const [plan, setPlan] = useState(null);
			const [confirm, setConfirm] = useState(false);
			const [exec, setExec] = useState(null);
			const [err, setErr] = useState(null);
			const [busy, setBusy] = useState(false);
			const [guide, setGuide] = useState(null);
			const [left, setLeft] = useState(null);
			const cancelRef = useRef(null);
			useEffect(() => { api("list_backups", { reconcile: true }).then((r) => setBackups((r.items || []).filter((b) => b.exists_on_disk !== false))).catch(setErr); }, []);
			useEffect(() => () => { if (cancelRef.current) cancelRef.current(); }, []);
			// token TTL 倒计时（10 分钟，服务端权威；面板仅展示）
			useEffect(() => {
				if (!plan) { setLeft(null); return; }
				const expires = new Date(String(plan.expires_at).replace(" ", "T")).getTime();
				const t = setInterval(() => {
					const ms = expires - Date.now();
					setLeft(ms > 0 ? Math.ceil(ms / 1000) : 0);
				}, 1000);
				return () => clearInterval(t);
			}, [plan]);
			const targetArg = mode === "original" ? "original" : target;
			const makePlan = () => {
				setErr(null); setBusy(true); setPlan(null); setExec(null);
				api("restore_backup", { backup_id: sel, target: targetArg })
					.then((r) => setPlan(r)).catch(setErr).finally(() => setBusy(false));
			};
			const execute = () => {
				setConfirm(false); setErr(null); setBusy(true);
				api("restore_backup", { backup_id: sel, target: targetArg, confirm_token: plan.confirm_token })
					.then((r) => {
						setPlan(null);
						setExec({ status: "running", phase: "verify" });
						if (cancelRef.current) cancelRef.current();
						cancelRef.current = poll((g) => api("restore_status", { restore_id: r.restore_id }).then((s) => {
							if (g.stopped) return s;
							setExec(s);
							return s;
						}), (s) => s.status !== "running", 1000, 600);
					})
					.catch((e) => { setErr(e); setPlan(null); }).finally(() => setBusy(false));
			};
			const planOk = plan && plan.plan && plan.plan.backup_verify && plan.plan.backup_verify.sha256_ok && plan.plan.backup_verify.integrity === "ok";
			const p = plan && plan.plan;
			const planRows = (pp) => h("div", null,
				h("p", { style: { margin: "4px 0" } }, "源备份校验：sha256 ", h(Badge, { tone: pp.backup_verify.sha256_ok ? "ok" : "danger" }, pp.backup_verify.sha256_ok ? "一致" : "不符"),
					" · integrity ", h(Badge, { tone: pp.backup_verify.integrity === "ok" ? "ok" : "danger" }, pp.backup_verify.integrity)),
				(pp.backup_verify.errors || []).length ? h("div", { style: S.warnCard }, pp.backup_verify.errors.slice(0, 5).join("；")) : null,
				h("p", { style: { margin: "4px 0" } }, "目标路径：", h("span", { style: S.mono }, pp.target_path)),
				h("p", { style: { margin: "4px 0" } }, "目标现状：", pp.target_exists ? "已存在（将覆盖）" : "不存在（新建）",
					pp.target_in_use ? h(Badge, { tone: "danger" }, "⚠ 检测到占用") : null),
				pp.target_snapshot ? h("p", { style: S.muted }, "目标快照：size=" + pp.target_snapshot.size + " · mtime_ns=" + pp.target_snapshot.mtime_ns + "（快照变化将拒绝执行）") : null,
				h("p", { style: { margin: "4px 0" } }, "留底位置：", h("span", { style: S.mono }, pp.safety_copy_path || "无（目标原不存在，无需留底）")),
				pp.will_replace_wal_shm ? h("p", { style: S.muted }, "将一并替换目标 -wal/-shm 伴生文件") : null,
				h("p", { style: S.muted }, "备份 sha256：", h("span", { style: S.mono }, String(pp.backup_sha256 || "").slice(0, 16) + "…")));
			return h("div", null,
				err ? h(ErrorCard, { error: err }) : null,
				h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "1. 选择备份与目标"),
					h("div", { style: S.row },
						h(Field, { label: "备份文件", wide: true },
							h("select", { style: Object.assign({}, S.input, { width: "100%" }), value: sel, onChange: (e) => { setSel(e.target.value); setPlan(null); setExec(null); } },
								h("option", { value: "" }, "— 选择备份 —"),
								backups.map((b) => h("option", { key: b.backup_id, value: b.backup_id }, b.created_at + " · " + b.file_path)))),
						h(Field, { label: "恢复目标" },
							h("div", { style: S.row },
								h("label", { style: S.row }, h("input", { type: "radio", checked: mode === "original", onChange: () => { setMode("original"); setPlan(null); } }), "原路径"),
								h("label", { style: S.row }, h("input", { type: "radio", checked: mode === "custom", onChange: () => { setMode("custom"); setPlan(null); } }), "新路径"))),
						mode === "custom" ? h(Field, { label: "新目标绝对路径", wide: true }, h(TextInput, { value: target, width: "100%", placeholder: "D:\\restore\\app.db", onChange: (v) => { setTarget(v); setPlan(null); } })) : null),
					h("div", { style: S.row },
						h(Btn, { kind: "primary", disabled: busy || !sel || (mode === "custom" && !target), onClick: makePlan }, busy && !exec ? "生成计划中…" : "生成恢复计划"),
						h(Btn, { onClick: () => { const pr = "请引导我恢复 SQLite 备份（两段式）：先 mcp__sqlite_backup__list_backups 列出库存，我选定后 restore_backup 生成 plan，经 ask_user_question 确认后携 confirm_token 执行并轮询 restore_status。"; if (!props.bridge(pr)) setGuide(pr); } }, "去会话恢复 →"))),
				p ? h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "2. 恢复计划（token 10 分钟内有效" + (left !== null ? "，剩余 " + Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") : "") + "）"),
					planRows(p),
					!planOk ? h("div", { style: S.err }, "源备份校验未通过，服务端拒发有效执行许可；请更换备份或检查文件。") : null,
					p.target_in_use ? h("div", { style: S.warnCard }, "目标被占用：执行将被拒绝（target_in_use）。请先关闭占用目标的程序。") : null,
					h("div", { style: S.row },
						h(Btn, { kind: "danger", disabled: !planOk || left === 0, onClick: () => setConfirm(true) }, "覆盖/写入前显式确认…"),
						h(Btn, { onClick: () => setPlan(null) }, "放弃计划"))) : null,
				exec ? h("div", { style: S.card },
					h("div", { style: S.row }, h("b", null, "3. 执行"), h(RunStatusBadge, { status: exec.status }),
						h("span", { style: S.muted }, "阶段：" + (PHASE_LABEL[exec.phase] || exec.phase || "—"))),
					h("div", { style: Object.assign({}, S.row, { marginTop: 8 }) }, RESTORE_PHASES.map((ph) => {
						const idx = RESTORE_PHASES.indexOf(exec.phase);
						const mine = RESTORE_PHASES.indexOf(ph);
						return h(Badge, { key: ph, tone: mine < idx || exec.status === "completed" ? "ok" : mine === idx ? "info" : "" }, PHASE_LABEL[ph] || ph);
					})),
					exec.error ? h("div", { style: { color: C.danger, marginTop: 8 } }, typeof exec.error === "string" ? exec.error : JSON.stringify(exec.error)) : null,
					exec.status === "completed" ? h("div", { style: { color: C.ok, marginTop: 8 } }, "✅ 恢复完成。留底：" + (exec.safety_copy_path || "无（目标原不存在）")) : null) : null,
				confirm && p ? h(Modal, {
					title: "确认执行恢复", onClose: () => setConfirm(false),
					footer: [
						h(Btn, { key: "x", onClick: () => { setConfirm(false); setPlan(null); props.notify("已取消，token 已放弃"); } }, "取消（放弃 token）"),
						h(Btn, { key: "go", kind: "danger", onClick: execute }, "确认恢复并写入 " + p.target_path)
					]
				},
					h("p", { style: { marginTop: 0, color: C.sub } }, "这是不可逆写操作" + (p.target_exists ? "：将覆盖现有目标文件（先留底）" : "：将新建目标文件") + "。请核对完整计划："),
					planRows(p)) : null,
				guide ? h(GuideModal, { prompt: guide, onClose: () => setGuide(null) }) : null);
		}

		// ================= 目录选择对话框（v3.1 §15.2/§15.3，经本地 op browse_dirs 逐级列举） =================
		function DirPicker(props) {
			const [cur, setCur] = useState(null);
			const [parent, setParent] = useState(null);
			const [dirs, setDirs] = useState([]);
			const [truncated, setTruncated] = useState(false);
			const [err, setErr] = useState(null);
			const [loading, setLoading] = useState(false);
			// W5/V-2：序列守卫——快速连点时过期响应一律丢弃，列表恒与最后一次点击的 API 返回一致
			// （旧响应后到曾把 cur/dirs 打回错误层级，表现为 dot 目录等条目"消失"）；卸载后不再 setState。
			const seqRef = useRef(0);
			const aliveRef = useRef(true);
			useEffect(() => () => { aliveRef.current = false; }, []);
			const load = (p) => {
				const seq = ++seqRef.current;
				setLoading(true); setErr(null);
				api("browse_dirs", p ? { path: p } : {}).then((r) => {
					if (!aliveRef.current || seq !== seqRef.current) return;
					setCur(r.path); setParent(r.parent); setDirs(r.dirs || []); setTruncated(Boolean(r.truncated));
				}).catch((e) => { if (aliveRef.current && seq === seqRef.current) setErr(e); })
					.finally(() => { if (aliveRef.current && seq === seqRef.current) setLoading(false); });
			};
			useEffect(() => { load(null); }, []);
			const up = () => { if (parent) load(parent); else load(null); };
			return h(Modal, {
				title: props.title || "选择目录", onClose: props.onClose,
				footer: [
					h(Btn, { key: "up", disabled: cur === null || loading, onClick: up }, "上一级"),
					h(Btn, { key: "sel", kind: "primary", disabled: cur === null || loading, onClick: () => props.onPick(cur) }, "选择当前目录"),
					h(Btn, { key: "x", onClick: props.onClose }, "取消")
				]
			},
				h("div", { style: Object.assign({}, S.mono, { fontSize: 12, wordBreak: "break-all", background: C.layer2, padding: "6px 10px", borderRadius: 8, marginBottom: 10 }) },
					cur === null ? "本机固定盘（点击进入）" : cur),
				err ? h(ErrorCard, { error: err, onRetry: () => load(cur) }) : null,
				loading ? h("div", { style: S.muted }, "加载中…") :
					h("div", { style: { maxHeight: 320, overflow: "auto", border: "1px solid " + C.border, borderRadius: 8 } },
						// W5：渲染层不过滤任何返回条目（含 dot 开头隐藏目录，§15.2「隐藏目录不过滤」与 API 一致）
						dirs.map((d) => h("button", {
							key: d.path, onClick: () => load(d.path), title: d.path,
							style: { display: "block", width: "100%", textAlign: "left", padding: "6px 10px", border: "none", borderBottom: "1px solid " + C.border, background: "transparent", color: C.text, cursor: "pointer", fontFamily: MONO, fontSize: 12 }
						}, "📁 " + d.name)),
						dirs.length === 0 ? h(Empty, null, cur === null ? "未检测到本地固定盘" : "无子目录（可直接「选择当前目录」）") : null),
				truncated ? h("div", { style: S.warnCard }, "仅显示前 500 项，请进入子目录或用上一级定位") : null,
				h("div", { style: S.muted }, "一期不支持新建文件夹；需要新目录时请先在资源管理器创建。"));
		}

		// ================= P5 设置 =================
		function SettingsView(props) {
			const [cfg, setCfg] = useState(null);
			const [st, setSt] = useState(null);
			const [err, setErr] = useState(null);
			const [busy, setBusy] = useState(false);
			// picker：{mode:'root-add'} | {mode:'root-edit', index} | {mode:'exclude'}（v3.1 §15.3）
			const [picker, setPicker] = useState(null);
			const load = useCallback(() => {
				Promise.all([api("scan_config", { action: "get" }), api("plugin_settings", { action: "get" })])
					.then(([c, s]) => {
						setCfg({
							roots: (c.config.roots || []).slice(), excludes: (c.config.excludes || []).join("\n"),
							deep_scan: c.config.deep_scan, include_removable: c.config.include_removable, include_network: c.config.include_network
						});
						setSt({
							max_concurrent: String(s.settings.max_concurrent_db_backups),
							compression: s.settings.default_options.compression, verify: s.settings.default_options.verify, method: s.settings.default_options.method,
							keep_count: String(s.settings.default_retention.keep_count ?? 30), keep_days: String(s.settings.default_retention.keep_days ?? 0),
							log_days: String(s.settings.log_retention_days), meta_db_path: s.meta_db_path
						});
					}).catch(setErr);
			}, []);
			useEffect(() => { load(); }, []);
			const saveCfg = () => {
				setBusy(true);
				api("scan_config", {
					action: "set",
					roots: cfg.roots.map((x) => String(x).trim()).filter(Boolean),
					excludes: cfg.excludes.split("\n").map((x) => x.trim()).filter(Boolean),
					deep_scan: cfg.deep_scan, include_removable: cfg.include_removable, include_network: cfg.include_network
				}).then(() => props.notify("扫描配置已保存")).catch(setErr).finally(() => setBusy(false));
			};
			// DirPicker 回填：roots 增/改经选择登记（不再手输）；excludes 追加绝对路径行（名称模式仍手输）
			const onPick = (p) => {
				if (!picker) return;
				if (picker.mode === "root-add") {
					if (!cfg.roots.includes(p)) setCfg(Object.assign({}, cfg, { roots: cfg.roots.concat([p]) }));
				} else if (picker.mode === "root-edit") {
					setCfg(Object.assign({}, cfg, { roots: cfg.roots.map((x, i) => (i === picker.index ? p : x)) }));
				} else if (picker.mode === "exclude") {
					const sep = cfg.excludes && !cfg.excludes.endsWith("\n") ? "\n" : "";
					setCfg(Object.assign({}, cfg, { excludes: cfg.excludes + sep + p }));
				}
				setPicker(null);
			};
			const saveSt = () => {
				setBusy(true);
				api("plugin_settings", {
					action: "set",
					max_concurrent_db_backups: Number(st.max_concurrent),
					default_options: { compression: st.compression, verify: st.verify, method: st.method },
					default_retention: { keep_count: Number(st.keep_count), keep_days: Number(st.keep_days) },
					log_retention_days: Number(st.log_days)
				}).then(() => props.notify("插件设置已保存")).catch(setErr).finally(() => setBusy(false));
			};
			if (err && !cfg) return h(ErrorCard, { error: err, onRetry: load });
			if (!cfg || !st) return h(Empty, null, "加载中…");
			const area = (value, onChange, ph) => h("textarea", { style: Object.assign({}, S.input, { width: "100%", height: 88, fontFamily: MONO, fontSize: 12, resize: "vertical" }), value, placeholder: ph, onChange: (e) => onChange(e.target.value) });
			const check = (label, value, onChange) => h("label", { style: S.row }, h("input", { type: "checkbox", checked: Boolean(value), onChange: (e) => onChange(e.target.checked) }), label);
			return h("div", null,
				err ? h(ErrorCard, { error: err }) : null,
				h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "扫描配置"),
					h(Field, { label: "扫描根目录（经「浏览…」选择登记；留空 = 全部本地固定盘）", wide: true },
						h("div", null,
							cfg.roots.length === 0 ? h("div", { style: S.muted }, "未设置（默认=全部本地固定盘）") :
								cfg.roots.map((r, i) => h("div", { key: i, style: Object.assign({}, S.row, { marginBottom: 6 }) },
									h("span", { style: Object.assign({}, S.mono, { fontSize: 12, flex: 1, wordBreak: "break-all", background: C.layer2, padding: "5px 10px", borderRadius: 8 }) }, r),
									h(Btn, { onClick: () => setPicker({ mode: "root-edit", index: i }) }, "浏览…"),
									h(Btn, { onClick: () => setCfg(Object.assign({}, cfg, { roots: cfg.roots.filter((_, j) => j !== i) })) }, "移除"))),
							h("div", { style: { marginTop: 6 } }, h(Btn, { onClick: () => setPicker({ mode: "root-add" }) }, "+ 添加目录")))),
					h(Field, { label: "排除目录/模式（每行一个；名称模式手输，文件夹路径可浏览添加）", wide: true },
						h("div", null,
							area(cfg.excludes, (v) => setCfg(Object.assign({}, cfg, { excludes: v })), "node_modules"),
							h("div", { style: { marginTop: 6 } }, h(Btn, { onClick: () => setPicker({ mode: "exclude" }) }, "浏览添加…")))),
					h("div", { style: S.row },
						check("deep_scan（全目录遍历）", cfg.deep_scan, (v) => setCfg(Object.assign({}, cfg, { deep_scan: v }))),
						check("含可移动盘", cfg.include_removable, (v) => setCfg(Object.assign({}, cfg, { include_removable: v }))),
						check("含网络盘", cfg.include_network, (v) => setCfg(Object.assign({}, cfg, { include_network: v })))),
					h("div", { style: { marginTop: 10 } }, h(Btn, { kind: "primary", disabled: busy, onClick: saveCfg }, "保存扫描配置"))),
				h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 8 } }, "插件默认值"),
					h("div", { style: S.row },
						h(Field, { label: "并发库数" }, h(TextInput, { value: st.max_concurrent, width: 80, type: "number", onChange: (v) => setSt(Object.assign({}, st, { max_concurrent: v })) })),
						h(Field, { label: "默认压缩" }, h(Select, { value: st.compression, onChange: (v) => setSt(Object.assign({}, st, { compression: v })), options: [["gzip", "gzip"], ["none", "none"]] })),
						h(Field, { label: "默认校验" }, h(Select, { value: st.verify, onChange: (v) => setSt(Object.assign({}, st, { verify: v })), options: [["quick", "quick"], ["full", "full"], ["off", "off"]] })),
						h(Field, { label: "默认方法" }, h(Select, { value: st.method, onChange: (v) => setSt(Object.assign({}, st, { method: v })), options: [["backup_api", "backup_api"], ["vacuum_into", "vacuum_into"]] }))),
					h("div", { style: S.row },
						h(Field, { label: "默认保留份数（保底 1 份不可关）" }, h(TextInput, { value: st.keep_count, width: 90, type: "number", onChange: (v) => setSt(Object.assign({}, st, { keep_count: v })) })),
						h(Field, { label: "默认保留天数（0=不限）" }, h(TextInput, { value: st.keep_days, width: 90, type: "number", onChange: (v) => setSt(Object.assign({}, st, { keep_days: v })) })),
						h(Field, { label: "日志保留天数" }, h(TextInput, { value: st.log_days, width: 90, type: "number", onChange: (v) => setSt(Object.assign({}, st, { log_days: v })) }))),
					h("div", { style: { marginTop: 10 } }, h(Btn, { kind: "primary", disabled: busy, onClick: saveSt }, "保存插件设置"))),
				h("div", { style: S.card },
					h("div", { style: { fontWeight: 600, marginBottom: 6 } }, "元数据位置（只读）"),
					h("div", { style: Object.assign({}, S.mono, { wordBreak: "break-all" }) }, st.meta_db_path),
					h("div", { style: S.muted }, "由 SQLITE_BACKUP_HOME 环境变量决定；安装/卸载不影响数据。")),
				picker ? h(DirPicker, { title: picker.mode === "exclude" ? "选择要排除的目录（追加为绝对路径行）" : "选择扫描根目录", onPick, onClose: () => setPicker(null) }) : null);
		}

		// ================= 面板根 =================
		function PanelRoot(props) {
			const [view, setView] = useState("scan");
			const [payload, setPayload] = useState(null);
			const [selected, setSelected] = useState([]);
			const [toast, setToast] = useState(null);
			const bridgeRef = useRef(props.bridge);
			// W-3：toast 定时器持句柄——新 toast 清旧定时器，卸载时清理，防卸载后 setState
			const toastTimer = useRef(null);
			const notify = useCallback((msg) => {
				setToast(msg);
				if (toastTimer.current) clearTimeout(toastTimer.current);
				toastTimer.current = setTimeout(() => { toastTimer.current = null; setToast(null); }, 3500);
			}, []);
			useEffect(() => () => { if (toastTimer.current) clearTimeout(toastTimer.current); }, []);
			const goto = useCallback((v, pl) => { setView(v); setPayload(pl || null); }, []);
			const t = props.t;
			const views = [["scan", t("scan")], ["newtask", t("newtask")], ["tasks", t("tasks")], ["restore", t("restore")], ["settings", t("settings")]];
			return h("div", { style: S.page },
				h("div", { style: S.inner },
					h("div", { style: S.head },
						h("h1", { style: S.h1 }, t("panel")),
						h("div", { style: S.tabs }, views.map(([k, label]) =>
							h("button", { key: k, style: S.tab(view === k), onClick: () => goto(k) }, label)))),
					view === "scan" ? h(ScanView, { goto, selected, setSelected, notify }) : null,
					view === "newtask" ? h(NewTaskView, { goto, payload, bridge: bridgeRef.current, notify }) : null,
					view === "tasks" ? h(TasksView, { goto, bridge: bridgeRef.current, notify }) : null,
					view === "restore" ? h(RestoreView, { payload, bridge: bridgeRef.current, notify }) : null,
					view === "settings" ? h(SettingsView, { notify }) : null),
				toast ? h("div", { style: { position: "fixed", bottom: 24, left: "50%", transform: "translateX(-50%)", background: C.text, color: C.card, padding: "8px 18px", borderRadius: 10, fontSize: 13, zIndex: 1200, maxWidth: "80vw" } }, toast) : null);
		}

		function PanelIcon(props) {
			const size = (props && props.size) || 18;
			return h("svg", { width: size, height: size, viewBox: "0 0 24 24", "aria-hidden": true, fill: "none", stroke: "currentColor", strokeWidth: 1.7 },
				h("ellipse", { cx: 12, cy: 5.5, rx: 7.5, ry: 3 }),
				h("path", { d: "M4.5 5.5v13c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-13" }),
				h("path", { d: "M4.5 12c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3" }));
		}

		function apply(ctx) {
			let t = (k) => zh[k] || k;
			try {
				ctx.effect(() => ctx.locale.register(NS, { zh, en }), "dsh-sqlite-backup: dictionaries");
				const bound = ctx.locale.bind(NS);
				if (typeof bound === "function") t = (k) => bound(k) || zh[k] || k;
			} catch (e) { /* locale 服务异常时用内联中文兜底 */ }
			const bridge = makeBridge(ctx);
			const Root = (props) => h(PanelRoot, Object.assign({}, props, { bridge, t }));
			ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
				name: "sidebar.panellist", id: PANEL_ID, order: 55, label: () => t("panel"), locale: NS
			}, PanelIcon));
			ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL_ID, locale: NS }, Root));
		}

		exports.apply = apply;
		exports.inject = inject;
		exports.name = "dsh-sqlite-backup";
		// 仅供 node:test 渲染回归使用（W5/V-2）；宿主运行期不读取该导出。
		exports.__test = { DirPicker };
		return module.exports;
	}
});