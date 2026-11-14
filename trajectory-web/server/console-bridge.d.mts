import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const CONSOLE_BRIDGE_PROTOCOL: 1;
export const CONSOLE_BRIDGE_DISABLE_ENV: "PI_CHAT_HELPER_CONSOLE_BRIDGE";
export const CONSOLE_PROMPT_MAX_CHARS: 32_000;
export const CONSOLE_HEARTBEAT_MS: 5_000;
export const CONSOLE_HEARTBEAT_TTL_MS: 15_000;

export interface ConsoleBridgeCropOps {
	/** 整轮裁剪：隐藏/恢复一轮的模型上下文（custom 条目落盘＋context 过滤）。 */
	onContextEdit: (req: { sessionFile: string; qIndex: number; hidden: boolean }) => Promise<void>;
	/** 单条裁剪：把一条 entry 从模型上下文剪掉/恢复。 */
	onCropEntry: (req: { sessionFile: string; entryId: string; cropped: boolean }) => Promise<void>;
}

export interface ConsoleBridgeOptions {
	/** 扩展 API；桥只使用 sendUserMessage。 */
	pi: Pick<ExtensionAPI, "sendUserMessage">;
	/** 当前扩展上下文；session 切换后由调用方返回最新 ctx。 */
	getCtx: () => ExtensionContext | null | undefined;
	/** pi agent 目录，注册文件写到 <agentDir>/pi-chat-helper/consoles/。 */
	agentDir: string;
	log?: (message: string) => void;
	env?: Record<string, string | undefined>;
	/** 可选：裁剪回调（分离服务经 /crop 调用；声明后注册文件带 crop 能力）。 */
	cropOps?: ConsoleBridgeCropOps;
	/** 可选：工具归属精确映射（分离服务经 GET /tool-origins 拉取；声明后带 tool-origins 能力）。 */
	toolOrigins?: () => Record<string, { kind: string; label: string }>;
	/** 测试注入；默认 5000ms。 */
	heartbeatMs?: number;
}

export interface ConsoleBridge {
	/** 仅 ctx.mode === "tui" 且未禁用时启动；成功返回 true。 */
	start: () => Promise<boolean>;
	close: () => Promise<void>;
	/** agent_start / agent_settled 驱动；会清除 forward 的乐观忙碌标记。 */
	setState: (state: "idle" | "working") => void;
	readonly port: number | null;
	readonly registrationPath: string | null;
}

export function consolesDirFor(agentDir: string): string;
export function consoleBridgeEnabled(env?: Record<string, string | undefined>): boolean;
export function canonicalSessionFile(file: string): string;
export function sameSessionFile(a: string | null | undefined, b: string | null | undefined): boolean;
export function createConsoleBridge(options: ConsoleBridgeOptions): ConsoleBridge;
