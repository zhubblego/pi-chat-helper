/**
 * chat-activity.js — 对话栏的「活动块」：dsh（apps/p2/src/web/activity）的移植版。
 *
 * 移植来源（逐文件对应）：
 *   - activity/ActivityRow.tsx   → ActivityBlock（活动行 / 点开步骤 / 耗时 / chevron）
 *   - activity/ThoughtSlot.tsx   → ThoughtSlot（工作时行下方的最新思考，最多三行，换段淡入淡出）
 *   - activity/ActivitySheet.tsx → StepList（步骤列表，就地展开）
 *   - activity/Detail.tsx        → StepDetail（参数与完整结果）
 *   - activity/Label.tsx + icons → 标签与图标
 *   - elanor-extra/ticker.tsx + drum.ts → Ticker（滚动鼓：每个步骤是一面）
 *
 * 与 dsh 的差异（主人指定）：不做右侧侧面板（步骤就地展开）、不做跳转轨迹。
 * 组件本体用 preact + htm 写（vendor 里离线自包含），保持 dsh 的 class 名与结构。
 */
import { useCallback, useContext, useEffect, useRef, useState } from "preact/hooks";
import { createContext, h, render } from "preact";
import htm from "htm";

const html = htm.bind(h);

// ---------------------------------------------------------------- drum（elanor-extra/drum.ts 移植）

const FACE = 24;
const SLOP = 6;
const IDLE = 4000;
const DECELERATION = 0.998;
const project = (velocity) => (velocity * DECELERATION) / (1 - DECELERATION);
const SNAP_DECELERATION = 0.986;
const FLING = 0.0015;
const VELOCITY_WINDOW = 80;
const REST = 0.004;
const CATCH_UP = 2;
const WHEEL_SETTLE = 90;
const RUBBER_BAND = 0.55;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function band(position, last) {
	const rubber = (over) => 1 - 1 / (over * RUBBER_BAND + 1);
	if (position < 0) return -rubber(-position);
	return position > last ? last + rubber(position - last) : position;
}

