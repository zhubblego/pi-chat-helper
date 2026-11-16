/**
 * trajectory-web — 轨迹观察扩展（TUI 侧）。
 *
 * 服务入口只有分离模式：`/chat-helper start [端口] | stop | status` 拉起独立后台
 * （main.mjs，detached，TUI 退出不死；start 先停后起保证只有一个后台），默认端口 7788。
 * 原 `/deepseek-trail`（进程内服务）已退役（P4）。
 *
 * 本文件保留的 TUI 侧职责：
 *   - console-bridge：注册本 TUI 控制台（心跳），向分离服务提供裁剪回调（/crop）、
 *     工具归属（/tool-origins）、转发与聚焦信号；
 *   - 模型上下文裁剪：custom 条目持久化 + context 事件过滤（每次 LLM 调用前剔轮/剔条目）；
 *   - 会话切换时恢复裁剪状态并刷新桥注册。
 *
 * 设计：
 *   - 裁剪状态挂在 globalThis：pi 换会话（new/resume/fork）会重建扩展 runtime，
 *     指纹集合要跨 runtime 复用；桥注册随心跳续期，退出时注销。
 *
 * 部署（本仓库是源码主本）：
 *   cp -r trajectory-web ~/.pi/agent/extensions/     # 目录即扩展（index.ts 为入口）
 * 开发时可直接加载：
 *   pi -ne -e .                                      # 仓库根聚合入口（见 ../index.ts）
 *   pi -e ./trajectory-web/index.ts
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, join, resolve as resolvePath } from "node:path";
import { createConsoleBridge } from "./server/console-bridge.mjs";
import { registerChatHelperCommand } from "./service-command";
// 裁剪纯函数单一实现（与服务端共用）：这里 re-export 维持对外 API 不变。
// 声明文件 server/crop-state.d.mts（tsconfig files 已登记），供本文件的类型化导入。。
import {
	CROPPED_CUSTOM_TYPE,
	HIDDEN_CUSTOM_TYPE,
	croppedIdsFromEntries,
	filterCroppedMessages,
	filterHiddenMessages,
	fingerprintOfContent,
	hiddenIdsFromEntries,
	userEntryIdOfQIndex,
} from "./server/crop-state.mjs";

export {
	CROPPED_CUSTOM_TYPE,
	HIDDEN_CUSTOM_TYPE,
	croppedIdsFromEntries,
	filterCroppedMessages,
	filterHiddenMessages,
	fingerprintOfContent,
	hiddenIdsFromEntries,
	userEntryIdOfQIndex,
} from "./server/crop-state.mjs";

/** pi agent 目录：尊重 PI_CODING_AGENT_DIR（与 pi 自身一致）。 */
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ? resolvePath(process.env.PI_CODING_AGENT_DIR) : join(homedir(), ".pi", "agent");

// ---------------------------------------------------------------------------
// 模型上下文裁剪（轨迹页剪刀联动）：custom 条目 / context_edit 持久化 + context 事件过滤
// ---------------------------------------------------------------------------

/** 会话条目的最小结构（划轮/恢复/指纹计算只用这几个字段，测试可直接造对象）。 */
export interface EntryLike {
	type: string;
	id?: string;
	message?: { role?: string; content?: unknown };
	customType?: string;
	data?: { hidden?: string[]; cropped?: string[] };
}

// 轮定位/指纹/状态恢复/上下文过滤的实现已抽到 server/crop-state.mjs（服务端经 bridge 共用同一套语义）

interface ToolOriginEntry {
	kind: "builtin" | "mcp" | "package";
	label: string;
}

/** mcp__<server>__<tool> → “MCP: <server>”。 */
function mcpLabelOf(name: string): string | null {
	if (!name.startsWith("mcp__")) return null;
	const rest = name.slice(5);
	const index = rest.indexOf("__");
	return `MCP: ${index > 0 ? rest.slice(0, index) : rest}`;
}

/**
 * 从 pi 运行时取精确工具归属（模式 A 专用）。
 * sourceInfo 实测形状：{ path, source, scope, origin, baseDir }；内置 source:"builtin"，
 * npm 包 source:"npm:@scope/pkg"，本地扩展为文件路径 + baseDir。
 */
