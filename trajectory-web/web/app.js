/**
 * app.js — 轨迹观察页：左侧会话栏，右侧轨迹（按轮次分段，工具条过滤/折叠）；
 * 点轨迹行居中弹出详情弹窗（Esc/遮罩/再点同一行关闭，工具条作用于当前行）；
 * 顶栏按钮开关右侧对话栏（对话栏接 pi 子进程，SSE 流式）。
 *
 * 数据：
 *   - /api/sessions  会话列表（mode A 本项目；mode B 全部项目，按项目分组）
 *   - /api/session   选中会话的 light 投影（2s 轮询 + etag 增量）
 *   - /api/event     条目详情（full，按需拉取）
 *
 * DOM 全部用 createElement/textContent 构建，不使用 innerHTML；
 * Markdown 由 lib.renderMarkdown 生成（先整体转义再产出自有标签），经 DOMParser
 * 解析后逐个移入 wrapper（appendChild 自动收养并摘除源节点，循环必然收敛）。
 */
import {
	DERIVE_TOOL,
	GROUP_LABELS,
	TrajectorySearchIndex,
	allToolsIncluded,
	collectToolNames,
	deriveInfo,
	deriveTargets,
	deriveTaskName,
	eventPasses,
	eventInPerspective,
	eventTagLabel,
	eventToolPasses,
	fmtBytes,
	fmtClock,
	fmtCost,
	fmtRelative,
	fmtTime,
	fmtTokens,
	formatDurationMillis,
	groupSessions,
	groupToolNames,
	highlightSegments,
	hitSnippet,
	hydrateMermaid,
	kindGroup,
	mcpLabel,
	presetFilters,
	renderMarkdown,
	sortGroupsByConsole,
	sortSessionsByConsole,
	taskShort,
	toggleAllTools,
} from "./lib.js";
import { layoutProblemTree, issueScopeKeys, treeNodeClickAction, TREE_LANE_H, treeTickStep } from "./tree-edges.js";
import { chatSessionRef, consoleStatusLabel, pruneContextIds, formatChars } from "./chat-lib.js";
import { closeNoteDetail, mountKnowledge, refreshKnowledge } from "./knowledge.js";
import { initChatPanel } from "./chat.js";
import { ActivityBlock } from "./chat-activity.js";
import { h as preactH, render as preactRender } from "preact";
import { clearLegacyGlobalPrefs, normalizeGlobalPrefs, normalizeToolsPrefs, readLegacyGlobalPrefs } from "./prefs.js";
import { loadSessionPrefs, updateSessionPrefs } from "./session-prefs.js";

const POLL_MS = 2000;
const SESSION_LIST_EVERY = 3; // 每 3 个 tick 刷一次会话列表（约 6s）

const el = (id) => document.getElementById(id);
const main = el("main");
const mainInner = el("main-inner");
const sessionList = el("session-list");
const panel = el("ev-panel");
const panelOverlay = el("ev-overlay");

const state = {
	scope: null,
	sessions: [],
		sessionListKey: "",
	sessionQuery: "",
	sourceMenuOpen: false,
	workspace: "trace",
	selectedId: null,
	data: null,
	etag: null,
	filters: presetFilters("all"),
	perspective: "all",
	perspectiveOpen: false,
	// 轮次排序：asc = 从旧到新（默认）/ desc = 从新到旧；「会话开始」不参与排序。真源是全局偏好 roundOrder
	roundOrder: "asc",
	// 主题树：treeId 非空时 main-inner 只渲染该树的轮次；trees 是 /api/trees 的缓存
	treeId: null,
	treeKeys: null,
	treeOverview: false,
	treeArchive: false,
	treeCollapsed: new Set(),
	treeIssueCollapsed: new Set(),
	treeFocusIssue: null,
	treeLabelWidth: 240,
	treeBranch: null,
	trees: [],
	treesAt: 0,
	treesStale: false,
	treesOverrideCount: 0,
	treesStaleOverrides: 0,
	treesExcluded: [],
	treesUncertainCount: 0,
	treesActiveJob: null,
	treesStats: null,
	treeMenu: null,
	treeError: "",
	splitJob: null,
	splitSnap: null,
	pendingSplit: null,
	// 拆分菜单（执行 / 状态）与状态面板（进行中 / 历史 / 对话）
	splitOpen: false,
	splitHistory: [],
	splitHistoryAt: 0,
	splitHistoryError: "",
	splitHistoryJobId: null,
	splitTrace: [],
	splitTraceJobId: null,
	splitTraceLoading: false,
	splitTraceSeq: 0,
	splitTraceOpen: new Set(),
	splitTraceSteps: new Set(),
	splitTraceTextOpen: new Set(),
	sortOpen: false,
	searchIndex: new TrajectorySearchIndex(),
	query: "",
	menuOpen: false,
	toolExcluded: new Set(),
	toolExcludeAll: false,
	toolNames: [],
	toolOrigins: {},
	toolOriginsAt: 0,
	toolOriginsLoading: false,
	toolOriginsMissAt: 0,
	submenuOpen: false,
	folded: new Set(),
	// 「全部收起」偏好已应用到哪个会话（source:id）：只在切换会话/刷新后首次投影时套用，不覆盖后续手动展开
	foldAppliedKey: "",
	// 整轮裁剪（轮序号）：模型上下文真的剔掉
	hiddenQs: new Set(),
	// 行级选中（对话/蒸馏模式下共享的上下文选择；轮头勾选态由它派生）
	selectedEvs: new Set(),
	// 当前选中集对应的 source:session 键（切会话时重载 session_ui.contextIds）
	chatCtxKey: null,
	// 单条裁剪（entry id）：模型上下文真的剔掉
	croppedEntries: new Set(),
	// 裁剪模式：只在开态时列表里才出现剪刀按钮；裁剪结果与它无关（服务端持久化）
	cropMode: false,
	// 蒸馏模式：只在开态时列表里才出现 checkbox（选中与裁剪是两套业务）
	distillMode: false,
	// 模型上下文编辑（模式 A）：是否可写 + 扩展当前会话已裁剪的轮（轮首 user entry id）
	canContextEdit: false,
	// 单条裁剪可写（模式 A 注入 onCropEntry）
	canCropEntry: false,
	hiddenUserIds: new Set(),
	deriveTargets: new Map(),
	deriveNames: new Map(),
	deriveFrom: null,
	revealEid: null,
	source: "pi",
	sources: [],
	sourceSel: {},
	collapsedGroupsBy: {},
	openId: null,
	openFull: null,
	openLightJson: "",
	// 「对话」侧栏的本地消息流已移除：由 chat.js 接管（SSE + 服务端线程）
	chatOpen: false,
	translated: false,
	translating: false,
	settingsOpen: false,
	copyOpen: false,
	pollingSession: false,
	pollingSessions: false,
	// 控制台桥状态：key = `${source}:${sessionId}`；与 live 文件活跃度分开
	consoles: new Map(),
	// 每会话的控制台计数（同一会话可能多座）：{ working, idle }，目录头标记用
	consoleCounts: new Map(),
	// 控制台原始列表（当前源）：未落盘新会话靠 projectPath 归到目录分组
	consoleRecords: [],
	// 会话列表本次渲染逻辑顺序（含收起分组）：Shift 区间选用
	sessionOrderIds: [],
	// 会话多选（Shift 范围 / Ctrl 增删）：右键可批量删除；普通点击清空
	multiSelSessions: new Set(),
	sessionAnchorId: null,
	consolesSource: null,
	consolesKey: "",
	pollingConsoles: false,
	tick: 0,
};

// 全局偏好：S2 起服务端 /api/prefs 是唯一真源；localStorage 只由 prefs.js 一次性迁移读取。
// 会话偏好：S3 起 session-prefs.js 管理 session_ui；旧 tw.chat* 只做一次性迁移。
const GLOBAL_PREF_SAVE_MS = 120;
let globalPrefs = {
	theme: "system",
	filters: presetFilters("all"),
	tools: { excluded: [], excludeAll: false },
	translate: { service: "bing", to: "zh-CN", mode: "bilingual" },
	// 「全部收起」习惯：全局偏好，切会话/刷新后仍按收起渲染
	foldAllRounds: false,
	// 轮次排序习惯：全局偏好，切会话/刷新后保持
	roundOrder: "asc",
	// 拆分用模型（"" = 仅规则）：全局偏好，设置对话框里选
	treeSplitModel: "",
	treeSplitBatchSize: 25,
	treeSplitExtraContext: false,
	treeSplitThinking: "off",
	chatOpen: false,
	chatWidth: 0,
	composerHeight: 0,
};
let prefsRevision = 0;
let prefsAvailable = false;
let prefsSaveTimer = null;
let pendingPrefsPatch = {};

// ---------------------------------------------------------------------------
// 主题（deepseek token 的暗色契约：body[data-ds-dark-theme]；偏好三态 light/dark/system）
// ---------------------------------------------------------------------------

const THEMES = ["system", "light", "dark"];
const THEME_LABEL = { system: "跟随系统", light: "浅色", dark: "深色" };
let themePref = "system";

function applyTheme() {
	const dark = themePref === "dark" || (themePref === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
	document.body.toggleAttribute("data-ds-dark-theme", dark);
	document.documentElement.dataset.dsThemeSource = themePref;
	document.documentElement.style.colorScheme = dark ? "dark" : "light";
}

function renderThemeButton() {
	const btn = el("theme-btn");
	btn.replaceChildren(svgIcon(themePref === "system" ? "auto" : themePref));
	const title = `主题：${THEME_LABEL[themePref]}（点击切换）`;
	btn.title = title;
	btn.setAttribute("aria-label", title);
}

function cycleTheme() {
	themePref = THEMES[(THEMES.indexOf(themePref) + 1) % THEMES.length];
	queueGlobalPrefs({ theme: themePref });
	applyTheme();
	renderThemeButton();
}

// ---------------------------------------------------------------------------
// DOM 构建助手
// ---------------------------------------------------------------------------

function appendChildren(node, children) {
	for (const child of children) {
		if (child === null || child === undefined || child === false || child === true) continue;
		if (Array.isArray(child)) appendChildren(node, child);
		else if (child instanceof Node) node.appendChild(child);
		else node.appendChild(document.createTextNode(String(child)));
	}
}

function h(tag, attrs = null, ...children) {
	const node = document.createElement(tag);
	if (attrs) {
		for (const [key, value] of Object.entries(attrs)) {
			if (value === undefined || value === null || value === false) continue;
			if (key === "class") node.className = value;
			else if (key === "text") node.textContent = String(value);
			else if (key === "dataset") Object.assign(node.dataset, value);
			else if (key.startsWith("on") && typeof value === "function") node.addEventListener(key.slice(2).toLowerCase(), value);
			else if (value === true) node.setAttribute(key, "");
			else node.setAttribute(key, String(value));
		}
	}
	appendChildren(node, children);
	return node;
}

/** 搜索分词（与索引查询一致）；空查询返回空数组表示不高亮。 */
function searchTerms() {
	return state.query.trim() ? state.query.trim().split(/\s+/) : [];
}

function preNode(text, extraClass = "", terms = []) {
	// terms 非空时命中关键词高亮（与列表行一致，词埋在长 JSON/输出里时一眼可见）
	return h(
		"pre",
		{ class: `code${extraClass ? ` ${extraClass}` : ""}` },
		...highlightNodes(String(text ?? ""), terms),
	);
}

function mdNode(text) {
	const wrapper = h("div", { class: "md" });
	const doc = new DOMParser().parseFromString(renderMarkdown(text), "text/html");
	// appendChild 会自动收养节点并从 doc.body 摘除，循环必然收敛
	while (doc.body.firstChild) wrapper.appendChild(doc.body.firstChild);
	// mermaid 占位在挂载后水合：rAF 一拍等调用方同步挂载完成（未挂载/被移除则跳过）
	requestAnimationFrame(() => hydrateMermaid(wrapper));
	return wrapper;
}

function muted(text) {
	return h("div", { class: "muted", text });
}

// 工具条图标（12×12，描边跟随字号颜色；deepseek 按钮形态：图标在左、名称在右）
const ICONS = {
	all: [
		["rect", { x: 1.5, y: 1.5, width: 3.6, height: 3.6, rx: 1 }],
		["rect", { x: 6.9, y: 1.5, width: 3.6, height: 3.6, rx: 1 }],
		["rect", { x: 1.5, y: 6.9, width: 3.6, height: 3.6, rx: 1 }],
		["rect", { x: 6.9, y: 6.9, width: 3.6, height: 3.6, rx: 1 }],
	],
	user: [
		["circle", { cx: 6, cy: 4, r: 2.2 }],
		["path", { d: "M2.2 10.8c.7-2.1 2.1-3.2 3.8-3.2s3.1 1.1 3.8 3.2" }],
	],
	thinking: [["path", { d: "M6 1.6 7.15 4.85 10.4 6 7.15 7.15 6 10.4 4.85 7.15 1.6 6 4.85 4.85z" }]],
	tools: [
		["rect", { x: 1.5, y: 2.5, width: 9, height: 7, rx: 1.5 }],
		["path", { d: "M4 5.2 5.4 6.6 4 8" }],
	],
	derive: [
		["circle", { cx: 3, cy: 2.6, r: 1.3 }],
		["circle", { cx: 9, cy: 2.6, r: 1.3 }],
		["circle", { cx: 9, cy: 9.4, r: 1.3 }],
		["path", { d: "M4.3 2.6h3.4M9 3.9v4.2" }],
	],
	text: [["path", { d: "M2 3.4h8M2 6h8M2 8.6h5" }]],
	compact: [
		["path", { d: "M6 1.4v2.6M4.5 2.8 6 4.3l1.5-1.5" }],
		["path", { d: "M2.6 6h6.8" }],
		["path", { d: "M6 10.6V8M4.5 9.2 6 7.7l1.5 1.5" }],
	],
	tree: [
		["circle", { cx: 2.4, cy: 6, r: 1.2 }],
		["circle", { cx: 9.2, cy: 2.6, r: 1.1 }],
		["circle", { cx: 9.2, cy: 9.4, r: 1.1 }],
		["path", { d: "M3.6 6h1.9V2.6h2.6M5.5 6v3.4h2.6" }],
	],
	archive: [
		["path", { d: "M2 3.2h8" }],
		["path", { d: "M2.8 3.2v7h6.4v-7" }],
		["path", { d: "M4.5 3.2V1.8h3v1.4M4.5 6h3" }],
	],
	eye: [
		["path", { d: "M1.4 6s1.8-3.2 4.6-3.2S10.6 6 10.6 6 8.8 9.2 6 9.2 1.4 6 1.4 6z" }],
		["circle", { cx: 6, cy: 6, r: 1.5 }],
	],
	context: [
		["path", { d: "M6 1.7 1.8 4.1 6 6.5l4.2-2.4z" }],
		["path", { d: "M1.8 7.1 6 9.5l4.2-2.4" }],
	],
	check: [["path", { d: "M2.6 6.3 4.9 8.7 9.4 3.6" }]],
	// 执行：实心三角（拆分菜单项）
	play: [["path", { d: "M3.6 2.2 9.4 6l-5.8 3.8z", fill: "currentColor", stroke: "none" }]],
	// 历史：时钟箭头（拆分历史）
	history: [
		["path", { d: "M2.2 3.8A4.4 4.4 0 1 1 1.8 6" }],
		["path", { d: "M1.6 1.8v2.4h2.4" }],
		["path", { d: "M6 3.6V6l1.8 1.2" }],
	],
	// 配置：齿轮（拆分菜单项）
	settings: [
		["path", { d: "M6 1.5l.5 1.05 1.15-.25.45 1.1 1.15.2-.15 1.15.95.65-.65.95.65.95-.95.65.15 1.15-1.15.2-.45 1.1-1.15-.25L6 10.5l-.5-1.05-1.15.25-.45-1.1-1.15-.2.15-1.15-.95-.65.65-.95-.65-.95.95-.65L2.8 3.6l1.15-.2.45-1.1 1.15.25z", fill: "none" }],
		["circle", { cx: 6, cy: 6, r: 1.5, fill: "none" }],
	],
	// 排序：上下双向箭头（轮次从旧到新／从新到旧）
	sort: [
		["path", { d: "M3.4 10.2V1.8M1.7 3.5 3.4 1.8 5.1 3.5" }],
		["path", { d: "M8.6 1.8v8.4M6.9 8.5 8.6 10.2 10.3 8.5" }],
	],
	// 剪刀：两个圆环把手 + 交叉刀刃（行/轮次的隐藏按钮）
	scissors: [
		["circle", { cx: 3, cy: 9.2, r: 1.7 }],
		["circle", { cx: 9, cy: 9.2, r: 1.7 }],
		["path", { d: "M4.15 8.05 9.3 2.2M7.85 8.05 2.7 2.2" }],
	],
	light: [
		["circle", { cx: 6, cy: 6, r: 2.5 }],
		["path", { d: "M6 .8v1.5M6 9.7v1.5M.8 6h1.5M9.7 6h1.5M2.4 2.4l1.06 1.06M8.54 8.54l1.06 1.06M9.6 2.4 8.54 3.46M3.46 8.54 2.4 9.6" }],
	],
	dark: [["path", { d: "M10.4 7.4A4.7 4.7 0 1 1 4.6 1.6a3.7 3.7 0 0 0 5.8 5.8z" }]],
	auto: [
		["circle", { cx: 6, cy: 6, r: 4.4 }],
		["path", { d: "M6 1.6a4.4 4.4 0 0 0 0 8.8z", fill: "currentColor", stroke: "none" }],
	],
};

function svgIcon(name, className = "tb-icon") {
	const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	svg.setAttribute("viewBox", "0 0 12 12");
	svg.setAttribute("aria-hidden", "true");
	svg.setAttribute("class", className);
	for (const [tag, attrs] of ICONS[name] ?? []) {
		const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
		for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
		svg.appendChild(node);
	}
	return svg;
}

// ---------------------------------------------------------------------------
// 持久化
// ---------------------------------------------------------------------------

function applyFiltersPref(value) {
	const saved = value && typeof value === "object" && !Array.isArray(value) ? value : {};
	state.filters = { ...presetFilters("all"), ...saved, tools: true };
}

function applyToolsPref(value) {
	const saved = normalizeToolsPrefs(value);
	state.toolExcluded = new Set(saved.excluded);
	state.toolExcludeAll = saved.excludeAll;
}

function applyTranslatePref(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	if (TRANSLATE_SERVICES.some(([v]) => v === value.service)) transPrefs.service = value.service;
	if (TRANSLATE_LANGS.some(([v]) => v === value.to)) transPrefs.to = value.to;
	if (TRANSLATE_MODES.some(([v]) => v === value.mode)) transPrefs.mode = value.mode;
}

function applyGlobalPrefs(global) {
	const normalized = normalizeGlobalPrefs(global);
	if (normalized.filters) applyFiltersPref(normalized.filters);
	if (normalized.tools) applyToolsPref(normalized.tools);
	if (normalized.translate) applyTranslatePref(normalized.translate);
	if (normalized.theme) themePref = normalized.theme;
	if (normalized.perspective) state.perspective = normalized.perspective;
	if (typeof normalized.foldAllRounds === "boolean") globalPrefs.foldAllRounds = normalized.foldAllRounds;
	if (normalized.roundOrder) {
		state.roundOrder = normalized.roundOrder;
		updateSortButton();
	}
	if (typeof normalized.treeSplitModel === "string") globalPrefs.treeSplitModel = normalized.treeSplitModel;
	if (Number.isFinite(Number(normalized.treeSplitBatchSize))) globalPrefs.treeSplitBatchSize = Math.min(100, Math.max(5, Math.round(Number(normalized.treeSplitBatchSize))));
	if (typeof normalized.treeSplitExtraContext === "boolean") globalPrefs.treeSplitExtraContext = normalized.treeSplitExtraContext;
	if (normalized.treeSplitThinking) globalPrefs.treeSplitThinking = normalized.treeSplitThinking;
	if (typeof normalized.chatOpen === "boolean") globalPrefs.chatOpen = normalized.chatOpen;
	if (normalized.chatWidth !== undefined) globalPrefs.chatWidth = normalized.chatWidth;
	if (normalized.composerHeight !== undefined) globalPrefs.composerHeight = normalized.composerHeight;
	globalPrefs = { ...globalPrefs, ...normalized };
	applyTheme();
	renderThemeButton();
}

/** 局部更新内存状态并防抖写 `/api/prefs`；服务端不可用时只保留当前页面状态。 */
function queueGlobalPrefs(patch) {
	const normalized = normalizeGlobalPrefs(patch);
	if (Object.keys(normalized).length === 0) return;
	globalPrefs = { ...globalPrefs, ...normalized };
	if (!prefsAvailable) return;
	pendingPrefsPatch = { ...pendingPrefsPatch, ...normalized };
	if (prefsSaveTimer) clearTimeout(prefsSaveTimer);
	prefsSaveTimer = setTimeout(() => {
		prefsSaveTimer = null;
		void flushGlobalPrefs();
	}, GLOBAL_PREF_SAVE_MS);
}

async function flushGlobalPrefs(keepalive = false) {
	if (prefsSaveTimer) {
		clearTimeout(prefsSaveTimer);
		prefsSaveTimer = null;
	}
	if (!prefsAvailable) {
		pendingPrefsPatch = {};
		return;
	}
	const patch = pendingPrefsPatch;
	pendingPrefsPatch = {};
	if (Object.keys(patch).length === 0) return;
	try {
		const res = await fetch("/api/prefs", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ global: patch }),
			keepalive,
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const saved = await res.json();
		prefsRevision = Number(saved.revision) || prefsRevision;
	} catch (err) {
		pendingPrefsPatch = { ...patch, ...pendingPrefsPatch };
		console.error(`[prefs] 偏好保存失败：${err.message}`);
	}
}

async function initGlobalPrefs() {
	let loaded = null;
	try {
		const res = await fetch("/api/prefs", { headers: { accept: "application/json" } });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		loaded = await res.json();
		prefsRevision = Number(loaded?.revision) || 0;
		prefsAvailable = true;
	} catch {
		loaded = null;
		prefsAvailable = false;
	}

	// 服务端 revision=0 才导入旧 Origin 的全局键；已有状态时旧值一律忽略。
	if (loaded && prefsRevision === 0) {
		const legacy = readLegacyGlobalPrefs();
		if (Object.keys(legacy).length) {
			try {
				const res = await fetch("/api/prefs", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ global: legacy }),
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const saved = await res.json();
				prefsRevision = Number(saved.revision) || 1;
				loaded = { ...loaded, global: saved.global };
				clearLegacyGlobalPrefs();
			} catch {
				prefsAvailable = false;
				loaded = { ...loaded, global: { ...(loaded.global ?? {}), ...legacy } };
			}
		}
	}
	applyGlobalPrefs(loaded?.global ?? {});
}

function saveFilters() {
	queueGlobalPrefs({ filters: state.filters });
}

function saveTranslatePrefs() {
	queueGlobalPrefs({ translate: transPrefs });
}

function saveToolsPrefs() {
	queueGlobalPrefs({ tools: { excluded: [...state.toolExcluded], excludeAll: state.toolExcludeAll } });
}

// 页面关闭时把最后一个防抖窗口内的改动带出去（服务端可用时）。
window.addEventListener("pagehide", () => {
	if (prefsSaveTimer) {
		clearTimeout(prefsSaveTimer);
		prefsSaveTimer = null;
	}
	if (prefsAvailable && Object.keys(pendingPrefsPatch).length) void flushGlobalPrefs(true);
});

// ---------------------------------------------------------------------------
// 顶部
// ---------------------------------------------------------------------------

function setSync(text, kind) {
	el("sync").textContent = text;
	el("sync-dot").className = `dot ${kind ?? ""}`;
}

function renderTopbar() {
	// 会话头部信息（原 topbar session-meta）：标题 + cwd，完整统计留在 title 悬停
	const meta = state.data?.meta;
	const title = el("trace-intro-title");
	const sub = el("trace-intro-sub");
	if (!meta) {
		title.textContent = "选择一个会话查看轨迹";
		title.title = "";
		sub.textContent = "";
		return;
	}
	const bits = [
		`${meta.questionCount} 问`,
		`${meta.entryCount} 条目`,
		meta.totals?.tools ? `${meta.totals.tools} 工具` : "",
		fmtTokens(meta.totals?.tokens) ? `${fmtTokens(meta.totals.tokens)} tok` : "",
		meta.totals?.durationMs ? formatDurationMillis(meta.totals.durationMs) : "",
		meta.updatedAt ? `最后更新 ${fmtTime(Date.parse(meta.updatedAt))}` : "",
	];
	title.textContent = meta.name || meta.cwd || meta.file;
	title.title = bits.filter(Boolean).join(" · ");
	// 有名字时 sub 放 cwd；无名字时标题已用 cwd，避免重复
	sub.textContent = meta.name ? meta.cwd ?? "" : "";
	sub.title = meta.file ?? "";
}

// ---------------------------------------------------------------------------
// 会话栏
// ---------------------------------------------------------------------------

/** 当前源的折叠分组集合（按源隔离，切源不串）。 */
function groupSet() {
	if (!state.collapsedGroupsBy[state.source]) state.collapsedGroupsBy[state.source] = new Set();
	return state.collapsedGroupsBy[state.source];
}

function sessionItem(session) {
	const title = session.name || session.firstMessage || "(空会话)";
	const sub = [`#${String(session.id).slice(0, 8)}`, fmtBytes(session.size)].filter(Boolean).join(" · ");
	const multi = state.multiSelSessions.has(session.id);
		const consoleInfo = state.consoles.get(`${state.source}:${session.id}`);
	const consoleState = consoleInfo?.state;
	const consoleLabel = consoleStatusLabel(consoleState);
	return h(
		"button",
		{ class: `session-item${session.id === state.selectedId ? " active" : ""}${multi ? " is-multi" : ""}`, dataset: { id: session.id }, title: session.file ?? "" },
		h(
			"span",
			{ class: "session-title" },
			session.live ? h("span", { class: "live-dot" }) : null,
			consoleState
				? h("span", {
						class: `console-badge is-${consoleState}`,
						role: "img",
						"aria-label": consoleLabel,
						title: `${consoleLabel}${consoleInfo.pid ? `（PID ${consoleInfo.pid}）` : ""}`,
					})
				: null,
			h("span", { class: "session-name", text: title }),
		),
		h("span", { class: "session-time", text: fmtRelative(session.modified) }),
		h("span", { class: "session-sub", text: sub }),
	);
}

/** 会话列表可见集：codex 源隐藏子 agent 会话与 Guardian 审批线程（固定主线）；
 * 侧栏搜索按名称／首问／项目路径／id 前端过滤。 */
function visibleSessions() {
	let list = state.sessions;
	if (state.source === "codex") list = list.filter((s) => s.threadSource !== "subagent" && s.threadSource !== "guardian_review");
	const q = state.sessionQuery.trim().toLowerCase();
	if (q) {
		list = list.filter((s) =>
			[s.name, s.firstMessage, s.projectPath, s.id].some((v) => typeof v === "string" && v.toLowerCase().includes(q)),
		);
	}
	return list;
}

/** 当前可见的分组 key（只有 all 范围按项目分组；本项目范围是平铺列表）。 */
function groupKeys() {
	if (state.scope !== "all") return [];
	return groupSessions(visibleSessions()).map((group) => group.key);
}

/** 同步表头的分组总开关：没有项目分组（本项目范围）时置灰但仍显示标题，全部收起时显示折叠态。 */
function updateGroupsToggle() {
	const btn = el("groups-toggle");
	const keys = groupKeys();
	const hasGroups = keys.length > 0;
	btn.disabled = !hasGroups;
	const collapsedCount = keys.filter((key) => groupSet().has(key)).length;
	const expanded = !hasGroups || collapsedCount < keys.length;
	btn.setAttribute("aria-expanded", String(expanded));
	let label = "本项目范围没有项目分组";
	if (hasGroups) label = expanded ? "收起所有分组" : "展开所有分组";
	btn.title = label;
	btn.querySelector(".section-chev").textContent = expanded ? "▾" : "▸";
}

/** 当前源的控制台状态查询：session → idle | working | null（未接入控制台）。 */
function consoleStateOf(session) {
	return state.consoles.get(`${state.source}:${session.id}`)?.state ?? null;
}

function renderSessions() {
	const sessions = visibleSessions();
	// 已消失的会话（被删/被移除）从多选集里剪掉，避免残留 id 进批量删除
	const knownIds = new Set(state.sessions.map((s) => s.id));
	for (const id of state.multiSelSessions) if (!knownIds.has(id)) state.multiSelSessions.delete(id);
	// 渲染顺序（含收起分组里的会话）：Shift 区间选按它算，不靠 DOM（收起的分组没有节点）
	const orderIds = [];
	el("source-session-count").textContent = String(sessions.length);
	const nodes = [];
	if (state.scope === "all") {
		// 新 TUI 首条消息前会话文件未落盘、进不了会话列表：控制台按 projectPath 归到同目录分组，
		// 否则新开一座控制台要等发出第一条消息才能在目录头上看到 +1
		const extraByProject = new Map();
		for (const rec of state.consoleRecords) {
			if (knownIds.has(rec.sessionId)) continue;
			const key = rec.projectPath || "";
			const c = extraByProject.get(key) ?? { working: 0, idle: 0 };
			if (rec.state === "working") c.working++;
			else c.idle++;
			extraByProject.set(key, c);
		}
		// 目录状态列表（排序与标记共用）：已列会话的控制台（按座） ∪ 未落盘新会话的控制台
		const statesOf = (group) => {
			const states = [];
			for (const s of group.sessions) {
				const c = state.consoleCounts.get(`${state.source}:${s.id}`);
				if (!c) continue;
				for (let i = 0; i < c.working; i++) states.push("working");
				for (let i = 0; i < c.idle; i++) states.push("idle");
			}
			const extra = extraByProject.get(group.key);
			if (extra) {
				for (let i = 0; i < extra.working; i++) states.push("working");
				for (let i = 0; i < extra.idle; i++) states.push("idle");
			}
			return states;
		};
		// 目录中有控制台的排前，其中含活跃对话的更前；组内会话也是控制台优先
		for (const group of sortGroupsByConsole(groupSessions(sessions), statesOf)) {
			const states = statesOf(group);
			const counts = { working: states.filter((s) => s === "working").length, idle: states.filter((s) => s === "idle").length };
			// 分组头可点击折叠（deepseek Menu 的 ▸ 箭头语义）：目录名用链接色高亮
			const collapsed = groupSet().has(group.key);
			nodes.push(
				h(
					"button",
					{
						class: "project-head",
						type: "button",
						title: group.key,
						dataset: { group: group.key },
						"aria-expanded": String(!collapsed),
					},
					h("span", { class: "project-chev", "aria-hidden": "true", text: "▸" }),
					h("span", { class: "project-path", text: group.label }),
					// 收起也能看出该目录接入过控制台：实心＝正在对话（working），空心＝已接入（空闲），两种可同时出现
					counts.working
						? h("span", {
								class: "project-console is-working",
								role: "img",
								"aria-label": `本目录 ${counts.working} 座控制台正在对话`,
								title: `本目录 ${counts.working} 座控制台正在对话`,
								text: String(counts.working),
							})
						: null,
					counts.idle
						? h("span", {
								class: "project-console",
								role: "img",
								"aria-label": `本目录 ${counts.idle} 座控制台已接入（空闲）`,
								title: `本目录 ${counts.idle} 座控制台已接入（空闲）`,
								text: String(counts.idle),
							})
						: null,
					h("span", { class: "project-count", text: String(group.sessions.length) }),
				),
			);
			// 排序在折叠判断之前算：Shift 区间选要包含收起分组里的会话，逻辑顺序存进 sessionOrderIds
			const ordered = sortSessionsByConsole(group.sessions, consoleStateOf);
			for (const session of ordered) orderIds.push(session.id);
			if (!collapsed) for (const session of ordered) nodes.push(sessionItem(session));
		}
	} else {
		// 本项目范围是平铺列表：同样是控制台优先，再按最近活跃
		for (const session of sortSessionsByConsole(sessions, consoleStateOf)) {
			orderIds.push(session.id);
			nodes.push(sessionItem(session));
		}
	}
	state.sessionOrderIds = orderIds;
	sessionList.replaceChildren(...nodes);
	updateGroupsToggle();
	updateDeriveButtons();
}

// ---------------------------------------------------------------------------
// 派生行（codex）：spawn_agent 调用 ↔ 派生出的子会话
// 派生不是独立视图：它就是发生那一轮里的一行，点击进入对应子会话轨迹。
// ---------------------------------------------------------------------------

/** 当前会话的任务名（主会话为 /root）：派生行只有短名参数时用它拼完整路径。 */
function currentTaskName() {
	return state.sessions.find((s) => s.id === state.selectedId)?.taskName ?? "/root";
}

/** 当前会话所在派生树：非 codex 源或树下无任务节点时为 null。 */
function currentDeriveInfo() {
	return state.source === "codex" ? deriveInfo(state.sessions, state.selectedId) : null;
}

/** 同步「⟨ 主会话」按钮：当前不在树根（派生树某层）或刚从派生行跳过来时出现。 */
function updateDeriveButtons() {
	const info = currentDeriveInfo();
	el("back-main").hidden = !((info && info.path.length > 1) || state.deriveFrom);
}

/** 重算派生行映射：事件 id → 子会话 id、事件 id → 完整任务名（配不上的按普通工具行渲染）。
 * 返回映射是否发生变化（会话列表新增子会话时调用方据此决定要不要重绘轨迹）。 */
function syncDeriveTargets() {
	const previous = state.deriveTargets;
	const names = new Map();
	state.deriveTargets = new Map();
	state.deriveNames = names;
	if (state.source !== "codex") return previous.size > 0;
	const parent = currentTaskName();
	state.deriveTargets = deriveTargets(state.sessions, state.data?.questions, parent);
	for (const q of state.data?.questions ?? []) {
		for (const ev of q.events ?? []) {
			if (ev.kind !== "tool" || ev.tool?.name !== DERIVE_TOOL) continue;
			const name = deriveTaskName(ev, parent);
			if (name) names.set(ev.id, name);
		}
	}
	const changed = previous.size !== state.deriveTargets.size || [...state.deriveTargets].some(([id, target]) => previous.get(id) !== target);
	return changed;
}

/** 返回主会话时定位回派生那一行：滚到视野中央并短暂高亮。 */
function revealEvent(eid) {
	state.revealEid = null;
	const node = mainInner.querySelector(`[data-eid="${eid}"]`);
	if (!node) return;
	// behavior 必须显式 instant：#main 的 scroll-behavior 是 smooth，平滑滚动会被下一次轮询重绘打断（后台标签还会整个卡住）
	node.scrollIntoView({ block: "center", behavior: "instant" });
	node.classList.add("is-revealed");
	setTimeout(() => node.classList.remove("is-revealed"), 1600);
}

