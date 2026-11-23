/**
 * problem-tree.mjs — 问题树核心纯函数（无 IO、零外部依赖）。
 *
 * 主题视图直接以「问题树」为唯一数据模型：
 *   - 根问题（parentId === null）对应一条泳道；
 *   - 子问题（parentId !== null）对应泳道内一条侧枝层；
 *   - 每轮用户提问通过稳定键 nodeKey（<userEntryId>）归属到最具体的一个问题。
 *
 * 轮次编号约定：
 *   - qIndex：0-based（与 session.mjs 投影及前端 DOM 一致）
 *   - q：1-based（与提示词 #N 及 UI「第 N 轮」一致，避免模型差 1 错位）
 */
import { createHash } from "node:crypto";
import { eventBody } from "./context-render.mjs";

export const DEFAULT_BATCH_SIZE = 25;
export const MIN_BATCH_SIZE = 5;
export const MAX_BATCH_SIZE = 100;
export const DEFAULT_CLIP_CHARS = 400;
export const DEFAULT_RECENT_ROUNDS = 6;
export const DEFAULT_CATALOG_CHARS = 8000;
export const SYSTEM_PROMPT_EST_TOKENS = 750;

export const SYSTEM_PROMPT = `你是对话问题树整理员。输入是一个编码助手会话中按时间排序的用户提问（#N 为 1-based 轮次号）以及当前已有的问题目录。
你的唯一任务是维护一棵「问题树」：问题 = 用户持续想达成的目标。不要回答任何提问。

处理每条新提问的规则：
1. 仍在推进目录中某个问题（追问、方案调整、实现、验证、修 bug，或“继续”“选 B”等紧接上文的回复）→ assign 到最具体的那个问题。
2. 出现服务于某已有问题、可独立完成/验证的子目标 → create 子问题（parent 指向父问题），再 assign。
3. 出现与已有问题无目标从属关系的新目标 → create 根问题（parent 为 null），再 assign。
4. 若你拥有 read_round_context 工具且确实因“选 B / 上面的报错”等指代不明无法判断，可最多调用 2 次查阅相关轮次的上下文；若无工具或查阅后仍无法确定，assign 到最可能的问题并设 uncertain: true、在 why 中写原因，绝不编造。

收敛原则：
- 批次边界不是问题边界；很早以前的问题可以直接复用。
- 同一目标的「分析、方案、实现、验证、修正」属于同一问题，避免过度拆分。
- 不要只因关键词相似就合并，也不要只因换了措辞就新建。
- 发现重复问题 → merge；层级不对 → move；标题/目标不准 → update。
- title 不超过 20 字且明确对象；goal 不超过 40 字。

输出契约（必须严格遵守）：
优先直接调用 submit_problem_ops 工具提交；若无法调用工具，则只输出一个合法 JSON 对象（不要包含任何前后解释或 Markdown 说明）。

字段规格：
- 顶层对象：{"ops": Operation[]}
- q 必须为输入中显示的 1-based 整数轮次号（例如 #16 对应 q: 16），禁止从 0 编号。
- 新建问题的 id 必须使用本批唯一临时编号 "N1", "N2", ...，并可在同一 ops 数组的后续操作中引用。
- 每条 Operation 的 op 只能取以下 5 种之一：
  1. {"op":"create", "id":"N1", "title":"<=20字", "goal":"<=40字(可选)", "parent":"I1"|"N0"|null}
  2. {"op":"assign", "q":16, "issue":"I1"|"N1", "uncertain":false(可选), "why":"仅uncertain为true时填写"}
  3. {"op":"update", "issue":"I1", "title":"...(可选)", "goal":"...(可选)"}
  4. {"op":"move",   "issue":"I4", "parent":"I1"|"N1"|null}
  5. {"op":"merge",  "from":"I5", "into":"I1"}
- 硬性要求：本批每个 #N 都必须有且仅有一条 assign；assign 仅允许针对本批或「最近已归档轮次」。

输出示例：
{"ops":[
  {"op":"create","id":"N1","title":"管理后台布局设计","goal":"确定后台页面框架与导航","parent":null},
  {"op":"assign","q":16,"issue":"N1"},
  {"op":"assign","q":17,"issue":"N1"}
]}`;

export const PROMPT_VERSION = createHash("sha256").update(SYSTEM_PROMPT, "utf8").digest("hex").slice(0, 8);
export const PROBLEM_TREE_VERSION = `problem-v1:${PROMPT_VERSION}`;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;

/** 把用户配置的每次分析轮数钳位到 [5, 100] 整数。 */
export function clampBatchSize(value, fallback = DEFAULT_BATCH_SIZE) {
	const num = Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, Math.round(num)));
}

/** 轮次稳定键：优先 user 事件 id，缺失时退回 q<index>。 */
export function questionNodeKey(question) {
	const user = (question?.events ?? []).find((event) => event?.kind === "user" && typeof event.id === "string" && event.id);
	return user?.id ?? `q${question?.index ?? "?"}`;
}

