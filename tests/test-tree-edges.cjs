#!/usr/bin/env node
/**
 * test-tree-edges.cjs — 问题树主题图纯布局与交互判定测试。
 */

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
	if (ok) {
		passed++;
		console.log("PASS", name);
	} else {
		failed++;
		console.error("FAIL", name, detail);
	}
}

(async () => {
	const { classifyTreeEdge, treeNodeClickAction, layoutProblemTree, issueScopeKeys, treeTickStep } = await import("../trajectory-web/web/tree-edges.js");

	// 基础边分类与点击语义
	check("同层相邻 → trunk", classifyTreeEdge({ y1: 12, y2: 12, parentIndex: 2, nodeIndex: 3 }) === "trunk");
	check("同层跨节点 → skip", classifyTreeEdge({ y1: 12, y2: 12, parentIndex: 0, nodeIndex: 2 }) === "skip");
	check("跨层 → branch", classifyTreeEdge({ y1: 12, y2: 29, parentIndex: 0, nodeIndex: 1 }) === "branch");
	check("有下游节点 → toggle", treeNodeClickAction({ children: 1, isBranch: false }) === "toggle");
	check("有下游的子问题节点 → toggle", treeNodeClickAction({ children: 2, isBranch: true }) === "toggle");
	check("子问题末节点 → enter-branch", treeNodeClickAction({ children: 0, isBranch: true }) === "enter-branch");
	check("根问题末节点 → enter-tree", treeNodeClickAction({ children: 0, isBranch: false }) === "enter-tree");

	// 问题树原生布局：根主线(lane 0) + 嵌套子问题(DFS 独占层，继承一级分支色)
	const tree = {
		id: "I1",
		title: "直播延迟",
		issues: [
			{ id: "I1", parentId: null, title: "直播延迟", depth: 0, firstQ: 0, lastQ: 5 },
			{ id: "I2", parentId: "I1", title: "GOP 缓冲", depth: 1, firstQ: 1, lastQ: 4 },
			{ id: "I4", parentId: "I2", title: "时间戳校准", depth: 2, firstQ: 3, lastQ: 4 },
			{ id: "I3", parentId: "I1", title: "虚拟时钟", depth: 1, firstQ: 2, lastQ: 5 },
		],
		rounds: [
			{ key: "u1", qIndex: 0, issueId: "I1", label: "主问题1" },
			{ key: "u2", qIndex: 1, issueId: "I2", label: "子问题2" },
			{ key: "u3", qIndex: 2, issueId: "I3", label: "子问题3" },
			{ key: "u4", qIndex: 3, issueId: "I4", label: "孙问题4", uncertain: true },
			{ key: "u5", qIndex: 4, issueId: "I2", label: "子问题2续" },
			{ key: "u6", qIndex: 5, issueId: "I1", label: "主问题收尾" },
		],
	};

	const layout = layoutProblemTree(tree);
	check("DFS 分层：I1=0, I2=1, I4=2, I3=3", layout.laneOfIssue.get("I1") === 0 && layout.laneOfIssue.get("I2") === 1 && layout.laneOfIssue.get("I4") === 2 && layout.laneOfIssue.get("I3") === 3);
	check("配色：根无色、一级子问题异色、深层子问题继承一级分支色", layout.colorOfIssue.get("I1") === null && layout.colorOfIssue.get("I2") !== layout.colorOfIssue.get("I3") && layout.colorOfIssue.get("I4") === layout.colorOfIssue.get("I2"));
	check("无空根虚线导轨", layout.guideRail === null);
	check("子问题 I4 锚定在父问题 I2 的更早轮 u2", layout.forkAnchorByIssue.get("I4") === "u2");

	// 点击子问题范围：I2 包含 I2 + 后代 I4 + 分叉锚点 u1
	const scopeI2 = issueScopeKeys(tree, "I2");
	check("子问题范围含自身、后代与分叉锚点", scopeI2.issueTitle === "GOP 缓冲" && scopeI2.keys.includes("u1") && scopeI2.keys.includes("u2") && scopeI2.keys.includes("u4") && scopeI2.keys.includes("u5") && !scopeI2.keys.includes("u3"), JSON.stringify(scopeI2));

	// 总括型空根（根无直接轮次，子问题从首轮开始）
	const umbrella = {
		id: "I1",
		title: "总问题",
		issues: [
			{ id: "I1", parentId: null, title: "总问题", depth: 0, firstQ: 0, lastQ: 2 },
			{ id: "I2", parentId: "I1", title: "子问题A", depth: 1, firstQ: 0, lastQ: 1 },
			{ id: "I3", parentId: "I1", title: "子问题B", depth: 1, firstQ: 2, lastQ: 2 },
		],
		rounds: [
			{ key: "a1", qIndex: 0, issueId: "I2", label: "A1" },
			{ key: "a2", qIndex: 1, issueId: "I2", label: "A2" },
			{ key: "b1", qIndex: 2, issueId: "I3", label: "B1" },
		],
	};
	const uLayout = layoutProblemTree(umbrella);
	check("总括型空根生成 Lane 0 虚线导轨且不崩溃", uLayout.guideRail !== null && uLayout.laneOfIssue.get("I2") === 1 && uLayout.laneOfIssue.get("I3") === 2 && uLayout.edges.some((e) => e.type === "branch" && e.toKey === "a1"));

	// 自定义每轮间距与全局 maxQ（主题总览铺满主区宽度时使用）
	const wide = layoutProblemTree(tree, { step: 40, maxQ: 8 });
	const wideQ0 = wide.nodes.find((node) => node.qIndex === 0);
	const wideQ1 = wide.nodes.find((node) => node.qIndex === 1);
	check(
		"自定义 step 与全局 maxQ：间距、宽度与刻度一致",
		wideQ0?.x === 14 && wideQ1?.x === 54 && wide.maxQ === 8 && wide.width === 28 + 9 * 40,
		JSON.stringify({ x0: wideQ0?.x, x1: wideQ1?.x, maxQ: wide.maxQ, width: wide.width }),
	);

	// 刻度间距：固定模式至少 24px；自动模式收缩到不超宽
	check("自动刻度：11 轮按可用宽度铺满", treeTickStep(1948, 10) === 174, String(treeTickStep(1948, 10)));
	check("自动刻度：200 轮也不超宽", 28 + 200 * treeTickStep(1000, 199) <= 1000, String(treeTickStep(1000, 199)));
	check("自动刻度：50 轮仍不超宽", 28 + 50 * treeTickStep(1000, 49) <= 1000, String(treeTickStep(1000, 49)));
	check("固定刻度：最低 24px", treeTickStep(5000, 10, 8) === 24, String(treeTickStep(5000, 10, 8)));
	check("固定刻度：按设置值使用", treeTickStep(5000, 10, 72) === 72, String(treeTickStep(5000, 10, 72)));

	if (failed) {
		console.error(`\n失败 ${failed} / 通过 ${passed}`);
		process.exit(1);
	}
	console.log(`\n全部通过（${passed} 项）`);
})();