// ---------------------------------------------------------------------------
// 过滤面板
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 工具条（deepseek 工具栏形态：轮次折叠 + 过滤菜单）
// ---------------------------------------------------------------------------

/** 过滤菜单里可开关的类型（工具走子菜单，不是开关）。 */
const TOGGLE_GROUPS = ["user", "thinking", "text", "answer", "compact", "context", "error", "approval"];

/** 视角菜单项：值 → 标签/说明（与 lib.PERSPECTIVE_VALUES 对齐）。 */
const PERSPECTIVE_OPTIONS = [
	{ value: "all", label: "全量", title: "显示文件里的全部条目（含已被压缩的历史）" },
	{ value: "model", label: "模型", title: "只看模型当前上下文：压缩摘要＋其后未被裁剪的条目" },
];

/** 轮次排序菜单：值 → 标签/说明（「会话开始」不参与排序，恒在最前）。 */
const ROUND_ORDER_OPTIONS = [
	{ value: "asc", label: "从旧到新", title: "按轮次先后排列（默认）" },
	{ value: "desc", label: "从新到旧", title: "最新的一轮排在最前" },
];

/** 过滤菜单：显示类型勾选（照 deepseek Menu 的紧凑卡与选中语义）；工具行是带子菜单入口的行。 */
function renderFilterMenu() {
	const nodes = [h("div", { class: "menu-label", role: "presentation", text: "显示类型" })];
	for (const [group, label] of Object.entries(GROUP_LABELS)) {
		if (group === "tools") {
			// 工具行不再是开关，而是子菜单父行（照 deepseek：menuitem + aria-haspopup，hover/点击进入）
			const row = h(
				"button",
				{
					class: "menu-item",
					type: "button",
					role: "menuitem",
					"aria-haspopup": "menu",
					"aria-expanded": String(state.submenuOpen),
					dataset: { submenu: "tools" },
				},
				svgIcon(group, "menu-item-icon"),
				h("span", { class: "menu-item-label", text: label }),
				h("span", { class: "menu-chev", "aria-hidden": "true", text: "▸" }),
			);
			// 包一层容器：hover 行或子菜单都保持打开（照 deepseek 子菜单的指针桥）
			const wrap = h("div", { class: "menu-item-wrap" }, row, buildToolSubmenu());
			let hoverTimer;
			wrap.addEventListener("mouseenter", () => {
				clearTimeout(hoverTimer);
				hoverTimer = setTimeout(() => setSubmenuOpen(true), 150);
			});
			wrap.addEventListener("mouseleave", () => {
				clearTimeout(hoverTimer);
				hoverTimer = setTimeout(() => setSubmenuOpen(false), 150);
			});
			nodes.push(wrap);
			continue;
		}
		const checked = state.filters[group] !== false;
		nodes.push(
			h(
				"button",
				{ class: "menu-item", type: "button", role: "menuitemcheckbox", "aria-checked": String(checked), dataset: { group } },
				svgIcon(group, "menu-item-icon"),
				h("span", { class: "menu-item-label", text: label }),
				checked ? svgIcon("check", "menu-check") : null,
			),
		);
	}
	el("filter-menu").replaceChildren(...nodes);
}

/** 工具子菜单：全部 + 工具名（按归属分组，空分组不渲染；勾选态 = 未排除）。 */
function buildToolSubmenu() {
	const itemNodes = [submenuItem("", "全部", allToolsIncluded(state.toolNames, state.toolExcluded))];
	for (const group of groupToolNames(state.toolNames, state.toolOrigins)) {
		itemNodes.push(h("div", { class: "menu-label", role: "presentation", text: group.label }));
		for (const name of group.names) itemNodes.push(submenuItem(name, name, !state.toolExcluded.has(name)));
	}
	// 内层视口承载滚动：卡片本体不设 overflow，保留左侧 10px 命中桥
	return h("div", { class: "menu submenu", id: "tool-submenu", role: "menu", hidden: true }, h("div", { class: "menu-viewport" }, ...itemNodes));
}

/** 拉取工具归属映射（模式 A：pi 精确映射 + 扫描合并；模式 B：静态扫描），缓存 5 分钟；force 跳过缓存。 */
const TOOL_ORIGINS_TTL_MS = 5 * 60_000;
async function ensureToolOrigins(force = false) {
	if (state.toolOriginsLoading) return;
	if (!force && state.toolOriginsAt && Date.now() - state.toolOriginsAt < TOOL_ORIGINS_TTL_MS) return;
	state.toolOriginsLoading = true;
	try {
		const res = await fetch(`/api/tool-origins?source=${encodeURIComponent(state.source)}`);
		if (res.ok) {
			const payload = await res.json();
			state.toolOrigins = payload.tools ?? {};
			state.toolOriginsAt = Date.now();
		}
	} catch {
		/* 归属不可用时全部落「未识别」 */
	} finally {
		state.toolOriginsLoading = false;
	}
}

function submenuItem(toolName, label, checked) {
	return h(
		"button",
		{ class: "menu-item", type: "button", role: "menuitemcheckbox", "aria-checked": String(checked), dataset: { tool: toolName } },
		h("span", { class: "menu-item-label", text: label }),
		checked ? svgIcon("check", "menu-check") : null,
	);
}

/** 同步当前会话可见工具：不删除全局排除集里的未知工具名；excludeAll 下新工具默认排除。 */
function syncToolNames() {
	const names = collectToolNames(state.data?.questions ?? []);
	const changed = names.length !== state.toolNames.length || names.some((name, i) => name !== state.toolNames[i]);
	if (changed) state.toolNames = names;
	// 排除集是全局习惯：当前会话不存在的工具名保留，不在这里清洗。
	let exclusionChanged = false;
	if (state.toolExcludeAll) {
		for (const name of names) {
			if (!state.toolExcluded.has(name)) {
				state.toolExcluded.add(name);
				exclusionChanged = true;
			}
		}
	}
	if (exclusionChanged) saveToolsPrefs();
	return changed || exclusionChanged;
}

function setSubmenuOpen(open, focusFirst = false) {
	const next = state.menuOpen && open;
	state.submenuOpen = next;
	const submenu = el("tool-submenu");
	if (!submenu) return;
	submenu.hidden = !next;
	el("filter-menu").querySelector('button[data-submenu="tools"]')?.setAttribute("aria-expanded", String(next));
	if (next && focusFirst) submenu.querySelector('button[role^="menuitem"]')?.focus();
}

/** 原地更新子菜单勾选态（空集时「全部」勾选）。 */
function updateSubmenuChecks() {
	const submenu = el("tool-submenu");
	if (!submenu) return;
	for (const item of submenu.querySelectorAll('button[role^="menuitem"]')) {
		const name = item.dataset.tool ?? "";
		const checked = name === "" ? allToolsIncluded(state.toolNames, state.toolExcluded) : !state.toolExcluded.has(name);
		item.setAttribute("aria-checked", String(checked));
		const existing = item.querySelector(".menu-check");
		if (checked && !existing) item.appendChild(svgIcon("check", "menu-check"));
		else if (!checked && existing) existing.remove();
	}
}

/** 原地同步勾选态（不重建 DOM：重建会把点击目标摘出文档，导致文档级监听误判为“点外部”而关菜单）。 */
function syncFilterItems() {
	for (const group of Object.keys(GROUP_LABELS)) {
		if (group === "tools") continue; // 工具行是子菜单入口，不再是开关
		const item = el("filter-menu").querySelector(`button[data-group="${group}"]`);
		if (!item) continue;
		const checked = state.filters[group] !== false;
		item.setAttribute("aria-checked", String(checked));
		const existing = item.querySelector(".menu-check");
		if (checked && !existing) item.appendChild(svgIcon("check", "menu-check"));
		else if (!checked && existing) existing.remove();
	}
}

function updateFilterButton() {
	const groups = TOGGLE_GROUPS;
	const on = groups.filter((g) => state.filters[g] !== false).length;
	el("filter-label").textContent = on === groups.length ? "过滤" : `过滤 ${on}/${groups.length}`;
	el("filter-btn").setAttribute("aria-expanded", String(state.menuOpen));
	el("filter-btn").title = on === groups.length ? "过滤显示的类型" : `过滤显示的类型（当前显示 ${on}/${groups.length}）`;
}

function renderToolbar() {
	renderFilterMenu();
	updateFilterButton();
	updateSortButton();
	updatePerspectiveButton();
	updateFoldAll();
	updateCropButton();
	updateDistillButton();
}

/** 裁剪模式开关：只在开态时列表里才出现剪刀；裁剪结果本身与服务端持久化，不受开关影响。 */
function setCropMode(on) {
	state.cropMode = on;
	updateCropButton();
	renderMain();
}

/** 蒸馏模式开关：只在开态时列表里才出现 checkbox（勾选要蒸馏的条目）。 */
function setDistillMode(on) {
	state.distillMode = on;
	updateDistillButton();
	renderMain();
}

/** 仅蒸馏模式显示勾选列；chat 模式 chips 可删不可加。 */
function selectMode() {
	return state.distillMode;
}

function updateCropButton() {
	const btn = el("crop-btn");
	btn.setAttribute("aria-pressed", String(state.cropMode));
	btn.title = state.cropMode ? "退出裁剪模式（已裁剪的保持裁剪）" : "裁剪模式：把对话从模型上下文剪掉";
	// 模式态要看得出来：按钮文字变成「裁剪中」（开态配色见 CSS）
	el("crop-label").textContent = state.cropMode ? "裁剪中" : "裁剪";
}

function updateDistillButton() {
	const btn = el("distill-btn");
	btn.setAttribute("aria-pressed", String(state.distillMode));
	btn.title = state.distillMode ? `退出蒸馏模式（已勾选 ${state.selectedEvs.size} 条）` : "蒸馏模式：勾选要蒸馏的条目";
	el("distill-label").textContent = state.distillMode ? "蒸馏中" : "蒸馏";
}

function setMenuOpen(open) {
	state.menuOpen = open;
	el("filter-menu").hidden = !open;
	el("filter-btn").setAttribute("aria-expanded", String(open));
	if (!open) {
		setSubmenuOpen(false);
		return;
	}
	// 每次打开时同步工具名并重建菜单：会话新出现的工具能进子菜单
	syncToolNames();
	renderFilterMenu();
	el("filter-menu").querySelector('button[role^="menuitem"]')?.focus();
}

/**
 * 视图菜单：两级。
 *   通用 ▸ 全量／模型     —— 所有轮次 + 视角
 *   主题 ▸ 全量／模型     —— 主题总览/树内视图 + 视角
 */
function renderPerspectiveMenu() {
	const inTopics = state.treeOverview || Boolean(state.treeId);
	const nodes = [h("div", { class: "menu-label", role: "presentation", text: "视图" })];
	const submenu = (mode, label) => {
		const wrap = h("div", { class: "menu-root perspective-sub" });
		const parent = h(
			"button",
			{ class: "menu-item perspective-parent", type: "button", role: "menuitem", "aria-haspopup": "menu", "aria-expanded": "false", dataset: { mode } },
			h("span", { class: "menu-item-label", text: label }),
			h("span", { class: "perspective-arrow", "aria-hidden": "true", text: "▸" }),
		);
		const sub = h("div", { class: "menu perspective-submenu", role: "menu", hidden: true });
		for (const opt of PERSPECTIVE_OPTIONS) {
			const checked = (mode === "topics" ? inTopics && !state.treeArchive : !inTopics) && state.perspective === opt.value;
			sub.append(
				h(
					"button",
					{ class: "menu-item", type: "button", role: "menuitemradio", "aria-checked": String(checked), dataset: { mode, perspective: opt.value }, title: opt.title },
					svgIcon(opt.value === "model" ? "eye" : "all", "menu-item-icon"),
					h("span", { class: "menu-item-label", text: opt.label }),
					checked ? svgIcon("check", "menu-check") : null,
				),
			);
		}
		if (mode === "topics") {
			sub.append(
				h(
					"button",
					{
						class: "menu-item",
						type: "button",
						role: "menuitemradio",
						"aria-checked": String(state.treeArchive),
						dataset: { mode: "topics", archive: "1" },
						title: "查看不参与问题的轮次（已移出）",
					},
					svgIcon("archive", "menu-item-icon"),
					h("span", { class: "menu-item-label", text: "已移出" }),
					state.treeArchive ? svgIcon("check", "menu-check") : null,
				),
			);
		}
		wrap.append(parent, sub);
		return wrap;
	};
	const general = submenu("general", "通用");
	const topics = submenu("topics", "问题");
	general.querySelector(".perspective-parent").prepend(svgIcon("all", "menu-item-icon"));
	topics.querySelector(".perspective-parent").prepend(svgIcon("tree", "menu-item-icon"));
	nodes.push(general, topics);
	el("perspective-menu").replaceChildren(...nodes);
}

/** 二级菜单展开/收起（hover 与点击都能用；同级只有一个展开）。 */
function setPerspectiveSubOpen(wrapper, open) {
	if (!wrapper) return;
	for (const other of el("perspective-menu").querySelectorAll(".perspective-sub")) {
		if (other === wrapper) continue;
		other.querySelector(".perspective-submenu").hidden = true;
		other.querySelector(".perspective-parent").setAttribute("aria-expanded", "false");
	}
	wrapper.querySelector(".perspective-submenu").hidden = !open;
	wrapper.querySelector(".perspective-parent").setAttribute("aria-expanded", String(open));
}

/**
 * 一级菜单点击：立即切换视图（通用 = 所有轮次，主题 = 主题总览）。
 * value 省略时保持当前视角。
 */
function applyViewMode(mode, value) {
	if (mode === "topics" && value === "archive") {
		openTreeArchive();
		return;
	}
	if (value && PERSPECTIVE_OPTIONS.some((opt) => opt.value === value)) {
		state.perspective = value;
		queueGlobalPrefs({ perspective: value });
	}
	if (mode === "topics") {
		openTopics();
	} else {
		state.treeOverview = false;
		state.treeArchive = false;
		state.treeId = null;
		state.treeKeys = null;
		state.treeBranch = null;
		updatePerspectiveButton();
		renderMain();
		main.scrollTop = 0;
	}
}

/** 二级菜单：只换视角，保持当前层级（通用 / 主题总览 / 树内视图都不跳）。 */
function setViewPerspective(value) {
	if (!PERSPECTIVE_OPTIONS.some((opt) => opt.value === value)) return;
	if (state.perspective === value) return;
	state.perspective = value;
	queueGlobalPrefs({ perspective: value });
	updatePerspectiveButton();
	renderMain();
}

function setPerspectiveMenuOpen(open) {
	state.perspectiveOpen = open;
	el("perspective-menu").hidden = !open;
	el("perspective-btn").setAttribute("aria-expanded", String(open));
	if (open) {
		renderPerspectiveMenu();
		// 每次打开菜单都拉一次：拆分/覆盖后立刻反映，不依赖 TTL
		void loadTrees(true).then(() => {
			if (state.perspectiveOpen) renderPerspectiveMenu();
		});
		el("perspective-menu").querySelector('button[role^="menuitem"]')?.focus();
	}
}

function updatePerspectiveButton() {
	const opt = PERSPECTIVE_OPTIONS.find((o) => o.value === state.perspective) ?? PERSPECTIVE_OPTIONS[0];
	const tree = state.treeId ? state.trees.find((item) => item.id === state.treeId) : null;
	const inTopics = state.treeOverview || Boolean(tree) || state.treeArchive;
	el("perspective-label").textContent = "视图";
	el("perspective-btn").title = tree
		? `当前问题：${tree.title}（点开切换）`
		: state.treeArchive
			? "已移出的轮次（点开切换）"
			: state.treeOverview
				? "问题总览（点开切换）"
				: `切换视图（当前：${opt.label}）：${opt.title}`;
	const crumb = el("tree-crumb");
	if (!crumb) return;
	// 总览把「问题树 + 刻车」提到顶部，替掉「主题」面包屑行（刻度跨多棵树共用）
	crumb.hidden = !inTopics || state.treeOverview;
	if (!inTopics) {
		const chips = el("tree-crumb-chips");
		if (chips) {
			chips.replaceChildren();
			chips.hidden = true;
		}
		return;
	}
	const title = el("tree-crumb-title");
	const branch = state.treeBranch;
	// 树视图由 chips 充当面包屑（根问题标题即当前主题），不再单独显示「主题：…」
	title.hidden = Boolean(tree);
	if (tree) title.textContent = "";
	else title.textContent = state.treeArchive ? "已移出" : "问题";
	const chips = el("tree-crumb-chips");
	if (chips) {
		if (tree) renderTreeCrumbChips(chips, tree, branch);
		else {
			chips.replaceChildren();
			chips.hidden = true;
		}
	}
}

/** 主题内轨迹视图的面包屑 chips：问题总览 › 根问题 › 当前分支路径（祖先到当前问题），就地切换。 */
function renderTreeCrumbChips(container, tree, branch) {
	const layout = layoutProblemTree(tree);
	const activeIssue = branch?.issueId ?? null;
	const byId = new Map(layout.issues.map((issue) => [issue.id, issue]));
	const root = byId.get(tree.id) ?? layout.issues[0];
	if (!root) {
		container.replaceChildren();
		container.hidden = true;
		return;
	}
	const chip = (issue) => {
		const isRoot = issue === root;
		// 根 chip：看整棵树、或分支就是根本身（点的轮次属于根问题）时为当前
		const active = isRoot ? !activeIssue || activeIssue === issue.id : activeIssue === issue.id;
		const color = layout.colorOfIssue.get(issue.id) ?? "";
		return h(
			"button",
			{
				class: `tree-crumb-chip${active ? " is-active" : ""}`,
				type: "button",
				title: isRoot ? "整棵树（不跳转轮次）" : issue.goal || issue.title,
				onclick: () => (isRoot ? enterTree(tree.id, null, null) : enterTree(tree.id, Number(issue.firstQ) || 0, issue.id)),
			},
			h("span", { class: "tree-crumb-chip-dot", style: color ? `background:${color}` : "" }),
			h("span", { class: "tree-crumb-chip-name", text: issue.title }),
		);
	};
	// 最上层固定是总览（不是问题，无色点）：根问题本身就是顶层，没有它就看不到层级、也没有向上的入口
	const overview = h(
		"button",
		{ class: "tree-crumb-chip", type: "button", title: "回到问题总览", onclick: () => openTopics() },
		h("span", { class: "tree-crumb-chip-name", text: "问题总览" }),
	);
	const nodes = [overview, chip(root)];
	if (activeIssue) {
		// 只看当前分支的路径：根 + 各级祖先 + 当前问题，隐藏兄弟分支
		const path = [];
		let cursor = byId.get(activeIssue);
		while (cursor && cursor.id !== root.id) {
			path.unshift(cursor);
			cursor = byId.get(cursor.parentId);
		}
		for (const issue of path) nodes.push(chip(issue));
	} else {
		for (const issue of layout.issues) {
			if (issue.id === root.id || !issue.parentId) continue;
			nodes.push(chip(issue));
		}
	}
	container.replaceChildren(...nodes);
	container.hidden = false;
}

// ---------------------------------------------------------------- 问题树（主题视图：拆分 + 视图）

const TREES_TTL_MS = 30_000;

/** 轮次在树里的节点键：与 server/problem-tree.mjs 的 questionNodeKey 一致。 */
function questionNodeKey(question) {
	const user = (question?.events ?? []).find((event) => event?.kind === "user" && typeof event.id === "string" && event.id);
	return user?.id ?? `q${question?.index ?? "?"}`;
}

function syncTreesFromPayload(data) {
	state.trees = Array.isArray(data?.trees) ? data.trees : [];
	state.treesStale = Boolean(data?.version && data?.currentVersion && data.version !== data.currentVersion);
	const rc = Number(data?.overrideCount?.rounds) || 0;
	const ic = Number(data?.overrideCount?.issues) || 0;
	state.treesOverrideCount = rc + ic;
	state.treesStaleOverrides = Array.isArray(data?.staleOverrides) ? data.staleOverrides.length : 0;
	state.treesExcluded = Array.isArray(data?.excluded) ? data.excluded : [];
	state.treesStats = data?.stats ?? null;
	state.treesActiveJob = data?.activeJob ?? null;
	if (data?.activeJob?.status === "running" && !state.splitJob) {
		attachSplitPolling(data.activeJob.jobId, data.activeJob);
	} else {
		syncSplitButtonFromJob(state.splitJob ? state.splitSnap : state.treesActiveJob);
	}
	state.treesUncertainCount = state.trees.reduce(
		(sum, tree) => sum + (tree.rounds ?? []).filter((r) => r.uncertain).length,
		0,
	);
}

async function loadTrees(force = false) {
	if (!state.selectedId) {
		// 会话还没选中：不写缓存时间，否则 30s 内都会跳过真正的请求
		state.trees = [];
		state.treesAt = 0;
		return;
	}
	if (!force && state.treesAt && Date.now() - state.treesAt < TREES_TTL_MS) return;
	try {
		const params = new URLSearchParams({ source: state.source, session: state.selectedId });
		const res = await fetch(`/api/trees?${params}`);
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		syncTreesFromPayload(data);
	} catch {
		state.trees = [];
		state.treesOverrideCount = 0;
		state.treesStaleOverrides = 0;
		state.treesExcluded = [];
		state.treesUncertainCount = 0;
		state.treesActiveJob = null;
	}
	state.treesAt = Date.now();
	// 当前主题被重新拆分后可能已不存在
	if (state.treeId && !state.trees.some((tree) => tree.id === state.treeId)) {
		state.treeId = null;
		state.treeKeys = null;
		state.treeBranch = null;
		renderMain();
	}
	updatePerspectiveButton();
}

/** 主题总览：问题树整页图。 */
function openTopics() {
	state.treeOverview = true;
	state.treeArchive = false;
	state.treeId = null;
	state.treeKeys = null;
	state.treeBranch = null;
	updatePerspectiveButton();
	renderMain();
	main.scrollTop = 0;
	void loadTrees(true).then(() => {
		if (state.treeOverview) renderMain();
	});
}

/** 主题 → 已移出：独立页面，列出不参与主题的轮次（唯一归档入口）。 */
function openTreeArchive() {
	state.treeArchive = true;
	state.treeOverview = false;
	state.treeId = null;
	state.treeKeys = null;
	state.treeBranch = null;
	updatePerspectiveButton();
	renderMain();
	main.scrollTop = 0;
	void loadTrees(true).then(() => {
		if (state.treeArchive) renderMain();
	});
}

/** 设置主区滚动位置；instant 绕过 #main 的 smooth（否则无动画时滚动会被忽略）。 */
function setMainScrollTop(top, instant = false) {
	const prev = main.style.scrollBehavior;
	if (instant) main.style.scrollBehavior = "auto";
	main.scrollTop = Math.max(0, Math.round(top));
	if (instant) main.style.scrollBehavior = prev;
}

function enterTree(treeId, round = null, branchIssueId = null) {
	state.treeOverview = false;
	state.treeArchive = false;
	if (!treeId) {
		state.treeId = null;
		state.treeKeys = null;
		state.treeBranch = null;
	} else {
		const tree = state.trees.find((item) => item.id === treeId);
		state.treeId = tree?.id ?? null;
		if (!tree) {
			state.treeKeys = null;
			state.treeBranch = null;
		} else if (branchIssueId) {
			const scope = issueScopeKeys(tree, branchIssueId);
			state.treeKeys = new Set(scope.keys);
			state.treeBranch = { issueId: scope.issueId, issueTitle: scope.issueTitle, qIndex: round };
		} else {
			state.treeKeys = new Set((tree.rounds ?? []).map((item) => item.key));
			state.treeBranch = null;
		}
	}
	updatePerspectiveButton();
	renderMain();
	setMainScrollTop(0, true);
	// 从图上的节点进来：定位到那一轮并闪一下（setTimeout 兼容后台标签页）
	if (Number.isFinite(round)) {
		setTimeout(() => {
			const row = document.getElementById(`q-${round}`);
			if (!row) return;
			const rowRect = row.getBoundingClientRect();
			const mainRect = main.getBoundingClientRect();
			const target = main.scrollTop + rowRect.top - mainRect.top - (main.clientHeight - rowRect.height) / 2;
			setMainScrollTop(target, true);
			row.classList.add("is-flash");
			setTimeout(() => row.classList.remove("is-flash"), 1400);
		}, 0);
	}
}

function setSplitButton(label, options = {}) {
	el("split-label").textContent = label;
	const btn = el("split-btn");
	btn.setAttribute("aria-pressed", String(options.busy === true));
	btn.classList.toggle("is-busy", options.busy === true);
	btn.title =
		options.title ||
		(options.busy
			? "正在分析问题：点击展开菜单查看状态或取消"
			: "问题拆分：点击选择执行或查看状态");
	if (state.splitOpen) renderSplitMenu();
}

function syncSplitButtonFromJob(snap) {
	if (state.splitJob) {
		const b = snap?.batches > 0 ? ` ${snap.batch || 1}/${snap.batches}` : "";
		const sec = snap?.elapsedMs ? ` · ${Math.floor(snap.elapsedMs / 1000)}s` : "";
		setSplitButton(`拆分${b}`, { busy: true, title: `正在分析问题${b}${sec}（点击打开状态框）` });
		return;
	}
	if (snap?.status === "paused") {
		setSplitButton("拆分·暂停", { busy: false, title: "问题拆分已暂停：点击打开状态框继续或丢弃" });
		return;
	}
	if (snap?.status === "ready") {
		setSplitButton("拆分·待确认", { busy: false, title: "问题拆分已完成：点击打开状态框确认覆盖" });
		return;
	}
	setSplitButton("拆分");
}

function stopSplitPolling() {
	if (state.splitJob?.timer) clearInterval(state.splitJob.timer);
}

// ---------------------------------------------------------------- 拆分菜单（执行 / 状态）

/** 当前拆分运行态：以内存轮询任务优先，其次投影里的活动任务。 */
function splitRunState() {
	const snap = state.splitJob ? state.splitSnap : state.treesActiveJob;
	const running = Boolean(state.splitJob) || snap?.status === "running";
	const paused = !running && (snap?.status === "paused" || snap?.status === "ready");
	return { snap: snap ?? null, running, paused };
}

function renderSplitMenu() {
	const { snap, running, paused } = splitRunState();
	const execLabel = running ? "执行中" : paused ? (snap?.status === "ready" ? "待确认覆盖" : "继续执行") : "执行";
	const execHint = running
		? "正在拆分：点击取消本次执行（保留已分析批次，可在状态框继续）"
		: paused
			? "继续已暂停的拆分（待确认覆盖时打开状态框）"
			: "按模型分析用户提问并构建问题与子问题";
	const statusHint = running ? "进行中" : snap?.status === "paused" ? "已暂停" : snap?.status === "ready" ? "待确认" : "";
	const nodes = [h("div", { class: "menu-label", role: "presentation", text: "问题拆分" })];
	nodes.push(
		h(
			"button",
			{
				class: `menu-item${running ? " is-busy" : ""}`,
				type: "button",
				role: "menuitem",
				title: execHint,
				dataset: { splitAction: "run" },
			},
			running ? h("span", { class: "split-menu-dot", "aria-hidden": "true" }) : svgIcon("play", "menu-item-icon"),
			h("span", { class: "menu-item-label", text: execLabel }),
			running ? h("span", { class: "split-menu-hint", text: "点击取消" }) : null,
		),
	);
	nodes.push(
		h(
			"button",
			{
				class: "menu-item",
				type: "button",
				role: "menuitem",
				title: "查看进行中的拆分、临时对话与历史记录",
				dataset: { splitAction: "status" },
			},
			svgIcon("history", "menu-item-icon"),
			h("span", { class: "menu-item-label", text: "状态" }),
			statusHint ? h("span", { class: "split-menu-hint is-status", text: statusHint }) : null,
		),
	);
	nodes.push(
		h(
			"button",
			{
				class: "menu-item",
				type: "button",
				role: "menuitem",
				title: "打开设置：问题、拆分模型、刻度间距等",
				dataset: { splitAction: "config" },
			},
			svgIcon("settings", "menu-item-icon"),
			h("span", { class: "menu-item-label", text: "配置" }),
		),
	);
	el("split-menu").replaceChildren(...nodes);
}

function setSplitMenuOpen(open) {
	state.splitOpen = open;
	el("split-menu").hidden = !open;
	el("split-btn").setAttribute("aria-expanded", String(open));
	if (!open) return;
	renderSplitMenu();
	// 打开时拉一次最新投影，确保菜单里的执行态与真实任务一致
	if (!state.splitJob && state.selectedId) {
		void loadTrees(true).then(() => {
			if (state.splitOpen) renderSplitMenu();
		});
	}
	el("split-menu").querySelector('button[role^="menuitem"]')?.focus();
}

/** 菜单「状态」：有运行中/暂停/待确认任务时直接看该任务详情，否则打开拆分记录列表。 */
async function openSplitStatusPanel() {
	const { snap } = splitRunState();
	const active = Boolean(snap && ["running", "paused", "ready"].includes(snap.status));
	state.splitHistoryJobId = active ? snap.jobId : null;
	if (splitStatusModal) {
		if (active) {
			renderSplitStatusDialog(snap);
			await loadSplitTrace(snap.jobId, { reset: state.splitTraceJobId !== snap.jobId });
			renderSplitStatusBody();
		} else {
			splitStatusListTitle();
			await loadSplitHistory({ force: true });
			renderSplitStatusBody();
		}
		return;
	}
	openSplitStatusDialog(active ? snap : EMPTY_SPLIT_SNAP);
	if (active) {
		await loadSplitTrace(snap.jobId, { reset: true });
		renderSplitStatusBody();
	}
}

/** 菜单「执行」：重新开始 / 取消执行中 / 继续暂停。 */
async function runSplitFromMenu() {
	const { snap, running, paused } = splitRunState();
	if (running) {
		await cancelSplit(false, snap?.jobId);
		return;
	}
	if (paused) {
		if (!snap?.jobId) return;
		if (snap.status === "ready") {
			openSplitStatusDialog(snap);
			return;
		}
		await continueSplitJob(snap.jobId);
		return;
	}
	await startSplit();
}

/** 续跑任务（菜单与状态框共用）。 */
async function continueSplitJob(jobId, body = {}) {
	try {
		const res = await fetch("/api/trees/split/continue", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jobId, ...body }),
		});
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		attachSplitPolling(data.jobId, data);
		openSplitStatusDialog(data);
		setSync("已继续分析问题…", "ok");
	} catch (err) {
		setSync(`续跑失败：${err.message}`, "err");
	}
}

function formatTokenCount(n) {
	const num = Number(n) || 0;
	return num >= 1000 ? `${(num / 1000).toFixed(1)}k` : String(num);
}

function formatUsdCost(cost) {
	const num = Number(cost);
	if (!Number.isFinite(num) || num <= 0) return "—";
	return num < 0.01 ? `$${num.toFixed(4)}` : `$${num.toFixed(3)}`;
}

