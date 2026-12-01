/**
 * problem-runner.mjs — 问题树拆分运行器（内存工作态 + 每批隔离 pi RPC 子 Agent + token 闸门）。
 *
 * 设计要点：
 *   - 每批启动独立、无历史对话的 pi RPC 子进程（--no-session --no-extensions --no-mcp --no-skills --no-builtin-tools），
 *     单批落入内存 WorkingTree 后立刻结束子进程并释放原始对话文本，绝不落盘宿主会话文件。
 *   - 过程态保存在服务端内存 Map（SplitJob），全部批次完成且经用户确认后，将终稿单次写入 state.db 的 topic_tree。
 *   - 每批的上下文、思考、输出与工具调用同时写入 state.db 的 problem_split_trace，作为拆分历史保留（丢弃草稿时才清理）。
 *   - 调用前做 token 闸门检查；超限时原地停在 paused(budget)，支持用户追加累计上限后从当前批次续跑。
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcChild } from "./chat-host.mjs";
import { probeFirstPi } from "./pi-binary.mjs";
import {
	SYSTEM_PROMPT,
	PROBLEM_TREE_VERSION,
	DEFAULT_BATCH_SIZE,
	applyFallbackForBatch,
	batchTokenCeiling,
	buildBatchPrompt,
	clampBatchSize,
	createWorkingTree,
	estimateRun,
	finalizeWorkingTree,
	parseModelResponse,
	planBatches,
	validateAndApplyOps,
} from "./problem-tree.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SPLIT_TOOL_PATH = join(HERE, "..", "problem-split-tool.ts");

const MODEL_RE = /^[a-zA-Z0-9._:@-]+\/[a-zA-Z0-9._:@/-]+$/;
/** 拆分可选的思考级别（off ＝ 不请求思考）；设置对话框下拉的 option 值与此一致（test-server 守卫）。 */
export const SPLIT_THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "max"]);
const THINKING_LEVELS = new Set(SPLIT_THINKING_LEVELS);
const BATCH_TIMEOUT_MS = 120_000;
const PAUSED_JOB_TTL_MS = 30 * 60_000;
const FINISHED_JOB_TTL_MS = 5 * 60_000;
const TRACE_TEXT_MAX = 200_000;
const TRACE_TOOL_MAX = 40;
const TRACE_EVENT_MAX = 200;

/** 严格校验 model 格式，防止 CLI 参数注入。 */
export function isValidSplitModel(value) {
	return typeof value === "string" && value.length <= 200 && !value.startsWith("-") && MODEL_RE.test(value);
}

/** 拆分时的模型思考级别（白名单，默认 off）。 */
export function isValidSplitThinking(value) {
	return typeof value === "string" && THINKING_LEVELS.has(value);
}

/** 从 agent_end.messages 中提取所有 assistant 的累计 usage、提交工具 ops 与兜底文本。 */
export function extractAgentEndResult(messages, streamedOps = null) {
	const list = Array.isArray(messages) ? messages : [];
	let tokensIn = 0;
	let tokensOut = 0;
	let cost = 0;
	let lastText = "";
	let toolOps = Array.isArray(streamedOps) ? streamedOps : null;

	for (const msg of list) {
		if (!msg || typeof msg !== "object") continue;
		if (msg.role === "assistant") {
			const u = msg.usage;
			if (u && typeof u === "object") {
				tokensIn += Math.max(0, Number(u.input ?? 0) || 0);
				tokensOut += Math.max(0, Number(u.output ?? 0) || 0);
				cost += Math.max(0, Number(u.cost?.total ?? 0) || 0);
			}
			const content = msg.content;
			if (typeof content === "string" && content.trim()) {
				lastText = content;
			} else if (Array.isArray(content)) {
				const textParts = content
					.filter((part) => part?.type === "text" && typeof part.text === "string")
					.map((part) => part.text);
				if (textParts.length) lastText = textParts.join("\n");
				// 某些实现里工具调用参数直接在 assistant content 的 toolCall 块中
				for (const part of content) {
					if (part?.type === "toolCall" && part.name === "submit_problem_ops" && Array.isArray(part.arguments?.ops)) {
						toolOps = part.arguments.ops;
					}
				}
			}
		} else if (msg.role === "toolResult" && msg.toolName === "submit_problem_ops") {
			if (Array.isArray(msg.details?.ops)) toolOps = msg.details.ops;
		}
	}

	return { tokensIn, tokensOut, cost, toolOps, lastText };
}

/**
 * 组装单批无副作用 pi RPC 启动参数。
 * 绝不落盘、不加载其它扩展/MCP/技能/上下文文件、禁用全部内置工具，仅挂专用 problem-split-tool.ts。
 */
export function buildSplitPiArgs({ model, systemPrompt = SYSTEM_PROMPT, toolPath = SPLIT_TOOL_PATH, thinking = "off" }) {
	if (!isValidSplitModel(model)) throw new Error("拆分模型标识不合法");
	const level = isValidSplitThinking(thinking) ? thinking : "off";
	return [
		"--no-session",
		"--no-extensions",
		"--no-mcp",
		"--no-skills",
		"--no-prompt-templates",
		"--no-themes",
		"--no-context-files",
		"--no-builtin-tools",
		"-na",
		"--thinking",
		level,
		"--model",
		model,
		"--system-prompt",
		systemPrompt,
		"-e",
		toolPath,
	];
}

