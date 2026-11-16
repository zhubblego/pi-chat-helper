/**
 * lib.js — 前端纯函数层（无 DOM 依赖，可被 node 直接 import 做单测）：
 *   - 事件类型 → 过滤分组的映射、预设过滤组合
 *   - 时间/时长/token/费用格式化
 *   - 极简 Markdown 渲染（先整体转义，再生成自有标签；链接只放行 http/https/mailto）
 */

export const FILTER_GROUPS = {
	user: ["user"],
	thinking: ["thinking"],
	tools: ["tool", "bash"],
	text: ["text"],
	answer: ["answer"],
	compact: ["compaction"],
	context: ["system", "branch", "model", "thinking-level", "usage", "context-edit", "custom"],
	error: ["error"],
	approval: ["approval"],
};

export const GROUP_LABELS = {
	user: "提问",
	thinking: "思考",
	tools: "工具",
	text: "过程",
	answer: "回答",
	compact: "压缩",
	context: "上下文",
	error: "错误",
	approval: "审批",
};

export function kindGroup(kind) {
	for (const [group, kinds] of Object.entries(FILTER_GROUPS)) {
		if (kinds.includes(kind)) return group;
	}
	return "context";
}

export function eventPasses(filters, kind) {
	return filters[kindGroup(kind)] !== false;
}

/** 视角取值：all = 文件全量；model = 只看仍会进入模型上下文的条目。 */
export const PERSPECTIVE_VALUES = Object.freeze(["all", "model"]);

/**
 * 视角过滤：model 视角隐藏已被压缩掉原义的条目（扫描器标记 inContext=false）
 * 以及被裁剪（context_edit）剔除的条目；all 视角不做限制。cropped 由调用方
 * 用自身的裁剪态判定传入（app.js 的 eventCropped）。
 */
export function eventInPerspective(ev, perspective, cropped = false) {
	if (perspective !== "model") return true;
	if (ev?.inContext === false) return false;
	return !cropped;
}

/** 当前会话出现过的工具名（按首次出现顺序去重；未出现过的工具不列出）。 */
export function collectToolNames(questions) {
	const names = [];
	for (const question of questions ?? []) {
		for (const event of question.events ?? []) {
			if (event.kind !== "tool") continue;
			const name = event.tool?.name;
			if (name && !names.includes(name)) names.push(name);
		}
	}
	return names;
}

/**
 * 工具名过滤（以「未勾选」集合表示）：空集 = 全部勾选，全部通过；
 * 否则工具调用行仅放行未被排除的工具，其它类型行不受影响。
 */
export function eventToolPasses(toolExcluded, event) {
	if (!toolExcluded || toolExcluded.size === 0) return true;
	if (event.kind !== "tool") return true;
	return !toolExcluded.has(event.tool?.name);
}

/** 「全部」勾选态：只看当前会话可见工具；未知排除名不影响。 */
export function allToolsIncluded(names, excluded) {
	const set = excluded instanceof Set ? excluded : new Set(excluded ?? []);
	return (names ?? []).every((name) => !set.has(name));
}

/** 点击「全部」：保留未知排除名；勾选当前全部或取消当前全部，并切换 excludeAll。 */
export function toggleAllTools(names, excluded, excludeAll) {
	const next = new Set(excluded instanceof Set ? excluded : excluded ?? []);
	const allIncluded = allToolsIncluded(names, next);
	for (const name of names ?? []) {
		if (allIncluded) next.add(name);
		else next.delete(name);
	}
	return { excluded: next, excludeAll: allIncluded };
}

/** mcp__<server>__<tool> → “MCP: <server>”；非 MCP 工具返回 null。 */
export function mcpLabel(name) {
	if (!name.startsWith("mcp__")) return null;
	const rest = name.slice(5);
	const index = rest.indexOf("__");
	return `MCP: ${index > 0 ? rest.slice(0, index) : rest}`;
}

/**
 * 工具名按归属分组：只返回**非空**分组，组序为 内置 → MCP → 扩展包 → 未识别。
 * origins 形如 { [toolName]: { kind: "builtin"|"mcp"|"package", label } }。
 */
