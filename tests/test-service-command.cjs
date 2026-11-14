// /chat-helper 分离服务（P1）：记录文件 / 探针 / 收编 / 拉起 / 停止
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");

let failed = 0;
const check = (label, cond, extra = "") => {
	console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
	if (!cond) failed++;
};

const ROOT = path.join(__dirname, "..");
const MAIN = path.join(ROOT, "trajectory-web", "server", "main.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
	const mod = await import(pathToFileURL(path.join(ROOT, "trajectory-web", "server", "service-registry.mjs")).href);
	const {
		serviceFileFor,
		readServiceRecord,
		writeServiceRecord,
		clearServiceRecord,
		isPidAlive,
		probeServiceInfo,
		ensureService,
		stopService,
		serviceStatus,
		recordExists,
	} = mod;

	// ---- 纯函数：记录文件与 pid 探活 ----
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tw-svc-"));
	check("记录路径在 pi-chat-helper/service.json", serviceFileFor(tmp).endsWith(path.join("pi-chat-helper", "service.json")));

	writeServiceRecord(tmp, { pid: 12345, port: 7788 });
	check(
		"写入后可读回 pid/port",
		(() => {
			const r = readServiceRecord(tmp);
			return r && r.pid === 12345 && r.port === 7788 && typeof r.startedAt === "string";
		})(),
	);

	fs.writeFileSync(serviceFileFor(tmp), "{bad json");
	check("坏 JSON 记录返回 null", readServiceRecord(tmp) === null);
	fs.writeFileSync(serviceFileFor(tmp), JSON.stringify({ pid: -1, port: 0 }));
	check("非法 pid/port 返回 null", readServiceRecord(tmp) === null);

	clearServiceRecord(tmp);
	check("清记录后不存在", !recordExists(tmp));

	check("自身 pid 存活", isPidAlive(process.pid) === true);
	check("不存在的 pid 不存活", isPidAlive(99999999) === false);
	check("非整数 pid 不存活", isPidAlive(NaN) === false);

	// ---- 探针：没有服务时返回 null ----
	check("空端口探针为 null", (await probeServiceInfo(1, 100)) === null);
	check("非法端口探针为 null", (await probeServiceInfo(0, 100)) === null);

	// ---- 集成：真实 spawn main.mjs（临时 agentDir 隔离 state.db，--no-chat 免子进程） ----
	const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-svc-agent-"));
	const port = 20000 + Math.floor(Math.random() * 20000);

	const result = await ensureService({ mainPath: MAIN, agentDir, port, probeTimeoutMs: 300, readyTimeoutMs: 15000 });
	check("ensureService 拉起并就绪", result.status === "started" && result.pid > 0 && result.port === port, JSON.stringify(result));

	const info = await probeServiceInfo(port, 500);
	check("service-info 探针命中本服务", info !== null && info.name === "pi-chat-helper" && info.pid === result.pid, JSON.stringify(info));

	const record = readServiceRecord(agentDir);
	check("记录文件写入真实 pid/port", record && record.pid === result.pid && record.port === port, JSON.stringify(record));

	// 收编路径：已运行时再 ensure 直接复用，不重复拉起
	const again = await ensureService({ mainPath: MAIN, agentDir, port, probeTimeoutMs: 300 });
	check("重复 start 收编不另起进程", again.status === "running" && again.pid === result.pid, JSON.stringify(again));

	const status1 = await serviceStatus({ agentDir, port });
	check("status 报告运行中", status1.running === true && status1.pid === result.pid, JSON.stringify(status1));

	// ---- 停止：探针确认后 SIGTERM，记录清理 ----
	const stopped = await stopService({ agentDir, port });
	check("stop 停掉分离进程", stopped.status === "stopped" && stopped.pid === result.pid, JSON.stringify(stopped));
	check("停止后记录清理", !recordExists(agentDir));
	await sleep(200);
	check("停止后探针为空", (await probeServiceInfo(port, 300)) === null);

	const stoppedAgain = await stopService({ agentDir, port });
	check("重复 stop 报未运行", stoppedAgain.status === "not_running", JSON.stringify(stoppedAgain));

	// ---- 停止安全性：记录里的 pid 摸不到服务时只清记录、不盲杀 ----
	const victim = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
	await sleep(300);
	writeServiceRecord(agentDir, { pid: victim.pid, port: 1 }); // 端口 1 上没有本服务
	const safe = await stopService({ agentDir, port: 1, probeTimeoutMs: 150 });
	check("探针摸不到时只清记录不杀 pid", safe.status === "not_running" && isPidAlive(victim.pid) === true, JSON.stringify(safe));
	victim.kill("SIGKILL");

	fs.rmSync(tmp, { recursive: true, force: true });
	fs.rmSync(agentDir, { recursive: true, force: true });

	console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
	process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
	console.error(err);
	process.exit(1);
});
