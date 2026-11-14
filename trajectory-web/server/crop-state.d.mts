/** 裁剪纯函数层的类型声明（实现见 crop-state.mjs，index.ts re-export 维持对外 API）。
 * 与 console-bridge.d.mts 同款模式：.mjs 实现＋.d.mts 声明，tsconfig files 已登记。 */

export const HIDDEN_CUSTOM_TYPE: "pi-chat-helper.trajectory-hidden";
export const CROPPED_CUSTOM_TYPE: "pi-chat-helper.trajectory-cropped";
export const CROPPED_PLACEHOLDER: "（该条已被裁剪）";

/** 会话条目的最小结构（划轮/恢复/指纹计算只用这几个字段，测试可直接造对象）。 */
export interface CropEntryLike {
	type: string;
	id?: string;
	message?: { role?: string; content?: unknown };
	customType?: string;
	data?: { hidden?: string[]; cropped?: string[] };
}

export function fingerprintOfContent(content: unknown): string;
export function userEntryIdOfQIndex(entries: CropEntryLike[], qIndex: number): string | null;
export function hiddenIdsFromEntries(entries: CropEntryLike[]): string[];
export function croppedIdsFromEntries(entries: CropEntryLike[]): string[];
export function filterHiddenMessages<T extends { role: string; content?: unknown }>(
	messages: T[],
	hiddenFingerprints: Set<string>,
): T[] | null;
export function filterCroppedMessages<T extends { role: string; content?: unknown }>(
	messages: T[],
	croppedFingerprints: Set<string>,
): T[] | null;