/** 滚动鼓：每面一屏，iOS picker 的惯性/回弹（与 dsh 同一套参数）。 */
export function createDrum(initial, onMove) {
	let at = initial;
	let last = initial;
	let pending = false;
	let touched = 0;
	let frame = 0;
	let idleTimer;
	let wheelTimer;
	let drag;
	let dragged = false;
	const place = (next) => {
		at = next;
		onMove(next);
	};
	const settle = (target, rate) => {
		cancelAnimationFrame(frame);
		const from = at;
		let start = 0;
		const tick = (now) => {
			start ||= now;
			const left = (target - from) * rate ** (now - start);
			if (Math.abs(left) < REST) {
				place(target);
				return;
			}
			place(target - left);
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
	};
	const follow = () => {
		pending = false;
		cancelAnimationFrame(frame);
		const distance = Math.abs(last - at);
		if (distance <= REST) return;
		settle(last, distance <= 1 ? SNAP_DECELERATION : DECELERATION);
	};
	const interacted = () => {
		touched = Date.now();
		clearTimeout(idleTimer);
		const check = () => {
			if (drag) {
				idleTimer = setTimeout(check, IDLE);
				return;
			}
			if (pending) follow();
		};
		idleTimer = setTimeout(check, IDLE);
	};
	const release = (velocity) => {
		const fling = Math.abs(velocity) > FLING;
		const target = clamp(Math.round(at + (fling ? project(velocity) : 0)), 0, last);
		settle(target, fling && Math.abs(target - at) > 1 ? DECELERATION : SNAP_DECELERATION);
	};
	const handlers = {
		setLast: (next) => {
			const added = next - last;
			last = next;
			if (added === 0) return;
			if (drag || Date.now() - touched < IDLE) {
				pending = Math.round(at) !== last;
				return;
			}
			if (added > CATCH_UP) place(last);
			else follow();
		},
		step: (direction) => {
			interacted();
			settle(clamp(Math.round(at) + direction, 0, last), SNAP_DECELERATION);
		},
		wheel: (event) => {
			const index = Math.round(at);
			event.preventDefault();
			interacted();
			place(band(index + clamp(event.deltaY / 60, -3, 3), last));
			clearTimeout(wheelTimer);
			wheelTimer = setTimeout(() => release(0), WHEEL_SETTLE);
		},
		pointerDown: (event) => {
			if (event.pointerType === "mouse" && event.button !== 0) return;
			event.preventDefault?.();
			cancelAnimationFrame(frame);
			clearTimeout(idleTimer);
			clearTimeout(wheelTimer);
			dragged = false;
			drag = { y: event.clientY, start: at, moved: false, samples: [{ time: Date.now(), position: at }] };
			event.currentTarget?.setPointerCapture?.(event.pointerId);
			interacted();
		},
		pointerMove: (event) => {
			if (!drag) return;
			const moved = event.clientY - drag.y;
			if (Math.abs(moved) > SLOP) drag.moved = true;
			if (!drag.moved) return;
			dragged = true;
			const next = band(drag.start - moved / FACE, last);
			drag.samples.push({ time: Date.now(), position: next });
			place(next);
		},
		pointerUp: () => {
			if (!drag) return;
			const ended = drag;
			drag = undefined;
			const cutoff = Date.now() - VELOCITY_WINDOW;
			const samples = ended.samples.filter((sample) => sample.time >= cutoff);
			const first = samples[0];
			const lastSample = samples[samples.length - 1];
			const velocity = first && lastSample && lastSample.time > first.time ? (lastSample.position - first.position) / (lastSample.time - first.time) : 0;
			if (!ended.moved) return;
			release(velocity);
			interacted();
		},
		pointerCancel: () => {
			if (!drag) return;
			drag = undefined;
			release(0);
		},
		lostCapture: () => {
			if (!drag) return;
			drag = undefined;
			release(0);
		},
		takeDragged: () => {
			const value = dragged;
			dragged = false;
			return value;
		},
		index: () => Math.round(at),
		destroy: () => {
			cancelAnimationFrame(frame);
			clearTimeout(idleTimer);
			clearTimeout(wheelTimer);
		},
	};
	return handlers;
}

// ---------------------------------------------------------------- Ticker（elanor-extra/ticker.tsx 移植）

const STEP = 25;
const RADIUS = FACE / (2 * Math.sin(((STEP / 2) * Math.PI) / 180));
const VISIBLE = 3.5;
const FADE = 0.55;
const ItemContext = createContext({ distance: 0, current: true, newest: true, settled: false });
const classes = (...names) => names.filter(Boolean).join(" ");

function TickerRoot({ active = false, settled = false, onActivate, onTurn, className, children, ...props }) {
	const items = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
	const last = Math.max(0, items.length - 1);
	const [position, setPosition] = useState(last);
	const [drum] = useState(() => createDrum(last, setPosition));
	useEffect(() => drum.setLast(last), [drum, last]);
	useEffect(() => () => drum.destroy(), [drum]);
	const [element, setElement] = useState(null);
	const rootRef = useCallback((node) => setElement(node), []);
	useEffect(() => {
		if (!element) return undefined;
		const dragStart = (event) => event.preventDefault();
		element.addEventListener("wheel", drum.wheel, { passive: false });
		element.addEventListener("pointerdown", drum.pointerDown);
		element.addEventListener("pointermove", drum.pointerMove);
		element.addEventListener("pointerup", drum.pointerUp);
		element.addEventListener("pointercancel", drum.pointerCancel);
		element.addEventListener("lostpointercapture", drum.lostCapture);
		element.addEventListener("dragstart", dragStart);
		window.addEventListener("blur", drum.lostCapture);
		return () => {
			element.removeEventListener("wheel", drum.wheel);
			element.removeEventListener("pointerdown", drum.pointerDown);
			element.removeEventListener("pointermove", drum.pointerMove);
			element.removeEventListener("pointerup", drum.pointerUp);
			element.removeEventListener("pointercancel", drum.pointerCancel);
			element.removeEventListener("lostpointercapture", drum.lostCapture);
			element.removeEventListener("dragstart", dragStart);
			window.removeEventListener("blur", drum.lostCapture);
		};
	}, [element, drum]);
	const currentIndex = Math.min(last, Math.max(0, Math.round(position)));
	const faced = useRef(currentIndex);
	const turned = useRef(onTurn);
	turned.current = onTurn;
	useEffect(() => {
		if (faced.current === currentIndex) return;
		faced.current = currentIndex;
		turned.current?.();
	}, [currentIndex]);
	const keyOf = (item) => (item?.key == null ? undefined : item.key);
	const shared = {
		...props,
		className: classes("el-ticker", className),
		"data-active": active || undefined,
		"data-settled": settled || undefined,
	};
	const drawn = html`<span className="el-ticker-drum">
		${items.map((item, index) => {
			const distance = index - position;
			if (Math.abs(distance) > VISIBLE) return null;
			return html`<${ItemContext.Provider}
				key=${keyOf(item) ?? index}
				value=${{ distance, current: index === currentIndex, newest: index === items.length - 1, settled }}
			>
				${item}
			<//>`;
		})}
	</span>`;
	if (!onActivate)
		return html`<span ref=${rootRef} ...${shared}>${drawn}</span>`;
	return html`<button
		type="button"
		aria-label=${items[currentIndex]?.props?.label}
		ref=${rootRef}
		...${shared}
		onClick=${(event) => {
			event.stopPropagation();
			if (drum.takeDragged()) return;
			const index = drum.index();
			onActivate(index === items.length - 1 ? undefined : keyOf(items[index]));
		}}
		onKeyDown=${(event) => {
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			event.preventDefault();
			drum.step(event.key === "ArrowUp" ? -1 : 1);
		}}
	>
		${drawn}
	</button>`;
}

function TickerItem({ negative = false, children }) {
	const { distance, current, newest, settled } = useContext(ItemContext);
	const opacity = settled && !current ? 0 : Math.max(0, 1 - Math.abs(distance) * FADE);
	return html`<span
		className="el-ticker-item"
		aria-hidden=${current ? undefined : "true"}
		data-current=${current || undefined}
		data-newest=${newest || undefined}
		data-negative=${negative || undefined}
		style=${{ transform: `translateZ(${-RADIUS}px) rotateX(${-distance * STEP}deg) translateZ(${RADIUS}px)`, opacity }}
	>
		<span className="el-ticker-content">${children}</span>
	</span>`;
}

const Ticker = { Root: TickerRoot, Item: TickerItem };

// ---------------------------------------------------------------- 图标（activity/icons.tsx + Label.tsx 移植）

const icon = (paths) => () => html`<svg class="activity-icon-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true">${paths}</svg>`;

const SparkIcon = icon(
	html`<path d="M8 2.2 9.2 6.1 13 7.3 9.2 8.5 8 12.4 6.8 8.5 3 7.3 6.8 6.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />`,
);
const CheckIcon = icon(html`<path d="M3.2 8.4 6.4 11.6 12.8 4.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />`);
const ChevronIcon = icon(html`<path d="M6 3.6 10.4 8 6 12.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />`);
const CommentIcon = icon(html`<path d="M3 3.6h10v7H8.2L5.4 13v-2.4H3z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />`);
const TerminalIcon = icon(html`<rect x="2" y="3.2" width="12" height="9.6" rx="1.6" stroke="currentColor" stroke-width="1.2" /><path d="M4.6 6.4 6.6 8l-2 1.6M8 9.8h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />`);
const FileIcon = icon(html`<path d="M4 2.4h5.2L12 5.2v8.4H4z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" /><path d="M9 2.6v3h3" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />`);
const PencilIcon = icon(html`<path d="M3 13h3l7-7-3-3-7 7z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />`);
const SearchIcon = icon(html`<circle cx="7.2" cy="7.2" r="4" stroke="currentColor" stroke-width="1.2" /><path d="M10.4 10.4 13.4 13.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" />`);
const CodeIcon = icon(html`<path d="M6 4.4 2.8 8 6 11.6M10 4.4 13.2 8 10 11.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" />`);
const ToolIcon = icon(html`<path d="M9.6 2.8a3.2 3.2 0 0 0-2.6 5.2L3 12l1 1 4-4a3.2 3.2 0 0 0 5.2-2.6l-2 2-1.8-1.8z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" />`);

