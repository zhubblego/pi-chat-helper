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

CREATE TABLE IF NOT EXISTS conv_tree (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	tree_id TEXT NOT NULL,
	title TEXT NOT NULL,
	order_index INTEGER NOT NULL,
	root_key TEXT NOT NULL,
	algo_version TEXT NOT NULL,
	model TEXT NOT NULL DEFAULT 'rules',
	created_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id, tree_id)
);

CREATE TABLE IF NOT EXISTS conv_tree_node (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	tree_id TEXT NOT NULL,
	node_key TEXT NOT NULL,
	parent_key TEXT,
	q_index INTEGER NOT NULL,
	kind TEXT NOT NULL,
	label TEXT NOT NULL DEFAULT '',
	score REAL NOT NULL DEFAULT 0,
	PRIMARY KEY (source, session_id, tree_id, node_key)
);

CREATE INDEX IF NOT EXISTS idx_conv_tree_node_tree ON conv_tree_node(source, session_id, tree_id);

-- 人工修正覆盖层：按节点 key 存，重拆底稿时保留；NULL 表示跟随底稿
CREATE TABLE IF NOT EXISTS conv_tree_override (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	node_key TEXT NOT NULL,
	tree_id TEXT,
	parent_key TEXT,
	kind TEXT,
	active INTEGER NOT NULL DEFAULT 1,
	hide_subtree INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id, node_key)
);