function formatDurationSec(ms) {
	const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
	if (sec < 60) return `${sec}s`;
	return `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

/** 关闭覆盖弹窗（覆盖入口已统一到拆分状态框；此函数保留给放弃分支）。 */
function closeTreeConfirm(discard = false) {
	const info = state.pendingSplit;
	state.pendingSplit = null;
	el("tree-confirm").hidden = true;
	if (discard && info?.jobId) {
		void fetch("/api/trees/cancel", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jobId: info.jobId, discard: true }),
		}).catch(() => {});
	}
}

/** 确认覆盖：汇总落库 → 刷新问题树视图。 */
async function commitTreeSplit(explicitJobId = null) {
	const jobId = explicitJobId || state.pendingSplit?.jobId || state.splitSnap?.jobId;
	const fallbackTrees = state.pendingSplit?.trees ?? state.splitSnap?.trees ?? 0;
	if (!jobId) return;
	state.pendingSplit = null;
	el("tree-confirm").hidden = true;
	try {
		const res = await fetch("/api/trees/commit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jobId }),
		});
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		state.splitSnap = data;
		await loadTrees(true);
		syncSplitButtonFromJob(state.treesActiveJob);
		await loadSplitHistory({ force: true });
		if (splitStatusModal) renderSplitStatusDialog(data);
		if (state.treeOverview) renderMain();
		setSync(`已覆盖为 ${data.trees ?? fallbackTrees} 个主问题`, "ok");
	} catch (err) {
		setSync(`覆盖失败：${err.message}`, "err");
	}
}

/** 取消/暂停拆分：不动已落库的旧树与当前视图。 */
async function cancelSplit(discard = false, explicitJobId = null) {
	const jobId = explicitJobId || state.splitJob?.id || state.splitSnap?.jobId || state.treesActiveJob?.jobId;
	if (!jobId) return;
	stopSplitPolling();
	state.splitJob = null;
	try {
		const res = await fetch("/api/trees/cancel", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ jobId, discard }),
		});
		const data = await res.json().catch(() => null);
		if (res.ok && data?.status === "done") {
			state.splitSnap = data;
			await loadTrees(true);
			syncSplitButtonFromJob(state.treesActiveJob);
			if (splitStatusModal) renderSplitStatusDialog(data);
			setSync(`已整理出 ${data.trees ?? state.trees.length} 个主问题`, "ok");
			return;
		}
		state.splitSnap = discard ? null : data;
		await loadTrees(true);
		syncSplitButtonFromJob(state.treesActiveJob);
		if (discard) resetSplitTraceCache();
		if (discard) await loadSplitHistory({ force: true });
		if (discard) {
			state.splitHistoryJobId = null;
			closeSplitStatusDialog();
		} else if (splitStatusModal && data) renderSplitStatusDialog(data);
		if (state.treeOverview) renderMain();
		setSync(discard ? "已丢弃拆分草稿" : "已暂停拆分（保留已分析批次）", "warn");
	} catch {
		syncSplitButtonFromJob(null);
	}
}

function attachSplitPolling(jobId, initialSnap = null) {
	stopSplitPolling();
	const job = { id: jobId, timer: null };
	state.splitJob = job;
	if (initialSnap) state.splitSnap = initialSnap;
	syncSplitButtonFromJob(state.splitSnap);
	job.timer = setInterval(() => void pollSplit(job), 500);
}

/** 统一的可最小化、实时刷新的拆分状态对话框（覆盖运行中/暂停/预算超限/报错/待确认/完成）。 */
let splitStatusModal = null;

function closeSplitStatusDialog() {
	if (!splitStatusModal) return;
	clearSplitActivityHosts();
	splitStatusModal.overlay.remove();
	splitStatusModal = null;
}

function splitStatusTitleOf(snap) {
	if (!snap || snap.status === "idle") return "问题拆分状态";
	if (snap.status === "running") return "正在分析问题";
	if (snap.status === "paused") {
		if (snap.pauseReason === "budget") return "已达本次 token 预算上限";
		if (snap.pauseReason === "error") return "本批分析出错，已安全暂停";
		return "问题拆分已暂停";
	}
	if (snap.status === "ready") return "拆分已完成（待确认覆盖）";
	if (snap.status === "done") return "问题拆分完成";
	if (snap.status === "interrupted") return "问题拆分已中断";
	if (snap.status === "cancelled") return "拆分已取消";
	return "问题拆分状态";
}

function renderSplitStatusDialog(snap) {
	if (!splitStatusModal || !snap) return;
	splitStatusModal.snap = snap;
	const { titleEl } = splitStatusModal;
	const titleText = splitStatusTitleOf(snap);
	titleEl.textContent = titleText;

	const isRunning = snap.status === "running";
	const isBudget = snap.status === "paused" && snap.pauseReason === "budget";
	const isError = snap.status === "paused" && snap.pauseReason === "error";
	const isCancelPause = snap.status === "paused" && !isBudget && !isError;
	const isReady = snap.status === "ready";
	const isDone = snap.status === "done";

	const pct = snap.total > 0 ? Math.min(100, Math.round((snap.processed / snap.total) * 100)) : 0;
	const badgeClass = isRunning
		? "is-running"
		: isDone
			? "is-done"
			: isReady
				? "is-ready"
				: isError || isBudget
					? "is-warn"
					: "";
	const badgeText = isRunning
		? `运行中 · 已耗时 ${formatDurationSec(snap.elapsedMs)}`
		: snap.status === "idle"
			? "空闲 · 无进行中的拆分"
			: snap.status === "interrupted"
				? "已中断（服务重启或任务过期）"
				: isBudget
					? "预算暂停"
					: isError
						? "出错暂停"
						: isCancelPause
							? "已暂停"
							: isReady
								? "待确认覆盖"
								: isDone
									? `已完成 · 总耗时 ${formatDurationSec(snap.elapsedMs)}`
									: "已取消";

	const phaseLine =
		snap.liveDetail ||
		(isRunning
			? `正在分析第 ${snap.batch || 1}/${snap.batches || 1} 批${snap.currentRange ? `（${snap.currentRange}）` : ""}…`
			: isDone
				? `已汇总写入数据库：${snap.trees ?? 0} 个主问题、${snap.subIssues ?? 0} 个子问题`
				: isReady
					? `新结果已就绪（${snap.trees ?? 0} 个主问题），确认后覆盖当前 ${snap.existing || "已有"} 个主问题`
					: snap.status === "idle"
						? "还没有进行中的拆分。"
						: "");

	const nodes = [
		h(
			"div",
			{ class: "tree-status-top" },
			h("span", { class: `tree-status-badge ${badgeClass}`, text: badgeText }),
			h("span", {
				class: "tree-status-pct",
				text: `${snap.processed}/${snap.total} 轮（第 ${snap.batch}/${snap.batches} 批）`,
			}),
		),
		h(
			"div",
			{ class: `tree-status-bar${isRunning && pct === 0 ? " is-indeterminate" : ""}` },
			h("div", { class: "tree-status-bar-fill", style: `width:${isRunning && pct === 0 ? 35 : pct}%` }),
		),
		phaseLine ? h("p", { class: "tree-status-phase", text: phaseLine }) : null,
		isError && snap.error ? h("p", { class: "tree-status-error", text: snap.error }) : null,
		h(
			"dl",
			{ class: "tree-quote-grid" },
			h("dt", { text: "模型 / 模式" }),
			h("dd", {
				text: `${snap.model || "—"} · ${snap.mode === "incremental" ? "增量分析" : "全量拆分"}（${snap.batchSize} 轮/批${snap.allowExtraContext ? " · 含额外上下文" : ""}）`,
			}),
			h("dt", { text: "当前批次" }),
			h("dd", {
				text:
					isRunning && snap.currentRange
						? `第 ${snap.batch}/${snap.batches} 批（${snap.currentRange}，第 ${snap.attempt || 1} 次尝试，本批已耗 ${formatDurationSec(snap.batchElapsedMs)}）`
						: `第 ${snap.batch}/${snap.batches} 批`,
			}),
			h("dt", { text: "Token 用量" }),
			h("dd", {
				text: `${formatTokenCount(snap.tokensUsed)} / ${formatTokenCount(snap.tokenLimit)}（输入 ${formatTokenCount(snap.tokensIn)} + 输出 ${formatTokenCount(snap.tokensOut)}）· 费用 ${formatUsdCost(snap.cost)}`,
			}),
			h("dt", { text: "已识别结构" }),
			h("dd", {
				text: `${snap.trees ?? 0} 个主问题 / ${snap.subIssues ?? 0} 个子问题${snap.uncertain ? ` · 待确认 ${snap.uncertain} 轮` : ""}${snap.warnings ? ` · 告警 ${snap.warnings} 条` : ""}`,
			}),
		),
	].filter(Boolean);

	if (Array.isArray(snap.batchStats) && snap.batchStats.length > 0) {
		nodes.push(
			h(
				"div",
				{ class: "tree-status-log" },
				h("div", { class: "tree-status-log-head", text: "已完成批次明细" }),
				...snap.batchStats.map((b) =>
					h("div", {
						class: "tree-status-log-row",
						text: `第 ${b.batchNo} 批（${b.rounds ?? "?"} 轮）：${formatTokenCount((b.tokensIn || 0) + (b.tokensOut || 0))} tokens · ${formatDurationSec(b.durationMs)}${b.extraLookups ? ` · 查阅上下文 ${b.extraLookups} 次` : ""}`,
					}),
				),
			),
		);
	}

	if (Array.isArray(snap.warningMessages) && snap.warningMessages.length > 0) {
		nodes.push(
			h(
				"div",
				{ class: "tree-status-log" },
				h("div", { class: "tree-status-log-head", text: `最近告警（共 ${snap.warnings} 条）` }),
				...snap.warningMessages.map((msg) => h("div", { class: "tree-status-log-row", text: msg })),
			),
		);
	}

	let limitInput = null;
	if (isBudget) {
		const nextLimit = snap.needLimit || Math.max((snap.tokensUsed || 0) + 20000, Math.ceil((snap.tokenLimit || 20000) * 1.5));
		limitInput = h("input", {
			class: "settings-number",
			type: "number",
			min: String((snap.tokensUsed || 0) + 1000),
			step: "2000",
			value: String(nextLimit),
			style: "width: 120px",
		});
		nodes.push(
			h(
				"dl",
				{ class: "tree-quote-grid" },
				h("dt", { text: "新累计上限" }),
				h("dd", {}, h("span", { class: "settings-number-wrap" }, limitInput, h("span", { class: "settings-unit", text: "tokens（总累计）" }))),
			),
		);
	}

	const doContinue = (body) => continueSplitJob(snap.jobId, body);

	const actions = [];
	if (isRunning) {
		actions.push(
			h("button", { class: "kb-btn", type: "button", text: "最小化", onclick: closeSplitStatusDialog }),
			h("button", { class: "kb-btn", type: "button", text: "暂停", onclick: () => void cancelSplit(false, snap.jobId) }),
			h("button", { class: "kb-btn is-danger-solid", type: "button", text: "放弃取消", onclick: () => void cancelSplit(true, snap.jobId) }),
		);
	} else if (isBudget) {
		actions.push(
			h("button", { class: "kb-btn", type: "button", text: "最小化", onclick: closeSplitStatusDialog }),
			h("button", { class: "kb-btn", type: "button", text: "丢弃草稿", onclick: () => void cancelSplit(true, snap.jobId) }),
			h("button", {
				class: "kb-btn is-danger-solid",
				type: "button",
				text: "提高上限并继续",
				onclick: () => void doContinue({ tokenLimit: Math.floor(Number(limitInput?.value)) }),
			}),
		);
	} else if (isError) {
		actions.push(
			h("button", { class: "kb-btn", type: "button", text: "最小化", onclick: closeSplitStatusDialog }),
			h("button", { class: "kb-btn", type: "button", text: "丢弃草稿", onclick: () => void cancelSplit(true, snap.jobId) }),
			h("button", { class: "kb-btn", type: "button", text: "跳过本批继续", onclick: () => void doContinue({ skipFailedBatch: true }) }),
			h("button", { class: "kb-btn is-danger-solid", type: "button", text: "重试本批", onclick: () => void doContinue({}) }),
		);
	} else if (isCancelPause) {
		actions.push(
			h("button", { class: "kb-btn", type: "button", text: "最小化", onclick: closeSplitStatusDialog }),
			h("button", { class: "kb-btn", type: "button", text: "丢弃草稿", onclick: () => void cancelSplit(true, snap.jobId) }),
			h("button", { class: "kb-btn is-danger-solid", type: "button", text: "继续拆分", onclick: () => void doContinue({}) }),
		);
	} else if (isReady) {
		actions.push(
			h("button", { class: "kb-btn", type: "button", text: "最小化", onclick: closeSplitStatusDialog }),
			h("button", { class: "kb-btn", type: "button", text: "放弃覆盖", onclick: () => void cancelSplit(true, snap.jobId) }),
			h("button", { class: "kb-btn is-danger-solid", type: "button", text: "确认覆盖", onclick: () => void commitTreeSplit(snap.jobId) }),
		);
	} else if (isDone) {
		actions.push(
			h("button", { class: "kb-btn", type: "button", text: "关闭", onclick: closeSplitStatusDialog }),
			h("button", {
				class: "kb-btn is-danger-solid",
				type: "button",
				text: "查看问题视图",
				onclick: () => {
					closeSplitStatusDialog();
					openTopics();
				},
			}),
		);
	} else {
		actions.push(h("button", { class: "kb-btn", type: "button", text: "关闭", onclick: closeSplitStatusDialog }));
	}

	nodes.push(h("div", { class: "tree-confirm-actions" }, ...actions));
	splitStatusModal.snap = snap;
	splitStatusModal.summaryNodes = nodes;
	// 记录列表视图不显示单个任务的标题
	titleEl.textContent = state.splitHistoryJobId ? titleText : splitStatusTitleOf(EMPTY_SPLIT_SNAP);
	renderSplitStatusBody();
}

// ---------------------------------------------------------------- 拆分状态面板：进行中 / 历史 / 对话

const EMPTY_SPLIT_SNAP = Object.freeze({
	jobId: "",
	status: "idle",
	stage: "idle",
	batch: 0,
	batches: 0,
	batchSize: 25,
	processed: 0,
	total: 0,
	tokensUsed: 0,
	tokenLimit: 0,
	tokensIn: 0,
	tokensOut: 0,
	cost: 0,
	trees: 0,
	issues: 0,
	subIssues: 0,
	uncertain: 0,
	warnings: 0,
	warningMessages: [],
	batchStats: [],
	elapsedMs: 0,
	batchElapsedMs: 0,
	model: "",
	mode: "full",
	existing: 0,
	allowExtraContext: false,
	thinking: "off",
	traceSeq: 0,
	traceRows: 0,
});

function renderSplitStatusBody() {
	if (!splitStatusModal) return;
	const nodes = state.splitHistoryJobId ? splitJobDetailNodes() : splitJobListNodes();
	splitStatusModal.bodyEl.replaceChildren(...nodes);
}

function splitStatusListTitle() {
	if (!splitStatusModal) return;
	splitStatusModal.snap = EMPTY_SPLIT_SNAP;
	splitStatusModal.titleEl.textContent = splitStatusTitleOf(EMPTY_SPLIT_SNAP);
}

function splitWhenText(iso) {
	const ms = Date.parse(String(iso ?? ""));
	if (!Number.isFinite(ms)) return "—";
	const date = new Date(ms);
	const pad = (value) => String(value).padStart(2, "0");
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function splitTraceFacts(payload) {
	const parts = [];
	const tokens = (Number(payload?.tokensIn) || 0) + (Number(payload?.tokensOut) || 0);
	if (tokens > 0) parts.push(`${formatTokenCount(tokens)} tokens`);
	if (payload?.durationMs) parts.push(formatDurationSec(payload.durationMs));
	if (payload?.extraLookups) parts.push(`查阅 ${payload.extraLookups} 次`);
	return parts.join(" · ");
}

/** 把临时对话 payload 转成 chat-activity 的 Step/Words 形状（与对话窗口同一套组件）。 */
function splitTraceEntries(payload, key) {
	const entries = [];
	const events = Array.isArray(payload?.events) ? payload.events : null;
	if (events) {
		events.forEach((event, index) => {
			if (event?.kind === "thinking") {
				const text = String(event.text ?? "");
				if (text.trim()) {
					entries.push({
						kind: "thought",
						id: `${key}-ev-${index}`,
						text,
						live: payload?.status === "running" && index === events.length - 1,
					});
				}
				return;
			}
			entries.push({
				kind: "call",
				id: `${key}-ev-${index}`,
				name: event?.name ?? "tool",
				status: event?.phase === "end" ? (event?.isError ? "error" : "done") : "running",
				isError: event?.isError === true,
				argsPreview: event?.argsPreview,
				resultPreview: event?.resultPreview,
				argsText: event?.argsText,
				resultText: event?.resultText,
			});
		});
		return entries;
	}
	// 兼容旧行：合并后的 thinking 一段 + tools 列表
	const thinking = String(payload?.thinking ?? "");
	if (thinking.trim()) {
		entries.push({ kind: "thought", id: `${key}-thought`, text: thinking, live: payload?.status === "running" });
	}
	for (const [index, tool] of (Array.isArray(payload?.tools) ? payload.tools : []).entries()) {
		entries.push({
			kind: "call",
			id: `${key}-tool-${index}`,
			name: tool?.name ?? "tool",
			status: tool?.phase === "end" ? (tool?.isError ? "error" : "done") : "running",
			isError: tool?.isError === true,
			argsPreview: tool?.argsPreview,
			resultPreview: tool?.resultPreview,
			argsText: tool?.argsText,
			resultText: tool?.resultText,
		});
	}
	return entries;
}

/** 单独挂一个 preact 活动块（不共用 chat.js 的 host 池；按签名复用以免 500ms 轮询重建泄漏）。 */
const splitActivityHosts = new Map();

function splitActivityNode(entries, key, working, jobId) {
	const cacheKey = `${jobId}:${key}`;
	const expanded = state.splitTraceOpen.has(`act-${key}`);
	const signature = JSON.stringify({ entries, working, expanded, steps: [...state.splitTraceSteps] });
	const cached = splitActivityHosts.get(cacheKey);
	if (cached?.signature === signature) return cached.host;
	const host = document.createElement("div");
	host.className = "chat-activity-host split-trace-activity";
	preactRender(
		preactH(ActivityBlock, {
			entries,
			working,
			expanded,
			expandedSteps: state.splitTraceSteps,
			onToggleBlock: () => {
				const actKey = `act-${key}`;
				if (state.splitTraceOpen.has(actKey)) state.splitTraceOpen.delete(actKey);
				else state.splitTraceOpen.add(actKey);
				renderSplitStatusBody();
			},
			onToggleStep: (id) => {
				if (state.splitTraceSteps.has(id)) state.splitTraceSteps.delete(id);
				else state.splitTraceSteps.add(id);
				renderSplitStatusBody();
			},
		}),
		host,
	);
	splitActivityHosts.set(cacheKey, { host, signature });
	return host;
}

function clearSplitActivityHosts() {
	for (const { host } of splitActivityHosts.values()) preactRender(null, host);
	splitActivityHosts.clear();
}

function splitTraceCard(row, jobId) {
	const payload = row.payload ?? {};
	const key = `split-${jobId}-${row.seq}`;
	const cardOpen = state.splitTraceOpen.has(`card-${key}`) || payload.status === "running";
	const statusText = payload.status === "done" ? "完成" : payload.status === "error" ? "出错" : "进行中";
	const card = h("div", { class: `split-trace-card is-${payload.status ?? "running"}` });
	card.append(
		h(
			"button",
			{
				class: "split-trace-head",
				type: "button",
				"aria-expanded": String(cardOpen),
				onclick: () => {
					const cardKey = `card-${key}`;
					if (state.splitTraceOpen.has(cardKey)) state.splitTraceOpen.delete(cardKey);
					else state.splitTraceOpen.add(cardKey);
					renderSplitStatusBody();
				},
			},
			h("span", { class: `split-trace-badge is-${payload.status ?? "running"}`, text: statusText }),
			h("span", {
				class: "split-trace-name",
				text: `第 ${row.batchNo} 批${payload.attempt > 1 ? `（第 ${payload.attempt} 次尝试）` : ""}${payload.range ? ` · ${payload.range}` : ""}`,
			}),
			h("span", { class: "split-trace-facts", text: splitTraceFacts(payload) }),
		),
	);
	if (!cardOpen) return card;
	if (payload.inputChars) {
		card.append(
			h(
				"details",
				{ class: "split-trace-input" },
				h("summary", { text: `本批上下文 · ${formatChars(payload.inputChars)} 字符 · ${payload.rounds ?? "?"} 轮` }),
				h("pre", { text: String(payload.inputText ?? payload.inputPreview ?? "") }),
			),
		);
	}
	const entries = splitTraceEntries(payload, key);
	if (entries.length) card.append(splitActivityNode(entries, key, payload.status === "running", jobId));
	const text = String(payload.text ?? "");
	const textOpen = state.splitTraceTextOpen.has(key);
	const output = h("div", { class: "split-trace-output" });
	output.append(h("div", { class: "split-trace-output-head", text: "模型输出" }));
	output.append(
		h("pre", {
			class: "split-trace-output-text",
			text: text ? (textOpen || text.length <= 1500 ? text : `${text.slice(0, 1500)}…`) : "（无可见文本）",
		}),
	);
	if (text.length > 1500) {
		output.append(
			h("button", {
				class: "split-trace-more",
				type: "button",
				text: textOpen ? "收起" : `展开全部（${formatChars(text.length)}）`,
				onclick: () => {
					if (textOpen) state.splitTraceTextOpen.delete(key);
					else state.splitTraceTextOpen.add(key);
					renderSplitStatusBody();
				},
			}),
		);
	}
	card.append(output);
	if (payload.error) card.append(h("div", { class: "split-trace-error", text: String(payload.error) }));
	return card;
}

function splitTraceSectionNodes(jobId, snap = null) {
	const rows = state.splitTraceJobId === jobId ? state.splitTrace : [];
	const thinkingLabel = snap?.thinking && snap.thinking !== "off" ? `思考 ${snap.thinking}` : "未开思考";
	const wrap = h(
		"div",
		{ class: "split-trace" },
		h(
			"div",
			{ class: "split-trace-title" },
			h("span", { text: "对话" }),
			h("span", { class: "split-trace-sub", text: rows.length ? `${rows.length} 批 · ${thinkingLabel}` : thinkingLabel }),
			h("button", {
				class: "split-trace-refresh",
				type: "button",
				text: "刷新",
				onclick: () => void loadSplitTrace(jobId, { reset: true }).then(() => renderSplitStatusBody()),
			}),
		),
	);
	if (!rows.length) {
		wrap.append(
			h("div", {
				class: "split-trace-empty",
				text: state.splitTraceLoading ? "正在读取对话…" : "本次拆分没有对话记录（丢弃草稿时会清理）。",
			}),
		);
		return wrap;
	}
	for (const row of rows) wrap.append(splitTraceCard(row, jobId));
	return wrap;
}

const SPLIT_STATUS_LABEL = {
	running: "运行中",
	paused: "已暂停",
	ready: "待确认",
	done: "已完成",
	cancelled: "已取消",
	interrupted: "已中断",
};

function splitHistoryRow(job) {
	const live = state.splitSnap && state.splitSnap.jobId === job.jobId ? state.splitSnap : null;
	const status = live?.status ?? job.status;
	const processed = live?.processed ?? job.processed;
	const total = live?.total ?? job.total;
	const tokensIn = live?.tokensIn ?? job.tokensIn;
	const tokensOut = live?.tokensOut ?? job.tokensOut;
	const trees = live?.trees ?? job.trees;
	const traceCount = live?.traceRows ?? job.traceCount;
	return h(
		"button",
		{
			class: `split-history-row${status === "running" ? " is-live" : ""}`,
			type: "button",
			title: "点击查看本次拆分的进度与对话",
			onclick: () => void openSplitJob(job.jobId),
		},
		h("span", { class: `split-history-badge is-${status}`, text: SPLIT_STATUS_LABEL[status] ?? status }),
		h("span", { class: "split-history-main", text: `${splitWhenText(job.startedAt)} · ${job.model || "—"}` }),
		h("span", {
			class: "split-history-facts",
			text: `${processed}/${total} 轮 · ${trees} 主问题 · ${formatTokenCount((Number(tokensIn) || 0) + (Number(tokensOut) || 0))} tokens${traceCount ? ` · 对话 ${traceCount} 批` : " · 无对话记录"}`,
		}),
	);
}

function splitJobListNodes() {
	const wrap = h(
		"div",
		{ class: "split-history" },
		h(
			"div",
			{ class: "split-trace-title" },
			h("span", { text: "拆分记录" }),
			h("span", { class: "split-trace-sub", text: state.splitHistory.length ? `${state.splitHistory.length} 条` : "" }),
			h("button", {
				class: "split-trace-refresh",
				type: "button",
				text: "刷新",
				onclick: () => void loadSplitHistory({ force: true }).then(() => renderSplitStatusBody()),
			}),
		),
	);
	if (state.splitHistoryError) wrap.append(h("div", { class: "split-trace-error", text: state.splitHistoryError }));
	if (!state.splitHistory.length) wrap.append(h("div", { class: "split-trace-empty", text: "当前会话还没有拆分记录。" }));
	else for (const job of state.splitHistory) wrap.append(splitHistoryRow(job));
	return [wrap];
}

function splitJobDetailNodes() {
	const jobId = state.splitHistoryJobId;
	const job = state.splitHistory.find((item) => item.jobId === jobId);
	const snap = splitStatusModal?.snap?.jobId === jobId ? splitStatusModal.snap : null;
	const nodes = [
		h("button", {
			class: "split-history-back",
			type: "button",
			text: "← 返回记录",
			onclick: () => {
				state.splitHistoryJobId = null;
				splitStatusListTitle();
				void loadSplitHistory({ force: true }).then(() => renderSplitStatusBody());
			},
		}),
	];
	if (!job && !snap) {
		nodes.push(h("div", { class: "split-trace-empty", text: "拆分记录不存在（可能已被清理）。" }));
		return nodes;
	}
	if (snap) {
		nodes.push(...(splitStatusModal.summaryNodes ?? []));
	} else {
		nodes.push(
			h(
				"div",
				{ class: "split-history-detail" },
				h("div", {
					class: "split-history-title",
					text: `${SPLIT_STATUS_LABEL[job.status] ?? job.status} · ${splitWhenText(job.startedAt)} · ${job.model || "—"}`,
				}),
				h(
					"dl",
					{ class: "tree-quote-grid" },
					h("dt", { text: "模式 / 进度" }),
					h("dd", { text: `${job.mode === "incremental" ? "增量分析" : "全量拆分"} · ${job.processed}/${job.total} 轮 · ${job.batches} 批` }),
					h("dt", { text: "Token 用量" }),
					h("dd", { text: `${formatTokenCount((job.tokensIn || 0) + (job.tokensOut || 0))} · 费用 ${formatUsdCost(job.cost)}` }),
					h("dt", { text: "结果" }),
					h("dd", { text: `${job.trees} 个主问题 / ${job.issues} 个问题节点` }),
				),
			),
		);
	}
	const traceCount = job?.traceCount ?? snap?.traceCount ?? 0;
	const live = snap && ["running", "paused", "ready"].includes(snap.status);
	nodes.push(
		traceCount > 0 || live
			? splitTraceSectionNodes(jobId, snap)
			: h("div", { class: "split-trace-empty", text: "本次拆分没有对话记录（丢弃草稿时会清理）。" }),
	);
	if (!state.splitTraceLoading && state.splitTraceJobId !== jobId) {
		void loadSplitTrace(jobId, { reset: true }).then(() => renderSplitStatusBody());
	}
	return nodes;
}

/** 从记录列表进入某次拆分：拉快照（内存或 SQLite 回落）+ 对话。 */
async function openSplitJob(jobId) {
	if (!jobId) return;
	state.splitHistoryJobId = jobId;
	renderSplitStatusBody();
	try {
		const res = await fetch(`/api/trees/split?job=${encodeURIComponent(jobId)}`);
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		if (state.splitHistoryJobId !== jobId) return;
		renderSplitStatusDialog(data);
	} catch (err) {
		state.splitHistoryError = err.message;
		renderSplitStatusBody();
		return;
	}
	await loadSplitTrace(jobId, { reset: state.splitTraceJobId !== jobId });
	renderSplitStatusBody();
}

/** 清掉对话缓存（丢弃草稿后本地不再保留对话）。 */
function resetSplitTraceCache() {
	clearSplitActivityHosts();
	state.splitTrace = [];
	state.splitTraceJobId = null;
	state.splitTraceSeq = 0;
	state.splitTraceOpen = new Set();
	state.splitTraceSteps = new Set();
	state.splitTraceTextOpen = new Set();
}

/** 拉取拆分临时对话；运行中按最后几行增量覆盖（同一行会持续更新）。 */
async function loadSplitTrace(jobId, { reset = false } = {}) {
	if (!jobId) return;
	if (reset || state.splitTraceJobId !== jobId) {
		state.splitTraceJobId = jobId;
		state.splitTrace = [];
		state.splitTraceSeq = 0;
	}
	state.splitTraceLoading = true;
	try {
		const after = reset ? 0 : Math.max(0, state.splitTraceSeq - 3);
		const res = await fetch(`/api/trees/split/trace?job=${encodeURIComponent(jobId)}&after=${after}`);
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		if (state.splitTraceJobId !== jobId) return;
		const entries = Array.isArray(data.entries) ? data.entries : [];
		if (entries.length) {
			const merged = new Map(state.splitTrace.map((row) => [row.seq, row]));
			for (const entry of entries) merged.set(entry.seq, entry);
			state.splitTrace = [...merged.values()].sort((a, b) => a.seq - b.seq);
			state.splitTraceSeq = Math.max(state.splitTraceSeq, Number(data.lastSeq) || 0);
		}
	} catch (err) {
		state.splitHistoryError = err.message;
	} finally {
		state.splitTraceLoading = false;
	}
}

async function loadSplitHistory({ force = false } = {}) {
	if (!state.selectedId) {
		state.splitHistory = [];
		return;
	}
	if (!force && state.splitHistoryAt && Date.now() - state.splitHistoryAt < 5000) return;
	try {
		const params = new URLSearchParams({ source: state.source, session: state.selectedId, limit: "30" });
		const res = await fetch(`/api/trees/split/history?${params}`);
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		state.splitHistory = Array.isArray(data.jobs) ? data.jobs : [];
		state.splitHistoryError = "";
	} catch (err) {
		state.splitHistory = [];
		state.splitHistoryError = err.message;
	}
	state.splitHistoryAt = Date.now();
}

function openSplitStatusDialog(snap) {
	const current = snap ?? EMPTY_SPLIT_SNAP;
	// 有活跃任务时直接进该任务的详情（与记录列表同一套视图，不再分两个地方展示）
	if (current.jobId && ["running", "paused", "ready"].includes(current.status)) state.splitHistoryJobId = current.jobId;
	if (splitStatusModal) {
		renderSplitStatusDialog(current);
		return;
	}
	const titleEl = h("span", { class: "settings-title", text: splitStatusTitleOf(current) });
	const bodyEl = h("div", { class: "settings-body" });
	const overlay = h(
		"div",
		{ class: "settings-overlay tree-status-modal" },
		h(
			"article",
			{ class: "settings-dialog", role: "dialog", "aria-modal": "true", "aria-label": "问题拆分状态" },
			h(
				"header",
				{ class: "settings-head" },
				titleEl,
				h("button", {
					class: "dv-tool-btn",
					type: "button",
					title: "最小化（后台继续运行，点击工具栏拆分按钮可再次打开）",
					"aria-label": "关闭状态框",
					text: "✕",
					onclick: closeSplitStatusDialog,
				}),
			),
			bodyEl,
		),
	);
	overlay.addEventListener("pointerdown", (event) => {
		if (event.target === overlay) closeSplitStatusDialog();
	});
	document.body.append(overlay);
	splitStatusModal = { overlay, titleEl, bodyEl, snap: current, summaryNodes: [] };
	renderSplitStatusDialog(current);
	if (!current.jobId) {
		state.splitHistoryJobId = null;
		splitStatusListTitle();
		void loadSplitHistory({ force: true }).then(() => renderSplitStatusBody());
	}
}

/** 兼容入口：暂停弹窗统一复用可最小化、实时更新的状态框。 */
function openSplitPauseDialog(snap) {
	openSplitStatusDialog(snap);
}

/** 报价确认弹窗：展示模型、模式（增量/全量）、每批轮数、token 上限与额外上下文授权开关。 */
function openSplitQuoteDialog(initialQuote) {
	document.querySelector(".tree-quote-modal")?.remove();
	let quote = initialQuote;
	let mode = initialQuote.mode;
	let batchSize = initialQuote.batchSize;
	let allowExtraContext = Boolean(initialQuote.allowExtraContext);
	let tokenLimit = initialQuote.suggestLimit || 20000;

	const close = () => overlay.remove();
	const bodyEl = h("div", { class: "settings-body" });
	const overlay = h(
		"div",
		{ class: "settings-overlay tree-quote-modal" },
		h(
			"article",
			{ class: "settings-dialog", role: "dialog", "aria-modal": "true", "aria-label": "确认问题拆分报价" },
			h(
				"header",
				{ class: "settings-head" },
				h("span", { class: "settings-title", text: "确认问题拆分" }),
				h("button", { class: "dv-tool-btn", type: "button", title: "关闭", "aria-label": "关闭", text: "✕", onclick: close }),
			),
			bodyEl,
		),
	);

	const refreshQuote = async () => {
		try {
			const params = new URLSearchParams({
				source: state.source,
				session: state.selectedId,
				mode,
				batchSize: String(batchSize),
				allowExtraContext: allowExtraContext ? "1" : "0",
			});
			const res = await fetch(`/api/trees/quote?${params}`);
			const next = await res.json().catch(() => null);
			if (res.ok && next) {
				quote = next;
				tokenLimit = next.suggestLimit || tokenLimit;
				renderBody();
			}
		} catch {
			/* 保持现有显示 */
		}
	};

	const renderBody = () => {
		const provider = (quote.model || "").split("/")[0] || "外部模型";
		const limitInput = h("input", {
			class: "settings-number",
			type: "number",
			min: "1000",
			step: "1000",
			value: String(tokenLimit),
			style: "width: 110px",
			oninput: (e) => {
				tokenLimit = Number(e.target.value) || tokenLimit;
			},
		});
		const batchInput = h("input", {
			class: "settings-number",
			type: "number",
			min: "5",
			max: "100",
			step: "5",
			value: String(batchSize),
			onchange: (e) => {
				batchSize = Math.min(100, Math.max(5, Math.round(Number(e.target.value) || 25)));
				void refreshQuote();
			},
		});
		const extraCheck = h("input", {
			type: "checkbox",
			checked: allowExtraContext,
			onchange: (e) => {
				allowExtraContext = e.target.checked;
				void refreshQuote();
			},
		});

		const nodes = [];
		if (quote.canIncremental) {
			nodes.push(
				h(
					"div",
					{ class: "tree-quote-modes" },
					h("button", {
						class: `tree-quote-mode${mode === "incremental" ? " is-active" : ""}`,
						type: "button",
						text: `增量分析新增 ${quote.incrementalRounds} 轮（推荐）`,
						onclick: () => {
							mode = "incremental";
							void refreshQuote();
						},
					}),
					h("button", {
						class: `tree-quote-mode${mode === "full" ? " is-active" : ""}`,
						type: "button",
						text: `全量重新拆分（共 ${quote.totalRounds} 轮）`,
						onclick: () => {
							mode = "full";
							void refreshQuote();
						},
					}),
				),
			);
		}

		nodes.push(
			h(
				"dl",
				{ class: "tree-quote-grid" },
				h("dt", { text: "拆分模型" }),
				h("dd", { text: quote.model }),
				h("dt", { text: "待分析轮次" }),
				h("dd", { text: `${quote.rounds} 轮（预计 ${quote.batches} 批）` }),
				h("dt", { text: "模型思考" }),
				h("dd", { text: quote.thinking && quote.thinking !== "off" ? `${quote.thinking}（会略增 token 与耗时）` : "关闭（可在设置里开启，查看折叠思考）" }),
				h("dt", { text: "每次分析轮数" }),
				h("dd", {}, h("span", { class: "settings-number-wrap" }, batchInput, h("span", { class: "settings-unit", text: "轮/批" }))),
				h("dt", { text: "预计消耗" }),
				h("dd", { text: `约 ${formatTokenCount(quote.estTokens)} tokens（预计费用：${formatUsdCost(quote.estCost)}）` }),
				h("dt", { text: "累计 token 上限" }),
				h("dd", {}, h("span", { class: "settings-number-wrap" }, limitInput, h("span", { class: "settings-unit", text: "tokens（默认含 30% 缓冲）" }))),
			),
			h(
				"label",
				{ class: "tree-quote-extra" },
				extraCheck,
				h("span", {
					text: "允许模型在指代不明时只读查阅本会话的 AI 回答与工具摘要（每批最多 2 次；将扩大发送范围并略增 token 消耗）",
				}),
			),
			h("p", {
				class: "tree-quote-note",
				text: `隐私与预算说明：将把本会话 ${quote.rounds} 条用户提问${allowExtraContext ? "（及按需查阅的 AI 回答/工具摘要）" : ""}发送给 ${provider}；每批调用前检查 token 累计上限，单批实际用量可能略超预估。`,
			}),
			h(
				"div",
				{ class: "tree-confirm-actions" },
				h("button", { class: "kb-btn", type: "button", text: "取消", onclick: close }),
				h("button", {
					class: "kb-btn is-danger-solid",
					type: "button",
					text: "开始拆分",
					onclick: async () => {
						const approvedLimit = Math.floor(Number(limitInput.value));
						if (!Number.isFinite(approvedLimit) || approvedLimit <= 0) {
							setSync("请输入有效的 token 上限", "warn");
							return;
						}
						close();
						await launchSplitJob({ mode, batchSize, allowExtraContext, tokenLimit: approvedLimit, model: quote.model });
					},
				}),
			),
		);
		bodyEl.replaceChildren(...nodes);
	};

	renderBody();
	overlay.addEventListener("pointerdown", (event) => {
		if (event.target === overlay) close();
	});
	document.body.append(overlay);
}

async function launchSplitJob({ mode, batchSize, allowExtraContext, tokenLimit, model }) {
	if (!state.selectedId) return;
	if (state.pendingSplit) closeTreeConfirm(true);
	stopSplitPolling();
	setSplitButton("拆分中", { busy: true });
	try {
		const res = await fetch("/api/trees/split", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				source: state.source,
				sessionId: state.selectedId,
				mode,
				batchSize,
				allowExtraContext,
				tokenLimit,
				model,
				thinking: currentTreeThinking(),
			}),
		});
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		attachSplitPolling(data.jobId, data);
		openSplitStatusDialog(data);
	} catch (err) {
		setSplitButton("拆分");
		setSync(`拆分失败：${err.message}`, "err");
	}
}

async function startSplit() {
	if (!state.selectedId) return;
	if (state.splitJob) {
		// 正在运行：单击工具栏按钮打开/恢复实时状态对话框（不再直接取消）
		if (state.splitSnap) openSplitStatusDialog(state.splitSnap);
		void pollSplit(state.splitJob);
		return;
	}
	await loadTrees(true);
	if (state.treesActiveJob?.status === "running") {
		attachSplitPolling(state.treesActiveJob.jobId, state.treesActiveJob);
		openSplitStatusDialog(state.treesActiveJob);
		return;
	}
	if (state.treesActiveJob?.status === "paused" || state.treesActiveJob?.status === "ready") {
		state.splitSnap = state.treesActiveJob;
		openSplitStatusDialog(state.treesActiveJob);
		return;
	}
	try {
		const params = new URLSearchParams({ source: state.source, session: state.selectedId });
		const res = await fetch(`/api/trees/quote?${params}`);
		const quote = await res.json().catch(() => null);
		if (!res.ok) throw new Error(quote?.error ?? `HTTP ${res.status}`);
		if (quote.modelMissing) {
			setAppSettingsOpen(true);
			setSync("请先在设置中选择拆分模型", "warn");
			return;
		}
		if (!quote.rounds && !quote.totalRounds) {
			setSync("当前会话没有可分析的用户提问", "warn");
			return;
		}
		openSplitQuoteDialog(quote);
	} catch (err) {
		setSync(`获取拆分报价失败：${err.message}`, "err");
	}
}

async function pollSplit(job) {
	if (state.splitJob !== job) return;
	try {
		const res = await fetch(`/api/trees/split?job=${encodeURIComponent(job.id)}`);
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		state.splitSnap = data;
		if (data.status === "running") {
			syncSplitButtonFromJob(data);
			if (splitStatusModal) {
				if (state.splitHistoryJobId === data.jobId) {
					renderSplitStatusDialog(data);
					if (!state.splitTraceLoading) void loadSplitTrace(data.jobId).then(() => renderSplitStatusBody());
				} else if (!state.splitHistoryJobId) {
					void loadSplitHistory().then(() => renderSplitStatusBody());
				}
			}
			return;
		}
		stopSplitPolling();
		state.splitJob = null;
		await loadTrees(true);
		syncSplitButtonFromJob(state.treesActiveJob);
		if (state.treeOverview) renderMain();
		// 终态：任务已落库，刷新拆分记录；正在看这次任务则同步详情与对话（对话不再随覆盖清理）
		void loadSplitHistory({ force: true }).then(() => {
			if (splitStatusModal && !state.splitHistoryJobId) renderSplitStatusBody();
		});
		if (data.status === "paused" || data.status === "ready") {
			// 需要人工处理（预算超限/报错/确认覆盖）：直接进该任务的详情
			state.splitHistoryJobId = data.jobId;
			if (splitStatusModal) renderSplitStatusDialog(data);
			else openSplitStatusDialog(data);
			await loadSplitTrace(data.jobId, { reset: true });
			renderSplitStatusBody();
			return;
		}
		if (data.status === "done") {
			if (splitStatusModal) {
				if (state.splitHistoryJobId === data.jobId) {
					renderSplitStatusDialog(data);
					void loadSplitTrace(data.jobId, { reset: true }).then(() => renderSplitStatusBody());
				} else if (!state.splitHistoryJobId) {
					renderSplitStatusBody();
				}
			}
			setSync(`已整理出 ${data.trees ?? state.trees.length} 个主问题（消耗 ${formatTokenCount(data.tokensUsed)} tokens）`, "ok");
			return;
		}
		if (splitStatusModal) renderSplitStatusDialog(data);
		if (data.status === "cancelled") setSync("已取消拆分", "warn");
		else setSync(`拆分失败：${data.error ?? data.status}`, "err");
	} catch (err) {
		stopSplitPolling();
		state.splitJob = null;
		syncSplitButtonFromJob(null);
		setSync(`拆分状态丢失：${err.message}`, "warn");
	}
}

/**
 * 轮次排序后的渲染顺序：「会话开始」（index < 0）不参与排序，恒在最前；
 * 其余轮次按 index 升序（从旧到新）或降序（从新到旧）。
 */
function orderedQuestions(questions) {
	const start = questions.filter((q) => q.index < 0);
	const rounds = questions.filter((q) => q.index >= 0);
	return [...start, ...(state.roundOrder === "desc" ? [...rounds].reverse() : rounds)];
}

/** 排序菜单：从旧到新／从新到旧（menuitemradio，选中项带勾）。 */
function renderSortMenu() {
	const nodes = [h("div", { class: "menu-label", role: "presentation", text: "轮次排序" })];
	for (const opt of ROUND_ORDER_OPTIONS) {
		const checked = state.roundOrder === opt.value;
		nodes.push(
			h(
				"button",
				{ class: "menu-item", type: "button", role: "menuitemradio", "aria-checked": String(checked), dataset: { roundOrder: opt.value }, title: opt.title },
				svgIcon("sort", "menu-item-icon"),
				h("span", { class: "menu-item-label", text: opt.label }),
				checked ? svgIcon("check", "menu-check") : null,
			),
		);
	}
	el("sort-menu").replaceChildren(...nodes);
}

function setSortMenuOpen(open) {
	state.sortOpen = open;
	el("sort-menu").hidden = !open;
	el("sort-btn").setAttribute("aria-expanded", String(open));
	if (open) {
		renderSortMenu();
		el("sort-menu").querySelector('button[role^="menuitem"]')?.focus();
	}
}

function updateSortButton() {
	// 按钮文字固定为「排序」，当前顺序只在悬停提示与菜单勾选里体现
	const opt = ROUND_ORDER_OPTIONS.find((o) => o.value === state.roundOrder) ?? ROUND_ORDER_OPTIONS[0];
	el("sort-btn").title = `轮次排序（当前：${opt.label}）：「会话开始」不参与排序`;
}

function setRoundOrder(value) {
	if (!ROUND_ORDER_OPTIONS.some((o) => o.value === value) || state.roundOrder === value) return;
	state.roundOrder = value;
	updateSortButton();
	// 排序是使用习惯：写进全局偏好，切会话/刷新后保持
	queueGlobalPrefs({ roundOrder: value });
	renderMain();
}

/** 当前会话可折叠的轮次序号（问题分组，含「会话开始」）。 */
function foldableQuestions() {
	return (state.data?.questions ?? []).map((q) => q.index);
}

function updateFoldAll() {
	const indexes = foldableQuestions();
	const allFolded = indexes.length > 0 && indexes.every((i) => state.folded.has(i));
	el("fold-all").setAttribute("aria-pressed", String(allFolded));
	el("fold-all").title = allFolded ? "展开所有轮次" : "收起所有轮次";
	el("fold-icon").textContent = allFolded ? "⊞" : "⊟";
}

// ---------------------------------------------------------------------------
// 问题导航
// ---------------------------------------------------------------------------

/** 轮的裁剪态：投影派生（context_edit 整轮剔除）∪ 扩展裁剪集（轮首 user 事件 id 的条目前缀对齐）。 */
function roundCroppedOf(q) {
	if (q?.modelHidden === true) return true;
	if (state.hiddenQs.has(q?.index)) return true;
	const userEv = (q?.events ?? []).find((e) => e.kind === "user");
	return !!(userEv && state.hiddenUserIds.has(String(userEv.id).split(":")[0]));
}

/** 事件所属 entry id（投影事件 id 形如 <entryId>:<blockIndex>）。 */
function entryIdOf(ev) {
	return String(ev?.id ?? "").split(":")[0];
}

/** 单条是否被裁剪：整轮裁剪覆盖所有条目（含被过滤掉的），否则看条目自身。 */
function eventCropped(ev, q) {
	if (roundCroppedOf(q)) return true;
	return state.croppedEntries.has(entryIdOf(ev));
}

/**
 * 轮内「当前视图可见」的事件：类型过滤 ∩ 工具排除 ∩ 视角（含裁剪）∩ 搜索命中。
 * 轮头全选与勾选态派生与渲染共用同一口径——选中的永远是看得见的行，
 * 被过滤/视角/搜索隐藏的条目不进选择集（否则上下文列表点不开详情，不一致）。
 */
function visibleEventsOf(q, matches = null) {
	return (q?.events ?? []).filter(
		(ev) =>
			eventPasses(state.filters, ev.kind) &&
			eventToolPasses(state.toolExcluded, ev) &&
			eventInPerspective(ev, state.perspective, eventCropped(ev, q)) &&
			// 压缩摘要已提升到顶部 lead 区，轮内不逸（仅模型视角）
			!(state.perspective === "model" && ev.kind === "compaction") &&
			(!matches || matches.has(ev.id)),
	);
}

/** 轮头勾选态（由「可见条目」的选中情况派生）：all 全选中 / some 部分 / none 未选。 */
function roundSelectedState(q) {
	const ids = visibleEventsOf(q).map((ev) => ev.id);
	if (!ids.length) return "none";
	const on = ids.filter((id) => state.selectedEvs.has(id)).length;
	if (on === 0) return "none";
	return on === ids.length ? "all" : "some";
}

/** 轮头 checkbox：全选/取消全选本轮「当前视图可见」的条目；被过滤/视角/搜索隐藏的不动。 */
function toggleRoundSelected(index) {
	const q = (state.data?.questions ?? []).find((x) => x.index === index);
	const ids = visibleEventsOf(q).map((ev) => ev.id);
	if (!ids.length) return;
	const all = ids.every((id) => state.selectedEvs.has(id));
	if (all) {
		for (const id of ids) state.selectedEvs.delete(id);
	} else if (!addSelectedIds(ids)) {
		// 超过上限：整轮不动，只提示
		renderMain();
		return;
	}
	saveChatContext();
	chat.onSelectionChanged();
	renderMain();
	updateDistillButton();
}

/**
 * 剪刀（.q-eye）：切换整轮裁剪。可写会话（模式 A 的当前 pi 会话）联动模型上下文：POST /api/context-edit
 * 成功后本地切换视觉并立即拉取（服务端已作废投影缓存）；只读场景退化为纯视觉标记。
 */
async function toggleRoundCrop(index) {
	const q = (state.data?.questions ?? []).find((x) => x.index === index);
	const target = !roundCroppedOf(q);
	if (state.canContextEdit && state.source === "pi" && index >= 0 && q) {
		try {
			const res = await fetch("/api/context-edit", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ source: "pi", session: state.selectedId, qIndex: index, hidden: target }),
			});
			if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
		} catch (err) {
			console.error("[trajectory-web] 上下文编辑失败：", err.message);
			setSync(`上下文编辑失败：${err.message}`, "warn");
			return;
		}
		if (target) state.hiddenQs.add(index);
		else state.hiddenQs.delete(index);
		renderMain();
		void pollSession(true);
		return;
	}
	// 只读路径（模式 B / 其它会话 / 起始组）：纯视觉标记，不改模型上下文
	if (target) state.hiddenQs.add(index);
	else state.hiddenQs.delete(index);
	renderMain();
}

/**
 * 行级剪刀（.ev-eye）：切换单条裁剪。可写会话联动模型上下文：POST /api/crop-entry
 * （扩展把该 entry 的内容指纹从后续发给模型的消息里剔掉）；只读场景退化为纯视觉标记。
 */
async function toggleEntryCrop(evId) {
	const ev = findEvent(evId);
	if (!ev) return;
	const id = entryIdOf(ev);
	const target = !state.croppedEntries.has(id);
	if (state.canCropEntry && state.source === "pi") {
		try {
			const res = await fetch("/api/crop-entry", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ source: "pi", session: state.selectedId, entryId: id, cropped: target }),
			});
			if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
		} catch (err) {
			console.error("[trajectory-web] 裁剪失败：", err.message);
			setSync(`裁剪失败：${err.message}`, "warn");
			return;
		}
		if (target) state.croppedEntries.add(id);
		else state.croppedEntries.delete(id);
		renderMain();
		void pollSession(true);
		return;
	}
	if (target) state.croppedEntries.add(id);
	else state.croppedEntries.delete(id);
	renderMain();
}

function qStats(q) {
	const st = q.stats ?? {};
	return [
		`${st.events ?? 0} 事件`,
		st.tools ? `${st.tools} 工具` : "",
		st.errors ? `${st.errors} 错误` : "",
		fmtTokens(st.tokens),
		st.durationMs ? formatDurationMillis(st.durationMs) : "",
	]
		.filter(Boolean)
		.join(" · ");
}

// ---------------------------------------------------------------------------
// 轨迹主区
// ---------------------------------------------------------------------------

/** 文本→节点数组：命中片段包 mark（搜索高亮）；无关键词时原样文本。 */
function highlightNodes(text, terms) {
	if (!terms.length) return [String(text ?? "")];
	return highlightSegments(text, terms).map((s) => (s.hit ? h("mark", { class: "ev-hit", text: s.text }) : s.text));
}

function renderEvent(ev, terms = [], cropped = false) {
	const label = eventTagLabel(ev);
	const classes = ["ev", `k-${kindGroup(ev.kind)}`, `k-${ev.kind}`];
	// 裁剪只改样式（删除线），行仍可点击看详情
	if (cropped) classes.push("is-cropped");
	// 非裁剪模式不渲染行级剪刀，网格少一列（见 .ev.no-crop）
	if (!state.cropMode) classes.push("no-crop");
	// 非蒸馏模式不渲染 checkbox，网格同样少一列（见 .ev.no-select）
	if (!selectMode()) classes.push("no-select");
	if (ev.id === state.openId) classes.push("is-open");
	const deriveName = state.deriveNames.get(ev.id);
	const deriveTarget = state.deriveTargets.get(ev.id);
	if (deriveName) classes.push("k-derive");
	if (deriveTarget) classes.push("is-derive-target");
	if (ev.tool?.isError) classes.push("is-error");
	const meta = [
		fmtTime(ev.ts),
		ev.msg?.durationMs !== undefined ? formatDurationMillis(ev.msg.durationMs) : "",
		ev.msg?.usage ? fmtTokens(ev.msg.usage.totalTokens) : "",
		ev.kind === "tool" && ev.tool?.durationMs !== undefined ? formatDurationMillis(ev.tool.durationMs) : "",
	]
		.filter(Boolean)
		.join(" · ");
	let preview;
	if (deriveName) {
		// 派生行不展示 JSON 参数（message 是密文）：直接给任务名，能跳的再加箭头
		preview = [h("span", { class: "ev-derive-name", text: `${DERIVE_TOOL} ${taskShort(deriveName)}${deriveTarget ? " →" : ""}` })];
	} else {
		// 搜索激活时预览里高亮命中关键词；预览无命中时展示命中字段的上下文片段（如「结果 » …」）
		preview = highlightNodes(ev.preview, terms);
		if (terms.length && !preview.some((node) => node instanceof Node)) {
			const sn = hitSnippet(ev, terms);
			if (sn) preview = [h("span", { class: "ev-hit-src", text: `${sn.label}» ` }), ...highlightNodes(sn.snippet, terms)];
		}
	}
	const dataset = { eid: ev.id };
	if (deriveTarget) dataset.derive = deriveTarget;
	// 压缩摘要行：全量视图里当作区间分隔条，标出上方被摘要的轮数（模型视角不需要，摘要已在顶部）
	const zoneNodes = [];
	if (ev.kind === "compaction" && state.perspective !== "model" && state.summaryZone?.count) {
		classes.push("is-zone-anchor");
		const zone = state.summaryZone.zone ?? {};
		const ratio = zone.chars && zone.summaryChars ? Math.max(1, Math.round(zone.chars / zone.summaryChars)) : null;
		const detail = [
			ratio ? `≈1/${ratio}` : "",
			zone.chars ? `${fmtTokens(zone.chars)} 字符 → ${fmtTokens(zone.summaryChars)} 字符` : "",
		].filter(Boolean).join(" · ");
		zoneNodes.push(
			h(
				"div",
				{ class: "summary-zone" },
				h("span", { class: "summary-zone-text", text: `上方 ${state.summaryZone.count} 轮已压缩${detail ? ` · ${detail}` : ""}` }),
			),
		);
	}
	// 行级控件：剪刀（仅裁剪模式）与 checkbox（仅蒸馏选择模式）
	const controls = [];
	if (state.cropMode) {
		controls.push(
			h(
				"button",
				{
					class: "ev-eye",
					type: "button",
					dataset: { eev: ev.id },
					title: cropped ? `取消裁剪这条${label}` : `裁剪这条${label}（后续对话模型看不到）`,
					"aria-label": cropped ? `取消裁剪这条${label}` : `裁剪这条${label}`,
					"aria-pressed": String(cropped),
				},
				svgIcon("scissors"),
			),
		);
	}
	if (selectMode()) {
		controls.push(
			h("input", {
				class: "ev-check",
				type: "checkbox",
				dataset: { echeck: ev.id },
				title: `选中这条${label}`,
				"aria-label": `选中这条${label}`,
				checked: state.selectedEvs.has(ev.id),
			}),
		);
	}
	return h(
		"article",
		{
			class: classes.join(" "),
			dataset,
			tabindex: "0",
			title: deriveTarget ? `进入派生会话 ${taskShort(deriveName ?? "")}` : ev.preview,
		},
		...zoneNodes,
		...controls,
		h("span", { class: "ev-tag", text: deriveName ? "派生" : label }),
		h("span", { class: "ev-preview" }, preview),
		h("span", { class: "ev-meta", text: meta }),
	);
}

/** 问题树主题图：每条泳道一棵根问题，主线=根问题，彩色侧枝层=子问题，零转换直接渲染。 */
function treeCanvas(tree, layout = layoutProblemTree(tree)) {
	const NS = "http://www.w3.org/2000/svg";
	const subCount = Math.max(0, layout.issues.length - 1);

	const svg = document.createElementNS(NS, "svg");
	svg.setAttribute("viewBox", `0 0 ${layout.width} ${layout.height}`);
	svg.setAttribute("width", String(layout.width));
	svg.setAttribute("height", String(layout.height));
	svg.setAttribute("class", "tree-canvas");
	svg.setAttribute("role", "group");
	svg.setAttribute("aria-label", `${tree.title}（${layout.nodes.length} 轮，${subCount} 个子问题）`);
	svg.dataset.tree = tree.id;
	svg._layout = layout;
	svg._childrenOf = layout.childrenOf;
	svg._descendantsOf = layout.descendantsOfIssue;

	// 总括型根问题（无直接轮次）：在 Lane 0 画虚线导轨承接所有子问题
	if (layout.guideRail) {
		const rail = document.createElementNS(NS, "path");
		rail.setAttribute("d", `M${layout.guideRail.x1} ${layout.guideRail.y}H${layout.guideRail.x2}`);
		rail.setAttribute("class", "tree-edge is-guide");
		rail.dataset.issue = layout.rootId;
		svg.append(rail);
	}

	for (const edge of layout.edges) {
		const path = document.createElementNS(NS, "path");
		if (edge.type === "trunk") {
			path.setAttribute("d", `M${edge.x1} ${edge.y1}L${edge.x2} ${edge.y2}`);
			path.setAttribute("class", "tree-edge is-trunk");
		} else {
			// 分支边：从父问题锚点垂直下到子问题层，再横向走到子问题首轮
			const dy = edge.y2 - edge.y1;
			const dx = edge.x2 - edge.x1;
			if (Math.abs(dx) < 1) {
				path.setAttribute("d", `M${edge.x1} ${edge.y1}V${edge.y2}`);
			} else {
				const sign = Math.sign(dy);
				const radius = Math.min(6, Math.abs(dy) / 2, Math.abs(dx) / 2);
				const hx = edge.x1 + Math.sign(dx) * radius;
				path.setAttribute("d", `M${edge.x1} ${edge.y1}V${edge.y2 - sign * radius}Q${edge.x1} ${edge.y2} ${hx} ${edge.y2}H${edge.x2}`);
			}
			path.setAttribute("class", "tree-edge is-branch");
		}
		path.dataset.to = edge.toKey;
		path.dataset.from = edge.fromKey;
		path.dataset.issue = edge.issueId;
		if (edge.color) path.style.stroke = edge.color;
		svg.append(path);
	}

	for (const node of layout.nodes) {
		const g = document.createElementNS(NS, "g");
		g.setAttribute("class", "tree-node-group");
		g.dataset.tree = tree.id;
		g.dataset.issue = node.issueId;
		g.dataset.issueTitle = node.issueTitle;
		g.dataset.manual = node.manual ? "1" : "0";
		g.dataset.uncertain = node.uncertain ? "1" : "0";
		g.dataset.reason = node.reason || "";
		if (node.manual) g.classList.add("is-manual");
		if (node.uncertain) g.classList.add("is-uncertain");
		g.dataset.round = String(node.qIndex);
		g.dataset.kind = node.kind;
		g.dataset.isBranch = node.isBranch ? "1" : "0";
		g.dataset.key = node.key;
		g.dataset.parent = node.parent ?? "";
		g.dataset.children = String(node.children);

		const hit = document.createElementNS(NS, "circle");
		hit.setAttribute("cx", String(node.x));
		hit.setAttribute("cy", String(node.y));
		hit.setAttribute("r", "14");
		hit.setAttribute("class", "tree-node-hit");

		const dot = document.createElementNS(NS, "circle");
		dot.setAttribute("cx", String(node.x));
		dot.setAttribute("cy", String(node.y));
		dot.setAttribute("r", node.children ? "9" : "7");
		dot.setAttribute("class", node.isBranch ? "tree-node has-link" : "tree-node");
		if (node.color) dot.style.fill = node.color;
		g.append(hit, dot);

		if (node.children) {
			const toggle = document.createElementNS(NS, "text");
			toggle.setAttribute("x", String(node.x));
			toggle.setAttribute("y", String(node.y));
			toggle.setAttribute("dy", "0.34em");
			toggle.setAttribute("class", "tree-toggle");
			toggle.textContent = "−";
			g.append(toggle);
		}
		svg.append(g);
	}
	return svg;
}

/** 当前树已折叠的节点键（不含 treeId 前缀）。 */
function collapsedNodesFor(tree) {
	return new Set(
		[...state.treeCollapsed].filter((item) => item.startsWith(`${tree.id}:`)).map((item) => item.slice(tree.id.length + 1)),
	);
}

/** 当前树按问题折叠的 issueId 集合。 */
function collapsedIssuesFor(tree) {
	return new Set(
		[...state.treeIssueCollapsed].filter((item) => item.startsWith(`${tree.id}:`)).map((item) => item.slice(tree.id.length + 1)),
	);
}

/** 同步左侧泳道行的选中态（点击节点/分组后高亮对应行）。 */
function syncTreeSelection(tree, canvas) {
	const selected = state.treeFocusIssue?.treeId === tree.id ? state.treeFocusIssue.issueId : null;
	const body = canvas.closest(".tree-band-body");
	for (const row of body?.querySelectorAll(".tree-lane-row") ?? []) {
		row.classList.toggle("is-selected", row.dataset.issue === selected);
	}
}

/** 泳道左侧问题树：问题名（按 depth 缩进）；点击收起/展开该问题（子问题行一并隐藏），选中时高亮。 */
function treeLaneLabels(tree, layout, canvas) {
	const labels = h("div", { class: "tree-lane-labels", style: `height:${layout.height}px` });
	const parentOf = new Map(layout.issues.map((issue) => [issue.id, issue.parentId ?? null]));
	const firstNodeOfIssue = new Map();
	for (const node of layout.nodes) {
		if (!firstNodeOfIssue.has(node.issueId)) firstNodeOfIssue.set(node.issueId, node.key);
	}
	const groupByKey = new Map([...canvas.querySelectorAll(".tree-node-group")].map((group) => [group.dataset.key, group]));
	const collapsedIssues = () => {
		const set = collapsedIssuesFor(tree);
		for (const [issueId, key] of firstNodeOfIssue) {
			if (state.treeCollapsed.has(`${tree.id}:${key}`)) set.add(issueId);
		}
		return set;
	};
	const hasCollapsedAncestor = (issueId, collapsed) => {
		let parent = parentOf.get(issueId) ?? null;
		while (parent) {
			if (collapsed.has(parent)) return true;
			parent = parentOf.get(parent) ?? null;
		}
		return false;
	};
	const syncRows = () => {
		const collapsed = collapsedIssues();
		const selected = state.treeFocusIssue?.treeId === tree.id ? state.treeFocusIssue.issueId : null;
		for (const row of labels.querySelectorAll(".tree-lane-row")) {
			const issueId = row.dataset.issue;
			const folded = collapsed.has(issueId);
			const firstKey = firstNodeOfIssue.get(issueId);
			const firstHidden = firstKey ? groupByKey.get(firstKey)?.classList.contains("is-collapsed-hidden") : false;
			row.classList.toggle("is-collapsed", folded);
			row.classList.toggle("is-selected", issueId === selected);
			row.hidden = Boolean(firstHidden) || hasCollapsedAncestor(issueId, collapsed);
			row.setAttribute("aria-expanded", String(!folded));
			const caret = row.querySelector(".tree-lane-caret");
			if (caret) caret.textContent = folded ? "▸" : "▾";
		}
	};
	for (const issue of layout.issues) {
		const lane = layout.laneOfIssue.get(issue.id) ?? 0;
		const color = layout.colorOfIssue.get(issue.id) ?? "";
		const depth = Math.max(0, Number(issue.depth) || 0);
		const first = (Number(issue.firstQ) || 0) + 1;
		const last = (Number(issue.lastQ) || 0) + 1;
		const isRoot = issue.id === layout.rootId;
		const row = h(
			"button",
			{
				class: "tree-lane-row",
				type: "button",
				style: `top:${12 + lane * TREE_LANE_H - 12}px`,
				title: `${issue.title}（${first === last ? `第 ${first} 轮` : `第 ${first}–${last} 轮`}）`,
				dataset: { issue: issue.id },
				"aria-expanded": "true",
			},
			h(
				"span",
				{ class: "tree-lane-main", style: `padding-left:${depth * 14}px` },
				h("span", { class: "tree-lane-caret", text: "▾", "aria-hidden": "true" }),
				h("span", { class: "tree-lane-dot", style: color ? `background:${color}` : "" }),
				h("span", { class: `tree-lane-name${isRoot ? " is-root" : ""}`, text: issue.title }),
			),
		);
		row.addEventListener("click", (event) => {
			event.stopPropagation();
			state.treeFocusIssue = { treeId: tree.id, issueId: issue.id };
			focusTreeBranch(canvas, isRoot ? "" : issue.id);
			syncTreeSelection(tree, canvas);
			const issueKey = `${tree.id}:${issue.id}`;
			const firstKey = firstNodeOfIssue.get(issue.id);
			const firstNode = firstKey ? groupByKey.get(firstKey) : null;
			const childIssues = layout.issues.some((item) => item.parentId === issue.id);
			if (!firstKey && !childIssues) return;
			if (firstKey && Number(firstNode?.dataset.children) > 0) {
				state.treeIssueCollapsed.delete(issueKey);
				const composite = `${tree.id}:${firstKey}`;
				if (state.treeCollapsed.has(composite)) state.treeCollapsed.delete(composite);
				else state.treeCollapsed.add(composite);
			} else {
				if (firstKey) state.treeCollapsed.delete(`${tree.id}:${firstKey}`);
				if (state.treeIssueCollapsed.has(issueKey)) state.treeIssueCollapsed.delete(issueKey);
				else state.treeIssueCollapsed.add(issueKey);
			}
			applyTreeCollapse(canvas, collapsedNodesFor(tree), collapsedIssuesFor(tree));
			syncRows();
		});
		if (isRoot) {
			row.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				openTreeMenu(event.clientX, event.clientY, { treeId: tree.id, nodeKey: null });
			});
		}
		labels.append(row);
	}
	syncRows();
	canvas._syncLaneRows = syncRows;
	return labels;
}

/** 折叠：脑图式收起该节点的所有下游节点与子问题（沿 visual parent 链）；按问题收起时保留该问题的首节点。 */
function applyTreeCollapse(canvas, collapsed, collapsedIssues = new Set()) {
	const groups = [...canvas.querySelectorAll(".tree-node-group")];
	const byKey = new Map(groups.map((group) => [group.dataset.key, group]));
	const layout = canvas._layout;
	const hiddenIssues = new Set();
	const keptKeys = new Set();
	if (layout && collapsedIssues.size) {
		const parentOf = new Map(layout.issues.map((issue) => [issue.id, issue.parentId ?? null]));
		const hasCollapsedAncestor = (issueId) => {
			let parent = parentOf.get(issueId) ?? null;
			while (parent) {
				if (collapsedIssues.has(parent)) return true;
				parent = parentOf.get(parent) ?? null;
			}
			return false;
		};
		const firstNodeOfIssue = new Map();
		for (const node of layout.nodes) {
			if (!firstNodeOfIssue.has(node.issueId)) firstNodeOfIssue.set(node.issueId, node.key);
		}
		for (const issueId of collapsedIssues) {
			if (!hasCollapsedAncestor(issueId)) {
				const keep = firstNodeOfIssue.get(issueId);
				if (keep) keptKeys.add(keep);
			}
			for (const id of layout.descendantsOfIssue?.get(issueId) ?? [issueId]) hiddenIssues.add(id);
		}
	}
	const hidden = new Set();
	const isHidden = (key) => {
		let parent = byKey.get(key)?.dataset.parent;
		while (parent) {
			if (collapsed.has(parent) || hidden.has(parent)) return true;
			parent = byKey.get(parent)?.dataset.parent;
		}
		return false;
	};
	for (const group of groups) {
		const hide = (hiddenIssues.has(group.dataset.issue) && !keptKeys.has(group.dataset.key)) || isHidden(group.dataset.key);
		if (hide) hidden.add(group.dataset.key);
		group.classList.toggle("is-collapsed-hidden", hide);
		const toggle = group.querySelector(".tree-toggle");
		if (toggle) toggle.textContent = collapsed.has(group.dataset.key) ? "+" : "−";
	}
	for (const edge of canvas.querySelectorAll(".tree-edge")) {
		const hide =
			hidden.has(edge.dataset.to) ||
			(edge.dataset.from && hidden.has(edge.dataset.from)) ||
			(hiddenIssues.has(edge.dataset.issue) && !keptKeys.has(edge.dataset.to));
		edge.classList.toggle("is-collapsed-hidden", hide);
	}
}

/** 高亮一个子问题及其全部后代子问题；悬停根问题或传空则清除高亮。 */
function focusTreeBranch(canvas, issueId) {
	const rootId = canvas.dataset.tree;
	const active = Boolean(issueId && issueId !== rootId);
	const highlighted = active ? canvas._descendantsOf?.get(issueId) ?? new Set([issueId]) : null;
	canvas.classList.toggle("is-focusing", active);
	for (const group of canvas.querySelectorAll(".tree-node-group")) {
		group.classList.toggle("is-in-branch", active && Boolean(highlighted?.has(group.dataset.issue)));
	}
	for (const edge of canvas.querySelectorAll(".tree-edge")) {
		edge.classList.toggle("is-in-branch", active && Boolean(highlighted?.has(edge.dataset.issue)));
	}
}

// ---------------------------------------------------------------- 问题树人工修正

/** 用 /api/trees 的响应刷新本地缓存（写接口会直接返回合成结果）。 */
function applyTreePayload(data) {
	syncTreesFromPayload(data);
	state.treesAt = Date.now();
	state.treeError = "";
	if (state.treeId && !state.trees.some((tree) => tree.id === state.treeId)) {
		state.treeId = null;
		state.treeKeys = null;
		state.treeBranch = null;
	}
	renderMain();
	updatePerspectiveButton();
}

async function treeRequest(pathname, method, body = {}) {
	const res = await fetch(`/api/trees/${pathname}`, {
		method,
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ source: state.source, sessionId: state.selectedId, ...body }),
	});
	const data = await res.json().catch(() => null);
	if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
	return data;
}

function closeTreeMenu() {
	state.treeMenu = null;
	document.querySelector(".tree-menu")?.remove();
}

function openTreeMenu(x, y, context) {
	closeTreeMenu();
	state.treeMenu = { x, y, ...context, view: "root" };
	renderTreeMenu();
}

async function treePatchRound(key, patch) {
	try {
		applyTreePayload(await treeRequest("round", "PATCH", { key, ...patch }));
	} catch (err) {
		state.treeError = err.message;
		renderMain();
	}
}

async function treeResetRound(key) {
	try {
		applyTreePayload(await treeRequest("round", "DELETE", { key }));
	} catch (err) {
		state.treeError = err.message;
		renderMain();
	}
}

async function treePatchIssue(issueId, patch) {
	try {
		applyTreePayload(await treeRequest("issue", "PATCH", { issueId, ...patch }));
	} catch (err) {
		state.treeError = err.message;
		renderMain();
	}
}

/** 自定义页内输入弹窗（替代原生 prompt），用于重命名问题或拆为新问题。 */
function openTreeTextModal({ title, placeholder = "", initial = "", confirmText = "确定", onSubmit }) {
	document.querySelector(".tree-text-modal")?.remove();
	const close = () => overlay.remove();
	const input = h("input", {
		class: "tree-text-input",
		type: "text",
		value: initial,
		placeholder,
		maxLength: 80,
	});
	const submit = () => {
		const value = input.value.trim();
		if (!value) return;
		close();
		void onSubmit(value);
	};
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") {
			event.preventDefault();
			submit();
		} else if (event.key === "Escape") {
			event.preventDefault();
			close();
		}
	});
	const overlay = h(
		"div",
		{ class: "settings-overlay tree-text-modal" },
		h(
			"article",
			{ class: "settings-dialog tree-confirm", role: "dialog", "aria-modal": "true", "aria-label": title },
			h("header", { class: "settings-head" }, h("span", { class: "settings-title", text: title })),
			h(
				"div",
				{ class: "settings-body" },
				input,
				h(
					"div",
					{ class: "tree-confirm-actions" },
					h("button", { class: "kb-btn", type: "button", text: "取消", onclick: close }),
					h("button", { class: "kb-btn is-danger-solid", type: "button", text: confirmText, onclick: submit }),
				),
			),
		),
	);
	overlay.addEventListener("pointerdown", (event) => {
		if (event.target === overlay) close();
	});
	document.body.append(overlay);
	input.focus();
	input.select();
}

/** 「恢复自动」确认：清空本会话全部人工覆盖，底稿不变。 */
function openTreeResetConfirm() {
	document.querySelector(".tree-reset-confirm")?.remove();
	const close = () => overlay.remove();
	const overlay = h(
		"div",
		{ class: "settings-overlay tree-reset-confirm" },
		h(
			"article",
			{ class: "settings-dialog tree-confirm", role: "alertdialog", "aria-modal": "true", "aria-label": "恢复问题确认" },
			h("header", { class: "settings-head" }, h("span", { class: "settings-title", text: "恢复自动调整" })),
			h(
				"div",
				{ class: "settings-body" },
				h("p", { class: "tree-confirm-text", text: `将清除本会话的 ${state.treesOverrideCount} 处人工调整，问题回到模型拆分结果。底稿不受影响。` }),
				h(
					"div",
					{ class: "tree-confirm-actions" },
					h("button", { class: "kb-btn", type: "button", text: "取消", onclick: close }),
					h("button", {
						class: "kb-btn is-danger-solid",
						type: "button",
						text: "恢复自动",
						onclick: async () => {
							try {
								const data = await treeRequest("reset", "POST", {});
								close();
								applyTreePayload(data);
							} catch (err) {
								state.treeError = err.message;
								close();
								renderMain();
							}
						},
					}),
				),
			),
		),
	);
	overlay.addEventListener("pointerdown", (event) => {
		if (event.target === overlay) close();
	});
	document.body.append(overlay);
	overlay.querySelector(".kb-btn.is-danger-solid")?.focus();
}

/** 定位并挂载右键菜单（fixed；靠近边缘时回收到视口内）。 */
function placeTreeMenu(menu, ctx) {
	menu.addEventListener("click", (event) => event.stopPropagation());
	document.body.append(menu);
	menu.style.left = `${Math.max(8, Math.min(ctx.x, window.innerWidth - menu.offsetWidth - 8))}px`;
	menu.style.top = `${Math.max(8, Math.min(ctx.y, window.innerHeight - menu.offsetHeight - 8))}px`;
	menu.querySelector(".menu-item")?.focus();
}

/** 右键菜单：直接操作问题树（改归到问题 / 拆为新子问题或根问题 / 重命名 / 合并 / 设父问题 / 移出与恢复）。 */
function renderTreeMenu() {
	const ctx = state.treeMenu;
	if (!ctx) return;
	closeTreeMenu();
	const menu = h("div", { class: "menu session-menu tree-menu", role: "menu" });
	const item = (label, onClick, options = {}) =>
		h(
			"button",
			{ class: "menu-item", type: "button", role: "menuitem", disabled: options.disabled === true, onclick: onClick },
			h("span", { class: "menu-item-label", text: label }),
		);

	state.treeMenu = ctx;
	const tree = state.trees.find((entry) => entry.id === ctx.treeId);
	if (!tree) {
		state.treeMenu = null;
		return;
	}
	const back = () => {
		ctx.view = "root";
		renderTreeMenu();
	};
	const allIssuesList = () => {
		const out = [];
		for (const t of state.trees) {
			for (const iss of t.issues ?? []) {
				out.push({ ...iss, rootId: t.id, rootTitle: t.title });
			}
		}
		return out;
	};

	if (!ctx.nodeKey) {
		// 右键泳道标题（根问题）
		if (ctx.view === "merge") {
			const targets = allIssuesList().filter((iss) => iss.rootId !== tree.id);
			menu.append(
				h("div", { class: "menu-label", text: `合并「${tree.title.slice(0, 18)}」到` }),
				item("← 返回", back),
				...targets.map((iss) =>
					item(`${iss.depth > 0 ? `${"  ".repeat(iss.depth)}↳ ` : ""}${iss.title.slice(0, 24)}`, () => {
						closeTreeMenu();
						void treePatchIssue(tree.id, { mergedInto: iss.id });
					}),
				),
			);
			if (!targets.length) menu.append(item("没有其它问题", () => {}, { disabled: true }));
		} else if (ctx.view === "reparent") {
			const targets = allIssuesList().filter((iss) => iss.rootId !== tree.id);
			menu.append(
				h("div", { class: "menu-label", text: `设为哪个问题的子问题` }),
				item("← 返回", back),
				...targets.map((iss) =>
					item(`${iss.depth > 0 ? `${"  ".repeat(iss.depth)}↳ ` : ""}${iss.title.slice(0, 24)}`, () => {
						closeTreeMenu();
						void treePatchIssue(tree.id, { parentId: iss.id });
					}),
				),
			);
			if (!targets.length) menu.append(item("没有其它问题", () => {}, { disabled: true }));
		} else {
			menu.append(
				item("重命名问题…", () => {
					closeTreeMenu();
					openTreeTextModal({
						title: "重命名问题",
						initial: tree.title,
						placeholder: "输入新的问题标题",
						onSubmit: (title) => treePatchIssue(tree.id, { title }),
					});
				}),
				item("合并到其它问题…", () => {
					ctx.view = "merge";
					renderTreeMenu();
				}),
				item("设为某问题的子问题…", () => {
					ctx.view = "reparent";
					renderTreeMenu();
				}),
				item("隐藏此问题", () => {
					closeTreeMenu();
					void treePatchIssue(tree.id, { hidden: true });
				}),
				item("恢复此问题的人工调整", async () => {
					closeTreeMenu();
					try {
						applyTreePayload(await treeRequest("reset", "POST", { issueId: tree.id }));
					} catch (err) {
						state.treeError = err.message;
						renderMain();
					}
				}),
			);
		}
	} else {
		const round = (tree.rounds ?? []).find((entry) => entry.key === ctx.nodeKey);
		if (!round) {
			state.treeMenu = null;
			return;
		}
		const currentIssue = (tree.issues ?? []).find((entry) => entry.id === round.issueId) ?? tree;
		if (ctx.view === "assign") {
			const inTree = (tree.issues ?? []).filter((iss) => iss.id !== round.issueId);
			const others = state.trees.filter((t) => t.id !== tree.id).flatMap((t) => t.issues ?? []);
			menu.append(
				h("div", { class: "menu-label", text: `第 ${round.qIndex + 1} 轮改归到问题` }),
				item("← 返回", back),
				...inTree.map((iss) =>
					item(`${iss.depth > 0 ? `${"  ".repeat(iss.depth)}↳ ` : ""}${iss.title.slice(0, 26)}`, () => {
						closeTreeMenu();
						void treePatchRound(round.key, { issueId: iss.id });
					}),
				),
				...(others.length ? [h("div", { class: "menu-label", text: "其它主问题" })] : []),
				...others.map((iss) =>
					item(`${iss.depth > 0 ? `${"  ".repeat(iss.depth)}↳ ` : ""}${iss.title.slice(0, 26)}`, () => {
						closeTreeMenu();
						void treePatchRound(round.key, { issueId: iss.id });
					}),
				),
			);
			if (!inTree.length && !others.length) menu.append(item("没有其它问题", () => {}, { disabled: true }));
		} else if (ctx.view === "exclude") {
			menu.append(
				h("div", { class: "menu-label", text: "不参与问题" }),
				item("← 返回", back),
				item("只隐藏这一轮", () => {
					closeTreeMenu();
					void treePatchRound(round.key, { excluded: true });
				}),
				item(`隐藏所属问题「${(currentIssue.title || "").slice(0, 18)}」`, () => {
					closeTreeMenu();
					void treePatchIssue(round.issueId, { hidden: true });
				}),
			);
		} else {
			menu.append(
				item("改归到问题…", () => {
					ctx.view = "assign";
					renderTreeMenu();
				}),
				item("拆为新子问题…", () => {
					closeTreeMenu();
					openTreeTextModal({
						title: "拆为新子问题",
						initial: (round.label || "").slice(0, 24),
						placeholder: "输入新子问题标题",
						onSubmit: (title) => treePatchRound(round.key, { newIssue: { title, parentId: tree.id } }),
					});
				}),
				item("拆为新根问题…", () => {
					closeTreeMenu();
					openTreeTextModal({
						title: "拆为新根问题",
						initial: (round.label || "").slice(0, 24),
						placeholder: "输入新主问题标题",
						onSubmit: (title) => treePatchRound(round.key, { newIssue: { title, parentId: null } }),
					});
				}),
				item("重命名所属问题…", () => {
					closeTreeMenu();
					openTreeTextModal({
						title: "重命名问题",
						initial: currentIssue.title || "",
						placeholder: "输入新的问题标题",
						onSubmit: (title) => treePatchIssue(round.issueId, { title }),
					});
				}),
				item("不参与问题", () => {
					ctx.view = "exclude";
					renderTreeMenu();
				}),
				...(round.manual
					? [
							item("恢复此轮自动归属", () => {
								closeTreeMenu();
								void treeResetRound(round.key);
							}),
						]
					: []),
			);
		}
	}

	placeTreeMenu(menu, ctx);
}

/** 主题总览：问题树整页图（每条泳道一棵根问题，按轮次对齐），悬停高亮子问题、点击进主题/子问题。 */
function renderTopicOverview() {
	updatePerspectiveButton();
	if (!state.trees.length) {
		mainInner.replaceChildren(
			h(
				"div",
				{ class: "empty" },
				h("div", { text: "还没有问题" }),
				h("div", {
					class: "muted",
					text: state.treesExcluded.length
						? "当前没有可见轮次；「视图 → 问题 → 已移出」可查看归档"
						: "先在「拆分 → 配置」中配置拆分模型与每次分析轮数，再点「拆分 → 执行」构建问题与子问题",
				}),
			),
		);
		return;
	}
	let maxQ = 0;
	for (const tree of state.trees) for (const round of tree.rounds ?? []) maxQ = Math.max(maxQ, round.qIndex);
	// 刻度间距：固定模式至少 24px；自动模式按可用宽度收缩，保证不超宽（无横向滚动条）
	const availableWidth = Math.max(0, (mainInner.clientWidth || 900) - 64 - state.treeLabelWidth - 8);
	const fixedStep = Number(globalPrefs.treeTickStep) || 0;
	const step = treeTickStep(availableWidth, maxQ, fixedStep);
	const canvasWidth = 28 + (maxQ + 1) * step;

	// 顶部轮次刻度：虚线时间轴 + 里程碑圆点；最后一个刻度用主题色高亮
	const rulerSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
	rulerSvg.setAttribute("viewBox", `0 0 ${canvasWidth} 26`);
	rulerSvg.setAttribute("width", String(canvasWidth));
	rulerSvg.setAttribute("height", "26");
	rulerSvg.setAttribute("class", "tree-ruler");
	const axisLine = document.createElementNS("http://www.w3.org/2000/svg", "line");
	axisLine.setAttribute("x1", "0");
	axisLine.setAttribute("y1", "20");
	axisLine.setAttribute("x2", String(canvasWidth));
	axisLine.setAttribute("y2", "20");
	axisLine.setAttribute("class", "tree-ruler-line");
	rulerSvg.append(axisLine);
	const milestones = new Set();
	for (let round = 0; round <= maxQ; round += 10) milestones.add(round);
	milestones.add(maxQ);
	for (const round of milestones) {
		const x = 14 + round * step;
		const isLast = round === maxQ;
		if (isLast) {
			const halo = document.createElementNS("http://www.w3.org/2000/svg", "circle");
			halo.setAttribute("cx", String(x));
			halo.setAttribute("cy", "20");
			halo.setAttribute("r", "6");
			halo.setAttribute("class", "tree-ruler-halo");
			rulerSvg.append(halo);
		}
		const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
		dot.setAttribute("cx", String(x));
		dot.setAttribute("cy", "20");
		dot.setAttribute("r", isLast ? "3" : "2");
		dot.setAttribute("class", isLast ? "tree-ruler-dot is-last" : "tree-ruler-dot");
		rulerSvg.append(dot);
		const label = document.createElementNS("http://www.w3.org/2000/svg", "text");
		label.setAttribute("x", String(x));
		label.setAttribute("y", "11");
		label.setAttribute("text-anchor", "middle");
		if (isLast) label.setAttribute("class", "is-last");
		label.textContent = String(round + 1);
		rulerSvg.append(label);
	}

	const bands = state.trees.map((tree) => {
		const layout = layoutProblemTree(tree, { step, maxQ });
		return h(
			"section",
			{ class: tree.manual ? "tree-band is-manual" : "tree-band", dataset: { tree: tree.id } },
			(() => {
				const canvas = treeCanvas(tree, layout);
				applyTreeCollapse(canvas, collapsedNodesFor(tree), collapsedIssuesFor(tree));
				canvas.addEventListener("click", (event) => {
					const target = event.target instanceof Element ? event.target : null;
					const group = target ? target.closest(".tree-node-group") : null;
					if (!group) return;
					event.stopPropagation();
					const issueId = group.dataset.issue;
					state.treeFocusIssue = { treeId: tree.id, issueId };
					focusTreeBranch(canvas, issueId === tree.id ? "" : issueId);
					syncTreeSelection(tree, canvas);
					const key = group.dataset.key;
					const action = treeNodeClickAction({
						children: group.dataset.children,
						kind: group.dataset.kind,
						isBranch: group.dataset.isBranch === "1",
					});
					// 有下游节点：原地收起/展开
					if (action === "toggle") {
						const composite = `${group.dataset.tree}:${key}`;
						if (state.treeCollapsed.has(composite)) state.treeCollapsed.delete(composite);
						else state.treeCollapsed.add(composite);
						applyTreeCollapse(canvas, collapsedNodesFor(tree), collapsedIssuesFor(tree));
						canvas._syncLaneRows?.();
						return;
					}
					const branchIssueId = action === "enter-branch" ? issueId : null;
					enterTree(group.dataset.tree, Number(group.dataset.round), branchIssueId);
				});
				if (state.treeFocusIssue?.treeId === tree.id) {
					focusTreeBranch(canvas, state.treeFocusIssue.issueId === tree.id ? "" : state.treeFocusIssue.issueId);
				}
				return h(
					"div",
					{ class: "tree-band-body" },
					treeLaneLabels(tree, layout, canvas),
					h("div", { class: "tree-band-canvas" }, canvas),
				);
			})(),
		);
	});

	const headNodes = [
		state.treesStale ? h("span", { class: "tree-stale", text: "提示词已更新，建议重新拆分" }) : null,
		state.treesUncertainCount ? h("span", { class: "tree-uncertain-badge", text: `待确认 ${state.treesUncertainCount} 轮` }) : null,
		state.treesActiveJob?.status === "paused"
			? h("button", {
					class: "tree-manual-btn",
					type: "button",
					text: `有暂停的拆分（${state.treesActiveJob.processed}/${state.treesActiveJob.total}）· 继续`,
					onclick: () => openSplitPauseDialog(state.treesActiveJob),
				})
			: null,
		state.treesStaleOverrides ? h("span", { class: "tree-stale", text: `${state.treesStaleOverrides} 条人工调整已失效` }) : null,
		state.treesOverrideCount
			? h(
					"button",
					{ class: "tree-manual-btn", type: "button", title: "清除本会话的全部人工调整", onclick: openTreeResetConfirm },
					`手动调整 ${state.treesOverrideCount} 处 · 恢复自动`,
				)
			: null,
		state.treeError ? h("span", { class: "tree-stale", text: state.treeError }) : null,
	].filter(Boolean);

	// 列头：轮次 / 问题 / 具体轮次刻度；刻度与画布节点同 x（14 + q*16）
	const axisHead = h(
		"div",
		{ class: "tree-axis-head" },
		h(
			"div",
			{ class: "tree-axis-labels" },
			h("span", { class: "tree-axis-name", text: "问题" }),
		),
		h(
			"div",
			{ class: "tree-axis-ruler" },
			rulerSvg,
		),
	);

	const graphBody = h("div", { class: "tree-graph-body" }, axisHead, ...bands);
	const splitter = h("div", {
		class: "tree-splitter",
		role: "separator",
		"aria-orientation": "vertical",
		title: "拖动调整问题列宽",
	});
	graphBody.append(splitter);
	const graph = h(
		"div",
		{ class: "tree-graph" },
		headNodes.length ? h("div", { class: "tree-graph-head" }, ...headNodes) : null,
		graphBody,
	);
	graph.style.setProperty("--tree-label-width", `${state.treeLabelWidth}px`);
	mainInner.replaceChildren(graph);
	splitter.addEventListener("pointerdown", (event) => {
		event.preventDefault();
		try {
			splitter.setPointerCapture(event.pointerId);
		} catch {
			/* 合成事件/无活动指针时忽略 */
		}
		const startX = event.clientX;
		const startWidth = state.treeLabelWidth;
		const onMove = (moveEvent) => {
			const next = Math.min(480, Math.max(160, Math.round(startWidth + (moveEvent.clientX - startX))));
			state.treeLabelWidth = next;
			graph.style.setProperty("--tree-label-width", `${next}px`);
		};
		const onUp = () => {
			splitter.removeEventListener("pointermove", onMove);
			splitter.removeEventListener("pointerup", onUp);
			splitter.classList.remove("is-dragging");
			try {
				splitter.releasePointerCapture(event.pointerId);
			} catch {
				/* 指针已释放 */
			}
			renderMain();
		};
		splitter.classList.add("is-dragging");
		splitter.addEventListener("pointermove", onMove);
		splitter.addEventListener("pointerup", onUp);
	});

	// 悬停详情（跟随节点，展示轮次、所属问题标题、待确认原因与提问摘要）
	const tip = h("div", { class: "tree-tip", hidden: true });
	graph.append(tip);
	const showTip = (group, event) => {
		const round = Number(group.dataset.round) + 1;
		const q = (state.data?.questions ?? []).find((item) => item.index === Number(group.dataset.round));
		const text = q?.summary ?? "";
		const issueTitle = group.dataset.issueTitle ? ` · ${group.dataset.issueTitle}` : "";
		const manual = group.dataset.manual === "1" ? " · 手动调整" : "";
		const uncertain = group.dataset.uncertain === "1" ? ` · 待确认${group.dataset.reason ? `（${group.dataset.reason}）` : ""}` : "";
		tip.textContent = `第 ${round} 轮${issueTitle}${uncertain}${manual}${text ? ` · ${text}` : ""}`;
		tip.hidden = false;
		const rect = graph.getBoundingClientRect();
		tip.style.left = `${Math.min(event.clientX - rect.left + 12, rect.width - 280)}px`;
		tip.style.top = `${event.clientY - rect.top + 14}px`;
	};
	graph.addEventListener("mouseover", (event) => {
		const group = event.target instanceof Element ? event.target.closest(".tree-node-group") : null;
		if (group) showTip(group, event);
	});
	graph.addEventListener("mouseout", (event) => {
		const group = event.target instanceof Element ? event.target.closest(".tree-node-group") : null;
		if (group) tip.hidden = true;
	});
	graph.addEventListener("mouseleave", () => {
		tip.hidden = true;
	});
	graph.addEventListener("click", (event) => {
		const target = event.target instanceof Element ? event.target : null;
		if (target?.closest(".tree-node-group") || target?.closest(".tree-lane-row")) return;
		state.treeFocusIssue = null;
		for (const canvas of graph.querySelectorAll(".tree-canvas")) focusTreeBranch(canvas, "");
		for (const row of graph.querySelectorAll(".tree-lane-row")) row.classList.remove("is-selected");
	});
	graph.addEventListener("contextmenu", (event) => {
		tip.hidden = true; // 右键菜单出现时立刻收起悬停提示，避免两层浮层叠着
		const target = event.target instanceof Element ? event.target : null;
		const group = target?.closest(".tree-node-group");
		if (group) {
			event.preventDefault();
			openTreeMenu(event.clientX, event.clientY, { treeId: group.dataset.tree, nodeKey: group.dataset.key });
		}
	});
}

/** 压缩摘要区间：最后一次 compaction + 被它整轮摘掉的轮次（服务端只对最后一次打 inContext=false）。 */
function summaryZoneInfo() {
	const questions = state.data?.questions ?? [];
	let compaction = null;
	let compactionQ = null;
	for (const q of questions) {
		for (const ev of q.events ?? []) {
			if (ev.kind === "compaction") {
				compaction = ev;
				compactionQ = q;
			}
		}
	}
	if (!compaction || !compactionQ) return null;
	const summarized = new Set();
	for (const q of questions) {
		if (q.index < 0 || q.index >= compactionQ.index) continue;
		const events = q.events ?? [];
		if (events.length && events.every((ev) => ev.inContext === false)) summarized.add(q.index);
	}
	return { compId: compaction.id, compQIndex: compactionQ.index, summarized, count: summarized.size, zone: compaction.compaction?.zone ?? {} };
}

/** 点「已压缩」→ 展开对应轮次并闪一下压缩摘要行。 */
function revealSummary(compId) {
	if (!findEvent(compId)) return;
	const q = (state.data?.questions ?? []).find((item) => (item.events ?? []).some((ev) => ev.id === compId));
	if (!q) return;
	if (state.folded.has(q.index)) {
		state.folded.delete(q.index);
		renderMain();
	}
	requestAnimationFrame(() => {
		const row = mainInner.querySelector(`.ev[data-eid="${CSS.escape(compId)}"]`);
		if (!row) return;
		row.scrollIntoView({ block: "center" });
		row.classList.add("is-flash");
		setTimeout(() => row.classList.remove("is-flash"), 1400);
	});
}

function renderMain() {
	updateDeriveButtons();
	// 详情面板常驻 ev-overlay（modal）：不受 mainInner replaceChildren 影响，
	// el("dv-*") 的 getElementById 引用始终在文档内
	if (!state.selectedId) {
		mainInner.replaceChildren(h("div", { class: "empty", text: "左侧选择一个会话查看轨迹" }));
		return;
	}
	if (state.treeOverview) {
		state.summaryZone = null;
		renderTopicOverview();
		return;
	}
	state.summaryZone = summaryZoneInfo();
	const allQuestions = state.data?.questions ?? [];
	// 归档视图：复用轨迹列表，只保留被移出的轮次（含子树移出的后代）；恢复按钮只在移出根上
	const archiveByQ = new Map();
	if (state.treeArchive) {
		for (const entry of state.treesExcluded ?? []) {
			const members = Array.isArray(entry.members) && entry.members.length ? entry.members : [{ key: entry.key, qIndex: entry.qIndex, label: entry.label }];
			for (const member of members) {
				if (!archiveByQ.has(member.qIndex)) archiveByQ.set(member.qIndex, { entry, member });
			}
		}
	}
	// 主题视图：只渲染该树内的轮次（搜索、折叠、详情都随之限定）
	const questions = state.treeArchive
		? allQuestions.filter((q) => archiveByQ.has(q.index))
		: state.treeId && state.treeKeys
			? allQuestions.filter((q) => state.treeKeys.has(questionNodeKey(q)))
			: allQuestions;
	if (questions.length === 0) {
		mainInner.replaceChildren(
			h("div", {
				class: "empty",
				text: state.treeArchive
					? "没有已移出的轮次"
					: state.treeId
						? "该问题下没有可显示的轮次（可能已被裁剪或过滤）"
						: "该会话还没有提问（或正在加载）",
			}),
		);
		return;
	}
	updatePerspectiveButton();
	const matches = state.searchIndex.search(state.query);
	const terms = state.query.trim() ? state.query.trim().split(/\s+/) : [];
	// 模型视角：现行压缩摘要是模型上下文的第一条消息，提升到时间线最前；
	// 不提升会挂在触发轮末尾——切点落在轮中间时表现为「轮尾内容排在压缩前」，与上下文序不符
	const modelView = state.perspective === "model";
	const leadEvents = modelView
		? questions
				.flatMap((q) => q.events ?? [])
				.filter(
					(ev) =>
						ev.kind === "compaction" &&
						ev.inContext !== false &&
						eventPasses(state.filters, ev.kind) &&
						(!matches || matches.has(ev.id)),
				)
		: [];
	mainInner.replaceChildren(
		...(leadEvents.length
			? [
					h(
						"div",
						{ class: "context-lead", role: "region", "aria-label": "模型上下文起点：压缩摘要" },
						h("div", { class: "context-lead-cap", text: "上下文起点 · 压缩摘要" }),
						...leadEvents.map((ev) => renderEvent(ev, terms)),
					),
				]
			: []),
		...orderedQuestions(questions)
			.map((q) => {
			const shown = visibleEventsOf(q, matches);
			// 搜索激活时：无命中的轮次整轮隐藏（过滤 ∩ 搜索，不再渲染空框）；
			// 模型视角下被压缩/裁剪殆尽的轮同理整轮隐藏（其内容只剩摘要或已不在上下文）
			if ((matches || state.perspective === "model") && shown.length === 0) return null;
			const roundLabel = q.index < 0 ? "会话开始" : `第 ${q.index + 1} 轮`;
			// 裁剪只改样式（删除线），轮次与条目仍可展开/点开看详情
			const roundCropped = roundCroppedOf(q);
			const summarized = state.perspective !== "model" && Boolean(state.summaryZone?.summarized.has(q.index));
			const body = shown.length ? shown.map((ev) => renderEvent(ev, terms, eventCropped(ev, q))) : h("div", { class: "ev-empty" });
			// 搜索激活时命中轮次强制展开（否则只显示轮次头看不到命中内容）；清空搜索恢复原折叠状态
			const folded = matches ? false : state.folded.has(q.index);
			// 轮头勾选态由本轮条目的选中情况派生：全选中=all、部分=some、无=none
			const roundSel = roundSelectedState(q);
			const headerControls = [];
			const archived = state.treeArchive ? archiveByQ.get(q.index) : null;
			if (archived && archived.member.key === archived.entry.key) {
				headerControls.push(
					h("button", {
						class: "q-restore",
						type: "button",
						dataset: { restore: archived.entry.key },
						title: archived.entry.hiddenIssueId ? `恢复问题「${archived.entry.issueTitle || ""}」到问题` : `恢复${roundLabel}到问题`,
						onclick: (event) => {
							event.stopPropagation();
							if (archived.entry.hiddenIssueId) void treePatchIssue(archived.entry.hiddenIssueId, { hidden: false });
							else void treeResetRound(archived.entry.key);
						},
					}, "恢复"),
				);
			}
			if (state.cropMode) {
				headerControls.push(
					h(
						"button",
						{
							class: "q-eye",
							type: "button",
							dataset: { eye: String(q.index) },
							title: roundCropped ? `取消裁剪${roundLabel}（整轮）` : `裁剪${roundLabel}（整轮，后续对话模型看不到）`,
							"aria-label": roundCropped ? `取消裁剪${roundLabel}` : `裁剪${roundLabel}`,
							"aria-pressed": String(roundCropped),
						},
						svgIcon("scissors"),
					),
				);
			}
			if (selectMode()) {
				headerControls.push(
					h("input", {
						class: "q-check",
						type: "checkbox",
						dataset: { check: String(q.index) },
						title: roundSel === "all" ? `取消全选${roundLabel}（可见条目）` : `全选${roundLabel}的可见条目（过滤/搜索隐藏的不选）`,
						"aria-label": `全选${roundLabel}的可见条目`,
						checked: roundSel === "all",
					}),
				);
			}
			const roundNo = h("span", { class: "q-no", text: roundLabel, title: folded ? "点击展开本轮" : "点击收起本轮", role: "button", tabindex: 0 });
			const caret = h("span", { class: "q-caret", text: folded ? "▸" : "▾", "aria-hidden": "true" });
			const digest = summarized
				? h(
						"span",
						{
							class: "q-digest",
							text: "已压缩",
							role: "button",
							tabindex: "0",
							dataset: { summary: state.summaryZone.compId },
							title: `这轮已被压缩，模型上下文看不到；点击跳到摘要（第 ${state.summaryZone.compQIndex + 1} 轮）`,
						},
					)
				: null;
			const timeNode = h("span", { class: "q-time", text: fmtTime(q.ts) || "" });
			const statsNode = h("span", { class: "q-stats", text: qStats(q) });
			// 主题视图：轮次号放第一列，控件与折叠箭头后置
			const inTreeView = Boolean(state.treeId);
			const headChildren = inTreeView
				? [roundNo, caret, ...headerControls, digest, timeNode, statsNode]
				: [...headerControls, caret, roundNo, digest, timeNode, statsNode];
			return h(
				"section",
				{ class: `question${folded ? " folded" : ""}${roundCropped ? " is-cropped" : ""}`, id: `q-${q.index}`, dataset: { q: String(q.index) } },
				h("header", { class: `q-head${inTreeView ? " is-tree" : ""}` }, ...headChildren),
				h("div", { class: "q-body" }, body),
			);
		})
			.filter(Boolean),
	);
	if (matches && mainInner.children.length === 0) {
		mainInner.replaceChildren(h("div", { class: "empty", text: "没有匹配的轨迹（搜索与过滤无交集）" }));
	}
	// 轮头 checkbox 的部分选中态只能靠 DOM 属性设置（HTML 没有 indeterminate 属性）
	for (const input of mainInner.querySelectorAll(".q-check")) {
		const q = questions.find((x) => String(x.index) === input.dataset.check);
		if (q) input.indeterminate = roundSelectedState(q) === "some";
	}
	updateFoldAll();
	// 行重建后同步弹窗状态：行被过滤/折叠掉时收起弹窗，行还在则同步 is-open 高亮（弹窗本体常驻 overlay 不重建）
	attachOpenPanel();
}

// ---------------------------------------------------------------------------
// 详情内联面板：点轨迹行在行下方展开；行不在（被过滤/折叠/隐藏）时收起
// ---------------------------------------------------------------------------

function findEvent(id) {
	for (const q of state.data?.questions ?? []) {
		for (const ev of q.events ?? []) {
			if (ev.id === id) return ev;
		}
	}
	return null;
}

function chipNode(label, value, cls) {
	return h("span", { class: `chip${cls ? ` ${cls}` : ""}` }, label, value ? h("b", { text: value }) : null);
}

function usageText(u) {
	if (!u) return "";
	const bits = [];
	if (u.input) bits.push(`in ${fmtTokens(u.input)}`);
	if (u.output) bits.push(`out ${fmtTokens(u.output)}`);
	if (u.cacheRead) bits.push(`cache读 ${fmtTokens(u.cacheRead)}`);
	if (u.cacheWrite) bits.push(`cache写 ${fmtTokens(u.cacheWrite)}`);
	if (u.reasoning) bits.push(`思维 ${fmtTokens(u.reasoning)}`);
	if (u.totalTokens) bits.push(`合计 ${fmtTokens(u.totalTokens)}`);
	if (u.cost?.total) bits.push(fmtCost(u.cost.total));
	return bits.join(" · ");
}

function panelMetaNodes(view, light) {
	const nodes = [];
	if (view.iso) nodes.push(chipNode("时间", new Date(view.iso).toLocaleString()));
	if (view.msg?.model) nodes.push(chipNode("模型", [view.msg.provider, view.msg.model].filter(Boolean).join("/")));
	if (view.msg?.durationMs !== undefined) nodes.push(chipNode("耗时", formatDurationMillis(view.msg.durationMs)));
	if (view.msg?.usage) nodes.push(chipNode("用量", usageText(view.msg.usage)));
	if (view.msg?.stopReason) nodes.push(chipNode("结束", view.msg.stopReason));
	if (view.thinkingLevel?.level) nodes.push(chipNode("思考等级", view.thinkingLevel.level));
	if (view.modelChange) nodes.push(chipNode("切换到", `${view.modelChange.provider ?? "?"}/${view.modelChange.modelId ?? "?"}`));
	if (view.tool?.durationMs !== undefined) nodes.push(chipNode("工具耗时", formatDurationMillis(view.tool.durationMs)));
	if (view.compaction?.tokensBefore) nodes.push(chipNode("压缩前", fmtTokens(view.compaction.tokensBefore)));
	if (view.compaction?.zone?.chars && view.compaction?.zone?.summaryChars) {
		nodes.push(chipNode("压缩比", `≈1/${Math.max(1, Math.round(view.compaction.zone.chars / view.compaction.zone.summaryChars))}`));
	}
	if (view.compaction?.usage) {
		const u = view.compaction.usage;
		const bits = [
			u.input !== undefined ? `${fmtTokens(u.input)} in` : "",
			u.output !== undefined ? `${fmtTokens(u.output)} out` : "",
			u.reasoning ? `${fmtTokens(u.reasoning)} 推理` : "",
			u.cost?.total ? fmtCost(u.cost.total) : "",
		].filter(Boolean);
		if (bits.length) nodes.push(chipNode("压缩调用开销", bits.join(" · ")));
	}
	if (view.compaction) nodes.push(chipNode("触发方式", view.compaction.fromHook ? "hook 手动" : "自动（上下文超限）"));
	if (view.tool?.isError) nodes.push(chipNode("出错", "", "err"));
	if (light?.truncated && (!state.openFull || state.openFull.id !== view.id)) nodes.push(chipNode("加载全文中…", "", "loading"));
	return nodes;
}

function nestedListNode(tool) {
	const nested = tool.nested ?? [];
	if (!nested.length) return [];
	return [
		h("h4", { text: `子调用（${nested.length}）` }),
		h(
			"ul",
			{ class: "nested" },
			...nested.map((n) =>
				h(
					"li",
					null,
					h("code", { text: String(n.name ?? "?") }),
					n.status ? ` · ${n.status}` : "",
					n.durationMs ? ` · ${formatDurationMillis(n.durationMs)}` : "",
					n.error ? h("span", { class: "err", text: ` · ${typeof n.error === "string" ? n.error : JSON.stringify(n.error)}` }) : "",
				),
			),
		),
	];
}

function toolBody(view) {
	const t = view.tool ?? {};
	const isFull = state.openFull && state.openFull.id === view.id;
	const terms = searchTerms();
	const nodes = [
		h("div", { class: "kv" }, h("span", { text: "工具" }), h("b", { text: String(t.name ?? "") })),
		h("h4", { text: "参数" }),
		preNode(t.argsText ?? "", "wrap", terms),
		h("h4", { text: `结果${t.isError ? "（出错）" : ""}` }),
		t.result ? preNode(t.result, "wrap", terms) : muted("（未返回）"),
		...nestedListNode(t),
	];
	if (isFull && t.details !== undefined) {
		nodes.push(h("details", null, h("summary", { text: "结构化细节" }), preNode(JSON.stringify(t.details, null, 2), "wrap")));
	}
	return nodes;
}

function bashBody(view) {
	const b = view.bash ?? {};
	const terms = searchTerms();
	const flags = [b.cancelled ? "已取消" : "", b.excludeFromContext ? "不进上下文" : ""].filter(Boolean).join(" · ");
	return [
		h("div", { class: "kv" }, h("span", { text: "命令" })),
		preNode(b.command ?? "", "wrap", terms),
		h("div", { class: "kv" }, h("span", { text: "退出码" }), h("b", { text: String(b.exitCode ?? "?") }), flags ? ` · ${flags}` : ""),
		h("h4", { text: "输出" }),
		b.output ? preNode(b.output, "wrap", terms) : muted("（空）"),
	];
}

function systemBody(view) {
	const isFull = state.openFull && state.openFull.id === view.id;
	const sys = view.system ?? {};
	const nodes = [];
	const sections = sys.sections ?? [];
	if (sections.length) {
		nodes.push(h("h4", { text: "提示词段落" }));
		for (const s of sections) {
			nodes.push(
				h(
					"details",
					null,
					h("summary", null, h("code", { text: String(s.name) }), isFull ? "" : ` · ${s.chars ?? 0} 字符`),
					// sys-text 标记：提示词段落可翻译（与工具参数/结果、bash 输出的 pre 区分）
					isFull && typeof s.text === "string" ? preNode(s.text, "wrap sys-text", searchTerms()) : muted("加载全文中…"),
				),
			);
		}
	}
	if (sys.toolsAdded?.length) {
		nodes.push(h("h4", { text: "工具新增" }));
		nodes.push(h("div", { class: "chips" }, ...sys.toolsAdded.map((n) => h("code", { text: `+${n}` }))));
	}
	if (sys.toolsRemoved?.length) {
		nodes.push(h("h4", { text: "工具移除" }));
		nodes.push(h("div", { class: "chips" }, ...sys.toolsRemoved.map((n) => h("code", { text: `-${n}` }))));
	}
	return nodes;
}

function panelBodyNodes(view) {
	switch (view.kind) {
		case "thinking":
			return view.redacted && !view.text ? [muted("（加密思维，无明文可展示）")] : [mdNode(view.text)];
		case "text":
		case "answer":
			return [mdNode(view.text)];
		case "user":
			return [...(view.images ? [muted(`含 ${view.images} 张图片`)] : []), mdNode(view.text)];
		case "tool":
			return toolBody(view);
		case "bash":
			return bashBody(view);
		case "system":
			return systemBody(view);
		case "compaction":
			return [mdNode(view.compaction?.summary ?? "")];
		case "branch":
			return [mdNode(view.branch?.summary ?? "")];
		case "custom":
			return [
				...(view.custom?.customType ? [h("div", { class: "kv" }, h("span", { text: "类型" }), h("b", { text: String(view.custom.customType) }))] : []),
				mdNode(view.custom?.text ?? ""),
			];
		case "error":
			return [
				...(view.error?.stopReason ? [h("div", { class: "kv" }, h("span", { text: "结束原因" }), h("b", { text: String(view.error.stopReason) }))] : []),
				...(view.error?.model ? [h("div", { class: "kv" }, h("span", { text: "模型" }), h("b", { text: [view.error.provider, view.error.model].filter(Boolean).join("/") }))] : []),
				preNode(view.error?.message ?? "", "wrap"),
			];
		case "usage":
			return [
				h("div", { class: "kv" }, h("span", { text: "类别" }), h("b", { text: String(view.usageEntry?.kind ?? "") })),
				h(
					"div",
					{ class: "kv" },
					h("span", { text: "模型" }),
					h("b", { text: [view.usageEntry?.provider, view.usageEntry?.model].filter(Boolean).join("/") }),
				),
				...(view.usageEntry?.usage ? [preNode(JSON.stringify(view.usageEntry.usage, null, 2), "wrap")] : []),
			];
		case "approval": {
			const ap = view.approval ?? {};
			const verdict = ap.verdict ?? {};
			const action = ap.action ?? {};
			const cmd = Array.isArray(action.command) ? action.command.join(" ") : "";
			return [
				h(
					"div",
					{ class: "kv" },
					h("span", { text: "判定" }),
					h("b", { text: `${verdict.outcome === "allow" ? "✓ 放行" : verdict.outcome === "deny" ? "✗ 拒绝" : verdict.outcome ?? "?"} · 风险 ${verdict.risk_level ?? "?"}` }),
				),
				...(cmd ? [h("div", { class: "kv" }, h("span", { text: "命令" })), preNode(cmd, "wrap")] : []),
				...(action.justification ? [h("div", { class: "kv" }, h("span", { text: "理由" }), h("b", { text: String(action.justification) }))] : []),
				...(verdict.rationale ? [h("h4", { text: "审批依据" }), mdNode(verdict.rationale)] : []),
			];
		}
		case "context-edit":
			return [
				h("div", { class: "kv" }, h("span", { text: "目标条目" }), h("b", { text: String(view.contextEdit?.targetId ?? "") })),
				preNode(view.contextEdit?.replacement ?? "", "wrap"),
			];
		default:
			return [preNode(JSON.stringify(view, null, 2), "wrap")];
	}
}

/** details 的稳定键：优先 summary 里 code 的名称（如提示词段落名），否则 summary 文本。 */
function detailKey(d) {
	return d.querySelector("summary code")?.textContent ?? d.querySelector("summary")?.textContent ?? "";
}

/** 重建面板内容；keepState=true 时保留滚动位置与各 <details> 展开态（轮询/全文到达不打断阅读）。 */
function renderPanel(keepState = false) {
	const light = state.openId ? findEvent(state.openId) : null;
	if (!light) return;
	const full = state.openFull && state.openFull.id === light.id ? state.openFull : null;
	const view = full ?? light;
	transSeq++;
	resetTranslateUi();
	const body = el("dv-body");
	const prevScroll = keepState ? body.scrollTop : 0;
	const openKeys = keepState ? new Set([...body.querySelectorAll("details[open]")].map(detailKey)) : null;
	el("dv-meta").replaceChildren(...panelMetaNodes(view, light));
	body.replaceChildren(...panelBodyNodes(view));
	if (openKeys) for (const d of body.querySelectorAll("details")) if (openKeys.has(detailKey(d))) d.open = true;
	body.scrollTop = prevScroll;
}

async function loadFull(id) {
	try {
		const params = new URLSearchParams({ id });
		if (state.selectedId) params.set("session", state.selectedId);
		params.set("source", state.source);
		const res = await fetch(`/api/event?${params}`);
		if (!res.ok) return;
		const j = await res.json();
		if (state.openId !== id || !j.event) return;
		state.openFull = j.event;
		renderPanel(true);
	} catch {
		/* 网络失败时保持 light 展示 */
	}
}

/** 打开轨迹行详情为居中弹窗；仅关闭按钮可关闭（点同一行/遮罩/Esc 均不关，换行切换内容）。 */
function openPanel(id) {
	if (state.openId === id) return;
	state.openId = id;
	state.openFull = null;
	const light = findEvent(id);
	state.openLightJson = JSON.stringify(light ?? null);
	// 换行只换内容，保留拖出的位置与尺寸；关闭面板时才复位居中
	renderPanel();
	// 行不可见（被过滤/折叠）时 attachOpenPanel 已收尾，不再拉全文/写 hash
	if (!attachOpenPanel()) return;
	if (light?.truncated) loadFull(id);
	writeViewHash();
}

/** 弹窗已常驻 overlay：这里只同步行高亮与显隐；行不在（被过滤/折叠/隐藏轮）时收起。返回是否展开。 */
function attachOpenPanel() {
	if (!state.openId) return false;
	const row = mainInner.querySelector(`.ev[data-eid="${state.openId}"]`);
	if (!row) {
		closePanel();
		return false;
	}
	for (const open of mainInner.querySelectorAll(".ev.is-open")) open.classList.remove("is-open");
	row.classList.add("is-open");
	panelOverlay.hidden = false;
	return true;
}

function refreshOpen() {
	if (!state.openId) return;
	const light = findEvent(state.openId);
	if (!light) {
		closePanel();
		return;
	}
	// 事件内容没变就完全不动 DOM：轮询期间不打断阅读（展开的段落、滚动位置、已加载全文都保留）
	const json = JSON.stringify(light);
	if (json === state.openLightJson) {
		// 全文尚未到手（如上次拉取失败）则继续尝试；成功后 renderPanel(true) 保留展开态
		if (!state.openFull && light.truncated) loadFull(light.id);
		return;
	}
	state.openLightJson = json;
	state.openFull = null;
	renderPanel(true);
	if (light.truncated) loadFull(light.id);
}

function closePanel() {
	state.openId = null;
	state.openFull = null;
	state.openLightJson = "";
	panelOverlay.hidden = true;
	for (const open of mainInner.querySelectorAll(".ev.is-open")) open.classList.remove("is-open");
	transSeq++;
	setSettingsOpen(false);
	setCopyMenuOpen(false);
	writeViewHash();
}

// ---------------------------------------------------------------------------
// 侧边对话栏（顶栏对话按钮开关，位于主题按钮右侧）：消息流与流式渲染由 chat.js
// 接管（/api/chat/*），本文件只负责开关、宽度/高度拖拽与依赖注入。
// ---------------------------------------------------------------------------

const CHAT_INPUT_MAX_H = 132; // 与 CSS .chat-input max-height 同步（约 6 行封顶后内部滚动）

function currentChatKey() {
	return `${state.source}:${state.selectedId ?? ""}`;
}

/** 把当前选中集写回 session_ui.contextIds。 */
function saveChatContext() {
	if (!state.selectedId) return;
	updateSessionPrefs(state.source, state.selectedId, { contextIds: [...state.selectedEvs] });
}

/** 剪掉投影里已不存在的事件 id；返回是否有变化。 */
function pruneChatContext() {
	if (!state.data) return false;
	const valid = new Set();
	for (const q of state.data.questions ?? []) for (const ev of q.events ?? []) valid.add(ev.id);
	const kept = pruneContextIds([...state.selectedEvs], valid);
	const changed = kept.length !== state.selectedEvs.size;
	if (changed) {
		state.selectedEvs = new Set(kept);
		saveChatContext();
	}
	return changed;
}

/** 从 session_ui.contextIds 恢复当前 source:session 的选中集（有投影时顺带 prune）。 */
async function restoreChatContext() {
	const key = currentChatKey();
	const source = state.source;
	const sessionId = state.selectedId;
	if (!sessionId) {
		state.selectedEvs = new Set();
		state.chatCtxKey = key;
		return;
	}
	const prefs = await loadSessionPrefs(source, sessionId);
	if (currentChatKey() !== key) return;
	state.selectedEvs = new Set(prefs.contextIds ?? []);
	state.chatCtxKey = key;
	pruneChatContext();
	renderMain();
	chat?.onSelectionChanged?.();
}

function addSelectedIds(ids) {
	for (const id of [...new Set(ids)]) state.selectedEvs.add(id);
	return true;
}

function autoGrowChatInput() {
	// 手动拖过高度时交给 CSS 撑满，不再按内容改 height（否则会把拖拽结果覆盖掉）
	if (el("chat-drawer").dataset.composer === "manual") return;
	const input = el("chat-input");
	input.style.height = "auto";
	input.style.height = `${Math.min(input.scrollHeight, CHAT_INPUT_MAX_H)}px`;
}

// ---------------------------------------------------------------------------
// 侧边对话栏开关：顶栏对话按钮（主题按钮右侧）驱动，开态写服务端全局偏好
// ---------------------------------------------------------------------------

function setChatOpen(open) {
	if (open) void restoreChatContext();
	else saveChatContext();
	state.chatOpen = open;
	el("chat-drawer").hidden = !open;
	const btn = el("chat-btn");
	btn.setAttribute("aria-pressed", String(open));
	const label = open ? "收起侧边对话" : "打开侧边对话";
	btn.title = label;
	btn.setAttribute("aria-label", label);
	queueGlobalPrefs({ chatOpen: open });
	chat.setOpen(open);
	renderMain();
	updateDistillButton();
}

// ---------------------------------------------------------------------------
// 对话栏宽度：左缘拖拽（260px ~ 90vw），双击恢复默认，宽度写服务端全局偏好
// ---------------------------------------------------------------------------

const CHAT_DEFAULT_W = 440;
const CHAT_MIN_W = 260;

function chatMaxWidth() {
	return Math.min(Math.round(window.innerWidth * 0.9), 1100);
}

function clampChatWidth(width) {
	return Math.min(Math.max(Math.round(width), CHAT_MIN_W), chatMaxWidth());
}

/** 只改当前宽度（拖动过程用，不写存储）。 */
function previewChatWidth(width) {
	el("chat-drawer").style.setProperty("--tw-chat-w", `${clampChatWidth(width)}px`);
}

/** 落定宽度并写服务端全局偏好。 */
function commitChatWidth(width) {
	previewChatWidth(width);
	queueGlobalPrefs({ chatWidth: clampChatWidth(width) });
}

function loadChatWidth() {
	const saved = Number(globalPrefs.chatWidth) || 0;
	if (saved > 0) previewChatWidth(saved);
}

function bindChatResize() {
	const handle = el("chat-resize");
	if (!handle) return;
	handle.addEventListener("pointerdown", (e) => {
		if (e.button !== 0) return;
		e.preventDefault();
		const drawerEl = el("chat-drawer");
		const start = { x: e.clientX, width: drawerEl.getBoundingClientRect().width };
		handle.classList.add("dragging");
		try {
			handle.setPointerCapture(e.pointerId);
		} catch {
			/* 合成事件/环境不支持捕获时靠 window 监听兑底 */
		}
		// 左缘：指针往左拉 = 变宽
		const onMove = (ev) => previewChatWidth(start.width - (ev.clientX - start.x));
		const onEnd = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
			handle.classList.remove("dragging");
			commitChatWidth(drawerEl.getBoundingClientRect().width);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	});
	handle.addEventListener("dblclick", () => commitChatWidth(CHAT_DEFAULT_W));
	handle.addEventListener("keydown", (e) => {
		if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
		e.preventDefault();
		const step = e.shiftKey ? 64 : 16;
		commitChatWidth(el("chat-drawer").getBoundingClientRect().width + (e.key === "ArrowLeft" ? step : -step));
	});
	// 窗口变窄时把超宽的对话栏收回可视范围（不写回存储，复原窗口后保留原偏好）
	window.addEventListener("resize", () => {
		const drawerEl = el("chat-drawer");
		if (drawerEl.getBoundingClientRect().width > chatMaxWidth()) previewChatWidth(chatMaxWidth());
	});
}

// ---------------------------------------------------------------------------
// 输入区高度：拖拽编辑框上边（96px ~ 70vh），双击恢复自适应，高度写服务端全局偏好
// ---------------------------------------------------------------------------

const COMPOSER_MIN_H = 96;

function composerMaxHeight() {
	return Math.min(Math.round(window.innerHeight * 0.7), 600);
}

function clampComposerHeight(height) {
	return Math.min(Math.max(Math.round(height), COMPOSER_MIN_H), composerMaxHeight());
}

/** 当前输入区高度（未手动调过时为 0，表示按内容自适应）。 */
function composerHeight() {
	return Number.parseFloat(el("chat-drawer").style.getPropertyValue("--tw-composer-h")) || 0;
}

/** 只改当前高度（拖动过程用，不写存储）；手动态下 textarea 撑满输入区。 */
function previewComposerHeight(height) {
	const drawerEl = el("chat-drawer");
	drawerEl.dataset.composer = "manual";
	drawerEl.style.setProperty("--tw-composer-h", `${clampComposerHeight(height)}px`);
}

/** 落定高度并写服务端全局偏好。 */
function commitComposerHeight(height) {
	previewComposerHeight(height);
	queueGlobalPrefs({ composerHeight: clampComposerHeight(height) });
}

/** 恢复自适应：清掉手动高度（textarea 重新按内容 + 132px 上限增长）。 */
function resetComposerHeight() {
	const drawerEl = el("chat-drawer");
	delete drawerEl.dataset.composer;
	drawerEl.style.removeProperty("--tw-composer-h");
	el("chat-input").style.height = "";
	autoGrowChatInput();
	queueGlobalPrefs({ composerHeight: 0 });
}

function loadComposerHeight() {
	const saved = Number(globalPrefs.composerHeight) || 0;
	if (saved > 0) previewComposerHeight(saved);
}

function bindComposerResize() {
	const handle = el("composer-resize");
	if (!handle) return;
	handle.addEventListener("pointerdown", (e) => {
		if (e.button !== 0) return;
		e.preventDefault();
		const composer = handle.parentElement;
		const start = { y: e.clientY, height: composer.getBoundingClientRect().height };
		handle.classList.add("dragging");
		try {
			handle.setPointerCapture(e.pointerId);
		} catch {
			/* 合成事件/环境不支持捕获时靠 window 监听兑底 */
		}
		// 上边：指针往上拉 = 变高
		const onMove = (ev) => previewComposerHeight(start.height - (ev.clientY - start.y));
		const onEnd = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onEnd);
			window.removeEventListener("pointercancel", onEnd);
			handle.classList.remove("dragging");
			commitComposerHeight(composer.getBoundingClientRect().height);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onEnd);
		window.addEventListener("pointercancel", onEnd);
	});
	handle.addEventListener("dblclick", () => resetComposerHeight());
	handle.addEventListener("keydown", (e) => {
		if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
		e.preventDefault();
		const step = e.shiftKey ? 64 : 16;
		const base = composerHeight() || handle.parentElement.getBoundingClientRect().height;
		commitComposerHeight(base + (e.key === "ArrowUp" ? step : -step));
	});
	// 窗口变矮时把过高的输入区收回可视范围（不写回存储，复原后保留原偏好）
	window.addEventListener("resize", () => {
		if (composerHeight() > composerMaxHeight()) previewComposerHeight(composerMaxHeight());
	});
}

// ---------------------------------------------------------------------------
// 视图位置（URL hash）：#s=<会话id>&e=<事件id> —— 刷新不丢展开的详情。
// 事件 id 仅会话内唯一，必须连同会话一起记录；用 replaceState 不产生历史记录。
// ---------------------------------------------------------------------------

function readViewHash() {
	if (!location.hash) return null;
	const params = new URLSearchParams(location.hash.slice(1));
	const a = params.get("a");
	const s = params.get("s");
	const e = params.get("e");
	if (!a && !s) return null;
	return { a: a || "pi", s, e: s ? e : null };
}

function writeViewHash() {
	const parts = [`a=${encodeURIComponent(state.source)}`];
	if (state.selectedId) parts.push(`s=${encodeURIComponent(state.selectedId)}`);
	if (state.openId && state.selectedId) parts.push(`e=${encodeURIComponent(state.openId)}`);
	const hash = state.selectedId || state.openId ? `#${parts.join("&")}` : "";
	if (location.hash !== hash) history.replaceState(null, "", hash || `${location.pathname}${location.search}`);
}