function compactOneLine(text, max = 60) {
	const clean = String(text ?? "").replace(/\s+/g, " ").trim();
	if (!clean) return "";
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** 单条长提问截断：保留首尾意图，防止粘贴大段日志浪费上下文。 */
export function clipQuestion(text, maxChars = DEFAULT_CLIP_CHARS) {
	const raw = String(text ?? "").trim();
	const limit = Math.max(80, Math.floor(Number(maxChars) || DEFAULT_CLIP_CHARS));
	if (raw.length <= limit) return raw;
	const head = Math.max(40, Math.floor(limit * 0.75));
	const tail = Math.max(20, limit - head);
	return `${raw.slice(0, head)}\n…[省略中间部分，原文共 ${raw.length} 字]…\n${raw.slice(-tail)}`;
}

/**
 * 直接从已有投影（getProjection().full）提取全量用户轮次，绝不重新解析 JSONL。
 * 复用 context-render.mjs 的 eventBody 提取 user 事件正文。
 * @param {{questions?:object[]}|object[]} projectionOrQuestions
 * @param {{clipChars?:number}} [options]
 */
export function extractQuestions(projectionOrQuestions, options = {}) {
	const rawList = Array.isArray(projectionOrQuestions)
		? projectionOrQuestions
		: Array.isArray(projectionOrQuestions?.questions)
			? projectionOrQuestions.questions
			: [];
	const clipChars = options.clipChars ?? DEFAULT_CLIP_CHARS;
	const out = [];
	for (const item of rawList) {
		const qIndex = Number(item?.index);
		if (!Number.isInteger(qIndex) || qIndex < 0) continue;
		const key = questionNodeKey(item);
		const userEvent = (item?.events ?? []).find((ev) => ev?.kind === "user");
		const body = userEvent ? eventBody(userEvent).trim() : "";
		const rawText = body || String(item?.summary ?? "").trim() || "[空消息]";
		const label = compactOneLine(item?.summary || rawText, 80) || `第 ${qIndex + 1} 轮`;
		out.push({
			key,
			qIndex,
			q: qIndex + 1,
			rawText,
			text: clipQuestion(rawText, clipChars),
			label,
		});
	}
	out.sort((a, b) => a.qIndex - b.qIndex);
	return out;
}

/** 按用户配置的 batchSize 与字符安全上限切分批次；单条超长提问单独成批。 */
export function planBatches(questions, options = {}) {
	const list = Array.isArray(questions) ? questions : [];
	const batchRounds = clampBatchSize(options.batchSize ?? DEFAULT_BATCH_SIZE);
	const defaultMaxChars = Math.min(24_000, Math.max(12_000, batchRounds * 350));
	const maxBatchChars = Math.max(1000, Number(options.maxBatchChars) || defaultMaxChars);
	const batches = [];
	let current = [];
	let currentChars = 0;

	for (const item of list) {
		const text = String(item?.text ?? "");
		const cost = text.length + 24;
		const fullCount = current.length >= batchRounds;
		const fullChars = current.length > 0 && currentChars + cost > maxBatchChars;
		if (fullCount || fullChars) {
			batches.push({ batchNo: batches.length + 1, rounds: current });
			current = [];
			currentChars = 0;
		}
		current.push(item);
		currentChars += cost;
	}
	if (current.length) batches.push({ batchNo: batches.length + 1, rounds: current });
	return batches;
}

/** 轻量离线 token 估算（无 tokenizer 依赖）：CJK 约 1 token/字，其余约 3.5 字符/token。 */
export function estimateTokens(text) {
	const s = String(text ?? "");
	if (!s) return 0;
	const cjk = (s.match(CJK_RE) ?? []).length;
	const other = s.length - cjk;
	return Math.ceil(cjk * 1.0 + other / 3.5);
}

/** 单批调用前 token 闸门的保守上界（与 estimateRun 建议上限共用同一公式，避免默认上限在首批即被拦截）。 */
export function batchTokenCeiling(estIn, estOut) {
	return Math.ceil((Number(estIn) || 0) + (Number(estOut) || 0) * 1.5);
}

/**
 * 静态工作量估算（不调用模型）：给出预计总 token、建议累计上限与每批估算明细。
 * @param {Array<{text:string}>} questions
 * @param {{
 *   batchSize?: number,
 *   allowExtraContext?: boolean,
 *   existingIssuesCount?: number,
 *   bufferRatio?: number,
 *   pricePerMillionIn?: number | null,
 *   pricePerMillionOut?: number | null,
 * }} [options]
 */
export function estimateRun(questions, options = {}) {
	const batchSize = clampBatchSize(options.batchSize ?? DEFAULT_BATCH_SIZE);
	const allowExtraContext = options.allowExtraContext === true;
	const existingIssues = Math.max(0, Math.floor(Number(options.existingIssuesCount) || 0));
	const bufferRatio = Number.isFinite(Number(options.bufferRatio)) ? Number(options.bufferRatio) : 0.3;
	const extraMultiplier = allowExtraContext ? 1.25 : 1.0;

	const batches = planBatches(questions, { batchSize, maxBatchChars: options.maxBatchChars });
	let estIn = 0;
	let estOut = 0;
	let processedSoFar = 0;
	const perBatch = [];

	for (const batch of batches) {
		const n = batch.rounds.length;
		const estIssues = Math.min(200, existingIssues + Math.ceil(processedSoFar / 4));
		// 目录按常规/紧凑混合估算，每条活跃问题约 40 token，超出 8000 字符转紧凑
		const catalogTokens = Math.min(2800, estIssues * 36);
		const recentTokens = processedSoFar > 0 ? Math.min(6, processedSoFar) * 65 : 0;
		const batchTextTokens = batch.rounds.reduce((sum, r) => sum + estimateTokens(r.text) + 8, 0);
		const rawIn = SYSTEM_PROMPT_EST_TOKENS + catalogTokens + recentTokens + batchTextTokens + (allowExtraContext ? 220 : 0);
		const estNewIssues = Math.max(1, Math.ceil(n / 4));
		const rawOut = 32 * n + 80 * estNewIssues;
		const batchIn = Math.ceil(rawIn * extraMultiplier);
		const batchOut = Math.ceil(rawOut * extraMultiplier);
		estIn += batchIn;
		estOut += batchOut;
		perBatch.push({ batchNo: batch.batchNo, rounds: n, estIn: batchIn, estOut: batchOut, estTotal: batchIn + batchOut });
		processedSoFar += n;
	}

	const estTokens = estIn + estOut;
	const maxSingleBatchCeiling = perBatch.reduce((max, b) => Math.max(max, batchTokenCeiling(b.estIn, b.estOut)), 0);
	const suggestLimit = estTokens > 0 ? Math.max(Math.ceil(estTokens * (1 + bufferRatio)), maxSingleBatchCeiling) : 0;
	const pIn = Number(options.pricePerMillionIn);
	const pOut = Number(options.pricePerMillionOut);
	const estCost =
		Number.isFinite(pIn) && pIn >= 0 && Number.isFinite(pOut) && pOut >= 0 && (pIn > 0 || pOut > 0)
			? Number(((estIn * pIn + estOut * pOut) / 1_000_000).toFixed(6))
			: null;

	return {
		rounds: questions.length,
		batchSize,
		batches: batches.length,
		estTokensIn: estIn,
		estTokensOut: estOut,
		estTokens,
		suggestLimit,
		estCost,
		perBatch,
	};
}

// ---------------------------------------------------------------- 内存工作树 WorkingTree

/**
 * 创建内存工作树；传入已有平铺树（{ issues, rounds }）时用于增量分析。
 * @param {{issues?:object[], rounds?:object[]}|null} [seed]
 */
export function createWorkingTree(seed = null) {
	const working = {
		nextIssueSeq: 1,
		issues: new Map(),
		rounds: new Map(),
		roundByQ: new Map(),
		recentOrder: [],
	};
	if (!seed) return working;

	const seedIssues = Array.isArray(seed.issues) ? seed.issues : [];
	let maxSeq = 0;
	for (const issue of seedIssues) {
		if (!issue?.id) continue;
		const match = /^I(\d+)$/.exec(String(issue.id));
		if (match) maxSeq = Math.max(maxSeq, Number(match[1]));
		working.issues.set(String(issue.id), {
			id: String(issue.id),
			parentId: issue.parentId ? String(issue.parentId) : null,
			mergedInto: issue.mergedInto ? String(issue.mergedInto) : null,
			title: String(issue.title ?? "").trim() || String(issue.id),
			goal: String(issue.goal ?? "").trim(),
			lastQ: Number.isFinite(Number(issue.lastQ)) ? Number(issue.lastQ) + 1 : 0,
			lastPreview: "",
		});
	}
	working.nextIssueSeq = maxSeq + 1;

	const seedRounds = (Array.isArray(seed.rounds) ? seed.rounds : []).slice().sort((a, b) => Number(a.qIndex) - Number(b.qIndex));
	for (const r of seedRounds) {
		if (!r?.key || !r?.issueId) continue;
		const qIndex = Number(r.qIndex);
		if (!Number.isInteger(qIndex) || qIndex < 0) continue;
		const q = qIndex + 1;
		const entry = {
			key: String(r.key),
			qIndex,
			q,
			issueId: String(r.issueId),
			label: String(r.label ?? ""),
			uncertain: Boolean(r.uncertain),
			reason: String(r.reason ?? ""),
		};
		working.rounds.set(entry.key, entry);
		working.roundByQ.set(q, entry.key);
		working.recentOrder.push(entry.key);
		const issue = working.issues.get(entry.issueId);
		if (issue && q >= issue.lastQ) {
			issue.lastQ = q;
			issue.lastPreview = compactOneLine(entry.label, 60);
		}
	}
	return working;
}

/** 深拷贝工作树，供单批试算隔离，校验失败不污染原状态。 */
export function cloneWorkingTree(working) {
	const copy = {
		nextIssueSeq: working.nextIssueSeq,
		issues: new Map(),
		rounds: new Map(),
		roundByQ: new Map(working.roundByQ),
		recentOrder: working.recentOrder.slice(),
	};
	for (const [id, issue] of working.issues) copy.issues.set(id, { ...issue });
	for (const [key, round] of working.rounds) copy.rounds.set(key, { ...round });
	return copy;
}

/** 穿透 mergedInto 链找到规范有效问题 ID；不存在或成环返回 null。 */
export function resolveCanonicalIssueId(working, issueId) {
	let cur = typeof issueId === "string" ? issueId.trim() : "";
	if (!cur) return null;
	const seen = new Set();
	while (cur) {
		if (seen.has(cur)) return null;
		seen.add(cur);
		const item = working.issues.get(cur);
		if (!item) return null;
		if (!item.mergedInto) return item.id;
		cur = item.mergedInto;
	}
	return null;
}

function isAncestorInWorking(working, possibleAncestorId, nodeId) {
	let cur = nodeId;
	const seen = new Set();
	while (cur) {
		if (cur === possibleAncestorId) return true;
		if (seen.has(cur)) return false;
		seen.add(cur);
		const item = working.issues.get(cur);
		cur = item?.parentId ? resolveCanonicalIssueId(working, item.parentId) : null;
	}
	return false;
}

function activeIssuesDfs(working) {
	const active = [...working.issues.values()].filter((item) => !item.mergedInto);
	const byParent = new Map();
	for (const item of active) {
		const pid = item.parentId && working.issues.get(item.parentId) && !working.issues.get(item.parentId).mergedInto ? item.parentId : null;
		if (!byParent.has(pid)) byParent.set(pid, []);
		byParent.get(pid).push(item);
	}
	for (const list of byParent.values()) list.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
	const ordered = [];
	const visited = new Set();
	const walk = (pid) => {
		for (const item of byParent.get(pid) ?? []) {
			if (visited.has(item.id)) continue;
			visited.add(item.id);
			ordered.push(item);
			walk(item.id);
		}
	};
	walk(null);
	for (const item of active) if (!visited.has(item.id)) ordered.push(item);
	return ordered;
}

/** 构建紧凑问题目录；超过 maxChars 自动切入紧凑模式（旧不活跃问题仅保留骨架）。 */
export function buildCatalog(working, options = {}) {
	const ordered = activeIssuesDfs(working);
	if (!ordered.length) return "（尚无已有问题，请按新提问创建）";
	const maxChars = Number(options.maxChars) || DEFAULT_CATALOG_CHARS;
	const currentQ = Number(options.currentQ) || 0;

	const fullLine = (item) => {
		const parentTag = item.parentId ? ` ⊂${item.parentId}` : "";
		const goalPart = item.goal ? ` | 目标: ${item.goal}` : "";
		const recentPart = item.lastQ > 0 && item.lastPreview ? ` | 最近: #${item.lastQ}「${item.lastPreview}」` : "";
		return `${item.id}${parentTag} ${item.title}${goalPart}${recentPart}`;
	};
	const compactLine = (item) => {
		const parentTag = item.parentId ? ` ⊂${item.parentId}` : "";
		return `${item.id}${parentTag} ${item.title}`;
	};

	const fullText = ordered.map(fullLine).join("\n");
	if (fullText.length <= maxChars) return fullText;

	// 紧凑模式：最近 80 轮内活跃的问题保留完整信息，更早问题保留树骨架
	const mixed = ordered
		.map((item) => (currentQ > 0 && currentQ - item.lastQ <= 80 ? fullLine(item) : compactLine(item)))
		.join("\n");
	if (mixed.length <= maxChars) return mixed;
	return ordered.map(compactLine).join("\n");
}

/** 构造单批 user prompt（纯文本，省 token，轮次统一 1-based #N）。 */
export function buildBatchPrompt(working, batch, options = {}) {
	const recentCount = Math.max(0, Math.floor(Number(options.recentCount ?? DEFAULT_RECENT_ROUNDS)));
	const rounds = Array.isArray(batch?.rounds) ? batch.rounds : [];
	const firstQ = rounds[0]?.q ?? 1;
	const lastQ = rounds[rounds.length - 1]?.q ?? firstQ;
	const catalog = buildCatalog(working, { currentQ: firstQ, maxChars: options.catalogChars ?? DEFAULT_CATALOG_CHARS });

	const sections = [`## 问题目录（当前全部有效问题）\n${catalog}`];

	if (recentCount > 0 && working.recentOrder.length > 0) {
		const recentKeys = working.recentOrder.slice(-recentCount);
		const lines = [];
		for (const key of recentKeys) {
			const r = working.rounds.get(key);
			if (!r) continue;
			const cid = resolveCanonicalIssueId(working, r.issueId) ?? r.issueId;
			const issue = working.issues.get(cid);
			const tag = issue ? `${cid} ${issue.title}` : cid;
			lines.push(`#${r.q} [${tag}] ${compactOneLine(r.label, 120)}`);
		}
		if (lines.length) {
			sections.push(`## 最近已归档轮次（只读参考，如发现边界误判可在 assign 中修正）\n${lines.join("\n")}`);
		}
	}

	const batchLines = rounds.map((r) => `#${r.q} ${r.text}`);
	const rangeText = firstQ === lastQ ? `#${firstQ}` : `#${firstQ} 到 #${lastQ}`;
	sections.push(`## 本批待归档轮次（共 ${rounds.length} 轮，${rangeText}；每轮必须输出一条 assign）\n${batchLines.join("\n")}`);

	if (options.allowExtraContext) {
		sections.push("提示：如遇到指代不明的短回复，最多可调用 2 次 read_round_context 查阅本会话上下文；完成判断后请调用 submit_problem_ops 提交。");
	} else {
		sections.push("请调用 submit_problem_ops 提交本批变更；若无法调用工具，请直接输出合法的 JSON 对象。");
	}
	return sections.join("\n\n");
}

// ---------------------------------------------------------------- 四级容错解析与字段归一化

function parseRoundNumber(value) {
	if (typeof value === "number" && Number.isInteger(value) && value >= 1) return value;
	if (typeof value === "string") {
		const match = /^\s*[#qQ]?(\d+)\s*$/.exec(value);
		if (match) {
			const num = Number(match[1]);
			if (Number.isInteger(num) && num >= 1) return num;
		}
	}
	return null;
}

function cleanStr(value, max) {
	if (typeof value !== "string") return "";
	return value.replace(/\s+/g, " ").trim().slice(0, max);
}

/** 归一化单条操作：兼容模型常见字段别名（parent_id / issue_id / round / reason / source / target）。 */
export function normalizeRawOp(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const rawOp = String(raw.op ?? raw.action ?? raw.type ?? "").trim().toLowerCase();
	const opMap = {
		create: "create",
		new: "create",
		add: "create",
		assign: "assign",
		set_assignment: "assign",
		link: "assign",
		update: "update",
		rename: "update",
		edit: "update",
		move: "move",
		reparent: "move",
		merge: "merge",
	};
	const op = opMap[rawOp];
	if (!op) return null;

	if (op === "create") {
		const id = cleanStr(raw.id ?? raw.temp_id ?? raw.tempId ?? "", 40);
		const title = cleanStr(raw.title ?? raw.name ?? "", 40);
		const goal = cleanStr(raw.goal ?? raw.description ?? "", 80);
		const parentRaw = raw.parent !== undefined ? raw.parent : raw.parent_id !== undefined ? raw.parent_id : raw.parentId;
		const parent = parentRaw === null || parentRaw === undefined || parentRaw === "" ? null : cleanStr(String(parentRaw), 40);
		return { op, id, title, goal, parent };
	}
	if (op === "assign") {
		const q = parseRoundNumber(raw.q ?? raw.round ?? raw.question_id ?? raw.questionId ?? raw.turn);
		let issue = raw.issue ?? raw.issue_id ?? raw.issueId;
		if (!issue && Array.isArray(raw.issue_ids) && raw.issue_ids.length) issue = raw.issue_ids[0];
		const issueId = cleanStr(typeof issue === "string" ? issue : "", 40);
		const uncertain = raw.uncertain === true;
		const why = cleanStr(raw.why ?? raw.reason ?? "", 160);
		return { op, q, issue: issueId, uncertain, why };
	}
	if (op === "update") {
		const issue = cleanStr(raw.issue ?? raw.issue_id ?? raw.issueId ?? raw.id ?? "", 40);
		const title = raw.title !== undefined || raw.name !== undefined ? cleanStr(raw.title ?? raw.name ?? "", 40) : undefined;
		const goal = raw.goal !== undefined || raw.description !== undefined ? cleanStr(raw.goal ?? raw.description ?? "", 80) : undefined;
		return { op, issue, title, goal };
	}
	if (op === "move") {
		const issue = cleanStr(raw.issue ?? raw.issue_id ?? raw.issueId ?? raw.id ?? "", 40);
		const parentRaw = raw.parent !== undefined ? raw.parent : raw.parent_id !== undefined ? raw.parent_id : raw.parentId;
		const parent = parentRaw === null || parentRaw === undefined || parentRaw === "" ? null : cleanStr(String(parentRaw), 40);
		return { op, issue, parent };
	}
	if (op === "merge") {
		const from = cleanStr(raw.from ?? raw.source ?? raw.source_issue_id ?? raw.sourceId ?? "", 40);
		const into = cleanStr(raw.into ?? raw.target ?? raw.target_issue_id ?? raw.targetId ?? "", 40);
		return { op, from, into };
	}
	return null;
}

/** 清理末尾多余逗号（只在字符串字面量之外操作）。 */
function stripTrailingCommas(text) {
	let out = "";
	let inStr = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inStr) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inStr = false;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			out += ch;
			continue;
		}
		if (ch === ",") {
			let j = i + 1;
			while (j < text.length && /\s/.test(text[j])) j++;
			if (text[j] === "}" || text[j] === "]") continue;
		}
		out += ch;
	}
	return out;
}