export function groupToolNames(names, origins = {}) {
	const groups = new Map();
	const bucket = (key, label, order) => {
		if (!groups.has(key)) groups.set(key, { key, label, order, names: [] });
		return groups.get(key);
	};
	for (const name of names ?? []) {
		const mcp = mcpLabel(name);
		if (mcp) {
			bucket(`mcp:${mcp}`, mcp, 1).names.push(name);
			continue;
		}
		const info = origins[name];
		if (!info) bucket("unknown", "未识别", 3).names.push(name);
		else if (info.kind === "builtin") bucket("builtin", info.label || "内置", 0).names.push(name);
		else bucket(`pkg:${info.label}`, info.label, 2).names.push(name);
	}
	return [...groups.values()]
		.sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
		.map(({ key, label, names: groupNames }) => ({ key, label, names: groupNames }));
}

/** 预设：全部 / 仅思考 / 仅工具 / 仅回答 */
export function presetFilters(name) {
	switch (name) {
		case "thinking":
			return { user: false, thinking: true, tools: false, text: false, answer: false, compact: false, context: false, error: true, approval: false };
		case "tools":
			return { user: false, thinking: false, tools: true, text: false, answer: false, compact: false, context: false, error: true, approval: false };
		case "answer":
			return { user: false, thinking: false, tools: false, text: false, answer: true, compact: false, context: false, error: true, approval: false };
		default:
			return { user: true, thinking: true, tools: true, text: true, answer: true, compact: true, context: true, error: true, approval: true };
	}
}

export function eventTagLabel(ev) {
	switch (ev.kind) {
		case "user":
			return "提问";
		case "thinking":
			return "思考";
		case "text":
			return "过程";
		case "answer":
			return "回答";
		case "tool":
			return ev.tool?.isError ? "工具✗" : "工具";
		case "bash":
			return "命令";
		case "system":
			return "上下文";
		case "compaction":
			return "压缩";
		case "branch":
			return "分支";
		case "model":
			return "模型";
		case "thinking-level":
			return "等级";
		case "usage":
			return "用量";
		case "approval":
			return ev.approval?.verdict?.outcome === "deny" ? "审批✗" : "审批";
		case "context-edit":
			return "编辑";
		case "custom":
			return "自定义";
		case "error":
			return "错误";
		default:
			return String(ev.kind ?? "?");
	}
}

// ---------------------------------------------------------------------------
// 格式化
// ---------------------------------------------------------------------------

const p2 = (n) => String(n).padStart(2, "0");

