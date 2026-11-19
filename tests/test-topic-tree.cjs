// 主题树切分纯函数：节点键、链式/分支、新树、续接词、阈值可调
const { splitTopicTrees, questionNodeKey, TOPIC_TREE_VERSION } = require("../trajectory-web/server/topic-tree.mjs");

let failed = 0;
const check = (label, cond, extra = "") => {
	console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
	if (!cond) failed++;
};

const q = (index, summary, tools = []) => ({
	index,
	summary,
	events: [{ id: `u${index}:user`, kind: "user" }, ...tools.map((name) => ({ kind: "tool", tool: { name } }))],
});

check("节点键：优先 user 事件 id", questionNodeKey(q(3, "x")) === "u3:user");
check("节点键：缺失时回退 index", questionNodeKey({ index: 7, events: [] }) === "q7");
check("版本号存在", typeof TOPIC_TREE_VERSION === "string" && TOPIC_TREE_VERSION.length > 0);

{
	// 同一主题连续两轮 → 一棵树，链式
	const result = splitTopicTrees([q(0, "修复登录重试逻辑"), q(1, "登录重试还是失败，看下 backoff")]);
	check("同主题：一棵树两个节点", result.trees.length === 1 && result.trees[0].nodes.length === 2);
	check("同主题：第二个节点链式挂在第一个下", result.trees[0].nodes[1].kind === "chain" && result.trees[0].nodes[1].parent === "u0:user");
}

{
	// 完全无关的新话题 → 新开一棵树
	const result = splitTopicTrees([q(0, "修复登录重试逻辑"), q(1, "导出 mermaid 架构图")]);
	check("无关主题：两棵树", result.trees.length === 2 && result.trees[1].nodes[0].kind === "root");
}

{
	// 插入一个无关话题后，再回到原主题 → 作为该节点的分支
	const result = splitTopicTrees([q(0, "登录重试 backoff"), q(1, "登录重试 指标 面板 图表"), q(2, "登录重试 backoff 抖动")]);
	const tree = result.trees.find((item) => item.nodes.some((node) => node.qIndex === 2));
	const node = tree?.nodes.find((item) => item.qIndex === 2);
	check("分支：回到旧主题挂到原节点", result.trees.length === 1 && node?.kind === "branch" && node.parent === "u0:user");
	check("主线：chain 接主线尾，分支不占主线", tree?.nodes[1].kind === "chain" && tree?.nodes[1].parent === "u0:user");
}

{
	// 续接词：不新开树
	const result = splitTopicTrees([q(0, "导出 mermaid 架构图"), q(1, "继续"), q(2, "好")]);
	check("续接词：沿用上一节点", result.trees.length === 1 && result.trees[0].nodes.length === 3);
	check("续接词：kind=chain", result.trees[0].nodes[1].kind === "chain");
}

{
	// 会话开始（index=-1）不参与切分
	const result = splitTopicTrees([q(-1, "会话开始"), q(0, "第一个主题"), q(1, "第二个完全不同的主题：rust 生命周期")]);
	check("跳过会话开始", result.trees.length === 2 && result.trees.every((tree) => tree.nodes.every((node) => node.qIndex >= 0)));
}

{
	// 阈值可调：把 newTree 拉到 1 → 每轮一棵树
	const result = splitTopicTrees([q(0, "同一件事 A"), q(1, "同一件事 A 继续")], { thresholds: { newTree: 1 } });
	check("阈值可调", result.trees.length === 2);
}

{
	// 树 id / orderIndex 稳定
	const result = splitTopicTrees([q(0, "aa bb cc"), q(1, "xx yy zz")]);
	check("树顺序：orderIndex 递增", result.trees.map((tree, index) => tree.orderIndex === index).every(Boolean));
	check("树 id：tree-N", result.trees[0].id === "tree-1" && result.trees[1].id === "tree-2");
}

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exitCode = failed ? 1 : 0;