const KIND_ICON = { command: TerminalIcon, search: SearchIcon, read: FileIcon, edit: PencilIcon, script: CodeIcon, tool: ToolIcon };

// ---------------------------------------------------------------- 工具映射（对应 dsh 的 ToolActivity.summary/label）

const TOOL_KINDS = [
	[/^(bash|shell|run)$/i, { kind: "command", verb: "Ran", unit: "command" }],
	[/^(read|read_trajectory|list_dir|ls|cat)$/i, { kind: "read", verb: "Read", unit: "file" }],
	[/^(grep|glob|search|web_search)$/i, { kind: "search", verb: "Searched", unit: "time" }],
	[/^(edit|write|patch|multiedit|apply_patch)$/i, { kind: "edit", verb: "Edited", unit: "file" }],
	[/^(web_fetch|fetch|curl)$/i, { kind: "search", verb: "Fetched", unit: "page" }],
];

/** 工具名 → 摘要/标签用的 kind 与词（未收录的工具按 tool 处理，显示原名）。 */
export function toolProfile(name) {
	const raw = String(name ?? "tool");
	for (const [pattern, profile] of TOOL_KINDS) if (pattern.test(raw)) return { ...profile, name: raw };
	return { kind: "tool", verb: `Used ${raw}`, unit: "time", name: raw };
}

