/**
 * knowledge.js — 知识页（preact＋htm）。
 *
 * 两列结构：左列＝知识库目录（挂在应用左侧栏 #knowledge-section），主列＝笔记列表；
 * 控件用本项目（dsh 风格）的元素与 token。点笔记弹出详情弹窗（不再占第三列）。
 *
 * 笔记 = 轨迹事件内容的完整副本（HTML 快照＋纯文本，存 SQLite）；点笔记在页内弹窗查看，
 * 不跳转轨迹页。删除笔记/知识库只删副本，不碰会话文件与原轨迹。
 */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { h, render } from "preact";
import htm from "htm";

const html = htm.bind(h);
const KIND_LABEL = { answer: "回答", text: "过程", thinking: "思考", tool: "工具", bash: "命令", user: "提问", system: "上下文", compaction: "压缩", custom: "自定义", error: "错误", model: "模型" };

async function api(path, init) {
	const res = await fetch(path, init);
	const body = await res.json().catch(() => null);
	if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
	return body;
}

const shortId = (id) => String(id ?? "").slice(0, 8);
const stamp = (iso) => {
	const ms = Date.parse(iso ?? "");
	if (!Number.isFinite(ms)) return "";
	const d = new Date(ms);
	return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// ---------------------------------------------------------------- 极简共享 store（两个根共用）
const store = {
	collections: [],
	notes: [],
	activeId: "inbox",
	query: "",
	selected: new Set(),
	renaming: null,
	creating: false,
	draft: "",
	menu: null,
	openNote: null,
	confirm: null,
	error: "",
	loaded: false,
};
const subscribers = new Set();
const update = (patch) => {
	Object.assign(store, patch);
	for (const notify of subscribers) notify();
};

function useStore() {
	const [, force] = useState(0);
	useEffect(() => {
		const notify = () => force((n) => n + 1);
		subscribers.add(notify);
		return () => subscribers.delete(notify);
	}, []);
	return store;
}

let bridgeRef = null;

/** 打开笔记详情：按需取正文（列表只带摘要）。 */
async function openNote(id) {
	update({ openNote: { id, loading: true } });
	try {
		const data = await api(`/api/knowledge/note?id=${encodeURIComponent(id)}`);
		update({ openNote: data.note });
	} catch (err) {
		update({ openNote: null, error: err.message });
	}
}


async function load() {
	try {
		const data = await api("/api/knowledge");
		const collections = data.collections ?? [];
		const active = collections.some((c) => c.id === store.activeId) ? store.activeId : (collections[0]?.id ?? "inbox");
		update({ collections, notes: data.notes ?? [], activeId: active, error: "", loaded: true });
	} catch (err) {
		update({ error: err.message, loaded: true });
	}
}

async function createCollection() {
	const name = store.draft.trim();
	update({ creating: false, draft: "" });
	if (!name) return;
	try {
		const data = await api("/api/knowledge/collection", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
		update({ activeId: data.collection.id });
		await load();
	} catch (err) {
		update({ error: err.message });
	}
}

async function renameCollection() {
	const renaming = store.renaming;
	if (!renaming) return;
	const name = renaming.name.trim();
	update({ renaming: null });
	if (!name) return;
	try {
		await api("/api/knowledge/collection", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: renaming.id, name }) });
		await load();
	} catch (err) {
		update({ error: err.message });
	}
}

async function deleteCollection(id) {
	try {
		await api("/api/knowledge/collection", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
		update({ menu: null, activeId: store.activeId === id ? "inbox" : store.activeId });
		await load();
	} catch (err) {
		update({ error: err.message, menu: null });
	}
}

async function moveNote(id, collectionId) {
	update({ menu: null });
	try {
		await api("/api/knowledge/note", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, collectionId }) });
		await load();
	} catch (err) {
		update({ error: err.message });
	}
}