export function fmtTime(ts) {
	if (typeof ts !== "number") return "";
	const d = new Date(ts);
	return `${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

export function fmtClock(ts = Date.now()) {
	const d = new Date(ts);
	return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// 时长格式（复刻 deepseek ui-trajectory trajectory-record.ts）
// ---------------------------------------------------------------------------

/**
 * 毫秒时长：整数毫秒 + 千分位；未知返回 '—'。
 * 复刻自 deepseek-harness（MIT）ui-trajectory/src/client/trajectory-record.ts
 * 的 formatDurationMillis。
 */
export function formatDurationMillis(milliseconds) {
	if (milliseconds === null || milliseconds === undefined || !Number.isFinite(milliseconds)) return "—";
	return `${String(Math.round(milliseconds)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}ms`;
}

/** 秒转毫秒后走 formatDurationMillis（对应源码 formatElapsedSeconds）。 */
export function formatElapsedSeconds(seconds) {
	return formatDurationMillis(seconds === null ? null : seconds * 1000);
}

export function fmtTokens(n) {
	if (!Number.isFinite(n) || n <= 0) return "";
	if (n < 1000) return String(n);
	if (n < 1e6) return `${(n / 1000).toFixed(n < 1e4 ? 1 : 0)}k`;
	return `${(n / 1e6).toFixed(2)}M`;
}

export function fmtCost(n) {
	if (!Number.isFinite(n) || n <= 0) return "";
	return `$${n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
}

export function esc(s) {
	return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// ---------------------------------------------------------------------------
// 会话列表（会话侧边栏）
// ---------------------------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期。 */
export function fmtRelative(ts, now = Date.now()) {
	if (typeof ts !== "number" || !Number.isFinite(ts)) return "";
	const diff = now - ts;
	if (diff < 45_000) return "刚刚";
	if (diff < HOUR) return `${Math.max(1, Math.round(diff / MINUTE))} 分钟前`;
	if (diff < DAY) return `${Math.round(diff / HOUR)} 小时前`;
	if (diff < 7 * DAY) return `${Math.round(diff / DAY)} 天前`;
	const d = new Date(ts);
	return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/** 把文本按关键词切为 {text, hit} 片段（大小写不敏感；关键词转义，用于搜索高亮）。空关键词返回整段未命中。 */
export function highlightSegments(text, terms) {
	const str = String(text ?? "");
	const esc = (terms ?? []).map((t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean);
	if (!esc.length || !str) return [{ text: str, hit: false }];
	const re = new RegExp(`(${esc.join("|")})`, "gi");
	const parts = [];
	let last = 0;
	for (const m of str.matchAll(re)) {
		if (m.index > last) parts.push({ text: str.slice(last, m.index), hit: false });
		parts.push({ text: m[0], hit: true });
		last = m.index + m[0].length;
	}
	if (last < str.length) parts.push({ text: str.slice(last), hit: false });
	return parts.length ? parts : [{ text: str, hit: false }];
}

/**
 * 命中字段的上下文片段：事件预览看不到关键词时（词在工具结果/参数/命令输出等详情字段里），
 * 取第一个含关键词字段的局部文本，让人一眼看出该事件为何被搜出。
 * 返回 { label, snippet }（label 为字段中文名）或 null（各字段都无命中）。
 */
export function hitSnippet(ev, terms) {
	const esc = (terms ?? []).map((t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).filter(Boolean);
	if (!esc.length || !ev || typeof ev !== "object") return null;
	const re = new RegExp(esc.join("|"), "i");
	const fields = [
		["结果", ev.tool?.result],
		["参数", ev.tool?.argsText],
		["命令", ev.bash?.command],
		["输出", ev.bash?.output],
		["正文", ev.text],
		["压缩", ev.compaction?.summary],
		["消息", ev.custom?.text],
		["错误", ev.error?.message],
	];
	for (const [label, text] of fields) {
		if (typeof text !== "string" || !text) continue;
		const m = re.exec(text);
		if (!m) continue;
		const start = Math.max(0, m.index - 24);
		const end = Math.min(text.length, m.index + m[0].length + 56);
		return { label, snippet: `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}` };
	}
	return null;
}

/** 会话文件大小。 */
export function fmtBytes(n) {
	if (!Number.isFinite(n) || n <= 0) return "";
	if (n < 1024) return `${n}B`;
	if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)}KB`;
	return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

/** 项目显示名：路径末段；无 cwd 的旧会话返回占位。 */
export function projectLabel(path) {
	if (!path) return "(未知项目)";
	const s = String(path).replace(/\/+$/, "");
	return s.slice(s.lastIndexOf("/") + 1) || s;
}

/** 按项目分组（all 范围用）。列表本身按最近活跃倒序，分组保持该顺序。 */
export function groupSessions(sessions) {
	const groups = new Map();
	for (const s of sessions) {
		const key = s.projectPath || s.projectDir || "";
		if (!groups.has(key)) groups.set(key, { key, label: projectLabel(key), sessions: [] });
		groups.get(key).sessions.push(s);
	}
	return [...groups.values()];
}

/** 会话的控制台优先级：2 = 活跃对话（working），1 = 已接入（idle），0 = 无控制台。 */
export function consolePriority(session, consoleStateOf) {
	const consoleState = typeof consoleStateOf === "function" ? consoleStateOf(session) : null;
	if (consoleState === "working") return 2;
	return consoleState ? 1 : 0;
}

/** 组内会话排序：接入控制台的排前（活跃 > 已接入），同档按 modified 倒序。 */
export function sortSessionsByConsole(sessions, consoleStateOf) {
	return [...(sessions ?? [])].sort(
		(a, b) => consolePriority(b, consoleStateOf) - consolePriority(a, consoleStateOf) || (b.modified ?? 0) - (a.modified ?? 0),
	);
}

/**
 * 分组排序：目录中有控制台的排前；同有控制台时，含活跃对话的排前；
 * 同档按组内最新 modified 倒序。consoleStatesOf(group) 返回该目录的控制台状态数组
 * （"working" | "idle"）——由调用方决定怎么算（会话级状态∪尚未落盘的 新控制台）。
 */
export function sortGroupsByConsole(groups, consoleStatesOf) {
	const ranked = (groups ?? []).map((group) => {
		const states = typeof consoleStatesOf === "function" ? (consoleStatesOf(group) ?? []) : [];
		return {
			group,
			withConsole: states.length > 0 ? 1 : 0,
			active: states.includes("working") ? 1 : 0,
			latest: Math.max(0, ...(group.sessions ?? []).map((s) => s.modified ?? 0)),
		};
	});
	ranked.sort((a, b) => b.withConsole - a.withConsole || b.active - a.active || b.latest - a.latest);
	return ranked.map((r) => r.group);
}

/**
 * codex 会话的 agent 派生树：非子任务会话（threadSource !== "subagent"，含主会话与续接）为根；
 * 子任务会话（taskName 非空）挂到 sender 匹配的节点（taskName === sender 的其它子任务 → 多层派生；
 * sender 无匹配 → 时间归属最接近的根：优先 created 落在根活跃期内，否则时间最近的根）。
 * 同名 taskName 多次派发合并为一个节点（sessions 列表，按时间序）。
 * @returns {Array<{name: string|null, sessions: object[], children: array}>} 根节点数组
 */
export function buildAgentTree(sessions) {
	const subs = sessions.filter((s) => s.taskName);
	const roots = sessions.filter((s) => !s.taskName).slice().sort((a, b) => (a.created ?? a.modified ?? 0) - (b.created ?? b.modified ?? 0));
	const nodes = new Map();
	for (const s of subs) {
		if (!nodes.has(s.taskName)) nodes.set(s.taskName, { name: s.taskName, sessions: [], children: [] });
		nodes.get(s.taskName).sessions.push(s);
	}
	for (const node of nodes.values()) node.sessions.sort((a, b) => (a.created ?? 0) - (b.created ?? 0));
	const rootNodes = roots.map((r) => ({ name: null, sessions: [r], children: [] }));
	const byRoot = new Map(rootNodes.map((n, i) => [roots[i].id, n]));
	const pickRoot = (child) => {
		if (roots.length === 0) return null;
		if (roots.length === 1) return roots[0];
		const t = child.created ?? child.modified ?? 0;
		let best = null;
		let bestScore = -Infinity;
		for (const r of roots) {
			const start = r.created ?? r.modified ?? 0;
			const end = r.modified ?? 0;
			const score = (t >= start && t <= end ? 1e15 : 0) - Math.min(Math.abs(t - start), Math.abs(t - end));
			if (score > bestScore) {
				bestScore = score;
				best = r;
			}
		}
		return best;
	};
	for (const node of nodes.values()) {
		const first = node.sessions[0];
		const parentKey = first.sender && nodes.has(first.sender) ? first.sender : null;
		if (parentKey) nodes.get(parentKey).children.push(node);
		else {
			const root = pickRoot(first);
			const rootNode = root ? byRoot.get(root.id) : null;
			if (rootNode) rootNode.children.push(node);
			else rootNodes.push(node);
		}
	}
	return rootNodes;
}

/** 任务名末段：/root/ticket_core → ticket_core。 */
export function taskShort(name) {
	const seg = String(name ?? "").split("/").filter(Boolean);
	return seg.length ? seg[seg.length - 1] : String(name ?? "");
}

/**
 * 当前会话的派生信息：在派生森林里定位 selectedId 所在的树，返回
 *   { root, path, subtaskCount } —— root 为树根（name:null 表示主会话根；孤儿任务节点作根时 name 非空），
 *   path 为根→当前会话所在节点的链（当前节点 = sessions 含 selectedId 者），
 *   subtaskCount 为整棵树的任务节点总数；无派生（树下无任务节点）返回 null。
 * guardian 审批线程与无 taskName 的旧子会话不作根（前者已并入主轨迹，后者无法定位父）。
 */
export function deriveInfo(sessions, selectedId) {
	if (!selectedId) return null;
	const usable = sessions.filter((s) => s.threadSource !== "guardian_review" && !(s.threadSource === "subagent" && !s.taskName));
	let hit = null;
	const walk = (node, root, trail) => {
		const t = trail.concat([node]);
		if (!hit && node.sessions.some((s) => s.id === selectedId)) hit = { root, path: t };
		for (const c of node.children) walk(c, root, t);
	};
	for (const r of buildAgentTree(usable)) walk(r, r, []);
	if (!hit) return null;
	let subtaskCount = 0;
	const count = (node) => {
		for (const c of node.children) {
			subtaskCount++;
			count(c);
		}
	};
	count(hit.root);
	return subtaskCount ? { ...hit, subtaskCount } : null;
}

// ---------------------------------------------------------------------------
// 派生行（codex）：spawn_agent 工具调用 ↔ 派生出的子会话
// ---------------------------------------------------------------------------

/** 会新建独立子会话的工具名。send_message/followup_task/wait_agent 等只操作已有会话，不算派生。 */
export const DERIVE_TOOL = "spawn_agent";

/** 从 JSON 或其被截断的片段里取 task_name（light 投影会把长参数截到 2000 字符，JSON.parse 会失败）。 */
function taskNameOf(text) {
	if (typeof text !== "string" || !text) return null;
	try {
		const parsed = JSON.parse(text);
		if (typeof parsed?.task_name === "string" && parsed.task_name) return parsed.task_name;
	} catch {
		/* 截断 JSON 走正则 */
	}
	const m = /"task_name"\s*:\s*"([^"\\]+)"/.exec(text);
	return m ? m[1] : null;
}

/**
 * 一次派生调用派给谁：完整任务名（形如 /root/child）。
 * 优先取工具结果里回显的 task_name（自带父路径）；不可解析时取参数里的短名，
 * 拼到当前会话的任务名（主会话为 /root）之下。都取不到返回 null。
 */
export function deriveTaskName(ev, parentTaskName = "/root") {
	const fromResult = taskNameOf(ev?.tool?.result);
	if (fromResult) return fromResult;
	const fromArgs = taskNameOf(ev?.tool?.argsText);
	if (!fromArgs) return null;
	if (fromArgs.startsWith("/")) return fromArgs;
	const parent = String(parentTaskName || "/root").replace(/\/+$/, "");
	return `${parent}/${fromArgs}`;
}

/**
 * 派生行 → 子会话 id 的映射（eventId → sessionId）。
 * 按完整任务名分组后从尾部倒序配对：第 n 新的派生调用对第 n 新的同名子会话，
 * 旧实例被删也不会让新配对错位（子会话 created 来自文件名，带时区偏移，不能做绝对时间配对）。
 * 配不上（子会话未落盘 / 已清理 / 名字是裸 /root）的派生行不产生条目，调用方按普通工具行处理。
 */
export function deriveTargets(sessions, questions, parentTaskName = "/root") {
	const targets = new Map();
	const pool = new Map();
	for (const s of sessions ?? []) {
		if (typeof s?.taskName !== "string" || !s.taskName) continue;
		if (!pool.has(s.taskName)) pool.set(s.taskName, []);
		pool.get(s.taskName).push(s);
	}
	if (pool.size === 0) return targets;
	for (const list of pool.values()) list.sort((a, b) => (a.created ?? a.modified ?? 0) - (b.created ?? b.modified ?? 0));
	const calls = new Map();
	for (const q of questions ?? []) {
		for (const ev of q.events ?? []) {
			if (ev?.kind !== "tool" || ev.tool?.name !== DERIVE_TOOL) continue;
			const name = deriveTaskName(ev, parentTaskName);
			if (!name || !pool.has(name)) continue;
			if (!calls.has(name)) calls.set(name, []);
			calls.get(name).push(ev);
		}
	}
	for (const [name, events] of calls) {
		const subs = pool.get(name);
		events.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
		for (let i = events.length - 1, j = subs.length - 1; i >= 0 && j >= 0; i--, j--) {
			if (events[i].id) targets.set(events[i].id, subs[j].id);
		}
	}
	return targets;
}

// ---------------------------------------------------------------------------
// 轨迹搜索索引（复刻 deepseek ui-trajectory trajectory-search-index.ts）
// ---------------------------------------------------------------------------

function sameSources(left, right) {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** 一个事件的可检索字段（对应源码的 recordSources）。 */
function eventSources(_question, event) {
	const tool = event.tool ?? {};
	const bash = event.bash ?? {};
	const system = event.system ?? {};
	const compaction = event.compaction ?? {};
	const custom = event.custom ?? {};
	const error = event.error ?? {};
	const msg = event.msg ?? {};
	return [
		// 轮次标签与摘要不参与索引：命中只算事件自身内容，避免摘要/「会话开始」标签命中把整轮无关键词的事件带出（提问正文已由 user 事件覆盖）
		event.kind,
		event.preview ?? "",
		event.text ?? "",
		tool.name ?? "",
		tool.callId ?? "",
		tool.argsText ?? "",
		tool.result ?? "",
		bash.command ?? "",
		bash.output ?? "",
		...(system.sections ?? []).map((s) => s.name),
		...(system.toolsAdded ?? []),
		compaction.summary ?? "",
		custom.customType ?? "",
		custom.text ?? "",
		error.message ?? "",
		msg.model ?? "",
		msg.provider ?? "",
	];
}

/**
 * 会话级增量全文索引：按事件稳定 id 缓存来源数组，仅在来源变化时重建该条文本；
 * 查询为空格分隔的 AND 匹配（大小写不敏感），空查询返回 null（表示不过滤）。
 */
export class TrajectorySearchIndex {
	constructor() {
		this.entries = new Map();
		this.layout = undefined;
	}

	/** 同步当前投影；与源码一致（layout 引用未变时返回 false）。 */
	update(questions) {
		if (this.layout === questions) return false;
		this.layout = questions;
		const seen = new Set();
		for (const question of questions ?? []) {
			for (const event of question.events ?? []) {
				if (!event.id) continue;
				const sources = eventSources(question, event);
				const previous = this.entries.get(event.id);
				const entry =
					previous && sameSources(previous.sources, sources)
						? previous
						: { sources, text: sources.join("\n").toLocaleLowerCase() };
				this.entries.set(event.id, entry);
				seen.add(event.id);
			}
		}
		for (const id of this.entries.keys()) {
			if (!seen.has(id)) this.entries.delete(id);
		}
		return true;
	}

	/** 匹配的事件 id 集合；空查询返回 null。 */
	search(query) {
		const terms = String(query ?? "").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
		if (terms.length === 0) return null;
		const matches = new Set();
		for (const [id, entry] of this.entries) {
			if (terms.every((term) => entry.text.includes(term))) matches.add(id);
		}
		return matches;
	}
}

// ---------------------------------------------------------------------------
// Markdown：markdown-it（/vendor 常驻，window.markdownit）＋ mermaid 懒加载水合
//   - html:false：模型输出按纯文本转义，禁止 HTML 直写（沿用自研语义）
//   - breaks:true：单换行成 <br>（沿用自研视觉）
//   - GFM 表格/删除线由 markdown-it 内置；任务列表由 render 后处理补充；代码块沿用 md-code class
// ---------------------------------------------------------------------------

/** markdown-it 实例（window.markdownit 由 /vendor/markdown-it.min.js defer 提供）。 */
let mdInstance = null;

function mdIt() {
	if (mdInstance) return mdInstance;
	const factory = globalThis.window?.markdownit;
	if (!factory) {
		// vendor 脚本缺失时退回纯文本段落，保持页面可用
		mdInstance = { render: (src) => `<p>${src.split("\n").map((l) => esc(l)).join("<br>")}</p>` };
		return mdInstance;
	}
	mdInstance = factory({ html: false, breaks: true, linkify: false, typographer: false });
	// fence：md-code class 沿用；mermaid 块输出占位（水合时替换为 SVG，失败保留源码）
	mdInstance.renderer.rules.fence = (tokens, idx) => {
		const token = tokens[idx];
		const lang = String(token.info ?? "").trim().split(/\s+/)[0] || "";
		const code = String(token.content ?? "");
		if (lang === "mermaid") {
			return `<div class="md-mermaid" data-src="${esc(code)}"><pre class="md-code"><code>${esc(code)}</code></pre></div>`;
		}
		return `<pre class="md-code"><code${lang ? ` class="language-${esc(lang)}"` : ""}>${esc(code)}</code></pre>`;
	};
	// 链接新窗口打开（沿用自研行为；javascript: 等危险协议由 markdown-it 默认拦截）
	const defaultLinkOpen =
		mdInstance.renderer.rules.link_open || ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
	mdInstance.renderer.rules.link_open = (tokens, idx, options, env, self) => {
		tokens[idx].attrSet("target", "_blank");
		tokens[idx].attrSet("rel", "noreferrer");
		return defaultLinkOpen(tokens, idx, options, env, self);
	};
	return mdInstance;
}

export function renderMarkdown(src) {
	const html = mdIt().render(String(src ?? ""));
	// GFM 任务列表不在 markdown-it 内置范围：对生成的 <li> 前缀做后处理（pre 内已转义不会误伤）
	return html.replace(/<li>\[( |x|X)\] /g, (_, mark) => `<li><input type="checkbox" disabled${mark.trim() ? " checked" : ""}> `);
}

// ---------------------------------------------------------------------------
// mermaid 懒加载：出现 .md-mermaid 占位才加载库（3.6MB）；SVG 进程内缓存，
// 消息流每帧整列重建时同步回填避免闪烁
// ---------------------------------------------------------------------------

let mermaidLoader = null;
const mermaidSvgCache = new Map();

function ensureMermaid() {
	if (!mermaidLoader) {
		mermaidLoader = new Promise((resolve, reject) => {
			const loaded = globalThis.window?.mermaid;
			if (loaded) return resolve(loaded);
			const script = document.createElement("script");
			script.src = "/vendor/mermaid.min.js";
			script.onload = () => {
				const mermaid = globalThis.window?.mermaid;
				if (!mermaid) {
					mermaidLoader = null;
					reject(new Error("mermaid 全局未就绪"));
					return;
				}
				mermaid.initialize({ securityLevel: "strict", startOnLoad: false });
				resolve(mermaid);
			};
			script.onerror = () => {
				mermaidLoader = null;
				reject(new Error("mermaid 脚本加载失败"));
			};
			document.head.appendChild(script);
		});
	}
	return mermaidLoader;
}

/** mermaid SVG 字符串 → DOMParser 惰性解析（不执行脚本）→ 跨文档收养替换占位内容（同 mdNode 模式）。 */
function svgInto(node, svg) {
	const doc = new DOMParser().parseFromString(svg, "text/html");
	node.replaceChildren();
	while (doc.body.firstChild) node.appendChild(doc.body.firstChild);
}

/** 挂载后水合容器内 .md-mermaid 占位：缓存命中同步回填，否则渲染后回填；失败保留源码。 */
export function hydrateMermaid(root) {
	const nodes = root ? [...root.querySelectorAll(".md-mermaid[data-src]")] : [];
	if (!nodes.length) return;
	const pending = [];
	for (const node of nodes) {
		const cached = mermaidSvgCache.get(node.dataset.src);
		if (cached !== undefined) {
			node.classList.add("is-rendered");
			svgInto(node, cached);
		} else pending.push(node);
	}
	if (!pending.length) return;
	ensureMermaid()
		.then(async (mermaid) => {
			for (const node of pending) {
				if (!node.isConnected) continue;
				try {
					const { svg } = await mermaid.render(`md-mermaid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, node.dataset.src);
					if (mermaidSvgCache.size > 200) mermaidSvgCache.clear();
					mermaidSvgCache.set(node.dataset.src, svg);
					if (!node.isConnected) continue;
					node.classList.add("is-rendered");
					svgInto(node, svg);
				} catch {
					node.classList.add("is-failed");
				}
			}
		})
		.catch(() => {
			for (const node of pending) node.classList.add("is-failed");
		});
}
