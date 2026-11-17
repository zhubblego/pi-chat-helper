const fs = require("node:fs");
const path = require("node:path");
const npxRoot = path.join(process.env.HOME ?? "", ".npm", "_npx");
let jsdomDir = null;
for (const name of fs.existsSync(npxRoot) ? fs.readdirSync(npxRoot) : []) {
	const c = path.join(npxRoot, name, "node_modules", "jsdom");
	if (fs.existsSync(c)) { jsdomDir = c; break; }
}
const { JSDOM } = require(jsdomDir);
const webDir = path.join(__dirname, "trajectory-web", "web");
const indexHtml = fs.readFileSync(path.join(webDir, "index.html"), "utf8");
const strip = (s) => s.replace(/^export\s+/gm, "").replace(/^import\s+\{[\s\S]*?\}\s*from\s*"[^"]+";?\s*$/gm, "");
const makeH = (window) => (tag, props, ...children) => {
	const document = window.document;
	const node = document.createElement(tag);
	for (const [k, v] of Object.entries(props ?? {})) {
		if (v === null || v === undefined || v === false) continue;
		if (k === "class") node.className = v;
		else if (k === "text") node.textContent = v;
		else if (k === "dataset") for (const [n, d] of Object.entries(v)) node.dataset[n] = String(d);
		else if (k === "onClick" || k === "onInput") node.addEventListener(k === "onClick" ? "click" : "input", v);
		else if (k === "hidden") node.hidden = v === true;
		else node.setAttribute(k, String(v));
	}
	for (const c of children.flat(2)) {
		if (c === null || c === undefined || c === false) continue;
		node.append(c?.nodeType ? c : document.createTextNode(String(c)));
	}
	return node;
};

// 回放：tool 事件没有 phase 字段（chat-session 的 replay 就是这样）
const replayMessages = [
	{ id: "u1", role: "user", ts: "2026-11-16T00:00:00Z", text: "跑几个工具" },
	{ id: "a1", role: "assistant", ts: "2026-11-16T00:00:01Z", text: "好的，先读文件。", streaming: false, open: false },
	{ id: "t1:tool", role: "tool", ts: "2026-11-16T00:00:02Z", toolCallId: "call-1", toolName: "read", argsPreview: '{"path":"a.ts"}', resultPreview: "file a", isError: false, durationMs: 12 },
	{ id: "t2:tool", role: "tool", ts: "2026-11-16T00:00:03Z", toolCallId: "call-2", toolName: "bash", argsPreview: '{"command":"ls"}', resultPreview: "a.ts\nb.ts", isError: false, durationMs: 8 },
	{ id: "t3:tool", role: "tool", ts: "2026-11-16T00:00:04Z", toolCallId: "call-3", toolName: "grep", argsPreview: '{"pattern":"x"}', resultPreview: "no match", isError: true, durationMs: 20 },
	{ id: "a2", role: "assistant", ts: "2026-11-16T00:00:05Z", text: "完成。", streaming: false, open: false },
];

const dom = new JSDOM(indexHtml, {
	url: "http://localhost:7788/",
	pretendToBeVisual: true,
	runScripts: "outside-only",
	beforeParse(window) {
		window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
		window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
		window.HTMLElement.prototype.scrollIntoView = () => {};
		window.fmtTokens = () => "0";
		window.fetch = async (url) => {
			const target = String(url);
			const json = async (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
			if (target.startsWith("/api/chat/thread")) return json({ enabled: true, thread: { messages: replayMessages, id: "th1", exists: true } });
			if (target.startsWith("/api/chat/capabilities")) return json({ enabled: true });
			if (target.startsWith("/api/chat/consoles")) return json({ consoles: [] });
			if (target.startsWith("/api/prefs")) return json({ prefs: {}, global: {} });
			return json({ ok: true });
		};
	},
});
const { window } = dom;
const document = window.document;
(async () => {
	await new Promise((r) => (document.readyState === "complete" ? r() : window.addEventListener("load", r)));
	window.eval(strip(fs.readFileSync(path.join(webDir, "chat-lib.js"), "utf8")));
	window.eval(strip(fs.readFileSync(path.join(webDir, "session-prefs.js"), "utf8")));
	window.eval(strip(fs.readFileSync(path.join(webDir, "chat.js"), "utf8")));
	const panel = window.initChatPanel({
		el: (id) => document.getElementById(id),
		h: makeH(window),
		mdNode: (t) => { const d = document.createElement("div"); d.className = "md"; d.textContent = t; return d; },
		getSession: () => ({ source: "pi", id: "s1" }),
		getSelectedIds: () => [], getEventRefs: () => [], setSelectedIds: () => {}, openEvent: () => {}, autoGrowInput: () => {},
	});
	panel.setOpen(true);
	await new Promise((r) => setTimeout(r, 120));
	const list = document.getElementById("chat-list") ?? document.querySelector(".chat-list");
	console.log("chat-list children:", list ? list.children.length : "null");
	if (list) for (const child of [...list.children]) {
		console.log("---", child.className);
		console.log(child.outerHTML.replace(/></g, ">\n<").slice(0, 700));
	}
	process.exit(0);
})();