/** 从带杂讯的文本中提取第一个平衡的 JSON 对象或数组切片。 */
function extractBalancedJson(text) {
	for (let start = 0; start < text.length; start++) {
		const open = text[start];
		if (open !== "{" && open !== "[") continue;
		const close = open === "{" ? "}" : "]";
		let depth = 0;
		let inStr = false;
		let escaped = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i];
			if (inStr) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') {
				inStr = true;
				continue;
			}
			if (ch === open) depth++;
			else if (ch === close) {
				depth--;
				if (depth === 0) return text.slice(start, i + 1);
			}
		}
	}
	return null;
}

/** 第 2 级截断挽救：JSON 写到一半被截断时，从 ops 数组抢救已完整闭合的单个 op 对象。 */
function salvageTruncatedOps(text) {
	const anchor = /"ops"\s*:\s*\[/.exec(text);
	const startIdx = anchor ? anchor.index + anchor[0].length : text.indexOf("[");
	if (startIdx < 0) return [];
	const salvaged = [];
	let i = startIdx;
	while (i < text.length) {
		while (i < text.length && text[i] !== "{") i++;
		if (i >= text.length) break;
		let depth = 0;
		let inStr = false;
		let escaped = false;
		let end = -1;
		for (let j = i; j < text.length; j++) {
			const ch = text[j];
			if (inStr) {
				if (escaped) escaped = false;
				else if (ch === "\\") escaped = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') {
				inStr = true;
				continue;
			}
			if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) {
					end = j;
					break;
				}
			}
		}
		if (end < 0) break;
		const chunk = text.slice(i, end + 1);
		try {
			const parsed = JSON.parse(stripTrailingCommas(chunk));
			if (parsed && typeof parsed === "object") salvaged.push(parsed);
		} catch {
			/* 跳过损坏片段 */
		}
		i = end + 1;
	}
	return salvaged;
}

