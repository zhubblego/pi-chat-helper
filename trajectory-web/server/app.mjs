/**
 * app.mjs — 轨迹观察 HTTP 服务（零依赖；可独立运行，也可被 pi 扩展进程内启动）。
 *
 * 两种范围（scope）：
 *   project：只观察一个项目会话目录（mode A，pi 扩展进程内启动；绑定 pi 实例）
 *   all：观察全部 pi 会话历史与运行中的会话（mode B，`npm run dev` 独立启动）
 *
 * 轨迹源白名单（sources）：显式指定开放哪些源（如 ["pi", "codex"]）；缺省按 scope 推导
 *   ——project 只开 pi（模式 A 默认），all 开全部可用源。
 *
 * 接口：
 *   GET /                       web/index.html
 *   GET /app.js /lib.js /style.css /tokens.css
 *   GET /api/health             {ok, pid, scope, port, sessionsRoot, current}
 *   GET /api/sources            可用轨迹源（宿主机存在才列出；白名单见 sources 选项）
 *   GET /api/sessions           会话列表（按最近活跃倒序，live = 30s 内有写入；?source=）
 *   GET /api/session?id=&v=     指定会话的 light 投影；etag 未变时 {changed:false}
 *   GET /api/event?session=&id= 单个事件的 full 载荷
 *   POST /api/session/delete  真删除会话（仅 pi 源；live/运行中的会话拒绝，rmSync 删文件）
 *   GET /api/prefs             全局 UI 偏好（SQLite）
 *   POST /api/prefs            局部更新全局 UI 偏好
 *   POST /api/translate        抽屉正文翻译转发（Google 免费通道；https_proxy 环境变量出代理）
 *   POST /api/context-edit   隐藏/解除一轮的模型上下文（需扩展注入 onContextEdit；独立模式 501）
 *
 * 除删除会话外只读：不写入会话文件；仅监听回环地址。
 */
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildProjection, buildProjectionFrom, toLight, findEvent } from "./session.mjs";
import { createChatHost, resolveAgentDir } from "./chat-host.mjs";
import { CONSOLE_PROMPT_MAX_CHARS } from "./console-bridge.mjs";
import { consolesDirFor, matchConsole, publicConsoles, readConsoles } from "./console-registry.mjs";
import { forwardToConsole } from "./console-forward.mjs";
import { listSessions, findSession, dropSessionCache, DEFAULT_SESSIONS_ROOT, LIVE_WINDOW_MS } from "./sessions.mjs";
import { listCodexSessions, readCodexSession, readGuardianApproval, DEFAULT_CODEX_ROOT } from "./codex.mjs";
import { scanToolOrigins } from "./tool-origins.mjs";
import {
	PROBLEM_TREE_VERSION,
	DEFAULT_BATCH_SIZE,
	clampBatchSize,
	extractQuestions,
	estimateRun,
} from "./problem-tree.mjs";
import {
	applyProblemOverrides,
	validateRoundOverride,
	validateIssueOverride,
	ROOT_PARENT,
} from "./problem-overrides.mjs";
import { createProblemRunner, isValidSplitModel, isValidSplitThinking } from "./problem-runner.mjs";

/**
 * 设置对话框用的模型列表：读 <agentDir>/models.json（providers[*].models），
 * 只有 auth 没有 models 的 provider 从 models-store.json 目录兜底。
 * 不 spawn 子进程、不依赖 pi 会话，缺文件时返回空列表。
 */
export function listConfiguredModels(agentDir) {
	const readJson = (file) => {
		try {
			return JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return null;
		}
	};
	const modelsJson = readJson(join(agentDir, "models.json"));
	const authJson = readJson(join(agentDir, "auth.json"));
	const store = readJson(join(agentDir, "models-store.json"));
	const providers = modelsJson && typeof modelsJson === "object" && !Array.isArray(modelsJson) ? modelsJson.providers : null;
	const auth = authJson && typeof authJson === "object" && !Array.isArray(authJson) ? authJson : null;
	const seen = new Set();
	const out = [];
	const push = (provider, model) => {
		const id = typeof model?.id === "string" ? model.id : "";
		if (!provider || !id) return;
		const key = `${provider}\u0000${id}`;
		if (seen.has(key)) return;
		seen.add(key);
		out.push({
			provider,
			id,
			name: typeof model.name === "string" && model.name ? model.name : id,
			reasoning: model.reasoning === true,
			cost:
				model?.cost && typeof model.cost === "object"
					? {
							input: Number(model.cost.input) || 0,
							output: Number(model.cost.output) || 0,
						}
					: null,
		});
	};
	const providerNames = new Set();
	for (const [provider, conf] of Object.entries(providers ?? {})) {
		providerNames.add(provider);
		for (const model of Array.isArray(conf?.models) ? conf.models : []) push(provider, model);
	}
	for (const [provider, entry] of Object.entries(auth ?? {})) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		providerNames.add(provider);
		if (providers?.[provider]) continue;
		for (const model of Array.isArray(store?.[provider]?.models) ? store[provider].models : []) push(provider, model);
	}
	out.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id));
	return { models: out, providers: [...providerNames].sort() };
}
import { openStateDb } from "./state-db.mjs";

// 翻译转发：免费通道（无 key）；目标语言白名单。Google translate_a/single 逐段，
// 微软 Edge translatetext 批量纯数组（照 sider 同源接口：from 空 = 自动检测）。
const GOOGLE_TL_URL = "https://translate.googleapis.com/translate_a/single";
const BING_TL_URL = "https://edge.microsoft.com/translate/translatetext";
const TRANSLATE_LANGS = new Set(["zh-CN", "zh-TW", "en", "ja", "ko", "fr", "de", "es", "ru"]);
const TRANSLATE_SERVICES = new Set(["google", "bing"]);
const BING_LANG = { "zh-CN": "zh-Hans", "zh-TW": "zh-Hant" };