// ---------------------------------------------------------------------------
// Agent 选择栏（最左竖条）：每个按钮一个轨迹源；源由 /api/sources 列出（存在才显示）
// ---------------------------------------------------------------------------

const SOURCE_BADGE = { pi: "π", codex: "Codex" };

async function pollSources() {
	try {
		const res = await fetch("/api/sources");
		if (!res.ok) return;
		const j = await res.json();
		const sources = j.sources ?? [];
		if (JSON.stringify(sources) !== JSON.stringify(state.sources)) {
			state.sources = sources;
			renderRail();
			renderTopbar();
		}
		updateAgentTreeBtn();
		// hash 恢复的源或当前源失效时回落到第一个可用源
		if (sources.length && !sources.some((s) => s.id === state.source)) switchSource(sources[0].id);
	} catch {
		/* 源列表失败不打断主循环 */
	}
}

function renderRail() {
	// 未来源占位：后端未接入前以菜单禁用项展示（原型：Claude Code / OpenCode 后续支持）
	const future = [
		{ id: "claude-code", label: "Claude Code" },
		{ id: "opencode", label: "OpenCode" },
	].filter((f) => !state.sources.some((s) => s.id === f.id));
	const current = state.sources.find((s) => s.id === state.source);
	const label = current?.label ?? state.source;
	el("source-select-icon").textContent = SOURCE_BADGE[state.source] ?? label.slice(0, 1);
	el("source-btn").title = `切换对话来源（当前：${label}）`;
	el("source-picker-hint").textContent = `${label} · 当前显示此来源的会话记录`;
	const items = [
		...state.sources.map((s) =>
			h(
				"button",
				{
					class: "menu-item",
					type: "button",
					role: "menuitemradio",
					"aria-checked": String(s.id === state.source),
					title: `${s.label}（${s.sessions} 会话）`,
					dataset: { source: s.id },
					onClick: () => {
						setSourceMenuOpen(false);
						switchSource(s.id);
					},
				},
				h("span", { class: "source-menu-icon", "aria-hidden": "true", text: SOURCE_BADGE[s.id] ?? s.label.slice(0, 1) }),
				s.id === state.source ? h("span", { class: "menu-check", "aria-hidden": "true", text: "✓" }) : null,
			),
		),
		...future.map((f) =>
			h(
				"button",
				{ class: "menu-item", type: "button", role: "menuitem", disabled: "disabled", title: "后续支持", dataset: { source: f.id } },
				h("span", { class: "source-menu-icon", "aria-hidden": "true", text: "?" }),
				h("span", { class: "menu-item-label", text: f.label }),
			),
		),
	];
	el("source-menu").replaceChildren(...items);
}

