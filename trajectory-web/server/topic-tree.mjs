/**
 * topic-tree.mjs — 把同一会话的轮次按主题切成多棵树（纯函数，无 IO）。
 *
 * 节点 = 一轮用户提问（question.index >= 0）。每条树内：根节点是最早的相关提问，
 * 后续轮次要么链式挂在上一节点下（chain），要么挂到更相关的旧节点下（branch）；
 * 与所有已有点都不相关时新开一棵树。
 *
 * 只用规则（词集 Jaccard + 工具族重合），不调用模型：足够快、可复现、可单测。
 * 后续若接模型，只应仲裁灰区边界，不改这里的确定性接口。
 */

export const TOPIC_TREE_VERSION = "rules-v2";

/** 阈值：可调，但必须与版本号一起记录，避免旧结果混算。 */
export const DEFAULT_THRESHOLDS = Object.freeze({
	/** 低于它 → 新开一棵树 */
	newTree: 0.1,
	/** 比“挂到上一节点”高出这么多，才认为该挂到更早的相关节点（分支） */
	branchMargin: 0.08,
	/** 濒临阈值时记录为灰区（供未来模型仲裁，不影响本次结果） */
	grayBand: 0.04,
});

const CJK = /[\u3400-\u9fff]+/g;

const LATIN = /[a-z0-9][a-z0-9_.-]{2,}/gi;
const STOP = new Set(["the", "and", "for", "with", "this", "that", "from", "you", "你的", "我的", "我们", "可以", "这个", "那个", "一下", "问题", "然后", "就是"]);
/** 明显的“接着说”，不新开树：直接挂到上一节点。 */
const CONTINUATION = new Set(["继续", "接着", "然后呢", "继续吧", "go on", "continue", "好", "好的", "可以", "行", "嗯", "ok", "yes", "对", "是的"]);

function isContinuation(question) {
	const text = String(question?.summary ?? "").trim().toLowerCase();
	if (!text) return true;
	if (CONTINUATION.has(text)) return true;
	return text.length <= 3 && CONTINUATION.has(text.replace(/[。！？!?，,.]/g, ""));
}

/** 轮次节点键：优先 user 事件 id（稳定），缺失时退回 index。 */
export function questionNodeKey(question) {
	const user = (question?.events ?? []).find((event) => event?.kind === "user" && typeof event.id === "string" && event.id);
	return user?.id ?? `q${question?.index ?? "?"}`;
}

function textTokens(text) {
	const tokens = new Set();
	const source = String(text ?? "").toLowerCase();
	for (const match of source.matchAll(LATIN)) {
		const word = match[0];
		if (!STOP.has(word)) tokens.add(word);
	}
	for (const match of source.matchAll(CJK)) {
		const run = match[0];
		for (let i = 0; i < run.length - 1; i++) {
			const bigram = run.slice(i, i + 2);
			if (!STOP.has(bigram)) tokens.add(bigram);
		}
		if (run.length === 1) tokens.add(run);
	}
	return tokens;
}

function toolTokens(question) {
	const tools = new Set();
	for (const event of question?.events ?? []) {
		if (event?.kind === "tool" && event.tool?.name) tools.add(`tool:${event.tool.name}`);
		else if (event?.kind === "bash") tools.add("tool:bash");
	}
	return tools;
}

function jaccard(a, b) {
	if (!a.size || !b.size) return 0;
	let shared = 0;
	for (const item of a) if (b.has(item)) shared++;
	return shared / (a.size + b.size - shared);
}

/** 轮次特征（导出便于测试与未来模型特征复用）。 */
export function questionFeatures(question) {
	return { text: textTokens(question?.summary ?? ""), tools: toolTokens(question) };
}

function similarity(a, b) {
	const text = jaccard(a.text, b.text);
	const tools = jaccard(a.tools, b.tools);
	// 有工具重合时给一点加成：同一条命令链通常同主题
	return 0.78 * text + 0.22 * tools;
}

function titleOf(question) {
	const text = String(question?.summary ?? "").replace(/\s+/g, " ").trim();
	if (!text) return `轮次 ${question?.index ?? "?"}`;
	return text.length > 22 ? `${text.slice(0, 22)}…` : text;
}

/**
 * 切分主函数。
 * @param {Array<{index:number, summary?:string, events?:object[]}>} questions 投影的 questions
 * @param {{thresholds?: Partial<typeof DEFAULT_THRESHOLDS>}} [options]
 * @returns {{version:string, trees:Array<object>, gray:Array<object>}}
 */
export function splitTopicTrees(questions, options = {}) {
	const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds ?? {}) };
	const rounds = (Array.isArray(questions) ? questions : []).filter((q) => Number(q?.index) >= 0);
	const trees = [];
	const gray = [];
	/** 已落位的节点：key → { tree, node, features } */
	const placed = new Map();
	/** 每棵树的「主线尾」：chain 接主线尾，分支不占主线（主线＝前后依赖的时间线）。 */
	const spineTail = new Map();
	let last = null;

	for (const question of rounds) {
		const key = questionNodeKey(question);
		const features = questionFeatures(question);
		const node = { key, qIndex: question.index, parent: null, kind: "root", label: titleOf(question), score: 0 };

		let best = null;
		let bestScore = 0;
		for (const [candidateKey, candidate] of placed) {
			const score = similarity(features, candidate.features);
			if (score > bestScore) {
				bestScore = score;
				best = { key: candidateKey, ...candidate };
			}
		}
		const prevScore = last ? similarity(features, last.features) : 0;

		// 纯“继续”类短句：沿用上一节点，避免碎树
		if (last && isContinuation(question) && !features.tools.size) {
			const parent = placed.get(last.key);
			const tree = parent.tree;
			const tail = spineTail.get(tree.id);
			node.parent = tail ? tail.key : last.key;
			node.kind = "chain";
			node.score = 1;
			tree.nodes.push(node);
			placed.set(key, { tree, node, features });
			spineTail.set(tree.id, { key, features });
			last = { tree, key, features };
			continue;
		}

		if (!best || bestScore < thresholds.newTree) {
			// 独立主题：新树
			const tree = {
				id: `tree-${trees.length + 1}`,
				title: titleOf(question),
				rootKey: key,
				nodes: [node],
			};
			trees.push(tree);
			node.kind = "root";
			node.score = bestScore;
			placed.set(key, { tree, node, features });
			spineTail.set(tree.id, { key, features });
			last = { tree, key, features };
			continue;
		}

		const branch = bestScore >= prevScore + thresholds.branchMargin && best.key !== spineTail.get(best.tree.id)?.key;
		const tree = best.tree;
		// 分支挂到更相关的旧节点；否则接主线尾（主线按时间前后依赖）
		node.parent = branch ? best.key : spineTail.get(tree.id)?.key ?? best.key;
		node.kind = branch ? "branch" : "chain";
		node.score = bestScore;
		tree.nodes.push(node);
		placed.set(key, { tree, node, features });
		if (!branch) spineTail.set(tree.id, { key, features });
		last = { tree, key, features };

		const distance = Math.abs(bestScore - thresholds.newTree);
		if (distance <= thresholds.grayBand) {
			gray.push({ key, qIndex: question.index, score: bestScore, parent: node.parent, kind: node.kind });
		}
	}

	trees.forEach((tree, index) => {
		tree.orderIndex = index;
	});

	return { version: TOPIC_TREE_VERSION, trees, gray };
}