async function deleteNote(id) {
	try {
		await api("/api/knowledge/note", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
		const selected = new Set(store.selected);
		selected.delete(id);
		update({ selected, openNote: store.openNote?.id === id ? null : store.openNote });
		await load();
	} catch (err) {
		update({ error: err.message });
	}
}

/** 删除笔记确认弹框（Esc / 点遮罩取消）。 */
function ConfirmDialog({ title, onCancel, onConfirm }) {
	useEffect(() => {
		const key = (event) => {
			if (event.key === "Escape") onCancel();
		};
		document.addEventListener("keydown", key);
		return () => document.removeEventListener("keydown", key);
	}, [onCancel]);
	return html`<div
		class="kb-confirm"
		role="presentation"
		onPointerDown=${(event) => {
			if (event.target === event.currentTarget) onCancel();
		}}
	>
		<article class="kb-confirm-panel" role="alertdialog" aria-modal="true" aria-label="删除笔记确认">
			<h3>删除笔记？</h3>
			<p class="kb-confirm-text">${title}</p>
			<p class="kb-hint">只删除知识库里的这份副本，不影响原会话与轨迹。</p>
			<div class="kb-confirm-actions">
				<button class="kb-btn" type="button" onClick=${onCancel}>取消</button>
				<button class="kb-btn is-danger-solid" type="button" onClick=${onConfirm}>删除</button>
			</div>
		</article>
	</div>`;
}

// ---------------------------------------------------------------- 左列：知识库目录（应用侧栏）

function Sidebar() {
	const s = useStore();
	useEffect(() => {
		void load();
	}, []);
	// 右键菜单：外点 / Esc 关闭
	useEffect(() => {
		if (!s.menu) return undefined;
		const close = (event) => {
			if (event.target instanceof Element && event.target.closest(".kb-menu")) return;
			update({ menu: null });
		};
		const key = (event) => {
			if (event.key === "Escape") update({ menu: null });
		};
		document.addEventListener("pointerdown", close, true);
		document.addEventListener("keydown", key);
		return () => {
			document.removeEventListener("pointerdown", close, true);
			document.removeEventListener("keydown", key);
		};
	}, [s.menu]);

	return html`<div class="kb-side-inner">
		${s.collections.map(
			(collection) => html`<div
				key=${collection.id}
				class="kb-nav ${collection.id === s.activeId ? "is-active" : ""}"
				onContextMenu=${(event) => {
					event.preventDefault();
					if (collection.builtin) return;
					update({ menu: { id: collection.id, x: event.clientX, y: event.clientY, confirm: false } });
				}}
			>
				<button class="kb-nav-main" type="button" onClick=${() => update({ activeId: collection.id })}>
					<span class="kb-nav-name">${collection.name}</span>
					<span class="kb-nav-count">${collection.count}</span>
				</button>
			</div>`,
		)}
		${s.creating
			? html`<input
					class="kb-input kb-new-input"
					placeholder="目录名称"
					value=${s.draft}
					autoFocus
					onInput=${(event) => update({ draft: event.currentTarget.value })}
					onKeyDown=${(event) => {
						if (event.key === "Enter") void createCollection();
						if (event.key === "Escape") update({ creating: false, draft: "" });
					}}
					onBlur=${() => void createCollection()}
				/>`
			: html`<button class="kb-add" type="button" onClick=${() => update({ creating: true })}>＋ 新建目录</button>`}
		${s.error ? html`<div class="kb-error">${s.error}</div>` : null}

		${s.confirm?.type === "note"
			? html`<${ConfirmDialog}
					title=${s.confirm.title}
					onCancel=${() => update({ confirm: null })}
					onConfirm=${() => {
						const id = s.confirm.id;
						update({ confirm: null });
						void deleteNote(id);
					}}
				/>`
			: null}

		${s.menu
			? html`<div class="menu kb-menu" style=${{ left: `${s.menu.x}px`, top: `${s.menu.y}px`, position: "fixed" }} role="menu">
					${s.menu.confirm
						? html`<button class="menu-item" type="button" role="menuitem" onClick=${() => void deleteCollection(s.menu.id)}>
								<span class="menu-item-label">确认删除知识库及其笔记副本</span>
							</button>`
						: s.menu.noteId
							? html`<div class="kb-submenu-wrap" onMouseLeave=${() => update({ menu: s.menu ? { ...s.menu, sub: false } : null })}>
									<button
										class="menu-item kb-submenu-parent"
										type="button"
										role="menuitem"
										aria-haspopup="menu"
										aria-expanded=${s.menu.sub ? "true" : "false"}
										onMouseEnter=${() => update({ menu: { ...s.menu, sub: true } })}
										onClick=${() => update({ menu: { ...s.menu, sub: true } })}
									>
										<span class="menu-item-label">移动</span>
										<span class="kb-submenu-arrow" aria-hidden="true">▸</span>
									</button>
									${s.menu.sub
										? html`<div class="menu kb-submenu" role="menu" aria-label="移动到知识库">
												${s.collections.map(
													(collection) => html`<button
														key=${collection.id}
														class="menu-item"
														type="button"
														role="menuitem"
														aria-checked=${s.notes.find((note) => note.id === s.menu.noteId)?.collectionId === collection.id ? "true" : "false"}
														onClick=${() => void moveNote(s.menu.noteId, collection.id)}
													>
														<span class="menu-item-label">${collection.name}</span>
													</button>`,
												)}
											</div>`
										: null}
								</div>
								<button
									class="menu-item"
									type="button"
									role="menuitem"
									onClick=${() => {
										const note = s.notes.find((item) => item.id === s.menu.noteId);
										update({ menu: null, confirm: { type: "note", id: s.menu.noteId, title: note?.title || note?.eventId || "这条笔记" } });
									}}
								>
									<span class="menu-item-label">删除笔记…</span>
								</button>`
							: html`<button class="menu-item" type="button" role="menuitem" onClick=${() => {
									const collection = s.collections.find((c) => c.id === s.menu.id);
									update({ menu: null, renaming: { id: s.menu.id, name: collection?.name ?? "" } });
								}}>
									<span class="menu-item-label">重命名知识库</span>
								</button>
								<button class="menu-item" type="button" role="menuitem" onClick=${() => update({ menu: { ...s.menu, confirm: true } })}>
									<span class="menu-item-label">删除知识库</span>
								</button>`}
				</div>`
			: null}

		${s.renaming
			? html`<div class="kb-rename">
					<input
						class="kb-input"
						value=${s.renaming.name}
						autoFocus
						onInput=${(event) => update({ renaming: { ...s.renaming, name: event.currentTarget.value } })}
						onKeyDown=${(event) => {
							if (event.key === "Enter") void renameCollection();
							if (event.key === "Escape") update({ renaming: null });
						}}
					/>
					<div class="kb-rename-actions">
						<button class="kb-btn" type="button" onClick=${() => void renameCollection()}>保存</button>
						<button class="kb-btn" type="button" onClick=${() => update({ renaming: null })}>取消</button>
					</div>
				</div>`
			: null}
	</div>`;
}

// ---------------------------------------------------------------- 主列：工具条 + 搜索 + 笔记行

/** 笔记详情面板快照位置（本页面内保留，跟随拖动/缩放）。 */
const panelBox = { x: 0, y: 0, w: 0, h: 0 };

/** 笔记详情：与轨迹页详情同一个 .ev-overlay/.ev-panel 外壳（拖动、缩放、徽标行、正文样式一致）。 */
function NotePanel({ note, onClose }) {
	const panelRef = useRef(null);
	useEffect(() => {
		const key = (event) => {
			if (event.key === "Escape") onClose();
		};
		document.addEventListener("keydown", key);
		return () => document.removeEventListener("keydown", key);
	}, [onClose]);
	useEffect(() => {
		const panel = panelRef.current;
		if (!panel) return undefined;
		if (panelBox.w) panel.style.width = `${panelBox.w}px`;
		if (panelBox.h) panel.style.height = `${panelBox.h}px`;
		panel.style.transform = `translate(${panelBox.x}px, ${panelBox.y}px)`;
		const drag = (mode) => (event) => {
			if (event.button !== undefined && event.button !== 0) return;
			const startX = event.clientX;
			const startY = event.clientY;
			const rect = panel.getBoundingClientRect();
			const base = { x: panelBox.x, y: panelBox.y, w: rect.width, h: rect.height };
			const move = (ev) => {
				const dx = ev.clientX - startX;
				const dy = ev.clientY - startY;
				if (mode === "move") {
					panelBox.x = base.x + dx;
					panelBox.y = base.y + dy;
					panel.style.transform = `translate(${panelBox.x}px, ${panelBox.y}px)`;
				} else {
					panelBox.w = Math.max(480, base.w + dx);
					panelBox.h = Math.max(240, base.h + dy);
					panel.style.width = `${panelBox.w}px`;
					panel.style.height = `${panelBox.h}px`;
				}
			};
			const up = () => {
				document.removeEventListener("pointermove", move);
				document.removeEventListener("pointerup", up);
			};
			document.addEventListener("pointermove", move);
			document.addEventListener("pointerup", up);
			event.preventDefault();
		};
		const head = panel.querySelector(".ev-panel-head");
		const resize = panel.querySelector(".ev-panel-resize");
		const onHead = (event) => {
			if (event.target instanceof Element && event.target.closest("button")) return;
			drag("move")(event);
		};
		const onResize = drag("resize");
		head?.addEventListener("pointerdown", onHead);
		resize?.addEventListener("pointerdown", onResize);
		return () => {
			head?.removeEventListener("pointerdown", onHead);
			resize?.removeEventListener("pointerdown", onResize);
		};
	}, [note.id]);
	const meta = Array.isArray(note.meta) ? note.meta : [];
	const copyBody = async () => {
		try {
			await navigator.clipboard.writeText(String(note.contentText ?? ""));
		} catch {
			/* 剪贴板被拒时不影响阅读 */
		}
	};
	return html`<div class="ev-overlay kb-note-overlay">
		<article class="ev-panel" role="dialog" aria-modal="false" aria-label="笔记详情" ref=${panelRef}>
			<header class="ev-panel-head">
				<span class="ev-panel-grip" aria-hidden="true">⠿</span>
				<div class="ev-panel-tools">
					<button class="dv-tool-btn" type="button" title="复制正文" aria-label="复制正文" onClick=${() => void copyBody()}>⧉</button>
				</div>
				<div class="ev-panel-close">
					<button class="dv-tool-btn" type="button" title="关闭" aria-label="关闭详情" onClick=${onClose}>✕</button>
				</div>
			</header>
			<div class="dv-meta">
				<span class="chip"><span>类型</span><b>${KIND_LABEL[note.kind] ?? note.kind}</b></span>
				<span class="chip"><span>来源</span><b>${note.source}</b></span>
				<span class="chip"><span>会话</span><b>#${shortId(note.sessionId)}</b></span>
				<span class="chip"><span>保存</span><b>${stamp(note.createdAt)}</b></span>
				${meta.map(
					(item) => html`<span class=${`chip ${item.err ? "err" : ""}`.trim()}>
						${item.label ? html`<span>${item.label}</span>` : null}
						<b>${item.value}</b>
					</span>`,
				)}
			</div>
			<div class="dv-body" dangerouslySetInnerHTML=${{ __html: String(note.contentHtml ?? "") }} />
			<span class="ev-panel-resize" aria-hidden="true"></span>
		</article>
	</div>`;
}

function Main() {
	const s = useStore();
	const activeCollection = s.collections.find((c) => c.id === s.activeId) ?? s.collections[0] ?? null;
	const visibleNotes = useMemo(() => {
		const q = s.query.trim().toLowerCase();
		return s.notes.filter((note) => {
			if (activeCollection && note.collectionId !== activeCollection.id) return false;
			if (!q) return true;
			return [note.title, note.excerpt, note.kind].some((value) => String(value ?? "").toLowerCase().includes(q));
		});
	}, [s.notes, activeCollection, s.query]);

	const toggleSelected = (id) => {
		const next = new Set(s.selected);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		update({ selected: next });
	};

	return html`<div class="kb-main">
		<div class="kb-toolbar">
			<div>
				<h2>${activeCollection?.name ?? "知识库"}</h2>
			</div>
			${s.selected.size
				? html`<button class="kb-btn is-primary" type="button" onClick=${() => void bridgeRef?.addToChat(s.notes.filter((note) => s.selected.has(note.id)))}>
						加入对话（${s.selected.size}）
					</button>`
				: null}
		</div>
		<input class="kb-search" type="search" placeholder="搜索标题或摘要" value=${s.query} onInput=${(event) => update({ query: event.currentTarget.value })} />
		${s.openNote && !s.openNote.loading ? html`<${NotePanel} note=${s.openNote} onClose=${() => update({ openNote: null })} />` : null}
		<ul class="kb-list" role="list">
			${!s.loaded
				? html`<li class="kb-empty">加载中…</li>`
				: visibleNotes.length === 0
					? html`<li class="kb-empty">${s.query ? "没有匹配的笔记" : "这个目录还没有笔记：到轨迹详情点「保存为笔记」（会把完整内容复制进来）"}</li>`
					: visibleNotes.map(
							(note) => html`<li
								key=${note.id}
								class="kb-row"
								onContextMenu=${(event) => {
									event.preventDefault();
									update({ menu: { noteId: note.id, x: event.clientX, y: event.clientY, confirm: false } });
								}}
							>
								<input
									type="checkbox"
									class="kb-check"
									aria-label="选择笔记 ${note.title || note.eventId}"
									checked=${s.selected.has(note.id)}
									onChange=${() => toggleSelected(note.id)}
								/>
								<button class="kb-row-main" type="button" title="查看笔记内容" onClick=${() => void openNote(note.id)}>
									<span class="kb-row-title">
										<strong>${note.title || note.excerpt || note.eventId}</strong>
										<span class="kb-kind">${KIND_LABEL[note.kind] ?? note.kind}</span>
									</span>
									<p>${note.excerpt || "（无摘要）"}</p>
									<small>${note.source} · #${shortId(note.sessionId)} · ${stamp(note.createdAt)}</small>
								</button>
							</li>`,
						)}
		</ul>
	</div>`;
}

// ---------------------------------------------------------------- 挂载（两个根共用 store）

let mounted = null;

/** 收起笔记详情面板（离开知识工作区时调用）。 */
export function closeNoteDetail() {
	if (store.openNote) update({ openNote: null });
}

/** 重新拉取知识库（切到知识页、保存笔记后调用，避免列表停在旧数据）。 */
export function refreshKnowledge() {
	return load();
}

/** 挂载知识页：sideRoot＝左侧栏（目录），mainRoot＝主列（笔记列表）。 */
export function mountKnowledge(sideRoot, mainRoot, bridge) {
	bridgeRef = bridge;
	if (mounted && mounted.sideRoot === sideRoot && mounted.mainRoot === mainRoot) return mounted;
	mounted = { sideRoot, mainRoot };
	render(html`<${Sidebar} />`, sideRoot);
	render(html`<${Main} />`, mainRoot);
	return mounted;
}