-- 树级覆盖：标题 / 人工树 / 隐藏
CREATE TABLE IF NOT EXISTS conv_tree_meta_override (
	source TEXT NOT NULL,
	session_id TEXT NOT NULL,
	tree_id TEXT NOT NULL,
	title TEXT,
	manual INTEGER NOT NULL DEFAULT 0,
	hidden INTEGER NOT NULL DEFAULT 0,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (source, session_id, tree_id)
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
	// 主题覆盖：区分「只移出这一轮」与「移出整棵子树」
	const treeCols = new Set(db.prepare("PRAGMA table_info(conv_tree_override)").all().map((row) => row.name));
	if (!treeCols.has("hide_subtree")) db.exec("ALTER TABLE conv_tree_override ADD COLUMN hide_subtree INTEGER NOT NULL DEFAULT 0");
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


	// ---------------------------------------------------------------- 主题树（按轮次聚类，插件侧视图；不动 pi session）

	/** 覆盖写入某会话的主题树（一个事务：旧结果整体替换，失败不留半成品）。 */
	function replaceTopicTrees(source, sessionId, payload) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const trees = Array.isArray(payload?.trees) ? payload.trees : [];
		const timestamp = currentIso(now);
		const algoVersion = String(payload?.version ?? "rules-v1").slice(0, 40);
		const model = String(payload?.model ?? "rules").slice(0, 120);
		return transaction(() => {
			db.prepare("DELETE FROM conv_tree_node WHERE source = ? AND session_id = ?").run(src, sid);
			db.prepare("DELETE FROM conv_tree WHERE source = ? AND session_id = ?").run(src, sid);
			const insertTree = db.prepare(
				"INSERT INTO conv_tree (source, session_id, tree_id, title, order_index, root_key, algo_version, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			);
			const insertNode = db.prepare(
				"INSERT INTO conv_tree_node (source, session_id, tree_id, node_key, parent_key, q_index, kind, label, score) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			);
			trees.forEach((tree, index) => {
				const treeId = String(tree?.id ?? `tree-${index + 1}`);
				insertTree.run(src, sid, treeId, String(tree?.title ?? "").slice(0, 120), index, String(tree?.rootKey ?? ""), algoVersion, model, timestamp);
				for (const node of Array.isArray(tree?.nodes) ? tree.nodes : []) {
					insertNode.run(
						src,
						sid,
						treeId,
						String(node?.key ?? ""),
						node?.parent ? String(node.parent) : null,
						Number.isFinite(node?.qIndex) ? node.qIndex : -1,
						String(node?.kind ?? "chain"),
						String(node?.label ?? "").slice(0, 200),
						Number(node?.score) || 0,
					);
				}
			});
			return { trees: trees.length, nodes: trees.reduce((sum, tree) => sum + (tree?.nodes?.length ?? 0), 0) };
		});
	}

	/** 读取某会话的人工覆盖层（节点级 + 树级）。 */
	function getTreeOverrides(source, sessionId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const nodes = db
			.prepare(
				"SELECT node_key AS key, tree_id AS treeId, parent_key AS parentKey, kind, active, hide_subtree AS hideSubtree, updated_at AS updatedAt FROM conv_tree_override WHERE source = ? AND session_id = ? ORDER BY node_key ASC",
			)
			.all(src, sid)
			.map((row) => {
				// NULL = 该字段跟随底稿，读回时省略；只有显式「挂成根」才保留哨兵值
				const item = { key: row.key, active: Boolean(row.active), hideSubtree: Boolean(row.hideSubtree), updatedAt: row.updatedAt };
				if (row.treeId != null) item.treeId = row.treeId;
				if (row.parentKey != null) item.parentKey = row.parentKey;
				if (row.kind != null) item.kind = row.kind;
				return item;
			});
		const meta = db
			.prepare(
				"SELECT tree_id AS treeId, title, manual, hidden, updated_at AS updatedAt FROM conv_tree_meta_override WHERE source = ? AND session_id = ? ORDER BY tree_id ASC",
			)
			.all(src, sid)
			.map((row) => ({ treeId: row.treeId, title: row.title ?? null, manual: Boolean(row.manual), hidden: Boolean(row.hidden), updatedAt: row.updatedAt }));
		return { nodes, meta };
	}

	function getTreeNodeOverride(source, sessionId, key) {
		assertOpen();
		const row = db
			.prepare("SELECT node_key AS key, tree_id AS treeId, parent_key AS parentKey, kind, active, hide_subtree AS hideSubtree, updated_at AS updatedAt FROM conv_tree_override WHERE source = ? AND session_id = ? AND node_key = ?")
			.get(normalizeSource(source), normalizeSessionId(sessionId), String(key));
		if (!row) return null;
		const item = { key: row.key, active: Boolean(row.active), hideSubtree: Boolean(row.hideSubtree), updatedAt: row.updatedAt };
		if (row.treeId != null) item.treeId = row.treeId;
		if (row.parentKey != null) item.parentKey = row.parentKey;
		if (row.kind != null) item.kind = row.kind;
		return item;
	}

	/** 写/改一条节点覆盖（只更新传入的字段；全部清空后删除行）。 */
	function setTreeNodeOverride(source, sessionId, key, patch = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		if (!isNonEmptyString(key)) throw new TypeError("key 需为非空字符串");
		const current = getTreeNodeOverride(src, sid, key);
		const clean = (value, max) => {
			if (value == null) return null;
			const text = String(value).trim().slice(0, max);
			return text || null;
		};
		const next = {
			treeId: Object.prototype.hasOwnProperty.call(patch, "treeId") ? clean(patch.treeId, 120) : current?.treeId ?? null,
			parentKey: Object.prototype.hasOwnProperty.call(patch, "parentKey") ? clean(patch.parentKey, 200) : current?.parentKey ?? null,
			kind: Object.prototype.hasOwnProperty.call(patch, "kind") ? clean(patch.kind, 20) : current?.kind ?? null,
			active: Object.prototype.hasOwnProperty.call(patch, "active") ? (patch.active ? 1 : 0) : current ? (current.active ? 1 : 0) : 1,
			hideSubtree: Object.prototype.hasOwnProperty.call(patch, "hideSubtree") ? (patch.hideSubtree ? 1 : 0) : current?.hideSubtree ? 1 : 0,
		};
		if (!next.active) {
			// keep hideSubtree only when hidden
		} else {
			next.hideSubtree = 0;
		}
		const timestamp = currentIso(now);
		if (!next.treeId && !next.parentKey && !next.kind && next.active === 1) {
			db.prepare("DELETE FROM conv_tree_override WHERE source = ? AND session_id = ? AND node_key = ?").run(src, sid, key);
			return null;
		}
		db.prepare(
			`INSERT INTO conv_tree_override (source, session_id, node_key, tree_id, parent_key, kind, active, hide_subtree, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(source, session_id, node_key) DO UPDATE SET
			   tree_id = excluded.tree_id, parent_key = excluded.parent_key, kind = excluded.kind, active = excluded.active, hide_subtree = excluded.hide_subtree, updated_at = excluded.updated_at`,
		).run(src, sid, String(key), next.treeId, next.parentKey, next.kind, next.active, next.hideSubtree, timestamp);
		return getTreeNodeOverride(src, sid, key);
	}

	/** 写/改一条树级覆盖（标题 / 人工标记 / 隐藏；全部清空后删除行）。 */
	function setTreeMetaOverride(source, sessionId, treeId, patch = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		if (!isNonEmptyString(treeId)) throw new TypeError("treeId 需为非空字符串");
		const current = db
			.prepare("SELECT title, manual, hidden FROM conv_tree_meta_override WHERE source = ? AND session_id = ? AND tree_id = ?")
			.get(src, sid, treeId);
		const next = {
			title: Object.prototype.hasOwnProperty.call(patch, "title") ? (patch.title == null ? null : String(patch.title).trim().slice(0, 120) || null) : current?.title ?? null,
			manual: Object.prototype.hasOwnProperty.call(patch, "manual") ? (patch.manual ? 1 : 0) : current?.manual ?? 0,
			hidden: Object.prototype.hasOwnProperty.call(patch, "hidden") ? (patch.hidden ? 1 : 0) : current?.hidden ?? 0,
		};
		if (!next.title && !next.manual && !next.hidden) {
			db.prepare("DELETE FROM conv_tree_meta_override WHERE source = ? AND session_id = ? AND tree_id = ?").run(src, sid, treeId);
			return null;
		}
		db.prepare(
			`INSERT INTO conv_tree_meta_override (source, session_id, tree_id, title, manual, hidden, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(source, session_id, tree_id) DO UPDATE SET
			   title = excluded.title, manual = excluded.manual, hidden = excluded.hidden, updated_at = excluded.updated_at`,
		).run(src, sid, treeId, next.title, next.manual, next.hidden, currentIso(now));
		return { treeId, ...next };
	}

	/**
	 * 清除人工覆盖：key → 单节点；treeId → 该树相关的节点覆盖与树级覆盖；都不传 → 清空整个会话。
	 */
	function clearTreeOverrides(source, sessionId, filter = {}) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		return transaction(() => {
			let nodes = 0;
			let meta = 0;
			if (filter.key) {
				nodes = db.prepare("DELETE FROM conv_tree_override WHERE source = ? AND session_id = ? AND node_key = ?").run(src, sid, String(filter.key)).changes;
			} else if (filter.treeId) {
				nodes = db.prepare("DELETE FROM conv_tree_override WHERE source = ? AND session_id = ? AND tree_id = ?").run(src, sid, String(filter.treeId)).changes;
				meta = db.prepare("DELETE FROM conv_tree_meta_override WHERE source = ? AND session_id = ? AND tree_id = ?").run(src, sid, String(filter.treeId)).changes;
			} else {
				nodes = db.prepare("DELETE FROM conv_tree_override WHERE source = ? AND session_id = ?").run(src, sid).changes;
				meta = db.prepare("DELETE FROM conv_tree_meta_override WHERE source = ? AND session_id = ?").run(src, sid).changes;
			}
			return { nodes, meta };
		});
	}

	function getTopicTrees(source, sessionId) {
		assertOpen();
		const src = normalizeSource(source);
		const sid = normalizeSessionId(sessionId);
		const treeRows = db
			.prepare("SELECT tree_id AS id, title, order_index AS orderIndex, root_key AS rootKey, algo_version AS version, model, created_at AS createdAt FROM conv_tree WHERE source = ? AND session_id = ? ORDER BY order_index ASC")
			.all(src, sid);
		if (!treeRows.length) return { trees: [], version: null, model: null, updatedAt: null };
		const nodeRows = db
			.prepare("SELECT tree_id AS treeId, node_key AS key, parent_key AS parent, q_index AS qIndex, kind, label, score FROM conv_tree_node WHERE source = ? AND session_id = ? ORDER BY q_index ASC")
			.all(src, sid);
		const byTree = new Map();
		for (const row of nodeRows) {
			if (!byTree.has(row.treeId)) byTree.set(row.treeId, []);
			byTree.get(row.treeId).push({ key: row.key, parent: row.parent ?? null, qIndex: row.qIndex, kind: row.kind, label: row.label, score: row.score });
		}
		const trees = treeRows.map((row) => ({
			id: row.id,
			title: row.title,
			rootKey: row.rootKey,
			orderIndex: row.orderIndex,
			nodes: byTree.get(row.id) ?? [],
		}));
		return { trees, version: treeRows[0].version, model: treeRows[0].model, updatedAt: treeRows[0].createdAt };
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
		replaceTopicTrees,
		getTopicTrees,
		getTreeOverrides,
		setTreeNodeOverride,
		setTreeMetaOverride,
		clearTreeOverrides,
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
