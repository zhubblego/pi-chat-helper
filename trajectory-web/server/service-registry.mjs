/**
 * service-registry.mjs — 分离服务的生命周期编排（/chat-helper start|stop|status 的内核）。
 *
 * 设计要点：
 *   - 服务本体由 main.mjs 独立进程承载（detached，TUI 退出不牵连）；
 *   - 唯一权威探针是 GET /api/service-info（回 name=pi-chat-helper），用于：
 *     识别「本服务」、收编外部启动的实例（如 npm run dev）、取真实 pid；
 *   - 记录文件 <agentDir>/pi-chat-helper/service.json 只作提示（pid/port），停止时
 *     绝不盲杀记录里的 pid（防 pid 复用误伤）——只有探针确认是本服务才发 SIGTERM。
 */
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const SERVICE_NAME = "pi-chat-helper";
export const DEFAULT_SERVICE_PORT = 7788;

/** 记录文件与日志路径。 */
export function serviceFileFor(agentDir) {
	return join(resolve(agentDir), "pi-chat-helper", "service.json");
}

export function serviceLogFileFor(agentDir) {
	return join(resolve(agentDir), "pi-chat-helper", "service.log");
}

/** 读记录：坏 JSON / 缺字段返回 null（调用方按「无记录」处理并清理）。 */
export function readServiceRecord(agentDir) {
	const file = serviceFileFor(agentDir);
	let raw;
	try {
		raw = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	if (!Number.isInteger(raw.pid) || raw.pid <= 0) return null;
	if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) return null;
	return { pid: raw.pid, port: raw.port, startedAt: typeof raw.startedAt === "string" ? raw.startedAt : null };
}

export function writeServiceRecord(agentDir, record) {
	const file = serviceFileFor(agentDir);
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, JSON.stringify({ ...record, startedAt: record.startedAt ?? new Date().toISOString() }, null, "\t"), {
		encoding: "utf8",
		mode: 0o600,
	});
}

export function clearServiceRecord(agentDir) {
	try {
		unlinkSync(serviceFileFor(agentDir));
	} catch {
		/* 不存在即无事 */
	}
}

/** pid 存活探测（signal 0）；无权限/不存在均按不存活。 */
export function isPidAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return err?.code === "EPERM";
	}
}

/**
 * 探测端口上是否跑着本服务。
 * @returns {Promise<{name:string,pid:number,port:number,startedAt?:string}|null>}
 */