/** 一行摘要："Thought, read 3 files, ran 2 commands · 1 failed"（dsh summary() 的中文版）。 */
export function summaryText(steps, thoughts) {
	const counts = new Map();
	let failed = 0;
	for (const step of steps) {
		const profile = toolProfile(step.name);
		const key = profile.verb;
		const entry = counts.get(key) ?? { verb: profile.verb, unit: profile.unit, n: 0 };
		entry.n++;
		counts.set(key, entry);
		if (step.isError) failed++;
	}
	const parts = [...counts.values()].map(({ verb, unit, n }) => (unit === "time" ? `${verb} ${n}×` : `${verb} ${n} ${unit}${n === 1 ? "" : "s"}`));
	const hasThought = (thoughts ?? []).some((text) => String(text ?? "").trim());
	if (hasThought) parts.unshift("Thought");
	const body = parts.join(", ") || "Working…";
	return `${body}${failed ? ` · ${failed} failed` : ""}`;
}

// ---------------------------------------------------------------- ThoughtSlot（activity/ThoughtSlot.tsx 简化移植）

/** 工作时行下方的最新思考：最多三行，新的文字进来时淡出淡入；高度只增不减（不抖动对话）。 */
function ThoughtSlot({ text, working }) {
	const element = useRef(null);
	const [hidden, setHidden] = useState(true);
	const shown = useRef("");
	useEffect(() => {
		const node = element.current;
		if (!node) return;
		const next = String(text ?? "").trim();
		if (next === shown.current) return;
		shown.current = next;
		if (!next) {
			node.style.maxHeight = "0px";
			setHidden(true);
			return;
		}
		const words = node.querySelector(".activity-slot-words");
		if (words) {
			words.classList.add("hidden");
			setTimeout(() => {
				words.textContent = next;
				words.classList.remove("hidden");
			}, 160);
		}
		node.style.maxHeight = `${Math.min(node.scrollHeight || 0, 60)}px`;
		setHidden(false);
	}, [text]);
	return html`<div class="activity-slot" ref=${element} data-hidden=${hidden || undefined} aria-hidden="true">
		<div class="activity-slot-content">
			<span class="activity-slot-icon"><${SparkIcon} /></span>
			<div class="activity-slot-window"><span class="activity-slot-words"></span></div>
		</div>
	</div>`;
}

// ---------------------------------------------------------------- 步骤列表（ActivitySheet.StepList + Detail 移植）

function StepDetail({ step }) {
	const args = String(step.argsText ?? step.argsPreview ?? "");
	const result = String(step.resultText ?? step.resultPreview ?? "");
	return html`<div class="activity-detail">
		${args ? html`<pre class="activity-args">${args}</pre>` : null}
		${result ? html`<pre class="activity-result${step.isError ? " is-error" : ""}">${result}</pre>` : null}
		${!args && !result ? html`<div class="activity-empty">（无参数与结果）</div>` : null}
	</div>`;
}

function StepRow({ entry, open, onToggle }) {
	const isThought = entry.kind === "thought";
	const profile = isThought ? null : toolProfile(entry.name);
	const Icon = isThought ? SparkIcon : (KIND_ICON[profile.kind] ?? ToolIcon);
	const words = isThought ? (entry.live ? "Thinking…" : "Thought") : `${profile.verb}`;
	const status = isThought ? "" : entry.status === "error" ? "failed" : entry.status === "running" ? "running…" : "done";
	const state = isThought ? "done" : entry.status;
	return html`<li class="step" data-state=${state} data-kind=${isThought ? "thought" : undefined}>
		<button class="step-head" type="button" aria-expanded=${String(open)} onClick=${onToggle}>
			<span class="step-icon"><${Icon} /></span>
			<span class="label-text">${words}</span>
			${status ? html`<span class="step-status">${status}</span>` : null}
			<span class="step-chev"><${ChevronIcon} /></span>
		</button>
		${open
			? isThought
				? html`<pre class="activity-thought">${String(entry.text ?? "")}</pre>`
				: html`<${StepDetail} step=${entry} />`
			: null}
	</li>`;
}