/** 把工具参数/结果裁成短预览（避免把大对象塞进状态框与数据库）。 */
function previewOf(value, max = 1200) {
	if (value === null || value === undefined) return "";
	let text;
	if (typeof value === "string") text = value;
	else {
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
	}
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 完整文本（历史保留全文）；超长时截断并标注。 */
function fullTextOf(value, max) {
	if (value === null || value === undefined) return "";
	let text;
	if (typeof value === "string") text = value;
	else {
		try {
			text = JSON.stringify(value);
		} catch {
			text = String(value);
		}
	}
	return text.length > max ? `${text.slice(0, max)}\n…（已截断 ${text.length - max} 字）` : text;
}

/**
 * 使用独立 pi RPC 子进程执行单批推理；调用结束后立刻销毁子进程，保证跨批零上下文残留。
 */
async function runBatchWithPi({
	pi,
	model,
	prompt,
	batch,
	allowExtraContext,
	trajectoryFile,
	source,
	sessionId,
	signal,
	thinking = "off",
	attempt = 1,
	onTrace = null,
	timeoutMs = BATCH_TIMEOUT_MS,
	onPhase = () => {},
	log = () => {},
	env = process.env,
}) {
	const args = buildSplitPiArgs({ model, thinking });
	const childEnv = {
		...env,
		PI_PROBLEM_EXPECTED_QS: (batch.rounds ?? []).map((r) => r.q).join(","),
		PI_PROBLEM_ALLOW_EXTRA_CONTEXT: allowExtraContext ? "1" : "0",
		PI_PROBLEM_TRAJECTORY_FILE: allowExtraContext ? String(trajectoryFile ?? "") : "",
		PI_PROBLEM_SOURCE: String(source ?? ""),
		PI_PROBLEM_SESSION_ID: String(sessionId ?? ""),
	};
	onPhase("spawning", `正在启动第 ${batch.batchNo} 批隔离分析子进程…`);
	const child = new RpcChild({ pi, args, env: childEnv, log, name: `problem-batch-${batch.batchNo}` });
	child.start();

	let streamedOps = null;
	let extraLookups = 0;
	let streamedChars = 0;
	const startedAt = Date.now();

	// 临时对话：本批上下文 + 模型思考/输出 + 工具调用（每 1s 或新增 800 字符刷一次，工具事件立即刷）
	// 运行中只带预览，避免每次 upsert 重写大字段；批次结束时（full）才写入完整上下文与工具全文。
	const batchRounds = Array.isArray(batch.rounds) ? batch.rounds : [];
	const traceRange =
		batchRounds.length === 0
			? ""
			: batchRounds.length === 1
				? `#${batchRounds[0].q}`
				: `#${batchRounds[0].q}–#${batchRounds[batchRounds.length - 1].q}`;
	const traceSeq = batch.batchNo * 100 + attempt;
	let thinkingText = "";
	let resultText = "";
	const tools = [];
	// 有序的思考/工具事件流（与对话栏活动块同构，保留多段思考及其与工具调用的先后顺序）
	const traceEvents = [];
	let traceFlushAt = 0;
	let traceFlushSize = 0;
	const pushThinking = (delta) => {
		const last = traceEvents[traceEvents.length - 1];
		if (last?.kind === "thinking") {
			if (last.text.length < TRACE_TEXT_MAX) last.text += delta.slice(0, TRACE_TEXT_MAX - last.text.length);
			return;
		}
		if (traceEvents.length < TRACE_EVENT_MAX) traceEvents.push({ kind: "thinking", text: delta });
	};
	const tracePayload = (extra = {}) => {
		const { full = false, ...rest } = extra;
		return {
			batchNo: batch.batchNo,
			attempt,
			range: traceRange,
			rounds: batchRounds.length,
			inputChars: prompt.length,
			inputPreview: prompt.slice(0, 1200),
			...(full ? { inputText: prompt } : null),
			text: resultText,
			events: traceEvents.map((event) =>
				event.kind === "thinking"
					? { kind: "thinking", text: event.text }
					: {
							kind: "tool",
							name: event.name,
							toolCallId: event.toolCallId,
							phase: event.phase,
							isError: event.isError,
							argsPreview: event.argsPreview,
							resultPreview: event.resultPreview,
							...(full ? { argsText: event.argsText, resultText: event.resultText } : null),
							durationMs: event.durationMs,
						}),
			status: "running",
			...rest,
		};
	};
	const flushTrace = (force = false, extra = {}) => {
		if (!onTrace) return;
		const now = Date.now();
		const size = thinkingText.length + resultText.length;
		if (!force && now - traceFlushAt < 1000 && size - traceFlushSize < 800) return;
		if (!force && now - traceFlushAt < 200) return;
		traceFlushAt = now;
		traceFlushSize = size;
		try {
			onTrace({ seq: traceSeq, batchNo: batch.batchNo, attempt, payload: tracePayload(extra) });
		} catch (err) {
			log(`[problem-runner] 拆分对话写入失败：${err.message}`);
		}
	};
	const appendTrace = (field, delta) => {
		const current = field === "thinking" ? thinkingText : resultText;
		if (current.length >= TRACE_TEXT_MAX) return;
		const slice = delta.slice(0, TRACE_TEXT_MAX - current.length);
		if (field === "thinking") thinkingText += slice;
		else resultText += slice;
	};

	const onAbort = () => {
		void child.send({ type: "abort" }, { timeoutMs: 3000 }).catch(() => {});
		void child.close({ graceMs: 500 });
	};
	if (signal?.aborted) {
		await child.close({ graceMs: 200 });
		throw Object.assign(new Error("cancelled"), { cancelled: true });
	}
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		const outcome = await new Promise((resolvePromise, rejectPromise) => {
			let settled = false;
			const finish = (fn, value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				unsub();
				fn(value);
			};

			const timer = setTimeout(() => {
				void child.send({ type: "abort" }, { timeoutMs: 2000 }).catch(() => {});
				finish(rejectPromise, new Error(`第 ${batch.batchNo} 批模型响应超时（${Math.round(timeoutMs / 1000)}s）`));
			}, timeoutMs);

			const unsub = child.onEvent((event) => {
				if (event?.type === "message_update") {
					const update = event.assistantMessageEvent;
					const delta = update?.delta;
					if (typeof delta === "string" && delta) {
						streamedChars += delta.length;
						if (update?.type === "thinking_delta") {
							appendTrace("thinking", delta);
							pushThinking(delta);
						} else if (update?.type === "text_delta") appendTrace("text", delta);
						onPhase("streaming", `模型正在输出第 ${batch.batchNo} 批分析结果（已接收 ${streamedChars} 字符）…`);
						flushTrace();
					}
				} else if (event?.type === "tool_execution_start") {
					if (event.toolName === "read_round_context") {
						onPhase("tool_read_context", `模型正在查阅本会话额外上下文（第 ${extraLookups + 1}/2 次）…`);
					} else if (event.toolName === "submit_problem_ops") {
						onPhase("tool_submit_ops", `模型已提交第 ${batch.batchNo} 批结构化结果，正在校验…`);
					}
					const toolEvent = {
						kind: "tool",
						name: event.toolName ?? "tool",
						toolCallId: event.toolCallId ?? null,
						phase: "start",
						argsPreview: previewOf(event.args),
						argsText: fullTextOf(event.args, 20_000),
						startedAt: Date.now(),
					};
					tools.push(toolEvent);
					traceEvents.push(toolEvent);
					if (tools.length > TRACE_TOOL_MAX) tools.splice(0, tools.length - TRACE_TOOL_MAX);
					if (traceEvents.length > TRACE_EVENT_MAX) traceEvents.splice(0, traceEvents.length - TRACE_EVENT_MAX);
					flushTrace(true);
				} else if (event?.type === "tool_execution_end") {
					if (event.toolName === "submit_problem_ops" && Array.isArray(event.result?.details?.ops)) {
						streamedOps = event.result.details.ops;
					} else if (event.toolName === "read_round_context") {
						extraLookups++;
					}
					const target = [...tools]
						.reverse()
						.find((tool) => tool.phase !== "end" && (tool.toolCallId && tool.toolCallId === event.toolCallId ? true : tool.name === event.toolName));
					const ended =
						target ?? {
							kind: "tool",
							name: event.toolName ?? "tool",
							toolCallId: event.toolCallId ?? null,
							phase: "start",
							argsPreview: previewOf(event.args),
							argsText: fullTextOf(event.args, 20_000),
						};
					ended.phase = "end";
					ended.isError = event.isError === true;
					ended.resultPreview = previewOf(event.result, 2000);
					ended.resultText = fullTextOf(event.result, 20_000);
					if (ended.startedAt) ended.durationMs = Date.now() - ended.startedAt;
					if (!target) {
						tools.push(ended);
						traceEvents.push(ended);
					}
					if (tools.length > TRACE_TOOL_MAX) tools.splice(0, tools.length - TRACE_TOOL_MAX);
					if (traceEvents.length > TRACE_EVENT_MAX) traceEvents.splice(0, traceEvents.length - TRACE_EVENT_MAX);
					flushTrace(true);
				} else if (event?.type === "agent_end") {
					finish(resolvePromise, { messages: event.messages ?? [] });
				} else if (event?.type === "child_exit") {
					if (signal?.aborted) finish(rejectPromise, Object.assign(new Error("cancelled"), { cancelled: true }));
					else finish(rejectPromise, new Error(`pi 子进程异常退出（code=${event.code ?? "null"}）${event.stderr ? `：${event.stderr.slice(-180)}` : ""}`));
				} else if (event?.type === "child_error") {
					finish(rejectPromise, new Error(`pi 子进程启动失败：${event.message}`));
				}
			});

			onPhase("calling_model", `已发送第 ${batch.batchNo} 批提问给模型，等待响应…`);
			flushTrace(true);
			void child
				.send({ type: "prompt", message: prompt }, { timeoutMs: 30_000 })
				.catch((err) => finish(rejectPromise, err));
		});

		const extracted = extractAgentEndResult(outcome.messages, streamedOps);
		const durationMs = Date.now() - startedAt;
		flushTrace(true, {
			status: "done",
			full: true,
			tokensIn: extracted.tokensIn,
			tokensOut: extracted.tokensOut,
			cost: Number((extracted.cost || 0).toFixed(6)),
			durationMs,
			extraLookups,
			truncated: thinkingText.length >= TRACE_TEXT_MAX || resultText.length >= TRACE_TEXT_MAX,
		});
		return {
			...extracted,
			extraLookups,
			durationMs,
		};
	} catch (err) {
		flushTrace(true, {
			status: "error",
			full: true,
			error: String(err?.message ?? err).slice(0, 600),
			durationMs: Date.now() - startedAt,
		});
		throw err;
	} finally {
		signal?.removeEventListener("abort", onAbort);
		await child.close({ graceMs: 500 });
	}
}

