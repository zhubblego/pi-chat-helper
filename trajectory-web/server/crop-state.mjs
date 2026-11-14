/**
 * crop-state.mjs — 模型上下文裁剪的纯函数层（单一实现，TS 扩展与服务端共用）。
 *
 * 从 trajectory-web/index.ts 抽出：custom 条目类型、指纹、轮定位、状态恢复、
 * context 过滤。index.ts re-export 保持对外 API 不变；分离服务（模式 B）经
 * bridge 回调用同一套语义，服务端用 hiddenIdsFromEntries/croppedIdsFromEntries
 * 从会话文件恢复裁剪状态。
 */

/** 整轮裁剪状态的 custom 条目类型（不进 LLM 上下文，pi 负责落盘；最新一条生效）。 */
export const HIDDEN_CUSTOM_TYPE = "pi-chat-helper.trajectory-hidden";

/** 单条裁剪状态的 custom 条目类型（整轮裁剪走 context_edit 通道，单条走这里）。 */
export const CROPPED_CUSTOM_TYPE = "pi-chat-helper.trajectory-cropped";

/** 被裁剪的 toolResult 用这句占位：消息壳与 toolCallId 必须保留，否则 toolCall 变孤儿。 */
export const CROPPED_PLACEHOLDER = "（该条已被裁剪）";

/** 轮首 user 内容指纹：string 原样，块数组取 text 块拼接（与 context 事件 messages 对齐）。 */
export function fingerprintOfContent(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content))
		return content
			.map((b) => (b && typeof b === "object" && typeof b.text === "string" ? b.text : ""))
			.join("");
	return "";
}

/** 划轮：第 qIndex 轮（0 起）的轮首 user entry id；不存在返回 null（与投影层按 user 切轮一致）。 */
export function userEntryIdOfQIndex(entries, qIndex) {
	let n = -1;
	for (const e of entries) {
		if (e && e.type === "message" && e.message && e.message.role === "user") {
			n++;
			if (n === qIndex) return e.id ?? null;
		}
	}
	return null;
}

/** 从会话条目恢复整轮裁剪：取最新一条 trajectory-hidden custom 的 hidden 列表。 */
export function hiddenIdsFromEntries(entries) {
	let ids = null;
	for (const e of entries) {
		if (e && e.type === "custom" && e.customType === HIDDEN_CUSTOM_TYPE && e.data && Array.isArray(e.data.hidden)) {
			ids = e.data.hidden.filter((x) => typeof x === "string");
		}
	}
	return ids ?? [];
}

/** 从会话条目恢复单条裁剪：取最新一条 trajectory-cropped custom 的 cropped 列表。 */
export function croppedIdsFromEntries(entries) {
	let ids = null;
	for (const e of entries) {
		if (e && e.type === "custom" && e.customType === CROPPED_CUSTOM_TYPE && e.data && Array.isArray(e.data.cropped)) {
			ids = e.data.cropped.filter((x) => typeof x === "string");
		}
	}
	return ids ?? [];
}

/**
 * 过滤发给模型的 messages：轮首 user 指纹命中隐藏集 → 剔除整轮对话消息。
 * 只剔 user/assistant/toolResult/custom（保证 toolCall 配对自洽）；system 补丁、
 * 压缩/分支摘要等提示词状态一律保留（与轮归属无关）。无命中返回 null（零改动）。
 */
export function filterHiddenMessages(messages, hiddenFingerprints) {
	if (!hiddenFingerprints || hiddenFingerprints.size === 0) return null;
	const droppable = new Set(["user", "assistant", "toolResult", "custom"]);
	const out = [];
	let dropping = false;
	for (const m of messages) {
		if (m.role === "user") dropping = hiddenFingerprints.has(fingerprintOfContent(m.content));
		if (dropping && droppable.has(m.role)) continue;
		out.push(m);
	}
	return out.length === messages.length ? null : out;
}

/**
 * 过滤发给模型的 messages：命中单条裁剪集的内容不再发给模型，且不破坏工具调用配对：
 * - user / custom：整条剔除
 * - assistant：剔掉 text/thinking 块，保留 toolCall 块（它的 toolResult 还在）；无块剩则整条剔除
 * - toolResult：保留消息壳与 toolCallId，content 换成占位文本（toolCall 必须有对应 result）
 * 无命中返回 null（零改动）。
 */
export function filterCroppedMessages(messages, croppedFingerprints) {
	if (!croppedFingerprints || croppedFingerprints.size === 0) return null;
	const out = [];
	let changed = false;
	for (const m of messages) {
		if (!croppedFingerprints.has(fingerprintOfContent(m.content))) {
			out.push(m);
			continue;
		}
		changed = true;
		if (m.role === "assistant" && Array.isArray(m.content)) {
			const kept = m.content.filter((b) => !!b && typeof b === "object" && b.type === "toolCall");
			if (kept.length === 0) continue;
			out.push({ ...m, content: kept });
			continue;
		}
		if (m.role === "toolResult") {
			out.push({ ...m, content: [{ type: "text", text: CROPPED_PLACEHOLDER }] });
			continue;
		}
		// user / custom / 其它角色：整条剔除
	}
	return changed ? out : null;
}
