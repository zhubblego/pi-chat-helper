/**
 * problem-split-tool.ts — 问题树分析子进程专用扩展（无副作用、零落盘）。
 *
 * 环境变量（problem-runner spawn 每批隔离进程时注入）：
 *   PI_PROBLEM_EXPECTED_QS          本批必须归属的 1-based 轮次号（逗号分隔，用于即时自纠）
 *   PI_PROBLEM_ALLOW_EXTRA_CONTEXT  "1" 时注册只读工具 read_round_context（需用户前置授权）
 *   PI_PROBLEM_TRAJECTORY_FILE      当前会话轨迹文件绝对路径（仅限读取此单文件）
 *   PI_PROBLEM_SOURCE               "pi" | "codex"
 *   PI_PROBLEM_SESSION_ID           当前会话 id（与文件头校验一致）
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readFileSync, statSync } from "node:fs";
import { renderContextEvent } from "./server/context-render.mjs";
import { readTrajectoryProjection } from "./server/trajectory-reader.mjs";

const MAX_TRAJECTORY_BYTES = 32 * 1024 * 1024;
const MAX_EXTRA_LOOKUPS_PER_BATCH = 2;
const MAX_ROUNDS_PER_LOOKUP = 3;
const MAX_EVENT_CHARS = 1500;
const MAX_LOOKUP_TOTAL_CHARS = 4000;
const ALLOWED_KINDS = new Set(["user", "answer", "tool", "compaction"]);

function parseExpectedQs(): number[] {
	const raw = process.env.PI_PROBLEM_EXPECTED_QS ?? "";
	return raw
		.split(",")
		.map((s) => Number(s.trim()))
		.filter((n) => Number.isInteger(n) && n >= 1);
}

function assertTrajectorySafe(file: string, source: string, sessionId: string) {
	if (!file) throw new Error("read_round_context：缺少轨迹文件路径");
	const size = statSync(file).size;
	if (size > MAX_TRAJECTORY_BYTES) throw new Error("read_round_context：轨迹文件超过 32MB 限制");
	try {
		const firstLine = readFileSync(file, "utf8").split("\n", 1)[0];
		const header = JSON.parse(firstLine) as { id?: unknown; payload?: { id?: unknown } };
		const id = source === "codex" ? header?.payload?.id : header?.id;
		if (typeof id === "string" && id && sessionId && id !== sessionId) {
			throw new Error(`read_round_context：轨迹会话 ${id} 与目标 ${sessionId} 不一致`);
		}
	} catch (err) {
		if (String((err as Error)?.message ?? err).includes("不一致")) throw err;
	}
}

export default function (pi: ExtensionAPI) {
	let submitAttempts = 0;
	let extraLookups = 0;
	let cachedProjection: { questions?: Array<{ index?: number; events?: Array<Record<string, unknown>> }> } | null = null;

	const OpSchema = Type.Union([
		Type.Object({
			op: Type.Literal("create"),
			id: Type.String({ description: "本批唯一临时编号，如 N1、N2" }),
			title: Type.String({ description: "问题标题，<=20字且明确对象与目标" }),
			goal: Type.Optional(Type.String({ description: "问题目标描述，<=40字" })),
			parent: Type.Union([Type.String(), Type.Null()], { description: "父问题 ID（已有 I* 或本批 N*），根问题填 null" }),
		}),
		Type.Object({
			op: Type.Literal("assign"),
			q: Type.Integer({ minimum: 1, description: "输入中显示的 1-based 轮次号（如 #16 填 16）" }),
			issue: Type.String({ description: "归属的问题 ID（已有 I* 或本批 N*）" }),
			uncertain: Type.Optional(Type.Boolean({ description: "信息不足难以确认时填 true" })),
			why: Type.Optional(Type.String({ description: "uncertain 为 true 时说明原因" })),
		}),
		Type.Object({
			op: Type.Literal("update"),
			issue: Type.String({ description: "要修正标题或目标的已有问题 ID" }),
			title: Type.Optional(Type.String({ description: "更新后的标题" })),
			goal: Type.Optional(Type.String({ description: "更新后的目标" })),
		}),
		Type.Object({
			op: Type.Literal("move"),
			issue: Type.String({ description: "要调整层级的已有问题 ID" }),
			parent: Type.Union([Type.String(), Type.Null()], { description: "新父问题 ID，提为根填 null" }),
		}),
		Type.Object({
			op: Type.Literal("merge"),
			from: Type.String({ description: "被合并的重复问题 ID" }),
			into: Type.String({ description: "保留的目标问题 ID" }),
		}),
	]);

	pi.registerTool({
		name: "submit_problem_ops",
		label: "提交本批问题树变更",
		description: "提交本批全部轮次的问题归属与结构变更。每个本批轮次 #N 都必须有且仅有一条 assign。",
		promptSnippet: "submit_problem_ops: 提交本批问题树归属与收敛变更（结构化 JSON）",
		parameters: Type.Object({
			ops: Type.Array(OpSchema, { description: "按执行顺序排列的变更操作列表" }),
		}),
		async execute(_toolCallId, params) {
			const ops = Array.isArray(params?.ops) ? params.ops : [];
			const expectedQs = parseExpectedQs();
			const assignedQs = new Set<number>();
			for (const op of ops) {
				if (op && op.op === "assign" && Number.isInteger(op.q)) assignedQs.add(op.q);
			}
			const missing = expectedQs.filter((q) => !assignedQs.has(q));

			// 首次提交若遗漏本批轮次或为空：允许同批自纠 1 次
			if (submitAttempts === 0 && expectedQs.length > 0 && (ops.length === 0 || missing.length > 0)) {
				submitAttempts++;
				const preview = missing.slice(0, 12).map((q) => `#${q}`).join("、");
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: false,
								missingRounds: missing,
								message: `提交不完整，缺少 ${missing.length} 个轮次的 assign（${preview}${missing.length > 12 ? "…" : ""}）。请补齐后再次调用 submit_problem_ops。`,
							}),
						},
					],
					details: { accepted: false, missingRounds: missing, ops },
				};
			}

			submitAttempts++;
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							ok: true,
							count: ops.length,
							note: "本批结果已接收，请立即结束回复，不要再输出其它内容。",
						}),
					},
				],
				details: { accepted: true, ops },
			};
		},
	});

	// 仅在用户前置授权开启时注册只读上下文查阅工具，硬限 2 次/批
	if (process.env.PI_PROBLEM_ALLOW_EXTRA_CONTEXT === "1") {
		pi.registerTool({
			name: "read_round_context",
			label: "查阅指定轮次上下文",
			description: "仅在短回复指代不明时，按 1-based 轮次号只读查看本会话的 AI 回答、工具摘要、压缩摘要或完整提问。每批最多调用 2 次。",
			promptSnippet: "read_round_context: 按轮次只读查阅本会话的 AI 回答/工具/压缩摘要（每批限 2 次）",
			parameters: Type.Object({
				rounds: Type.Array(Type.Integer({ minimum: 1 }), {
					minItems: 1,
					maxItems: MAX_ROUNDS_PER_LOOKUP,
					description: "要查阅的 1-based 轮次号（每次最多 3 轮）",
				}),
				kinds: Type.Optional(
					Type.Array(
						Type.Union([
							Type.Literal("user"),
							Type.Literal("answer"),
							Type.Literal("tool"),
							Type.Literal("compaction"),
						]),
						{ description: "要查看的事件类型，默认 ['answer', 'tool']" },
					),
				),
			}),
			async execute(_toolCallId, params) {
				if (extraLookups >= MAX_EXTRA_LOOKUPS_PER_BATCH) {
					return {
						content: [
							{
								type: "text",
								text: `已达本批额外上下文查阅上限（${MAX_EXTRA_LOOKUPS_PER_BATCH} 次）。请立即基于已有信息调用 submit_problem_ops；仍无法判断的轮次请标记 uncertain: true。`,
							},
						],
						details: { limited: true, lookups: extraLookups },
					};
				}
				extraLookups++;
				const file = process.env.PI_PROBLEM_TRAJECTORY_FILE ?? "";
				const source = process.env.PI_PROBLEM_SOURCE ?? "pi";
				const sessionId = process.env.PI_PROBLEM_SESSION_ID ?? "";
				assertTrajectorySafe(file, source, sessionId);

				if (!cachedProjection) {
					cachedProjection = readTrajectoryProjection(source, file);
				}

				const requestedRounds = (Array.isArray(params?.rounds) ? params.rounds : [])
					.filter((n): n is number => Number.isInteger(n) && n >= 1)
					.slice(0, MAX_ROUNDS_PER_LOOKUP);
				const requestedKinds = (Array.isArray(params?.kinds) && params.kinds.length ? params.kinds : ["answer", "tool"]).filter((k) =>
					ALLOWED_KINDS.has(String(k)),
				);
				const kindSet = new Set(requestedKinds.length ? requestedKinds : ["answer", "tool"]);

				const byIndex = new Map<number, { index?: number; events?: Array<Record<string, unknown>> }>();
				for (const q of cachedProjection?.questions ?? []) {
					if (Number.isInteger(q?.index) && (q.index as number) >= 0) byIndex.set(q.index as number, q);
				}

				const blocks: string[] = [];
				let totalChars = 0;
				let truncated = false;
				for (const roundNo of requestedRounds) {
					const qObj = byIndex.get(roundNo - 1);
					if (!qObj) {
						blocks.push(`### 第 ${roundNo} 轮\n（未找到该轮次）`);
						continue;
					}
					const events = (qObj.events ?? []).filter((ev) => kindSet.has(String(ev?.kind ?? "")));
					if (!events.length) {
						blocks.push(`### 第 ${roundNo} 轮\n（该轮没有匹配的 ${[...kindSet].join("/")} 事件）`);
						continue;
					}
					const parts: string[] = [`### 第 ${roundNo} 轮`];
					for (const ev of events) {
						const rendered = renderContextEvent(ev, { maxChars: MAX_EVENT_CHARS });
						if (totalChars + rendered.length > MAX_LOOKUP_TOTAL_CHARS) {
							const remain = Math.max(0, MAX_LOOKUP_TOTAL_CHARS - totalChars);
							if (remain > 80) parts.push(`${rendered.slice(0, remain)}…（已达单次总长度上限）`);
							truncated = true;
							break;
						}
						parts.push(rendered);
						totalChars += rendered.length;
					}
					blocks.push(parts.join("\n"));
					if (truncated) break;
				}

				return {
					content: [{ type: "text", text: blocks.join("\n\n") || "（未读取到内容）" }],
					details: { lookups: extraLookups, rounds: requestedRounds, truncated },
				};
			},
		});
	}
}