function tryParseJsonCandidate(candidate) {
	try {
		return JSON.parse(candidate);
	} catch {
		try {
			return JSON.parse(stripTrailingCommas(candidate));
		} catch {
			return null;
		}
	}
}

/**
 * 统一解析工具回传数组或纯文本模型输出。
 * @param {string|object|Array} raw
 * @returns {{ok:boolean, ops:object[], salvaged:boolean, warnings:string[], error?:string}}
 */
export function parseModelResponse(raw) {
	const warnings = [];
	let rawOps = null;
	let salvaged = false;

	if (Array.isArray(raw)) {
		rawOps = raw;
	} else if (raw && typeof raw === "object" && Array.isArray(raw.ops)) {
		rawOps = raw.ops;
	} else if (typeof raw === "string") {
		// 1. 剥离 <think>…</think> 思考块与 Markdown 代码围栏
		let cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
		const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(cleaned);
		if (fenceMatch) cleaned = fenceMatch[1].trim();

		let parsed = tryParseJsonCandidate(cleaned);
		if (!parsed) {
			const balanced = extractBalancedJson(cleaned);
			if (balanced) parsed = tryParseJsonCandidate(balanced);
		}
		if (Array.isArray(parsed)) {
			rawOps = parsed;
		} else if (parsed && typeof parsed === "object" && Array.isArray(parsed.ops)) {
			rawOps = parsed.ops;
		} else {
			// 2. 尝试截断前缀挽救
			const rescued = salvageTruncatedOps(cleaned);
			if (rescued.length) {
				rawOps = rescued;
				salvaged = true;
				warnings.push(`输出疑似截断，已挽救 ${rescued.length} 条完整操作`);
			}
		}
	}

	if (!Array.isArray(rawOps)) {
		return { ok: false, ops: [], salvaged: false, warnings, error: "响应中未能解析出合法的 ops 数组" };
	}

	const ops = [];
	for (let i = 0; i < rawOps.length; i++) {
		const norm = normalizeRawOp(rawOps[i]);
		if (norm) ops.push(norm);
		else warnings.push(`忽略第 ${i + 1} 条无法识别的操作`);
	}
	return { ok: true, ops, salvaged, warnings };
}

