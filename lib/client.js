/**
 * dsh-housekeeper - browser half.
 *
 * One small whale in the bottom-right overlay layer: click it to get a card
 * with the current restart state and a single "restart DSH" button. Every call
 * is a same-origin request to /api/memory-archivist, so the browser session
 * cookie authenticates it; no token handling happens here.
 *
 * Deliberate choices:
 *   safety   the host refuses a restart while agents or jobs are still running.
 *            The card shows what is running and offers "restart anyway".
 *   honest   state is polled from the host; the card never claims a restart
 *            succeeded just because the POST returned 202.
 */
window.__ModuleLoader__.load({
	id: "dsh-housekeeper",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const h = react.createElement;
		const API = "/api/memory-archivist";
		const HOUSE_API = "/api/housekeeper";

		async function getJson(path) {
			const res = await fetch(API + path, { headers: { accept: "application/json" }, cache: "no-store" });
			const body = await res.json().catch(() => null);
			if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
			return body;
		}

		async function postJson(path, payload) {
			const res = await fetch(API + path, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(payload || {})
			});
			const body = await res.json().catch(() => null);
			return { status: res.status, body };
		}

		const COLORS = {
			card: "light-dark(#ffffff, #2b2d31)",
			line: "light-dark(#e6e8ec, #3a3d43)",
			text: "light-dark(#1f2329, #e8eaee)",
			muted: "light-dark(#7a828e, #9aa1ab)",
			primary: "#2563eb",
			danger: "#dc2626",
			ok: "#16a34a"
		};

		const STATE_TEXT = {
			idle: "就绪",
			pending: "已受理，准备重启…",
			stopping: "正在结束旧实例…",
			spawning: "正在拉起新实例…",
			ready: "已就绪",
			quitting: "正在关闭…",
			quit: "已关闭",
			launched: "已重启",
			"launch-failed": "启动失败",
			failed: "重启失败",
			// 旧状态名（0.5.0 及以前）
			restarting: "正在重启…",
			killing: "正在结束旧实例…",
			launching: "正在拉起新实例…"
		};
		// 这些状态还在过程中，卡片才需要每 2 秒问一次结果
		const RUNNING_STATES = ["pending", "stopping", "spawning", "restarting", "killing", "launching", "quitting"];

		const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

		/** ISO -> 本地 "MM-DD HH:MM"（不显示秒：老大不希望卡片有跳动计时） */
		function formatWhen(iso) {
			if (!iso) return "";
			const d = new Date(iso);
			if (isNaN(d.getTime())) return "";
			const pad = (n) => String(n).padStart(2, "0");
			return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
		}

		function useStatus() {
			const [data, setData] = react.useState(null);
			const [offline, setOffline] = react.useState(false);

			const load = react.useCallback(async () => {
				try {
					const next = await getJson("/status");
					setData(next);
					setOffline(false);
					return next;
				} catch (error) {
					setOffline(true);
					return null;
				}
			}, []);

			// 平时不轮询：打开卡片只拉一次，只有正在重启时才每 2 秒确认一次结果
			react.useEffect(() => { void load(); }, [load]);

			react.useEffect(() => {
				const state = data && data.restart ? data.restart.state : "";
				if (RUNNING_STATES.indexOf(state) === -1) return;
				const timer = setInterval(() => { void load(); }, 2000);
				return () => clearInterval(timer);
			}, [data, load]);

			return { data, offline, load };
		}

		function Row({ label, value, tone }) {
			return h("div", { style: { display: "flex", justifyContent: "space-between", gap: "10px", marginTop: "4px" } },
				h("span", { style: { color: COLORS.muted } }, label),
				h("span", { style: { fontWeight: 600, color: tone || COLORS.text } }, value)
			);
		}

		function Button({ children, onClick, kind, disabled }) {
			const background = kind === "danger" ? COLORS.danger : kind === "ghost" ? "transparent" : COLORS.primary;
			return h("button", {
				onClick,
				disabled,
				style: {
					flex: 1,
					padding: "8px 10px",
					borderRadius: "9px",
					border: kind === "ghost" ? "1px solid " + COLORS.line : "none",
					background,
					color: kind === "ghost" ? COLORS.text : "#fff",
					fontSize: "13px",
					fontWeight: 600,
					cursor: disabled ? "default" : "pointer",
					opacity: disabled ? 0.55 : 1
				}
			}, children);
		}

		function Card({ onClose }) {
			const { data, offline, load } = useStatus();
			const [busy, setBusy] = react.useState(false);
			const [notice, setNotice] = react.useState(null);
			const [activeWork, setActiveWork] = react.useState(null);

			const restart = data && data.restart ? data.restart : null;
			const pending = Boolean(restart && restart.pending);
			const last = restart && restart.last ? restart.last : null;
			const state = (restart && restart.state) || (pending ? "pending" : "idle");
			const schedule = restart && restart.schedule ? restart.schedule : null;

			const [schedMode, setSchedMode] = react.useState("daily");
			const [schedAt, setSchedAt] = react.useState("04:00");
			const [schedWeekday, setSchedWeekday] = react.useState(1);
			const [schedBusy, setSchedBusy] = react.useState(false);

			const schedKey = schedule ? [schedule.mode, schedule.at, schedule.weekday].join("|") : "";
			react.useEffect(() => {
				if (!schedule) return;
				setSchedMode(schedule.mode === "weekly" ? "weekly" : "daily");
				if (typeof schedule.at === "string" && /^\d{2}:\d{2}$/.test(schedule.at)) setSchedAt(schedule.at);
				if (Number.isInteger(schedule.weekday)) setSchedWeekday(schedule.weekday);
			}, [schedKey]);

			async function saveScheduleApi(payload) {
				setSchedBusy(true);
				setNotice(null);
				try {
					const res = await fetch(HOUSE_API + "/schedule", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(payload || {})
					});
					const body = await res.json().catch(() => null);
					if (!res.ok) throw new Error((body && body.error && (body.error.message || body.error)) || "HTTP " + res.status);
					setNotice(payload && payload.enabled === false ? "定时重启已关闭。" : "定时重启已开启。");
					await load();
				} catch (error) {
					setNotice("定时设置失败：" + (error && error.message ? error.message : String(error)));
				} finally {
					setSchedBusy(false);
				}
			}

			// 一个按钮切换开/关；默认关闭，不会自己开
			async function toggleSchedule() {
				if (schedBusy) return;
				if (schedule && schedule.enabled) {
					await saveScheduleApi({ enabled: false });
					return;
				}
				await saveScheduleApi({ enabled: true, mode: schedMode, at: schedAt, weekday: schedWeekday });
			}

			// 已开启时改时间/周期就直接生效；未开启时只改本地，等点「开启」一起提交
			function commitSchedule(next) {
				if (schedule && schedule.enabled) void saveScheduleApi(Object.assign({ enabled: true }, next));
			}

			// 界面按钮要先跟宿主换一张一次性票：接口只认票，不认「谁调用」
			async function uiTicket() {
				const res = await fetch(HOUSE_API + "/restart/ui-ticket", { method: "POST" });
				const body = await res.json().catch(() => null);
				if (!res.ok || !body || typeof body.ticket !== "string") {
					throw new Error((body && body.error && (body.error.message || body.error)) || "拿不到授权票");
				}
				return body.ticket;
			}

			async function doRestart(force) {
				setBusy(true);
				setNotice(null);
				try {
					const ticket = await uiTicket();
					const result = await postJson("/restart", { force: force === true, ticket });
					if (result.status === 202) {
						setNotice("已受理，窗口会自动回来；如果页面断了，等它回来刷新一下。");
						setActiveWork(null);
						load();
					} else if (result.status === 409) {
						const details = result.body && result.body.error && result.body.error.details;
						setActiveWork(details || { agents: [], jobs: [] });
						setNotice("还有任务在跑，先停一下更稳。");
					} else {
						setNotice((result.body && result.body.error && result.body.error.message) || "重启没受理，看看日志。");
					}
				} catch (error) {
					setNotice("请求失败：" + (error && error.message ? error.message : String(error)));
				} finally {
					setBusy(false);
				}
			}

			const [ownerInput, setOwnerInput] = react.useState("");
			const [cfgBusy, setCfgBusy] = react.useState(false);
			const [cfgNotice, setCfgNotice] = react.useState(null);
			const [candidates, setCandidates] = react.useState(null);
			const notifyCfg = data && data.config ? data.config : {};
			const ownerConfigured = Boolean(notifyCfg.notifyOwnerConfigured);

			async function saveOwner() {
				setCfgBusy(true);
				setCfgNotice(null);
				try {
					const res = await fetch(HOUSE_API + "/config", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ notifyOwnerOpenid: ownerInput.trim() })
					});
					const body = await res.json().catch(() => null);
					if (!res.ok) throw new Error((body && body.error && (body.error.message || body.error)) || "HTTP " + res.status);
					setOwnerInput("");
					setCandidates(null);
					setCfgNotice(body && body.config && body.config.notifyConfigured
						? "已保存：QQ 通知和 QQ 里的重启都能用了。"
						: "已清除：通知不发，QQ 里说重启也会被禁用。");
					await load();
				} catch (error) {
					setCfgNotice("保存失败：" + (error && error.message ? error.message : String(error)));
				} finally {
					setCfgBusy(false);
				}
			}

			// 只做识别和填入，不自动保存：防止把别的私聊误认成主人
			async function scanCandidates() {
				setCfgBusy(true);
				setCfgNotice(null);
				try {
					const res = await fetch(HOUSE_API + "/config/candidates", { method: "POST" });
					const body = await res.json().catch(() => null);
					if (!res.ok) throw new Error((body && body.error && (body.error.message || body.error)) || "HTTP " + res.status);
					const list = body && Array.isArray(body.candidates) ? body.candidates : [];
					setCandidates(list);
					setCfgNotice(list.length === 0
						? "没找到私聊记录：先让主人在 QQ 私聊里说句话，再点一次。"
						: "找到 " + list.length + " 个私聊，点一个填进输入框，核对后按保存。");
				} catch (error) {
					setCfgNotice("识别失败：" + (error && error.message ? error.message : String(error)));
				} finally {
					setCfgBusy(false);
				}
			}

			const running = (activeWork && activeWork.agents ? activeWork.agents.length : 0)
				+ (activeWork && activeWork.jobs ? activeWork.jobs.length : 0);

			const fieldStyle = {
				padding: "5px 6px",
				borderRadius: "7px",
				border: "1px solid " + COLORS.line,
				background: "transparent",
				color: COLORS.text,
				fontSize: "12px"
			};

			const settingsBlock = h("div", { style: { marginTop: "10px", paddingTop: "10px", borderTop: "1px solid " + COLORS.line } },
				h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
					h("span", { style: { fontWeight: 600 } }, "主人 openid"),
					h("span", { style: { color: ownerConfigured ? COLORS.ok : COLORS.muted, fontSize: "12px", fontWeight: 600 } },
						ownerConfigured ? "已配置 " + String(notifyCfg.notifyOwnerOpenidMasked || "") : "未配置")
				),
				h("div", { style: { color: COLORS.muted, fontSize: "12px", marginTop: "4px" } },
					ownerConfigured ? "填了才能发 QQ 通知、在 QQ 里说重启。" : "还没填：通知发不出去，QQ 里说重启也会被拒。"),
				h("input", {
					value: ownerInput,
					placeholder: "粘贴私聊 openid",
					onChange: (e) => setOwnerInput(e.target.value),
					style: Object.assign({}, fieldStyle, { width: "100%", marginTop: "8px", boxSizing: "border-box" })
				}),
				h("div", { style: { display: "flex", gap: "6px", marginTop: "6px" } },
					h(Button, { disabled: cfgBusy, onClick: scanCandidates }, cfgBusy ? "处理中…" : "识别最近私聊"),
					h(Button, { disabled: cfgBusy || !ownerInput.trim(), onClick: saveOwner }, "保存")
				),
				candidates && candidates.length
					? h("div", { style: { marginTop: "6px", maxHeight: "120px", overflowY: "auto" } },
						candidates.map((item) => h("button", {
							key: item.openid,
							onClick: () => {
								setOwnerInput(item.openid);
								setCfgNotice("已填入 " + item.masked + "，核对后按保存。");
							},
							style: { display: "block", width: "100%", textAlign: "left", padding: "5px 6px", marginTop: "4px", borderRadius: "7px", border: "1px solid " + COLORS.line, background: "transparent", color: COLORS.text, fontSize: "12px", cursor: "pointer" }
						}, item.masked + (item.activityAt ? "  · " + formatWhen(item.activityAt) : ""))))
					: null,
				cfgNotice ? h("div", { style: { marginTop: "6px", color: COLORS.muted, fontSize: "12px" } }, cfgNotice) : null
			);

			const scheduleBlock = h("div", { style: { marginTop: "10px", paddingTop: "10px", borderTop: "1px solid " + COLORS.line } },
				h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
					h("span", { style: { fontWeight: 600 } }, "定时重启"),
					h("span", { style: { color: schedule && schedule.enabled ? COLORS.ok : COLORS.muted, fontSize: "12px", fontWeight: 600 } },
						schedule && schedule.enabled ? "已开启" : "已关闭")
				),
				h("div", { style: { display: "flex", gap: "6px", marginTop: "8px", alignItems: "center" } },
					h("select", {
						value: schedMode,
						onChange: (e) => {
							const value = e.target.value;
							setSchedMode(value);
							commitSchedule({ mode: value, at: schedAt, weekday: schedWeekday });
						},
						style: fieldStyle
					},
						h("option", { value: "daily" }, "每天"),
						h("option", { value: "weekly" }, "每周")
					),
					schedMode === "weekly"
						? h("select", {
							value: String(schedWeekday),
							onChange: (e) => {
								const value = Number(e.target.value);
								setSchedWeekday(value);
								commitSchedule({ mode: schedMode, at: schedAt, weekday: value });
							},
							style: fieldStyle
						}, WEEKDAYS.map((name, index) => h("option", { key: index, value: String(index) }, name)))
						: null,
					h("input", {
						type: "time",
						value: schedAt,
						onChange: (e) => {
							const value = e.target.value;
							setSchedAt(value);
							commitSchedule({ mode: schedMode, at: value, weekday: schedWeekday });
						},
						style: fieldStyle
					})
				),
				h("button", {
					disabled: schedBusy,
					onClick: toggleSchedule,
					style: {
						marginTop: "8px",
						width: "100%",
						padding: "9px 10px",
						borderRadius: "9px",
						border: "none",
						background: schedule && schedule.enabled ? COLORS.danger : COLORS.primary,
						color: "#fff",
						fontSize: "13px",
						fontWeight: 700,
						cursor: schedBusy ? "default" : "pointer",
						opacity: schedBusy ? 0.55 : 1
					}
				}, schedBusy ? "处理中…" : schedule && schedule.enabled ? "关闭定时重启" : "开启定时重启"),
				schedule && schedule.enabled && schedule.next
					? h("div", { style: { color: COLORS.muted, fontSize: "12px", marginTop: "6px", textAlign: "center" } }, "下次：" + formatWhen(schedule.next))
					: h("div", { style: { color: COLORS.muted, fontSize: "12px", marginTop: "6px", textAlign: "center" } }, "默认关闭，不会自动重启")
			);


			return h("div", {
				style: {
					position: "fixed",
					right: "18px",
					bottom: "74px",
					width: "300px",
					padding: "14px",
					borderRadius: "14px",
					background: COLORS.card,
					color: COLORS.text,
					border: "1px solid " + COLORS.line,
					boxShadow: "0 18px 44px rgba(0,0,0,.28)",
					fontSize: "13px",
					lineHeight: 1.55,
					maxHeight: "calc(100vh - 120px)",
					overflowY: "auto",
					zIndex: 901
				}
			},
				h("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between" } },
					h("div", { style: { fontWeight: 700, fontSize: "14px" } }, "管家"),
					h("button", {
						onClick: onClose,
						title: "收起",
						style: { border: "none", background: "transparent", color: COLORS.muted, cursor: "pointer", fontSize: "16px", lineHeight: 1 }
					}, "×")
				),
				offline
					? h("div", { style: { marginTop: "8px", color: COLORS.muted } }, "连不上宿主，可能正在重启…")
					: h("div", null,
						h(Row, { label: "状态", value: STATE_TEXT[state] || state, tone: state === "failed" || state === "launch-failed" ? COLORS.danger : (state === "launched" || state === "ready" ? COLORS.ok : undefined) }),
						data && data.version ? h(Row, { label: "版本", value: "v" + data.version }) : null,
						last && last.state && last.state !== state ? h(Row, { label: "上次", value: STATE_TEXT[last.state] || last.state }) : null,
						last && (last.state === "failed" || last.state === "launch-failed") && last.error
							? h("div", { style: { marginTop: "6px", color: COLORS.danger, wordBreak: "break-word" } }, String(last.error))
							: null,
						data && data.cleaner === "missing"
							? h("div", { style: { marginTop: "6px", color: COLORS.muted } }, "会话清理服务没挂上，归档会降级。")
							: null
					),
				notice ? h("div", { style: { marginTop: "8px", color: COLORS.muted } }, notice) : null,
				running > 0
					? h("div", { style: { marginTop: "8px", color: COLORS.danger } }, "还有 " + running + " 个任务在跑。")
					: null,
				h("div", { style: { display: "flex", gap: "8px", marginTop: "12px" } },
					running > 0
						? h(Button, { kind: "danger", disabled: busy, onClick: () => doRestart(true) }, "仍然重启")
						: h(Button, { disabled: busy || pending, onClick: () => doRestart(false) }, pending ? "重启中…" : (state === "launch-failed" || state === "failed" ? "再重启一次" : "重启 DSH"))
				),
				scheduleBlock,
				settingsBlock,
				h("div", { style: { marginTop: "8px", color: COLORS.muted, fontSize: "12px" } },
					"重启会断开这个页面，等窗口回来刷新即可。")
			);
		}

		function Dock() {
			const [open, setOpen] = react.useState(false);
			const rootRef = react.useRef(null);

			react.useEffect(() => {
				if (!open) return undefined;
				function onDown(event) {
					if (rootRef.current && !rootRef.current.contains(event.target)) setOpen(false);
				}
				function onKey(event) {
					if (event.key === "Escape") setOpen(false);
				}
				document.addEventListener("mousedown", onDown);
				document.addEventListener("keydown", onKey);
				return () => {
					document.removeEventListener("mousedown", onDown);
					document.removeEventListener("keydown", onKey);
				};
			}, [open]);

			return h("div", { ref: rootRef },
				h("button", {
					onClick: () => setOpen((value) => !value),
					title: "管家：重启 DSH",
					"aria-label": "管家",
					style: {
						position: "fixed",
						right: "18px",
						bottom: "18px",
						width: "44px",
						height: "44px",
						borderRadius: "50%",
						border: "none",
						cursor: "pointer",
						fontSize: "22px",
						lineHeight: 1,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						color: "#fff",
						background: "linear-gradient(135deg, #3b82f6, #1d4ed8)",
						boxShadow: "0 8px 22px rgba(29,78,216,.38)",
						zIndex: 900
					}
				}, "🐳"),
				open ? h(Card, { onClose: () => setOpen(false) }) : null
			);
		}

		const inject = ["slots"];

		function apply(ctx) {
			ctx.slots.inject("shell.overlay", function () {
				return ctx.slots.register({
					name: "shell.overlay",
					id: "housekeeper-restart",
					order: 20,
					inject: function () { return {}; }
				}, Dock);
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
