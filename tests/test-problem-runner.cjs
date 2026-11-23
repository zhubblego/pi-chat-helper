#!/usr/bin/env node
/**
 * test-problem-runner.cjs — 问题树运行器集成测试（接入 fake-pi.cjs 验证真实 RpcChild 生命周期）。
 *
 * 覆盖：
 *   1. 无副作用启动参数（--no-session / --no-mcp / --no-skills / --no-builtin-tools / -e problem-split-tool.ts）
 *   2. submit_problem_ops 工具结果提取 + 最终单字段落库 topic_tree
 *   3. 纯文本畸形 JSON（思考块 + 围栏 + 字段别名）回退解析
 *   4. 预算 token 闸门暂停 → 追加累计上限续跑完成
 *   5. 彻底乱码失败暂停 → 跳过失败批次兜底继续
 *   6. 全量重拆已有树停在 ready，取消不破坏原树，commit 才覆盖
 *   7. 增量分析仅处理新增轮次并复用既有问题
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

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

async function waitUntil(fn, timeoutMs = 4000) {
	const end = Date.now() + timeoutMs;
	while (Date.now() < end) {
		const value = fn();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 25));
	}
	return null;
}

(async () => {
	const { openStateDb } = await import("../trajectory-web/server/state-db.mjs");
	const { createProblemRunner, buildSplitPiArgs, isValidSplitModel } = await import("../trajectory-web/server/problem-runner.mjs");

	// 参数安全校验
	check("模型校验拦截 CLI 参数注入", !isValidSplitModel("--exec=bad/x") && !isValidSplitModel("no-slash") && isValidSplitModel("fake/fake-1"));
	const cliArgs = buildSplitPiArgs({ model: "fake/fake-1" });
	check(
		"启动参数包含全部无副作用隔离开关",
		cliArgs.includes("--no-session") &&
			cliArgs.includes("--no-extensions") &&
			cliArgs.includes("--no-mcp") &&
			cliArgs.includes("--no-skills") &&
			cliArgs.includes("--no-context-files") &&
			cliArgs.includes("--no-builtin-tools") &&
			cliArgs.includes("--thinking") &&
			cliArgs.some((a) => a.endsWith("problem-split-tool.ts")),
		cliArgs.join(" "),
	);
	const thinkingArgs = buildSplitPiArgs({ model: "fake/fake-1", thinking: "low" });
	check("拆分思考级别可配置且非法值回落 off", thinkingArgs[thinkingArgs.indexOf("--thinking") + 1] === "low" && buildSplitPiArgs({ model: "fake/fake-1", thinking: "bogus" })[buildSplitPiArgs({ model: "fake/fake-1" }).indexOf("--thinking") + 1] === "off");

	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "problem-runner-test-"));
	const fakePi = path.join(__dirname, "fixtures", "fake-pi.cjs");
	const traceFile = path.join(tmp, "trace.log");
	const db = openStateDb({ agentDir: tmp });

	const makeQuestions = (n, offset = 0) =>
		Array.from({ length: n }, (_, i) => ({
			key: `u${offset + i + 1}`,
			qIndex: offset + i,
			q: offset + i + 1,
			text: `第 ${offset + i + 1} 轮提问`,
			label: `第 ${offset + i + 1} 轮提问`,
		}));

	try {
		// ---- 场景 1：真实 RpcChild + fake-pi.cjs 工具回传模式（走真实 probeFirstPi 字段形状 ok/pi）----
		process.env.FAKE_PI_TRACE = traceFile;
		process.env.FAKE_PI_PROBLEM_MODE = "tool";
		const runnerReal = createProblemRunner({
			stateDb: db,
			probePi: async () => ({
				ok: true,
				pi: { cmd: process.execPath, argsPrefix: [fakePi], mode: true, kind: "env", display: fakePi },
			}),
		});
		const started1 = runnerReal.startJob({
			source: "pi",
			sessionId: "sess-1",
			questions: makeQuestions(6),
			model: "fake/fake-1",
			batchSize: 5,
			tokenLimit: 50000,
			allowExtraContext: true,
		});
		const done1 = await waitUntil(() => {
			const snap = runnerReal.getJob(started1.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		const stored1 = db.getTopicTree("pi", "sess-1");
		const traceText = fs.readFileSync(traceFile, "utf8");
		check("fake-pi 工具提交完成并汇总落库", done1?.status === "done" && stored1.rounds.length === 6 && stored1.issues.length >= 2 && stored1.lastKey === "u6", JSON.stringify({ done1, stored1 }));
		check("真实 spawn 带 --no-session 与额外上下文环境变量", traceText.includes("--no-session") && traceText.includes("problem-env:qs=1,2,3,4,5|extra=1"), traceText);
		const trace1 = db.listSplitTrace(started1.jobId);
		const toolEvent1 = trace1.flatMap((row) => row.payload?.events ?? []).find((event) => event.kind === "tool" && event.name === "submit_problem_ops");
		check(
			"拆分对话保留有序事件流与工具全文",
			trace1.length >= 1 && toolEvent1?.phase === "end" && typeof toolEvent1?.argsText === "string" && Boolean(toolEvent1?.resultText),
			JSON.stringify({ rows: trace1.length, events: trace1[0]?.payload?.events?.length, tool: toolEvent1 }),
		);

		// ---- 场景 2：纯文本 JSON 回退（思考块 + 围栏 + 别名）----
		process.env.FAKE_PI_PROBLEM_MODE = "text-json";
		const started2 = runnerReal.startJob({
			source: "pi",
			sessionId: "sess-text",
			questions: makeQuestions(3),
			model: "fake/fake-1",
			batchSize: 5,
			tokenLimit: 50000,
		});
		const done2 = await waitUntil(() => {
			const snap = runnerReal.getJob(started2.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		const stored2 = db.getTopicTree("pi", "sess-text");
		check("纯文本 JSON 回退解析并落库", done2?.status === "done" && stored2.rounds.length === 3 && stored2.issues[0]?.title === "后台布局", JSON.stringify({ done2, stored2 }));

		// ---- 场景 3：彻底乱码失败暂停 → 跳过失败批次用兜底继续 ----
		process.env.FAKE_PI_PROBLEM_MODE = "garbage";
		const started3 = runnerReal.startJob({
			source: "pi",
			sessionId: "sess-err",
			questions: makeQuestions(3),
			model: "fake/fake-1",
			batchSize: 5,
			tokenLimit: 50000,
		});
		const pausedErr = await waitUntil(() => {
			const snap = runnerReal.getJob(started3.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		check("乱码输出重试 1 次后进入 paused(error)", pausedErr?.status === "paused" && pausedErr?.pauseReason === "error", JSON.stringify(pausedErr));
		const pausedRow = db.getSplitJob(started3.jobId);
		const pausedTrace = db.listSplitTrace(started3.jobId);
		check(
			"暂停任务与临时对话已写入 SQLite",
			pausedRow?.status === "paused" && pausedRow?.pauseReason === "error" && pausedTrace.length >= 1 && pausedTrace.some((row) => row.payload?.inputChars > 0 && row.payload?.inputPreview),
			JSON.stringify({ pausedRow, traceRows: pausedTrace.length }),
		);
		const skipRes = runnerReal.continueJob(started3.jobId, { skipFailedBatch: true });
		const done3 = await waitUntil(() => {
			const snap = runnerReal.getJob(started3.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		const stored3 = db.getTopicTree("pi", "sess-err");
		check("跳过失败批后兜底落库且标待确认", skipRes.ok && done3?.status === "done" && stored3.rounds.length === 3 && stored3.rounds.every((r) => r.uncertain), JSON.stringify({ done3, stored3 }));
		check(
			"覆盖落库后对话保留在历史，任务摘要保留",
			db.listSplitTrace(started3.jobId).length >= 1 && db.getSplitJob(started3.jobId)?.status === "done" && db.listSplitTrace(started3.jobId).every((row) => row.payload?.inputText),
			JSON.stringify({ rows: db.listSplitTrace(started3.jobId).length }),
		);
		runnerReal.shutdown();
		delete process.env.FAKE_PI_PROBLEM_MODE;
		delete process.env.FAKE_PI_TRACE;

		// ---- 场景 4：预算闸门暂停 → 追加上限续跑 → 已有树停在 ready → commit 覆盖 ----
		let batchCalls = 0;
		const mockRunner = createProblemRunner({
			stateDb: db,
			runBatch: async ({ batch }) => {
				batchCalls++;
				return {
					tokensIn: 2500,
					tokensOut: 500,
					cost: 0.01,
					durationMs: 5,
					extraLookups: 0,
					toolOps: [
						...(batch.batchNo === 1 ? [{ op: "create", id: "N1", title: "新主问题", goal: "测试预算", parent: null }] : []),
						...batch.rounds.map((r) => ({ op: "assign", q: r.q, issue: batch.batchNo === 1 ? "N1" : "I1" })),
					],
					lastText: "",
				};
			},
		});

		// 对已有 sess-1 做全量重拆，先给只能跑完第 1 批的 tokenLimit
		const started4 = mockRunner.startJob({
			source: "pi",
			sessionId: "sess-1",
			questions: makeQuestions(10),
			existingTreesCount: 1,
			mode: "full",
			model: "fake/fake-1",
			batchSize: 5,
			tokenLimit: 4000,
		});
		const pausedBudget = await waitUntil(() => {
			const snap = mockRunner.getJob(started4.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		check(
			"预算不足在第 2 批前暂停且给出建议上限",
			pausedBudget?.status === "paused" && pausedBudget?.pauseReason === "budget" && pausedBudget?.processed === 5 && pausedBudget?.needLimit > 4000 && batchCalls === 1,
			JSON.stringify(pausedBudget),
		);
		// 追加累计上限续跑 → 因已有旧树，停在 ready 等待确认，此时 DB 仍是旧树
		const cont = mockRunner.continueJob(started4.jobId, { tokenLimit: pausedBudget.needLimit + 10000 });
		const ready4 = await waitUntil(() => {
			const snap = mockRunner.getJob(started4.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		const stillOld = db.getTopicTree("pi", "sess-1");
		check("追加上限后停在 ready 且旧树未被覆盖", cont.ok && ready4?.status === "ready" && stillOld.rounds.length === 6, JSON.stringify({ ready4, oldLen: stillOld.rounds.length }));
		const committed = mockRunner.commitJob(started4.jobId);
		const updated = db.getTopicTree("pi", "sess-1");
		check("commit 后原子写入新汇总树", committed.ok && updated.rounds.length === 10 && updated.issues[0].title === "新主问题", JSON.stringify(updated));

		// ---- 场景 5：增量分析仅处理新增 2 轮并保留原有 10 轮 ----
		const incJob = mockRunner.startJob({
			source: "pi",
			sessionId: "sess-1",
			questions: makeQuestions(2, 10),
			seedTree: { issues: updated.issues, rounds: updated.rounds },
			existingTreesCount: 1,
			mode: "incremental",
			model: "fake/fake-1",
			batchSize: 5,
			tokenLimit: 30000,
		});
		const incDone = await waitUntil(() => {
			const snap = mockRunner.getJob(incJob.jobId);
			return snap && snap.status !== "running" ? snap : null;
		});
		const afterInc = db.getTopicTree("pi", "sess-1");
		check("增量分析直接合并新轮次并落库", incDone?.status === "done" && afterInc.rounds.length === 12 && afterInc.lastKey === "u12", JSON.stringify({ incDone, len: afterInc.rounds.length, lastKey: afterInc.lastKey }));
		mockRunner.shutdown();
	} finally {
		db.close();
		fs.rmSync(tmp, { recursive: true, force: true });
	}

	if (failed) {
		console.error(`\n失败 ${failed} / 通过 ${passed}`);
		process.exit(1);
	}
	console.log(`\n全部通过（${passed} 项）`);
})();
