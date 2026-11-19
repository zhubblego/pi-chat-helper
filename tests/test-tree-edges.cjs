// 主题图判定纯函数：边类型（trunk/branch/skip）与节点点击动作
(async () => {
	const { classifyTreeEdge, treeNodeClickAction } = await import("../trajectory-web/web/tree-edges.js");
	let failed = 0;
	const check = (label, cond, extra = "") => {
		console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
		if (!cond) failed++;
	};

	check("同层相邻 → trunk", classifyTreeEdge({ y1: 12, y2: 12, parentIndex: 0, nodeIndex: 1 }) === "trunk");
	check("同层跨节点 → skip（虚线绕行）", classifyTreeEdge({ y1: 12, y2: 12, parentIndex: 0, nodeIndex: 2 }) === "skip");
	check("同层但顺序颠倒 → skip", classifyTreeEdge({ y1: 12, y2: 12, parentIndex: 3, nodeIndex: 1 }) === "skip");
	check("跨层 → branch", classifyTreeEdge({ y1: 12, y2: 29, parentIndex: 0, nodeIndex: 1 }) === "branch");
	check("索引缺失的同层边按 skip（保守）", classifyTreeEdge({ y1: 12, y2: 12 }) === "skip");

	check("有后续节点 → 收起/展开", treeNodeClickAction({ children: 1, kind: "chain" }) === "toggle");
	check("有后续的分支节点也是收起/展开", treeNodeClickAction({ children: 2, kind: "branch" }) === "toggle");
	check("分支末节点 → 进入分支范围", treeNodeClickAction({ children: 0, kind: "branch" }) === "enter-branch");
	check("主干末节点 → 进入整棵树", treeNodeClickAction({ children: 0, kind: "chain" }) === "enter-tree");
	check("children 传入字符串也识别", treeNodeClickAction({ children: "3", kind: "chain" }) === "toggle");

	console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
	process.exitCode = failed ? 1 : 0;
})();
