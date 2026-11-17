/**
 * knowledge.js — 知识页（preact＋htm）。
 *
 * 布局骨架照 sider-view 的 Wisebase（72px 顶栏｜216px 侧栏｜主列｜340px 详情），
 * 控件一律用本项目（dsh 风格）的 token 与元素：普通列表行、幽灵按钮、.menu/.menu-item 右键菜单。
 *
 * 笔记 = 指向轨迹事件的索引（source/session/event），界面不复制正文：
 * 点行 → 回调 app.js 切到该会话并打开详情；删除笔记/知识库只删索引链接。
 */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { h, render } from "preact";
import htm from "htm";

const html = htm.bind(h);
const KIND_LABEL = { answer: "回答", text: "过程", thinking: "思考", tool: "工具", bash: "命令", user: "提问", system: "上下文", compaction: "压缩", custom: "自定义", error: "错误" };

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

function KnowledgeApp({ bridge }) {
	const [collections, setCollections] = useState([]);
	const [notes, setNotes] = useState([]);
	const [activeId, setActiveId] = useState("inbox");
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState(() => new Set());
	const [detailId, setDetailId] = useState(null);
	const [menu, setMenu] = useState(null); // { id, x, y, confirm }
	const [renaming, setRenaming] = useState(null); // { id, name }
	const [creating, setCreating] = useState(false);
	const [draft, setDraft] = useState("");
	const [error, setError] = useState("");
	const rootRef = useRef(null);

	const load = async () => {
		try {
			const data = await api("/api/knowledge");
			setCollections(data.collections ?? []);
			setNotes(data.notes ?? []);
			setError("");
		} catch (err) {
			setError(err.message);
		}
	};

	useEffect(() => {
		void load();
	}, []);

	// 右键菜单：外点/Esc 关闭
	useEffect(() => {
		if (!menu) return undefined;
		const close = (event) => {
			if (event.target instanceof Element && event.target.closest(".kb-menu")) return;
			setMenu(null);
		};
		const key = (event) => {
			if (event.key === "Escape") setMenu(null);
		};
		document.addEventListener("pointerdown", close, true);
		document.addEventListener("keydown", key);
		return () => {
			document.removeEventListener("pointerdown", close, true);
			document.removeEventListener("keydown", key);
		};
	}, [menu]);

	const activeCollection = collections.find((c) => c.id === activeId) ?? collections[0] ?? null;
	const visibleNotes = useMemo(() => {
		const q = query.trim().toLowerCase();
		return notes.filter((note) => {
			if (activeCollection && note.collectionId !== activeCollection.id) return false;
			if (!q) return true;
			return [note.title, note.excerpt, note.kind].some((value) => String(value ?? "").toLowerCase().includes(q));
		});
	}, [notes, activeCollection, query]);
	const detail = notes.find((note) => note.id === detailId) ?? null;

	const toggleSelected = (id) => {
		const next = new Set(selected);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		setSelected(next);
	};

	const openNote = (note) => {
		bridge.openEvent(note);
	};

	const createCollection = async () => {
		const name = draft.trim();
		if (!name) return setCreating(false);
		try {
			const data = await api("/api/knowledge/collection", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name }),
			});
			setCreating(false);
			setDraft("");
			setActiveId(data.collection.id);
			await load();
		} catch (err) {
			setError(err.message);
		}
	};

	const renameCollection = async () => {
		if (!renaming) return;
		const name = renaming.name.trim();
		if (!name) return setRenaming(null);
		try {
			await api("/api/knowledge/collection", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id: renaming.id, name }),
			});
			setRenaming(null);
			await load();
		} catch (err) {
			setError(err.message);
		}
	};

	const deleteCollection = async (id) => {
		try {
			await api("/api/knowledge/collection", {
				method: "DELETE",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id }),
			});
			setMenu(null);
			if (activeId === id) setActiveId("inbox");
			await load();
		} catch (err) {
			setError(err.message);
		}
	};

	const deleteNote = async (id) => {
		try {
			await api("/api/knowledge/note", {
				method: "DELETE",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ id }),
			});
			const next = new Set(selected);
			next.delete(id);
			setSelected(next);
			if (detailId === id) setDetailId(null);
			await load();
		} catch (err) {
			setError(err.message);
		}
	};

	const addSelectedToChat = () => {
		const chosen = notes.filter((note) => selected.has(note.id));
		if (chosen.length === 0) return;
		bridge.addToChat(chosen);
	};

	return html`<div class="kb" ref=${rootRef}>
		<header class="kb-header">
			<div class="kb-brand">
				<span class="kb-mark" aria-hidden="true">◈</span>
				<h1>知识库</h1>
				<span>${notes.length} 条笔记 · ${collections.length} 个目录</span>
			</div>
			<div class="kb-actions">
				<button class="kb-btn" type="button" onClick=${() => void load()}>刷新</button>
			</div>
		</header>

		<div class="kb-body">
			<aside class="kb-side" aria-label="知识库目录">
				${collections.map(
					(collection) => html`<div
						key=${collection.id}
						class="kb-nav ${collection.id === activeCollection?.id ? "is-active" : ""}"
						onContextMenu=${(event) => {
							event.preventDefault();
							if (collection.builtin) return;
							setMenu({ id: collection.id, x: event.clientX, y: event.clientY, confirm: false });
						}}
					>
						<button class="kb-nav-main" type="button" onClick=${() => setActiveId(collection.id)}>
							<span class="kb-nav-name">${collection.name}</span>
							<span class="kb-nav-count">${collection.count}</span>
						</button>
					</div>`,
				)}
				${creating
					? html`<input
							class="kb-input kb-new-input"
							placeholder="目录名称"
							value=${draft}
							autoFocus
							onInput=${(event) => setDraft(event.currentTarget.value)}
							onKeyDown=${(event) => {
								if (event.key === "Enter") void createCollection();
								if (event.key === "Escape") {
									setCreating(false);
									setDraft("");
								}
							}}
							onBlur=${() => void createCollection()}
						/>`
					: html`<button class="kb-add" type="button" onClick=${() => setCreating(true)}>＋ 新建目录</button>`}
			</aside>

			<section class="kb-main">
				<div class="kb-toolbar">
					<div>
						<h2>${activeCollection?.name ?? "知识库"}</h2>
						<p>${activeCollection?.builtin ? "默认暂存箱：从轨迹详情「保存为笔记」会先进这里" : "按目录整理的知识笔记（只存轨迹索引，不复制正文）"}</p>
					</div>
					${selected.size
						? html`<button class="kb-btn is-primary" type="button" onClick=${addSelectedToChat}>加入对话（${selected.size}）</button>`
						: null}
				</div>
				<input
					class="kb-search"
					type="search"
					placeholder="搜索标题或摘要"
					value=${query}
					onInput=${(event) => setQuery(event.currentTarget.value)}
				/>
				${error ? html`<div class="kb-error">${error}</div>` : null}
				<ul class="kb-list" role="list">
					${visibleNotes.length === 0
						? html`<li class="kb-empty">${query ? "没有匹配的笔记" : "这个目录还没有笔记：到轨迹详情点「保存为笔记」"}</li>`
						: visibleNotes.map(
								(note) => html`<li key=${note.id} class="kb-row ${detailId === note.id ? "is-open" : ""}">
									<input
										type="checkbox"
										class="kb-check"
										aria-label="选择笔记 ${note.title || note.eventId}"
										checked=${selected.has(note.id)}
										onChange=${() => toggleSelected(note.id)}
									/>
									<button class="kb-row-main" type="button" onClick=${() => setDetailId(note.id)}>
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
			</section>

			<aside class="kb-detail" aria-label="笔记详情">
				${detail
					? html`<div class="kb-detail-body">
							<div class="kb-detail-top">
								<span class="kb-kind">${KIND_LABEL[detail.kind] ?? detail.kind}</span>
								<button class="kb-icon-btn" type="button" aria-label="关闭详情" onClick=${() => setDetailId(null)}>✕</button>
							</div>
							<h2>${detail.title || detail.excerpt || detail.eventId}</h2>
							<p class="kb-detail-excerpt">${detail.excerpt || "（无摘要）"}</p>
							<dl class="kb-kv">
								<dt>来源</dt><dd>${detail.source}</dd>
								<dt>会话</dt><dd>${shortId(detail.sessionId)}</dd>
								<dt>事件</dt><dd>${detail.eventId}</dd>
							</dl>
							<div class="kb-detail-actions">
								<button class="kb-btn is-primary" type="button" onClick=${() => openNote(detail)}>打开轨迹详情</button>
								<button class="kb-btn is-danger" type="button" onClick=${() => void deleteNote(detail.id)}>删除笔记</button>
							</div>
							<p class="kb-hint">笔记只保存指向轨迹的索引；删除只移除链接，不改动会话内容。</p>
						</div>`
					: html`<div class="kb-detail-empty">选一条笔记查看索引信息</div>`}
			</aside>
		</div>

		${menu
			? html`<div class="menu kb-menu" style=${{ left: `${menu.x}px`, top: `${menu.y}px`, position: "fixed" }} role="menu">
					${menu.confirm
						? html`<button class="menu-item" type="button" role="menuitem" onClick=${() => void deleteCollection(menu.id)}>
								<span class="menu-item-label">确认删除知识库（连同链接）</span>
							</button>`
						: html`<button class="menu-item" type="button" role="menuitem" onClick=${() => {
								const collection = collections.find((c) => c.id === menu.id);
								setMenu(null);
								setRenaming({ id: menu.id, name: collection?.name ?? "" });
							}}>
								<span class="menu-item-label">重命名知识库</span>
							</button>
							<button class="menu-item" type="button" role="menuitem" onClick=${() => setMenu({ ...menu, confirm: true })}>
								<span class="menu-item-label">删除知识库</span>
							</button>`}
				</div>`
			: null}

		${renaming
			? html`<div class="kb-rename-bar">
					<input
						class="kb-input"
						value=${renaming.name}
						autoFocus
						onInput=${(event) => setRenaming({ ...renaming, name: event.currentTarget.value })}
						onKeyDown=${(event) => {
							if (event.key === "Enter") void renameCollection();
							if (event.key === "Escape") setRenaming(null);
						}}
					/>
					<button class="kb-btn" type="button" onClick=${() => void renameCollection()}>保存</button>
					<button class="kb-btn" type="button" onClick=${() => setRenaming(null)}>取消</button>
				</div>`
			: null}
	</div>`;
}

let mounted = null;

/** 挂载知识页（只挂一次；重复调用复用同一 root，切工作区不重建）。 */
export function mountKnowledge(root, bridge) {
	if (mounted && mounted.root === root) {
		mounted.bridge = bridge;
		return mounted;
	}
	mounted = { root, bridge };
	render(html`<${KnowledgeApp} bridge=${bridge} />`, root);
	return mounted;
}

/** 重新挂载（bridge 变了需要更新闭包时用）。 */
export function remountKnowledge(root, bridge) {
	render(null, root);
	mounted = null;
	return mountKnowledge(root, bridge);
}