// ---------------------------------------------------------------- 逐条业务校验与应用

function refreshIssuePreviews(working) {
	for (const issue of working.issues.values()) {
		issue.lastQ = 0;
		issue.lastPreview = "";
	}
	for (const r of working.rounds.values()) {
		const cid = resolveCanonicalIssueId(working, r.issueId);
		if (!cid) continue;
		const issue = working.issues.get(cid);
		if (issue && r.q >= issue.lastQ) {
			issue.lastQ = r.q;
			issue.lastPreview = compactOneLine(r.label, 60);
		}
	}
}

/**
 * 在工作树副本上按顺序执行并校验本批操作（绝不直接弄脏调用方原状态）。
 * @param {object} working
 * @param {{batchNo:number, rounds:Array<{key:string,qIndex:number,q:number,label:string}>}} batch
 * @param {object[]} ops
 * @param {{recentCount?:number, applyFallback?:boolean}} [options]
 */
export function validateAndApplyOps(working, batch, ops, options = {}) {
	const next = cloneWorkingTree(working);
	const recentCount = Math.max(0, Math.floor(Number(options.recentCount ?? DEFAULT_RECENT_ROUNDS)));
	const batchRounds = Array.isArray(batch?.rounds) ? batch.rounds : [];
	const batchByQ = new Map(batchRounds.map((r) => [r.q, r]));
	const recentKeys = new Set(next.recentOrder.slice(-recentCount));
	const recentByQ = new Map();
	for (const key of recentKeys) {
		const r = next.rounds.get(key);
		if (r) recentByQ.set(r.q, r);
	}

	const tempToReal = new Map();
	const warnings = [];
	const applied = [];
	const assignedBatchQs = new Set();

	const resolveRef = (ref) => {
		if (ref === null || ref === undefined || ref === "") return null;
		const key = String(ref).trim();
		const mapped = tempToReal.has(key) ? tempToReal.get(key) : key;
		return resolveCanonicalIssueId(next, mapped);
	};

	for (const op of Array.isArray(ops) ? ops : []) {
		if (op.op === "create") {
			if (!op.id || tempToReal.has(op.id) || next.issues.has(op.id)) {
				warnings.push(`create 临时 ID 非法或重复：${op.id || "(空)"}`);
				continue;
			}
			if (!op.title) {
				warnings.push(`create(${op.id}) 缺少标题，已忽略`);
				continue;
			}
			let parentId = null;
			if (op.parent !== null) {
				parentId = resolveRef(op.parent);
				if (!parentId) {
					warnings.push(`create(${op.id}) 父问题不存在（${op.parent}），改为根问题`);
				}
			}
			const realId = `I${next.nextIssueSeq++}`;
			tempToReal.set(op.id, realId);
			next.issues.set(realId, {
				id: realId,
				parentId,
				mergedInto: null,
				title: op.title,
				goal: op.goal || "",
				lastQ: 0,
				lastPreview: "",
			});
			applied.push({ op: "create", id: realId, tempId: op.id, parentId, title: op.title });
			continue;
		}

		if (op.op === "assign") {
			if (!Number.isInteger(op.q)) {
				warnings.push("assign 缺少有效轮次号 q，已忽略");
				continue;
			}
			const targetIssue = resolveRef(op.issue);
			if (!targetIssue) {
				warnings.push(`assign(#${op.q}) 目标问题不存在：${op.issue || "(空)"}`);
				continue;
			}
			const batchRound = batchByQ.get(op.q);
			if (batchRound) {
				const existed = next.rounds.has(batchRound.key);
				next.rounds.set(batchRound.key, {
					key: batchRound.key,
					qIndex: batchRound.qIndex,
					q: batchRound.q,
					issueId: targetIssue,
					label: batchRound.label,
					uncertain: op.uncertain === true,
					reason: op.why || "",
				});
				next.roundByQ.set(batchRound.q, batchRound.key);
				if (!existed) next.recentOrder.push(batchRound.key);
				assignedBatchQs.add(batchRound.q);
				applied.push({ op: "assign", q: batchRound.q, issue: targetIssue, uncertain: op.uncertain === true });
				continue;
			}
			const recentRound = recentByQ.get(op.q);
			if (recentRound) {
				recentRound.issueId = targetIssue;
				recentRound.uncertain = op.uncertain === true;
				if (op.why) recentRound.reason = op.why;
				applied.push({ op: "assign", q: recentRound.q, issue: targetIssue, retroactive: true });
				continue;
			}
			warnings.push(`assign(#${op.q}) 不在本批或最近参考轮次内，已忽略`);
			continue;
		}

		if (op.op === "update") {
			const targetId = resolveRef(op.issue);
			if (!targetId) {
				warnings.push(`update 目标问题不存在：${op.issue || "(空)"}`);
				continue;
			}
			const item = next.issues.get(targetId);
			if (op.title) item.title = op.title;
			if (op.goal) item.goal = op.goal;
			applied.push({ op: "update", issue: targetId });
			continue;
		}

		if (op.op === "move") {
			const targetId = resolveRef(op.issue);
			if (!targetId) {
				warnings.push(`move 目标问题不存在：${op.issue || "(空)"}`);
				continue;
			}
			let parentId = null;
			if (op.parent !== null) {
				parentId = resolveRef(op.parent);
				if (!parentId) {
					warnings.push(`move(${targetId}) 目标父问题不存在：${op.parent}`);
					continue;
				}
				if (parentId === targetId || isAncestorInWorking(next, targetId, parentId)) {
					warnings.push(`move(${targetId} → ${parentId}) 会产生环路，已拒绝`);
					continue;
				}
			}
			next.issues.get(targetId).parentId = parentId;
			applied.push({ op: "move", issue: targetId, parentId });
			continue;
		}

		if (op.op === "merge") {
			const fromId = resolveRef(op.from);
			const intoId = resolveRef(op.into);
			if (!fromId || !intoId) {
				warnings.push(`merge 问题不存在：${op.from} → ${op.into}`);
				continue;
			}
			if (fromId === intoId) continue;
			if (isAncestorInWorking(next, fromId, intoId)) {
				warnings.push(`merge(${fromId} → ${intoId}) 目标是源问题的后代，已拒绝`);
				continue;
			}
			// 1. 迁移所有轮次归属
			for (const r of next.rounds.values()) {
				if (resolveCanonicalIssueId(next, r.issueId) === fromId) r.issueId = intoId;
			}
			// 2. 重挂子问题到 into
			for (const item of next.issues.values()) {
				if (!item.mergedInto && item.id !== intoId && item.parentId === fromId) {
					item.parentId = intoId;
				}
			}
			// 3. 标记源节点已合并（保留作后续批次 alias 转发）
			const src = next.issues.get(fromId);
			src.mergedInto = intoId;
			src.parentId = null;
			applied.push({ op: "merge", from: fromId, into: intoId });
		}
	}

	const missingQs = batchRounds.filter((r) => !assignedBatchQs.has(r.q)).map((r) => r.q);
	const coverageRatio = batchRounds.length ? assignedBatchQs.size / batchRounds.length : 1;
	let fallbackCount = 0;

	if (options.applyFallback !== false && missingQs.length > 0) {
		fallbackCount = applyMissingRoundFallbacks(next, batchRounds, assignedBatchQs, warnings);
	}

	// 保持 recentOrder 按 qIndex 严格升序
	next.recentOrder.sort((a, b) => (next.rounds.get(a)?.qIndex ?? 0) - (next.rounds.get(b)?.qIndex ?? 0));
	refreshIssuePreviews(next);

	return {
		working: next,
		applied,
		warnings,
		coverageRatio,
		missingQs,
		fallbackCount,
	};
}

