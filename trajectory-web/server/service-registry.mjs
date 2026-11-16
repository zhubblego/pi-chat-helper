/**
 * service-registry.mjs — 分离服务的生命周期编排（/chat-helper start|stop|status 的内核）。
 *
 * 设计要点：
 *   - 服务本体由 main.mjs 独立进程承载（detached，TUI 退出不牵连）；
 *   - 唯一权威探针是 GET /api/service-info（回 name=pi-chat-helper），用于识别
 *     「本服务」与取真实 pid（含外部启动的实例，如 npm run dev）；
 *   - start 先停后起：目标端口与记录端口上的既有实例（探针确认才杀）全部停掉，
 *     再拉起新进程——保证同一 agentDir 名下只有一个后台；
 *   - 记录文件 <agentDir>/pi-chat-helper/service.json 只作提示（pid/port），停止时
 *     绝不盲杀记录里的 pid（防 pid 复用误伤）——只有探针确认是本服务才发信号。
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
 * 启动分离服务：先停后起——目标端口与记录端口上的既有实例（探针确认是本服务才杀，
 * SIGTERM 超时升级 SIGKILL）全部停掉后，再拉起新进程并等就绪；停不干净就报错，
 * 绝不起第二个。保证同一 agentDir 名下只有一个后台。
 * @returns {Promise<{status:"started"|"starting", pid:number, port:number, url:string, replaced:Array<{pid:number,port:number}>}>}
 */
export async function ensureService({ mainPath, agentDir, port = DEFAULT_SERVICE_PORT, probeTimeoutMs = 400, readyTimeoutMs = 6000 }) {
	// 1) 停掉既有实例：目标端口的（含外部启动，如 npm run dev）＋记录文件指向的
	const replaced = [];
	const seen = new Set();
	const onPort = await probeServiceInfo(port, probeTimeoutMs);
	const record = readServiceRecord(agentDir);
	const onRecord = record && isPidAlive(record.pid) ? await probeServiceInfo(record.port, probeTimeoutMs) : null;
	for (const target of [onPort, onRecord]) {
		if (!target) continue;
		const key = `${target.pid}:${target.port}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const outcome = await terminate(target, agentDir, 3000);
		if (!outcome.stopped) {
			throw new Error(`旧实例 pid ${target.pid}（端口 ${target.port}）停止失败，已放弃启动新实例`);
		}
		replaced.push({ pid: target.pid, port: target.port });
	}
	clearServiceRecord(agentDir);
	// 2) 拉起并等就绪
	const { pid } = spawnDetachedService({ mainPath, agentDir, port });
	const deadline = Date.now() + readyTimeoutMs;
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250));
		const ready = await probeServiceInfo(port, probeTimeoutMs);
		if (ready) {
			writeServiceRecord(agentDir, { pid: ready.pid, port, startedAt: ready.startedAt ?? new Date().toISOString() });
			return { status: "started", pid: ready.pid, port, url: `http://127.0.0.1:${port}`, replaced };
		}
		if (!isPidAlive(pid)) throw new Error(`服务进程 ${pid} 已退出（看 ${serviceLogFileFor(agentDir)} 排查）`);
	}
	return { status: "starting", pid, port, url: `http://127.0.0.1:${port}`, replaced };
}

/**
 * 停止服务：只杀探针确认为本服务的 pid；记录存在但探针摸不到时仅清记录。
 * @returns {Promise<{status:"stopped"|"not_running"|"stop_failed", pid?:number, port?:number}>}
 */
export async function stopService({ agentDir, port = DEFAULT_SERVICE_PORT, probeTimeoutMs = 400, waitMs = 3000 }) {
	const record = readServiceRecord(agentDir);
	const target = (await probeServiceInfo(record?.port ?? port, probeTimeoutMs)) ?? (await probeServiceInfo(port, probeTimeoutMs));
	if (!target) {
		// 记录存在但探针摸不到：仅清记录，不盲杀
		if (record) clearServiceRecord(agentDir);
		return { status: "not_running" };
	}
	const outcome = await terminate(target, agentDir, waitMs);
	return outcome.stopped
		? { status: "stopped", pid: outcome.pid, port: outcome.port }
		: { status: "stop_failed", pid: outcome.pid, port: outcome.port };
}

/**
 * 停掉一座已探针确认的服务：SIGTERM 温和退出，waitMs 内没退升级 SIGKILL 兜底，
 * 先保证「只有一个后台」；成功后顺带清记录文件。
 * @returns {Promise<{stopped:boolean, pid:number, port:number}>}
 */
async function terminate(info, agentDir, waitMs) {
	await signalAndWait(info.pid, "SIGTERM", waitMs);
	let stopped = !isPidAlive(info.pid);
	if (!stopped) {
		await signalAndWait(info.pid, "SIGKILL", 1500);
		stopped = !isPidAlive(info.pid);
	}
	if (stopped) clearServiceRecord(agentDir);
	return { stopped, pid: info.pid, port: info.port };
}

async function signalAndWait(pid, signal, waitMs) {
	try {
		process.kill(pid, signal);
	} catch {
		/* 已退出按已停处理 */
	}
	const deadline = Date.now() + waitMs;
	while (Date.now() < deadline && isPidAlive(pid)) {
		await new Promise((r) => setTimeout(r, 150));
	}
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