/** 切换轨迹源：每源独立的选中会话与折叠状态（分桶保存/恢复），临时态清空重拉。 */
function switchSource(id) {
	if (id === state.source || !id) return;
	saveChatContext();
	state.sourceSel[state.source] = state.selectedId;
	state.source = id;
	state.selectedId = state.sourceSel[id] ?? null;
	state.data = null;
	state.etag = null;
	state.sessions = [];
	state.sessionListKey = "";
	state.consoles = new Map();
	state.consoleCounts = new Map();
	state.consoleRecords = [];
	state.multiSelSessions.clear();
	state.sessionAnchorId = null;
	state.consolesSource = null;
	state.consolesKey = "";
	state.folded = new Set();
	state.hiddenQs = new Set();
	state.selectedEvs = new Set();
	state.chatCtxKey = null;
	state.croppedEntries = new Set();
	state.canContextEdit = false;
	state.canCropEntry = false;
	state.hiddenUserIds = new Set();
	state.query = "";
	state.sessionQuery = "";
	el("search").value = "";
	el("session-search").value = "";
	state.toolNames = [];
	state.searchIndex = new TrajectorySearchIndex();
	closePanel();
	restoreChatContext();
	renderRail();
	renderTopbar();
	renderSessions();
	chat.onConsolesChanged?.([]);
	chat.onSessionChanged();
	pollSessions(true);
	pollSession(true);
	writeViewHash();
}