function toolOriginsFromPi(pi: ExtensionAPI): Record<string, ToolOriginEntry> {
	const out: Record<string, ToolOriginEntry> = {};
	for (const tool of pi.getAllTools()) {
		// SAFETY: ToolInfo 的 sourceInfo 未在安装包的 .d.ts 里导出（运行时由 pi 注入），
		// 此处按实测形状窄化读取；缺失时按内置处理。
		const info = (tool as { sourceInfo?: { source?: string; path?: string; baseDir?: string } }).sourceInfo;
		const name = typeof tool.name === "string" ? tool.name : "";
		if (!name) continue;
		const mcp = mcpLabelOf(name);
		if (mcp) {
			out[name] = { kind: "mcp", label: mcp };
			continue;
		}
		const source = info?.source ?? "";
		if (!info || source === "builtin" || (info.path ?? "").startsWith("builtin:")) {
			out[name] = { kind: "builtin", label: "内置" };
			continue;
		}
		const label = source.startsWith("npm:") ? source.slice(4) : info.baseDir ? basename(info.baseDir) : source || "扩展";
		out[name] = { kind: "package", label };
	}
	return out;
}

interface GlobalSlot {
	/** 最新 runtime（session_start 时刷新）：裁剪回调与桥经它拿当前 ctx，跨会话不失效 */
	runtime: { pi: ExtensionAPI; ctx: ExtensionContext } | null;
	/** 整轮裁剪的轮（轮首 user entry id）与其内容指纹；随会话重置 */
	hiddenUserIds: Set<string>;
	hiddenFingerprints: Set<string>;
	/** 单条裁剪的 entry id 与其内容指纹；随会话重置 */
	croppedEntryIds: Set<string>;
	croppedFingerprints: Set<string>;
}

const GLOBAL_KEY = Symbol.for("pi-chat-helper.trajectory-web");

/** 跨扩展 runtime 复用的全局槽位（session 切换会重建 runtime）。 */
function slot(): GlobalSlot {
	// SAFETY: globalThis 的类型声明里没有这个 symbol 键；这里只在同一进程内按约定
	// 读写本扩展自己的槽位，值的形状由本函数构造（GlobalSlot），不存在外部来源。
	const g = globalThis as unknown as Record<symbol, unknown>;
	if (!g[GLOBAL_KEY])
		g[GLOBAL_KEY] = {
			runtime: null,
			hiddenUserIds: new Set(),
			hiddenFingerprints: new Set(),
			croppedEntryIds: new Set(),
			croppedFingerprints: new Set(),
		};
	return g[GLOBAL_KEY] as GlobalSlot;
}

/** 全量重建裁剪集的内容指纹（context 事件按指纹过滤 messages；集合小，重建即可）。 */
function syncFingerprints(s: GlobalSlot, ctx: ExtensionContext): void {
	s.hiddenFingerprints.clear();
	for (const id of s.hiddenUserIds) {
		// SAFETY: getEntry 返回真实会话条目，字段是 EntryLike 的运行时超集。
		const entry = ctx.sessionManager.getEntry(id) as EntryLike | undefined;
		const fp = entry?.message ? fingerprintOfContent(entry.message.content) : "";
		if (fp) s.hiddenFingerprints.add(fp);
	}
	s.croppedFingerprints.clear();
	for (const id of s.croppedEntryIds) {
		const entry = ctx.sessionManager.getEntry(id) as EntryLike | undefined;
		const fp = entry?.message ? fingerprintOfContent(entry.message.content) : "";
		if (fp) s.croppedFingerprints.add(fp);
	}
}

/** 隐藏轮回调实现：经 slot().runtime 动态取最新会话的 ctx（跨会话不失效，闭包里的 ctx 会过期）。
 * 实现是 custom 条目持久化（pi 落盘，重启可恢复）+ context 事件过滤（下次提问生效）。 */
async function hideRoundOp({ sessionFile: file, qIndex, hidden }: { sessionFile: string; qIndex: number; hidden: boolean }): Promise<void> {
	const rt = slot().runtime;
	if (!rt) throw new Error("扩展 runtime 未就绪");
	const current = rt.ctx.sessionManager.getSessionFile();
	if (!current || resolvePath(current) !== resolvePath(file)) throw new Error("只能编辑当前 pi 会话（其它会话只读）");
	// SAFETY: getBranch() 返回真实会话条目，字段是 EntryLike 的运行时超集（type/id/message 同名同义）。
	const userId = userEntryIdOfQIndex(rt.ctx.sessionManager.getBranch() as unknown as EntryLike[], qIndex);
	if (!userId) throw new Error(`轮次 ${qIndex} 不存在（或轮首条目缺 id）`);
	const s = slot();
	if (hidden) s.hiddenUserIds.add(userId);
	else s.hiddenUserIds.delete(userId);
	syncFingerprints(s, rt.ctx);
	rt.pi.appendEntry(HIDDEN_CUSTOM_TYPE, { hidden: [...s.hiddenUserIds] });
}

