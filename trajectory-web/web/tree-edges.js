/**
 * tree-edges.js — 问题树主题图的纯布局与交互判定函数（浏览器与单测共用）。
 *
 * 直接基于问题树结构（root issue + sub-issues + rounds）推导泳道、配色、连线与点击范围，
 * 零中间转换、零启发式分支猜测。
 */

export const TREE_STEP = 16; // 每轮横向像素（可被 layoutProblemTree 的 step 覆盖）
export const TREE_LANE_H = 26; // 每层垂直间距

/**
 * 主题总览的每轮间距：
 *   - 固定模式：至少 24px（设置里滑块的最小值）；
 *   - 自动模式：按可用宽度收缩到刚好铺满，保证画布不超宽（不出现横向滚动条）。
 */
export function treeTickStep(availableWidth, maxQ, fixedStep = 0) {
	if (Number(fixedStep) > 0) return Math.max(24, Math.round(Number(fixedStep)));
	return Math.max(1, Math.floor((Math.max(0, Number(availableWidth) || 0) - 28) / Math.max(1, Number(maxQ) + 1)));
}
export const BRANCH_COLORS = ["#2f7ae5", "#e08a00", "#8b5cf6", "#0ea5a4", "#d946ef", "#dc2626", "#65a30d", "#0891b2"];

/**
 * 边的类型（保留兼容导出）：
 *   branch — 跨层（父问题垂直下到子问题层）
 *   trunk  — 同层相邻（同一问题内的时间顺延）
 *   skip   — 同层跨节点
 */
export function classifyTreeEdge({ y1, y2, parentIndex = null, nodeIndex = null }) {
	if (y1 !== y2) return "branch";
	if (Number.isFinite(parentIndex) && Number.isFinite(nodeIndex) && nodeIndex === parentIndex + 1) return "trunk";
	return "skip";
}

/**
 * 点节点的动作：
 *   toggle       — 有下游节点（同问题后续轮次或挂在此轮的子问题）：收起/展开
 *   enter-branch — 子问题末节点：只看该子问题（含其后代子问题与分叉上下文）
 *   enter-tree   — 根问题末节点：看整棵根问题
 * @param {{children?: number|string, kind?: string, isBranch?: boolean}} node
 */
export function treeNodeClickAction(node) {
	if (Number(node?.children ?? 0) > 0) return "toggle";
	if (node?.isBranch === true || node?.kind === "branch") return "enter-branch";
	return "enter-tree";
}

/**
 * 计算一棵根问题（一条泳道）的完整布局：
 *   - Lane 0：根问题直接轮次（中性主线色）；若根无直接轮次，绘制 guideRail 虚线导轨；
 *   - Lane 1..k：每个子问题按 DFS 顺序独占一层，一级子问题分配 BRANCH_COLORS，深层继承所属一级分支色；
 *   - 同问题轮次水平实线相连；子问题首轮从祖先最近更早轮次直角折线下接（无更早轮次则垂直下接）。
 *
 * @param {{id:string, title?:string, issues?:object[], rounds?:object[]}} tree
 */
