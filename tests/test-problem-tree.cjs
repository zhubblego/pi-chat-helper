#!/usr/bin/env node
/**
 * test-problem-tree.cjs — 问题树纯函数单测：截断、动态分批、预算估算、目录压缩、
 * 四级容错解析、业务校验防环与合并穿透、漏轮兜底、确定性收尾与层级视图构建。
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
		PROBLEM_TREE_VERSION,
		batchTokenCeiling,
		clampBatchSize,
		clipQuestion,
		extractQuestions,
		planBatches,
		estimateTokens,
		estimateRun,
		createWorkingTree,
		buildCatalog,
		buildBatchPrompt,
		parseModelResponse,
		validateAndApplyOps,
		applyFallbackForBatch,
		finalizeWorkingTree,
		buildHierarchicalTrees,
	} = await import("../trajectory-web/server/problem-tree.mjs");

	check("版本号包含提示词哈希", /^problem-v1:[0-9a-f]{8}$/.test(PROBLEM_TREE_VERSION), PROBLEM_TREE_VERSION);
	check("batchSize 钳位", clampBatchSize(1) === 5 && clampBatchSize(200) === 100 && clampBatchSize(30) === 30 && clampBatchSize("bad") === 25);

	// 1. 长提问截断保留首尾并附原文字数
	const longText = "A".repeat(400) + "MIDDLE" + "Z".repeat(200);
	const clipped = clipQuestion(longText, 400);
	check("长提问截断带省略标记与原文字数", clipped.startsWith("A".repeat(100)) && clipped.endsWith("Z".repeat(50)) && clipped.includes("原文共 606 字"), clipped.slice(0, 80));

	// 2. 直接从投影提取用户轮次（跳过 index < 0）
	const proj = {
		questions: [
			{ index: -1, summary: "会话开始", events: [] },
			{ index: 0, summary: "RTMP 转 RTP 延迟高", events: [{ id: "u1", kind: "user", text: "RTMP 转 RTP 延迟为什么变高？" }] },
			{ index: 1, summary: "虚拟时钟", events: [{ id: "u2", kind: "user", text: "需要用虚拟时钟吗？" }] },
		],
	};
	const qs = extractQuestions(proj);
	check("投影提取跳过 preamble 且统一 1-based q", qs.length === 2 && qs[0].key === "u1" && qs[0].qIndex === 0 && qs[0].q === 1 && qs[1].q === 2, JSON.stringify(qs));

	// 3. 动态分批：遵循 batchSize 与字符上限，超长单条单独成批
	const many = Array.from({ length: 12 }, (_, i) => ({ key: `u${i + 1}`, qIndex: i, q: i + 1, text: "短提问", label: "短提问" }));
	const bByCount = planBatches(many, { batchSize: 5 });
	check("按 batchSize=5 分成 3 批", bByCount.length === 3 && bByCount[0].rounds.length === 5 && bByCount[2].rounds.length === 2);
	const huge = [
		{ key: "h1", qIndex: 0, q: 1, text: "X".repeat(900), label: "X" },
		{ key: "h2", qIndex: 1, q: 2, text: "Y".repeat(900), label: "Y" },
		{ key: "h3", qIndex: 2, q: 3, text: "Z".repeat(900), label: "Z" },
	];
	const bByChars = planBatches(huge, { batchSize: 25, maxBatchChars: 1200 });
	check("字符上限触发缩批（每条单独成批）", bByChars.length === 3 && bByChars.every((b) => b.rounds.length === 1));

	// 4. 预算估算单调性 + 额外上下文上浮
	check("token 估算中英文合理", estimateTokens("你好世界") === 4 && estimateTokens("hello world") >= 3);
	const estSmall = estimateRun(many.slice(0, 5), { batchSize: 5 });
	const estFull = estimateRun(many, { batchSize: 5 });
	const estExtra = estimateRun(many, { batchSize: 5, allowExtraContext: true, pricePerMillionIn: 3, pricePerMillionOut: 15 });
	check("估算随轮数递增且含缓冲", estFull.estTokens > estSmall.estTokens && estFull.suggestLimit > estFull.estTokens);
	check("额外上下文上浮且支持费用估算", estExtra.estTokens > estFull.estTokens && typeof estExtra.estCost === "number" && estExtra.estCost > 0);
	// 回归：单批 23 轮的默认 suggestLimit 必须严格 >= 首批调用前闸门，绝不能 0 轮即暂停
	const rounds23 = Array.from({ length: 23 }, (_, i) => ({ key: `r${i}`, qIndex: i, q: i + 1, text: "分析这一轮对话的问题归属和子目标结构", label: "问" }));
	const est23 = estimateRun(rounds23, { batchSize: 25 });
	check(
		"默认建议上限必过首批调用前闸门（防 0/23 秒停）",
		est23.batches === 1 && est23.suggestLimit >= batchTokenCeiling(est23.perBatch[0].estIn, est23.perBatch[0].estOut),
		JSON.stringify(est23),
	);

	// 5. 四级容错解析：思考块 + 围栏 + 尾逗号 + 字段别名归一化 + 截断前缀挽救
	const messy = `<think>先想一想</think>\n这里是一些废话\n\`\`\`json\n{"ops":[{"op":"create","temp_id":"N1","name":"延迟排查","parent_id":null,},{"op":"assign","round":"#1","issue_id":"N1","reason":"测试",},]}\n\`\`\``;
	const p1 = parseModelResponse(messy);
	check("容错解析：思考块+围栏+尾逗号+别名归一化", p1.ok && p1.ops.length === 2 && p1.ops[0].id === "N1" && p1.ops[0].title === "延迟排查" && p1.ops[1].q === 1 && p1.ops[1].issue === "N1", JSON.stringify(p1));

	const truncated = `{"ops":[{"op":"create","id":"N1","title":"A","parent":null},{"op":"assign","q":1,"issue":"N1"},{"op":"assign","q":2,"issue":`;
	const p2 = parseModelResponse(truncated);
	check("容错解析：截断前缀挽救已完成操作", p2.ok && p2.salvaged === true && p2.ops.length === 2, JSON.stringify(p2));

	const pBad = parseModelResponse("完全不是JSON内容");
	check("容错解析：纯乱码返回 ok=false", pBad.ok === false);

	// 6. 业务校验：create/assign/update/move/merge + 防环 + 合并穿透 + 漏轮兜底 + 不污染原状态
	const w0 = createWorkingTree();
	const batch1 = {
		batchNo: 1,
		rounds: [
			{ key: "u1", qIndex: 0, q: 1, text: "RTMP 延迟高", label: "RTMP 延迟高" },
			{ key: "u2", qIndex: 1, q: 2, text: "GOP 突发包", label: "GOP 突发包" },
			{ key: "u3", qIndex: 2, q: 3, text: "继续", label: "继续" },
		],
	};
	const r1 = validateAndApplyOps(w0, batch1, [
		{ op: "create", id: "N1", title: "直播延迟", goal: "降低延迟", parent: null },
		{ op: "create", id: "N2", title: "GOP 缓存", goal: "处理突发包", parent: "N1" },
		{ op: "assign", q: 1, issue: "N1", uncertain: false, why: "" },
		{ op: "assign", q: 2, issue: "N2", uncertain: false, why: "" },
		// 故意漏掉 #3，验证兜底归入 #2 所属问题 I2 并标 uncertain
	]);
	check("原工作树不被污染", w0.issues.size === 0 && w0.rounds.size === 0);
	check("create/assign 分配正式 ID 并兜底漏轮", r1.working.issues.size === 2 && r1.working.rounds.get("u3")?.issueId === "I2" && r1.working.rounds.get("u3")?.uncertain === true && r1.fallbackCount === 1);

	// 目录与 Prompt 生成（含最近归档轮次）
	const batch2 = {
		batchNo: 2,
		rounds: [
			{ key: "u4", qIndex: 3, q: 4, text: "虚拟时钟", label: "虚拟时钟" },
			{ key: "u5", qIndex: 4, q: 5, text: "重复延迟问题", label: "重复延迟问题" },
		],
	};
	const prompt2 = buildBatchPrompt(r1.working, batch2, { allowExtraContext: true });
	check("Prompt 包含目录+最近轮次+本批+工具提示", prompt2.includes("I1 直播延迟") && prompt2.includes("I2 ⊂I1 GOP 缓存") && prompt2.includes("#3 [I2 GOP 缓存]") && prompt2.includes("read_round_context"));

	// 第 2 批：测试 move 防环、merge 迁移与别名穿透、跨批边界回修
	const r2 = validateAndApplyOps(r1.working, batch2, [
		{ op: "create", id: "N1", title: "临时重复节点", goal: "", parent: null },
		{ op: "assign", q: 4, issue: "N1", uncertain: false, why: "" },
		{ op: "move", issue: "I1", parent: "I2" }, // 非法环：I2 是 I1 子节点，应被拒
		{ op: "merge", from: "I1", into: "I2" }, // 非法合并进后代，应被拒
		{ op: "merge", from: "N1", into: "I2" }, // 合法合并：u4 迁移到 I2
		{ op: "assign", q: 5, issue: "N1", uncertain: false, why: "" }, // 引用已合并的 N1，自动穿透到 I2
		{ op: "assign", q: 3, issue: "I1", uncertain: false, why: "" }, // 修正最近边界轮次 #3
	]);
	check("防环拦截 move 与 merge-into-descendant", r2.working.issues.get("I1").parentId === null && r2.working.issues.get("I1").mergedInto === null && r2.warnings.some((w) => w.includes("环路")) && r2.warnings.some((w) => w.includes("后代")));
	check("合并迁移与别名穿透", r2.working.rounds.get("u4").issueId === "I2" && r2.working.rounds.get("u5").issueId === "I2" && r2.working.rounds.get("u3").issueId === "I1");

	// 紧凑目录切换
	const hugeWork = createWorkingTree();
	for (let i = 1; i <= 50; i++) {
		hugeWork.issues.set(`I${i}`, { id: `I${i}`, parentId: null, mergedInto: null, title: `问题标题很长很长_${i}`, goal: "非常详细的目标描述用于撑大字符预算以便触发紧凑目录切换逻辑", lastQ: i, lastPreview: "一条用于撑满字符长度的最近提问摘要" });
	}
	const compactCat = buildCatalog(hugeWork, { currentQ: 200, maxChars: 1200 });
	check("目录超限时切换紧凑格式仍保留全部节点", compactCat.includes("I1 问题标题") && compactCat.includes("I50 问题标题") && !compactCat.includes("目标:"));

	// 7. 跳过整批兜底 & 确定性收尾（剪空、计算 firstQ/lastQ）
	const emptyIssueWork = r2.working;
	emptyIssueWork.issues.set("I99", { id: "I99", parentId: null, mergedInto: null, title: "空问题", goal: "", lastQ: 0, lastPreview: "" });
	const fin = finalizeWorkingTree(emptyIssueWork);
	check("finalize 剪除已合并与空问题并计算范围", fin.issues.length === 2 && !fin.issues.some((i) => i.id === "I99" || i.id === "I3") && fin.issues[0].firstQ === 0 && fin.issues[0].lastQ === 4 && fin.lastKey === "u5");

	const trees = buildHierarchicalTrees(fin);
	check("层级树组装：1 根 2 问题 5 轮", trees.length === 1 && trees[0].id === "I1" && trees[0].issues.length === 2 && trees[0].issues[1].depth === 1 && trees[0].rounds.length === 5);

	// 跳过批次兜底
	const skipped = applyFallbackForBatch(r2.working, { batchNo: 3, rounds: [{ key: "u6", qIndex: 5, q: 6, label: "第六轮" }] });
	check("跳过失败批兜底归属上一轮并标待确认", skipped.working.rounds.get("u6").issueId === "I2" && skipped.working.rounds.get("u6").uncertain === true);

	if (failed) {
		console.error(`\n失败 ${failed} / 通过 ${passed}`);
		process.exit(1);
	}
	console.log(`\n全部通过（${passed} 项）`);
})();
