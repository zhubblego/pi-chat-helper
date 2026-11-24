/**
 * state-db.mjs — pi-chat-helper 自有持久化状态的 SQLite 实现。
 *
 * 数据库：<agentDir>/pi-chat-helper/state.db
 * 边界：
 *   - 本文件只负责插件自有状态（prefs / session UI / chat project / turns / context）；
 *   - pi session JSONL、Codex、pi agentDir 的 auth/models/settings/skills 不在这里；
 *   - console 注册、审批 allow-set、进程池、缓存仍是运行期状态，不持久化。
 *
 * 迁移：
 *   - 首次打开时从 settings.json、meta/turns.jsonl、meta/context.*.json 导入；
 *   - 旧文件保留为备份，legacy_imported 标记保证幂等；
 *   - 浏览器 localStorage 的迁移由页面在 S2 通过 API 完成，不属于本模块。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const STATE_DB_SCHEMA_VERSION = 1;
export const STATE_DB_DIRNAME = "pi-chat-helper";
export const STATE_DB_FILENAME = "state.db";

/** 全局 UI 偏好的 canonical key（浏览器 tw.* 在 S2 映射到这些 key）。 */
export const GLOBAL_PREF_KEYS = Object.freeze([
	"filters",
	"tools",
	"theme",
	"translate",
	"perspective",
	"foldAllRounds",
	"roundOrder",
	"treeSplitModel",
	"treeSplitBatchSize",
	"treeSplitExtraContext",
	"treeSplitThinking",
	"treeTickStep",
	"chatOpen",
	"chatWidth",
	"composerHeight",
]);

export const CHAT_PROFILES = Object.freeze(["no-tools", "read-only", "full"]);
export const DEFAULT_PROFILE = "read-only";
export const SESSION_MODES = Object.freeze(["independent", "forward"]);
export const CONTEXT_KINDS = Object.freeze(["active", "next"]);
export const MAX_SESSION_CONTEXT_IDS = 5_000;
export const STATE_DB_BUSY_TIMEOUT_MS = 5_000;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ui_pref (
	key TEXT PRIMARY KEY,
	value_json TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS session_ui (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	thread_id TEXT,
	thread_new INTEGER NOT NULL DEFAULT 0,
	chat_mode TEXT NOT NULL DEFAULT 'independent',
	context_ids_json TEXT NOT NULL DEFAULT '[]',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id)
);

CREATE TABLE IF NOT EXISTS chat_project (
	source TEXT NOT NULL,
	project_path TEXT NOT NULL,
	profile TEXT NOT NULL,
	project_skills INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, project_path)
);

CREATE TABLE IF NOT EXISTS chat_turn (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	thread_id TEXT NOT NULL,
	ordinal INTEGER NOT NULL,
	payload_json TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id, thread_id, ordinal)
);

CREATE TABLE IF NOT EXISTS chat_context (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id, kind)
);

CREATE TABLE IF NOT EXISTS knowledge_collection (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	builtin INTEGER NOT NULL DEFAULT 0,
	sort_order INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_note (
	id TEXT PRIMARY KEY,
	collection_id TEXT NOT NULL,
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	event_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	excerpt TEXT NOT NULL DEFAULT '',
	project_path TEXT,
	created_at TEXT NOT NULL,
	content_html TEXT NOT NULL DEFAULT '',
	content_text TEXT NOT NULL DEFAULT '',
	meta_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_knowledge_note_collection ON knowledge_note(collection_id);

-- 最终问题树（每会话仅 1 行，全部批次汇总后一次性写入）
CREATE TABLE IF NOT EXISTS topic_tree (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	version TEXT NOT NULL,
	model TEXT NOT NULL,
	batch_size INTEGER NOT NULL DEFAULT 25,
	last_key TEXT,
	tree_json TEXT NOT NULL,
	stats_json TEXT NOT NULL DEFAULT '{}',
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id)
);

-- 问题树人工覆盖层（每会话仅 1 行，重拆保留，随时可恢复自动）
CREATE TABLE IF NOT EXISTS topic_tree_override (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id)
);

