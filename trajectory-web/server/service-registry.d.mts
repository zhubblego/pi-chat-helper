/** 分离服务生命周期编排的类型声明（实现见 service-registry.mjs，/chat-helper 命令消费）。 */

export const SERVICE_NAME: "pi-chat-helper";
export const DEFAULT_SERVICE_PORT: 7788;

export interface ServiceRecord {
	pid: number;
	port: number;
	startedAt: string | null;
}

export interface ServiceInfo {
	name: string;
	pid: number;
	port: number;
	startedAt?: string;
}

export interface ReplacedService {
	pid: number;
	port: number;
}

export interface EnsureServiceResult {
	status: "started" | "starting";
	pid: number;
	port: number;
	url: string;
	/** 先停后起时被停掉的旧实例（没有则为空数组）。 */
	replaced: ReplacedService[];
}

export interface StopServiceResult {
	status: "stopped" | "not_running" | "stop_failed";
	pid?: number;
	port?: number;
}

export interface ServiceStatusResult {
	running: boolean;
	pid?: number;
	port?: number;
	url?: string;
	startedAt?: string | null;
	record?: ServiceRecord | null;
}

export function serviceFileFor(agentDir: string): string;
export function serviceLogFileFor(agentDir: string): string;
export function readServiceRecord(agentDir: string): ServiceRecord | null;
export function writeServiceRecord(agentDir: string, record: { pid: number; port: number; startedAt?: string }): void;
export function clearServiceRecord(agentDir: string): void;
export function isPidAlive(pid: number): boolean;
export function probeServiceInfo(port: number, timeoutMs?: number): Promise<ServiceInfo | null>;
export function spawnDetachedService(options: {
	mainPath: string;
	agentDir: string;
	port: number;
	execPath?: string;
}): { pid: number };
export function ensureService(options: {
	mainPath: string;
	agentDir: string;
	port?: number;
	probeTimeoutMs?: number;
	readyTimeoutMs?: number;
}): Promise<EnsureServiceResult>;
export function stopService(options: {
	agentDir: string;
	port?: number;
	probeTimeoutMs?: number;
	waitMs?: number;
}): Promise<StopServiceResult>;
export function serviceStatus(options: {
	agentDir: string;
	port?: number;
	probeTimeoutMs?: number;
}): Promise<ServiceStatusResult>;
export function recordExists(agentDir: string): boolean;
