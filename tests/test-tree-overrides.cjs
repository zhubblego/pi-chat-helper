// 主题树覆盖层：空覆盖不变 / 改父 / 移树 / 拆新树 / 隐藏 / 子树移出 / 校验与 stale
(async () => {
	const { applyTreeOverrides, validateNodeOverride, ROOT_PARENT } = await import("../trajectory-web/server/tree-overrides.mjs");
	let failed = 0;
	const check = (label, cond, extra = "") => {
		console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
		if (!cond) failed++;
	};
	const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

	const base = {
		version: "rules-v2",
		model: "rules",
		trees: [
			{
				id: "t1",
				title: "登录",
				rootKey: "n1",
				orderIndex: 0,
				nodes: [
					{ key: "n1", parent: null, qIndex: 0, kind: "root", label: "登录", score: 0 },
					{ key: "n2", parent: "n1", qIndex: 1, kind: "chain", label: "重试", score: 0.6 },
					{ key: "n3", parent: "n2", qIndex: 2, kind: "chain", label: "仍失败", score: 0.5 },
					{ key: "n4", parent: "n2", qIndex: 3, kind: "branch", label: "换账号", score: 0.4 },
				],
			},
			{ id: "t2", title: "图表", rootKey: "n5", orderIndex: 1, nodes: [{ key: "n5", parent: null, qIndex: 4, kind: "root", label: "图表", score: 0 }] },
		],
	};

	const identity = applyTreeOverrides(base, { nodes: [], meta: [] });
	check("空覆盖：树与节点完全不变", deepEqual(identity.trees, base.trees));
	check("空覆盖：无 stale", identity.staleOverrides.length === 0);

	const reparent = applyTreeOverrides(base, { nodes: [{ key: "n4", parentKey: "n1" }] });
	const moved4 = reparent.trees[0].nodes.find((n) => n.key === "n4");
	check("改父：n4 挂到 n1", moved4.parent === "n1");
	check("改父：节点带 manual 标记", moved4.manual === true);
	check("改父：其它节点不变", reparent.trees[0].nodes.find((n) => n.key === "n3").parent === "n2");
	check("改父：不影响别的树", reparent.trees.length === 2);

	const treeMove = applyTreeOverrides(base, { nodes: [{ key: "n4", treeId: "t2" }] });
	const t2 = treeMove.trees.find((t) => t.id === "t2");
	check("移树：n4 进入 t2", t2.nodes.some((n) => n.key === "n4"));
	check("移树：跨树父键被断开", t2.nodes.find((n) => n.key === "n4").parent === null);
	check("移树：原树保留其它节点", treeMove.trees.find((t) => t.id === "t1").nodes.length === 3);

	const split = applyTreeOverrides(base, { nodes: [{ key: "n2", treeId: "manual-1" }] });
	const manual = split.trees.find((t) => t.id === "manual-1");
	check("拆新树：子树整体迁移", manual && manual.nodes.map((n) => n.key).join(",") === "n2,n3,n4");
	check("拆新树：标题取根节点 label", manual.title === "重试");
	check("拆新树：标记 manual", manual.manual === true);
	check("拆新树：原树只剩根", split.trees.find((t) => t.id === "t1").nodes.length === 1);

	const removed = applyTreeOverrides(base, { nodes: [{ key: "n2", active: false }] });
	const removedNodes = removed.trees[0].nodes;
	check("移出主题：只移除这一轮，子节点保留", removedNodes.map((n) => n.key).join(",") === "n1,n3,n4", JSON.stringify(removedNodes.map((n) => n.key)));
	check("移出主题：子节点上挂到最近的祖先", removedNodes.find((n) => n.key === "n3").parent === "n1" && removedNodes.find((n) => n.key === "n4").parent === "n1");
	check("移出主题：excluded 带原始轮次信息", removed.excluded.length === 1 && removed.excluded[0].key === "n2" && removed.excluded[0].qIndex === 1);
	check("移出主题：其它树不受影响", removed.trees.some((t) => t.id === "t2"));
	const removedLeaf = applyTreeOverrides(base, { nodes: [{ key: "n3", active: false }] });
	check("移出主题：叶子节点直接消失", removedLeaf.trees[0].nodes.map((n) => n.key).join(",") === "n1,n2,n4");
	check("移出主题：无子节点时 excluded 仍记录", removedLeaf.excluded.length === 1 && removedLeaf.excluded[0].key === "n3");
	const removedTree = applyTreeOverrides(base, { nodes: [{ key: "n2", active: false, hideSubtree: true }] });
	check("移出整棵子树：带 hideSubtree", removedTree.trees[0].nodes.map((n) => n.key).join(",") === "n1");
	check("移出整棵子树：excluded 标注含轮数与来源", removedTree.excluded[0]?.subtree === true && removedTree.excluded[0]?.count === 3 && removedTree.excluded[0]?.treeTitle === "登录", JSON.stringify(removedTree.excluded[0]));
	check("移出整棵子树：members 含根与后代", removedTree.excluded[0]?.members?.map((m) => m.key).join(",") === "n2,n3,n4", JSON.stringify(removedTree.excluded[0]?.members));

	const chainToBranch = applyTreeOverrides(base, { nodes: [{ key: "n3", kind: "branch" }] });
	check("kind 覆盖：chain → branch", chainToBranch.trees[0].nodes.find((n) => n.key === "n3").kind === "branch");
	check("kind 覆盖：不误清父节点（DB 省略空字段）", chainToBranch.trees[0].nodes.find((n) => n.key === "n3").parent === "n2");
	const asRoot = applyTreeOverrides(base, { nodes: [{ key: "n3", parentKey: ROOT_PARENT }] });
	check("显式挂成根：parentKey 哨兵 → parent=null", asRoot.trees[0].nodes.find((n) => n.key === "n3").parent === null);

	const hidden = applyTreeOverrides(base, { meta: [{ treeId: "t2", hidden: true }] });
	check("隐藏树：只剩 t1", hidden.trees.length === 1 && hidden.trees[0].id === "t1");
	const renamed = applyTreeOverrides(base, { meta: [{ treeId: "t1", title: "登录问题" }] });
	check("重命名树：标题覆盖", renamed.trees[0].title === "登录问题");
	check("重命名树：节点未变", deepEqual(renamed.trees[0].nodes, base.trees[0].nodes));

	const missing = applyTreeOverrides(base, { nodes: [{ key: "nope", treeId: "t2" }] });
	check("失效覆盖：节点不存在 → stale", missing.staleOverrides.some((s) => s.key === "nope" && s.reason === "missing-node"));
	check("失效覆盖：不影响输出", deepEqual(missing.trees, base.trees));

	const badParent = applyTreeOverrides(base, { nodes: [{ key: "n1", parentKey: "n4" }] });
	check("非法父节点：更晚的父被拒", badParent.staleOverrides.some((s) => s.key === "n1" && s.reason === "parent-not-earlier"));
	check("非法父节点：回退底稿", badParent.trees[0].nodes.find((n) => n.key === "n1").parent === null);

	check("校验：缺 key", validateNodeOverride(base, {}).reason === "missing-key");
	check("校验：节点不存在", validateNodeOverride(base, { key: "x" }).reason === "missing-node");
	check("校验：自己当父", validateNodeOverride(base, { key: "n2", parentKey: "n2" }).reason === "self-parent");
	check("校验：父不存在", validateNodeOverride(base, { key: "n2", parentKey: "x" }).reason === "missing-parent");
	check("校验：父不更早", validateNodeOverride(base, { key: "n1", parentKey: "n2" }).reason === "parent-not-earlier");
	check("校验：kind 非法", validateNodeOverride(base, { key: "n2", kind: "root" }).reason === "bad-kind");
	check("校验：合法改父", validateNodeOverride(base, { key: "n3", parentKey: "n1" }).ok === true);
	check("校验：合法新树", validateNodeOverride(base, { key: "n3", treeId: "manual-9" }).ok === true);

	// 移到唯一节点所在的树后，原树为空应消失
	const drain = applyTreeOverrides(base, { nodes: [{ key: "n5", treeId: "t1" }] });
	check("空树：所有节点移走后删除树", drain.trees.length === 1 && drain.trees[0].id === "t1");

	console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
	process.exitCode = failed ? 1 : 0;
})().catch((err) => {
	console.error(err);
	process.exit(1);
});
