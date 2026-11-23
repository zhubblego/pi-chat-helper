// state-db.mjs：schema / WAL / CRUD / 迁移 / 权限 / 不可用降级（S1）
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

let failed = 0;
const check = (label, cond, extra = "") => {
	console.log(cond ? "PASS" : "FAIL", label, cond ? "" : extra);
	if (!cond) failed++;
};
const throws = (fn, code = null) => {
	try {
		fn();
		return false;
	} catch (err) {
		return code ? err.code === code : true;
	}
};

const ROOT = path.join(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tw-state-"));
const now = () => "2026-11-10T00:00:00.000Z";

function sessionDir(chatDir, source, session) {
	const dir = path.join(chatDir, source, session, "meta");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}
function writeJson(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}
function writeLines(file, lines) {
	fs.writeFileSync(file, lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n");
}

(async () => {
	const stateDb = await import(pathToFileURL(path.join(ROOT, "trajectory-web", "server", "state-db.mjs")).href);

	// ---- 打开 / schema / 文件权限 ----
	const agentDir = path.join(tmp, "agent-main");
	const chatDir = path.join(agentDir, "pi-chat-helper", "chats");
	fs.mkdirSync(chatDir, { recursive: true });
	let state = stateDb.openStateDb({ agentDir, chatDir, now });
	check("打开：capabilities.ok", state.ok === true && state.capabilities.ok === true, JSON.stringify(state.capabilities));
	check("打开：WAL", state.capabilities.journalMode === "wal", JSON.stringify(state.capabilities));
	check("打开：schema 版本", state.capabilities.schemaVersion === 1);
	check("打开：默认路径在 agentDir 下", state.path === path.join(agentDir, "pi-chat-helper", "state.db"), state.path);
	if (process.platform !== "win32") {
		check("权限：state.db 0600", (fs.statSync(state.path).mode & 0o777) === 0o600, fs.statSync(state.path).mode.toString(8));
		check(
			"权限：pi-chat-helper 目录 0700",
			(fs.statSync(path.dirname(state.path)).mode & 0o777) === 0o700,
			fs.statSync(path.dirname(state.path)).mode.toString(8),
		);
	}
	check("迁移：无旧文件也完成标记", state.lastMigration.skipped === false && state.lastMigration.projects === 0);

	// ---- 全局偏好 / revision / 重开持久化 ----
	check("prefs：初始 revision 0", state.getGlobalPrefs().revision === 0 && Object.keys(state.getGlobalPrefs().global).length === 0);
	const wrote = state.setGlobalPrefs({
		theme: "dark",
		filters: { tools: true },
		tools: { excluded: ["bash"], excludeAll: false },
		chatWidth: 440,
	});
	check(
		"prefs：写入并返回 revision",
		wrote.revision === 1 && wrote.global.theme === "dark" && wrote.global.chatWidth === 440,
		JSON.stringify(wrote),
	);
	check("prefs：未知 key 拒绝", throws(() => state.setGlobalPrefs({ nope: true })));
	check("prefs：不可序列化值拒绝", throws(() => state.setGlobalPrefs({ theme: 1n })));
	state.close();
	state = stateDb.openStateDb({ agentDir, chatDir, now });
	check("prefs：重开后持久", state.getGlobalPrefs().global.theme === "dark" && state.getGlobalPrefs().revision === 1);
	check("prefs：再次写入 revision 递增", state.setGlobalPrefs({ theme: "light" }).revision === 2);

	// ---- session UI ----
	const defaultSession = state.getSessionUi("pi", "sess-a");
	check(
		"session：默认值",
		defaultSession.threadId === null &&
			defaultSession.threadNew === false &&
			defaultSession.mode === "independent" &&
			defaultSession.contextIds.length === 0,
		JSON.stringify(defaultSession),
	);
	const sessionWritten = state.setSessionUi("pi", "sess-a", {
		threadId: "thread-1",
		threadNew: true,
		mode: "forward",
		contextIds: ["u1:0", "a1:0", "u1:0"],
	});
	check(
		"session：写入 / contextIds 去重",
		sessionWritten.threadId === "thread-1" &&
			sessionWritten.threadNew === true &&
			sessionWritten.mode === "forward" &&
			sessionWritten.contextIds.join(",") === "u1:0,a1:0",
		JSON.stringify(sessionWritten),
	);
	check("session：未知字段拒绝", throws(() => state.setSessionUi("pi", "sess-a", { bogus: true })));
	check("session：非法 mode 拒绝", throws(() => state.setSessionUi("pi", "sess-a", { mode: "bad" })));
	state.setSessionUi("pi", "sess-a", { threadId: null, threadNew: false });
	const sessionMerged = state.getSessionUi("pi", "sess-a");
	check(
		"session：局部更新保留其它字段",
		sessionMerged.threadId === null && sessionMerged.threadNew === false && sessionMerged.mode === "forward",
		JSON.stringify(sessionMerged),
	);
	check("session：不同会话隔离", state.getSessionUi("pi", "sess-b").mode === "independent");

	// ---- chat project ----
	const projectDefault = state.getChatProject("pi", path.join(tmp, "project-a"));
	check("project：默认 read-only/false", projectDefault.profile === "read-only" && projectDefault.projectSkills === false);
	const projectWritten = state.setChatProject("pi", path.join(tmp, "project-a"), { profile: "full", projectSkills: true });
	check(
		"project：写入 profile/projectSkills",
		projectWritten.profile === "full" && projectWritten.projectSkills === true,
		JSON.stringify(projectWritten),
	);
	check(
		"project：按 source/project 隔离",
		state.getChatProject("pi", path.join(tmp, "project-b")).profile === "read-only",
	);
	check("project：非法字段拒绝", throws(() => state.setChatProject("pi", path.join(tmp, "project-a"), { nope: 1 })));
	check("project：非法 profile 归一为默认", state.setChatProject("pi", path.join(tmp, "project-a"), { profile: "bogus" }).profile === "read-only");

	// ---- turns ----
	state.upsertTurn("pi", "sess-a", { threadId: "t1", ordinal: 2, displayText: "二" });
	state.upsertTurn("pi", "sess-a", { threadId: "t1", ordinal: 1, displayText: "旧" });
	state.upsertTurn("pi", "sess-a", { threadId: "t1", ordinal: 1, displayText: "新" });
	state.upsertTurn("pi", "sess-a", { threadId: "t2", ordinal: 1, displayText: "另一线程" });
	const t1 = state.readTurns("pi", "sess-a", "t1");
	check(
		"turns：按 ordinal 排序 + 同键覆盖",
		t1.length === 2 && t1[0].ordinal === 1 && t1[0].displayText === "新" && t1[1].ordinal === 2,
		JSON.stringify(t1),
	);
	check("turns：不同线程不覆盖", state.readTurns("pi", "sess-a", "t2").length === 1);
	check("turns：不传 thread 返回全部", state.readTurns("pi", "sess-a").length === 3);
	check("turns：非整数 ordinal 拒绝", throws(() => state.upsertTurn("pi", "sess-a", { threadId: "t1", ordinal: 1.5 })));
	check("turns：缺 threadId 拒绝", throws(() => state.upsertTurn("pi", "sess-a", { ordinal: 1 })));
	check("turns：不同会话隔离", state.readTurns("pi", "sess-b").length === 0);

	// ---- context ----
	state.writeContext("pi", "sess-a", "active", { source: "pi", sessionId: "sess-a", items: [{ id: "a" }] });
	state.writeContextNext("pi", "sess-a", { source: "pi", sessionId: "sess-a", items: [{ id: "b" }] });
	check("context：active/next 分别可读", state.readContext("pi", "sess-a", "active").items[0].id === "a" && state.readContext("pi", "sess-a", "next").items[0].id === "b");
	const promoted = state.promoteContext("pi", "sess-a");
	check("context：promote 后 active=next", promoted.items[0].id === "b", JSON.stringify(promoted));
	check("context：promote 后 next 清空", state.readContext("pi", "sess-a", "next").items.length === 0);
	check("context：无 active 返回空清单", state.readContext("pi", "sess-b").items.length === 0);
	check("context：非法 kind 拒绝", throws(() => state.readContext("pi", "sess-a", "bad")));
	check("context：非法 snapshot 拒绝", throws(() => state.writeContext("pi", "sess-a", "active", { noItems: true })));

	// ---- 两个连接共享同一库 ----
	const second = stateDb.openStateDb({ agentDir, chatDir, now });
	state.setGlobalPrefs({ theme: "shared" });
	check("多连接：第二个连接读到新值", second.getGlobalPrefs().global.theme === "shared");
	second.close();

	// 真正跨进程：持久的 WAL 写入应被另一个 node 进程看到。
	const childScript = `
		import { openStateDb } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "trajectory-web", "server", "state-db.mjs")).href)};
		const s = openStateDb({ agentDir: ${JSON.stringify(agentDir)}, chatDir: ${JSON.stringify(chatDir)} });
		s.setGlobalPrefs({ theme: "child" });
		s.close();
	`;
	execFileSync(process.execPath, ["--input-type=module", "-e", childScript], { stdio: "pipe" });
	check("多进程：父进程读到子进程写入", state.getGlobalPrefs().global.theme === "child");

	// ---- 旧 JSON/JSONL 迁移 ----
	const legacyAgent = path.join(tmp, "agent-legacy");
	const legacyChat = path.join(legacyAgent, "pi-chat-helper", "chats");
	writeJson(path.join(legacyChat, "settings.json"), {
		version: 1,
		projects: {
			"pi:/proj/one": { profile: "full", projectSkills: true },
			"pi:/proj/bad": { profile: "bogus", projectSkills: "yes" },
		},
	});
	const legacyMeta = sessionDir(legacyChat, "pi", "legacy-dir");
	const legacyNoctxMeta = sessionDir(legacyChat, "pi", "legacy-noctx");
	writeLines(path.join(legacyNoctxMeta, "turns.jsonl"), [{ threadId: "noctx-t", ordinal: 1, displayText: "无 context" }]);
	writeLines(path.join(legacyMeta, "turns.jsonl"), [
		{ threadId: "lt1", ordinal: 1, displayText: "old" },
		{ threadId: "lt1", ordinal: 2, displayText: "two" },
		{ threadId: "lt1", ordinal: 1, displayText: "new" },
		"{bad-json",
		{ ordinal: 3, displayText: "no-thread" },
	]);
	writeJson(path.join(legacyMeta, "context.active.json"), {
		source: "pi",
		sessionId: "sess-legacy",
		items: [{ id: "legacy-a" }],
	});
	writeJson(path.join(legacyMeta, "context.next.json"), {
		source: "pi",
		sessionId: "sess-legacy",
		items: [{ id: "legacy-b" }],
	});

	const legacy = stateDb.openStateDb({ agentDir: legacyAgent, chatDir: legacyChat, now });
	check("迁移：打开成功", legacy.ok === true, JSON.stringify(legacy.capabilities));
	check("迁移：settings 项目导入", legacy.getChatProject("pi", "/proj/one").profile === "full" && legacy.getChatProject("pi", "/proj/one").projectSkills === true);
	check("迁移：非法 profile 归一", legacy.getChatProject("pi", "/proj/bad").profile === "read-only");
	const legacyTurns = legacy.readTurns("pi", "sess-legacy", "lt1");
	check(
		"迁移：turns 去重 / 排序 / 无 threadId 跳过",
		legacyTurns.length === 2 && legacyTurns[0].displayText === "new" && legacyTurns[1].ordinal === 2,
		JSON.stringify(legacyTurns),
	);
	check("迁移：context active/next 导入", legacy.readContext("pi", "sess-legacy", "active").items[0].id === "legacy-a" && legacy.readContext("pi", "sess-legacy", "next").items[0].id === "legacy-b");
	check("迁移：无 context 时 turns 用目录 sessionId", legacy.readTurns("pi", "legacy-noctx", "noctx-t").length === 1);
	check("迁移：旧文件保留", fs.existsSync(path.join(legacyChat, "settings.json")) && fs.existsSync(path.join(legacyMeta, "turns.jsonl")));
	check("迁移：迁移标记", legacy.lastMigration.skipped === false && legacy.lastMigration.projects === 2, JSON.stringify(legacy.lastMigration));
	legacy.close();
	const legacyAgain = stateDb.openStateDb({ agentDir: legacyAgent, chatDir: legacyChat, now });
	check("迁移：重复打开不重复导入", legacyAgain.lastMigration.skipped === true && legacyAgain.readTurns("pi", "sess-legacy", "lt1").length === 2);
	// 删除旧文件后仍应从 DB 读到，证明 sidecar 已是真源。
	fs.rmSync(path.join(legacyChat, "settings.json"));
	fs.rmSync(path.join(legacyMeta, "turns.jsonl"));
	fs.rmSync(path.join(legacyMeta, "context.active.json"));
	fs.rmSync(path.join(legacyMeta, "context.next.json"));
	legacyAgain.close();
	const legacyAfterDelete = stateDb.openStateDb({ agentDir: legacyAgent, chatDir: legacyChat, now });
	check(
		"迁移：旧文件删除后 DB 仍可用",
		legacyAfterDelete.readTurns("pi", "sess-legacy", "lt1").length === 2 &&
			legacyAfterDelete.getChatProject("pi", "/proj/one").profile === "full",
	);
	legacyAfterDelete.close();

	// ---- 损坏路径：返回不可用而不是抛到调用方 ----
	const badPath = path.join(tmp, "not-a-db");
	fs.mkdirSync(badPath);
	const bad = stateDb.openStateDb({ agentDir, chatDir, stateDbPath: badPath, now });
	check("不可用：capabilities.ok=false", bad.ok === false && bad.capabilities.ok === false, JSON.stringify(bad.capabilities));
	check("不可用：reason 可展示", typeof bad.capabilities.reason === "string" && bad.capabilities.reason.length > 0);
	check("不可用：读取抛 state_db_unavailable", throws(() => bad.getGlobalPrefs(), "state_db_unavailable"));
	check("不可用：migrateLegacy 跳过", bad.migrateLegacy().skipped === true);
	bad.close();

	// ---- 知识库：目录 CRUD、笔记索引、删除目录时笔记移入暂存箱 ----
	{
		const kb = state.listKnowledge();
		check("知识库：默认有暂存箱（builtin）", kb.collections.length === 1 && kb.collections[0].builtin && kb.collections[0].name === "暂存箱", JSON.stringify(kb.collections));
		const created = state.createKnowledgeCollection("研究");
		check("知识库：新建目录", created.id.startsWith("kb-") && created.name === "研究" && created.count === 0);
		check("知识库：重命名目录", state.renameKnowledgeCollection(created.id, "研究资料").name === "研究资料");
		const note = state.addKnowledgeNote({
			collectionId: created.id,
			source: "pi",
			sessionId: "s1",
			eventId: "e1:p0",
			kind: "answer",
			title: "结论",
			excerpt: "摘要",
			contentHtml: "<p>正文<strong>加粗</strong></p>",
			contentText: "正文加粗",
			meta: [{ label: "时间", value: "2026/1/1" }],
		});
		check("知识库：写入笔记（存内容副本）", note.collectionId === created.id);
		const withNote = state.listKnowledge();
		check("知识库：列表带笔记与计数", withNote.notes.length === 1 && withNote.collections.find((c) => c.id === created.id).count === 1);
		check("知识库：列表不带正文（按需取）", withNote.notes[0].contentHtml === undefined && withNote.notes[0].charCount === 4);
		const full = state.getKnowledgeNote(note.id);
		check("知识库：按 id 取正文与徽标", full.contentHtml.includes("<strong>加粗</strong>") && full.contentText === "正文加粗" && full.meta.length === 1);
		const removed = state.deleteKnowledgeCollection(created.id);
		const after = state.listKnowledge();
		check("知识库：删除目录连同笔记副本一起删", removed.removed === 1 && after.notes.length === 0 && after.collections.length === 1);
		check("知识库：暂存箱不可删", throws(() => state.deleteKnowledgeCollection("inbox")));
		const moved = state.addKnowledgeNote({ source: "pi", sessionId: "s1", eventId: "e2:p0", kind: "answer", contentText: "副本正文" });
		check("知识库：笔记可在目录间移动", state.moveKnowledgeNote(moved.id, state.listKnowledge().collections[0].id).collectionId === "inbox");
		check("知识库：移动到不存在的目录被拒", throws(() => state.moveKnowledgeNote(moved.id, "nope")));
		const extra = moved;
		check("知识库：删除笔记只删副本", state.deleteKnowledgeNote(extra.id).deleted === true && state.listKnowledge().notes.length === 0);
		check("知识库：缺字段/空正文/空名称被拒", throws(() => state.addKnowledgeNote({ source: "pi" })) && throws(() => state.addKnowledgeNote({ source: "pi", sessionId: "s", eventId: "e", kind: "answer" })) && throws(() => state.createKnowledgeCollection("  ")));
	}

	// ---- 问题树：单字段终稿写入 / 读回 / 覆盖更新 ----
	{
		const first = state.saveTopicTree("pi", "tree-session", {
			version: "problem-v1:abcd1234",
			model: "fake/fake-1",
			batchSize: 30,
			lastKey: "u2:user",
			issues: [
				{ id: "I1", parentId: null, title: "登录重试", goal: "修复登录失败", firstQ: 0, lastQ: 1 },
				{ id: "I2", parentId: "I1", title: "验证码校验", goal: "排查验证码", firstQ: 1, lastQ: 1 },
				{ id: "I3", parentId: null, title: "图表性能", goal: "优化渲染", firstQ: 2, lastQ: 2 },
			],
			rounds: [
				{ key: "u0:user", qIndex: 0, issueId: "I1", label: "登录重试", uncertain: false, reason: "" },
				{ key: "u1:user", qIndex: 1, issueId: "I2", label: "验证码不对", uncertain: false, reason: "" },
				{ key: "u2:user", qIndex: 2, issueId: "I3", label: "图表性能", uncertain: false, reason: "" },
			],
			stats: { processed: 3, total: 3, batches: 1, tokensIn: 500, tokensOut: 120, cost: 0.003, uncertainCount: 0 },
		});
		check("问题树：写入 2 根 3 问题 3 轮", first.trees === 2 && first.issues === 3 && first.rounds === 3, JSON.stringify(first));
		const read = state.getTopicTree("pi", "tree-session");
		check("问题树：读回版本/模型/批大小/lastKey/问题与轮次", read.version === "problem-v1:abcd1234" && read.model === "fake/fake-1" && read.batchSize === 30 && read.lastKey === "u2:user" && read.issues.length === 3 && read.rounds.length === 3);
		const second = state.saveTopicTree("pi", "tree-session", {
			version: "problem-v1:ef567890",
			model: "fake/fake-2",
			batchSize: 20,
			lastKey: "u0:user",
			issues: [{ id: "I1", parentId: null, title: "合并后", goal: "", firstQ: 0, lastQ: 0 }],
			rounds: [{ key: "u0:user", qIndex: 0, issueId: "I1", label: "合并后", uncertain: false, reason: "" }],
		});
		const after = state.getTopicTree("pi", "tree-session");
		check("问题树：重新汇总覆盖旧结果", second.trees === 1 && after.issues.length === 1 && after.version === "problem-v1:ef567890" && after.batchSize === 20);
		check("问题树：无结果返回空", state.getTopicTree("pi", "no-such-session").issues.length === 0 && state.getTopicTree("pi", "no-such-session").rounds.length === 0);
	}

	// ---- 拆分任务与临时对话：摘要行 / 对话覆盖 / 清理 / 重启中断标记 ----
	{
		const iso = new Date().toISOString();
		state.saveSplitJob({
			jobId: "job-1",
			source: "pi",
			sessionId: "split-session",
			mode: "full",
			model: "fake/fake-1",
			batchSize: 25,
			allowExtraContext: true,
			thinking: "low",
			status: "running",
			stage: "analyze",
			processed: 3,
			total: 10,
			batches: 2,
			trees: 1,
			issues: 2,
			tokensIn: 100,
			tokensOut: 50,
			cost: 0.01,
			startedAt: iso,
		});
		const job = state.getSplitJob("job-1");
		check(
			"拆分任务：写入并读回摘要",
			job?.status === "running" && job.processed === 3 && job.tokensIn === 100 && job.allowExtraContext === true && job.thinking === "low" && job.traceCount === 0,
			JSON.stringify(job),
		);
		state.upsertSplitTrace("job-1", { seq: 101, batchNo: 1, attempt: 1, payload: { range: "#1–#3", inputChars: 1200, text: "第一版", status: "running" } });
		state.upsertSplitTrace("job-1", {
			seq: 101,
			batchNo: 1,
			attempt: 1,
			payload: { range: "#1–#3", inputChars: 1200, text: "最终文本", status: "done", tokensIn: 10, tokensOut: 5 },
		});
		const rows = state.listSplitTrace("job-1");
		check(
			"拆分对话：同 seq 覆盖更新且按序读回",
			rows.length === 1 && rows[0].payload.text === "最终文本" && rows[0].payload.status === "done" && rows[0].seq === 101,
			JSON.stringify(rows),
		);
		check("拆分对话：after 增量过滤", state.listSplitTrace("job-1", { after: 101 }).length === 0);
		const jobs = state.listSplitJobs("pi", "split-session");
		check("拆分历史：按会话列出任务", jobs.length === 1 && jobs[0].jobId === "job-1" && jobs[0].tokensOut === 50);
		const removed = state.deleteSplitTrace("job-1");
		check("拆分对话：清理后不再返回", removed.removed === 1 && state.listSplitTrace("job-1").length === 0 && state.getSplitJob("job-1").traceCount === 0);
		state.saveSplitJob({ jobId: "job-2", source: "pi", sessionId: "split-session", mode: "full", model: "m/x", status: "running", stage: "analyze", startedAt: iso });
		const marked = state.markInterruptedSplitJobs();
		check("拆分任务：重启后未结束任务标为 interrupted", marked.updated === 2 && state.getSplitJob("job-2").status === "interrupted");
	}

	// ---- 问题树人工覆盖层：单行 JSON、重拆保留、按范围清除 ----
	{
		state.saveTopicTree("pi", "overlay-session", {
			version: "problem-v1:test",
			model: "fake/fake-1",
			batchSize: 25,
			issues: [
				{ id: "I1", parentId: null, title: "登录", goal: "", firstQ: 0, lastQ: 1 },
				{ id: "I2", parentId: null, title: "图表", goal: "", firstQ: 2, lastQ: 2 },
			],
			rounds: [
				{ key: "u0:user", qIndex: 0, issueId: "I1", label: "登录" },
				{ key: "u1:user", qIndex: 1, issueId: "I1", label: "重试" },
				{ key: "u2:user", qIndex: 2, issueId: "I2", label: "图表" },
			],
		});
		const emptyOv = state.getTopicOverrides("pi", "overlay-session");
		check("覆盖层：初始为空", Object.keys(emptyOv.rounds).length === 0 && Object.keys(emptyOv.issues).length === 0);
		const roundOv = state.setTopicRoundOverride("pi", "overlay-session", "u1:user", { issueId: "I2" });
		check("覆盖层：写入轮次归属覆盖", roundOv?.issueId === "I2", JSON.stringify(roundOv));
		const issueOv = state.setTopicIssueOverride("pi", "overlay-session", "I1", { title: "登录问题", hidden: true });
		check("覆盖层：写入问题级覆盖", issueOv?.title === "登录问题" && issueOv?.hidden === true, JSON.stringify(issueOv));
		state.saveTopicTree("pi", "overlay-session", {
			version: "problem-v1:test",
			model: "fake/fake-1",
			issues: [{ id: "I1", parentId: null, title: "登录", goal: "", firstQ: 0, lastQ: 0 }],
			rounds: [{ key: "u0:user", qIndex: 0, issueId: "I1", label: "登录" }],
		});
		const afterReplace = state.getTopicOverrides("pi", "overlay-session");
		check("覆盖层：重拆底稿后覆盖保留", afterReplace.rounds["u1:user"]?.issueId === "I2" && afterReplace.issues["I1"]?.title === "登录问题");
		check("覆盖层：清空字段后删除该轮覆盖", state.setTopicRoundOverride("pi", "overlay-session", "u1:user", { issueId: null }) === null && Object.keys(state.getTopicOverrides("pi", "overlay-session").rounds).length === 0);
		state.setTopicRoundOverride("pi", "overlay-session", "u0:user", { excluded: true });
		state.setTopicRoundOverride("pi", "overlay-session", "u1:user", { issueId: "I2" });
		const clearedKey = state.clearTopicOverrides("pi", "overlay-session", { key: "u0:user" });
		check("覆盖层：按 key 清除", clearedKey.rounds === 1 && Object.keys(state.getTopicOverrides("pi", "overlay-session").rounds).length === 1);
		const clearedIssue = state.clearTopicOverrides("pi", "overlay-session", { issueId: "I2" });
		check("覆盖层：按 issueId 清除关联轮次覆盖", clearedIssue.rounds === 1 && Object.keys(state.getTopicOverrides("pi", "overlay-session").rounds).length === 0);
		const clearedAll = state.clearTopicOverrides("pi", "overlay-session");
		check("覆盖层：清空整个会话", clearedAll.issues === 1 && Object.keys(state.getTopicOverrides("pi", "overlay-session").issues).length === 0);
	}

	state.close();
	check("close：重复调用安全", (() => {
		state.close();
		return true;
	})());

	fs.rmSync(tmp, { recursive: true, force: true });
	console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
	process.exitCode = failed ? 1 : 0;
})().catch((err) => {
	console.error("测试异常：", err);
	process.exit(1);
});