function applyMissingRoundFallbacks(working, batchRounds, assignedBatchQs, warnings) {
	let count = 0;
	for (const r of batchRounds) {
		if (assignedBatchQs.has(r.q)) continue;
		// 找最近一轮已有归属的问题
		let fallbackIssue = null;
		for (let prevQ = r.q - 1; prevQ >= 1; prevQ--) {
			const prevKey = working.roundByQ.get(prevQ);
			if (!prevKey) continue;
			const prevRound = working.rounds.get(prevKey);
			const cid = prevRound ? resolveCanonicalIssueId(working, prevRound.issueId) : null;
			if (cid) {
				fallbackIssue = cid;
				break;
			}
		}
		if (!fallbackIssue) {
			// 会话首轮且模型完全未建问题：用首轮摘要兜底建 I1
			const realId = `I${working.nextIssueSeq++}`;
			working.issues.set(realId, {
				id: realId,
				parentId: null,
				mergedInto: null,
				title: compactOneLine(r.label, 20) || `问题 ${realId}`,
				goal: "",
				lastQ: r.q,
				lastPreview: compactOneLine(r.label, 60),
			});
			fallbackIssue = realId;
		}
		const existed = working.rounds.has(r.key);
		working.rounds.set(r.key, {
			key: r.key,
			qIndex: r.qIndex,
			q: r.q,
			issueId: fallbackIssue,
			label: r.label,
			uncertain: true,
			reason: "模型未归属，暂沿用上一轮",
		});
		working.roundByQ.set(r.q, r.key);
		if (!existed) working.recentOrder.push(r.key);
		warnings.push(`第 ${r.q} 轮未被模型归属，已兜底归入 ${fallbackIssue}（待确认）`);
		count++;
	}
	return count;
}