export function layoutProblemTree(tree, options = {}) {
	const step = Math.max(8, Math.floor(Number(options.step) || TREE_STEP));
	const globalMaxQ = Math.max(0, Math.floor(Number(options.maxQ) || 0));
	const rawIssues = Array.isArray(tree?.issues) ? tree.issues : [];
	const rawRounds = Array.isArray(tree?.rounds) ? tree.rounds : [];
	const rootId = tree?.id ?? rawIssues[0]?.id ?? "";

	const issueById = new Map();
	const childrenIssues = new Map();
	for (const issue of rawIssues) {
		if (!issue?.id) continue;
		issueById.set(issue.id, issue);
		if (issue.parentId && issue.id !== rootId) {
			if (!childrenIssues.has(issue.parentId)) childrenIssues.set(issue.parentId, []);
			childrenIssues.get(issue.parentId).push(issue);
		}
	}

	// 同级子问题按最早轮次排序，DFS 排定层号
	const cmpIssue = (a, b) => (Number(a.firstQ) || 0) - (Number(b.firstQ) || 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
	for (const list of childrenIssues.values()) list.sort(cmpIssue);

	const orderedIssues = [];
	const laneOfIssue = new Map();
	const colorOfIssue = new Map();
	const branchRootOfIssue = new Map(); // 子问题所属的一级分支（用于统一配色）
	const descendantsOfIssue = new Map(); // issueId -> Set<自身与所有后代 issueId>
	let colorIdx = 0;

	const walk = (issue, topBranchId, color) => {
		if (!issue || laneOfIssue.has(issue.id)) return;
		const lane = orderedIssues.length;
		orderedIssues.push(issue);
		laneOfIssue.set(issue.id, lane);
		colorOfIssue.set(issue.id, color);
		branchRootOfIssue.set(issue.id, topBranchId);
		const desc = new Set([issue.id]);
		descendantsOfIssue.set(issue.id, desc);

		for (const child of childrenIssues.get(issue.id) ?? []) {
			const childTop = issue.id === rootId ? child.id : topBranchId;
			const childColor = issue.id === rootId ? BRANCH_COLORS[colorIdx++ % BRANCH_COLORS.length] : color;
			walk(child, childTop, childColor);
			for (const d of descendantsOfIssue.get(child.id) ?? []) desc.add(d);
		}
	};

	const rootIssue = issueById.get(rootId) ?? rawIssues[0] ?? null;
	if (rootIssue) walk(rootIssue, null, null);
	for (const issue of rawIssues) {
		if (!laneOfIssue.has(issue.id)) walk(issue, issue.id, BRANCH_COLORS[colorIdx++ % BRANCH_COLORS.length]);
	}

	// 按问题分组轮次，组内按 qIndex 升序
	const roundsByIssue = new Map();
	const allRounds = rawRounds
		.filter((r) => r && typeof r.key === "string" && issueById.has(r.issueId))
		.slice()
		.sort((a, b) => a.qIndex - b.qIndex || a.key.localeCompare(b.key));
	for (const r of allRounds) {
		if (!roundsByIssue.has(r.issueId)) roundsByIssue.set(r.issueId, []);
		roundsByIssue.get(r.issueId).push(r);
	}

	const x = (qIndex) => 14 + qIndex * step;
	const y = (lane) => 12 + lane * TREE_LANE_H;

	// 查找子问题 C 在祖先链上的分叉锚点（优先直接父问题中 qIndex < firstQ 的最后一轮）
	const findForkAnchor = (issue, firstQ) => {
		let pid = issue.parentId;
		const seen = new Set([issue.id]);
		while (pid && !seen.has(pid)) {
			seen.add(pid);
			const parentRounds = roundsByIssue.get(pid) ?? [];
			let anchor = null;
			for (const pr of parentRounds) {
				if (pr.qIndex < firstQ) anchor = pr;
				else break;
			}
			if (anchor) return { anchor, anchorIssueId: pid };
			pid = issueById.get(pid)?.parentId ?? null;
		}
		return null;
	};

	const visualParent = new Map(); // nodeKey -> parentNodeKey（用于折叠展开）
	const childrenOf = new Map();
	const addChild = (parentKey, childKey) => {
		if (!parentKey || parentKey === childKey) return;
		visualParent.set(childKey, parentKey);
		if (!childrenOf.has(parentKey)) childrenOf.set(parentKey, []);
		childrenOf.get(parentKey).push(childKey);
	};

	const edges = [];
	const forkAnchorByIssue = new Map(); // childIssueId -> anchorRoundKey | null

	for (const issue of orderedIssues) {
		const list = roundsByIssue.get(issue.id) ?? [];
		const lane = laneOfIssue.get(issue.id) ?? 0;
		const color = colorOfIssue.get(issue.id) ?? null;

		// 1. 子问题首轮的分叉边
		if (issue.id !== rootId && list.length > 0) {
			const first = list[0];
			const found = findForkAnchor(issue, first.qIndex);
			if (found) {
				const parentLane = laneOfIssue.get(found.anchorIssueId) ?? 0;
				addChild(found.anchor.key, first.key);
				forkAnchorByIssue.set(issue.id, found.anchor.key);
				edges.push({
					type: "branch",
					fromKey: found.anchor.key,
					toKey: first.key,
					x1: x(found.anchor.qIndex),
					y1: y(parentLane),
					x2: x(first.qIndex),
					y2: y(lane),
					issueId: issue.id,
					color,
				});
			} else {
				// 祖先在 firstQ 之前无直接轮次：从父层同 x 坐标垂直引下
				const parentLane = laneOfIssue.get(issue.parentId) ?? 0;
				forkAnchorByIssue.set(issue.id, null);
				edges.push({
					type: "branch",
					fromKey: "",
					toKey: first.key,
					x1: x(first.qIndex),
					y1: y(parentLane),
					x2: x(first.qIndex),
					y2: y(lane),
					issueId: issue.id,
					color,
				});
			}
		}

		// 2. 同问题相邻轮次的水平主干边
		for (let i = 1; i < list.length; i++) {
			const prev = list[i - 1];
			const cur = list[i];
			addChild(prev.key, cur.key);
			edges.push({
				type: "trunk",
				fromKey: prev.key,
				toKey: cur.key,
				x1: x(prev.qIndex),
				y1: y(lane),
				x2: x(cur.qIndex),
				y2: y(lane),
				issueId: issue.id,
				color,
			});
		}
	}

	const dataMaxQ = allRounds.length ? Math.max(0, ...allRounds.map((r) => r.qIndex)) : 0;
	const maxQ = Math.max(dataMaxQ, globalMaxQ);
	const minQ = allRounds.length ? Math.min(...allRounds.map((r) => r.qIndex)) : 0;
	const laneCount = Math.max(1, orderedIssues.length);
	const width = 28 + (maxQ + 1) * step;
	const height = 20 + laneCount * TREE_LANE_H;

	// 若根问题没有任何直接轮次（总括型根），在 Lane 0 画虚线导轨承接所有子问题
	const rootDirectRounds = roundsByIssue.get(rootId) ?? [];
	const guideRail =
		rootDirectRounds.length === 0 && allRounds.length > 0
			? { x1: x(minQ), x2: x(maxQ), y: y(0) }
			: null;

	const nodes = allRounds.map((r) => {
		const issue = issueById.get(r.issueId);
		const lane = laneOfIssue.get(r.issueId) ?? 0;
		const isBranch = r.issueId !== rootId;
		const children = childrenOf.get(r.key)?.length ?? 0;
		return {
			key: r.key,
			qIndex: r.qIndex,
			issueId: r.issueId,
			issueTitle: issue?.title ?? r.issueId,
			issueGoal: issue?.goal ?? "",
			lane,
			x: x(r.qIndex),
			y: y(lane),
			color: colorOfIssue.get(r.issueId) ?? null,
			branchRootId: branchRootOfIssue.get(r.issueId) ?? null,
			parent: visualParent.get(r.key) ?? null,
			children,
			isBranch,
			kind: !isBranch ? (visualParent.has(r.key) ? "chain" : "root") : "branch",
			label: r.label ?? "",
			uncertain: Boolean(r.uncertain),
			reason: r.reason ?? "",
			manual: Boolean(r.manual),
		};
	});

	return {
		rootId,
		issues: orderedIssues,
		laneOfIssue,
		colorOfIssue,
		descendantsOfIssue,
		forkAnchorByIssue,
		nodes,
		edges,
		childrenOf,
		guideRail,
		laneCount,
		maxQ,
		width,
		height,
	};
}

/**
 * 计算点击某个子问题（或分支末节点）时应展示的轨迹轮次范围：
 * 包含该子问题及其全部后代子问题的轮次，加上分叉锚点轮次（若有）。
 */
export function issueScopeKeys(tree, issueId) {
	const layout = layoutProblemTree(tree);
	const issue = layout.issues.find((item) => item.id === issueId);
	if (!issue) return { keys: [], issueId: null, issueTitle: "" };
	const allowedIssues = layout.descendantsOfIssue.get(issueId) ?? new Set([issueId]);
	const keys = new Set();
	for (const node of layout.nodes) {
		if (allowedIssues.has(node.issueId)) keys.add(node.key);
	}
	const anchor = layout.forkAnchorByIssue.get(issueId);
	if (anchor) keys.add(anchor);
	return { keys: [...keys], issueId: issue.id, issueTitle: issue.title ?? issue.id };
}
