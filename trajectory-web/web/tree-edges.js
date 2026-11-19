/**
 * tree-edges.js — 主题图的纯判定函数（浏览器与测试共用）。
 *
 * 把「一条边怎么画」「点节点做什么」这类交互规则抽出来，避免只靠 app.js 里的
 * 内联条件；改交互时先改这里并补测试，防止再次出现「点中间节点跳转」「平级连线
 * 看着像顺序链」这类回归。
 */

/**
 * 边的类型：
 *   branch — 父节点在另一层（垂直下到侧枝层）
 *   trunk  — 同层且相邻（正常时间顺序）
 *   skip   — 同层但跨过了其它节点（平级/回接，必须画虚线绕行）
 * @param {{y1:number,y2:number,parentIndex?:number|null,nodeIndex?:number|null}} input
 * @returns {"branch"|"trunk"|"skip"}
 */
export function classifyTreeEdge({ y1, y2, parentIndex = null, nodeIndex = null }) {
	if (y1 !== y2) return "branch";
	if (Number.isFinite(parentIndex) && Number.isFinite(nodeIndex) && nodeIndex === parentIndex + 1) return "trunk";
	return "skip";
}

/**
 * 点节点的动作：
 *   toggle       — 有后续节点：收起/展开子树（不跳转）
 *   enter-branch — 分支末节点：只看该分支及其嵌套子分支
 *   enter-tree   — 主干末节点：看整棵树
 * @param {{children?: number|string, kind?: string}} node
 */
export function treeNodeClickAction(node) {
	if (Number(node?.children ?? 0) > 0) return "toggle";
	return node?.kind === "branch" ? "enter-branch" : "enter-tree";
}