/** 跳过失败批次时：整批按兜底策略归属到上一轮问题并标记待确认。 */
export function applyFallbackForBatch(working, batch) {
	return validateAndApplyOps(working, batch, [], { applyFallback: true });
}

// ---------------------------------------------------------------- 确定性收尾与层级视图构建

/**
 * 全部批次完成后确定性收尾（零模型调用）：
 *   1. 穿透 mergedInto，清除已合并节点；
 *   2. 环路兜底断开；
 *   3. 剪除子树内无任何轮次的空问题；
 *   4. 自底向上计算 firstQ / lastQ，按出现顺序稳定排序。
 */
export function finalizeWorkingTree(working) {
	const rounds = [];
	for (const r of working.rounds.values()) {
		const cid = resolveCanonicalIssueId(working, r.issueId);
		if (!cid) continue;
		rounds.push({
			key: r.key,
			qIndex: r.qIndex,
			issueId: cid,
			label: r.label,
			uncertain: Boolean(r.uncertain),
			reason: r.reason || "",
		});
	}
	rounds.sort((a, b) => a.qIndex - b.qIndex || a.key.localeCompare(b.key));

	// 收集未合并问题，并穿透 parentId
	const issueMap = new Map();
	for (const item of working.issues.values()) {
		if (item.mergedInto) continue;
		let parentId = item.parentId ? resolveCanonicalIssueId(working, item.parentId) : null;
		if (parentId === item.id) parentId = null;
		issueMap.set(item.id, {
			id: item.id,
			parentId,
			title: item.title,
			goal: item.goal || "",
			firstQ: Infinity,
			lastQ: -1,
		});
	}

	// 环路兜底：遇到环时在最晚节点处断开为根
	for (const item of issueMap.values()) {
		const seen = new Set([item.id]);
		let cur = item.parentId;
		while (cur) {
			if (seen.has(cur) || !issueMap.has(cur)) {
				item.parentId = null;
				break;
			}
			seen.add(cur);
			cur = issueMap.get(cur).parentId;
		}
	}

	// 统计每问题的直接轮次范围，并向上传播给祖先（从而识别非空子树）
	const directCount = new Map();
	for (const r of rounds) {
		const item = issueMap.get(r.issueId);
		if (!item) continue;
		directCount.set(item.id, (directCount.get(item.id) ?? 0) + 1);
		let cur = item;
		const seen = new Set();
		while (cur && !seen.has(cur.id)) {
			seen.add(cur.id);
			if (r.qIndex < cur.firstQ) cur.firstQ = r.qIndex;
			if (r.qIndex > cur.lastQ) cur.lastQ = r.qIndex;
			cur = cur.parentId ? issueMap.get(cur.parentId) : null;
		}
	}

	// 剪除子树内没有任何轮次的空问题
	const kept = [...issueMap.values()]
		.filter((item) => Number.isFinite(item.firstQ) && item.lastQ >= 0)
		.map((item) => ({
			id: item.id,
			parentId: item.parentId && Number.isFinite(issueMap.get(item.parentId)?.firstQ) ? item.parentId : null,
			title: item.title,
			goal: item.goal,
			firstQ: item.firstQ,
			lastQ: item.lastQ,
		}));

	kept.sort((a, b) => a.firstQ - b.firstQ || a.id.localeCompare(b.id, undefined, { numeric: true }));

	const lastKey = rounds.length ? rounds[rounds.length - 1].key : null;
	const uncertainCount = rounds.filter((r) => r.uncertain).length;
	return { issues: kept, rounds, lastKey, uncertainCount };
}