/** 读请求体（上限 1MB，超出 413；保留连接以便返回错误）。 */
function readBody(req, limit = 1 << 20) {
	return new Promise((resolve, reject) => {
		let size = 0;
		let rejected = false;
		const chunks = [];
		const fail = (message, status) => {
			if (rejected) return;
			rejected = true;
			const error = new Error(message);
			error.status = status;
			reject(error);
		};
		req.on("data", (chunk) => {
			if (rejected) return;
			size += chunk.length;
			if (size > limit) {
				fail("请求体超过 1MB", 413);
				req.resume();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
		});
		req.on("error", (err) => {
			if (!rejected) reject(err);
		});
	});
}

// 回环 Host/Origin：只接受 127.0.0.1、localhost、[::1]；端口只校验格式，Origin 另比对实际监听端口。
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_BINDS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackBindHost(host) {
	return LOOPBACK_BINDS.has(String(host ?? "").toLowerCase());
}

function parseHostHeader(value) {
	if (typeof value !== "string") return null;
	const match = /^(\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/i.exec(value.trim());
	if (!match) return null;
	const port = match[2] === undefined ? null : Number(match[2]);
	if (port !== null && (port < 1 || port > 65535)) return null;
	return { hostname: match[1].toLowerCase(), port };
}

function parseOriginHeader(value) {
	if (typeof value !== "string" || !value || value === "null") return null;
	let url;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.protocol !== "http:") return null;
	if (!LOOPBACK_NAMES.has(url.hostname.toLowerCase())) return null;
	if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
	return { port: url.port || "80" };
}

function isJsonContentType(value) {
	if (typeof value !== "string") return false;
	return value.split(";", 1)[0].trim().toLowerCase() === "application/json";
}

/** chat 前缀/所有 POST 的请求门：Host、Origin、需要 JSON 的 POST Content-Type。 */
function requestGate(req, isChatPrefix, requireJson = false) {
	const isPost = req.method === "POST";
	if (!isChatPrefix && !isPost) return null;
	const host = parseHostHeader(req.headers.host);
	if (!host) return { status: 403, error: "Host 不被允许" };
	const origin = req.headers.origin;
	if (origin !== undefined) {
		const parsed = parseOriginHeader(origin);
		if (!parsed) return { status: 403, error: "Origin 不被允许" };
		const actualPort = String(req.socket?.localPort ?? "");
		if (parsed.port !== actualPort) return { status: 403, error: "Origin 端口与服务不一致" };
	}
	if ((isChatPrefix || requireJson) && isPost && !isJsonContentType(req.headers["content-type"])) {
		return { status: 403, error: "Content-Type 必须为 application/json" };
	}
	return null;
}

/** 远程 POST（优先 https_proxy/HTTPS_PROXY/all_proxy 环境变量经 curl -x，否则直连），返回响应体文本。 */
async function postRemote(url, contentType, body) {
	const proxy = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.all_proxy ?? process.env.ALL_PROXY ?? "";
	if (proxy) {
		return await new Promise((resolve, reject) => {
			execFile(
				"curl",
				["-sS", "--max-time", "20", "-x", proxy, "-X", "POST", "-H", `content-type: ${contentType}`, "--data-binary", body, url],
				{ maxBuffer: 16 << 20 },
				(err, stdout) => (err ? reject(new Error(err.message)) : resolve(stdout)),
			);
		});
	}
	const res = await fetch(url, { method: "POST", headers: { "content-type": contentType }, body });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return await res.text();
}

/** Google 免费通道：单段 POST form，拼接分段译文。 */
async function googleTranslate(text, to) {
	const form = new URLSearchParams({ client: "gtx", sl: "auto", tl: to, dt: "t", q: text }).toString();
	const payload = await postRemote(GOOGLE_TL_URL, "application/x-www-form-urlencoded", form);
	let data;
	try {
		data = JSON.parse(payload);
	} catch {
		throw new Error(`翻译返回非 JSON（可能代理报错）：${payload.slice(0, 120)}`);
	}
	const out = (data?.[0] ?? []).map((seg) => (Array.isArray(seg) ? seg[0] ?? "" : "")).join("");
	if (!out) throw new Error("翻译返回为空");
	return out;
}

/** 微软 Edge 免费通道：批量纯字符串数组一次 POST（from 空 = 自动检测），保持顺序。 */
async function bingTranslate(texts, to) {
	const lang = BING_LANG[to] ?? to;
	const payload = await postRemote(`${BING_TL_URL}?from=&to=${encodeURIComponent(lang)}`, "application/json", JSON.stringify(texts));
	let data;
	try {
		data = JSON.parse(payload);
	} catch {
		throw new Error(`翻译返回非 JSON（可能代理报错）：${payload.slice(0, 120)}`);
	}
	if (!Array.isArray(data) || data.length !== texts.length || data.some((d) => !d?.translations?.[0]?.text)) {
		throw new Error("微软翻译返回格式异常");
	}
	return data.map((d) => d.translations[0].text);
}

const STATIC = new Map([
	["/", ["index.html", "text/html; charset=utf-8"]],
	["/index.html", ["index.html", "text/html; charset=utf-8"]],
	["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
	["/lib.js", ["lib.js", "text/javascript; charset=utf-8"]],
	["/chat.js", ["chat.js", "text/javascript; charset=utf-8"]],
	["/chat-lib.js", ["chat-lib.js", "text/javascript; charset=utf-8"]],
	["/prefs.js", ["prefs.js", "text/javascript; charset=utf-8"]],
	["/session-prefs.js", ["session-prefs.js", "text/javascript; charset=utf-8"]],
	["/chat-activity.js", ["chat-activity.js", "text/javascript; charset=utf-8"]],
	["/chat-activity.css", ["chat-activity.css", "text/css; charset=utf-8"]],
	["/knowledge.js", ["knowledge.js", "text/javascript; charset=utf-8"]],
	["/knowledge.css", ["knowledge.css", "text/css; charset=utf-8"]],
	["/tree-edges.js", ["tree-edges.js", "text/javascript; charset=utf-8"]],
	["/vendor/preact/preact.mjs", ["vendor/preact/preact.mjs", "text/javascript; charset=utf-8"]],
	["/vendor/preact/hooks.mjs", ["vendor/preact/hooks.mjs", "text/javascript; charset=utf-8"]],
	["/vendor/htm/htm.mjs", ["vendor/htm/htm.mjs", "text/javascript; charset=utf-8"]],
	["/style.css", ["style.css", "text/css; charset=utf-8"]],
	["/tokens.css", ["tokens.css", "text/css; charset=utf-8"]],
	["/vendor/markdown-it.min.js", ["vendor/markdown-it.min.js", "text/javascript; charset=utf-8"]],
	["/vendor/mermaid.min.js", ["vendor/mermaid.min.js", "text/javascript; charset=utf-8"]],
]);

const MAX_CACHED_PROJECTIONS = 4;

/**
 * 启动服务。
 * @param {{
 *   scope?: "project" | "all",
 *   sessionFile?: string,
 *   sessionsRoot?: string,
 *   webDir: string,
 *   host?: string,
 *   port?: number,
 *   liveWindowMs?: number,
 *   log?: (message: string) => void,
 *   toolOrigins?: Record<string, { kind: string, label: string }>,
 *   piDir?: string,
 *   agentDir?: string,
 *   stateDbPath?: string,
 *   stateDb?: object | false,
 *   sources?: string[],
 *   projectPath?: string,
 *   chat?: boolean,
 *   chatDir?: string,
 *   consolesDir?: string,
 *   piBin?: { cmd: string, argsPrefix?: string[], mode?: boolean, display?: string },
 *   hostEntry?: string,
 *   hostExecPath?: string,
 *   chatPingMs?: number,
 *   chatMaxChildren?: number,
 *   chatIdleTtlMs?: number,
 *   chatSweepMs?: number,
 * }} options
 * @returns {Promise<{port:number, host:string, url:string, server:import("node:http").Server, close:() => Promise<void>}>}
 */
export function createTrajectoryServer(options) {
	const webDir = resolve(options.webDir);
	const log = options.log ?? (() => {});
	const bootIso = new Date().toISOString();
	const agentDir = resolve(options.agentDir ?? resolveAgentDir());
	const stateDbPath = options.stateDbPath ? resolve(options.stateDbPath) : undefined;
	const stateDbWanted = options.stateDb !== false && Boolean(options.stateDb || options.agentDir || stateDbPath);
	const ownsStateDb = stateDbWanted && !options.stateDb;
	let stateDb = null;
	if (stateDbWanted) {
		stateDb =
			options.stateDb ??
			openStateDb({
				agentDir,
				stateDbPath,
				chatDir: options.chatDir ? resolve(options.chatDir) : join(agentDir, "pi-chat-helper", "chats"),
				log,
			});
	}
	const consolesDir = resolve(options.consolesDir ?? consolesDirFor(agentDir));
	// 上次进程留下的「运行中」任务已经没有执行环境，统一标为 interrupted，避免状态框显示僵尸运行
	if (stateDb?.capabilities?.ok) {
		try {
			const marked = stateDb.markInterruptedSplitJobs();
			if (marked?.updated) log(`[trajectory] 标记 ${marked.updated} 个遗留拆分任务为已中断`);
		} catch (err) {
			log(`[trajectory] 标记遗留拆分任务失败：${err.message}`);
		}
	}

	/** 分离模式裁剪通道：进程内 hooks 缺席时，sessionFile 命中的活控制台声明了 crop 能力即走桥。 */
	function bridgeCropRecord(sessionFile) {
		if (typeof options.onContextEdit === "function" && typeof options.onCropEntry === "function") return null;
		const matched = matchConsole(readConsoles({ consolesDir }), sessionFile);
		if (!matched || matched.error || !matched.record) return null;
		return Array.isArray(matched.record.capabilities) && matched.record.capabilities.includes("crop") ? matched.record : null;
	}

	/** 调桥的 /crop；错误统一抛 Error（message 进 409 响应），成功返回桥的 JSON。 */
	async function callBridgeCrop(record, payload) {
		let res;
		try {
			res = await fetch(`http://127.0.0.1:${record.port}/crop`, {
				method: "POST",
				headers: { authorization: `Bearer ${record.token}`, "content-type": "application/json" },
				body: JSON.stringify(payload),
			});
		} catch (err) {
			throw new Error(`控制台桥不可达：${err.message}`);
		}
		const data = await res.json().catch(() => null);
		if (!res.ok) throw new Error(data?.error ?? `控制台桥 HTTP ${res.status}`);
		return data;
	}
	const sessionsRoot = options.sessionsRoot ? resolve(options.sessionsRoot) : DEFAULT_SESSIONS_ROOT;
	const codexRoot = options.codexRoot ? resolve(options.codexRoot) : DEFAULT_CODEX_ROOT;
	const liveWindowMs = options.liveWindowMs ?? LIVE_WINDOW_MS;
	const host = options.host ?? "127.0.0.1";
	const port = options.port ?? 7788;
	const sessionFile = options.sessionFile ? resolve(options.sessionFile) : undefined;
	const scope = options.scope ?? (sessionFile ? "project" : "all");
	if (scope === "project" && !sessionFile) throw new Error("scope=project 需要 --session <会话文件>");
	const projectDir = scope === "project" ? dirname(sessionFile) : undefined;
	// codex 的项目过滤按 rollout 里的真实 cwd，pi 会话目录是 `--<encoded-cwd>--` 编码路径，
	// 两者前缀匹配不上——项目范围下必须用当前工作目录，不能复用 projectDir。
	const projectPath = options.projectPath ? resolve(options.projectPath) : undefined;
	// 源白名单：命令侧（--codex / --all）显式指定；缺省按 scope 推导（见文件头）。
	const sourceAllow = Array.isArray(options.sources) && options.sources.length ? new Set(options.sources) : null;

	// 工具归属：模式 A 传精确映射提供者（每次请求现取，覆盖运行时才注册的工具，
	// 如 context-mode 的 ctx_* 不在会话启动时的 getAllTools 里）；
	// 精确结果与静态扫描合并（精确优先），扫描结果缓存 5 分钟。
	const ORIGINS_TTL_MS = 5 * 60_000;
	const originsProvider =
		typeof options.toolOrigins === "function" ? options.toolOrigins : options.toolOrigins ? () => options.toolOrigins : null;
	let scanCache = null;

	function getScanOrigins() {
		if (scanCache && Date.now() - Date.parse(scanCache.generatedAt) < ORIGINS_TTL_MS) return scanCache;
		scanCache = scanToolOrigins({ piDir: options.piDir, agentDir });
		return scanCache;
	}

	// 分离模式：工具归属精确映射经最新心跳的 tool-origins 能力桥拉取（按 pid 缓存 60s；
	// 桥不可达/失败时回落扫描结果，有旧缓存先用旧缓存）
	const bridgeOriginCaches = new Map();
	async function getBridgeToolOrigins() {
		if (originsProvider) return originsProvider();
		const record = readConsoles({ consolesDir }).find((r) => Array.isArray(r.capabilities) && r.capabilities.includes("tool-origins"));
		if (!record) return null;
		const cached = bridgeOriginCaches.get(record.pid);
		if (cached && Date.now() - cached.at < 60_000) return cached.tools;
		try {
			const res = await fetch(`http://127.0.0.1:${record.port}/tool-origins`, {
				headers: { authorization: `Bearer ${record.token}` },
			});
			if (res.ok) {
				const data = await res.json().catch(() => null);
				if (data && typeof data === "object" && data.tools && typeof data.tools === "object") {
					bridgeOriginCaches.set(record.pid, { at: Date.now(), tools: data.tools });
					return data.tools;
				}
			}
		} catch {
			/* 桥不可达：回落 */
		}
		return cached?.tools ?? null;
	}

	/** pi 源工具归属：进程内精确映射（模式 A）或桥拉取（分离模式）叠加静态扫描；纯扫描时保留 scan 标识。 */
	async function getPiToolOrigins() {
		const scan = getScanOrigins();
		let exact = null;
		try {
			exact = await getBridgeToolOrigins();
		} catch (err) {
			log(`工具归属精确映射读取失败，改用扫描结果：${err.message}`);
		}
		if (!exact || Object.keys(exact).length === 0) return scan;
		return { generatedAt: new Date().toISOString(), source: "pi", tools: { ...scan.tools, ...exact } };
	}

	/** 投影缓存 LRU：file -> { id, etag, full, light } */
	const projections = new Map();

	function readSessions(sourceId) {
		if (sourceId === "codex") return listCodexSessions({ codexRoot, projectDir: scope === "project" ? projectPath : undefined, liveWindowMs });
		return listSessions({ projectDir, sessionsRoot, liveWindowMs });
	}

	// 轨迹源注册表：宿主机存在才在 /api/sources 列出；后续每接一个 agent 加一项
	const SOURCES = [
		{ id: "pi", label: "Pi", available: () => true },
		{ id: "codex", label: "Codex", available: () => existsSync(codexRoot) },
	];

	/** 本服务可用的源：白名单优先；缺省模式 A（scope=project）只开放 pi，模式 B（all）为全部存在者。 */
	function availableSources() {
		const listed = sourceAllow ? SOURCES.filter((s) => sourceAllow.has(s.id)) : scope === "project" ? SOURCES.filter((s) => s.id === "pi") : SOURCES;
		return listed.filter((s) => s.available());
	}

	/** 请求的 source 参数：可用源白名单内的 id，非法值 400；缺省默认第一项。 */
	function sourceParam(url) {
		const listed = availableSources();
		const id = url.searchParams.get("source") ?? listed[0].id;
		if (!listed.some((s) => s.id === id)) return { error: `不支持的轨迹源：${id}（可选 ${listed.map((s) => s.id).join(" / ")}）` };
		return { id };
	}

	/** 解析请求想要的会话：id > 默认会话 > 最近活跃。 */
	function resolveSession(sessions, id) {
		if (id) return sessions.find((s) => s.id === id) ?? null;
		if (sessionFile) {
			const byFile = sessions.find((s) => s.file === sessionFile);
			if (byFile) return byFile;
		}
		return sessions[0] ?? null;
	}

	/** codex 主会话投影：主条目流 + 时间窗内 Guardian 审批条目合并，按时间序重建 parentId 链。 */
	function codexProjectionInput(session) {
		const { header, entries } = readCodexSession(session.file);
		// 找同项目、时间窗重叠的 Guardian 审批会话，注入审批条目
		const guardians = listCodexSessions({ codexRoot, liveWindowMs }).filter((g) => g.threadSource === "guardian_review" && g.projectPath && g.projectPath === session.projectPath);
		const mainStart = session.created ?? session.modified;
		const mainEnd = session.modified;
		const extraEntries = [];
		for (const g of guardians) {
			const gStart = g.created ?? g.modified;
			if (gStart < mainStart || gStart > mainEnd) continue; // 时间窗：审批发生在主会话活跃期内
			try {
				const gr = readGuardianApproval(g.file);
				extraEntries.push(...gr.entries);
			} catch {
				/* 单个 Guardian 文件不可读不影响主投影 */
			}
		}
		if (!extraEntries.length) return { header, entries, file: session.file };
		// 合并后按时间序排序并重建 parentId 线性链（activeBranch 沿链回溯取活动分支）
		const merged = [...entries, ...extraEntries];
		merged.sort((a, b) => {
			const ta = Date.parse(a.timestamp ?? "") || 0;
			const tb = Date.parse(b.timestamp ?? "") || 0;
			if (ta !== tb) return ta - tb;
			// 同时间戳：保持原相对顺序（主条目在前）
			return merged.indexOf(a) - merged.indexOf(b);
		});
		let prev = null;
		for (const entry of merged) {
			entry.parentId = prev ? prev.id : null;
			prev = entry;
		}
		return { header, entries: merged, file: session.file };
	}

	function getProjection(session, sourceId) {
		let etag;
		try {
			const st = statSync(session.file);
			etag = `${st.mtimeMs}-${st.size}`;
		} catch (err) {
			throw new Error(`无法读取会话文件：${session.file}（${err.code ?? err.message}）`);
		}
		const cached = projections.get(session.file);
		if (cached && cached.etag === etag) {
			projections.delete(session.file);
			projections.set(session.file, cached);
			return cached;
		}
		const full = sourceId === "codex" ? buildProjectionFrom(codexProjectionInput(session)) : buildProjection(session.file);
		const entry = { id: session.id, etag, full, light: toLight(full) };
		projections.delete(session.file);
		projections.set(session.file, entry);
		while (projections.size > MAX_CACHED_PROJECTIONS) {
			const oldest = projections.keys().next().value;
			projections.delete(oldest);
		}
		return entry;
	}

	function sendJson(res, status, body) {
		const safeBody =
			body && typeof body === "object" && typeof body.error === "string" ? { ...body, error: body.error.slice(0, 500) } : body;
		const data = JSON.stringify(safeBody);
		res.writeHead(status, {
			"content-type": "application/json; charset=utf-8",
			"content-length": Buffer.byteLength(data),
			"cache-control": "no-store",
		});
		res.end(data);
	}

	function sendText(res, status, text, type = "text/plain; charset=utf-8") {
		res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
		res.end(text);
	}

	const PREF_THEMES = new Set(["system", "light", "dark"]);

	/** prefs POST 的字段/类型校验；未知 key 交给 stateDb 统一拒绝。 */
	function assertPrefsPatch(global) {
		if (!global || typeof global !== "object" || Array.isArray(global)) throw new TypeError("global 需为对象");
		if (Object.prototype.hasOwnProperty.call(global, "theme") && !PREF_THEMES.has(global.theme)) {
			throw new TypeError("theme 非法");
		}
		if (Object.prototype.hasOwnProperty.call(global, "chatOpen") && typeof global.chatOpen !== "boolean") {
			throw new TypeError("chatOpen 需为布尔值");
		}
		for (const key of ["chatWidth", "composerHeight"]) {
			if (!Object.prototype.hasOwnProperty.call(global, key)) continue;
			if (typeof global[key] !== "number" || !Number.isFinite(global[key]) || global[key] < 0) {
				throw new TypeError(`${key} 需为非负数字`);
			}
		}
		if (Object.prototype.hasOwnProperty.call(global, "filters") && (!global.filters || typeof global.filters !== "object" || Array.isArray(global.filters))) {
			throw new TypeError("filters 需为对象");
		}
		if (Object.prototype.hasOwnProperty.call(global, "translate")) {
			if (!global.translate || typeof global.translate !== "object" || Array.isArray(global.translate)) {
				throw new TypeError("translate 需为对象");
			}
			if (global.translate.service !== undefined && !TRANSLATE_SERVICES.has(global.translate.service)) {
				throw new TypeError("translate.service 非法");
			}
			if (global.translate.to !== undefined && !TRANSLATE_LANGS.has(global.translate.to)) {
				throw new TypeError("translate.to 非法");
			}
			if (global.translate.mode !== undefined && typeof global.translate.mode !== "string") {
				throw new TypeError("translate.mode 需为字符串");
			}
		}
		if (Object.prototype.hasOwnProperty.call(global, "tools")) {
			if (!global.tools || typeof global.tools !== "object" || Array.isArray(global.tools)) {
				throw new TypeError("tools 需为对象");
			}
			if (global.tools.excluded !== undefined) {
				if (!Array.isArray(global.tools.excluded) || global.tools.excluded.some((name) => typeof name !== "string" || !name)) {
					throw new TypeError("tools.excluded 需为字符串数组");
				}
			}
			if (global.tools.excludeAll !== undefined && typeof global.tools.excludeAll !== "boolean") {
				throw new TypeError("tools.excludeAll 需为布尔值");
			}
		}
	}

	/** 会话 UI patch 校验；source/session 由调用方单列。 */
	function assertSessionPatch(patch) {
		if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new TypeError("会话偏好需为对象");
		const allowed = new Set(["threadId", "threadNew", "mode", "contextIds"]);
		for (const key of Object.keys(patch)) {
			if (!allowed.has(key)) throw new TypeError(`未知的会话偏好字段：${key}`);
		}
		if (Object.prototype.hasOwnProperty.call(patch, "threadId")) {
			if (patch.threadId !== null && typeof patch.threadId !== "string") throw new TypeError("threadId 需为字符串或 null");
		}
		if (Object.prototype.hasOwnProperty.call(patch, "threadNew") && typeof patch.threadNew !== "boolean") {
			throw new TypeError("threadNew 需为布尔值");
		}
		if (Object.prototype.hasOwnProperty.call(patch, "mode") && patch.mode !== "independent" && patch.mode !== "forward") {
			throw new TypeError("mode 非法");
		}
		if (Object.prototype.hasOwnProperty.call(patch, "contextIds")) {
			if (!Array.isArray(patch.contextIds) || patch.contextIds.some((id) => typeof id !== "string" || !id)) {
				throw new TypeError("contextIds 需为非空字符串数组");
			}
		}
	}

	/** 首帧主题：状态库可用时读 theme；失败一律回退 system。 */
	function bootTheme() {
		try {
			if (!stateDb?.capabilities?.ok) return "system";
			const theme = stateDb.getGlobalPrefs()?.global?.theme;
			return PREF_THEMES.has(theme) ? theme : "system";
		} catch {
			return "system";
		}
	}

	/** index.html 的首帧 boot 占位替换；主题 JSON 转义 <，避免提前闭合 script。 */
	function renderIndexHtml() {
		const html = readFileSync(join(webDir, "index.html"), "utf8");
		const payload = JSON.stringify({ theme: bootTheme() }).replace(/</g, "\\u003c");
		return html.replace("/*__TW_BOOT__*/ null", `/*__TW_BOOT__*/ ${payload}`);
	}

	// ---- 对话控制面（T1 起：capabilities；后续加线程/SSE） ----
	const requestedChat =
		options.chat === false ? false : options.chat === true || Boolean(options.chatDir || options.piBin || options.hostEntry);
	const chatOnLoopback = isLoopbackBindHost(host);
	const chatEnabled = requestedChat && chatOnLoopback;
	const chatDisabledReason =
		requestedChat && !chatOnLoopback
			? "对话服务已禁用：服务监听非回环地址"
			: "对话服务未启用（未注入 chatDir/piBin，或 --no-chat）";
	if (requestedChat && !chatOnLoopback) log(`[chat] 监听地址 ${host} 非回环，对话服务已禁用`);
	const piBin =
		typeof options.piBin === "string"
			? { cmd: options.piBin, argsPrefix: [], mode: true, display: options.piBin }
			: options.piBin;
	const chat = chatEnabled
		? createChatHost({
				agentDir,
				chatDir: options.chatDir ?? join(agentDir, "pi-chat-helper", "chats"),
				stateDb: stateDb?.capabilities?.ok ? stateDb : null,
				pi: piBin,
				hostEntry: options.hostEntry,
				hostExecPath: options.hostExecPath,
				sessionRoots: [sessionsRoot, codexRoot],
				readSessions,
				resolveSession,
				availableSources,
				getProjection: (session, sourceId) => getProjection(session, sourceId),
				findEvent,
				ssePingMs: options.chatPingMs,
				chatMaxChildren: options.chatMaxChildren,
				chatIdleTtlMs: options.chatIdleTtlMs,
				chatSweepMs: options.chatSweepMs,
				log,
			})
		: null;

	const CHAT_POSTS = new Set([
		"/api/chat/model",
		"/api/chat/thinking",
		"/api/chat/thread",
		"/api/chat/settings",
		"/api/chat/send",
		"/api/chat/stop",
		"/api/chat/approval",
		"/api/chat/resume",
		"/api/chat/forward",
	]);

	const problemRunner = stateDb?.capabilities?.ok
		? createProblemRunner({
				stateDb,
				pi: piBin,
				hostEntry: options.hostEntry,
				probePi: options.problemProbePi,
				runBatch: options.problemRunBatch,
				batchTimeoutMs: options.problemBatchTimeoutMs,
				log,
			})
		: null;

	const findModelCost = (modelRef) => {
		if (!modelRef || !agentDir) return null;
		const slash = modelRef.indexOf("/");
		if (slash <= 0) return null;
		const provider = modelRef.slice(0, slash);
		const id = modelRef.slice(slash + 1);
		const listed = listConfiguredModels(agentDir).models;
		const hit = listed.find((item) => item.provider === provider && item.id === id);
		return hit?.cost ?? null;
	};

	/** 问题树读取：底稿 + 人工覆盖层，直接输出前端主题视图结构，供 GET 与写接口复用。 */
	const topicTreePayload = (sourceId, treeSession) => {
		const base = stateDb.getTopicTree(sourceId, treeSession);
		const overrides = stateDb.getTopicOverrides(sourceId, treeSession);
		const applied = applyProblemOverrides(base, overrides);
		const activeJob = problemRunner?.getSessionActiveJob(sourceId, treeSession) ?? null;
		return {
			version: applied.version,
			currentVersion: PROBLEM_TREE_VERSION,
			model: applied.model,
			batchSize: applied.batchSize,
			stats: applied.stats,
			updatedAt: applied.updatedAt,
			trees: applied.trees,
			excluded: applied.excluded,
			staleOverrides: applied.staleOverrides,
			overrideCount: applied.overrideCount,
			activeJob,
		};
	};

	const server = createServer(async (req, res) => {
		try {
			let url;
			try {
				url = new URL(req.url ?? "/", "http://localhost");
			} catch {
				sendJson(res, 400, { error: "请求 URL 不合法" });
				return;
			}
			const pathname = url.pathname;
			const isChatPrefix = pathname.startsWith("/api/chat/");
			const isKnowledgeWrite = pathname === "/api/knowledge/collection" || pathname === "/api/knowledge/note";
			const isTreeWrite =
				pathname === "/api/trees/split" ||
				pathname === "/api/trees/split/continue" ||
				pathname === "/api/trees/cancel" ||
				pathname === "/api/trees/commit" ||
				pathname === "/api/trees/round" ||
				pathname === "/api/trees/issue" ||
				pathname === "/api/trees/reset";
			const gate = requestGate(
				req,
				isChatPrefix,
				pathname === "/api/prefs" || pathname === "/api/prefs/session" || pathname === "/api/session/delete" || isKnowledgeWrite || isTreeWrite,
			);
			if (gate) {
				sendJson(res, gate.status, { error: gate.error });
				return;
			}
			if (req.method === "POST") {
				// 只开放翻译、裁剪、删除、偏好、知识库与对话；其余 POST 一律 405
				if (
					pathname !== "/api/translate" &&
					pathname !== "/api/context-edit" &&
					pathname !== "/api/crop-entry" &&
					pathname !== "/api/session/delete" &&
					pathname !== "/api/prefs" &&
					pathname !== "/api/prefs/session" &&
					!isKnowledgeWrite &&
					!isTreeWrite &&
					!CHAT_POSTS.has(pathname)
				) {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
			} else if (req.method === "PATCH" || req.method === "DELETE") {
				// 知识库与主题树人工覆盖支持 PATCH/DELETE
				if (!isKnowledgeWrite && !isTreeWrite) {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
			} else if (req.method !== "GET" && req.method !== "HEAD") {
				sendJson(res, 405, { error: "method not allowed" });
				return;
			}

			if (pathname === "/api/service-info") {
				// 服务身份探针：/chat-helper start|stop 靠它识别本服务与停掉外部实例（如 npm run dev）
				sendJson(res, 200, {
					name: "pi-chat-helper",
				pid: process.pid,
				startedAt: bootIso,
					scope: options.scope ?? null,
				});
				return;
			}
			if (pathname === "/api/trees") {
				// 主题树：已保存的拆分结果（按轮次聚类的插件侧视图）
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				const src = sourceParam(url);
				if (src.error) {
					sendJson(res, 400, { error: src.error });
					return;
				}
				const treeSession = url.searchParams.get("session") ?? "";
				if (!treeSession) {
					sendJson(res, 400, { error: "缺少 session" });
					return;
				}
				try {
					sendJson(res, 200, topicTreePayload(src.id, treeSession));
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/quote") {
				// 问题树静态报价：复用 getProjection 缓存，不调用模型
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				const src = sourceParam(url);
				if (src.error) {
					sendJson(res, 400, { error: src.error });
					return;
				}
				const sessionId = url.searchParams.get("session") ?? "";
				if (!sessionId) {
					sendJson(res, 400, { error: "缺少 session" });
					return;
				}
				let session;
				try {
					session = resolveSession(readSessions(src.id), sessionId);
				} catch (err) {
					sendJson(res, 400, { error: err.message });
					return;
				}
				if (!session) {
					sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）" });
					return;
				}
				try {
					const prefs = stateDb.getGlobalPrefs().global ?? {};
					const modelParam = url.searchParams.get("model");
					const model = typeof modelParam === "string" && modelParam ? modelParam : typeof prefs.treeSplitModel === "string" ? prefs.treeSplitModel : "";
					const batchSize = clampBatchSize(url.searchParams.get("batchSize") ?? prefs.treeSplitBatchSize ?? DEFAULT_BATCH_SIZE);
					const extraParam = url.searchParams.get("allowExtraContext");
					const allowExtraContext =
						extraParam !== null
							? extraParam === "1" || extraParam === "true"
							: prefs.treeSplitExtraContext === true;
					const thinkingParam = url.searchParams.get("thinking");
					const thinking = isValidSplitThinking(thinkingParam)
						? thinkingParam
						: isValidSplitThinking(prefs.treeSplitThinking)
							? prefs.treeSplitThinking
							: "off";

					const entry = getProjection(session, src.id);
					const allQuestions = extractQuestions(entry.full ?? entry.light);
					const existing = stateDb.getTopicTree(src.id, sessionId);
					const existingTrees = existing.issues.filter((i) => !i.parentId).length;
					const lastIdx = existing.lastKey ? allQuestions.findIndex((q) => q.key === existing.lastKey) : -1;
					const incrementalQuestions = existing.issues.length > 0 && lastIdx >= 0 ? allQuestions.slice(lastIdx + 1) : [];
					const canIncremental = incrementalQuestions.length > 0;
					const requestedMode = url.searchParams.get("mode");
					const mode = requestedMode === "full" ? "full" : requestedMode === "incremental" && canIncremental ? "incremental" : canIncremental ? "incremental" : "full";

					const price = findModelCost(model);
					const priceOpts = {
						pricePerMillionIn: price?.input ?? null,
						pricePerMillionOut: price?.output ?? null,
					};
					const fullEstimate = estimateRun(allQuestions, { batchSize, allowExtraContext, ...priceOpts });
					const incrementalEstimate = canIncremental
						? estimateRun(incrementalQuestions, {
								batchSize,
								allowExtraContext,
								existingIssuesCount: existing.issues.length,
								...priceOpts,
							})
						: null;
					const activeEstimate = mode === "incremental" && incrementalEstimate ? incrementalEstimate : fullEstimate;

					sendJson(res, 200, {
						model,
						modelMissing: !isValidSplitModel(model),
						batchSize,
						allowExtraContext,
						thinking,
						mode,
						existingTrees,
						canIncremental,
						incrementalRounds: incrementalQuestions.length,
						totalRounds: allQuestions.length,
						...activeEstimate,
						fullEstimate,
						incrementalEstimate,
						activeJob: problemRunner?.getSessionActiveJob(src.id, sessionId) ?? null,
					});
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/round") {
				// 轮次级人工修正：改归属 / 拆为新问题 / 移出主题（PATCH）；恢复单轮（DELETE）
				if (req.method !== "PATCH" && req.method !== "DELETE") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				const sourceId = typeof body?.source === "string" ? body.source : "";
				const sessionId = typeof body?.sessionId === "string" ? body.sessionId : typeof body?.session === "string" ? body.session : "";
				const key = typeof body?.key === "string" ? body.key : "";
				if (!sourceId || !sessionId || !key) {
					sendJson(res, 400, { error: "缺少 source、sessionId 或 key" });
					return;
				}
				try {
					if (req.method === "DELETE") {
						const cleared = stateDb.clearTopicOverrides(sourceId, sessionId, { key });
						sendJson(res, 200, { ok: true, cleared, ...topicTreePayload(sourceId, sessionId) });
						return;
					}
					const base = stateDb.getTopicTree(sourceId, sessionId);
					if (!base.rounds.length) {
						sendJson(res, 409, { error: "尚未拆分主题，无法人工调整" });
						return;
					}
					const patch = {};
					for (const field of ["issueId", "excluded", "newIssue"]) {
						if (Object.prototype.hasOwnProperty.call(body, field)) patch[field] = body[field];
					}
					const allowed = new Set(["source", "sessionId", "session", "key", ...Object.keys(patch)]);
					if (Object.keys(body).some((field) => !allowed.has(field))) {
						sendJson(res, 400, { error: "包含未知字段" });
						return;
					}
					if (!Object.keys(patch).length) {
						sendJson(res, 400, { error: "没有要修改的字段" });
						return;
					}
					const overrides = stateDb.getTopicOverrides(sourceId, sessionId);
					const effective = applyProblemOverrides(base, overrides);
					const checkFlat = { issues: effective.flat.issues, rounds: effective.allRounds };
					const checked = validateRoundOverride(checkFlat, { key, ...patch });
					if (!checked.ok) {
						sendJson(res, 400, { error: `人工调整不合法：${checked.reason}`, reason: checked.reason });
						return;
					}
					if (patch.newIssue) {
						const newId = `M${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
						const pid = patch.newIssue.parentId ? String(patch.newIssue.parentId).trim() : ROOT_PARENT;
						stateDb.setTopicIssueOverride(sourceId, sessionId, newId, {
							title: String(patch.newIssue.title).trim(),
							goal: typeof patch.newIssue.goal === "string" ? patch.newIssue.goal.trim() : "",
							parentId: pid,
							manual: true,
						});
						stateDb.setTopicRoundOverride(sourceId, sessionId, key, { issueId: newId, excluded: false });
					} else {
						const roundPatch = {};
						if (Object.prototype.hasOwnProperty.call(patch, "issueId")) roundPatch.issueId = patch.issueId;
						if (Object.prototype.hasOwnProperty.call(patch, "excluded")) roundPatch.excluded = patch.excluded;
						stateDb.setTopicRoundOverride(sourceId, sessionId, key, roundPatch);
					}
					sendJson(res, 200, { ok: true, ...topicTreePayload(sourceId, sessionId) });
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/issue") {
				// 问题级人工修正：重命名 / 改目标 / 改父问题 / 合并 / 隐藏（PATCH）；恢复单个问题（DELETE）
				if (req.method !== "PATCH" && req.method !== "DELETE") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				const sourceId = typeof body?.source === "string" ? body.source : "";
				const sessionId = typeof body?.sessionId === "string" ? body.sessionId : typeof body?.session === "string" ? body.session : "";
				const issueId = typeof body?.issueId === "string" ? body.issueId : "";
				if (!sourceId || !sessionId || !issueId) {
					sendJson(res, 400, { error: "缺少 source、sessionId 或 issueId" });
					return;
				}
				try {
					if (req.method === "DELETE") {
						const cleared = stateDb.clearTopicOverrides(sourceId, sessionId, { issueId });
						sendJson(res, 200, { ok: true, cleared, ...topicTreePayload(sourceId, sessionId) });
						return;
					}
					const base = stateDb.getTopicTree(sourceId, sessionId);
					if (!base.issues.length) {
						sendJson(res, 409, { error: "尚未拆分主题，无法人工调整" });
						return;
					}
					const patch = {};
					for (const field of ["title", "goal", "parentId", "mergedInto", "hidden"]) {
						if (Object.prototype.hasOwnProperty.call(body, field)) patch[field] = body[field];
					}
					const allowed = new Set(["source", "sessionId", "session", "issueId", ...Object.keys(patch)]);
					if (Object.keys(body).some((field) => !allowed.has(field))) {
						sendJson(res, 400, { error: "包含未知字段" });
						return;
					}
					if (!Object.keys(patch).length) {
						sendJson(res, 400, { error: "没有要修改的字段" });
						return;
					}
					const overrides = stateDb.getTopicOverrides(sourceId, sessionId);
					const effective = applyProblemOverrides(base, overrides);
					// 允许对已被隐藏的问题取消隐藏（hidden: false）
					const knownIssues = [...effective.flat.issues];
					if (!knownIssues.some((i) => i.id === issueId)) {
						const baseHit = base.issues.find((i) => i.id === issueId);
						const ovHit = overrides.issues[issueId];
						if (baseHit || ovHit) knownIssues.push(baseHit ?? { id: issueId, parentId: null, title: ovHit.title ?? issueId });
					}
					const validatePatch = { issueId, ...patch };
					if (Object.prototype.hasOwnProperty.call(validatePatch, "parentId") && validatePatch.parentId === null) {
						validatePatch.parentId = ROOT_PARENT;
					}
					const checked = validateIssueOverride({ issues: knownIssues, rounds: effective.allRounds }, validatePatch);
					if (!checked.ok) {
						sendJson(res, 400, { error: `人工调整不合法：${checked.reason}`, reason: checked.reason });
						return;
					}
					const storePatch = { ...patch };
					if (Object.prototype.hasOwnProperty.call(storePatch, "parentId") && storePatch.parentId === null) {
						storePatch.parentId = ROOT_PARENT;
					}
					stateDb.setTopicIssueOverride(sourceId, sessionId, issueId, storePatch);
					sendJson(res, 200, { ok: true, ...topicTreePayload(sourceId, sessionId) });
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/reset") {
				// 恢复自动：按 key / issueId 清除人工覆盖；都不传则清空整个会话
				if (req.method !== "POST") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				const sourceId = typeof body?.source === "string" ? body.source : "";
				const sessionId = typeof body?.sessionId === "string" ? body.sessionId : typeof body?.session === "string" ? body.session : "";
				if (!sourceId || !sessionId) {
					sendJson(res, 400, { error: "缺少 source 或 sessionId" });
					return;
				}
				try {
					let cleared;
					if (typeof body.key === "string" && body.key) {
						cleared = stateDb.clearTopicOverrides(sourceId, sessionId, { key: body.key });
					} else if (typeof body.issueId === "string" && body.issueId) {
						const payload = topicTreePayload(sourceId, sessionId);
						const targetTree = payload.trees.find((t) => t.id === body.issueId || (t.issues ?? []).some((i) => i.id === body.issueId));
						const issueIds = new Set([body.issueId]);
						const roundKeys = [];
						if (targetTree) {
							// 收集 target 及其全部后代子问题与所属轮次
							let changed = true;
							while (changed) {
								changed = false;
								for (const item of targetTree.issues ?? []) {
									if (item.parentId && issueIds.has(item.parentId) && !issueIds.has(item.id)) {
										issueIds.add(item.id);
										changed = true;
									}
								}
							}
							for (const r of targetTree.rounds ?? []) {
								if (issueIds.has(r.issueId)) roundKeys.push(r.key);
							}
						}
						cleared = stateDb.clearTopicOverrides(sourceId, sessionId, { issueIds: [...issueIds], roundKeys });
					} else {
						cleared = stateDb.clearTopicOverrides(sourceId, sessionId);
					}
					sendJson(res, 200, { ok: true, cleared, ...topicTreePayload(sourceId, sessionId) });
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/split") {
				// GET ?job=… 查任务进度；POST 启动内存问题树拆分任务
				if (req.method === "GET" || req.method === "HEAD") {
					const snap = problemRunner?.getJob(String(url.searchParams.get("job") ?? ""));
					if (!snap) {
						sendJson(res, 404, { error: "任务不存在" });
						return;
					}
					sendJson(res, 200, snap);
					return;
				}
				if (req.method !== "POST") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok || !problemRunner) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				const source = String(body?.source ?? "");
				const sessionId = String(body?.sessionId ?? body?.session ?? "");
				const srcCheck = sourceParam(new URL(`http://x/?source=${encodeURIComponent(source)}&id=${encodeURIComponent(sessionId)}`));
				if (srcCheck.error) {
					sendJson(res, 400, { error: srcCheck.error });
					return;
				}
				let session;
				try {
					session = resolveSession(readSessions(srcCheck.id), sessionId);
				} catch (err) {
					sendJson(res, 400, { error: err.message });
					return;
				}
				if (!session) {
					sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）" });
					return;
				}
				try {
					const prefs = stateDb.getGlobalPrefs().global ?? {};
					const model = typeof body?.model === "string" && body.model ? body.model : typeof prefs.treeSplitModel === "string" ? prefs.treeSplitModel : "";
					if (!isValidSplitModel(model)) {
						sendJson(res, 400, { error: "请先在设置中选择拆分模型", reason: "missing-model" });
						return;
					}
					const tokenLimit = Number(body?.tokenLimit);
					if (!Number.isFinite(tokenLimit) || tokenLimit <= 0) {
						sendJson(res, 400, { error: "请先确认本次拆分的 token 上限", reason: "missing-token-limit" });
						return;
					}
					const batchSize = clampBatchSize(body?.batchSize ?? prefs.treeSplitBatchSize ?? DEFAULT_BATCH_SIZE);
					const allowExtraContext =
						typeof body?.allowExtraContext === "boolean" ? body.allowExtraContext : prefs.treeSplitExtraContext === true;
					const thinking = isValidSplitThinking(body?.thinking)
						? body.thinking
						: isValidSplitThinking(prefs.treeSplitThinking)
							? prefs.treeSplitThinking
							: "off";

					const entry = getProjection(session, srcCheck.id);
					const allQuestions = extractQuestions(entry.full ?? entry.light);
					if (!allQuestions.length) {
						sendJson(res, 400, { error: "当前会话没有可分析的用户提问" });
						return;
					}

					const existing = stateDb.getTopicTree(srcCheck.id, sessionId);
					const existingTreesCount = existing.issues.filter((i) => !i.parentId).length;
					let mode = body?.mode === "incremental" ? "incremental" : "full";
					let questions = allQuestions;
					let seedTree = null;

					if (mode === "incremental") {
						const lastIdx = existing.lastKey ? allQuestions.findIndex((q) => q.key === existing.lastKey) : -1;
						if (!existing.issues.length || lastIdx < 0) {
							sendJson(res, 409, { error: "当前会话分支与上次记录不一致，请改用全量重新拆分" });
							return;
						}
						const delta = allQuestions.slice(lastIdx + 1);
						if (!delta.length) {
							sendJson(res, 409, { error: "没有新增的提问轮次" });
							return;
						}
						// 把应用了人工覆盖的有效目录喂给增量分析，尊重用户已做修正
						const overrides = stateDb.getTopicOverrides(srcCheck.id, sessionId);
						const effective = applyProblemOverrides(existing, overrides);
						seedTree = effective.flat;
						questions = delta;
					}

					const snapshot = problemRunner.startJob({
						source: srcCheck.id,
						sessionId,
						trajectoryFile: session.file,
						questions,
						seedTree,
						existingTreesCount,
						mode,
						model,
						batchSize,
						tokenLimit,
						allowExtraContext,
						thinking,
					});
					sendJson(res, 200, { ok: true, ...snapshot });
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/split/trace") {
				// 拆分临时对话：?job=…&after=… 增量读取（运行中与历史共用）
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				const jobId = String(url.searchParams.get("job") ?? "");
				if (!jobId) {
					sendJson(res, 400, { error: "缺少 job" });
					return;
				}
				try {
					const after = Math.max(0, Math.floor(Number(url.searchParams.get("after")) || 0));
					const limit = Math.min(500, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 200)));
					const entries = stateDb.listSplitTrace(jobId, { after, limit });
					const row = stateDb.getSplitJob(jobId);
					const job = problemRunner?.getJob(jobId) ?? row;
					// 内存快照不含数据库行数：对话条数以 SQLite 为准
					if (job && row) job.traceCount = row.traceCount;
					const lastSeq = entries.length ? entries[entries.length - 1].seq : after;
					sendJson(res, 200, { ok: true, jobId, entries, lastSeq, job });
				} catch (err) {
					sendJson(res, 500, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/split/history") {
				// 拆分历史：当前会话的全部任务摘要（新→旧），含运行中/暂停/完成/中断
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				const src = sourceParam(url);
				if (src.error) {
					sendJson(res, 400, { error: src.error });
					return;
				}
				const historySession = String(url.searchParams.get("session") ?? "");
				if (!historySession) {
					sendJson(res, 400, { error: "缺少 session" });
					return;
				}
				try {
					const limit = Number(url.searchParams.get("limit")) || 20;
					const jobs = stateDb.listSplitJobs(src.id, historySession, { limit });
					sendJson(res, 200, {
						ok: true,
						jobs,
						activeJob: problemRunner?.getSessionActiveJob(src.id, historySession) ?? null,
					});
				} catch (err) {
					sendJson(res, 400, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/split/continue") {
				// 暂停后续跑：追加 token 上限 / 换模型 / 跳过当前失败批次兜底继续
				if (req.method !== "POST") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!problemRunner) {
					sendJson(res, 503, { error: "状态存储不可用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				const out = problemRunner.continueJob(body?.jobId, {
					tokenLimit: body?.tokenLimit,
					model: body?.model,
					skipFailedBatch: body?.skipFailedBatch === true,
				});
				if (!out.ok) {
					sendJson(res, out.status ?? 400, { error: out.error });
					return;
				}
				sendJson(res, 200, { ok: true, ...out.snapshot });
				return;
			}
			if (pathname === "/api/trees/commit") {
				// 确认覆盖：把内存 ready 终稿汇总写入 topic_tree
				if (req.method !== "POST") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!problemRunner) {
					sendJson(res, 503, { error: "状态存储不可用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				try {
					const out = problemRunner.commitJob(body?.jobId);
					if (!out.ok) {
						sendJson(res, out.status ?? 400, { error: out.error });
						return;
					}
					sendJson(res, 200, { ok: true, ...out.snapshot });
				} catch (err) {
					sendJson(res, 500, { error: err.message });
				}
				return;
			}
			if (pathname === "/api/trees/cancel") {
				if (req.method !== "POST") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				if (!problemRunner) {
					sendJson(res, 503, { error: "状态存储不可用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				const out = problemRunner.cancelJob(body?.jobId, { discard: body?.discard === true });
				if (!out.ok) {
					sendJson(res, out.status ?? 400, { error: out.error });
					return;
				}
				sendJson(res, 200, { ok: true, ...out.snapshot });
				return;
			}
			if (pathname === "/api/models") {
				// 设置对话框：可用模型列表（读 models.json/auth.json，不 spawn 子进程）
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				sendJson(res, 200, listConfiguredModels(agentDir));
				return;
			}
			if (pathname === "/api/knowledge") {
				// 知识库：目录 + 笔记索引（笔记只存指向轨迹事件的引用，不存正文副本）
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				if (req.method !== "GET" && req.method !== "HEAD") {
					sendJson(res, 405, { error: "method not allowed" });
					return;
				}
				sendJson(res, 200, stateDb.listKnowledge());
				return;
			}
			if (pathname === "/api/knowledge/collection") {
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					sendJson(res, 400, { error: "请求体必须是对象" });
					return;
				}
				try {
					if (req.method === "POST") {
						sendJson(res, 200, { ok: true, collection: stateDb.createKnowledgeCollection(body.name) });
						return;
					}
					if (req.method === "PATCH") {
						sendJson(res, 200, { ok: true, collection: stateDb.renameKnowledgeCollection(body.id, body.name) });
						return;
					}
					if (req.method === "DELETE") {
						sendJson(res, 200, { ok: true, ...stateDb.deleteKnowledgeCollection(body.id) });
						return;
					}
					sendJson(res, 405, { error: "method not allowed" });
					return;
				} catch (err) {
					sendJson(res, 400, { error: err.message });
					return;
				}
			}
			if (pathname === "/api/knowledge/note") {
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, { error: "状态存储不可用", reason: stateDb?.capabilities?.reason ?? "状态存储未启用" });
					return;
				}
				let body;
				try {
					body = JSON.parse((await readBody(req)) || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					sendJson(res, 400, { error: "请求体必须是对象" });
					return;
				}
				try {
					// GET /api/knowledge/note?id=… ：取单篇笔记正文（HTML 快照＋纯文本＋徽标）
					if (req.method === "GET" || req.method === "HEAD") {
						const id = url.searchParams.get("id") ?? "";
						if (!id) {
							sendJson(res, 400, { error: "缺少 id" });
							return;
						}
						const note = stateDb.getKnowledgeNote(id);
						if (!note) {
							sendJson(res, 404, { error: "笔记不存在" });
							return;
						}
						sendJson(res, 200, { ok: true, note });
						return;
					}
					if (req.method === "POST") {
						sendJson(res, 200, { ok: true, note: stateDb.addKnowledgeNote(body) });
						return;
					}
					if (req.method === "PATCH") {
						sendJson(res, 200, { ok: true, ...stateDb.moveKnowledgeNote(body.id, body.collectionId) });
						return;
					}
					if (req.method === "DELETE") {
						sendJson(res, 200, { ok: true, ...stateDb.deleteKnowledgeNote(body.id) });
						return;
					}
					sendJson(res, 405, { error: "method not allowed" });
					return;
				} catch (err) {
					sendJson(res, 400, { error: err.message });
					return;
				}
			}
			if (pathname === "/api/prefs/session") {
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, {
						error: "状态存储不可用",
						reason: stateDb?.capabilities?.reason ?? "状态存储未启用",
					});
					return;
				}
				if (req.method === "GET" || req.method === "HEAD") {
					const source = url.searchParams.get("source") ?? "";
					const sessionId = url.searchParams.get("session") ?? "";
					if (!source || !sessionId) {
						sendJson(res, 400, { error: "缺少 source 或 session" });
						return;
					}
					sendJson(res, 200, stateDb.getSessionUi(source, sessionId));
					return;
				}
				let raw;
				try {
					raw = await readBody(req);
				} catch (err) {
					sendJson(res, err.status ?? 400, { error: err.message });
					return;
				}
				let body;
				try {
					body = JSON.parse(raw);
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					sendJson(res, 400, { error: "请求体必须是对象" });
					return;
				}
				const allowedBody = new Set(["source", "session", "threadId", "threadNew", "mode", "contextIds"]);
				if (Object.keys(body).some((key) => !allowedBody.has(key))) {
					sendJson(res, 400, { error: "会话偏好包含未知字段" });
					return;
				}
				const source = typeof body.source === "string" ? body.source : "";
				const sessionId = typeof body.session === "string" ? body.session : "";
				if (!source || !sessionId) {
					sendJson(res, 400, { error: "缺少 source 或 session" });
					return;
				}
				const patch = {};
				for (const key of ["threadId", "threadNew", "mode", "contextIds"]) {
					if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key];
				}
				try {
					assertSessionPatch(patch);
					sendJson(res, 200, stateDb.setSessionUi(source, sessionId, patch));
				} catch (err) {
					sendJson(res, err instanceof TypeError ? 400 : 500, { error: err?.message ?? "会话偏好保存失败" });
				}
				return;
			}

			if (pathname === "/api/prefs") {
				if (!stateDb?.capabilities?.ok) {
					sendJson(res, 503, {
						error: "状态存储不可用",
						reason: stateDb?.capabilities?.reason ?? "状态存储未启用",
					});
					return;
				}
				if (req.method === "GET" || req.method === "HEAD") {
					sendJson(res, 200, stateDb.getGlobalPrefs());
					return;
				}
				let raw;
				try {
					raw = await readBody(req);
				} catch (err) {
					sendJson(res, err.status ?? 400, { error: err.message });
					return;
				}
				let body;
				try {
					body = JSON.parse(raw);
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => key !== "global")) {
					sendJson(res, 400, { error: "请求体需为 { global: {...} }" });
					return;
				}
				try {
					assertPrefsPatch(body.global);
					sendJson(res, 200, stateDb.setGlobalPrefs(body.global));
				} catch (err) {
					sendJson(res, err instanceof TypeError ? 400 : 500, { error: err?.message ?? "偏好保存失败" });
				}
				return;
			}

			if (pathname.startsWith("/api/chat/")) {
				if (pathname === "/api/chat/consoles") {
					if (!chatEnabled) {
						sendJson(res, 501, { error: chatDisabledReason });
						return;
					}
					const src = sourceParam(url);
					if (src.error) {
						sendJson(res, 400, { error: src.error });
						return;
					}
					const sessionFilter = url.searchParams.get("session");
					const records = src.id === "pi" ? readConsoles({ consolesDir }) : [];
					const filtered = sessionFilter ? records.filter((record) => record.sessionId === sessionFilter) : records;
					sendJson(res, 200, {
						source: src.id,
						refreshedAt: new Date().toISOString(),
						consoles: publicConsoles(filtered),
					});
					return;
				}
				if (pathname === "/api/chat/forward") {
					if (!chatEnabled) {
						sendJson(res, 501, { error: chatDisabledReason });
						return;
					}
					let raw;
					try {
						raw = await readBody(req);
					} catch (err) {
						sendJson(res, err.status ?? 400, { error: err.message });
						return;
					}
					let body;
					try {
						body = JSON.parse(raw);
					} catch {
						sendJson(res, 400, { error: "请求体不是 JSON", code: "bad_request" });
						return;
					}
					if (!body || typeof body !== "object" || Array.isArray(body)) {
						sendJson(res, 400, { error: "请求体必须是对象", code: "bad_request" });
						return;
					}
					const source = typeof body.source === "string" ? body.source : "";
					if (!source) {
						sendJson(res, 400, { error: "缺少 source", code: "bad_request" });
						return;
					}
					if (!availableSources().some((item) => item.id === source)) {
						sendJson(res, 400, { error: `不支持的轨迹源：${source}`, code: "unsupported_source" });
						return;
					}
					if (source !== "pi") {
						sendJson(res, 400, { error: "控制台转发只支持 pi", code: "unsupported_source" });
						return;
					}
					const sessionId = typeof body.session === "string" ? body.session : "";
					if (!sessionId) {
						sendJson(res, 400, { error: "缺少 session", code: "bad_request" });
						return;
					}
					const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
					if (!prompt) {
						sendJson(res, 400, { error: "prompt 不能为空", code: "prompt_empty" });
						return;
					}
					if (prompt.length > CONSOLE_PROMPT_MAX_CHARS) {
						sendJson(res, 400, { error: `prompt 超过 ${CONSOLE_PROMPT_MAX_CHARS} 字符`, code: "prompt_too_large" });
						return;
					}
					const delivery = body.delivery ?? "auto";
					if (delivery !== "auto" && delivery !== "followUp" && delivery !== "steer") {
						sendJson(res, 400, { error: "delivery 非法", code: "bad_delivery" });
						return;
					}
					const pid = body.pid ?? null;
					if (pid !== null && !(Number.isInteger(pid) && pid > 0)) {
						sendJson(res, 400, { error: "pid 必须是正整数", code: "bad_pid" });
						return;
					}
					const sessions = readSessions("pi");
					const session = resolveSession(sessions, sessionId);
					const records = readConsoles({ consolesDir });
					let sessionFile = session?.file;
					if (!session) {
						// 新 TUI 可能已注册但 session 文件尚未落盘（首条消息前）：按注册表里的 sessionId 精确回落。
						const byId = records.filter((record) => record.sessionId === sessionId);
						if (byId.length === 0) {
							sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）", code: "session_not_found" });
							return;
						}
						let pool = byId;
						if (Number.isInteger(pid) && pid > 0) {
							const byPid = byId.filter((record) => record.pid === pid);
							if (byPid.length === 1) pool = byPid;
						}
						if (pool.length > 1) {
							sendJson(res, 409, { error: "检测到多个控制台", code: "ambiguous_console", consoles: publicConsoles(byId) });
							return;
						}
						sessionFile = pool[0].sessionFile;
					}
					const matched = matchConsole(records, sessionFile, pid);
					if (matched.error) {
						sendJson(res, 409, {
							error: matched.error === "ambiguous_console" ? "检测到多个控制台" : "未检测到可转发控制台",
							code: matched.error,
							consoles: matched.candidates ? publicConsoles(matched.candidates) : undefined,
						});
						return;
					}
					const result = await forwardToConsole({ record: matched.record, prompt, delivery });
					if (!result.ok) {
						if (result.kind === "offline") {
							sendJson(res, 409, { error: "控制台已离线", code: "console_offline" });
							return;
						}
						if (result.kind === "timeout") {
							sendJson(res, 504, { error: "控制台响应超时", code: "bridge_timeout" });
							return;
						}
						if (result.kind === "mismatch") {
							sendJson(res, 409, { error: "控制台已切换到其他会话", code: "session_mismatch" });
							return;
						}
						sendJson(res, 502, { error: result.error || "控制台发送失败", code: "bridge_error" });
						return;
					}
					sendJson(res, 200, {
						ok: true,
						console: { sessionId: matched.record.sessionId, pid: matched.record.pid, state: result.state },
						delivery: result.delivery,
						acceptedAt: new Date().toISOString(),
					});
					return;
				}
				if (chat) {
					let chatBody = null;
					if (req.method === "POST") {
						try {
							chatBody = await readBody(req);
						} catch (err) {
							sendJson(res, err.status ?? 400, { error: err.message });
							return;
						}
					}
					if (await chat.handle(req, res, url, chatBody, sendJson)) return;
				}
				if (pathname === "/api/chat/capabilities") {
					sendJson(res, 200, {
						enabled: false,
						backend: "pi-rpc",
						piVersion: null,
						piBin: null,
						chatDir: null,
						profiles: [],
						defaultProfile: null,
						features: {},
						reason: chatDisabledReason,
					});
					return;
				}
				sendJson(res, 501, { error: chatDisabledReason });
				return;
			}

			if (pathname === "/api/health") {
				sendJson(res, 200, {
					ok: true,
					pid: process.pid,
					scope,
					port: server.address()?.port,
					projectDir: projectDir ?? null,
					projectPath: projectPath ?? null,
					sources: availableSources().map((s) => s.id),
					sessionsRoot,
					current: defaultSessionId(),
				});
				return;
			}

			if (pathname === "/api/tool-origins") {
				// codex 源：返回 codex 原生工具归属（不查 pi 扫描，避免把 codex 工具误归到 pi 包）
				if (url.searchParams.get("source") === "codex") {
					const tools = {};
					for (const name of ["exec", "send_message", "spawn_agent", "wait_agent", "followup_task", "list_agents"]) {
						tools[name] = { kind: "builtin", label: "Codex 内置" };
					}
					sendJson(res, 200, { generatedAt: new Date().toISOString(), source: "codex", tools });
					return;
				}
				sendJson(res, 200, await getPiToolOrigins());
				return;
			}

			if (pathname === "/api/sources") {
				sendJson(res, 200, {
				sources: availableSources().map((s) => ({ id: s.id, label: s.label, sessions: readSessions(s.id).length })),
				});
				return;
			}

			if (pathname === "/api/sessions") {
			const src = sourceParam(url);
			if (src.error) {
					sendJson(res, 400, { error: src.error });
				return;
			}
			const sessions = readSessions(src.id);
				// 聚焦会话：最新心跳的活控制台所在会话（分离模式的「当前在做什么」信号；pi 源独有）
				const focusSessionId = src.id === "pi" ? (readConsoles({ consolesDir })[0]?.sessionId ?? null) : null;
				const focusListed = focusSessionId && sessions.some((s) => s.id === focusSessionId) ? focusSessionId : null;
				sendJson(res, 200, {
				scope,
				current: src.id === "codex" ? sessions[0]?.id ?? null : (focusListed ?? defaultSessionId() ?? sessions[0]?.id ?? null),
				focusSessionId: focusListed,
					sessions: sessions.map((s) => ({
						id: s.id,
						file: s.file,
						projectPath: s.projectPath,
						projectDir: s.projectDir,
						name: s.name,
						firstMessage: s.firstMessage,
						created: s.created,
						modified: s.modified,
						size: s.size,
						live: s.live,
						threadSource: s.threadSource ?? null,
						taskName: s.taskName ?? null,
						sender: s.sender ?? null,
					})),
				});
				return;
			}

			if (pathname === "/api/session") {
			const src = sourceParam(url);
			if (src.error) {
					sendJson(res, 400, { error: src.error });
				return;
			}
			const sessions = readSessions(src.id);
			const session = resolveSession(sessions, url.searchParams.get("id"));
				if (!session) {
					sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）" });
					return;
				}
				let entry;
				try {
					entry = getProjection(session, src.id);
				} catch (err) {
					sendJson(res, 500, { error: err.message });
					return;
				}
				const want = url.searchParams.get("v");
				if (want && want === entry.etag) {
					sendJson(res, 200, { changed: false, etag: entry.etag });
					return;
				}
				// 分离模式裁剪通道：本会话命中的活控制台桥（无则回落进程内 hooks 语义）
				const bridgeRec = bridgeCropRecord(session.file);
				sendJson(res, 200, {
					changed: true,
					// 可写上下文：模式 A 进程内注入 onContextEdit，或分离模式命中声明 crop 能力的控制台桥；
					// 隐藏轮（轮首 user entry id）优先进程内存态，否则从投影裁剪状态恢复（custom 条目，pi 落盘），
					// 前端用事件 id 前缀对齐轮次，刷新后剪刀状态自动恢复
					contextEdit: typeof options.onContextEdit === "function" || bridgeRec !== null,
					hiddenUserIds: (() => {
						const state = typeof options.getContextHidden === "function" ? options.getContextHidden() : null;
						if (state && state.sessionFile === session.file) return state.ids;
						return entry.full.meta?.cropState?.hiddenUserIds ?? [];
					})(),
					// 单条裁剪：当前会话被裁剪的 entry id（前端用事件 id 前缀对齐条目）
					cropEdit: typeof options.onCropEntry === "function" || bridgeRec !== null,
					croppedEntryIds: (() => {
						const state = typeof options.getCropState === "function" ? options.getCropState() : null;
						if (state && state.sessionFile === session.file) return state.ids;
						return entry.full.meta?.cropState?.croppedEntryIds ?? [];
					})(),
					etag: entry.etag,
					sessionId: session.id,
					stale: false,
					meta: entry.light.meta,
					questions: entry.light.questions,
				});
				return;
			}

			if (pathname === "/api/event") {
			const src = sourceParam(url);
			if (src.error) {
					sendJson(res, 400, { error: src.error });
				return;
			}
			const eventId = url.searchParams.get("id");
				if (!eventId) {
					sendJson(res, 400, { error: "缺少 id" });
					return;
				}
				const sessions = readSessions(src.id);
				const session = resolveSession(sessions, url.searchParams.get("session"));
				if (!session) {
					sendJson(res, 404, { error: "会话不存在" });
					return;
				}
				let entry;
				try {
					entry = getProjection(session, src.id);
				} catch (err) {
					sendJson(res, 500, { error: err.message });
					return;
				}
				const event = findEvent(entry.full, eventId);
				if (!event) {
					sendJson(res, 404, { error: "事件不存在（可能会话已变更）" });
					return;
				}
				sendJson(res, 200, { etag: entry.etag, sessionId: session.id, event });
				return;
			}

			if (pathname === "/api/session/delete") {
				// 真删除：把会话 jsonl 从磁盘移除（仅 pi 源）。路径只取自扫描结果，
				// 不信客户端；live / 当前会话 / 控制台绑定 / 对话子进程占用的都拒绝。
				let raw;
				try {
					raw = await readBody(req);
				} catch (err) {
					sendJson(res, err.status ?? 400, { error: err.message });
					return;
				}
				let body;
				try {
					body = JSON.parse(raw);
				} catch {
					sendJson(res, 400, { error: "请求体不是 JSON" });
					return;
				}
				if (!body || typeof body !== "object" || Array.isArray(body)) {
					sendJson(res, 400, { error: "请求体必须是对象" });
					return;
				}
				const id = typeof body.id === "string" ? body.id : "";
				if (!id) {
					sendJson(res, 400, { error: "缺少 id" });
					return;
				}
				if (String(body.source ?? "pi") !== "pi") {
					sendJson(res, 400, { error: "仅 pi 源支持删除会话" });
					return;
				}
				const session = findSession(readSessions("pi"), id);
				if (!session) {
					sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）" });
					return;
				}
				if (sessionFile && session.file === sessionFile) {
					sendJson(res, 409, { error: "这是当前运行中的会话，不能删除" });
					return;
				}
				if (session.live) {
					sendJson(res, 409, { error: "会话仍在写入（30 秒内有活动），稍后再删" });
					return;
				}
				const matchedConsole = matchConsole(readConsoles({ consolesDir }), session.file);
				if (matchedConsole.record) {
					sendJson(res, 409, { error: "有控制台进程绑定该会话，先退出该控制台再删" });
					return;
				}
				const chatHolding =
					chat && [...chat.children.values()].some((record) => record.sessionFile === session.file);
				if (chatHolding) {
					sendJson(res, 409, { error: "对话子进程正在使用该会话，先关闭对应对话再删" });
					return;
				}
				try {
					rmSync(session.file);
				} catch (err) {
					sendJson(res, 500, { error: `删除失败：${err.code ?? err.message}` });
					return;
				}
				projections.delete(session.file);
				dropSessionCache(session.file);
				sendJson(res, 200, { ok: true, id: session.id, file: session.file });
				return;
			}

			if (pathname === "/api/context-edit") {
				// 隐藏/解除一轮的模型上下文：模式 A 走进程内 onContextEdit；分离服务经
				// console-bridge 的 /crop 回调写回活控制台（改文件不会被运行中的 pi 感知，禁止直写）。
				// 实现由扩展负责：custom 条目持久化 + context 事件过滤 messages（见 index.ts）
				const body = await readBody(req);
				let payload;
				try {
					payload = JSON.parse(body || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是合法 JSON" });
					return;
				}
				if (String(payload.source ?? "pi") !== "pi") {
					sendJson(res, 400, { error: "仅 pi 源支持上下文编辑" });
					return;
				}
				const qIndex = Number(payload.qIndex);
				const hidden = payload.hidden === true;
				if (!Number.isInteger(qIndex) || qIndex < 0) {
					sendJson(res, 400, { error: "qIndex 需为非负整数（轮次序号）" });
					return;
				}
				const sessions = readSessions("pi");
				const session = resolveSession(sessions, payload.session ?? null);
				if (!session) {
					sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）" });
					return;
				}
				let entry;
				try {
					entry = getProjection(session, "pi");
				} catch (err) {
					sendJson(res, 500, { error: err.message });
					return;
				}
				const q = entry.full.questions.find((x) => x.index === qIndex);
				if (!q) {
					sendJson(res, 400, { error: `轮次 ${qIndex} 不存在` });
					return;
				}
				const bridgeRec = typeof options.onContextEdit === "function" ? null : bridgeCropRecord(session.file);
				if (typeof options.onContextEdit !== "function" && !bridgeRec) {
					sendJson(res, 501, { error: "本服务未接入上下文编辑（无进程内扩展，且无在线控制台桥）" });
					return;
				}
				try {
					if (bridgeRec) await callBridgeCrop(bridgeRec, { op: "round", sessionFile: session.file, qIndex, hidden });
					else await options.onContextEdit({ sessionFile: session.file, qIndex, hidden });
				} catch (err) {
					sendJson(res, 409, { error: err.message });
					return;
				}
				// 状态已持久化（custom 条目）：作废缓存，下一次轮询拿到新的 hiddenUserIds
				projections.delete(session.file);
				sendJson(res, 200, { ok: true, qIndex, hidden });
				return;
			}

			if (pathname === "/api/crop-entry") {
				// 单条裁剪：把一条事件（entry）从模型上下文剪掉；模式 A 走进程内 onCropEntry，
				// 分离服务经控制台桥 /crop 回调（同上）
				const body = await readBody(req);
				let payload;
				try {
					payload = JSON.parse(body || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是合法 JSON" });
					return;
				}
				if (String(payload.source ?? "pi") !== "pi") {
					sendJson(res, 400, { error: "仅 pi 源支持裁剪" });
					return;
				}
				const entryId = typeof payload.entryId === "string" ? payload.entryId : "";
				const cropped = payload.cropped === true;
				if (!entryId) {
					sendJson(res, 400, { error: "缺少 entryId" });
					return;
				}
				const sessions = readSessions("pi");
				const session = resolveSession(sessions, payload.session ?? null);
				if (!session) {
					sendJson(res, 404, { error: "会话不存在（可能已被删除或列表已刷新）" });
					return;
				}
				let entry;
				try {
					entry = getProjection(session, "pi");
				} catch (err) {
					sendJson(res, 500, { error: err.message });
					return;
				}
				// 事件 id 形如 <entryId>:<blockIndex>：按前缀确认这个 entry 真在当前投影里
				const known = entry.full.questions.some((q) => (q.events ?? []).some((ev) => String(ev.id).split(":")[0] === entryId));
				if (!known) {
					sendJson(res, 400, { error: `条目 ${entryId} 不在该会话的活动分支上` });
					return;
				}
				const bridgeRec = typeof options.onCropEntry === "function" ? null : bridgeCropRecord(session.file);
				if (typeof options.onCropEntry !== "function" && !bridgeRec) {
					sendJson(res, 501, { error: "本服务未接入裁剪（无进程内扩展，且无在线控制台桥）" });
					return;
				}
				try {
					if (bridgeRec) await callBridgeCrop(bridgeRec, { op: "entry", sessionFile: session.file, entryId, cropped });
					else await options.onCropEntry({ sessionFile: session.file, entryId, cropped });
				} catch (err) {
					sendJson(res, 409, { error: err.message });
					return;
				}
				// 状态已持久化（custom 条目）：作废缓存，下一次轮询拿到新的 croppedEntryIds
				projections.delete(session.file);
				sendJson(res, 200, { ok: true, entryId, cropped });
				return;
			}
			if (pathname === "/api/translate") {
				const body = await readBody(req);
				let payload;
				try {
					payload = JSON.parse(body || "{}");
				} catch {
					sendJson(res, 400, { error: "请求体不是合法 JSON" });
				return;
				}
				const texts = Array.isArray(payload.q) ? payload.q.map((s) => String(s ?? "")) : null;
				const to = String(payload.to ?? "");
				let service = payload.service;
				if (service === undefined) service = "bing"; // 未传时默认微软
				if (!TRANSLATE_SERVICES.has(service)) service = null;
				if (!texts || texts.length === 0 || texts.length > 40) {
					sendJson(res, 400, { error: "q 需为 1~40 段文本数组" });
					return;
				}
				if (texts.some((t) => t.length > 20_000)) {
					sendJson(res, 400, { error: "单段文本超过 20000 字符" });
					return;
				}
				if (!TRANSLATE_LANGS.has(to)) {
					sendJson(res, 400, { error: `不支持的目标语言：${to || "(空)"}` });
					return;
				}
				if (!service) {
					sendJson(res, 400, { error: `不支持的翻译服务：${payload.service ?? "(空)"}（可选 google / bing）` });
					return;
				}
				try {
					const out = service === "bing" ? await bingTranslate(texts, to) : await Promise.all(
						(function chunk(list, size) {
							const all = [];
							for (let i = 0; i < list.length; i += size) all.push(list.slice(i, i + size));
							return all;
						})(texts, 4).map((batch) => Promise.all(batch.map((t) => googleTranslate(t, to)))),
					).then((groups) => groups.flat());
					sendJson(res, 200, { texts: out });
				} catch (err) {
					sendJson(res, 502, { error: `翻译服务不可达（服务环境需可直连或配置 https_proxy）：${err.message}` });
				}
				return;
			}

			const staticEntry = STATIC.get(pathname);
			if (staticEntry) {
				const [file, type] = staticEntry;
				const full = join(webDir, file);
				if (!existsSync(full)) {
					sendText(res, 404, `静态资源缺失：${full}`);
					return;
				}
				const payload = file === "index.html" ? Buffer.from(renderIndexHtml()) : readFileSync(full);
				res.writeHead(200, {
					"content-type": type,
					"content-length": payload.length,
					"cache-control": "no-store",
				});
				res.end(req.method === "HEAD" ? undefined : payload);
				return;
			}

			sendText(res, 404, "not found");
		} catch (err) {
			log(`请求处理失败：${err.stack ?? err.message}`);
			try {
				sendJson(res, err.status ?? 500, { error: String(err.message ?? err) });
			} catch {
				/* 响应可能已发出 */
			}
		}
	});

	/** 默认会话 id（不触发全量列表时就近解析）。 */
	function defaultSessionId() {
		if (sessionFile) {
			const byFile = readSessions().find((s) => s.file === sessionFile);
			if (byFile) return byFile.id;
		}
		return undefined;
	}

	return new Promise((resolvePromise, rejectPromise) => {
		server.once("error", rejectPromise);
		server.listen(port, host, () => {
			const actualPort = server.address().port;
			resolvePromise({
				port: actualPort,
				host,
				url: `http://${host}:${actualPort}/`,
				server,
				close: () =>
					new Promise((done) => {
						// 先杀 chat 与问题树子进程，再关 HTTP，避免写入悬挂
						problemRunner?.shutdown();
						Promise.resolve(chat?.close())
							.catch((err) => log(`对话服务关闭失败：${err.message}`))
							.finally(() => {
								if (ownsStateDb) stateDb?.close();
								server.closeAllConnections?.();
								server.close(() => done());
							});
					}),
			});
		});
	});
}