function StepList({ entries, expanded, onToggle }) {
	return html`<ul class="step-list" data-testid="timeline">
		${entries.map((entry) => html`<${StepRow} key=${entry.id} entry=${entry} open=${expanded.has(entry.id)} onToggle=${() => onToggle(entry.id)} />`)}
	</ul>`;
}

// ---------------------------------------------------------------- 活动块（ActivityRow.tsx 移植）

export function ActivityBlock({ entries, working, startedAt, endedAt, expanded, expandedSteps, onToggleBlock, onToggleStep }) {
	const steps = entries.filter((entry) => entry.kind === "call");
	const thoughts = entries.filter((entry) => entry.kind === "thought").map((entry) => entry.text);
	const latest = [...entries].reverse().find((entry) => entry.kind === "thought" && String(entry.text ?? "").trim());
	const faces = entries.length
		? entries.map((entry) => {
				if (entry.kind === "thought") {
					const words = entry.live ? "Thinking…" : "Thought";
					return html`<${Ticker.Item} key=${entry.id} label=${words}>
						<${SparkIcon} /><span class="label-text">${words}</span>
					<//>`;
				}
				const profile = toolProfile(entry.name);
				return html`<${Ticker.Item} key=${entry.id} label=${profile.verb} negative=${entry.status === "error"}>
					<${KIND_ICON[profile.kind] ?? ToolIcon} /><span class="label-text">${profile.verb}</span>
				<//>`;
			})
		: [html`<${Ticker.Item} key="working" label="Working"><${SparkIcon} /><span class="label-text">Working…</span><//>`];
	const done = summaryText(steps, thoughts);
	const elapsed = useElapsed(startedAt, endedAt, working);
	return html`<div class="activity-block">
		<div class="activity activity-turn" data-state=${working ? "working" : "done"} onClick=${() => onToggleBlock()}>
			<${Ticker.Root}
				className="activity-ticker"
				active=${working}
				settled=${!working}
				onActivate=${() => onToggleBlock()}
				aria-label=${`${done}. Show the steps`}
				aria-expanded=${String(expanded)}
			>
				${faces}
			<//>
			${elapsed ? html`<span class="activity-time">${elapsed}</span>` : null}
			<span class="activity-chevron"><${ChevronIcon} /></span>
		</div>
		<${ThoughtSlot} text=${latest?.text} working=${working} />
		${expanded ? html`<${StepList} entries=${entries} expanded=${expandedSteps} onToggle=${onToggleStep} />` : null}
	</div>`;
}

function useElapsed(startedAt, endedAt, working) {
	const [, setTick] = useState(0);
	useEffect(() => {
		if (!working) return undefined;
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, [working]);
	if (!startedAt) return "";
	const end = working ? Date.now() : endedAt || Date.now();
	const ms = end - startedAt;
	if (!Number.isFinite(ms) || ms < 0) return "";
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

// ---------------------------------------------------------------- 挂载：每个活动块一个 preact root（chat.js 调用）

const hosts = new Map();

/**
 * 取（或新建）某个活动块的宿主元素。key 稳定（首条消息 id）：重渲染复用同一 root，
 * 展开态、滚动位置和鼓面不丢。
 */
export function activityHost(key, props) {
	let host = hosts.get(key);
	if (!host) {
		host = document.createElement("div");
		host.className = "chat-activity-host";
		host.__root = null;
		host.__key = "";
		hosts.set(key, host);
	}
	const signature = JSON.stringify({
		entries: props.entries,
		working: props.working,
		startedAt: props.startedAt,
		endedAt: props.endedAt,
		expanded: props.expanded,
		expandedSteps: [...(props.expandedSteps ?? [])],
	});
	if (host.__key !== signature) {
		host.__key = signature;
		render(html`<${ActivityBlock} ...${props} />`, host);
	}
	return host;
}

/** 清掉不再出现的活动块（切会话/消息变化），卸载 preact root 防止泄漏。 */
export function pruneActivityHosts(keep) {
	for (const [key, host] of hosts) {
		if (keep.has(key)) continue;
		render(null, host);
		hosts.delete(key);
	}
}