// ---------------------------------------------------------------------------
// Agent 派生结构（codex）：当前项目的主会话 → 子任务树，点击节点进入轨迹
// ---------------------------------------------------------------------------

/** 工具条「派生」按钮只对 codex 源显示（pi 的子代理嵌在父会话内，无独立会话）。 */
// 派生树视图已移除（改为会话栏主线/全部过滤 + 子任务徽章）

// ---------------------------------------------------------------------------
// 抽屉工具栏：翻译（/api/translate 免费通道）/ 设置（目标语言、显示方式）
// ---------------------------------------------------------------------------

const TRANSLATE_SERVICES = [
	["google", "Google"],
	["bing", "微软（Bing）"],
];
const TRANSLATE_LANGS = [
	["zh-CN", "中文（简体）"],
	["zh-TW", "中文（繁體）"],
	["en", "English"],
	["ja", "日本語"],
];
const TRANSLATE_MODES = [
	["bilingual", "双语对照"],
	["only", "仅译文"],
];
const TRANS_BLOCK = "p, li, h1, h2, h3, h4, h5, h6, blockquote, td, th, dd, dt";
let transPrefs = { service: "bing", to: "zh-CN", mode: "bilingual" };
let transSeq = 0; // 每次翻译/重建/关闭递增，过期响应丢弃

/** 收集可翻译块：.md 内最外层文本块（容器块去重、代码占比 >1/3 跳过）＋ 提示词段落的 pre（sys-text，纯文本提示词不套代码占比规则）。 */
function translatableBlocks() {
	const blocks = [];
	for (const md of el("dv-body").querySelectorAll(".md")) {
		for (const node of md.querySelectorAll(TRANS_BLOCK)) {
			if (node.querySelector(TRANS_BLOCK)) continue;
			const text = node.textContent.trim();
			if (text.length < 2 || !/\p{L}/u.test(text)) continue;
			let codeChars = 0;
			for (const c of node.querySelectorAll("code, pre")) codeChars += c.textContent.length;
			if (codeChars * 3 > text.length) continue;
			blocks.push({ node, text });
		}
	}
	for (const pre of el("dv-body").querySelectorAll("pre.sys-text")) {
		const text = pre.textContent.trim();
		if (text.length < 2 || !/\p{L}/u.test(text)) continue;
		blocks.push({ node: pre, text });
	}
	return blocks;
}

function resetTranslateUi() {
	state.translated = false;
	state.translating = false;
	const btn = el("dv-translate");
	btn.disabled = false;
	btn.setAttribute("aria-pressed", "false");
	btn.title = "翻译正文（再次点击恢复原文）";
}

function restoreTranslation() {
	const body = el("dv-body");
	for (const t of body.querySelectorAll(".md-trans")) t.remove();
	for (const src of body.querySelectorAll(".md [hidden]")) src.hidden = false;
	resetTranslateUi();
}

/** 翻译按钮瞬时反馈：字符闪一下后恢复（不占用状态位，失败/无正文不静默）。 */
let transFlashTimer = 0;
function flashTranslate(char) {
	const btn = el("dv-translate");
	clearTimeout(transFlashTimer);
	btn.replaceChildren(h("span", { "aria-hidden": "true", text: char }));
	transFlashTimer = setTimeout(() => btn.replaceChildren(h("span", { "aria-hidden": "true", text: "译" })), 1200);
}

async function translatePanel() {
	if (state.translating || !state.openId) return;
	if (state.translated) {
		restoreTranslation();
		return;
	}
	// 正文被截断且全文未到手时先等全文：否则全文到达重建正文区，在途翻译会被 seq 守卫丢弃（表现为点了没反应）
	const wantId = state.openId;
	const light0 = findEvent(wantId);
	if (light0?.truncated && (!state.openFull || state.openFull.id !== wantId)) await loadFull(wantId);
	if (state.openId !== wantId || !findEvent(wantId)) return;
	// 超长段（>20000 字符，如整页提示词/大文档）单独跳过：一段超限会让整批 400，全部翻译失败
	const blocks = translatableBlocks().filter((b) => b.text.length <= 20_000);
	if (blocks.length === 0) {
		el("dv-translate").title = "没有可翻译的正文（工具结果/命令输出/加密思维/超长段落不可翻）";
		flashTranslate("∅");
		return;
	}
	const seq = ++transSeq;
	state.translating = true;
	el("dv-translate").disabled = true;
	try {
		// 服务端单次限 40 段：正文 + 提示词段落可能超限，分批请求后拼接（保持顺序）
		const texts = [];
		for (let i = 0; i < blocks.length; i += 40) {
			const res = await fetch("/api/translate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ q: blocks.slice(i, i + 40).map((b) => b.text), to: transPrefs.to, service: transPrefs.service }),
			});
			const j = await res.json().catch(() => null);
			if (!res.ok || !Array.isArray(j?.texts)) throw new Error(j?.error ?? `HTTP ${res.status}`);
			if (seq !== transSeq) return; // 已切换事件/重建，丢弃过期响应
			texts.push(...j.texts);
		}
		const only = transPrefs.mode === "only";
		blocks.forEach((b, i) => {
			const translated = h(
				"div",
				{ class: "md-trans" },
			h("span", { class: "md-trans-tag", text: "译" }),
			h("span", { class: "md-trans-text", text: String(texts[i] ?? "") }),
			);
			if (only) b.node.hidden = true;
			b.node.after(translated);
		});
		state.translated = true;
		el("dv-translate").setAttribute("aria-pressed", "true");
		flashTranslate("✓");
	} catch (err) {
		// 不再显示状态文字：错误挂悬停提示 + 按钮闪 ✕，避免静默失败
		if (seq === transSeq) {
			el("dv-translate").title = `翻译失败：${err.message}`;
			flashTranslate("✕");
		}
	} finally {
		if (seq === transSeq) {
			state.translating = false;
			el("dv-translate").disabled = false;
		}
	}
}

function renderSettingsMenu() {
	const nodes = [h("div", { class: "menu-label", role: "presentation", text: "翻译服务" })];
	for (const [value, label] of TRANSLATE_SERVICES) {
		nodes.push(
			h(
				"button",
				{ class: "menu-item", type: "button", role: "menuitemradio", "aria-checked": String(transPrefs.service === value), dataset: { service: value } },
				h("span", { class: "menu-item-label", text: label }),
				transPrefs.service === value ? svgIcon("check", "menu-check") : null,
			),
		);
	}
	nodes.push(h("div", { class: "menu-label", role: "presentation", text: "目标语言" }));
	for (const [value, label] of TRANSLATE_LANGS) {
		nodes.push(
			h(
				"button",
				{ class: "menu-item", type: "button", role: "menuitemradio", "aria-checked": String(transPrefs.to === value), dataset: { lang: value } },
				h("span", { class: "menu-item-label", text: label }),
				transPrefs.to === value ? svgIcon("check", "menu-check") : null,
			),
		);
	}
	nodes.push(h("div", { class: "menu-label", role: "presentation", text: "显示" }));
	for (const [value, label] of TRANSLATE_MODES) {
		nodes.push(
			h(
				"button",
				{ class: "menu-item", type: "button", role: "menuitemradio", "aria-checked": String(transPrefs.mode === value), dataset: { mode: value } },
				h("span", { class: "menu-item-label", text: label }),
				transPrefs.mode === value ? svgIcon("check", "menu-check") : null,
			),
		);
	}
	el("dv-settings-menu").replaceChildren(...nodes);
}

function setSettingsOpen(open) {
	state.settingsOpen = open;
	el("dv-settings-menu").hidden = !open;
	el("dv-settings").setAttribute("aria-expanded", String(open));
	if (open) renderSettingsMenu();
}

function applyTranslateSetting(patch) {
	if (patch.service) transPrefs.service = patch.service;
	if (patch.lang) transPrefs.to = patch.lang;
	if (patch.mode) transPrefs.mode = patch.mode;
	saveTranslatePrefs();
	renderSettingsMenu();
	// 已翻译时按新设置重翻：先恢复原文再立即重译
	if (state.translated) {
		restoreTranslation();
		void translatePanel();
	}
}

// ---------------------------------------------------------------------------
// 面板工具条（随详情面板迁移到头部）：复制正文（原文/译文 × 纯文本/带格式 Markdown）
// ---------------------------------------------------------------------------

let copyFlashTimer = 0;

/** 复制菜单里两个译文项：未翻译时置灰（无译文可拷）。 */
function refreshCopyMenuItems() {
	const menu = el("dv-copy-menu");
	for (const item of menu.querySelectorAll('button[data-copy="trans"], button[data-copy="trans-md"]')) {
		item.disabled = !state.translated;
		if (!state.translated) item.title = "先点「译」翻译正文，才有译文可复制";
		else if (item.dataset.copy === "trans-md") item.title = "保留 Markdown 结构（标题/列表/代码/表格）";
		else item.title = "纯文本（铺平 Markdown 标记）";
	}
}

function setCopyMenuOpen(open) {
	state.copyOpen = open;
	el("dv-copy-menu").hidden = !open;
	el("dv-copy").setAttribute("aria-expanded", String(open));
	if (open) refreshCopyMenuItems();
}

/** 可翻译块的译文节点（.md-trans 以兄弟节点插在原块后面；无译文返回空串）。 */
function translatedTextOf(node) {
	const next = node.nextElementSibling;
	if (!next || !next.classList?.contains("md-trans")) return "";
	return next.querySelector(".md-trans-text")?.textContent ?? "";
}

/** 纯文本复制用的块级标签：块之间换行分隔（不依赖 innerText 的布局计算）。 */
const PLAIN_BLOCK_TAGS = new Set([
	"P", "DIV", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE",
	"TABLE", "UL", "OL", "DL", "DT", "DD", "DETAILS", "SUMMARY", "HR",
]);

