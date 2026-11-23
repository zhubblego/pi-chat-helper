#!/usr/bin/env node
/**
 * test-problem-overrides.cjs — 问题树人工覆盖层纯函数单测。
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
	const {
		applyProblemOverrides,
		validateRoundOverride,
		validateIssueOverride,
		ROOT_PARENT,
	} = await import("../trajectory-web/server/problem-overrides.mjs");

	const base = {
		version: "problem-v1:test",
		model: "fake/fake-1",
		batchSize: 25,
		issues: [
			{ id: "I1", parentId: null, title: "直播延迟", goal: "降低延迟", firstQ: 0, lastQ: 3 },
			{ id: "I2", parentId: "I1", title: "虚拟时钟", goal: "同步时间轴", firstQ: 1, lastQ: 2 },
			{ id: "I3", parentId: null, title: "后台布局", goal: "设计菜单", firstQ: 4, lastQ: 4 },
		],
		rounds: [
			{ key: "u1", qIndex: 0, issueId: "I1", label: "延迟高", uncertain: false, reason: "" },
			{ key: "u2", qIndex: 1, issueId: "I2", label: "虚拟时钟怎么建", uncertain: true, reason: "待确认" },
			{ key: "u3", qIndex: 2, issueId: "I2", label: "继续", uncertain: false, reason: "" },
			{ key: "u4", qIndex: 3, issueId: "I1", label: "验证延迟", uncertain: false, reason: "" },
			{ key: "u5", qIndex: 4, issueId: "I3", label: "后台布局", uncertain: false, reason: "" },
		],
	};

	const id = applyProblemOverrides(base, { rounds: {}, issues: {} });
	check("空覆盖恒等于底稿", id.trees.length === 2 && id.trees[0].id === "I1" && id.trees[0].issues.length === 2 && id.excluded.length === 0 && id.staleOverrides.length === 0);

	// 改归属并清除 uncertain
	const moved = applyProblemOverrides(base, { rounds: { u2: { issueId: "I3" } }, issues: {} });
	const u2InI3 = moved.trees.find((t) => t.id === "I3")?.rounds.find((r) => r.key === "u2");
	check("改归属到另一主问题且标 manual、清 uncertain", u2InI3 && u2InI3.manual === true && u2InI3.uncertain === false);

	// 拆为人工新问题
	const split = applyProblemOverrides(base, {
		rounds: { u4: { issueId: "M1" } },
		issues: { M1: { title: "性能压测", parentId: ROOT_PARENT, manual: true } },
	});
	check("拆为人工新根问题", split.trees.length === 3 && split.trees.some((t) => t.id === "M1" && t.title === "性能压测" && t.manual === true));

	// 重命名与改父（I3 变为 I1 的子问题）
	const reparent = applyProblemOverrides(base, {
		rounds: {},
		issues: { I3: { title: "管理后台", parentId: "I1" } },
	});
	check("问题重命名并设为子问题", reparent.trees.length === 1 && reparent.trees[0].issues.some((i) => i.id === "I3" && i.title === "管理后台" && i.depth === 1));

	// 合并问题（I3 合并进 I1）
	const merged = applyProblemOverrides(base, {
		rounds: {},
		issues: { I3: { mergedInto: "I1" } },
	});
	check("合并问题迁移轮次", merged.trees.length === 1 && merged.trees[0].rounds.some((r) => r.key === "u5" && r.issueId === "I1"));

	// 单轮移出 & 整问题隐藏 → excluded
	const hidden = applyProblemOverrides(base, {
		rounds: { u1: { excluded: true } },
		issues: { I2: { hidden: true } },
	});
	check("单轮移出与整问题隐藏进入 excluded", hidden.excluded.length === 2 && hidden.excluded.some((e) => e.key === "u1" && !e.subtree) && hidden.excluded.some((e) => e.hiddenIssueId === "I2" && e.subtree && e.count === 2));

	// 失效覆盖记录 staleOverrides
	const stale = applyProblemOverrides(base, {
		rounds: { u999: { issueId: "I1" }, u4: { issueId: "I999" } },
		issues: { I888: { title: "不存在" } },
	});
	check("失效覆盖不报错且记录 staleOverrides", stale.staleOverrides.length === 3, JSON.stringify(stale.staleOverrides));

	// 校验函数防环与非法引用
	check("校验轮次：缺 key 拒绝", validateRoundOverride(id.flat, {}).reason === "missing-key");
	check("校验轮次：不存在的问题拒绝", validateRoundOverride(id.flat, { key: "u1", issueId: "nope" }).reason === "missing-issue");
	check("校验轮次：合法新建子问题通过", validateRoundOverride(id.flat, { key: "u1", newIssue: { title: "新子问题", parentId: "I1" } }).ok === true);
	check("校验问题：改父成环拒绝", validateIssueOverride(id.flat, { issueId: "I1", parentId: "I2" }).reason === "cycle");
	check("校验问题：合并进后代拒绝", validateIssueOverride(id.flat, { issueId: "I1", mergedInto: "I2" }).reason === "merge-cycle");
	check("校验问题：合法改父通过", validateIssueOverride(id.flat, { issueId: "I3", parentId: "I1" }).ok === true);

	if (failed) {
		console.error(`\n失败 ${failed} / 通过 ${passed}`);
		process.exit(1);
	}
	console.log(`\n全部通过（${passed} 项）`);
})();