-- 问题树拆分任务：运行中/暂停/历史都从这里读；确认覆盖后只保留摘要行
CREATE TABLE IF NOT EXISTS problem_split_job (
	job_id TEXT PRIMARY KEY,
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	mode TEXT NOT NULL,
	model TEXT NOT NULL,
	batch_size INTEGER NOT NULL DEFAULT 25,
	allow_extra_context INTEGER NOT NULL DEFAULT 0,
	thinking TEXT,
	status TEXT NOT NULL,
	stage TEXT NOT NULL,
	pause_reason TEXT,
	error TEXT,
	processed INTEGER NOT NULL DEFAULT 0,
	total INTEGER NOT NULL DEFAULT 0,
	batches INTEGER NOT NULL DEFAULT 0,
	trees INTEGER NOT NULL DEFAULT 0,
	issues INTEGER NOT NULL DEFAULT 0,
	tokens_in INTEGER NOT NULL DEFAULT 0,
	tokens_out INTEGER NOT NULL DEFAULT 0,
	cost REAL NOT NULL DEFAULT 0,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_problem_split_job_session ON problem_split_job(source, session_id, started_at DESC);

-- 拆分临时对话：每批每次尝试一行（上下文摘要/思考/输出/工具调用），覆盖或丢弃后清理
CREATE TABLE IF NOT EXISTS problem_split_trace (
	job_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	batch_no INTEGER NOT NULL DEFAULT 0,
	attempt INTEGER NOT NULL DEFAULT 1,
	payload_json TEXT NOT NULL,
	created_at TEXT NOT NULL,
	PRIMARY KEY (job_id, seq)
);
`;

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value.length > 0;
}

function normalizeSource(value) {
	if (!isNonEmptyString(value)) throw new TypeError("source 需为非空字符串");
	return value;
}

function normalizeSessionId(value) {
	if (!isNonEmptyString(value)) throw new TypeError("sessionId 需为非空字符串");
	return value;
}

function normalizeThreadId(value) {
	if (value === undefined || value === null || value === "") return null;
	if (typeof value !== "string") throw new TypeError("threadId 需为字符串或 null");
	if (value.length > 256) throw new TypeError("threadId 过长");
	return value;
}

function normalizeProjectPath(value) {
	if (value === undefined || value === null || value === "") return "";
	if (typeof value !== "string") throw new TypeError("projectPath 需为字符串");
	return resolve(value);
}

function normalizeMode(value) {
	if (!SESSION_MODES.includes(value)) throw new TypeError(`chat_mode 非法：${value}`);
	return value;
}

function normalizeKind(value) {
	if (!CONTEXT_KINDS.includes(value)) throw new TypeError(`context kind 非法：${value}`);
	return value;
}

function normalizeContextIds(value) {
	if (!Array.isArray(value)) throw new TypeError("contextIds 需为数组");
	const ids = [];
	const seen = new Set();
	for (const item of value) {
		if (typeof item !== "string" || !item) throw new TypeError("contextIds 需为非空字符串");
		if (seen.has(item)) continue;
		seen.add(item);
		ids.push(item);
		if (ids.length > MAX_SESSION_CONTEXT_IDS) throw new TypeError("contextIds 数量过多");
	}
	return ids;
}

function normalizeProfile(value) {
	return CHAT_PROFILES.includes(value) ? value : DEFAULT_PROFILE;
}

function jsonText(value, label) {
	let text;
	try {
		text = JSON.stringify(value);
	} catch {
		throw new TypeError(`${label} 不可序列化`);
	}
	if (text === undefined) throw new TypeError(`${label} 不可序列化`);
	return text;
}

function parseJson(text, fallback = null) {
	try {
		return JSON.parse(text);
	} catch {
		return fallback;
	}
}

function currentIso(now) {
	const value = now();
	if (typeof value !== "string" || !value) throw new TypeError("now() 需返回 ISO 字符串");
	return value;
}

function metaGet(db, key) {
	const row = db.prepare("SELECT value FROM schema_meta WHERE key = ?").get(key);
	return row?.value ?? null;
}

function metaSet(db, key, value) {
	db.prepare(
		"INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
	).run(key, String(value));
}

function readRevision(db) {
	const value = Number(metaGet(db, "prefs_revision") ?? 0);
	return Number.isInteger(value) && value >= 0 ? value : 0;
}

function bumpRevision(db) {
	const next = readRevision(db) + 1;
	metaSet(db, "prefs_revision", String(next));
	return next;
}

function ensureSchema(db) {
	db.exec(SCHEMA_SQL);
	// 笔记 v2：从「轨迹索引」改为「内容副本」，老库补三列（HTML 快照/纯文本/徽标）
	const noteCols = new Set(db.prepare("PRAGMA table_info(knowledge_note)").all().map((row) => row.name));
	for (const [name, ddl] of [
		["content_html", "TEXT NOT NULL DEFAULT ''"],
		["content_text", "TEXT NOT NULL DEFAULT ''"],
		["meta_json", "TEXT NOT NULL DEFAULT '[]'"],
	]) {
		if (!noteCols.has(name)) db.exec(`ALTER TABLE knowledge_note ADD COLUMN ${name} ${ddl}`);
	}
	const existing = metaGet(db, "schema_version");
	if (existing === null) {
		metaSet(db, "schema_version", String(STATE_DB_SCHEMA_VERSION));
	} else {
		const version = Number(existing);
		if (!Number.isInteger(version) || version < 1) throw new Error(`state.db schema_version 非法：${existing}`);
		if (version > STATE_DB_SCHEMA_VERSION) {
			throw new Error(`state.db schema 版本过新：${version}（当前支持 ${STATE_DB_SCHEMA_VERSION}）`);
		}
		// S1 只有 v1；后续版本在这里按顺序迁移。
	}
	if (metaGet(db, "prefs_revision") === null) metaSet(db, "prefs_revision", "0");
}

function resolveDefaultAgentDir(env = process.env) {
	const fromEnv = env?.PI_CODING_AGENT_DIR;
	return fromEnv ? resolve(fromEnv) : join(homedir(), ".pi", "agent");
}

/** 默认数据库路径；仅暴露路径计算，不创建文件。 */
export function stateDbPathFor(agentDir = resolveDefaultAgentDir()) {
	return join(resolve(agentDir), STATE_DB_DIRNAME, STATE_DB_FILENAME);
}

/** 运行时不可用时的稳定对象：调用方先看 capabilities.ok，再决定是否降级。 */
function unavailableState({ path, agentDir, chatDir, settingsPath, reason, log }) {
	const message = `状态库不可用：${reason}`;
	const fail = () => {
		const error = new Error(message);
		error.code = "state_db_unavailable";
		return error;
	};
	const migration = { skipped: true, reason, projects: 0, turns: 0, contexts: 0, errors: 0, skippedItems: 0 };
	log(`[state-db] ${message}`);
	return {
		ok: false,
		path,
		agentDir,
		chatDir,
		settingsPath,
		capabilities: { ok: false, path, reason: String(reason).slice(0, 500) },
		lastMigration: migration,
		getGlobalPrefs: () => {
			throw fail();
		},
		setGlobalPrefs: () => {
			throw fail();
		},
		getSessionUi: () => {
			throw fail();
		},
		setSessionUi: () => {
			throw fail();
		},
		getChatProject: () => {
			throw fail();
		},
		setChatProject: () => {
			throw fail();
		},
		readTurns: () => {
			throw fail();
		},
		upsertTurn: () => {
			throw fail();
		},
		readContext: () => {
			throw fail();
		},
		writeContext: () => {
			throw fail();
		},
		writeContextNext: () => {
			throw fail();
		},
		promoteContext: () => {
			throw fail();
		},
		saveSplitJob: () => {
			throw fail();
		},
		getSplitJob: () => {
			throw fail();
		},
		listSplitJobs: () => {
			throw fail();
		},
		upsertSplitTrace: () => {
			throw fail();
		},
		listSplitTrace: () => {
			throw fail();
		},
		deleteSplitTrace: () => {
			throw fail();
		},
		markInterruptedSplitJobs: () => {
			throw fail();
		},
		migrateLegacy: () => migration,
		close: () => {},
	};
}

function listDirectories(dir) {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

function legacySessionId(metaDir, sessionName) {
	for (const kind of CONTEXT_KINDS) {
		try {
			const parsed = JSON.parse(readFileSync(join(metaDir, `context.${kind}.json`), "utf8"));
			if (typeof parsed?.sessionId === "string" && parsed.sessionId) return parsed.sessionId;
		} catch {
			/* 继续找 */
		}
	}
	// 目录名是 chatSessionDirs 的 sanitizeSegment(sessionId)；context 缺失时以它为准。
	return sessionName || null;
}

/**
 * 创建/打开状态库。
 *
 * 失败不会抛出到调用方；返回 capabilities.ok=false 的稳定对象。
 * S2/S3 在接线时先检查 capabilities，再决定是否启用 prefs/chat 状态。
 *
 * @param {{
 *   agentDir?: string,
 *   stateDbPath?: string,
 *   chatDir?: string,
 *   settingsPath?: string,
 *   env?: Record<string,string|undefined>,
 *   now?: () => string,
 *   log?: (message:string)=>void,
 * }} [options]
 */
export function openStateDb(options = {}) {
	const env = options.env ?? process.env;
	const agentDir = resolve(options.agentDir ?? resolveDefaultAgentDir(env));
	const path = options.stateDbPath === ":memory:" ? ":memory:" : resolve(options.stateDbPath ?? stateDbPathFor(agentDir));
	const chatDir = resolve(options.chatDir ?? join(agentDir, STATE_DB_DIRNAME, "chats"));
	const settingsPath = resolve(options.settingsPath ?? join(chatDir, "settings.json"));
	const now = typeof options.now === "function" ? options.now : () => new Date().toISOString();
	const log = typeof options.log === "function" ? options.log : () => {};
	let db = null;

	try {
		if (path !== ":memory:") {
			const parent = dirname(path);
			mkdirSync(parent, { recursive: true, mode: 0o700 });
			try {
				chmodSync(parent, 0o700);
			} catch {
				/* Windows / 非 POSIX 文件系统不强制 */
			}
		}
		db = new DatabaseSync(path);
		if (path !== ":memory:") {
			try {
				chmodSync(path, 0o600);
			} catch {
				/* 权限不可设时仍可工作，测试只在 POSIX 断言 */
			}
		}
		db.exec(`PRAGMA busy_timeout = ${STATE_DB_BUSY_TIMEOUT_MS}; PRAGMA foreign_keys = ON;`);
		db.exec("PRAGMA journal_mode = WAL;");
		const journalMode = String(db.prepare("PRAGMA journal_mode").get()?.journal_mode ?? "").toLowerCase();
		ensureSchema(db);

		const state = createStateApi({ db, path, agentDir, chatDir, settingsPath, now, log });
		const lastMigration = state.migrateLegacy();
		const capabilities = {
			ok: true,
			path,
			schemaVersion: STATE_DB_SCHEMA_VERSION,
			journalMode,
			busyTimeoutMs: STATE_DB_BUSY_TIMEOUT_MS,
			agentDir,
			chatDir,
		};
		return {
			ok: true,
			path,
			agentDir,
			chatDir,
			settingsPath,
			capabilities,
			lastMigration,
			...state,
		};
	} catch (err) {
		try {
			db?.close();
		} catch {
			/* 已关闭/未建立 */
		}
		return unavailableState({
			path,
			agentDir,
			chatDir,
			settingsPath,
			reason: err?.message ?? String(err),
			log,
		});
	}
}

function createStateApi({ db, path, agentDir, chatDir, settingsPath, now, log }) {
	let closed = false;

	function assertOpen() {
		if (closed) {
			const error = new Error("state.db 已关闭");
			error.code = "state_db_closed";
			throw error;
		}
	}

	function transaction(fn) {
		assertOpen();
		db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			db.exec("COMMIT");
			return result;
		} catch (err) {
			try {
				db.exec("ROLLBACK");
			} catch {
				/* 保留原始错误 */
			}
			throw err;
		}
	}

	function getGlobalPrefs() {
		assertOpen();
		const global = {};
		for (const row of db.prepare("SELECT key, value_json FROM ui_pref ORDER BY key").all()) {
			global[row.key] = parseJson(row.value_json, null);
		}
		return { revision: readRevision(db), global };
	}

	function setGlobalPrefs(patch) {
		assertOpen();
		if (!isPlainObject(patch)) throw new TypeError("prefs patch 需为对象");
		const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
		for (const [key] of entries) {
			if (!GLOBAL_PREF_KEYS.includes(key)) throw new TypeError(`未知的全局偏好：${key}`);
		}
		if (!entries.length) return getGlobalPrefs();
		const encoded = entries.map(([key, value]) => [key, jsonText(value, `偏好 ${key}`)]);
		const timestamp = currentIso(now);
		return transaction(() => {
			const stmt = db.prepare(
				"INSERT INTO ui_pref (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
			);
			for (const [key, valueJson] of encoded) stmt.run(key, valueJson, timestamp);
			bumpRevision(db);
			return getGlobalPrefs();
		});
	}

	function getSessionUi(source, sessionId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const row = db.prepare("SELECT * FROM session_ui WHERE source = ? AND session_id = ?").get(src, sid);
		if (!row) {
			return { threadId: null, threadNew: false, mode: "independent", contextIds: [], updatedAt: null };
		}
		return {
			threadId: row.thread_id ?? null,
			threadNew: row.thread_new === 1,
			mode: SESSION_MODES.includes(row.chat_mode) ? row.chat_mode : "independent",
			contextIds: Array.isArray(parseJson(row.context_ids_json, [])) ? parseJson(row.context_ids_json, []) : [],
			updatedAt: row.updated_at ?? null,
		};
	}

	function setSessionUi(source, sessionId, patch) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		if (!isPlainObject(patch)) throw new TypeError("session UI patch 需为对象");
		const allowed = ["threadId", "threadNew", "mode", "contextIds"];
		for (const key of Object.keys(patch)) {
			if (!allowed.includes(key)) throw new TypeError(`未知的 session UI 字段：${key}`);
		}
		const current = getSessionUi(src, sid);
		const next = { ...current };
		if (Object.prototype.hasOwnProperty.call(patch, "threadId")) next.threadId = normalizeThreadId(patch.threadId);
		if (Object.prototype.hasOwnProperty.call(patch, "threadNew")) {
			if (typeof patch.threadNew !== "boolean") throw new TypeError("threadNew 需为布尔值");
			next.threadNew = patch.threadNew;
		}
		if (Object.prototype.hasOwnProperty.call(patch, "mode")) next.mode = normalizeMode(patch.mode);
		if (Object.prototype.hasOwnProperty.call(patch, "contextIds")) next.contextIds = normalizeContextIds(patch.contextIds);
		const timestamp = currentIso(now);
		transaction(() => {
			db.prepare(
				`INSERT INTO session_ui
					(source, session_id, thread_id, thread_new, chat_mode, context_ids_json, updated_at)
					VALUES (?, ?, ?, ?, ?, ?, ?)
					ON CONFLICT(source, session_id) DO UPDATE SET
						thread_id = excluded.thread_id,
						thread_new = excluded.thread_new,
						chat_mode = excluded.chat_mode,
						context_ids_json = excluded.context_ids_json,
						updated_at = excluded.updated_at`,
			).run(
				src,
				sid,
				next.threadId,
				next.threadNew ? 1 : 0,
				next.mode,
				JSON.stringify(next.contextIds),
				timestamp,
			);
		});
		return { ...next, updatedAt: timestamp };
	}

	function getChatProject(source, projectPath) {
		assertOpen();
		const src = normalizeSource(source);
		const project = normalizeProjectPath(projectPath);
		const row = db.prepare("SELECT * FROM chat_project WHERE source = ? AND project_path = ?").get(src, project);
		if (!row) return { profile: DEFAULT_PROFILE, projectSkills: false, updatedAt: null };
		return {
			profile: normalizeProfile(row.profile),
			projectSkills: row.project_skills === 1,
			updatedAt: row.updated_at ?? null,
		};
	}

	function setChatProject(source, projectPath, patch) {
		assertOpen();
		const src = normalizeSource(source);
		const project = normalizeProjectPath(projectPath);
		if (!isPlainObject(patch)) throw new TypeError("chat project patch 需为对象");
		const allowed = ["profile", "projectSkills"];
		for (const key of Object.keys(patch)) {
			if (!allowed.includes(key)) throw new TypeError(`未知的 chat project 字段：${key}`);
		}
		const current = getChatProject(src, project);
		const next = { ...current };
		if (Object.prototype.hasOwnProperty.call(patch, "profile")) next.profile = normalizeProfile(patch.profile);
		if (Object.prototype.hasOwnProperty.call(patch, "projectSkills")) {
			if (typeof patch.projectSkills !== "boolean") throw new TypeError("projectSkills 需为布尔值");
			next.projectSkills = patch.projectSkills;
		}
		const timestamp = currentIso(now);
		transaction(() => {
			db.prepare(
				`INSERT INTO chat_project (source, project_path, profile, project_skills, updated_at)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT(source, project_path) DO UPDATE SET
						profile = excluded.profile,
						project_skills = excluded.project_skills,
						updated_at = excluded.updated_at`,
			).run(src, project, next.profile, next.projectSkills ? 1 : 0, timestamp);
		});
		return { ...next, updatedAt: timestamp };
	}

	function normalizeTurnRecord(record) {
		if (!isPlainObject(record)) throw new TypeError("turn 需为对象");
		const threadId = typeof record.threadId === "string" ? record.threadId : "";
		if (!threadId) throw new TypeError("turn 缺少 threadId");
		const ordinal = Number(record.ordinal);
		if (!Number.isInteger(ordinal)) throw new TypeError("turn ordinal 需为整数");
		const payload = { ...record, threadId, ordinal };
		return { threadId, ordinal, payloadJson: jsonText(payload, "turn payload") };
	}

	function readTurns(source, sessionId, threadId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const filterThread = threadId !== undefined && threadId !== null;
		const params = [src, sid];
		let sql = "SELECT thread_id, ordinal, payload_json FROM chat_turn WHERE source = ? AND session_id = ?";
		if (filterThread) {
			sql += " AND thread_id = ?";
			params.push(String(threadId));
		}
		sql += " ORDER BY ordinal ASC, thread_id ASC";
		const turns = [];
		for (const row of db.prepare(sql).all(...params)) {
			const parsed = parseJson(row.payload_json, null);
			if (!isPlainObject(parsed)) continue;
			turns.push({ ...parsed, threadId: row.thread_id, ordinal: Number(row.ordinal) });
		}
		return turns;
	}

	function upsertTurn(source, sessionId, record) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const normalized = normalizeTurnRecord(record);
		const timestamp = currentIso(now);
		transaction(() => {
			db.prepare(
				`INSERT INTO chat_turn (source, session_id, thread_id, ordinal, payload_json, updated_at)
					VALUES (?, ?, ?, ?, ?, ?)
					ON CONFLICT(source, session_id, thread_id, ordinal) DO UPDATE SET
						payload_json = excluded.payload_json,
						updated_at = excluded.updated_at`,
			).run(src, sid, normalized.threadId, normalized.ordinal, normalized.payloadJson, timestamp);
		});
		return { ...parseJson(normalized.payloadJson, {}), updatedAt: timestamp };
	}

	function readContext(source, sessionId, kind = "active") {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const contextKind = normalizeKind(kind);
		const row = db.prepare("SELECT payload_json FROM chat_context WHERE source = ? AND session_id = ? AND kind = ?").get(
			src,
			sid,
			contextKind,
		);
		if (!row) return { items: [] };
		const parsed = parseJson(row.payload_json, null);
		return isPlainObject(parsed) && Array.isArray(parsed.items) ? parsed : { items: [] };
	}

	function writeContext(source, sessionId, kind, snapshot) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const contextKind = normalizeKind(kind);
		if (!isPlainObject(snapshot) || !Array.isArray(snapshot.items)) {
			throw new TypeError("context snapshot 需为对象且包含 items 数组");
		}
		const payloadJson = jsonText(snapshot, "context snapshot");
		const timestamp = currentIso(now);
		transaction(() => {
			db.prepare(
				`INSERT INTO chat_context (source, session_id, kind, payload_json, updated_at)
					VALUES (?, ?, ?, ?, ?)
					ON CONFLICT(source, session_id, kind) DO UPDATE SET
						payload_json = excluded.payload_json,
						updated_at = excluded.updated_at`,
			).run(src, sid, contextKind, payloadJson, timestamp);
		});
		return snapshot;
	}

	function writeContextNext(source, sessionId, snapshot) {
		return writeContext(source, sessionId, "next", snapshot);
	}

	function promoteContext(source, sessionId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		return transaction(() => {
			const row = db.prepare("SELECT payload_json FROM chat_context WHERE source = ? AND session_id = ? AND kind = 'next'").get(
				src,
				sid,
			);
			if (!row) return readContext(src, sid, "active");
			const parsed = parseJson(row.payload_json, null);
			if (isPlainObject(parsed) && Array.isArray(parsed.items)) {
				const timestamp = currentIso(now);
				db.prepare(
					`INSERT INTO chat_context (source, session_id, kind, payload_json, updated_at)
						VALUES (?, ?, 'active', ?, ?)
						ON CONFLICT(source, session_id, kind) DO UPDATE SET
							payload_json = excluded.payload_json,
							updated_at = excluded.updated_at`,
				).run(src, sid, row.payload_json, timestamp);
			}
			db.prepare("DELETE FROM chat_context WHERE source = ? AND session_id = ? AND kind = 'next'").run(src, sid);
			return readContext(src, sid, "active");
		});
	}

	function upsertChatProjectRow(source, projectPath, profile, projectSkills, timestamp) {
		db.prepare(
			`INSERT INTO chat_project (source, project_path, profile, project_skills, updated_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(source, project_path) DO UPDATE SET
					profile = excluded.profile,
					project_skills = excluded.project_skills,
					updated_at = excluded.updated_at`,
		).run(source, projectPath, normalizeProfile(profile), projectSkills ? 1 : 0, timestamp);
	}

	function importLegacySettings(stats, timestamp) {
		if (!existsSync(settingsPath)) return;
		let parsed;
		try {
			parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
		} catch (err) {
			stats.errors++;
			log(`[state-db] settings 迁移跳过：${err.message}`);
			return;
		}
		if (!isPlainObject(parsed?.projects)) {
			stats.errors++;
			log("[state-db] settings 迁移跳过：projects 结构不符");
			return;
		}
		for (const [key, value] of Object.entries(parsed.projects)) {
			if (!isPlainObject(value)) {
				stats.skippedItems++;
				continue;
			}
			const separator = key.indexOf(":");
			const source = separator >= 0 ? key.slice(0, separator) || "pi" : "pi";
			const projectPath = separator >= 0 ? key.slice(separator + 1) : key;
			try {
				upsertChatProjectRow(source, normalizeProjectPath(projectPath), value.profile, value.projectSkills === true, timestamp);
				stats.projects++;
			} catch (err) {
				stats.skippedItems++;
				log(`[state-db] 项目设置迁移跳过：${err.message}`);
			}
		}
	}

	function importLegacyTurns(metaDir, source, sessionId, stats, timestamp) {
		const file = join(metaDir, "turns.jsonl");
		if (!existsSync(file)) return;
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch (err) {
			stats.errors++;
			log(`[state-db] turns 迁移跳过：${err.message}`);
			return;
		}
		const stmt = db.prepare(
			`INSERT INTO chat_turn (source, session_id, thread_id, ordinal, payload_json, updated_at)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT(source, session_id, thread_id, ordinal) DO UPDATE SET
					payload_json = excluded.payload_json,
					updated_at = excluded.updated_at`,
		);
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let record;
			try {
				record = JSON.parse(line);
			} catch {
				stats.skippedItems++;
				continue;
			}
			if (!isPlainObject(record)) {
				stats.skippedItems++;
				continue;
			}
			try {
				const normalized = normalizeTurnRecord(record);
				stmt.run(source, sessionId, normalized.threadId, normalized.ordinal, normalized.payloadJson, timestamp);
				stats.turns++;
			} catch {
				// 旧的无 threadId 记录 / 坏 ordinal：保持与旧 readTurns 一致，不参与映射。
				stats.skippedItems++;
			}
		}
	}

	function importLegacyContext(metaDir, source, sessionId, stats, timestamp) {
		const stmt = db.prepare(
			`INSERT INTO chat_context (source, session_id, kind, payload_json, updated_at)
				VALUES (?, ?, ?, ?, ?)
				ON CONFLICT(source, session_id, kind) DO UPDATE SET
					payload_json = excluded.payload_json,
					updated_at = excluded.updated_at`,
		);
		for (const kind of CONTEXT_KINDS) {
			const file = join(metaDir, `context.${kind}.json`);
			if (!existsSync(file)) continue;
			let parsed;
			try {
				parsed = JSON.parse(readFileSync(file, "utf8"));
			} catch (err) {
				stats.errors++;
				log(`[state-db] context 迁移跳过：${err.message}`);
				continue;
			}
			if (!isPlainObject(parsed) || !Array.isArray(parsed.items)) {
				stats.skippedItems++;
				continue;
			}
			stmt.run(source, sessionId, kind, JSON.stringify(parsed), timestamp);
			stats.contexts++;
		}
	}

	function importLegacyChatDirs(stats, timestamp) {
		if (!existsSync(chatDir)) return;
		for (const sourceName of listDirectories(chatDir)) {
			const sourceDir = join(chatDir, sourceName);
			for (const sessionName of listDirectories(sourceDir)) {
				const metaDir = join(sourceDir, sessionName, "meta");
				const hasTurns = existsSync(join(metaDir, "turns.jsonl"));
				const hasContext = CONTEXT_KINDS.some((kind) => existsSync(join(metaDir, `context.${kind}.json`)));
				if (!hasTurns && !hasContext) continue;
				const sessionId = legacySessionId(metaDir, sessionName);
				if (!sessionId) {
					stats.skippedItems++;
					continue;
				}
				importLegacyTurns(metaDir, sourceName, sessionId, stats, timestamp);
				importLegacyContext(metaDir, sourceName, sessionId, stats, timestamp);
			}
		}
	}

	function migrateLegacy() {
		assertOpen();
		if (metaGet(db, "legacy_imported") === "1") {
			return { skipped: true, reason: "already_imported", projects: 0, turns: 0, contexts: 0, errors: 0, skippedItems: 0 };
		}
		return transaction(() => {
			if (metaGet(db, "legacy_imported") === "1") {
				return { skipped: true, reason: "already_imported", projects: 0, turns: 0, contexts: 0, errors: 0, skippedItems: 0 };
			}
			const stats = { skipped: false, projects: 0, turns: 0, contexts: 0, errors: 0, skippedItems: 0 };
			const timestamp = currentIso(now);
			importLegacySettings(stats, timestamp);
			importLegacyChatDirs(stats, timestamp);
			metaSet(db, "legacy_imported", "1");
			return stats;
		});
	}


	// ---------------------------------------------------------------- 问题树（主题视图唯一真源；每会话 1 行终稿 + 1 行人工覆盖）

	/** 保存某会话最终汇总的问题树（单事务覆盖写入，不动 pi session）。 */
	function saveTopicTree(source, sessionId, payload) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const timestamp = currentIso(now);
		const version = String(payload?.version ?? "problem-v1").slice(0, 64);
		const model = String(payload?.model ?? "").slice(0, 200);
		const batchSize = Math.min(100, Math.max(5, Math.round(Number(payload?.batchSize) || 25)));
		const lastKey = typeof payload?.lastKey === "string" && payload.lastKey ? payload.lastKey.slice(0, 200) : null;
		const issues = Array.isArray(payload?.issues) ? payload.issues : [];
		const rounds = Array.isArray(payload?.rounds) ? payload.rounds : [];
		const stats = isPlainObject(payload?.stats) ? payload.stats : {};
		const treeJson = jsonText({ issues, rounds }, "tree_json");
		const statsJson = jsonText(stats, "stats_json");
		db.prepare(
			`INSERT INTO topic_tree (source, session_id, version, model, batch_size, last_key, tree_json, stats_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(source, session_id) DO UPDATE SET
			   version = excluded.version,
			   model = excluded.model,
			   batch_size = excluded.batch_size,
			   last_key = excluded.last_key,
			   tree_json = excluded.tree_json,
			   stats_json = excluded.stats_json,
			   updated_at = excluded.updated_at`,
		).run(src, sid, version, model, batchSize, lastKey, treeJson, statsJson, timestamp);
		const roots = issues.filter((item) => !item?.parentId).length;
		return { trees: roots, issues: issues.length, rounds: rounds.length, updatedAt: timestamp };
	}

	/** 读取某会话已落库的最终问题树底稿。 */
	function getTopicTree(source, sessionId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const row = db
			.prepare(
				"SELECT version, model, batch_size AS batchSize, last_key AS lastKey, tree_json AS treeJson, stats_json AS statsJson, updated_at AS updatedAt FROM topic_tree WHERE source = ? AND session_id = ?",
			)
			.get(src, sid);
		if (!row) {
			return { version: null, model: null, batchSize: null, lastKey: null, issues: [], rounds: [], stats: null, updatedAt: null };
		}
		const tree = parseJson(row.treeJson, { issues: [], rounds: [] });
		const stats = parseJson(row.statsJson, {});
		return {
			version: row.version,
			model: row.model,
			batchSize: Number(row.batchSize) || 25,
			lastKey: row.lastKey ?? null,
			issues: Array.isArray(tree?.issues) ? tree.issues : [],
			rounds: Array.isArray(tree?.rounds) ? tree.rounds : [],
			stats: isPlainObject(stats) ? stats : {},
			updatedAt: row.updatedAt,
		};
	}

	/** 读取某会话的人工覆盖层（{ rounds, issues }）。 */
	function getTopicOverrides(source, sessionId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const row = db
			.prepare("SELECT payload_json AS payloadJson FROM topic_tree_override WHERE source = ? AND session_id = ?")
			.get(src, sid);
		if (!row) return { rounds: {}, issues: {} };
		const parsed = parseJson(row.payloadJson, null);
		return {
			rounds: isPlainObject(parsed?.rounds) ? { ...parsed.rounds } : {},
			issues: isPlainObject(parsed?.issues) ? { ...parsed.issues } : {},
		};
	}

	/** 覆写某会话的人工覆盖层；全空时删除行。 */
	function saveTopicOverrides(source, sessionId, payload) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const rounds = isPlainObject(payload?.rounds) ? payload.rounds : {};
		const issues = isPlainObject(payload?.issues) ? payload.issues : {};
		if (!Object.keys(rounds).length && !Object.keys(issues).length) {
			db.prepare("DELETE FROM topic_tree_override WHERE source = ? AND session_id = ?").run(src, sid);
			return { rounds: {}, issues: {} };
		}
		const encoded = jsonText({ rounds, issues }, "topic_tree_override");
		const timestamp = currentIso(now);
		db.prepare(
			`INSERT INTO topic_tree_override (source, session_id, payload_json, updated_at)
			 VALUES (?, ?, ?, ?)
			 ON CONFLICT(source, session_id) DO UPDATE SET
			   payload_json = excluded.payload_json,
			   updated_at = excluded.updated_at`,
		).run(src, sid, encoded, timestamp);
		return { rounds, issues };
	}

	/** 设置单轮人工覆盖（issueId / excluded）；全空时移除该轮覆盖。 */
	function setTopicRoundOverride(source, sessionId, key, patch = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		if (!isNonEmptyString(key)) throw new TypeError("key 需为非空字符串");
		return transaction(() => {
			const current = getTopicOverrides(src, sid);
			const prev = isPlainObject(current.rounds[key]) ? { ...current.rounds[key] } : {};
			if (Object.prototype.hasOwnProperty.call(patch, "issueId")) {
				if (patch.issueId == null || !String(patch.issueId).trim()) delete prev.issueId;
				else prev.issueId = String(patch.issueId).trim().slice(0, 64);
			}
			if (Object.prototype.hasOwnProperty.call(patch, "excluded")) {
				if (patch.excluded) prev.excluded = true;
				else delete prev.excluded;
			}
			if (Object.keys(prev).length) current.rounds[key] = prev;
			else delete current.rounds[key];
			saveTopicOverrides(src, sid, current);
			return current.rounds[key] ?? null;
		});
	}

	/** 设置单个问题的人工覆盖（title / goal / parentId / mergedInto / manual / hidden）；全空时移除。 */
	function setTopicIssueOverride(source, sessionId, issueId, patch = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		if (!isNonEmptyString(issueId)) throw new TypeError("issueId 需为非空字符串");
		return transaction(() => {
			const current = getTopicOverrides(src, sid);
			const prev = isPlainObject(current.issues[issueId]) ? { ...current.issues[issueId] } : {};
			if (Object.prototype.hasOwnProperty.call(patch, "title")) {
				if (patch.title == null || !String(patch.title).trim()) delete prev.title;
				else prev.title = String(patch.title).trim().slice(0, 80);
			}
			if (Object.prototype.hasOwnProperty.call(patch, "goal")) {
				if (patch.goal == null || !String(patch.goal).trim()) delete prev.goal;
				else prev.goal = String(patch.goal).trim().slice(0, 160);
			}
			if (Object.prototype.hasOwnProperty.call(patch, "parentId")) {
				if (patch.parentId == null || !String(patch.parentId).trim()) delete prev.parentId;
				else prev.parentId = String(patch.parentId).trim().slice(0, 64);
			}
			if (Object.prototype.hasOwnProperty.call(patch, "mergedInto")) {
				if (patch.mergedInto == null || !String(patch.mergedInto).trim()) delete prev.mergedInto;
				else prev.mergedInto = String(patch.mergedInto).trim().slice(0, 64);
			}
			if (Object.prototype.hasOwnProperty.call(patch, "manual")) {
				if (patch.manual) prev.manual = true;
				else delete prev.manual;
			}
			if (Object.prototype.hasOwnProperty.call(patch, "hidden")) {
				if (patch.hidden) prev.hidden = true;
				else delete prev.hidden;
			}
			if (Object.keys(prev).length) current.issues[issueId] = prev;
			else delete current.issues[issueId];
			saveTopicOverrides(src, sid, current);
			return current.issues[issueId] ?? null;
		});
	}

	/** 清除人工覆盖：key → 单轮；issueId / issueIds / roundKeys → 指定问题子树；都不传 → 清空整会话。 */
	function clearTopicOverrides(source, sessionId, filter = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		return transaction(() => {
			const current = getTopicOverrides(src, sid);
			let rounds = 0;
			let issues = 0;
			if (filter.key) {
				if (Object.prototype.hasOwnProperty.call(current.rounds, filter.key)) {
					delete current.rounds[filter.key];
					rounds = 1;
				}
			} else if (filter.issueId || Array.isArray(filter.issueIds) || Array.isArray(filter.roundKeys)) {
				const issueSet = new Set(Array.isArray(filter.issueIds) ? filter.issueIds : []);
				if (filter.issueId) issueSet.add(String(filter.issueId));
				const roundSet = new Set(Array.isArray(filter.roundKeys) ? filter.roundKeys : []);
				for (const id of issueSet) {
					if (Object.prototype.hasOwnProperty.call(current.issues, id)) {
						delete current.issues[id];
						issues++;
					}
				}
				for (const [k, ov] of Object.entries(current.rounds)) {
					if (roundSet.has(k) || (ov?.issueId && issueSet.has(ov.issueId))) {
						delete current.rounds[k];
						rounds++;
					}
				}
			} else {
				rounds = Object.keys(current.rounds).length;
				issues = Object.keys(current.issues).length;
				current.rounds = {};
				current.issues = {};
			}
			saveTopicOverrides(src, sid, current);
			return { rounds, issues };
		});
	}

	// ---------------------------------------------------------------- 问题树拆分任务与临时对话

	const SPLIT_JOB_STATUSES = new Set(["running", "paused", "ready", "done", "cancelled", "interrupted"]);
	// 历史保留完整对话：单行上限 1.2MB（完整上下文/思考/输出/工具全文），超过才裁
	const SPLIT_TRACE_MAX_CHARS = 1_200_000;
	const SPLIT_JOB_LIMIT_MAX = 200;

	function splitJobRows(where, params, limit) {
		return db
			.prepare(
				`SELECT j.job_id AS jobId, j.source, j.session_id AS sessionId, j.mode, j.model, j.batch_size AS batchSize,
				        j.allow_extra_context AS allowExtraContext, j.thinking, j.status, j.stage, j.pause_reason AS pauseReason,
				        j.error, j.processed, j.total, j.batches, j.trees, j.issues, j.tokens_in AS tokensIn, j.tokens_out AS tokensOut,
				        j.cost, j.started_at AS startedAt, j.finished_at AS finishedAt, j.updated_at AS updatedAt,
				        (SELECT COUNT(1) FROM problem_split_trace t WHERE t.job_id = j.job_id) AS traceCount
				 FROM problem_split_job j${where} ORDER BY j.started_at DESC LIMIT ?`,
			)
			.all(...params, limit)
			.map((row) => ({
				...row,
				batchSize: Number(row.batchSize) || 25,
				allowExtraContext: row.allowExtraContext === 1,
				processed: Number(row.processed) || 0,
				total: Number(row.total) || 0,
				batches: Number(row.batches) || 0,
				trees: Number(row.trees) || 0,
				issues: Number(row.issues) || 0,
				tokensIn: Number(row.tokensIn) || 0,
				tokensOut: Number(row.tokensOut) || 0,
				cost: Number(row.cost) || 0,
				traceCount: Number(row.traceCount) || 0,
			}));
	}

	/** 写入/更新一次拆分任务（运行中每次状态变化都会更新）。 */
	function saveSplitJob(job) {
		assertOpen();
		if (!isPlainObject(job)) throw new TypeError("split job 需为对象");
		const jobId = String(job.jobId ?? "");
		if (!jobId) throw new TypeError("split job 缺少 jobId");
		const status = String(job.status ?? "running");
		if (!SPLIT_JOB_STATUSES.has(status)) throw new TypeError(`split job 状态非法：${status}`);
		const timestamp = currentIso(now);
		const startedAt = typeof job.startedAt === "string" && job.startedAt ? job.startedAt : timestamp;
		const finishedAt = typeof job.finishedAt === "string" && job.finishedAt ? job.finishedAt : null;
		db.prepare(
			`INSERT INTO problem_split_job (job_id, source, session_id, mode, model, batch_size, allow_extra_context, thinking,
			   status, stage, pause_reason, error, processed, total, batches, trees, issues, tokens_in, tokens_out, cost,
			   started_at, finished_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(job_id) DO UPDATE SET
			   mode = excluded.mode, model = excluded.model, batch_size = excluded.batch_size,
			   allow_extra_context = excluded.allow_extra_context, thinking = excluded.thinking,
			   status = excluded.status, stage = excluded.stage, pause_reason = excluded.pause_reason,
			   error = excluded.error, processed = excluded.processed, total = excluded.total,
			   batches = excluded.batches, trees = excluded.trees, issues = excluded.issues,
			   tokens_in = excluded.tokens_in, tokens_out = excluded.tokens_out, cost = excluded.cost,
			   started_at = excluded.started_at, finished_at = excluded.finished_at, updated_at = excluded.updated_at`,
		).run(
			jobId,
			normalizeSource(job.source),
			normalizeSessionId(job.sessionId),
			String(job.mode ?? "full"),
			String(job.model ?? ""),
			Math.max(1, Math.floor(Number(job.batchSize) || 25)),
			job.allowExtraContext ? 1 : 0,
			typeof job.thinking === "string" && job.thinking ? job.thinking : null,
			status,
			String(job.stage ?? status),
			typeof job.pauseReason === "string" && job.pauseReason ? job.pauseReason : null,
			typeof job.error === "string" && job.error ? job.error.slice(0, 2000) : null,
			Math.max(0, Math.floor(Number(job.processed) || 0)),
			Math.max(0, Math.floor(Number(job.total) || 0)),
			Math.max(0, Math.floor(Number(job.batches) || 0)),
			Math.max(0, Math.floor(Number(job.trees) || 0)),
			Math.max(0, Math.floor(Number(job.issues) || 0)),
			Math.max(0, Math.floor(Number(job.tokensIn) || 0)),
			Math.max(0, Math.floor(Number(job.tokensOut) || 0)),
			Math.max(0, Number(job.cost) || 0),
			startedAt,
			finishedAt,
			timestamp,
		);
		return { ...job, jobId, updatedAt: timestamp };
	}

	/** 读取单个任务；`traceCount` 用于判断临时对话是否已被清理。 */
	function getSplitJob(jobId) {
		assertOpen();
		const id = String(jobId ?? "");
		if (!id) return null;
		const [row] = splitJobRows(" WHERE j.job_id = ?", [id], 1);
		return row ?? null;
	}

	/** 某会话的拆分历史（进行中/暂停/完成都包含），新的在前。 */
	function listSplitJobs(source, sessionId, { limit = 20 } = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const capped = Math.min(SPLIT_JOB_LIMIT_MAX, Math.max(1, Math.floor(Number(limit) || 20)));
		return splitJobRows(" WHERE j.source = ? AND j.session_id = ?", [src, sid], capped);
	}

	/** 裁剪过大的对话行：保留结构与预览，超出部分标 truncated。 */
	function clampSplitTracePayload(payload) {
		const text = jsonText(payload, "split trace");
		if (text.length <= SPLIT_TRACE_MAX_CHARS) return { payloadJson: text, truncated: false };
		const clip = (value, max) => (typeof value === "string" && value.length > max ? `${value.slice(0, max)}\n…（已截断 ${value.length - max} 字）` : value);
		const next = {
			...payload,
			inputText: clip(payload.inputText, 200_000),
			thinking: clip(payload.thinking, 200_000),
			text: clip(payload.text, 200_000),
			events: Array.isArray(payload.events)
				? payload.events.slice(-200).map((event) =>
						event?.kind === "thinking"
							? { ...event, text: clip(event.text, 200_000) }
							: {
									...event,
									argsPreview: clip(event?.argsPreview, 4_000),
									resultPreview: clip(event?.resultPreview, 4_000),
									argsText: clip(event?.argsText, 20_000),
									resultText: clip(event?.resultText, 20_000),
								},
					)
				: [],
			tools: Array.isArray(payload.tools)
				? payload.tools.slice(-40).map((tool) => ({
						...tool,
						argsPreview: clip(tool?.argsPreview, 4_000),
						resultPreview: clip(tool?.resultPreview, 4_000),
						argsText: clip(tool?.argsText, 20_000),
						resultText: clip(tool?.resultText, 20_000),
					}))
				: [],
			truncated: true,
		};
		const clipped = jsonText(next, "split trace");
		return { payloadJson: clipped.length <= SPLIT_TRACE_MAX_CHARS ? clipped : jsonText({ ...next, inputText: "", thinking: "", text: "", events: [], tools: [], truncated: true }, "split trace"), truncated: true };
	}

	/** 写入/覆盖一行拆分对话（同一批同一尝试反复覆盖，直到批次结束）。 */
	function upsertSplitTrace(jobId, entry) {
		assertOpen();
		const id = String(jobId ?? "");
		if (!id) throw new TypeError("split trace 缺少 jobId");
		const seq = Math.floor(Number(entry?.seq));
		if (!Number.isInteger(seq) || seq < 1) throw new TypeError("split trace 缺少 seq");
		const payload = isPlainObject(entry?.payload) ? entry.payload : {};
		const { payloadJson } = clampSplitTracePayload(payload);
		const timestamp = currentIso(now);
		db.prepare(
			`INSERT INTO problem_split_trace (job_id, seq, batch_no, attempt, payload_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(job_id, seq) DO UPDATE SET
			   batch_no = excluded.batch_no, attempt = excluded.attempt,
			   payload_json = excluded.payload_json`,
		).run(id, seq, Math.max(0, Math.floor(Number(entry?.batchNo) || 0)), Math.max(1, Math.floor(Number(entry?.attempt) || 1)), payloadJson, timestamp);
		return { jobId: id, seq, updatedAt: timestamp };
	}

	/** 读取某任务第 after 条之后的对话行（前端增量轮询）。 */
	function listSplitTrace(jobId, { after = 0, limit = 200 } = {}) {
		assertOpen();
		const id = String(jobId ?? "");
		if (!id) return [];
		const from = Math.max(0, Math.floor(Number(after) || 0));
		const count = Math.min(500, Math.max(1, Math.floor(Number(limit) || 200)));
		const rows = db
			.prepare(
				"SELECT seq, batch_no AS batchNo, attempt, payload_json AS payloadJson, created_at AS createdAt FROM problem_split_trace WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
			)
			.all(id, from, count);
		return rows.map((row) => ({
			seq: Number(row.seq),
			batchNo: Number(row.batchNo) || 0,
			attempt: Number(row.attempt) || 1,
			payload: parseJson(row.payloadJson, {}),
			createdAt: row.createdAt,
		}));
	}

	/** 清理某任务的临时对话（确认覆盖/直接落库/丢弃草稿时调用）。 */
	function deleteSplitTrace(jobId) {
		assertOpen();
		const result = db.prepare("DELETE FROM problem_split_trace WHERE job_id = ?").run(String(jobId ?? ""));
		return { jobId: String(jobId ?? ""), removed: Number(result.changes) || 0 };
	}

	/** 服务启动时：上次进程留下的未结束任务已无执行环境（内存 working 丢失），统一标为 interrupted。 */
	function markInterruptedSplitJobs() {
		assertOpen();
		const timestamp = currentIso(now);
		const result = db
			.prepare(
				"UPDATE problem_split_job SET status = 'interrupted', stage = 'interrupted', updated_at = ? WHERE status IN ('running', 'paused', 'ready')",
			)
			.run(timestamp);
		return { updated: Number(result.changes) || 0, updatedAt: timestamp };
	}

	// ---------------------------------------------------------------- 知识库（笔记＝轨迹内容的完整副本，存 SQLite；目录为一级）

	const INBOX_ID = "inbox";

	function ensureInbox(timestamp) {
		const row = db.prepare("SELECT id FROM knowledge_collection WHERE builtin = 1 LIMIT 1").get();
		if (row) return row.id;
		db.prepare(
			"INSERT OR IGNORE INTO knowledge_collection (id, name, builtin, sort_order, created_at, updated_at) VALUES (?, ?, 1, 0, ?, ?)",
		).run(INBOX_ID, "暂存箱", timestamp, timestamp);
		return INBOX_ID;
	}

	function knowledgeName(value) {
		const name = String(value ?? "").trim();
		if (!name) throw new TypeError("知识库名称不能为空");
		if (name.length > 80) throw new TypeError("知识库名称过长（最多 80 字）");
		return name;
	}

	function listKnowledge() {
		assertOpen();
		const timestamp = currentIso(now);
		ensureInbox(timestamp);
		const collections = db
			.prepare(
				`SELECT c.id, c.name, c.builtin, c.sort_order AS sortOrder, COUNT(n.id) AS count
				 FROM knowledge_collection c LEFT JOIN knowledge_note n ON n.collection_id = c.id
				 GROUP BY c.id ORDER BY c.builtin DESC, c.sort_order ASC, c.created_at ASC`,
			)
			.all()
			.map((row) => ({ id: row.id, name: row.name, builtin: row.builtin === 1, count: Number(row.count) || 0 }));
		const notes = db
			.prepare(
				`SELECT id, collection_id AS collectionId, source, session_id AS sessionId, event_id AS eventId, kind,
				        title, excerpt, project_path AS projectPath, created_at AS createdAt,
				        length(content_text) AS charCount
				 FROM knowledge_note ORDER BY created_at DESC`,
			)
			.all();
		return { collections, notes };
	}

	/** 单篇笔记全文（列表不带正文，点开时按需取）。 */
	function getKnowledgeNote(id) {
		assertOpen();
		const row = db
			.prepare(
				`SELECT id, collection_id AS collectionId, source, session_id AS sessionId, event_id AS eventId, kind,
				        title, excerpt, project_path AS projectPath, created_at AS createdAt,
				        content_html AS contentHtml, content_text AS contentText, meta_json AS metaJson
				 FROM knowledge_note WHERE id = ?`,
			)
			.get(String(id ?? ""));
		if (!row) return null;
		let meta = [];
		try {
			meta = JSON.parse(row.metaJson || "[]");
		} catch {
			meta = [];
		}
		return { ...row, metaJson: undefined, meta: Array.isArray(meta) ? meta : [] };
	}

	function createKnowledgeCollection(name) {
		assertOpen();
		const timestamp = currentIso(now);
		ensureInbox(timestamp);
		const id = `kb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		const order = Number(db.prepare("SELECT COALESCE(MAX(sort_order), 0) AS max FROM knowledge_collection").get()?.max) + 1;
		db.prepare("INSERT INTO knowledge_collection (id, name, builtin, sort_order, created_at, updated_at) VALUES (?, ?, 0, ?, ?, ?)").run(
			id,
			knowledgeName(name),
			order,
			timestamp,
			timestamp,
		);
		return { id, name: knowledgeName(name), builtin: false, count: 0 };
	}

	function renameKnowledgeCollection(id, name) {
		assertOpen();
		const row = db.prepare("SELECT id FROM knowledge_collection WHERE id = ?").get(String(id ?? ""));
		if (!row) throw new Error("知识库不存在");
		const next = knowledgeName(name);
		db.prepare("UPDATE knowledge_collection SET name = ?, updated_at = ? WHERE id = ?").run(next, currentIso(now), row.id);
		return { id: row.id, name: next };
	}

	/**
	 * 删除知识库：连同目录下的笔记副本一起删除（只动知识库自己的 SQLite 数据，不碰轨迹与会话文件）；
	 * 暂存箱自身不可删。
	 */
	function deleteKnowledgeCollection(id) {
		assertOpen();
		const row = db.prepare("SELECT id, builtin FROM knowledge_collection WHERE id = ?").get(String(id ?? ""));
		if (!row) throw new Error("知识库不存在");
		if (row.builtin === 1) throw new Error("暂存箱不能删除");
		const removed = transaction(() => {
			const result = db.prepare("DELETE FROM knowledge_note WHERE collection_id = ?").run(row.id);
			db.prepare("DELETE FROM knowledge_collection WHERE id = ?").run(row.id);
			return Number(result.changes) || 0;
		});
		return { id: row.id, removed };
	}

	function addKnowledgeNote(input) {
		assertOpen();
		if (!isPlainObject(input)) throw new TypeError("笔记需为对象");
		const timestamp = currentIso(now);
		const inbox = ensureInbox(timestamp);
		const collectionId = String(input.collectionId ?? inbox);
		if (!db.prepare("SELECT id FROM knowledge_collection WHERE id = ?").get(collectionId)) throw new Error("知识库不存在");
		for (const key of ["source", "sessionId", "eventId", "kind"]) {
			if (!isNonEmptyString(input[key])) throw new TypeError(`笔记缺少 ${key}`);
		}
		const contentHtml = String(input.contentHtml ?? "");
		const contentText = String(input.contentText ?? "");
		if (!contentHtml.trim() && !contentText.trim()) throw new TypeError("笔记缺少正文（contentHtml/contentText）");
		if (contentHtml.length > 2_000_000) throw new TypeError("笔记正文过大（HTML 上限 2M 字符）");
		if (contentText.length > 500_000) throw new TypeError("笔记正文过大（文本上限 500K 字符）");
		let metaJson = "[]";
		if (input.meta !== undefined) {
			const meta = Array.isArray(input.meta) ? input.meta : [];
			metaJson = JSON.stringify(meta.slice(0, 40)).slice(0, 40_000);
		}
		const excerpt = String(input.excerpt ?? contentText).replace(/\s+/g, " ").trim().slice(0, 500);
		const id = `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
		db.prepare(
			`INSERT INTO knowledge_note (id, collection_id, source, session_id, event_id, kind, title, excerpt, project_path, created_at, content_html, content_text, meta_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			id,
			collectionId,
			String(input.source),
			String(input.sessionId),
			String(input.eventId),
			String(input.kind),
			String(input.title ?? "").slice(0, 200),
			excerpt,
			typeof input.projectPath === "string" ? input.projectPath : null,
			timestamp,
			contentHtml,
			contentText,
			metaJson,
		);
		return { id, collectionId };
	}

	/** 移动笔记到另一个知识库（一级目录）。 */
	function moveKnowledgeNote(id, collectionId) {
		assertOpen();
		const target = String(collectionId ?? "");
		if (!db.prepare("SELECT id FROM knowledge_collection WHERE id = ?").get(target)) throw new Error("知识库不存在");
		const result = db.prepare("UPDATE knowledge_note SET collection_id = ? WHERE id = ?").run(target, String(id ?? ""));
		if (!Number(result.changes)) throw new Error("笔记不存在");
		return { id: String(id ?? ""), collectionId: target };
	}

	function deleteKnowledgeNote(id) {
		assertOpen();
		const result = db.prepare("DELETE FROM knowledge_note WHERE id = ?").run(String(id ?? ""));
		return { id: String(id ?? ""), deleted: Number(result.changes) > 0 };
	}

	function close() {
		if (closed) return;
		closed = true;
		try {
			db.close();
		} catch (err) {
			log(`[state-db] 关闭失败：${err.message}`);
		}
	}

	return {
		path,
		agentDir,
		chatDir,
		settingsPath,
		getGlobalPrefs,
		setGlobalPrefs,
		getSessionUi,
		setSessionUi,
		getChatProject,
		setChatProject,
		readTurns,
		upsertTurn,
		readContext,
		writeContext,
		writeContextNext,
		promoteContext,
		listKnowledge,
		getKnowledgeNote,
		saveTopicTree,
		getTopicTree,
		getTopicOverrides,
		saveTopicOverrides,
		setTopicRoundOverride,
		setTopicIssueOverride,
		clearTopicOverrides,
		saveSplitJob,
		getSplitJob,
		listSplitJobs,
		upsertSplitTrace,
		listSplitTrace,
		deleteSplitTrace,
		markInterruptedSplitJobs,
		createKnowledgeCollection,
		renameKnowledgeCollection,
		deleteKnowledgeCollection,
		addKnowledgeNote,
		moveKnowledgeNote,
		deleteKnowledgeNote,
		migrateLegacy,
		close,
	};
}