/**
 * 把平铺的问题树 { issues, rounds } 组装成按根问题分组的层级 trees[]，直接供前端主题图渲染。
 * 每个根问题对应一条泳道，其 issues[] 已按 DFS 前序（同级按 firstQ）排好并带 depth。
 */
export function buildHierarchicalTrees(flatTree) {
	const rawIssues = Array.isArray(flatTree?.issues) ? flatTree.issues : [];
	const rawRounds = Array.isArray(flatTree?.rounds) ? flatTree.rounds : [];
	if (!rawIssues.length) return [];

	const issueById = new Map();
	for (const item of rawIssues) {
		if (!item?.id) continue;
		issueById.set(item.id, {
			id: item.id,
			parentId: item.parentId ?? null,
			title: item.title ?? item.id,
			goal: item.goal ?? "",
			firstQ: Number.isFinite(Number(item.firstQ)) ? Number(item.firstQ) : Infinity,
			lastQ: Number.isFinite(Number(item.lastQ)) ? Number(item.lastQ) : -1,
			...(item.manual ? { manual: true } : {}),
		});
	}

	// 重算子树 firstQ / lastQ，保证覆写后排序依然准确
	for (const item of issueById.values()) {
		item.firstQ = Infinity;
		item.lastQ = -1;
	}
	const roundsByIssue = new Map();
	for (const r of rawRounds) {
		if (!r?.key || !issueById.has(r.issueId)) continue;
		if (!roundsByIssue.has(r.issueId)) roundsByIssue.set(r.issueId, []);
		roundsByIssue.get(r.issueId).push(r);
		let cur = issueById.get(r.issueId);
		const seen = new Set();
		while (cur && !seen.has(cur.id)) {
			seen.add(cur.id);
			if (r.qIndex < cur.firstQ) cur.firstQ = r.qIndex;
			if (r.qIndex > cur.lastQ) cur.lastQ = r.qIndex;
			cur = cur.parentId ? issueById.get(cur.parentId) : null;
		}
	}

	const childrenOf = new Map();
	const roots = [];
	for (const item of issueById.values()) {
		if (!Number.isFinite(item.firstQ) || item.lastQ < 0) continue;
		const pid = item.parentId && issueById.has(item.parentId) ? item.parentId : null;
		item.parentId = pid;
		if (pid === null) roots.push(item);
		else {
			if (!childrenOf.has(pid)) childrenOf.set(pid, []);
			childrenOf.get(pid).push(item);
		}
	}

	const cmp = (a, b) => a.firstQ - b.firstQ || a.id.localeCompare(b.id, undefined, { numeric: true });
	roots.sort(cmp);
	for (const list of childrenOf.values()) list.sort(cmp);

	const trees = [];
	for (const root of roots) {
		const subIssues = [];
		const subRounds = [];
		const visited = new Set();
		const walk = (item, depth) => {
			if (visited.has(item.id)) return;
			visited.add(item.id);
			subIssues.push({
				id: item.id,
				parentId: item.parentId,
				title: item.title,
				goal: item.goal,
				depth,
				firstQ: item.firstQ,
				lastQ: item.lastQ,
				...(item.manual ? { manual: true } : {}),
			});
			for (const r of roundsByIssue.get(item.id) ?? []) subRounds.push(r);
			for (const child of childrenOf.get(item.id) ?? []) walk(child, depth + 1);
		};
		walk(root, 0);
		subRounds.sort((a, b) => a.qIndex - b.qIndex || a.key.localeCompare(b.key));
		if (!subRounds.length) continue;
		trees.push({
			id: root.id,
			title: root.title,
			goal: root.goal,
			firstQ: root.firstQ,
			lastQ: root.lastQ,
			...(root.manual ? { manual: true } : {}),
			issues: subIssues,
			rounds: subRounds,
		});
	}
	return trees;
}
