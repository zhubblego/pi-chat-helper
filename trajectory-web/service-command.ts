/**
 * service-command.ts — `/chat-helper start|stop|status`：分离服务的 TUI 命令入口（P1）。
 *
 * 与 /deepseek-trail 并存：
 *   - /deepseek-trail：进程内服务（绑定本 pi 实例，随 TUI 退出），裁剪走进程内 hooks；
 *   - /chat-helper：spawn 分离进程（main.mjs --scope all，detached，TUI 退出不死），
 *     探针 /api/service-info 防重复＋可收编 npm run dev 起的实例；默认端口 7788。
 * 迁移完成（调测 ok）后 /deepseek-trail 退役，本命令成为唯一入口。
 */
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_SERVICE_PORT,
	ensureService,
	serviceStatus,
	stopService,
} from "./server/service-registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN = join(HERE, "server", "main.mjs");
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ? resolvePath(process.env.PI_CODING_AGENT_DIR) : join(homedir(), ".pi", "agent");

const COMMAND_NAME = "chat-helper";
const USAGE = `用法：/${COMMAND_NAME} start [端口] | stop | status（默认端口 ${DEFAULT_SERVICE_PORT}）`;

/** 解析 `start [端口]`：位置参数或 --port <n>；stop/status 不接参数。 */
function parsePort(rawArgs: string[]): { port?: number; error?: string } {
	const args = (rawArgs ?? []).filter(Boolean);
	if (args.length === 0) return {};
	let portText: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--port" || arg.startsWith("--port=")) {
			portText = arg === "--port" ? args[++i] : arg.slice("--port=".length);
			continue;
		}
		if (arg.startsWith("-")) return { error: `未知选项：${arg}` };
		if (portText !== undefined) return { error: `多余的参数：${arg}` };
		portText = arg;
	}
	if (!portText) return {};
	const n = Number(portText);
	if (!Number.isInteger(n) || n < 1024 || n > 65535) return { error: `端口非法：${portText}（需 1024–65535 的整数）` };
	return { port: n };
}

type Notice = (message: string, type?: "info" | "warning" | "error") => void;

async function runStart(rawArgs: string[], notify: Notice): Promise<void> {
	const parsed = parsePort(rawArgs);
	if (parsed.error) {
		notify(`${parsed.error}；${USAGE}`, "warning");
		return;
	}
	const port = parsed.port ?? DEFAULT_SERVICE_PORT;
	try {
		const result = await ensureService({ mainPath: MAIN, agentDir: AGENT_DIR, port });
		const replacedNote = result.replaced.length
			? `；先停旧实例 ${result.replaced.map((r) => `pid ${r.pid}（端口 ${r.port}）`).join("、")}`
			: "";
		const tail = result.status === "started" ? "（分离进程，不随本 TUI 退出）" : "（进程已拉起，端口尚未就绪，稍后用 status 查看）";
		notify(`分离服务：${result.url} · pid ${result.pid}${replacedNote}\n范围：全部项目历史 + 全部可用轨迹源${tail}`);
	} catch (err) {
		notify(`分离服务启动失败：${(err as Error).message}`, "error");
	}
}

async function runStop(notify: Notice): Promise<void> {
	const result = await stopService({ agentDir: AGENT_DIR });
	if (result.status === "not_running") {
		notify("分离服务未在运行");
		return;
	}
	if (result.status === "stopped") {
		notify(`分离服务已停止（pid ${result.pid}）`);
		return;
	}
	notify(`停止超时：pid ${result.pid} 仍在运行（SIGTERM 后 ${result.port} 端口进程未退出），可手动处理`, "warning");
}

async function runStatus(notify: Notice): Promise<void> {
	const status = await serviceStatus({ agentDir: AGENT_DIR });
	if (!status.running) {
		notify("分离服务未在运行；用 /chat-helper start 启动");
		return;
	}
	notify(`分离服务运行中：${status.url} · pid ${status.pid}（始于 ${status.startedAt ?? "?"}）`);
}

export function registerChatHelperCommand(pi: ExtensionAPI): void {
	pi.registerCommand(COMMAND_NAME, {
		description: `分离轨迹服务（独立进程，不随 TUI 退出）：start [端口] | stop | status（默认端口 ${DEFAULT_SERVICE_PORT}）`,
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "start", label: "start", description: "启动分离服务（全部项目历史 + 全部轨迹源）" },
				{ value: "stop", label: "stop", description: "停止分离服务" },
				{ value: "status", label: "status", description: "查看分离服务状态" },
			];
			const p = (prefix ?? "").trim();
			return p ? items.filter((item) => item.value.startsWith(p)) : items;
		},
		handler: async (args, ctx: ExtensionCommandContext) => {
			const notify: Notice = (message, type = "info") => {
				if (ctx.hasUI) ctx.ui.notify(message, type);
				else console.error(`[chat-helper] ${message}`);
			};
			const [subcommand, ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
			if (subcommand === "start") {
				await runStart(rest, notify);
				return;
			}
			if (subcommand === "stop") {
				await runStop(notify);
				return;
			}
			if (subcommand === "status") {
				await runStatus(notify);
				return;
			}
			notify(subcommand ? `未知子命令：${subcommand}；${USAGE}` : USAGE, subcommand ? "warning" : "info");
		},
	});
}
