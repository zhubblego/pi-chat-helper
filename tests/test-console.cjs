// 控制台桥核心（T1）：注册、心跳、状态、token、/forward、清理。
// 只使用临时 agentDir，不写真实 ~/.pi/agent。
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

let failed = 0;
const check = (label, cond, extra = "") => {
	console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
	if (!cond) failed++;
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tw-console-bridge-"));
	let bridge = null;
	try {
		const agentDir = path.join(tmp, "agent");
		const sessionA = path.join(tmp, "session-a.jsonl");
		const sessionB = path.join(tmp, "session-b.jsonl");
		fs.writeFileSync(sessionA, '{"type":"session","id":"a"}\n');
		fs.writeFileSync(sessionB, '{"type":"session","id":"b"}\n');

		const mod = await import(
			pathToFileURL(path.join(__dirname, "..", "trajectory-web", "server", "console-bridge.mjs")).href
		);
		const registry = await import(
			pathToFileURL(path.join(__dirname, "..", "trajectory-web", "server", "console-registry.mjs")).href
		);
		const forwardMod = await import(
			pathToFileURL(path.join(__dirname, "..", "trajectory-web", "server", "console-forward.mjs")).href
		);
		const {
			createConsoleBridge,
			consolesDirFor,
			canonicalSessionFile,
			consoleBridgeEnabled,
			CONSOLE_BRIDGE_DISABLE_ENV,
		} = mod;
		const consolesDir = consolesDirFor(agentDir);

		let sessionFile = sessionA;
		let sessionId = "sess-a";
		let idle = true;
		const calls = [];
		const ctx = {
			mode: "tui",
			cwd: tmp,
			isIdle: () => idle,
			sessionManager: {
				getSessionFile: () => sessionFile,
				getSessionId: () => sessionId,
				getCwd: () => tmp,
			},
		};
		const pi = {
			sendUserMessage: async (...args) => {
				calls.push(args);
				idle = false;
			},
		};

		check("默认开启", consoleBridgeEnabled({}) === true && consoleBridgeEnabled({ [CONSOLE_BRIDGE_DISABLE_ENV]: "0" }) === false);
		bridge = createConsoleBridge({ pi, getCtx: () => ctx, agentDir, heartbeatMs: 20 });
		const started = await bridge.start();
		check("TUI 启动成功", started === true && Number.isInteger(bridge.port) && bridge.port > 0, JSON.stringify({ started, port: bridge.port }));

		const regFile = bridge.registrationPath;
		check("写入注册文件", typeof regFile === "string" && fs.existsSync(regFile) && path.dirname(regFile) === consolesDir, String(regFile));
		const reg = JSON.parse(fs.readFileSync(regFile, "utf8"));
		check(
			"注册字段完整",
			reg.protocol === 1 &&
				reg.pid === process.pid &&
				reg.sessionId === "sess-a" &&
				reg.sessionFile === canonicalSessionFile(sessionA) &&
				reg.cwd === tmp &&
				reg.port === bridge.port &&
				typeof reg.token === "string" &&
				reg.token.length === 64 &&
				reg.state === "idle" &&
				reg.interactive === true &&
				typeof reg.heartbeatAt === "string",
			JSON.stringify(reg),
		);
		if (process.platform !== "win32") {
			const dirMode = fs.statSync(consolesDir).mode & 0o777;
			const fileMode = fs.statSync(regFile).mode & 0o777;
			check("注册目录 0700 / 文件 0600", dirMode === 0o700 && fileMode === 0o600, `${dirMode.toString(8)}/${fileMode.toString(8)}`);
		} else {
			check("注册目录 0700 / 文件 0600", true);
		}

		const base = `http://127.0.0.1:${bridge.port}`;
		const post = async (body, options = {}) => {
			const headers = {
				"content-type": "application/json",
				authorization: `Bearer ${options.token ?? reg.token}`,
				...options.headers,
			};
			const res = await fetch(`${base}/forward`, {
				method: "POST",
				headers,
				body: typeof body === "string" ? body : JSON.stringify(body),
			});
			const text = await res.text();
			let json = null;
			try {
				json = JSON.parse(text);
			} catch {
				/* 非 JSON 响应保留 text */
			}
			return { res, text, json };
		};

		const unknown = await fetch(`${base}/nope`);
		check("未知路由 404", unknown.status === 404, String(unknown.status));
		const getForward = await fetch(`${base}/forward`);
		check("GET /forward 405", getForward.status === 405, String(getForward.status));
		const noAuth = await post({ sessionFile: sessionA, prompt: "x" }, { token: "" });
		check("缺少 token 401", noAuth.res.status === 401 && noAuth.json?.code === "unauthorized", noAuth.text);
		const badAuth = await post({ sessionFile: sessionA, prompt: "x" }, { token: "0".repeat(64) });
		check("错误 token 401", badAuth.res.status === 401, badAuth.text);
		const withOrigin = await post(
			{ sessionFile: sessionA, prompt: "x" },
			{ headers: { origin: "http://127.0.0.1" } },
		);
		check("带 Origin 403", withOrigin.res.status === 403 && withOrigin.json?.code === "forbidden", withOrigin.text);
		const badContent = await post(
			{ sessionFile: sessionA, prompt: "x" },
			{ headers: { "content-type": "text/plain" } },
		);
		check("非 JSON Content-Type 415", badContent.res.status === 415, badContent.text);
		const badJson = await post("{", { headers: {} });
		check("坏 JSON 400", badJson.res.status === 400, badJson.text);
		const noFile = await post({ prompt: "x" });
		check("缺 sessionFile 400", noFile.res.status === 400, noFile.text);

		// ---- /crop 回调（P2）：能力注册＋鉴权＋错误语义 ----
		check("无 cropOps 的注册不带 capabilities 字段", !("capabilities" in reg));
		const cropCalls = [];
		let cropError = null;
		// 能力桥用独立会话：同进程同会话只留一座活桥（后启动的会关掉先前的），不能与上面的 bridge 共用会话
		const sideCtx = (name) => {
			const file = path.join(tmp, `session-${name}.jsonl`);
			fs.writeFileSync(file, `{"type":"session","id":"${name}"}\n`);
			return { ...ctx, sessionManager: { ...ctx.sessionManager, getSessionFile: () => file, getSessionId: () => `sess-${name}` } };
		};
		const cropCtx = sideCtx("crop");
		const cropSession = cropCtx.sessionManager.getSessionFile();
		const cropBridge = createConsoleBridge({
			pi,
			getCtx: () => cropCtx,
			agentDir,
			heartbeatMs: 20,
			cropOps: {
				onContextEdit: async (req) => {
					if (cropError) throw new Error(cropError);
					cropCalls.push(["round", req]);
				},
				onCropEntry: async (req) => {
					if (cropError) throw new Error(cropError);
					cropCalls.push(["entry", req]);
				},
			},
		});
		const cropStarted = await cropBridge.start();
		check("带 cropOps 的桥启动成功", cropStarted === true);
		const cropReg = JSON.parse(fs.readFileSync(cropBridge.registrationPath, "utf8"));
		check("注册文件声明 crop 能力", Array.isArray(cropReg.capabilities) && cropReg.capabilities.join() === "crop", JSON.stringify(cropReg.capabilities));
		const cropBase = `http://127.0.0.1:${cropBridge.port}`;
		const postCrop = async (body, options = {}) => {
			const res = await fetch(`${cropBase}/crop`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${options.token ?? cropReg.token}`,
					...(options.headers ?? {}),
				},
				body: typeof body === "string" ? body : JSON.stringify(body),
			});
			const text = await res.text();
			let json = null;
			try {
					json = JSON.parse(text);
			} catch {
					/* 非 JSON 保留 text */
				}
			return { res, text, json };
		};
		const cropOnPlain = await fetch(`${base}/crop`, {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
			body: JSON.stringify({ op: "round", sessionFile: cropSession, qIndex: 0, hidden: true }),
		});
		check("无 crop 能力的桥 /crop 404", cropOnPlain.status === 404, String(cropOnPlain.status));
		const cropNoAuth = await postCrop({ op: "round", sessionFile: cropSession, qIndex: 0, hidden: true }, { token: "" });
		check("/crop 缺 token 401", cropNoAuth.res.status === 401 && cropNoAuth.json?.code === "unauthorized", cropNoAuth.text);
		const cr1 = await postCrop({ op: "round", sessionFile: cropSession, qIndex: 2, hidden: true });
		check(
			"/crop round 回调收到 canonical 会话与参数",
			cr1.res.status === 200 && cr1.json?.ok === true && cropCalls.at(-1)[0] === "round" && cropCalls.at(-1)[1].qIndex === 2 && cropCalls.at(-1)[1].hidden === true && cropCalls.at(-1)[1].sessionFile === canonicalSessionFile(cropSession),
			cr1.text,
		);
		const cr2 = await postCrop({ op: "entry", sessionFile: cropSession, entryId: "e1", cropped: false });
		check("/crop entry 回调收到参数", cr2.res.status === 200 && cropCalls.at(-1)[0] === "entry" && cropCalls.at(-1)[1].entryId === "e1" && cropCalls.at(-1)[1].cropped === false, cr2.text);
		const cr3 = await postCrop({ op: "round", sessionFile: sessionB, qIndex: 0, hidden: true });
		check("/crop 会话不匹配 409", cr3.res.status === 409 && cr3.json?.code === "session_mismatch", cr3.text);
		const cr4 = await postCrop({ op: "wat", sessionFile: cropSession });
		check("/crop op 非法 400", cr4.res.status === 400, cr4.text);
		const cr5 = await postCrop({ op: "round", sessionFile: cropSession, qIndex: -1 });
		check("/crop qIndex 非法 400", cr5.res.status === 400, cr5.text);
		const cr6 = await postCrop({ op: "entry", sessionFile: cropSession });
		check("/crop 缺 entryId 400", cr6.res.status === 400, cr6.text);
		cropError = "轮次 9 不存在";
		const cr7 = await postCrop({ op: "round", sessionFile: cropSession, qIndex: 9, hidden: true });
		check("/crop 回调错误透传 409", cr7.res.status === 409 && cr7.json?.error === "轮次 9 不存在", cr7.text);
		cropError = null;
		const recs = registry.readConsoles({ consolesDir });
		const withCap = recs.find((r) => Array.isArray(r.capabilities) && r.capabilities.includes("crop"));
		check("registry 读到 crop 能力注册", Boolean(withCap) && withCap.port === cropBridge.port);

		// ---- GET /tool-origins（P3）：能力注册＋鉴权＋只读 ----
		const toolNoCap = await fetch(`${cropBase}/tool-origins`, { headers: { authorization: `Bearer ${cropReg.token}` } });
		check("无 toolOrigins 的桥 /tool-origins 404", toolNoCap.status === 404, String(toolNoCap.status));
		await cropBridge.close();
		const toolBridge = createConsoleBridge({
			pi,
			getCtx: () => sideCtx("tool"),
			agentDir,
			heartbeatMs: 20,
			toolOrigins: () => ({
				bash: { kind: "builtin", label: "内置" },
				"mcp__srv__tool": { kind: "mcp", label: "MCP: srv" },
			}),
		});
		const toolStarted = await toolBridge.start();
		check("带 toolOrigins 的桥启动成功", toolStarted === true);
		const toolReg = JSON.parse(fs.readFileSync(toolBridge.registrationPath, "utf8"));
		check("注册文件声明 tool-origins 能力", Array.isArray(toolReg.capabilities) && toolReg.capabilities.join() === "tool-origins", JSON.stringify(toolReg.capabilities));
		const toolBase = `http://127.0.0.1:${toolBridge.port}`;
		const toolOk = await fetch(`${toolBase}/tool-origins`, { headers: { authorization: `Bearer ${toolReg.token}` } });
		const toolBody = await toolOk.json();
		check(
			"/tool-origins 返回精确映射",
			toolOk.status === 200 && toolBody.tools?.bash?.kind === "builtin" && toolBody.tools?.["mcp__srv__tool"]?.label === "MCP: srv",
			JSON.stringify(toolBody),
		);
		const toolNoAuth = await fetch(`${toolBase}/tool-origins`);
		check("/tool-origins 缺 token 401", toolNoAuth.status === 401, String(toolNoAuth.status));
		const toolPost = await fetch(`${toolBase}/tool-origins`, { method: "POST", headers: { authorization: `Bearer ${toolReg.token}` } });
		check("/tool-origins POST 405", toolPost.status === 405, String(toolPost.status));
		const toolWithOrigin = await fetch(`${toolBase}/tool-origins`, { headers: { authorization: `Bearer ${toolReg.token}`, origin: "http://127.0.0.1" } });
		check("/tool-origins 带 Origin 403", toolWithOrigin.status === 403, String(toolWithOrigin.status));
		await toolBridge.close();
		const empty = await post({ sessionFile: sessionA, prompt: "   " });
		check("空 prompt 400", empty.res.status === 400 && empty.json?.code === "prompt_empty", empty.text);
		const tooLong = await post({ sessionFile: sessionA, prompt: "x".repeat(32_001) });
		check("超长 prompt 400", tooLong.res.status === 400 && tooLong.json?.code === "prompt_too_large", tooLong.text);
		const tooBig = await post({ sessionFile: sessionA, prompt: "x".repeat((1 << 20) + 10) });
		check("bridge 请求体超过 1MB 413", tooBig.res.status === 413 && tooBig.json?.code === "body_too_large", tooBig.text);
		const badDelivery = await post({ sessionFile: sessionA, prompt: "x", delivery: "later" });
		check("非法 delivery 400", badDelivery.res.status === 400 && badDelivery.json?.code === "bad_delivery", badDelivery.text);
		const mismatch = await post({ sessionFile: sessionB, prompt: "x" });
		check("会话不匹配 409", mismatch.res.status === 409 && mismatch.json?.code === "session_mismatch", mismatch.text);

		// 空闲：立即发送；不传 deliverAs；转发内容不做模板展开。
		idle = true;
		bridge.setState("idle");
		calls.length = 0;
		const now = await post({ sessionFile: sessionA, prompt: "  idle 问题  ", delivery: "auto" });
		check("空闲转发 200 now", now.res.status === 200 && now.json?.delivery === "now" && now.json?.state === "working", now.text);
		check("空闲调用参数", calls.length === 1 && calls[0][0] === "idle 问题" && calls[0][1]?.expandPromptTemplates === false && !calls[0][1]?.deliverAs, JSON.stringify(calls));
		check("成功响应不泄漏 token", !now.text.includes(reg.token), now.text);
		const workingReg = JSON.parse(fs.readFileSync(regFile, "utf8"));
		check("转发后注册为 working", workingReg.state === "working", workingReg.state);

		// 忙碌：auto/followUp 排队，steer 插话。
		idle = false;
		bridge.setState("working");
		calls.length = 0;
		const queued = await post({ sessionFile: sessionA, prompt: "排队问题", delivery: "auto" });
		check("忙碌 auto 返回 followUp", queued.res.status === 200 && queued.json?.delivery === "followUp", queued.text);
		check("忙碌 auto 传 deliverAs=followUp", calls[0]?.[1]?.deliverAs === "followUp", JSON.stringify(calls[0]));
		const steered = await post({ sessionFile: sessionA, prompt: "插话问题", delivery: "steer" });
		check("忙碌 steer 返回 steer", steered.res.status === 200 && steered.json?.delivery === "steer", steered.text);
		check("忙碌 steer 传 deliverAs=steer", calls[1]?.[1]?.deliverAs === "steer", JSON.stringify(calls[1]));

		// 空闲时 followUp 归一为 now。
		idle = true;
		bridge.setState("idle");
		calls.length = 0;
		const followUpIdle = await post({ sessionFile: sessionA, prompt: "空闲 followUp", delivery: "followUp" });
		check(
			"空闲 followUp 归一 now 且不传 deliverAs",
			followUpIdle.res.status === 200 && followUpIdle.json?.delivery === "now" && !calls[0]?.[1]?.deliverAs,
			followUpIdle.text,
		);

		// 心跳：注册文件的 heartbeatAt 会推进。
		idle = true;
		bridge.setState("idle");
		const hb1 = JSON.parse(fs.readFileSync(regFile, "utf8")).heartbeatAt;
		await delay(45);
		const hb2 = JSON.parse(fs.readFileSync(regFile, "utf8")).heartbeatAt;
		check("心跳推进 heartbeatAt", Date.parse(hb2) > Date.parse(hb1), `${hb1} -> ${hb2}`);

		// 会话切换：同一桥同一端口，注册改到新会话；旧文件不残留。
		const oldPort = bridge.port;
		sessionFile = sessionB;
		sessionId = "sess-b";
		idle = true;
		const switched = await bridge.start();
		const regB = JSON.parse(fs.readFileSync(bridge.registrationPath, "utf8"));
		const filesB = fs.readdirSync(consolesDir).filter((name) => name.endsWith(".json"));
		check(
			"会话切换后注册新会话",
			switched === true && bridge.port === oldPort && regB.sessionId === "sess-b" && regB.sessionFile === canonicalSessionFile(sessionB),
			JSON.stringify(regB),
		);
		check("会话切换只保留一个注册", filesB.length === 1, filesB.join(","));

		// 关闭：文件删除、端口关闭。
		const closedPath = bridge.registrationPath;
		await bridge.close();
		check("close 删除注册文件", !fs.existsSync(closedPath) && bridge.registrationPath === null, String(closedPath));
		check("close 清空 port", bridge.port === null);
		let closed = false;
		try {
			await fetch(`${base}/forward`, {
				method: "POST",
				headers: { "content-type": "application/json", authorization: `Bearer ${reg.token}` },
				body: JSON.stringify({ sessionFile: sessionB, prompt: "x" }),
				signal: AbortSignal.timeout(500),
			});
		} catch {
			closed = true;
		}
		check("close 后端口关闭", closed);
		bridge = null;

		// 同进程同会话：第二座桥启动时直接关掉旧桥（pi 重建 runtime 时旧实例不一定收到 session_shutdown 的兜底）。
		const first = createConsoleBridge({ pi, getCtx: () => ctx, agentDir, heartbeatMs: 20 });
		check("接管：旧桥启动", (await first.start()) === true);
		const second = createConsoleBridge({ pi, getCtx: () => ctx, agentDir, heartbeatMs: 20 });
		check("接管：新桥启动", (await second.start()) === true);
		await delay(60); // 超过旧桥一个心跳周期：没被关掉的话注册文件会被继续重写
		const afterTakeover = fs.readdirSync(consolesDir).filter((name) => name.endsWith(".json"));
		check(
			"接管：注册目录只剩新桥一份，旧桥端口/注册已清",
			afterTakeover.length === 1 &&
				afterTakeover[0] === path.basename(second.registrationPath) &&
				first.port === null &&
				first.registrationPath === null,
			JSON.stringify({ afterTakeover, firstPort: first.port, firstReg: first.registrationPath }),
		);
		await second.close();
		check("接管：新桥关闭后目录为空", fs.readdirSync(consolesDir).filter((name) => name.endsWith(".json")).length === 0);

		// 非 TUI / 未加载 / 显式关闭：不注册、不监听。
		for (const [label, mode, env] of [
			["RPC 不注册", "rpc", undefined],
			["未知 mode 不注册", undefined, undefined],
			["env=0 不注册", "tui", { ...process.env, [CONSOLE_BRIDGE_DISABLE_ENV]: "0" }],
		]) {
			const local = createConsoleBridge({
				pi,
				getCtx: () => ({ ...ctx, mode }),
				agentDir: path.join(tmp, `agent-${label}`),
				env,
				heartbeatMs: 20,
			});
			const ok = await local.start();
			check(`${label}：start=false`, ok === false && local.port === null && local.registrationPath === null, JSON.stringify({ ok, port: local.port }));
			await local.close();
		}

		// 注册写入失败时不能留下监听端口。
		const failed = createConsoleBridge({ pi, getCtx: () => ctx, agentDir: sessionA, heartbeatMs: 20 });
		const failedStart = await failed.start();
		check(
			"注册写入失败时 start=false 且不留端口",
			failedStart === false && failed.port === null && failed.registrationPath === null,
			JSON.stringify({ failedStart, port: failed.port }),
		);
		await failed.close();

		// 注册表读取 / TTL / public 投影 / 精确匹配。
		const registryNow = Date.now();
		const registryDir = path.join(tmp, "registry");
		fs.mkdirSync(registryDir, { recursive: true });
		const makeReg = (overrides = {}) => ({
			protocol: 1,
			pid: 1111,
			sessionId: "sess-a",
			sessionFile: sessionA,
			cwd: tmp,
			port: 4444,
			token: "a".repeat(64),
			state: "working",
			interactive: true,
			startedAt: new Date(registryNow - 5000).toISOString(),
			heartbeatAt: new Date(registryNow).toISOString(),
			...overrides,
		});
		fs.writeFileSync(path.join(registryDir, "valid-a.json"), JSON.stringify(makeReg()));
		fs.writeFileSync(
			path.join(registryDir, "valid-b.json"),
			JSON.stringify(makeReg({ pid: 2222, sessionId: "sess-b", sessionFile: sessionB, port: 5555, token: "b".repeat(64), state: "idle" })),
		);
		fs.writeFileSync(
			path.join(registryDir, "stale.json"),
			JSON.stringify(makeReg({ pid: 3333, sessionId: "sess-stale", sessionFile: path.join(tmp, "stale.jsonl"), heartbeatAt: new Date(registryNow - 60_000).toISOString() })),
		);
		fs.writeFileSync(path.join(registryDir, "bad.json"), "{not json");
		const records = registry.readConsoles({ consolesDir: registryDir, now: registryNow, ttlMs: 15_000 });
		check("registry：过滤 stale/坏 JSON，保留 2 条", records.length === 2 && records.every((record) => record.sessionId !== "sess-stale"), JSON.stringify(records.map((r) => r.sessionId)));
		// 同 pid 同会话两条注册：心跳序会轮流翻转，必须按 startedAt 留新桥；不同会话（同 pid）照常保留。
		const dupDir = path.join(tmp, "registry-dup");
		fs.mkdirSync(dupDir, { recursive: true });
		fs.writeFileSync(
			path.join(dupDir, "old.json"),
			JSON.stringify(makeReg({ port: 1, startedAt: new Date(registryNow - 3000).toISOString(), heartbeatAt: new Date(registryNow).toISOString() })),
		);
		fs.writeFileSync(
			path.join(dupDir, "new.json"),
			JSON.stringify(makeReg({ port: 2, startedAt: new Date(registryNow - 1000).toISOString(), heartbeatAt: new Date(registryNow - 1000).toISOString() })),
		);
		fs.writeFileSync(
			path.join(dupDir, "other.json"),
			JSON.stringify(makeReg({ port: 3, sessionId: "sess-b", sessionFile: sessionB, token: "b".repeat(64) })),
		);
		const deduped = registry.readConsoles({ consolesDir: dupDir, now: registryNow, ttlMs: 15_000 });
		check(
			"registry：同 pid 同会话只留 startedAt 最新的一条，同 pid 不同会话保留",
			deduped.length === 2 && deduped.some((r) => r.port === 2) && !deduped.some((r) => r.port === 1) && deduped.some((r) => r.port === 3),
			JSON.stringify(deduped.map((r) => r.port)),
		);
		const pub = registry.publicConsoles(records);
		check(
			"registry：public 投影不含 token/port/sessionFile/cwd",
			pub.length === 2 &&
				pub.every((item) => !("token" in item) && !("port" in item) && !("sessionFile" in item) && !("cwd" in item)) &&
				!/token|port|sessionFile|cwd/.test(JSON.stringify(pub)),
			JSON.stringify(pub),
		);
		check(
			"registry：public 字段完整（含 projectPath，供未落盘新会话归组）",
			pub.every((item) => typeof item.sessionId === "string" && typeof item.pid === "number" && (item.state === "idle" || item.state === "working") && typeof item.heartbeatAt === "string" && typeof item.projectPath === "string"),
			JSON.stringify(pub),
		);
		const matchedA = registry.matchConsole(records, sessionA);
		const matchedB = registry.matchConsole(records, sessionB);
		const missing = registry.matchConsole(records, path.join(tmp, "missing.jsonl"));
		const duplicate = registry.matchConsole([records[0], { ...records[0], pid: 9999 }], sessionA);
		check(
			"registry：按 canonical sessionFile 精确匹配",
			matchedA.record?.sessionId === "sess-a" && matchedB.record?.sessionId === "sess-b",
			JSON.stringify({ a: matchedA, b: matchedB }),
		);
		check("registry：无控制台/多控制台错误", missing.error === "no_console" && duplicate.error === "ambiguous_console", JSON.stringify({ missing, duplicate }));
		const dupRecords = [records[0], { ...records[0], pid: 9999 }];
		const pidHit = registry.matchConsole(dupRecords, sessionA, 9999);
		const pidMiss = registry.matchConsole(dupRecords, sessionA, 4242);
		const pidUnique = registry.matchConsole(records, sessionA, records[0].pid);
		check(
			"registry：pid 收敛唯一命中 / 不命中回退歧义 / 单注册不受 pid 影响",
			pidHit.record?.pid === 9999 &&
			pidMiss.error === "ambiguous_console" &&
			pidMiss.candidates?.length === 2 &&
			pidUnique.record?.sessionId === "sess-a",
			JSON.stringify({ pidHit, pidMiss, pidUnique }),
		);

		// forward client 超时：服务端接受连接但永不响应。
		const slow = http.createServer(() => {});
		await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
		const slowPort = slow.address().port;
		const timed = await forwardMod.forwardToConsole({
			record: { port: slowPort, token: "t".repeat(64), sessionFile: sessionA },
			prompt: "超时",
			timeoutMs: 60,
		});
		check("forward client：超时 -> bridge_timeout", timed.ok === false && timed.kind === "timeout" && timed.code === "bridge_timeout", JSON.stringify(timed));
		slow.closeAllConnections?.();
		await new Promise((resolve) => slow.close(resolve));

		// 直接导出 helper 的边界。
		check("canonicalSessionFile 解析真实路径", canonicalSessionFile(sessionB) === fs.realpathSync(sessionB));
		check("sameSessionFile 处理空值", mod.sameSessionFile(null, sessionB) === false && mod.sameSessionFile(sessionB, sessionB) === true);
	} catch (err) {
		check("测试执行", false, err.stack);
	} finally {
		if (bridge) {
			try {
				await bridge.close();
			} catch {
				/* 已关闭 */
			}
		}
		fs.rmSync(tmp, { recursive: true, force: true });
		console.log(failed === 0 ? "\nALL PASS" : `\n${failed} FAILED`);
		process.exit(failed === 0 ? 0 : 1);
	}
})();