export async function probeServiceInfo(port, timeoutMs = 400) {
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(`http://127.0.0.1:${port}/api/service-info`, {
			signal: controller.signal,
			headers: { accept: "application/json" },
		});
		if (!res.ok) return null;
		const body = await res.json();
		if (!body || typeof body !== "object" || body.name !== SERVICE_NAME) return null;
		if (!Number.isInteger(body.pid) || body.pid <= 0) return null;
		return { name: body.name, pid: body.pid, port, startedAt: typeof body.startedAt === "string" ? body.startedAt : undefined };
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** detached 拉起服务进程；日志追加到 service.log。 */
export function spawnDetachedService({ mainPath, agentDir, port, execPath = process.execPath }) {
	mkdirSync(join(resolve(agentDir), "pi-chat-helper"), { recursive: true });
	const logFd = openSync(serviceLogFileFor(agentDir), "a");
	try {
		const child = spawn(execPath, [mainPath, "--scope", "all", "--port", String(port), "--agent-dir", agentDir], {
			cwd: join(mainPath, "..", ".."),
			detached: true,
			stdio: ["ignore", logFd, logFd],
			env: process.env,
		});
		child.unref();
		return { pid: child.pid };
	} finally {
		closeSync(logFd);
	}
}

/**
 * 确保服务在跑：探针命中即收编/复用，否则 detached 拉起并等就绪。
 * @returns {Promise<{status:"running"|"started"|"starting", pid:number, port:number, url:string}>}
 */
export async function ensureService({ mainPath, agentDir, port = DEFAULT_SERVICE_PORT, probeTimeoutMs = 400, readyTimeoutMs = 6000 }) {
	// 1) 目标端口已有本服务：收编（覆盖外部启动方式，如 npm run dev）
	const found = await probeServiceInfo(port, probeTimeoutMs);
	if (found) {
		writeServiceRecord(agentDir, { pid: found.pid, port, startedAt: found.startedAt ?? new Date().toISOString() });
		return { status: "running", pid: found.pid, port, url: `http://127.0.0.1:${port}` };
	}
	// 2) 记录文件指向的服务还活着（可能换了端口？记录端口为准再探一次）
	const record = readServiceRecord(agentDir);
	if (record && isPidAlive(record.pid)) {
		const again = await probeServiceInfo(record.port, probeTimeoutMs);
		if (again && again.pid === record.pid) {
			return { status: "running", pid: record.pid, port: record.port, url: `http://127.0.0.1:${record.port}` };
		}
	}
	// 3) 拉起并等就绪
	const { pid } = spawnDetachedService({ mainPath, agentDir, port });
	const deadline = Date.now() + readyTimeoutMs;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		const ready = await probeServiceInfo(port, probeTimeoutMs);
		if (ready) {
			writeServiceRecord(agentDir, { pid: ready.pid, port, startedAt: ready.startedAt ?? new Date().toISOString() });
			return { status: "started", pid: ready.pid, port, url: `http://127.0.0.1:${port}` };
		}
		if (!isPidAlive(pid)) throw new Error(`服务进程 ${pid} 已退出（看 ${serviceLogFileFor(agentDir)} 排查）`);
	}
	return { status: "starting", pid, port, url: `http://127.0.0.1:${port}` };
}

/**
 * 停止服务：只杀探针确认为本服务的 pid；记录存在但探针摸不到时仅清记录。
 * @returns {Promise<{status:"stopped"|"not_running"|"stop_failed", pid?:number, port?:number}>}
 */
export async function stopService({ agentDir, port = DEFAULT_SERVICE_PORT, probeTimeoutMs = 400, waitMs = 3000 }) {
	const record = readServiceRecord(agentDir);
	const target = await probeServiceInfo(record?.port ?? port, probeTimeoutMs);
	if (!target) {
		// 再试默认端口（记录可能早于收编前写入）
		const fallback = await probeServiceInfo(port, probeTimeoutMs);
		if (!fallback) {
			if (record) clearServiceRecord(agentDir);
			return { status: "not_running" };
		}
		return terminate(target ?? fallback, agentDir, waitMs);
	}
	return terminate(target, agentDir, waitMs);
}

async function terminate(info, agentDir, waitMs) {
	try {
		process.kill(info.pid, "SIGTERM");
	} catch {
		/* 已退出按已停处理 */
	}
	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline && isPidAlive(info.pid)) {
		await new Promise((r) => setTimeout(r, 150));
	}
	const stopped = !isPidAlive(info.pid);
	if (stopped) clearServiceRecord(agentDir);
	return stopped ? { status: "stopped", pid: info.pid, port: info.port } : { status: "stop_failed", pid: info.pid, port: info.port };
}

/** 状态查询。 */
export async function serviceStatus({ agentDir, port = DEFAULT_SERVICE_PORT, probeTimeoutMs = 400 }) {
	const record = readServiceRecord(agentDir);
	const found = (await probeServiceInfo(record?.port ?? port, probeTimeoutMs)) ?? (await probeServiceInfo(port, probeTimeoutMs));
	if (!found) return { running: false, record };
	return { running: true, pid: found.pid, port: found.port, url: `http://127.0.0.1:${found.port}`, startedAt: found.startedAt ?? null };
}

/** 记录文件是否残留（提示用）。 */
export function recordExists(agentDir) {
	return existsSync(serviceFileFor(agentDir));
}