/** 毫秒时间戳 → ISO（0 / 非数字 → null）。 */
const isoTimeOf = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);

/** 生成可安全返回前端的任务快照（不含大体积 working 对象，但带实时阶段、耗时与批次明细）。 */
export function jobSnapshot(job) {
	const spentTokens = (job.budget.tokensIn || 0) + (job.budget.tokensOut || 0);
	const now = Date.now();
	let liveIssues = 0;
	let liveRoots = 0;
	let liveUncertain = 0;
	if (job.working) {
		for (const iss of job.working.issues.values()) {
			if (iss.mergedInto) continue;
			liveIssues++;
			if (!iss.parentId) liveRoots++;
		}
		for (const r of job.working.rounds.values()) {
			if (r.uncertain) liveUncertain++;
		}
	} else if (job.finalized) {
		liveIssues = job.finalized.issues.length;
		liveRoots = job.finalized.issues.filter((i) => !i.parentId).length;
		liveUncertain = job.finalized.uncertainCount || 0;
	} else if (job.result) {
		liveIssues = job.result.issues ?? 0;
		liveRoots = job.result.trees ?? 0;
	}

	const treeCount =
		job.status === "done"
			? job.result?.trees ?? 0
			: job.status === "ready"
				? job.finalized?.issues?.filter((i) => !i.parentId).length ?? 0
				: liveRoots;
	const activeBatch = job.batches[job.nextBatchIdx] ?? null;
	const currentRange = activeBatch?.rounds?.length
		? activeBatch.rounds.length === 1
			? `#${activeBatch.rounds[0].q}`
			: `#${activeBatch.rounds[0].q}–#${activeBatch.rounds[activeBatch.rounds.length - 1].q}`
		: "";
	const refEnd = job.finishedAt || now;

	return {
		jobId: job.id,
		source: job.source,
		sessionId: job.sessionId,
		mode: job.mode,
		model: job.model,
		batchSize: job.batchSize,
		allowExtraContext: job.allowExtraContext,
		status: job.status,
		stage: job.stage,
		livePhase: job.livePhase ?? job.stage,
		liveDetail: job.liveDetail ?? "",
		currentRange,
		attempt: job.currentAttempt ?? 1,
		pauseReason: job.pauseReason,
		batch: Math.min(job.nextBatchIdx + (job.status === "running" ? 1 : 0), job.batches.length),
		batches: job.batches.length,
		processed: job.processedRounds,
		total: job.totalRounds,
		elapsedMs: job.startedAt ? Math.max(0, refEnd - job.startedAt) : 0,
		batchElapsedMs: job.status === "running" && job.batchStartedAt ? Math.max(0, now - job.batchStartedAt) : 0,
		tokensIn: job.budget.tokensIn,
		tokensOut: job.budget.tokensOut,
		tokensUsed: spentTokens,
		tokenLimit: job.budget.tokenLimit,
		needLimit: job.budget.needLimit,
		cost: Number((job.budget.cost || 0).toFixed(6)),
		trees: treeCount,
		issues: job.status === "done" ? job.result?.issues ?? 0 : liveIssues,
		subIssues: Math.max(0, liveIssues - liveRoots),
		uncertain: liveUncertain,
		existing: job.existing,
		batchStats: (job.batchStats ?? []).slice(-10),
		warnings: job.warnings.length,
		warningMessages: job.warnings.slice(-5).map((w) => w.message),
		error: job.error,
		thinking: job.thinking ?? "off",
		traceSeq: job.traceSeq ?? 0,
		traceRows: job.traceRows ?? 0,
		currentInputChars: job.currentInputChars ?? 0,
		startedAt: isoTimeOf(job.startedAt),
		finishedAt: isoTimeOf(job.finishedAt),
		fromHistory: false,
	};
}