/** 正文纯文本：块级元素换行分隔；translated 时可翻译块用译文（无译文的块仍给原文）。 */
function bodyPlainText(translated) {
	const parts = [];
	const walk = (node) => {
		if (node.nodeType === Node.TEXT_NODE) {
			parts.push(node.nodeValue ?? "");
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		if (node.classList?.contains("md-trans")) return;
		const trans = translated ? translatedTextOf(node) : "";
		if (trans) {
			parts.push(trans, "\n");
			return;
		}
		if (node.tagName === "BR") {
			parts.push("\n");
			return;
		}
		const block = PLAIN_BLOCK_TAGS.has(node.tagName);
		if (block) parts.push("\n");
		for (const child of node.childNodes) walk(child);
		if (block) parts.push("\n");
	};
	for (const child of el("dv-body").childNodes) walk(child);
	return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

/** 行内 Markdown（保留强调/行内代码/链接/图片）；translated 时带译文的块直接用纯文本译文。 */
function inlineMarkdown(node, translated) {
	let out = "";
	for (const child of node.childNodes) {
		if (child.nodeType === Node.TEXT_NODE) {
			out += child.nodeValue ?? "";
			continue;
		}
		if (child.nodeType !== Node.ELEMENT_NODE) continue;
		if (child.classList?.contains("md-trans")) continue;
		if (child.tagName === "BR") {
			out += "  \n";
			continue;
		}
		const trans = translated ? translatedTextOf(child) : "";
		if (trans) {
			out += trans;
			continue;
		}
		switch (child.tagName) {
			case "STRONG":
			case "B":
				out += `**${inlineMarkdown(child, translated)}**`;
				break;
			case "EM":
			case "I":
				out += `*${inlineMarkdown(child, translated)}*`;
				break;
			case "DEL":
			case "S":
				out += `~~${inlineMarkdown(child, translated)}~~`;
				break;
			case "CODE":
				out += `\`${child.textContent}\``;
				break;
			case "A": {
				const href = child.getAttribute("href") ?? "";
				const text = inlineMarkdown(child, translated) || href;
				out += href ? `[${text}](${href})` : text;
				break;
			}
			case "IMG":
				out += `![${child.getAttribute("alt") ?? ""}](${child.getAttribute("src") ?? ""})`;
				break;
			default:
				// 块级子元素不能进行内（如 li 里的 p）：按块序列化，保住内容
				out += PLAIN_BLOCK_TAGS.has(child.tagName) ? blockMarkdown(child, translated) : inlineMarkdown(child, translated);
		}
	}
	return out;
}

/** 表格 → 管道表格（首行做表头）；translated 时单元格用译文。 */
function tableMarkdown(table, translated) {
	const rows = [...table.querySelectorAll("tr")].map((tr) =>
		[...tr.children].map((cell) => {
			const text = (translated ? translatedTextOf(cell) : "") || inlineMarkdown(cell, translated);
			return text.replace(/\n+/g, " ").replace(/\|/g, "\\|").trim();
		}),
	);
	if (rows.length === 0) return "";
	const width = Math.max(...rows.map((r) => r.length));
	const pad = (row) => [...row, ...Array(width - row.length).fill("")];
	const line = (row) => `| ${pad(row).join(" | ")} |`;
	return [line(rows[0]), `| ${Array(width).fill("---").join(" | ")} |`, ...rows.slice(1).map(line)].join("\n");
}

/** 块级 Markdown（标题/段落/列表/引用/代码块/表格/分隔线/键值/容器）。
 * translated 时可翻译块换成译文（译文是纯文本，不再套行内标记），其余保留原文结构。 */
function blockMarkdown(node, translated) {
	if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
	if (node.nodeType !== Node.ELEMENT_NODE) return "";
	if (node.classList?.contains("md-trans")) return "";
	const tag = node.tagName;
	const trans = translated ? translatedTextOf(node) : "";
	if (trans) {
		// 块级结构仍要保住：标题/列表项/引用/单元格给对应标记
		const heading = /^H([1-6])$/.exec(tag);
		if (heading) return `${"#".repeat(Number(heading[1]))} ${trans}`;
		if (tag === "LI") return `- ${trans}`;
		if (tag === "BLOCKQUOTE") return trans.split("\n").map((line) => `> ${line}`).join("\n");
		return trans;
	}
	switch (tag) {
		case "H1":
		case "H2":
		case "H3":
		case "H4":
		case "H5":
		case "H6":
			return `${"#".repeat(Number(tag[1]))} ${inlineMarkdown(node, translated).trim()}`;
		case "P":
			return inlineMarkdown(node, translated).trim();
		case "BLOCKQUOTE":
			return inlineMarkdown(node, translated).trim().split("\n").map((line) => `> ${line}`).join("\n");
		case "UL":
		case "OL": {
			const items = [];
			let index = 0;
			for (const li of node.children) {
				if (li.tagName !== "LI") continue;
				index++;
				const marker = tag === "OL" ? `${index}. ` : "- ";
				const body = blockMarkdown(li, translated).replace(/^(- |\d+\. )/, "").trim();
				const lines = body.split("\n");
				items.push(lines.map((line, i) => (i === 0 ? marker + line : " ".repeat(marker.length) + line)).join("\n"));
			}
			return items.join("\n");
		}
		case "LI":
			return `- ${inlineMarkdown(node, translated).trim()}`;
		case "PRE": {
			const code = node.querySelector("code") ?? node;
			const lang = /language-([\w-]+)/.exec(code.className ?? "")?.[1] ?? "";
			return `\`\`\`${lang}\n${code.textContent.replace(/\n$/, "")}\n\`\`\``;
		}
		case "HR":
			return "---";
		case "BR":
			return "";
		case "SUMMARY":
			return `**${node.textContent.trim()}**`;
		case "TABLE":
			return tableMarkdown(node, translated);
		default:
			break;
	}
	if (node.classList?.contains("kv")) {
		// 键值行（工具名、结束原因、退出码…）：标签＋值（值可以是 b 元素或后面的文本节点）
		const key = node.querySelector("span")?.textContent?.trim() ?? "";
		const value = [...node.childNodes]
			.filter((c) => (c.nodeType === Node.TEXT_NODE || c.nodeType === Node.ELEMENT_NODE) && c.tagName !== "SPAN")
			.map((c) => c.textContent?.trim() ?? "")
			.filter(Boolean)
			.join(" ");
		return value ? `${key}：${value}` : key;
	}
	if (node.classList?.contains("muted")) return node.textContent.trim();
	if (node.classList?.contains("chips")) return [...node.children].map((c) => inlineMarkdown(c, translated).trim()).join(" ");
	// 容器（.md / details / body 普通 div）：子块拼段落
	return [...node.children]
		.map((child) => blockMarkdown(child, translated))
		.filter((part) => part.trim())
		.join("\n\n");
}

/** 组装复制文本：src / trans = 纯文本；src-md / trans-md = 带 Markdown 结构。 */
function panelCopyText(mode) {
	const body = el("dv-body");
	const translated = mode === "trans" || mode === "trans-md";
	if (mode === "src-md" || mode === "trans-md") {
		const md = [...body.children].map((child) => blockMarkdown(child, translated)).filter((part) => part.trim()).join("\n\n");
		// 无非 Markdown 正文（工具参数/输出等）时退回纯文本，避免复制出空串
		return md.trim() || bodyPlainText(translated);
	}
	return bodyPlainText(translated);
}

async function copyPanel(mode) {
	const btn = el("dv-copy");
	try {
		await navigator.clipboard.writeText(panelCopyText(mode));
		clearTimeout(copyFlashTimer);
		btn.replaceChildren(h("span", { "aria-hidden": "true", text: "✓" }));
		copyFlashTimer = setTimeout(() => btn.replaceChildren(h("span", { "aria-hidden": "true", text: "⧉" })), 1200);
	} catch (err) {
		btn.title = `复制失败：${err.message}`;
	}
}

// ---------------------------------------------------------------------------
// 知识库（笔记＝轨迹内容副本）：详情面板「保存为笔记」快照、知识页桥接
// ---------------------------------------------------------------------------

let saveMenuOpen = false;

function setSaveMenuOpen(open) {
	saveMenuOpen = open;
	el("dv-save-menu").hidden = !open;
	el("dv-save").setAttribute("aria-expanded", String(open));
	if (open) void renderSaveMenu();
}

/** 保存菜单：列出知识库（暂存箱置首并标默认）。 */
async function renderSaveMenu() {
	const menu = el("dv-save-menu");
	menu.replaceChildren(h("div", { class: "menu-label", role: "presentation", text: "保存到知识库" }));
	try {
		const res = await fetch("/api/knowledge", { headers: { accept: "application/json" } });
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		const collections = Array.isArray(data?.collections) ? data.collections : [];
		for (const collection of collections) {
			menu.append(
				h(
					"button",
					{ class: "menu-item", type: "button", role: "menuitem", dataset: { kb: collection.id }, title: collection.builtin ? "默认暂存箱" : collection.name },
					h("span", { class: "menu-item-label", text: collection.name }),
					collection.builtin ? h("span", { class: "chat-context-more", text: "默认" }) : null,
				),
			);
		}
	} catch (err) {
		menu.append(h("div", { class: "menu-label", role: "presentation", text: `知识库不可用：${err.message}` }));
	}
}

/** 徽标行快照（与详情面板同一份 DOM，保证笔记里的元信息一致）。 */
function snapshotMeta() {
	return [...el("dv-meta").querySelectorAll(".chip")].map((chip) => {
		// chipNode 把标签放在 .chip 的直接文本节点里，值在 <b> 里
		const label = [...chip.childNodes]
			.filter((node) => node.nodeType === Node.TEXT_NODE)
			.map((node) => node.textContent ?? "")
			.join("")
			.trim();
		return { label, value: chip.querySelector("b")?.textContent ?? "", err: chip.classList.contains("err") };
	});
}

/**
 * 把当前详情事件**完整复制**成一篇笔记（collectionId 缺省为暂存箱）。
 * 正文取详情面板的 DOM 快照（HTML）＋纯文本：与轨迹页详情逐像素一致，
 * 且脱离原会话后仍可读；原轨迹与会话文件不受影响。
 */
async function saveNoteToKnowledge(collectionId) {
	const id = state.openId;
	const view = id ? findEvent(id) : null;
	if (!id || !view) return;
	// 截断事件先拉全文，避免只复制到预览
	if (view.truncated && !(state.openFull && state.openFull.id === id)) {
		setSync("正在加载全文…", "warn");
		await loadFull(id);
	}
	const body = el("dv-body");
	const title = `${eventTagLabel(view)} ${view.preview ?? ""}`.trim().slice(0, 160) || id;
	try {
		const res = await fetch("/api/knowledge/note", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				collectionId: collectionId || undefined,
				source: state.source,
				sessionId: state.selectedId,
				eventId: id,
				kind: view.kind,
				title,
				excerpt: String(view.preview ?? "").slice(0, 300),
				projectPath: state.data?.meta?.projectPath ?? undefined,
				contentHtml: body.innerHTML.slice(0, 2_000_000),
				contentText: String(body.innerText ?? "").slice(0, 500_000),
				meta: snapshotMeta(),
			}),
		});
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		setSaveMenuOpen(false);
		setSync("已保存笔记（完整内容副本）", "ok");
		void refreshKnowledge();
	} catch (err) {
		setSync(`保存笔记失败：${err.message}`, "warn");
	}
}

/**
 * 知识页：勾选的笔记「加入对话」。
 * 笔记是完整内容副本，直接拼进对话输入框（末尾追加），不依赖原会话是否还在。
 * 单次最多 5 篇、单篇 20k 字符，避免把输入框和上下文撑爆。
 */
async function addNotesToChat(notes) {
	const list = (Array.isArray(notes) ? notes : []).slice(0, 5);
	if (!list.length) return;
	const input = el("chat-input");
	const parts = [];
	for (const note of list) {
		let text = note.contentText ?? "";
		if (!text) {
			try {
				const res = await fetch(`/api/knowledge/note?id=${encodeURIComponent(note.id)}`, { headers: { accept: "application/json" } });
				const data = await res.json().catch(() => null);
				if (res.ok) text = data?.note?.contentText ?? "";
			} catch {
				text = "";
			}
		}
		const heading = `【笔记：${note.title || note.eventId}】`;
		parts.push(`${heading}\n${String(text).trim().slice(0, 20_000)}`);
	}
	const block = parts.join("\n\n");
	const existing = input.value.trim();
	input.value = existing ? `${existing}\n\n${block}` : block;
	input.dispatchEvent(new Event("input", { bubbles: true }));
	setChatOpen(true);
	input.focus();
	input.select?.();
	setSync(`已把 ${list.length} 篇笔记加入对话输入框`, "ok");
}

function knowledgeBridge() {
	return { addToChat: addNotesToChat };
}

// ---------------------------------------------------------------------------
// 轮询
// ---------------------------------------------------------------------------

async function pollConsoles() {
	if (state.pollingConsoles) return;
	state.pollingConsoles = true;
	const requestedSource = state.source;
	try {
		const qs = new URLSearchParams({ source: requestedSource, t: String(Date.now()) });
		const res = await fetch(`/api/chat/consoles?${qs}`);
		if (requestedSource !== state.source) return;
		if (!res.ok) {
			// chat 未启用/非回环：清掉旧状态，避免把别的源的控制台显示在当前源。
			if (state.consolesSource !== requestedSource || state.consoles.size) {
				state.consoles = new Map();
				state.consoleCounts = new Map();
				state.consoleRecords = [];
				state.consolesSource = requestedSource;
				state.consolesKey = "";
				renderSessions();
				chat.onConsolesChanged?.([]);
			}
			return;
		}
		const data = await res.json();
		if (requestedSource !== state.source) return;
		// 同一会话可能有多座控制台（多次开 TUI）：Map 只给会话行用（working 优先），
		// 计数（目录头标记）按控制台算，存在 consoleCounts 里，否则后加的控制台永远 +1 不了
		const records = (Array.isArray(data.consoles) ? data.consoles : []).filter((item) => item && typeof item.sessionId === "string");
		const next = new Map();
		const counts = new Map();
		for (const item of records) {
			const sessionKey = `${requestedSource}:${item.sessionId}`;
			const prev = next.get(sessionKey);
			// 同会话多控制台：working 优先（否则 last-wins 会随心跳轮流翻转，徽标忽亮忽灭）
			if (!prev || (prev.state !== "working" && item.state === "working")) next.set(sessionKey, item);
			const count = counts.get(sessionKey) ?? { working: 0, idle: 0 };
			if (item.state === "working") count.working++;
			else count.idle++;
			counts.set(sessionKey, count);
		}
		const key = JSON.stringify(
			records
				.map((r) => [r.sessionId, r.pid ?? null, r.state ?? null, r.projectPath ?? ""])
				.sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1]))),
		);
		if (key === state.consolesKey && state.consolesSource === requestedSource) return;
		state.consoles = next;
		state.consoleCounts = counts;
		state.consoleRecords = records;
		state.consolesSource = requestedSource;
		state.consolesKey = key;
		renderSessions();
		chat.onConsolesChanged?.(Array.isArray(data.consoles) ? data.consoles : []);
	} catch {
		/* 网络失败保留旧状态；下一轮重试 */
	} finally {
		state.pollingConsoles = false;
	}
}

async function pollSessions(force = false) {
	if (state.pollingSessions) return;
	state.pollingSessions = true;
	const requestedSource = state.source;
	let stale = false;
	try {
		const qs = new URLSearchParams({ source: requestedSource });
		if (force) qs.set("t", String(Date.now()));
		const res = await fetch(`/api/sessions?${qs}`);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const j = await res.json();
		// 切源竞态：请求飞行中源已变，丢弃旧源响应并补拉一次新源
		if (requestedSource !== state.source) {
			stale = true;
			return;
		}
		state.scope = j.scope;
		const key = JSON.stringify(j.sessions);
		if (key !== state.sessionListKey) {
			state.sessionListKey = key;
			state.sessions = j.sessions ?? [];
			// 子会话新增/消失会改变派生行能不能跳：变了才重绘，避免轮询把轨迹 DOM 反复重建
			const deriveChanged = syncDeriveTargets();
			renderSessions();
			renderTopbar();
			if (deriveChanged && state.data) renderMain();
		}
		if (!state.selectedId && (j.current || j.sessions?.[0])) {
			state.selectedId = j.current ?? j.sessions[0].id;
			renderSessions();
			restoreChatContext();
			chat.onSessionChanged();
		}
	} catch {
		/* 列表失败不打断主循环 */
	} finally {
		state.pollingSessions = false;
	}
	if (stale) pollSessions(true);
}

async function pollSession(force = false) {
	if (state.pollingSession) return;
	state.pollingSession = true;
	const requestedSource = state.source;
	const requestedId = state.selectedId;
	let stale = false;
	try {
		const params = new URLSearchParams();
		params.set("source", requestedSource);
		if (requestedId) params.set("id", requestedId);
		if (!force && state.etag) params.set("v", state.etag);
		const res = await fetch(`/api/session?${params}`);
		// 切源/切会话竞态：响应回来时目标已变则丢弃，避免旧源投影写入新源状态
		if (requestedSource !== state.source || requestedId !== state.selectedId) {
			stale = true;
			return;
		}
		if (res.status === 404) {
			state.selectedId = null;
			state.data = null;
			state.etag = null;
			state.selectedEvs = new Set();
			state.chatCtxKey = null;
			saveChatContext();
			pendingOpen = null;
			writeViewHash();
			renderMain();
			chat.onSessionChanged();
			setSync("会话已消失，刷新列表", "warn");
			pollSessions(true);
			return;
		}
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const j = await res.json();
		if (j.changed === false) {
			setSync(`已同步 ${fmtClock()}`, "ok");
			if (state.revealEid) revealEvent(state.revealEid);
			return;
		}
		state.data = { meta: j.meta, questions: j.questions };
		// 「全部收起」是全局习惯（prefs.foldAllRounds）：切会话/刷新后首次投影时把本轮全部收起；
		// 只应用一次，之后的增量不影响用户手动展开的轮次
		const foldKey = `${requestedSource}:${state.selectedId ?? ""}`;
		if (globalPrefs.foldAllRounds && state.foldAppliedKey !== foldKey) {
			state.folded = new Set(foldableQuestions());
		}
		state.foldAppliedKey = foldKey;
		// 首次投影/切换会话后恢复 session_ui.contextIds 并剪掉失效 id
		if (state.chatCtxKey !== currentChatKey()) restoreChatContext();
		else pruneChatContext();
		chat.onTrajectoryChanged();
		state.canContextEdit = j.contextEdit === true;
		state.canCropEntry = j.cropEdit === true;
		state.croppedEntries = new Set(Array.isArray(j.croppedEntryIds) ? j.croppedEntryIds : []);
		state.hiddenUserIds = new Set(Array.isArray(j.hiddenUserIds) ? j.hiddenUserIds : []);
		state.searchIndex.update(state.data.questions);
		syncDeriveTargets();
		const namesChanged = syncToolNames();
		if (state.menuOpen && namesChanged) renderFilterMenu();
		// 出现未归属的工具名（如运行时才注册的扩展工具）时强制刷新映射；持续未识别时 60s 内不重试
		const hasUnknown = state.toolNames.some((name) => !state.toolOrigins[name] && !mcpLabel(name));
		if (hasUnknown && Date.now() - state.toolOriginsMissAt > 60_000) {
			state.toolOriginsMissAt = Date.now();
			void ensureToolOrigins(true).then(() => {
				if (state.menuOpen) renderFilterMenu();
			});
		}
		state.etag = j.etag;
		if (j.sessionId && j.sessionId !== state.selectedId) {
			state.selectedId = j.sessionId;
			renderSessions();
		}
		const keepTop = main.scrollTop;
		renderTopbar();
		renderMain();
		main.scrollTop = keepTop;
		if (state.revealEid) revealEvent(state.revealEid);
		refreshOpen();
		// 刷新恢复：首次数据就绪后重开 hash 记录的事件；事件已不在会话里则清掉失效 hash
		if (pendingOpen) {
			const id = pendingOpen;
			pendingOpen = null;
			if (findEvent(id)) openPanel(id);
			else writeViewHash();
		}
		setSync(`已同步 ${fmtClock()}`, "ok");
	} catch (err) {
		setSync(`同步失败：${err.message}`, "err");
	} finally {
		state.pollingSession = false;
	}
	if (stale) pollSession(true);
}

// ---------------------------------------------------------------------------
// 事件绑定
// ---------------------------------------------------------------------------

/** 工具条菜单互斥：打开一个时关掉其它（过滤/排序/视图/来源）。 */
function closeOtherMenus(keep) {
	if (keep !== "filter" && state.menuOpen) setMenuOpen(false);
	if (keep !== "sort" && state.sortOpen) setSortMenuOpen(false);
	if (keep !== "perspective" && state.perspectiveOpen) setPerspectiveMenuOpen(false);
	if (keep !== "source" && state.sourceMenuOpen) setSourceMenuOpen(false);
	if (keep !== "split" && state.splitOpen) setSplitMenuOpen(false);
}

el("filter-btn").addEventListener("click", (e) => {
	// 点开/点关切换；菜单项点击不关菜单，方便连续调整多项
	e.stopPropagation();
	if (state.menuOpen) {
		setMenuOpen(false);
		return;
	}
	closeOtherMenus("filter");
	setMenuOpen(true);
	// 归属映射过期/缺失时刷新，到货后重建菜单（分组表头随之更新）
	void ensureToolOrigins().then(() => {
		if (state.menuOpen) renderFilterMenu();
	});
});

el("filter-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const item = e.target.closest('button[role^="menuitem"]');
	if (!item) return;
	if (item.dataset.submenu === "tools") {
		setSubmenuOpen(true);
		item.focus();
		return;
	}
	if (item.dataset.tool !== undefined) {
		const name = item.dataset.tool;
		if (name === "") {
			// 全选开关：只看当前会话可见工具；未知排除名保留，excludeAll 控制新工具。
			const next = toggleAllTools(state.toolNames, state.toolExcluded, state.toolExcludeAll);
			state.toolExcluded = next.excluded;
			state.toolExcludeAll = next.excludeAll;
		} else if (state.toolExcluded.has(name)) {
			state.toolExcluded.delete(name);
			state.toolExcludeAll = false; // 单独勾回某个工具即退出「全部反选」模式
		} else state.toolExcluded.add(name);
		saveToolsPrefs();
		updateSubmenuChecks();
		renderMain();
		item.focus();
		return;
	}
	if (item.dataset.group) {
		const group = item.dataset.group;
		state.filters[group] = state.filters[group] === false;
		saveFilters();
		syncFilterItems();
		updateFilterButton();
		renderMain();
		item.focus();
	}
});

// 菜单键盘导航（照 deepseek Menu：上下循环 / Home / End / → 进子菜单 / ← 退回 / Escape 关闭）
el("filter-menu").addEventListener("keydown", (e) => {
	const scope = document.activeElement?.closest('[role="menu"]') ?? el("filter-menu");
	const items = [...scope.querySelectorAll('button[role^="menuitem"]')];
	if (items.length === 0) return;
	const index = items.indexOf(document.activeElement);
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		const step = e.key === "ArrowDown" ? 1 : -1;
		items[(index + step + items.length) % items.length].focus();
		return;
	}
	if (e.key === "Home" || e.key === "End") {
		e.preventDefault();
		items[e.key === "Home" ? 0 : items.length - 1].focus();
		return;
	}
	if (e.key === "ArrowRight") {
		if (scope === el("filter-menu") && document.activeElement?.dataset?.submenu === "tools") {
			e.preventDefault();
			setSubmenuOpen(true, true);
		}
		return;
	}
	if (e.key === "ArrowLeft") {
		if (scope !== el("filter-menu")) {
			e.preventDefault();
			setSubmenuOpen(false);
			el("filter-menu").querySelector('button[data-submenu="tools"]')?.focus();
		}
		return;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		e.stopPropagation();
		if (scope !== el("filter-menu")) {
			setSubmenuOpen(false);
			el("filter-menu").querySelector('button[data-submenu="tools"]')?.focus();
			return;
		}
		setMenuOpen(false);
		el("filter-btn").focus();
	}
});

// 排序菜单：点选即切换并关闭（二选一的 radio 语义）
el("sort-btn").addEventListener("click", (e) => {
	e.stopPropagation();
	if (!state.sortOpen) closeOtherMenus("sort");
	setSortMenuOpen(!state.sortOpen);
});

el("sort-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const item = e.target.closest("button[data-round-order]");
	if (!item) return;
	setRoundOrder(item.dataset.roundOrder);
	setSortMenuOpen(false);
	el("sort-btn").focus();
});

// 排序菜单键盘导航：上下循环 / Escape 关闭回按钮
el("sort-menu").addEventListener("keydown", (e) => {
	const items = [...el("sort-menu").querySelectorAll('button[role^="menuitem"]')];
	if (items.length === 0) return;
	const index = items.indexOf(document.activeElement);
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		const step = e.key === "ArrowDown" ? 1 : -1;
		items[(index + step + items.length) % items.length].focus();
		return;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		setSortMenuOpen(false);
		el("sort-btn").focus();
	}
});

// 视角菜单：点选即切换并关闭（二选一的 radio 语义，不需要像过滤那样连续调整）
el("perspective-btn").addEventListener("click", (e) => {
	e.stopPropagation();
	if (!state.perspectiveOpen) closeOtherMenus("perspective");
	setPerspectiveMenuOpen(!state.perspectiveOpen);
});

el("perspective-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const parent = e.target.closest(".perspective-parent");
	if (parent) {
		// 一级：点谁就切到谁的视图（通用 / 主题），并关闭菜单
		applyViewMode(parent.dataset.mode);
		setPerspectiveMenuOpen(false);
		el("perspective-btn").focus();
		return;
	}
	const archive = e.target.closest("button[data-archive]");
	if (archive) {
		openTreeArchive();
		setPerspectiveMenuOpen(false);
		el("perspective-btn").focus();
		return;
	}
	const item = e.target.closest("button[data-mode][data-perspective]");
	if (!item) return;
	// 二级：只在一级视图上换视角，不改变层级（树内视图也留在原树）
	setViewPerspective(item.dataset.perspective);
	setPerspectiveMenuOpen(false);
	el("perspective-btn").focus();
});

// 二级菜单：悬停展开，移出收起（点击也能展开，见上面的 click 处理）
el("perspective-menu").addEventListener("mouseover", (e) => {
	const wrap = e.target instanceof Element ? e.target.closest(".perspective-sub") : null;
	if (wrap) setPerspectiveSubOpen(wrap, true);
});
el("perspective-menu").addEventListener("mouseleave", () => {
	for (const wrap of el("perspective-menu").querySelectorAll(".perspective-sub")) setPerspectiveSubOpen(wrap, false);
});

// 覆盖确认弹窗：放弃 / 覆盖 / Esc=放弃 / 点遮罩=放弃
el("tree-confirm-cancel").addEventListener("click", () => closeTreeConfirm(true));
el("tree-confirm-ok").addEventListener("click", () => void commitTreeSplit());
el("tree-confirm").addEventListener("pointerdown", (event) => {
	if (event.target === el("tree-confirm")) closeTreeConfirm(true);
});

// 主题面包屑只显示当前位置；切换视图走「视图」菜单（无返回按钮）

// 拆分按钮：点击展开菜单（执行 / 状态）；「执行中」再次点击即取消
el("split-btn").addEventListener("click", (e) => {
	e.stopPropagation();
	if (!state.splitOpen) closeOtherMenus("split");
	setSplitMenuOpen(!state.splitOpen);
});

el("split-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const action = e.target instanceof Element ? e.target.closest("[data-split-action]")?.dataset.splitAction : "";
	if (!action) return;
	setSplitMenuOpen(false);
	if (action === "run") void runSplitFromMenu();
	else if (action === "status") void openSplitStatusPanel();
	else if (action === "config") setAppSettingsOpen(true);
});

// 拆分菜单键盘导航：上下循环 / Escape 关闭回按钮
el("split-menu").addEventListener("keydown", (e) => {
	const items = [...el("split-menu").querySelectorAll('button[role^="menuitem"]')];
	if (items.length === 0) return;
	const index = items.indexOf(document.activeElement);
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		const step = e.key === "ArrowDown" ? 1 : -1;
		items[(index + step + items.length) % items.length].focus();
		return;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		setSplitMenuOpen(false);
		el("split-btn").focus();
	}
});

// 视角菜单键盘导航：上下循环 / Escape 关闭回按钮
el("perspective-menu").addEventListener("keydown", (e) => {
	const items = [...el("perspective-menu").querySelectorAll('button[role^="menuitem"]')].filter((button) => button.offsetParent !== null);
	if (items.length === 0) return;
	const index = items.indexOf(document.activeElement);
	if (e.key === "ArrowDown" || e.key === "ArrowUp") {
		e.preventDefault();
		const step = e.key === "ArrowDown" ? 1 : -1;
		items[(index + step + items.length) % items.length].focus();
		return;
	}
	if (e.key === "Escape") {
		e.preventDefault();
		setPerspectiveMenuOpen(false);
		el("perspective-btn").focus();
	}
});

// 来源菜单外点关闭：pointerdown 捕获阶段（不受目标元素吞 click／stopPropagation 影响，
// 菜单内部命中 #source-menu-root 则不关，交给按钮 toggle／菜单项自身的 click 处理）
document.addEventListener(
	"pointerdown",
	(e) => {
		// 排序菜单外点关闭（同来源菜单的捕获策略）
		if (state.sortOpen && !(e.target instanceof Element && e.target.closest("#sort-root"))) {
			setSortMenuOpen(false);
		}
		// 拆分菜单外点关闭
		if (state.splitOpen && !(e.target instanceof Element && e.target.closest("#split-root"))) {
			setSplitMenuOpen(false);
		}
		// 视角菜单外点关闭（同来源菜单的捕获策略；菜单项点击后菜单自身关闭，此处只兜底）
		if (state.perspectiveOpen && !(e.target instanceof Element && e.target.closest("#perspective-root"))) {
			setPerspectiveMenuOpen(false);
		}
		if (!state.sourceMenuOpen) return;
		if (e.target instanceof Element && e.target.closest("#source-menu-root")) return;
		setSourceMenuOpen(false);
	},
	true,
);

// 主题树右键菜单：点菜单外关闭（pointerdown 捕获阶段，先于 click）
document.addEventListener(
	"pointerdown",
	(e) => {
		if (!state.treeMenu) return;
		if (e.target instanceof Element && e.target.closest(".tree-menu")) return;
		closeTreeMenu();
	},
	true,
);

// 点击菜单外关闭（用 composedPath 判断：节点可能在派发过程中被替换）
document.addEventListener("click", (e) => {
	if (!state.menuOpen) return;
	const path = typeof e.composedPath === "function" ? e.composedPath() : [];
	if (path.some((node) => node instanceof Element && node.id === "filter-root")) return;
	if (e.target.closest?.("#filter-root")) return;
	setMenuOpen(false);
});

el("search").addEventListener("input", (e) => {
	state.query = e.target.value;
	renderMain();
});

el("fold-all").addEventListener("click", () => {
	const indexes = foldableQuestions();
	const allFolded = indexes.length > 0 && indexes.every((i) => state.folded.has(i));
	state.folded = new Set(allFolded ? [] : indexes);
	// 记住「全部收起」习惯：切会话/刷新后仍按收起渲染（展开全部则取消记住）
	queueGlobalPrefs({ foldAllRounds: !allFolded });
	renderMain();
});

el("groups-toggle").addEventListener("click", () => {
	const keys = groupKeys();
	if (keys.length === 0) return;
	const set = groupSet();
	const allCollapsed = keys.every((key) => set.has(key));
	set.clear();
	if (!allCollapsed) for (const key of keys) set.add(key);
	renderSessions();
});

sessionList.addEventListener("click", (e) => {
	const head = e.target.closest(".project-head");
	if (head) {
		const key = head.dataset.group ?? "";
		const set = groupSet();
		if (set.has(key)) set.delete(key);
		else set.add(key);
		renderSessions();
		return;
	}
	const item = e.target.closest(".session-item");
	if (!item) return;
	const id = item.dataset.id;
	// Shift 范围 / Ctrl（⌘）增删只动多选集，不切会话（避免每次点都重拉数据）
	if (e.shiftKey) {
		e.preventDefault();
		selectSessionRange(id);
		return;
	}
	if (e.ctrlKey || e.metaKey) {
		e.preventDefault();
		toggleMultiSession(id);
		return;
	}
	// 普通点击：清空多选集后切会话（并把锚点定在这里，下一次 Shift 从这里起算）
	if (state.multiSelSessions.size) {
		state.multiSelSessions.clear();
		renderSessions();
	}
	state.sessionAnchorId = id;
	selectSession(id);
});

/** Ctrl/⌘ 点击：切换单个会话的多选态（并记住下一次 Shift 范围选的锚点）。 */
function toggleMultiSession(id) {
	if (state.multiSelSessions.has(id)) state.multiSelSessions.delete(id);
	else state.multiSelSessions.add(id);
	state.sessionAnchorId = id;
	renderSessions();
}

/** Shift 点击：从锚点到目标的区间选取（重新开始区间，不叠加旧选——否则上次选的尾巴会残留）。
 * 顺序用渲染时存的 sessionOrderIds，包含收起分组里的会话（DOM 里没有节点）。 */
function selectSessionRange(id) {
	const ids = state.sessionOrderIds ?? [];
	const to = ids.indexOf(id);
	if (to < 0) return;
	const from = state.sessionAnchorId ? ids.indexOf(state.sessionAnchorId) : -1;
	const next = new Set();
	if (from < 0) {
		// 锚点已不可见（所在分组被收起/已被删）：只选目标，并把它作为新锚点
		next.add(id);
		state.sessionAnchorId = id;
	} else {
		for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(ids[i]);
	}
	state.multiSelSessions = next;
	renderSessions();
}

/** 多选中的会话（按会话列表原顺序，方便删除时按时间先后报错）。 */
function multiSelectedSessions() {
	return state.sessions.filter((s) => state.multiSelSessions.has(s.id));
}

// ---------------------------------------------------------------------------
// 会话右键菜单（仅 pi 源）：复制 Session ID＋真删除会话文件（删除两步确认防误触）
// ---------------------------------------------------------------------------

let sessionMenu = null;

function closeSessionMenu() {
	if (!sessionMenu) return;
	sessionMenu.remove();
	sessionMenu = null;
}

function sessionMenuTitle(session) {
	return session.name || session.firstMessage || "(空会话)";
}

// 打开坐标：确认态比首态高，重渲染后要按同一坐标重新贴边，避免底部溢出视口（被任务栏遮住）
let sessionMenuAt = { x: 0, y: 0 };

function positionSessionMenu(x, y) {
	if (!sessionMenu) return;
	sessionMenuAt = { x, y };
	const rect = sessionMenu.getBoundingClientRect();
	const left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
	const top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
	sessionMenu.style.left = `${left}px`;
	sessionMenu.style.top = `${top}px`;
}

function openSessionMenu(x, y, session) {
	closeSessionMenu();
	// codex 源不支持删除：不弹菜单（右键保持浏览器默认菜单）
	if (state.source !== "pi") return;
	// 右键的会话在多选集里→批量操作；否则清掉多选，按单个处理
	const batch = state.multiSelSessions.has(session.id) && state.multiSelSessions.size > 1 ? multiSelectedSessions() : [session];
	if (batch.length === 1 && state.multiSelSessions.size) {
		state.multiSelSessions.clear();
		renderSessions();
	}
	const count = batch.length;
	const allLive = batch.every((s) => s.live);
	sessionMenu = h(
		"div",
		{ class: "session-menu", role: "menu", "aria-label": "会话操作" },
		h("button", {
			class: "menu-item session-menu-copy",
			type: "button",
			role: "menuitem",
			title: count > 1 ? `复制 ${count} 个完整会话 ID（每行一个）` : `复制完整会话 ID：${session.id}`,
			text: count > 1 ? `复制 ${count} 个 Session ID` : "复制 Session ID",
			onClick: () => void copySessionId(batch),
		}),
		h("button", {
			class: "menu-item session-menu-delete",
			type: "button",
			role: "menuitem",
			disabled: allLive ? "disabled" : null,
			title: allLive
				? "选中的会话都仍在写入（30 秒内有活动），稍后再删"
				: count > 1
					? `删除 ${count} 个会话文件（不可恢复；运行中/控制台占用的会拒绝）`
					: "从磁盘删除会话文件（不可恢复）",
			text: count > 1 ? `删除 ${count} 个会话…` : "删除会话…",
			onClick: () => renderSessionMenuConfirm(batch),
		}),
	);
	document.body.append(sessionMenu);
	positionSessionMenu(x, y);
	sessionMenu.querySelector("button")?.focus?.();
}

/** 第二步确认：正文 + 取消/删除；默认焦点在取消（防回车误删）。 */
function renderSessionMenuConfirm(batch) {
	if (!sessionMenu) return;
	const list = Array.isArray(batch) ? batch : [batch];
	const names = list.slice(0, 3).map(sessionMenuTitle).join("、");
	const text =
		list.length > 1
			? `真删除这 ${list.length} 个会话（${names}${list.length > 3 ? " 等" : ""}）？会话文件将从磁盘移除，不可恢复。`
			: `真删除「${names}」？会话文件将从磁盘移除，不可恢复。`;
	sessionMenu.replaceChildren(
		h("div", { class: "session-menu-confirm-text", text }),
		h(
			"div",
			{ class: "session-menu-confirm-row" },
			h("button", { class: "session-menu-confirm-cancel", type: "button", text: "取消", onClick: closeSessionMenu }),
			h("button", {
				class: "session-menu-confirm-ok",
				type: "button",
				text: list.length > 1 ? `删除 ${list.length} 个` : "删除",
				onClick: () => void deleteSessions(list),
			}),
		),
	);
	sessionMenu.querySelector(".session-menu-confirm-cancel")?.focus?.();
	// 确认态更高：按打开坐标重新 clamp，防止底部溢出视口
	positionSessionMenu(sessionMenuAt.x, sessionMenuAt.y);
}