/** 单条裁剪回调实现：与整轮裁剪同一套校验（只能改当前 pi 会话），状态存自己的 custom 条目。 */
async function cropEntryOp({ sessionFile: file, entryId, cropped }: { sessionFile: string; entryId: string; cropped: boolean }): Promise<void> {
	const rt = slot().runtime;
	if (!rt) throw new Error("扩展 runtime 未就绪");
	const current = rt.ctx.sessionManager.getSessionFile();
	if (!current || resolvePath(current) !== resolvePath(file)) throw new Error("只能裁剪当前 pi 会话（其它会话只读）");
	// 只能裁当前分支上的条目（getEntry 对不存在/不在分支上的 id 返回 undefined）
	if (!rt.ctx.sessionManager.getEntry(entryId)) throw new Error(`条目 ${entryId} 不存在（可能已切分支）`);
	const s = slot();
	if (cropped) s.croppedEntryIds.add(entryId);
	else s.croppedEntryIds.delete(entryId);
	syncFingerprints(s, rt.ctx);
	rt.pi.appendEntry(CROPPED_CUSTOM_TYPE, { cropped: [...s.croppedEntryIds] });
}

export default function (pi: ExtensionAPI) {
	const consoleBridge = createConsoleBridge({
		pi,
		getCtx: () => slot().runtime?.ctx,
		agentDir: AGENT_DIR,
		log: (message) => process.stderr.write(`${message}\n`),
		// 分离服务（/chat-helper 起的独立进程）经 /crop 回调走同一套裁剪实现（注册文件声明 crop 能力）
		cropOps: {
			onContextEdit: hideRoundOp,
			onCropEntry: cropEntryOp,
		},
		// 工具归属精确映射：分离服务经 GET /tool-origins 拉取活 pi 的内存注册表（tool-origins 能力）
		toolOrigins: () => toolOriginsFromPi(pi),
	});

	// 分离服务命令（唯一入口）：spawn 独立进程（main.mjs --scope all），TUI 退出不死；
	// 裁剪/工具归属/聚焦/转发均经桥回调到本 TUI（/deepseek-trail 进程内模式已退役）。
	registerChatHelperCommand(pi);

	// 会话切换（new/resume/fork）会重建扩展 runtime：注销桥注册，新 runtime 的
	// session_start 会重新注册；分离服务不受影响，继续存活。
	pi.on("session_shutdown", async () => {
		await consoleBridge.close();
	});

	pi.on("agent_start", () => consoleBridge.setState("working"));
	pi.on("agent_settled", () => consoleBridge.setState("idle"));

	// 每个新 runtime 都刷新槽位里的当前引用（server 回调经它拿最新 ctx，跨会话不失效），
	// 并从 custom 条目恢复裁剪状态（pi 落盘过，重启/换会话后仍生效）。
	pi.on("session_start", async (_event, ctx) => {
		const s = slot();
		s.runtime = { pi, ctx };
		// SAFETY: getEntries() 返回真实会话条目，字段是 EntryLike 的运行时超集（type/id/customType/data 同名同义）。
		const entries = ctx.sessionManager.getEntries() as unknown as EntryLike[];
		s.hiddenUserIds = new Set(hiddenIdsFromEntries(entries));
		s.croppedEntryIds = new Set(croppedIdsFromEntries(entries));
		syncFingerprints(s, ctx);
		await consoleBridge.start();
	});

	// 模型上下文的裁剪点：每次 LLM 调用前，先按整轮裁剪剔轮，再按单条裁剪剔内容。
	// 无裁剪时零开销直通；返回 undefined 表示不改 messages。
	pi.on("context", (event) => {
		const s = slot();
		const rounds = filterHiddenMessages(event.messages, s.hiddenFingerprints);
		const base = rounds ?? event.messages;
		const cropped = filterCroppedMessages(base, s.croppedFingerprints);
		if (!rounds && !cropped) return undefined;
		return { messages: cropped ?? base };
	});
}