/**
 * 创建问题树运行器实例（管理内存 SplitJob 池与生命周期）。
 * @param {{
 *   stateDb: object,
 *   probePi?: () => Promise<{ok:boolean, candidate?:object, error?:string}>,
 *   runBatch?: (ctx: object) => Promise<object>,
 *   log?: (message: string) => void,
 *   batchTimeoutMs?: number,
 * }} deps
 */
export function createProblemRunner(deps) {
	const stateDb = deps.stateDb;
	const log = deps.log ?? (() => {});
	const batchTimeoutMs = deps.batchTimeoutMs ?? BATCH_TIMEOUT_MS;
	const jobs = new Map();
	let cachedPi = null;

	const resolvePiBinary = async () => {
		if (cachedPi) return cachedPi;
		if (deps.pi) {
			cachedPi = deps.pi;
			return cachedPi;
		}
		const probeOptions = { hostEntry: deps.hostEntry };
		const probed = deps.probePi ? await deps.probePi(probeOptions) : await probeFirstPi(probeOptions);
		const resolved = probed?.pi ?? probed?.candidate ?? null;
		if (!probed?.ok || !resolved) {
			throw new Error(probed?.error ?? "未找到可用的 pi 可执行文件，无法调用模型拆分");
		}
		cachedPi = resolved;
		return cachedPi;
	};

	const releaseHeavyMemory = (job) => {
		job.working = null;
		job.batches = [];
		job.finalized = null;
	};

	const isoOf = isoTimeOf;

	/** 把内存任务投影成 summary 行写进 SQLite（运行中每次状态变化都更新）。 */
	const saveJobRow = (job) => {
		if (!stateDb?.saveSplitJob) return;
		const issues = job.finalized?.issues?.length ?? job.result?.issues ?? job.working?.issues?.size ?? 0;
		const trees = job.finalized?.issues?.filter((item) => !item?.parentId).length ?? job.result?.trees ?? 0;
		try {
			stateDb.saveSplitJob({
				jobId: job.id,
				source: job.source,
				sessionId: job.sessionId,
				mode: job.mode,
				model: job.model,
				batchSize: job.batchSize,
				allowExtraContext: job.allowExtraContext,
				thinking: job.thinking,
				status: job.status,
				stage: job.stage,
				pauseReason: job.pauseReason,
				error: job.error,
				processed: job.processedRounds,
				total: job.totalRounds,
				batches: job.batches.length || job.batchStats.length,
				trees,
				issues,
				tokensIn: job.budget.tokensIn,
				tokensOut: job.budget.tokensOut,
				cost: job.budget.cost,
				startedAt: isoOf(job.startedAt),
				finishedAt: isoOf(job.finishedAt),
			});
		} catch (err) {
			log(`[problem-runner] 拆分任务落库失败：${err.message}`);
		}
	};

	/** 丢弃草稿：删除临时对话（确认覆盖/直接落库则保留为历史）。 */
	const dropJobTrace = (jobId) => {
		if (!stateDb?.deleteSplitTrace) return;
		try {
			stateDb.deleteSplitTrace(jobId);
		} catch (err) {
			log(`[problem-runner] 清理拆分临时对话失败：${err.message}`);
		}
	};

	/** 数据库里的历史任务转成与运行中一致的快照形状（无内存工作态）。 */
	const historySnapshot = (row) => {
		const startedAt = Date.parse(row.startedAt ?? "") || 0;
		const finishedAt = Date.parse(row.finishedAt ?? "") || 0;
		const now = Date.now();
		return {
			jobId: row.jobId,
			source: row.source,
			sessionId: row.sessionId,
			mode: row.mode,
			model: row.model,
			batchSize: row.batchSize,
			allowExtraContext: Boolean(row.allowExtraContext),
			thinking: row.thinking ?? "off",
			status: row.status,
			stage: row.stage,
			livePhase: row.stage,
			liveDetail: "",
			currentRange: "",
			attempt: 1,
			pauseReason: row.pauseReason,
			batch: row.batches,
			batches: row.batches,
			processed: row.processed,
			total: row.total,
			elapsedMs: startedAt ? Math.max(0, (finishedAt || now) - startedAt) : 0,
			batchElapsedMs: 0,
			tokensIn: row.tokensIn,
			tokensOut: row.tokensOut,
			tokensUsed: (row.tokensIn || 0) + (row.tokensOut || 0),
			tokenLimit: 0,
			needLimit: null,
			cost: row.cost,
			trees: row.trees,
			issues: row.issues,
			subIssues: Math.max(0, (row.issues || 0) - (row.trees || 0)),
			uncertain: 0,
			existing: 0,
			batchStats: [],
			warnings: 0,
			warningMessages: [],
			error: row.error,
			traceSeq: 0,
			traceCount: row.traceCount ?? 0,
			traceRows: row.traceCount ?? 0,
			currentInputChars: 0,
			startedAt: row.startedAt,
			finishedAt: row.finishedAt,
			fromHistory: true,
		};
	};

	const pruneJobs = () => {
		const now = Date.now();
		for (const [id, job] of jobs) {
			if (job.status === "running") continue;
			const ttl = job.status === "paused" || job.status === "ready" ? PAUSED_JOB_TTL_MS : FINISHED_JOB_TTL_MS;
			const refTime = job.finishedAt || job.updatedAt || now;
			if (now - refTime > ttl) {
				releaseHeavyMemory(job);
				jobs.delete(id);
			}
		}
	};

	const sessionKeyOf = (source, sessionId) => `${source}\u0000${sessionId}`;

	const findActiveJobForSession = (source, sessionId) => {
		pruneJobs();
		const target = sessionKeyOf(source, sessionId);
		for (const job of jobs.values()) {
			if (sessionKeyOf(job.source, job.sessionId) === target && (job.status === "running" || job.status === "paused" || job.status === "ready")) {
				return job;
			}
		}
		return null;
	};

	const estimateRemainingTokens = (job) => {
		const remaining = job.batches.slice(job.nextBatchIdx);
		let raw = 0;
		for (const b of remaining) raw += (b.estIn || 0) + (b.estOut || 0);
		return Math.ceil(raw * (job.budget.calibrationRatio || 1));
	};

	/** 核心异步推进循环：逐批检查预算闸门 → 调用子 Agent → 四级容错解析 → 写内存 working。 */
	const driveJob = async (job, options = {}) => {
		const runOneBatch = deps.runBatch ?? runBatchWithPi;
		// 同步切换为 running，避免调用方在第一个 await 前读到旧的 paused 状态
		job.status = "running";
		job.stage = "analyze";
		job.pauseReason = null;
		job.error = null;
		job.budget.needLimit = null;
		job.controller = new AbortController();
		job.updatedAt = Date.now();
		saveJobRow(job);

		try {
			let pi = null;
			if (!deps.runBatch) pi = await resolvePiBinary();
			while (job.nextBatchIdx < job.batches.length) {
				if (job.controller.signal.aborted) {
					job.status = "paused";
					job.stage = "paused";
					job.pauseReason = "cancel";
					job.updatedAt = Date.now();
					saveJobRow(job);
					return;
				}

				const batch = job.batches[job.nextBatchIdx];

				// 若用户显式选择「跳过当前失败批次并用兜底归属继续」
				if (options.skipBatchIdx === job.nextBatchIdx) {
					const fallback = applyFallbackForBatch(job.working, batch);
					job.working = fallback.working;
					for (const msg of fallback.warnings) job.warnings.push({ batchNo: batch.batchNo, message: msg });
					job.processedRounds += batch.rounds.length;
					job.nextBatchIdx++;
					job.updatedAt = Date.now();
					options.skipBatchIdx = -1;
					continue;
				}

				// 1. 调用前 token 闸门（与 estimateRun 使用同一 batchTokenCeiling 公式）
				const ratio = job.budget.calibrationRatio || 1;
				const estIn = Math.ceil((batch.estIn || 1200) * ratio);
				const estOut = Math.ceil((batch.estOut || 800) * ratio);
				const spent = job.budget.tokensIn + job.budget.tokensOut;
				const requiredCeiling = spent + batchTokenCeiling(estIn, estOut);
				if (requiredCeiling > job.budget.tokenLimit) {
					const remain = estimateRemainingTokens(job);
					job.budget.needLimit = Math.max(requiredCeiling, Math.ceil(spent + remain * 1.2));
					job.status = "paused";
					job.stage = "paused";
					job.livePhase = "paused";
					job.liveDetail = `已达预算闸门（预计还需约 ${remain} tokens），等待提高累计上限`;
					job.pauseReason = "budget";
					job.updatedAt = Date.now();
					saveJobRow(job);
					return;
				}

				// 2. 构造本批 Prompt（仅依赖内存 WorkingTree，独立无状态）
				job.batchStartedAt = Date.now();
				job.currentAttempt = 1;
				job.livePhase = "calling_model";
				job.liveDetail = `准备分析第 ${batch.batchNo}/${job.batches.length} 批（共 ${batch.rounds.length} 轮）…`;
				const prompt = buildBatchPrompt(job.working, batch, { allowExtraContext: job.allowExtraContext });
				let result = null;
				let appliedResult = null;
				let lastParseErr = "";
				let totalBatchIn = 0;
				let totalBatchOut = 0;
				let totalBatchCost = 0;
				let totalDurationMs = 0;
				let totalExtraLookups = 0;

				// 最多 1 次带错因的定向重试（同样受 token 闸门约束）
				for (let attempt = 0; attempt < 2; attempt++) {
					job.currentAttempt = attempt + 1;
					if (attempt === 1) {
						const retrySpent = job.budget.tokensIn + job.budget.tokensOut;
						const retryCeiling = retrySpent + batchTokenCeiling(estIn, estOut);
						if (retryCeiling > job.budget.tokenLimit) {
							const remain = estimateRemainingTokens(job);
							job.budget.needLimit = Math.max(retryCeiling, Math.ceil(retrySpent + remain * 1.2));
							job.status = "paused";
							job.stage = "paused";
							job.livePhase = "paused";
							job.liveDetail = "格式重试前触达 token 上限，等待提高累计上限";
							job.pauseReason = "budget";
							job.updatedAt = Date.now();
							saveJobRow(job);
							return;
						}
						job.livePhase = "retrying";
						job.liveDetail = `第 ${batch.batchNo} 批输出格式异常，正在进行定向重试（2/2）…`;
					}

					const attemptPrompt =
						attempt === 0
							? prompt
							: `${prompt}\n\n【格式纠错】上一次输出存在错误（${lastParseErr}）。请严格调用 submit_problem_ops 或只输出合法 JSON 对象 {"ops":[...]}，并确保本批每个 #N 都有且仅有一条 assign。`;

					result = await runOneBatch({
						pi,
						model: job.model,
						prompt: attemptPrompt,
						batch,
						allowExtraContext: job.allowExtraContext,
						trajectoryFile: job.trajectoryFile,
						source: job.source,
						sessionId: job.sessionId,
						signal: job.controller.signal,
						thinking: job.thinking,
						attempt: attempt + 1,
						onTrace: (entry) => {
							job.traceSeq = Math.max(job.traceSeq, entry.seq);
							job.currentInputChars = Number(entry.payload?.inputChars) || job.currentInputChars;
							job.updatedAt = Date.now();
							if (!stateDb?.upsertSplitTrace) return;
							try {
								stateDb.upsertSplitTrace(job.id, entry);
							} catch (err) {
								log(`[problem-runner] 拆分对话落库失败：${err.message}`);
							}
						},
						timeoutMs: batchTimeoutMs,
						onPhase: (phase, detail) => {
							job.livePhase = phase;
							job.liveDetail = detail;
							job.updatedAt = Date.now();
						},
						log,
					});

					const callIn = Math.max(0, Number(result?.tokensIn ?? 0) || 0);
					const callOut = Math.max(0, Number(result?.tokensOut ?? 0) || 0);
					const callCost = Math.max(0, Number(result?.cost ?? 0) || 0);
					totalBatchIn += callIn;
					totalBatchOut += callOut;
					totalBatchCost += callCost;
					totalDurationMs += Math.max(0, Number(result?.durationMs ?? 0) || 0);
					totalExtraLookups += Math.max(0, Number(result?.extraLookups ?? 0) || 0);

					job.budget.tokensIn += callIn;
					job.budget.tokensOut += callOut;
					job.budget.cost += callCost;

					// 优先使用工具回传的结构化 ops，其次解析最后一条 assistant 文本
					const rawSource = Array.isArray(result?.toolOps) ? result.toolOps : result?.lastText ?? "";
					const parsed = parseModelResponse(rawSource);
					if (!parsed.ok) {
						lastParseErr = parsed.error || "无法解析 JSON";
						continue;
					}

					// 先试算不带兜底的真实覆盖率；若覆盖率 < 50% 且还有重试机会，做定向重试
					const trial = validateAndApplyOps(job.working, batch, parsed.ops, { applyFallback: false });
					if (trial.coverageRatio < 0.5 && attempt === 0 && batch.rounds.length >= 2) {
						lastParseErr = `仅覆盖了 ${Math.round(trial.coverageRatio * 100)}% 的本批轮次（缺失 ${trial.missingQs.slice(0, 8).map((q) => `#${q}`).join("、")}）`;
						continue;
					}

					// 覆盖率达标（或已重试一次）：应用并补齐少量漏轮兜底
					appliedResult = validateAndApplyOps(job.working, batch, parsed.ops, { applyFallback: true });
					for (const msg of parsed.warnings) job.warnings.push({ batchNo: batch.batchNo, message: msg });
					break;
				}

				if (!appliedResult) {
					// 重试仍彻底不可解析：保留前序所有成功批次，进入 paused(error)
					job.status = "paused";
					job.stage = "paused";
					job.pauseReason = "error";
					job.error = `第 ${batch.batchNo} 批模型输出格式异常（${lastParseErr}），可重试、换模型或跳过继续`;
					job.updatedAt = Date.now();
					saveJobRow(job);
					return;
				}

				// 3. 更新内存工作树，随即丢弃本批原始响应与 ops
				job.working = appliedResult.working;
				for (const msg of appliedResult.warnings) job.warnings.push({ batchNo: batch.batchNo, message: msg });
				job.batchStats.push({
					batchNo: batch.batchNo,
					rounds: batch.rounds.length,
					tokensIn: totalBatchIn,
					tokensOut: totalBatchOut,
					cost: Number(totalBatchCost.toFixed(6)),
					durationMs: totalDurationMs,
					extraLookups: totalExtraLookups,
				});

				// 4. 滚动校正后续批次估算比值
				const estRaw = (batch.estIn || 1) + (batch.estOut || 1);
				const actual = totalBatchIn + totalBatchOut;
				if (actual > 0 && estRaw > 0) {
					const observed = Math.min(3, Math.max(0.35, actual / estRaw));
					job.budget.calibrationRatio = job.budget.calibrationRatio * 0.5 + observed * 0.5;
				}

				job.processedRounds += batch.rounds.length;
				job.nextBatchIdx++;
				job.updatedAt = Date.now();
				saveJobRow(job);
			}

			// 全部批次完成：确定性收尾汇总
			job.stage = "finalize";
			const finalized = finalizeWorkingTree(job.working);
			job.finalized = finalized;

			if (job.existing > 0 && job.mode === "full") {
				// 已有正式树的全量重拆：先停在 ready 等用户弹窗确认覆盖
				job.status = "ready";
				job.stage = "ready";
				job.updatedAt = Date.now();
				saveJobRow(job);
				return;
			}

			// 首次拆分 或 增量分析：直接原子落库
			persistJobToDb(job);
		} catch (err) {
			if (err?.cancelled || job.controller.signal.aborted) {
				job.status = "paused";
				job.stage = "paused";
				job.pauseReason = "cancel";
				job.updatedAt = Date.now();
				saveJobRow(job);
				return;
			}
			job.status = "paused";
			job.stage = "paused";
			job.pauseReason = "error";
			job.error = err?.message ?? String(err);
			job.updatedAt = Date.now();
			saveJobRow(job);
		} finally {
			pruneJobs();
		}
	};

	const persistJobToDb = (job) => {
		const finalized = job.finalized;
		if (!finalized) throw new Error("没有可落库的终稿数据");
		const stats = {
			processed: finalized.rounds.length,
			total: finalized.rounds.length,
			batches: job.batchStats.length,
			tokensIn: job.budget.tokensIn,
			tokensOut: job.budget.tokensOut,
			cost: Number((job.budget.cost || 0).toFixed(6)),
			uncertainCount: finalized.uncertainCount,
			warningsCount: job.warnings.length,
		};
		const result = stateDb.saveTopicTree(job.source, job.sessionId, {
			version: PROBLEM_TREE_VERSION,
			model: job.model,
			batchSize: job.batchSize,
			lastKey: finalized.lastKey,
			issues: finalized.issues,
			rounds: finalized.rounds,
			stats,
		});
		job.result = result;
		job.status = "done";
		job.stage = "done";
		job.pauseReason = null;
		job.error = null;
		job.finishedAt = Date.now();
		releaseHeavyMemory(job);
		// 正式树已写入：临时对话转为历史记录保留（上下文/思考/工具全文可回看）
		saveJobRow(job);
		return result;
	};

	/** 启动新的全量或增量拆分任务。 */
	function startJob({
		source,
		sessionId,
		trajectoryFile = "",
		questions,
		seedTree = null,
		existingTreesCount = 0,
		mode = "full",
		model,
		batchSize = DEFAULT_BATCH_SIZE,
		tokenLimit,
		allowExtraContext = false,
		thinking = "off",
	}) {
		pruneJobs();
		if (!isValidSplitModel(model)) throw new Error("请先在设置中选择有效的拆分模型");
		const limit = Math.floor(Number(tokenLimit));
		if (!Number.isFinite(limit) || limit <= 0) throw new Error("tokenLimit 必须为正整数");
		if (!Array.isArray(questions) || !questions.length) throw new Error("当前会话没有可分析的用户提问");

		// 结束同会话可能残留的旧草稿任务
		const prev = findActiveJobForSession(source, sessionId);
		if (prev) {
			prev.controller.abort();
			prev.status = "cancelled";
			prev.finishedAt = Date.now();
			releaseHeavyMemory(prev);
			jobs.delete(prev.id);
		}

		const clampedBatch = clampBatchSize(batchSize);
		const planned = planBatches(questions, { batchSize: clampedBatch });
		const est = estimateRun(questions, {
			batchSize: clampedBatch,
			allowExtraContext,
			existingIssuesCount: seedTree?.issues?.length ?? 0,
		});
		const batches = planned.map((b, idx) => ({
			...b,
			estIn: est.perBatch[idx]?.estIn ?? 1200,
			estOut: est.perBatch[idx]?.estOut ?? 800,
		}));

		const job = {
			id: `treejob-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
			source,
			sessionId,
			trajectoryFile,
			mode: mode === "incremental" && seedTree ? "incremental" : "full",
			model,
			batchSize: clampedBatch,
			allowExtraContext: allowExtraContext === true,
			thinking: isValidSplitThinking(thinking) ? thinking : "off",
			status: "running",
			stage: "analyze",
			livePhase: "init",
			liveDetail: "正在初始化问题树拆分任务…",
			currentAttempt: 1,
			startedAt: Date.now(),
			batchStartedAt: Date.now(),
			pauseReason: null,
			error: null,
			batches,
			nextBatchIdx: 0,
			totalRounds: questions.length,
			processedRounds: 0,
			existing: existingTreesCount,
			budget: {
				tokenLimit: limit,
				tokensIn: 0,
				tokensOut: 0,
				cost: 0,
				calibrationRatio: 1.0,
				needLimit: null,
			},
			working: createWorkingTree(mode === "incremental" ? seedTree : null),
			warnings: [],
			batchStats: [],
			finalized: null,
			result: null,
			controller: new AbortController(),
			updatedAt: Date.now(),
			finishedAt: 0,
			traceSeq: 0,
			traceRows: 0,
			currentInputChars: 0,
		};

		jobs.set(job.id, job);
		saveJobRow(job);
		void driveJob(job);
		return jobSnapshot(job);
	}

	/** 从 paused 态续跑：可提高累计 token 上限、换模型、或跳过当前失败批次用兜底归属继续。 */
	function continueJob(jobId, { tokenLimit, model, skipFailedBatch = false } = {}) {
		const job = jobs.get(String(jobId ?? ""));
		if (!job) return { error: "任务不存在或已过期", status: 404 };
		if (job.status !== "paused") return { error: `任务当前状态为 ${job.status}，无法续跑`, status: 409 };
		if (!job.working) return { error: "任务内存状态已释放，请重新发起拆分", status: 410 };

		if (tokenLimit !== undefined && tokenLimit !== null) {
			const nextLimit = Math.floor(Number(tokenLimit));
			if (!Number.isFinite(nextLimit) || nextLimit <= 0) return { error: "tokenLimit 必须为正整数", status: 400 };
			job.budget.tokenLimit = nextLimit;
		}
		if (model !== undefined && model !== null && model !== "") {
			if (!isValidSplitModel(model)) return { error: "拆分模型标识不合法", status: 400 };
			job.model = model;
		}

		const skipBatchIdx = skipFailedBatch ? job.nextBatchIdx : -1;
		void driveJob(job, { skipBatchIdx });
		return { ok: true, snapshot: jobSnapshot(job) };
	}

	/** 确认覆盖：把内存 ready 终稿汇总写入 topic_tree。 */
	function commitJob(jobId) {
		const job = jobs.get(String(jobId ?? ""));
		if (!job) return { error: "任务不存在", status: 404 };
		if (job.status !== "ready" || !job.finalized) return { error: `任务状态不是 ready：${job.status}`, status: 409 };
		persistJobToDb(job);
		return { ok: true, snapshot: jobSnapshot(job) };
	}

	/** 取消或丢弃草稿任务。 */
	function cancelJob(jobId, { discard = false } = {}) {
		const job = jobs.get(String(jobId ?? ""));
		if (!job) return { error: "任务不存在", status: 404 };
		job.controller.abort();
		if (discard || job.status === "ready" || job.status === "paused") {
			job.status = "cancelled";
			job.stage = "cancelled";
			job.pauseReason = null;
			job.updatedAt = Date.now();
			job.finishedAt = Date.now();
			releaseHeavyMemory(job);
			dropJobTrace(job.id);
		} else if (job.status === "running") {
			job.status = "paused";
			job.stage = "paused";
			job.pauseReason = "cancel";
			job.updatedAt = Date.now();
		}
		saveJobRow(job);
		return { ok: true, snapshot: jobSnapshot(job) };
	}

	/** 优先读内存任务；内存已回收（服务重启/超过保留期）时回落到 SQLite 历史。 */
	function getJob(jobId) {
		pruneJobs();
		const job = jobs.get(String(jobId ?? ""));
		if (job) return jobSnapshot(job);
		if (!stateDb?.getSplitJob) return null;
		let row = null;
		try {
			row = stateDb.getSplitJob(jobId);
		} catch (err) {
			log(`[problem-runner] 读取拆分历史失败：${err.message}`);
			return null;
		}
		return row ? historySnapshot(row) : null;
	}

	function getSessionActiveJob(source, sessionId) {
		const job = findActiveJobForSession(source, sessionId);
		return job ? jobSnapshot(job) : null;
	}

	function shutdown() {
		for (const job of jobs.values()) {
			job.controller.abort();
			releaseHeavyMemory(job);
		}
		jobs.clear();
	}

	return {
		startJob,
		continueJob,
		commitJob,
		cancelJob,
		getJob,
		getSessionActiveJob,
		shutdown,
	};
}