/** 复制会话 ID 到剪贴板（多选时每行一个）；失败走同步栏提示。 */
async function copySessionId(batch) {
	const list = Array.isArray(batch) ? batch : [batch];
	closeSessionMenu();
	try {
		await navigator.clipboard.writeText(list.map((s) => String(s.id ?? "")).join("\n"));
		setSync(list.length > 1 ? `已复制 ${list.length} 个 Session ID` : `已复制 Session ID：${String(list[0].id).slice(0, 8)}…`, "ok");
	} catch (err) {
		setSync(`复制失败：${err.message}`, "warn");
	}
}

/** 删除一批会话（逐个请求，服务端会拒绝运行中/被占用的）；部分失败照样刷新并报告。 */
async function deleteSessions(batch) {
	const list = Array.isArray(batch) ? batch : [batch];
	closeSessionMenu();
	const deleted = [];
	const failures = [];
	for (const session of list) {
		try {
			const res = await fetch("/api/session/delete", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ source: state.source, id: session.id }),
			});
			if (!res.ok) {
				const data = await res.json().catch(() => null);
				throw new Error(data?.error ?? `HTTP ${res.status}`);
			}
			deleted.push(session);
		} catch (err) {
			failures.push(`${sessionMenuTitle(session)}：${err.message}`);
		}
	}
	// 只把确实删掉的从多选集里移除（全部失败的保留，便于重试/取消）
	for (const session of deleted) state.multiSelSessions.delete(session.id);
	const parts = [];
	if (deleted.length) parts.push(`已删除 ${deleted.length} 个会话`);
	if (failures.length) parts.push(`失败 ${failures.length} 个（${failures[0]}）`);
	if (parts.length) setSync(parts.join("；"), failures.length ? "warn" : "ok");
	renderSessions();
	// 删的是当前会话：借 pollSession 的 404 分支清理选中并回落默认；否则只刷新列表
	if (deleted.some((s) => s.id === state.selectedId)) pollSession(true);
	else if (deleted.length) pollSessions(true);
}

sessionList.addEventListener("contextmenu", (e) => {
	const item = e.target.closest(".session-item");
	if (!item) return;
	const session = state.sessions.find((s) => s.id === item.dataset.id);
	if (!session) return;
	e.preventDefault();
	openSessionMenu(e.clientX, e.clientY, session);
});

// 菜单外点击关闭（捕阶段：不受内层 stopPropagation 影响）
document.addEventListener(
	"click",
	(e) => {
		if (!sessionMenu) return;
		if (e.target instanceof Element && e.target.closest(".session-menu")) return;
		closeSessionMenu();
	},
	true,
);

// 列表滚动后菜单锚点失效，直接收起
sessionList.addEventListener("scroll", closeSessionMenu, { capture: true, passive: true });

/** 切换选中会话（列表点击 / 派生行跳转共用）：重置临时态并拉新数据。from 记录从哪条派生行跳来。 */
function selectSession(id, from = null) {
	if (!id || id === state.selectedId) return;
	saveChatContext();
	state.selectedId = id;
	state.deriveFrom = from;
	state.revealEid = null;
	state.data = null;
	state.etag = null;
	state.folded = new Set();
	state.hiddenQs = new Set();
	state.selectedEvs = new Set();
	state.chatCtxKey = null;
	state.croppedEntries = new Set();
	state.canContextEdit = false;
	state.canCropEntry = false;
	state.hiddenUserIds = new Set();
	state.query = "";
	state.treeId = null;
	state.treeKeys = null;
	state.treeBranch = null;
	state.treeIssueCollapsed = new Set();
	state.treeFocusIssue = null;
	state.treeOverview = false;
	state.treeArchive = false;
	closeSplitStatusDialog();
	setSplitMenuOpen(false);
	state.splitHistory = [];
	state.splitHistoryAt = 0;
	state.splitHistoryError = "";
	state.splitHistoryJobId = null;
	state.splitTrace = [];
	state.splitTraceJobId = null;
	state.splitTraceSeq = 0;
	state.splitTraceOpen = new Set();
	state.splitTraceSteps = new Set();
	state.splitTraceTextOpen = new Set();
	document.querySelector(".tree-quote-modal")?.remove();
	if (state.splitJob) {
		stopSplitPolling();
		state.splitJob = null;
		state.splitSnap = null;
		setSplitButton("拆分");
	}
	if (state.pendingSplit) closeTreeConfirm(true);
	state.toolNames = [];
	state.deriveTargets = new Map();
	state.deriveNames = new Map();
	state.searchIndex = new TrajectorySearchIndex();
	setMenuOpen(false);
	el("search").value = "";
	closePanel();
	restoreChatContext();
	renderSessions();
	renderTopbar();
	renderMain();
	main.scrollTop = 0;
	chat.onSessionChanged();
	pollSession(true);
}

/** 点事件行：派生行跳到它派生出的子会话，其余在行下方展开详情（再点收起）。 */
/** 点事件行：派生行跳到它派生出的子会话，其余在行下方展开详情（再点收起）。 */
function openEventRow(row) {
	const target = row.dataset.derive;
	if (target) {
		selectSession(target, { id: state.selectedId, eid: row.dataset.eid });
		return;
	}
	openPanel(row.dataset.eid);
}

// 「已压缩」徽标：跳到压缩摘要行（捕获阶段，避免同时触发行展开）
mainInner.addEventListener(
	"click",
	(e) => {
		const badge = e.target instanceof Element ? e.target.closest(".q-digest") : null;
		if (!badge) return;
		e.preventDefault();
		e.stopPropagation();
		if (badge.dataset.summary) revealSummary(badge.dataset.summary);
	},
	true,
);
mainInner.addEventListener("keydown", (e) => {
	if (e.key !== "Enter" && e.key !== " ") return;
	const badge = e.target instanceof Element ? e.target.closest(".q-digest") : null;
	if (!badge) return;
	e.preventDefault();
	if (badge.dataset.summary) revealSummary(badge.dataset.summary);
});

mainInner.addEventListener("click", (e) => {
	// 行级控件先于轮次/行本身处理（否则点剪刀会被当成展开面板）
	const evEye = e.target.closest(".ev-eye");
	if (evEye) {
		void toggleEntryCrop(evEye.dataset.eev);
		return;
	}
	const evCheck = e.target.closest(".ev-check");
	if (evCheck) {
		// 阻止原生勾选，统一从 state 渲染（同轮次头复选框）
		e.preventDefault();
		const id = evCheck.dataset.echeck;
		if (state.selectedEvs.has(id)) {
			state.selectedEvs.delete(id);
		} else if (!addSelectedIds([id])) {
			renderMain();
			return;
		}
		saveChatContext();
		chat.onSelectionChanged();
		renderMain();
		updateDistillButton();
		return;
	}
	const eye = e.target.closest(".q-eye");
	if (eye) {
		void toggleRoundCrop(Number(eye.dataset.eye));
		return;
	}
	const check = e.target.closest(".q-check");
	if (check) {
		// 阻止原生勾选，统一从 state 渲染（单一数据源，避免重渲染丢勾选态）
		e.preventDefault();
		toggleRoundSelected(Number(check.dataset.check));
		return;
	}
	const no = e.target.closest(".q-no");
	if (no) {
		const index = Number(no.closest(".question")?.dataset.q);
		if (Number.isNaN(index)) return;
		if (state.folded.has(index)) state.folded.delete(index);
		else state.folded.add(index);
		// 单轮折叠也同步「全部收起」习惯：全部收起时记下，任一展开则取消（刷新才不会白收起）
		const indexes = foldableQuestions();
		queueGlobalPrefs({ foldAllRounds: indexes.length > 0 && indexes.every((i) => state.folded.has(i)) });
		renderMain();
		return;
	}
	const row = e.target.closest(".ev");
	if (row) openEventRow(row);
});

mainInner.addEventListener("keydown", (e) => {
	if (e.key !== "Enter" && e.key !== " ") return;
	// 行级剪刀/复选框是原生控件，键盘交互交给它们自己（不在此展开面板）
	if (e.target.closest?.(".ev-eye, .ev-check")) return;
	const no = e.target.closest?.(".q-no");
	if (no) {
		e.preventDefault();
		no.click();
		return;
	}
	const row = e.target.closest(".ev");
	if (!row) return;
	e.preventDefault();
	openEventRow(row);
});

el("source-btn").addEventListener("click", () => setSourceMenuOpen(!state.sourceMenuOpen));

/** 工作区切换（轨迹/知识/任务/智能体/技能库/Issue/群）：侧栏区块、工具栏与主视图联动显隐。
 * 知识/任务/智能体/技能库/Issue/群尚未接入数据，先呈现结构占位；浮层菜单随手收起。 */
function switchWorkspace(id) {
	if (id === state.workspace || !id) return;
	state.workspace = id;
	for (const tab of document.querySelectorAll(".workspace-tab")) {
		const active = tab.dataset.workspace === id;
		tab.classList.toggle("active", active);
		if (active) tab.setAttribute("aria-current", "page");
		else tab.removeAttribute("aria-current");
	}
	// 侧栏区块与主视图的 id 跟工作区同名（xx-section / xx-view），知识页例外（目录树由 knowledge-side-root 挂载）
	const sections = { trace: "session-section", knowledge: "knowledge-section", distill: "tasks-section" };
	const views = { trace: "main-inner", knowledge: "knowledge-view", distill: "distill-view" };
	for (const ws of ["agents", "skills", "issues", "groups"]) {
		sections[ws] = `${ws}-section`;
		views[ws] = `${ws}-view`;
	}
	for (const [ws, sectionId] of Object.entries(sections)) el(sectionId).hidden = ws !== id;
	for (const [ws, viewId] of Object.entries(views)) el(viewId).hidden = ws !== id;
	// 轨迹专属头部与工具栏：仅轨迹工作区显示
	el("trace-intro").hidden = id !== "trace";
	el("toolbar").hidden = id !== "trace";
	closeSessionMenu();
	setSourceMenuOpen(false);
	if (id === "trace") main.scrollTop = 0;
	// 详情面板属于轨迹工作区：切到知识/任务时收起，避免浮在别的页面上
	else closePanel();
	if (id !== "knowledge") closeNoteDetail();
	// 知识工作区：左列换成知识库目录（对话来源栏收起），主列是笔记列表
	el("agent-rail").hidden = id === "knowledge";
	if (id === "knowledge") {
		mountKnowledge(el("knowledge-side-root"), el("knowledge-root"), knowledgeBridge());
		// 每次进入知识页都重拉：保存笔记/删除后不需要手动刷新
		void refreshKnowledge();
	}
}

document.querySelectorAll(".workspace-tab").forEach((tab) => {
	tab.addEventListener("click", () => switchWorkspace(tab.dataset.workspace));
});

/** 来源菜单开关（照过滤菜单模式：外点/Esc 关闭，键盘可达）。 */
function setSourceMenuOpen(open) {
	state.sourceMenuOpen = open;
	el("source-menu").hidden = !open;
	el("source-btn").setAttribute("aria-expanded", String(open));
	if (open) {
		renderRail();
		el("source-menu").querySelector('button[role^="menuitem"]')?.focus();
	}
}

el("session-search").addEventListener("input", (e) => {
	state.sessionQuery = e.target.value;
	renderSessions();
});

// ---------------------------------------------------------------------------
// 设置对话框（顶栏聊天按钮右侧）：「主题树」分组包含拆分模型、每次分析轮数、
// 是否允许查阅额外上下文三项全局偏好，持久化在 SQLite ui_pref。
// ---------------------------------------------------------------------------

let settingsModels = null; // { models: [{provider,id,name}], providers: [] }
let settingsModelsAt = 0;
const SETTINGS_MODELS_TTL_MS = 60_000;
/** 拆分可选的思考级别；与服务端 problem-runner.mjs 的 SPLIT_THINKING_LEVELS 一致（test-server 守卫）。 */
const SPLIT_THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "max"]);

/** 偏好里存了列表外的值（旧开关只会存 off/low）就按 off 处理，按钮小字与菜单勾选、报价请求都用它。 */
function currentTreeThinking() {
	return SPLIT_THINKING_LEVELS.includes(globalPrefs.treeSplitThinking) ? globalPrefs.treeSplitThinking : "off";
}

/** 拆分模型菜单当前层：root（模型 / 思考级别）| model | level。 */
let treeMenuView = "root";

function currentTreeModelLabel() {
	const value = globalPrefs.treeSplitModel;
	if (!value) return "未选择";
	const hit = settingsModels?.models?.find((m) => `${m.provider}/${m.id}` === value);
	return hit ? `${hit.provider}/${hit.name}` : value;
}

function updateTreeSettingsUi() {
	const label = el("settings-tree-model-label");
	if (label) {
		label.textContent = currentTreeModelLabel();
		el("settings-tree-model").title = globalPrefs.treeSplitModel ? `拆分模型：${currentTreeModelLabel()}` : "拆分模型：未选择";
	}
	const batchInput = el("settings-tree-batch-size");
	if (batchInput) batchInput.value = String(globalPrefs.treeSplitBatchSize ?? 25);
	const extraInput = el("settings-tree-extra-ctx");
	if (extraInput) extraInput.checked = globalPrefs.treeSplitExtraContext === true;
	const thinkingChip = el("settings-tree-thinking");
	if (thinkingChip) {
		thinkingChip.textContent = currentTreeThinking();
		thinkingChip.title = `拆分时模型思考：${currentTreeThinking()}`;
	}
	const tickInput = el("settings-tree-tick-step");
	const tickAuto = el("settings-tree-tick-auto");
	const tickValue = Number(globalPrefs.treeTickStep) || 0;
	const tickIsAuto = tickValue <= 0;
	if (tickAuto) tickAuto.checked = tickIsAuto;
	if (tickInput) {
		tickInput.disabled = tickIsAuto;
		if (!tickIsAuto) tickInput.value = String(Math.min(120, Math.max(24, tickValue)));
	}
	const tickLabel = el("settings-tree-tick-step-label");
	if (tickLabel) tickLabel.textContent = tickIsAuto ? "自动" : `${tickValue}px`;
}

function positionTreeModelMenu() {
	const menu = el("settings-tree-model-menu");
	const button = el("settings-tree-model");
	if (!menu || !button) return;
	const rect = button.getBoundingClientRect();
	const menuWidth = Math.max(240, Math.round(rect.width));
	const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - menuWidth - 8));
	// 按当前层估高：根层 2 行，级别层 6＋返回，模型层按模型数
	const rows = treeMenuView === "root" ? 2 : treeMenuView === "level" ? SPLIT_THINKING_LEVELS.length + 1 : (settingsModels?.models?.length ?? 0) + 3;
	const estimated = Math.min(360, rows * 30 + 60);
	const below = rect.bottom + 4;
	const top = below + estimated > window.innerHeight - 8 ? Math.max(8, rect.top - estimated - 4) : below;
	menu.style.position = "fixed";
	menu.style.left = `${left}px`;
	menu.style.top = `${top}px`;
	menu.style.minWidth = `${menuWidth}px`;
	menu.style.maxWidth = "min(420px, calc(100vw - 24px))";
	menu.style.maxHeight = "min(60vh, 420px)";
	menu.style.overflowY = "auto";
	menu.style.zIndex = "520";
}

function setTreeModelMenuOpen(open) {
	const menu = el("settings-tree-model-menu");
	if (!menu) return;
	menu.hidden = !open;
	el("settings-tree-model").setAttribute("aria-expanded", String(open));
	if (open) {
		treeMenuView = "root";
		positionTreeModelMenu();
		renderTreeModelMenu();
		positionTreeModelMenu();
	}
}

function renderTreeModelMenu() {
	const menu = el("settings-tree-model-menu");
	if (!menu) return;
	const nodes = [];
	const group = (text) => h("div", { class: "chat-palette-group", role: "presentation", text });
	// 行样式复用对话栏调色板（dsh ModelSelect 的 .option / .cell 复刻），与对话栏模型菜单一个样
	const option = (label, { hint = "", checked = false, onPick }) =>
		h(
			"button",
			{ class: "chat-palette-item", type: "button", role: "menuitemradio", "aria-checked": String(checked), onclick: onPick },
			h("span", { class: "chat-palette-check", "aria-hidden": "true", text: checked ? "✓" : "" }),
			h("span", { class: "chat-palette-label", text: label }),
			hint ? h("span", { class: "chat-palette-hint", text: hint }) : null,
		);
	const cell = (label, value, onPick) =>
		h(
			"button",
			{ class: "chat-palette-item chat-model-root-row", type: "button", role: "menuitem", onclick: onPick },
			h("span", { class: "chat-model-root-label", text: label }),
			h("span", { class: "chat-model-root-value", text: value }),
			h("span", { class: "chat-model-root-chevron", "aria-hidden": "true", text: "›" }),
		);
	const rerender = () => {
		renderTreeModelMenu();
		positionTreeModelMenu();
	};
	const back = () => option("← 返回", { onPick: () => {
		treeMenuView = "root";
		rerender();
	} });
	// 与对话栏模型按钮同款：根层两项「模型 / 级别」（右侧小字是当前值），点进去再选
	if (treeMenuView === "root") {
		nodes.push(
		group("拆分模型"),
		cell("模型", currentTreeModelLabel(), () => {
			treeMenuView = "model";
			rerender();
		}),
		cell("思考级别", currentTreeThinking(), () => {
			treeMenuView = "level";
			rerender();
		}),
	);
	} else if (treeMenuView === "level") {
		nodes.push(group("思考级别"), back());
		for (const level of SPLIT_THINKING_LEVELS) {
			nodes.push(
				option(level, {
					hint: level === "off" ? "不请求思考" : "",
					checked: level === currentTreeThinking(),
					onPick: () => {
						globalPrefs.treeSplitThinking = level;
						queueGlobalPrefs({ treeSplitThinking: level });
						updateTreeSettingsUi();
						setTreeModelMenuOpen(false);
						setSync(level === "off" ? "拆分时不请求模型思考" : `拆分时模型思考：${level}（会略增 token 与耗时）`, "ok");
					},
				}),
			);
		}
	} else {
		nodes.push(group("模型"), back());
		if (!settingsModels) {
			nodes.push(h("div", { class: "chat-palette-loading", role: "presentation", text: "正在加载模型…" }));
			menu.replaceChildren(...nodes);
			return;
		}
		if (!settingsModels.models.length) {
			nodes.push(h("div", { class: "chat-palette-empty", role: "presentation", text: "没有可用模型（检查 models.json / auth.json）" }));
		}
		let provider = "";
		for (const model of settingsModels.models) {
			if (model.provider !== provider) {
				provider = model.provider;
				nodes.push(group(provider));
			}
			const value = `${model.provider}/${model.id}`;
			nodes.push(
				option(model.name, {
					hint: model.reasoning ? "推理" : "",
					checked: globalPrefs.treeSplitModel === value,
					onPick: () => {
						globalPrefs.treeSplitModel = value;
						queueGlobalPrefs({ treeSplitModel: value });
						updateTreeSettingsUi();
						setTreeModelMenuOpen(false);
						setSync(value ? `拆分模型：${model.name}` : "拆分模型已清空", "ok");
					},
				}),
			);
		}
	}
	menu.replaceChildren(...nodes);
}

async function ensureSettingsModels(refresh = false) {
	if (!refresh && settingsModels && Date.now() - settingsModelsAt < SETTINGS_MODELS_TTL_MS) return;
	try {
		const res = await fetch("/api/models");
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `HTTP ${res.status}`);
		settingsModels = { models: Array.isArray(data?.models) ? data.models : [], providers: Array.isArray(data?.providers) ? data.providers : [] };
		settingsModelsAt = Date.now();
	} catch (err) {
		settingsModels = { models: [], providers: [] };
		settingsModelsAt = Date.now();
		setSync(`模型列表不可用：${err.message}`, "warn");
	}
	updateTreeSettingsUi();
	if (!el("settings-tree-model-menu").hidden) {
		renderTreeModelMenu();
		positionTreeModelMenu();
	}
}

function setAppSettingsOpen(open) {
	if (!open) setTreeModelMenuOpen(false);
	const overlay = el("settings-overlay");
	if (!overlay) return;
	overlay.hidden = !open;
	el("settings-btn").setAttribute("aria-pressed", String(open));
	setTreeModelMenuOpen(false);
	if (open) {
		updateTreeSettingsUi();
		void ensureSettingsModels();
	}
}

// 原设置按钮先保留但不再响应；配置入口放在拆分菜单里
el("settings-close").addEventListener("click", () => setAppSettingsOpen(false));
el("settings-overlay").addEventListener("pointerdown", (event) => {
	if (event.target === el("settings-overlay")) setAppSettingsOpen(false);
});
el("settings-tree-model").addEventListener("click", (event) => {
	event.stopPropagation();
	setTreeModelMenuOpen(el("settings-tree-model-menu").hidden);
});
el("settings-tree-batch-size")?.addEventListener("change", (event) => {
	const value = Math.min(100, Math.max(5, Math.round(Number(event.target.value) || 25)));
	event.target.value = String(value);
	globalPrefs.treeSplitBatchSize = value;
	queueGlobalPrefs({ treeSplitBatchSize: value });
	setSync(`每次分析轮数：${value} 轮`, "ok");
});
el("settings-tree-extra-ctx")?.addEventListener("change", (event) => {
	const checked = event.target.checked === true;
	globalPrefs.treeSplitExtraContext = checked;
	queueGlobalPrefs({ treeSplitExtraContext: checked });
	setSync(checked ? "已允许拆分时按需查阅本会话额外上下文" : "拆分时仅发送用户提问", "ok");
});
let treeTickTimer = 0;
function scheduleTreeTickRender() {
	if (treeTickTimer || !state.treeOverview) return;
	treeTickTimer = setTimeout(() => {
		treeTickTimer = 0;
		if (state.treeOverview) renderMain();
	}, 60);
}
el("settings-tree-tick-step")?.addEventListener("input", (event) => {
	if (el("settings-tree-tick-auto")?.checked) return;
	const value = Math.min(120, Math.max(24, Math.round(Number(event.target.value) || 24)));
	globalPrefs.treeTickStep = value;
	queueGlobalPrefs({ treeTickStep: value });
	const label = el("settings-tree-tick-step-label");
	if (label) label.textContent = `${value}px`;
	scheduleTreeTickRender();
});
el("settings-tree-tick-auto")?.addEventListener("change", (event) => {
	const auto = event.target.checked === true;
	const slider = el("settings-tree-tick-step");
	const value = auto ? 0 : Math.min(120, Math.max(24, Math.round(Number(slider?.value) || 40)));
	globalPrefs.treeTickStep = value;
	queueGlobalPrefs({ treeTickStep: value });
	if (slider) slider.disabled = auto;
	const label = el("settings-tree-tick-step-label");
	if (label) label.textContent = auto ? "自动" : `${value}px`;
	scheduleTreeTickRender();
});
// 设置页滚动/窗口缩放时跟随按钮重定位（菜单用 fixed，避免被滚动容器裁剪）
document.addEventListener(
	"scroll",
	() => {
		if (!el("settings-tree-model-menu")?.hidden) positionTreeModelMenu();
	},
	true,
);
window.addEventListener("resize", () => {
	if (!el("settings-tree-model-menu")?.hidden) positionTreeModelMenu();
});
document.addEventListener(
	"pointerdown",
	(event) => {
		if (el("settings-tree-model-menu")?.hidden) return;
		if (event.target instanceof Element && (event.target.closest("#settings-tree-model-root") || event.target.closest("#settings-tree-model-menu"))) return;
		setTreeModelMenuOpen(false);
	},
	true,
);

el("chat-btn").addEventListener("click", () => setChatOpen(!state.chatOpen));
el("crop-btn").addEventListener("click", () => setCropMode(!state.cropMode));
el("distill-btn").addEventListener("click", () => setDistillMode(!state.distillMode));
el("dv-translate").addEventListener("click", () => void translatePanel());
el("dv-copy").addEventListener("click", (e) => {
	e.stopPropagation();
	// 复制菜单：原文/译文 × 纯文本/带格式（译文两项未翻译时置灰）
	setCopyMenuOpen(!state.copyOpen);
});
el("dv-save").addEventListener("click", (e) => {
	e.stopPropagation();
	setSaveMenuOpen(!saveMenuOpen);
});
el("dv-save-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const item = e.target.closest("button[data-kb]");
	if (!item) return;
	void saveNoteToKnowledge(item.dataset.kb);
});
el("dv-copy-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const item = e.target.closest("button[data-copy]");
	if (!item) return;
	setCopyMenuOpen(false);
	void copyPanel(item.dataset.copy);
});
el("dv-settings").addEventListener("click", (e) => {
	e.stopPropagation();
	setSettingsOpen(!state.settingsOpen);
});
el("dv-settings-menu").addEventListener("click", (e) => {
	e.stopPropagation();
	const item = e.target.closest("button[data-service], button[data-lang], button[data-mode]");
	if (!item) return;
	if (item.dataset.service) applyTranslateSetting({ service: item.dataset.service });
	else if (item.dataset.lang) applyTranslateSetting({ lang: item.dataset.lang });
	else if (item.dataset.mode) applyTranslateSetting({ mode: item.dataset.mode });
});
// 详情弹窗可拖动：头部空白/把手处按住拖动，transform 偏移；位置与尺寸跨条目切换、关闭重开永久保留
const panelOffset = { x: 0, y: 0 };
function applyPanelOffset() {
	panel.style.transform = panelOffset.x || panelOffset.y ? `translate(${panelOffset.x}px, ${panelOffset.y}px)` : "";
}
panel.addEventListener("pointerdown", (e) => {
	const head = e.target.closest(".ev-panel-head");
	if (!head || e.target.closest("button, .menu, input, textarea, a")) return;
	if (e.button !== 0) return;
	e.preventDefault();
	const start = { x: e.clientX, y: e.clientY, dx: panelOffset.x, dy: panelOffset.y };
	const onMove = (ev) => {
		// 中心点不出视口（留 40px 余量），面板始终可拖回
		panelOffset.x = Math.max(-(innerWidth / 2 - 40), Math.min(innerWidth / 2 - 40, start.dx + ev.clientX - start.x));
		panelOffset.y = Math.max(-(innerHeight / 2 - 40), Math.min(innerHeight / 2 - 40, start.dy + ev.clientY - start.y));
		applyPanelOffset();
	};
	const onEnd = () => {
		window.removeEventListener("pointermove", onMove);
		window.removeEventListener("pointerup", onEnd);
		window.removeEventListener("pointercancel", onEnd);
	};
	window.addEventListener("pointermove", onMove);
	window.addEventListener("pointerup", onEnd);
	window.addEventListener("pointercancel", onEnd);
});
// 详情弹窗可拖拽放大：右下角把手拖动改宽高（clamp 到视口内）；仅关闭按钮可关闭
document.getElementById("dv-close")?.addEventListener("click", closePanel);
const panelResize = document.querySelector(".ev-panel-resize");
panelResize?.addEventListener("pointerdown", (e) => {
	if (e.button !== 0) return;
	e.preventDefault();
	e.stopPropagation();
	const rect = panel.getBoundingClientRect();
	const start = { x: e.clientX, y: e.clientY, w: rect.width, h: rect.height };
	const onMove = (ev) => {
		// 最小可读 480×240，最大不超视口（留 24px 边）
		panel.style.width = `${Math.max(480, Math.min(innerWidth - 24, Math.round(start.w + ev.clientX - start.x)))}px`;
		panel.style.height = `${Math.max(240, Math.min(innerHeight - 24, Math.round(start.h + ev.clientY - start.y)))}px`;
	};
	const onEnd = () => {
		window.removeEventListener("pointermove", onMove);
		window.removeEventListener("pointerup", onEnd);
		window.removeEventListener("pointercancel", onEnd);
	};
	window.addEventListener("pointermove", onMove);
	window.addEventListener("pointerup", onEnd);
	window.addEventListener("pointercancel", onEnd);
});
// 详情面板是滚动边界：鼠标在面板内时滚轮只滚 .dv-body，到顶/到底也不把滚动链交给 #main。
panel.addEventListener(
	"wheel",
	(event) => {
		if (event.ctrlKey) return; // 保留 Ctrl+滚轮缩放
		event.preventDefault();
		event.stopPropagation();
		const body = el("dv-body");
		if (!body || !body.contains(event.target)) return;
		let unit = 1;
		if (event.deltaMode === 1) unit = 16;
		else if (event.deltaMode === 2) unit = body.clientHeight;
		const delta = event.deltaY * unit;
		if (!delta) return;
		body.scrollTop = Math.max(0, Math.min(body.scrollHeight - body.clientHeight, body.scrollTop + delta));
	},
	{ passive: false },
);
el("theme-btn").addEventListener("click", cycleTheme);
el("back-main").addEventListener("click", () => {
	// 从派生行跳过来时，回原会话并定位回那一行；否则回派生树根（主会话最新实例）
	const from = state.deriveFrom;
	if (from && from.id && from.id !== state.selectedId) {
		selectSession(from.id);
		state.revealEid = from.eid;
		return;
	}
	const info = currentDeriveInfo();
	const root = info?.root.sessions[info.root.sessions.length - 1];
	if (root && root.id !== state.selectedId) selectSession(root.id);
	else {
		updateDeriveButtons();
		renderMain();
	}
});
// 遮罩点击不关闭：详情弹窗仅由关闭按钮（dv-close）或行被过滤/折叠时自动收起
document.addEventListener("keydown", (e) => {
	if (e.key === "Escape") {
		// 主题树右键菜单最上层
		if (state.treeMenu) {
			closeTreeMenu();
			return;
		}
		// 文本输入弹窗
		if (document.querySelector(".tree-text-modal")) {
			document.querySelector(".tree-text-modal").remove();
			return;
		}
		// 拆分状态弹窗：Esc = 最小化（不取消任务）
		if (splitStatusModal) {
			closeSplitStatusDialog();
			return;
		}
		// 拆分报价弹窗
		if (document.querySelector(".tree-quote-modal")) {
			document.querySelector(".tree-quote-modal").remove();
			return;
		}
		// 恢复自动确认弹窗
		if (document.querySelector(".tree-reset-confirm")) {
			document.querySelector(".tree-reset-confirm").remove();
			return;
		}
		// 覆盖确认弹窗（拆分完成）优先
		if (!el("tree-confirm").hidden) {
			closeTreeConfirm(true);
			return;
		}
		// 顶栏设置对话框最优先关闭
		if (!el("settings-overlay").hidden) {
			if (!el("settings-tree-model-menu").hidden) {
				setTreeModelMenuOpen(false);
				return;
			}
			setAppSettingsOpen(false);
			return;
		}
		// 会话右键菜单最上层收起
		if (sessionMenu) {
			closeSessionMenu();
			return;
		}
		// 来源菜单收起并把焦点还给触发按钮
		if (state.sourceMenuOpen) {
			setSourceMenuOpen(false);
			el("source-btn").focus();
			return;
		}
		// 对话栏优先：流式中 Esc = 停止生成，否则交给原有抽屉/面板链
		if (chat.handleEscape()) return;
		if (saveMenuOpen) {
			setSaveMenuOpen(false);
			return;
		}
		if (state.sortOpen) {
			setSortMenuOpen(false);
			return;
		}
		if (state.copyOpen) {
			setCopyMenuOpen(false);
			return;
		}
		if (state.settingsOpen) {
			setSettingsOpen(false);
			return;
		}
		// 详情弹窗：Esc 关闭（面板内菜单/复制菜单/设置菜单已在上面的分支处理）；
		// 对话栏不响应 Esc——只切内部菜单/停止生成，不再关抽屉（chat.handleEscape 已先处理）
		if (state.openId) {
			closePanel();
			return;
		}
		if (state.cropMode) {
			setCropMode(false);
			return;
		}
		if (state.distillMode) setDistillMode(false);
	}
});
// 点击侧条菜单（设置/复制）外关闭（照过滤菜单的 composedPath 判断）
document.addEventListener("click", (e) => {
	if (!state.settingsOpen && !state.copyOpen && !saveMenuOpen) return;
	const path = typeof e.composedPath === "function" ? e.composedPath() : [];
	const inside = (id) => path.some((node) => node instanceof Element && node.id === id) || e.target.closest?.(`#${id}`);
	if (state.settingsOpen && !inside("dv-settings-root")) setSettingsOpen(false);
	if (state.copyOpen && !inside("dv-copy-root")) setCopyMenuOpen(false);
	if (saveMenuOpen && !inside("dv-save-root")) setSaveMenuOpen(false);
});
// 回到前台立即同步一次（标签页隐藏期间轮询暂停；走 etag 增量，未变则开销极小）
document.addEventListener("visibilitychange", () => {
	if (document.hidden) return;
	pollSessions();
	pollSession();
	pollConsoles();
});
window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

// hash 恢复：a= 源 + s= 会话 + e= 事件；源待 /api/sources 到达后校验回落
let pendingOpen = null;
const restoredView = readViewHash();
if (restoredView) {
	state.source = restoredView.a;
	if (restoredView.s) {
		state.selectedId = restoredView.s;
		pendingOpen = restoredView.e;
	}
}

await initGlobalPrefs();
renderToolbar();
// 对话栏：消息流与 SSE 由 chat.js 接管；本文件只提供 DOM 助手、当前会话与输入框自增高
const chat = initChatPanel({
	el,
	h,
	mdNode,
	getSession: () =>
		chatSessionRef({
			source: state.source,
			selectedId: state.selectedId,
			sessions: state.sessions,
		}),
	getSelectedIds: () => [...state.selectedEvs],
	setSelectedIds: (ids, { silent = false } = {}) => {
		const unique = [];
		for (const id of Array.isArray(ids) ? ids : []) {
			if (typeof id === "string" && id && !unique.includes(id)) unique.push(id);
		}
		state.selectedEvs = new Set(unique);
		saveChatContext();
		renderMain();
		updateDistillButton();
		if (!silent) chat.onSelectionChanged();
	},
	getEventRefs: (ids) =>
		(Array.isArray(ids) ? ids : []).map((id) => {
			const ev = findEvent(id);
			return ev
				? { id, kind: ev.kind, label: eventTagLabel(ev), preview: ev.preview ?? "" }
				: { id, kind: "unknown", label: "失效条目", preview: "", invalid: true };
		}),
	openEvent: (id) => openPanel(id),
	autoGrowInput: autoGrowChatInput,
});
loadChatWidth();
bindChatResize();
loadComposerHeight();
bindComposerResize();
if (globalPrefs.chatOpen) setChatOpen(true);
void ensureToolOrigins();
void pollSources();
pollSessions();
pollSession();
pollConsoles();
setInterval(() => {
	if (document.hidden) return;
	state.tick++;
	if (state.tick % SESSION_LIST_EVERY === 0) pollSessions();
	if (state.tick % 30 === 0) void pollSources(); // 约 60s 刷新源列表
	pollSession();
	pollConsoles();
}, POLL_MS);
