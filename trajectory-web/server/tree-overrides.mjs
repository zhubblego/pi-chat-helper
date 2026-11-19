/**
 * tree-overrides.mjs — 主题树人工修正的覆盖层（纯函数）。
 *
 * 底稿（conv_tree / conv_tree_node）永远保持「算法当前结果」；人工调整存成覆盖，
 * 读取时合成 effective = applyTreeOverrides(base, overrides)。空覆盖必须与底稿完全一致。
 */

const MANUAL_KINDS = new Set(["chain", "branch"]);

/** 显式「挂成根」的哨兵值：DB 里 NULL 表示「跟随底稿」，二者必须区分。 */
export const ROOT_PARENT = "__root__";

function hasOwn(object, key) {
	return Object.prototype.hasOwnProperty.call(object, key);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value.length > 0;
}

/** 底稿节点索引：key → { node, treeId }；key 不唯一时以先出现者为准。 */
function indexBase(base) {
	const nodes = new Map();
	const trees = Array.isArray(base?.trees) ? base.trees : [];
	for (const tree of trees) {
		for (const node of Array.isArray(tree?.nodes) ? tree.nodes : []) {
			if (!isNonEmptyString(node?.key) || nodes.has(node.key)) continue;
			nodes.set(node.key, { node, treeId: String(tree?.id ?? "") });
		}
	}
	return nodes;
}

/**
 * 校验一条节点覆盖是否可应用到底稿（不检查环：父节点必须更早，等于天然禁止环）。
 * @returns {{ok:true}|{ok:false,reason:string}}
 */
export function validateNodeOverride(base, patch) {
	const index = indexBase(base);
	const key = patch?.key;
	if (!isNonEmptyString(key)) return { ok: false, reason: "missing-key" };
	const entry = index.get(key);
	if (!entry) return { ok: false, reason: "missing-node" };
	if (hasOwn(patch, "parentKey") && patch.parentKey != null) {
		if (typeof patch.parentKey !== "string" || !patch.parentKey) return { ok: false, reason: "bad-parent" };
		if (patch.parentKey === key) return { ok: false, reason: "self-parent" };
		const parent = index.get(patch.parentKey);
		if (!parent) return { ok: false, reason: "missing-parent" };
		if (!(Number(parent.node.qIndex) < Number(entry.node.qIndex))) return { ok: false, reason: "parent-not-earlier" };
	}
	if (hasOwn(patch, "kind") && patch.kind != null && !MANUAL_KINDS.has(patch.kind)) {
		return { ok: false, reason: "bad-kind" };
	}
	if (hasOwn(patch, "treeId") && patch.treeId != null && (typeof patch.treeId !== "string" || !patch.treeId.trim())) {
		return { ok: false, reason: "bad-tree" };
	}
	if (hasOwn(patch, "active") && typeof patch.active !== "boolean") return { ok: false, reason: "bad-active" };
	if (hasOwn(patch, "hideSubtree") && typeof patch.hideSubtree !== "boolean") return { ok: false, reason: "bad-hide-subtree" };
	return { ok: true };
}

/**
 * 合成底稿与覆盖层。
 *
 * @param {object} base  { trees:[{id,title,rootKey,orderIndex,nodes:[…]}], version?, model?, updatedAt? }
 * @param {object} overrides { nodes:[{key,treeId?,parentKey?,kind?,active?}], meta:[{treeId,title?,hidden?,manual?}] }
 * @returns {object} 与 base 同形，另加 staleOverrides:[{key,reason}]
 */
export function applyTreeOverrides(base, overrides = {}) {
	const treesIn = Array.isArray(base?.trees) ? base.trees : [];
	const nodeOverrides = (Array.isArray(overrides?.nodes) ? overrides.nodes : []).filter((item) => item && isNonEmptyString(item.key));
	const metaOverrides = (Array.isArray(overrides?.meta) ? overrides.meta : []).filter((item) => item && isNonEmptyString(item.treeId));
	const stale = [];
	const staleSeen = new Set();
	const markStale = (key, reason) => {
		const id = `${key}\u0000${reason}`;
		if (staleSeen.has(id)) return;
		staleSeen.add(id);
		stale.push({ key, reason });
	};

	if (!nodeOverrides.length && !metaOverrides.length) {
		return { ...base, trees: treesIn, staleOverrides: stale, excluded: [] };
	}

	const virtual = new Map();
	const baseParent = new Map();
	const baseTreeOf = new Map();
	const baseTreeIds = new Set();
	for (const tree of treesIn) {
		const treeId = String(tree?.id ?? "");
		if (treeId) baseTreeIds.add(treeId);
		for (const node of Array.isArray(tree?.nodes) ? tree.nodes : []) {
			if (!isNonEmptyString(node?.key)) continue;
			virtual.set(node.key, {
				key: node.key,
				parent: node.parent ?? null,
				qIndex: Number(node.qIndex) || 0,
				kind: node.kind ?? "chain",
				label: node.label ?? "",
				score: Number(node.score) || 0,
				treeId,
				manual: false,
			});
			baseParent.set(node.key, node.parent ?? null);
			baseTreeOf.set(node.key, treeId);
		}
	}

	const overrideByKey = new Map();
	for (const item of nodeOverrides) {
		if (!virtual.has(item.key)) {
			markStale(item.key, "missing-node");
			continue;
		}
		overrideByKey.set(item.key, item);
	}

	const ordered = [...virtual.values()].sort((a, b) => a.qIndex - b.qIndex || String(a.key).localeCompare(String(b.key)));
	for (const node of ordered) {
		const override = overrideByKey.get(node.key) ?? null;
		let parent = override && hasOwn(override, "parentKey") ? (override.parentKey === ROOT_PARENT ? null : override.parentKey) : node.parent;
		if (parent != null) {
			const parentNode = virtual.get(parent);
			const valid = parentNode && parentNode !== node && parentNode.qIndex < node.qIndex;
			if (!valid) {
				if (override && hasOwn(override, "parentKey")) {
					markStale(node.key, parentNode ? "parent-not-earlier" : "missing-parent");
				}
				parent = baseParent.get(node.key) ?? null;
				const baseNode = parent != null ? virtual.get(parent) : null;
				if (!baseNode || baseNode === node || !(baseNode.qIndex < node.qIndex)) parent = null;
			}
		}

		let treeId = override && isNonEmptyString(override.treeId) ? override.treeId : "";
		if (!treeId) treeId = parent != null ? virtual.get(parent).treeId : baseTreeOf.get(node.key) ?? "";
		if (parent != null && virtual.get(parent).treeId !== treeId) parent = null;

		let kind = node.kind;
		let manual = false;
		if (override && override.kind != null) {
			if (MANUAL_KINDS.has(override.kind)) {
				kind = override.kind;
				manual = true;
			} else {
				markStale(node.key, "bad-kind");
			}
		}
		if (override && (isNonEmptyString(override.treeId) || hasOwn(override, "parentKey") || override.kind != null || override.active === false)) {
			manual = true;
		}
		node.parent = parent;
		node.treeId = treeId;
		node.kind = kind;
		node.manual = manual;
	}

	// active=false：hideSubtree=true 连后代一起移出；否则只移出这一轮，
	// 它的子节点上挂到最近的未移除祖先（或成为根），避免误伤后面的讨论。
	const childMap = new Map();
	for (const node of virtual.values()) {
		if (!node.parent || !virtual.has(node.parent)) continue;
		if (!childMap.has(node.parent)) childMap.set(node.parent, []);
		childMap.get(node.parent).push(node.key);
	}
	const subtreeKeys = (key) => {
		const keys = [];
		const stack = [key];
		while (stack.length) {
			const current = stack.pop();
			keys.push(current);
			for (const child of childMap.get(current) ?? []) stack.push(child);
		}
		return keys;
	};
	const removed = new Set();
	for (const [key, override] of overrideByKey) {
		if (override.active !== false) continue;
		if (override.hideSubtree) for (const item of subtreeKeys(key)) removed.add(item);
		else removed.add(key);
	}
	for (const node of virtual.values()) {
		if (removed.has(node.key)) continue;
		let parent = node.parent;
		const seen = new Set();
		while (parent && removed.has(parent) && !seen.has(parent)) {
			seen.add(parent);
			parent = virtual.get(parent)?.parent ?? null;
		}
		if (parent && virtual.get(parent).treeId !== node.treeId) parent = null;
		node.parent = parent;
	}

	const metaByTree = new Map();
	for (const item of metaOverrides) {
		if (!baseTreeIds.has(item.treeId)) {
			// 人工新建的树由节点覆盖产生；meta 只对它做标题/隐藏
			const exists = [...virtual.values()].some((node) => !removed.has(node.key) && node.treeId === item.treeId);
			if (!exists) {
				markStale(item.treeId, "missing-tree");
				continue;
			}
		}
		metaByTree.set(item.treeId, item);
	}

	const groups = new Map();
	for (const node of virtual.values()) {
		if (removed.has(node.key)) continue;
		if (!node.treeId) continue;
		if (!groups.has(node.treeId)) groups.set(node.treeId, []);
		groups.get(node.treeId).push(node);
	}

	const output = [];
	const emitted = new Set();
	const emit = (treeId) => {
		if (emitted.has(treeId)) return;
		const nodes = (groups.get(treeId) ?? []).slice().sort((a, b) => a.qIndex - b.qIndex || String(a.key).localeCompare(String(b.key)));
		if (!nodes.length) return;
		const baseTree = treesIn.find((tree) => tree?.id === treeId) ?? null;
		const meta = metaByTree.get(treeId) ?? null;
		if (meta?.hidden) {
			emitted.add(treeId);
			return;
		}
		const root = nodes.find((node) => node.parent == null) ?? nodes[0];
		const title = meta && typeof meta.title === "string" && meta.title.trim() ? meta.title.trim().slice(0, 120) : baseTree?.title ?? root.label ?? "";
		const tree = {
			id: treeId,
			title,
			rootKey: root.key,
			orderIndex: baseTree ? baseTree.orderIndex : output.length,
			nodes: nodes.map((node) => {
				const item = { key: node.key, parent: node.parent ?? null, qIndex: node.qIndex, kind: node.kind, label: node.label, score: node.score };
				if (node.manual) item.manual = true;
				return item;
			}),
		};
		if ((meta && meta.manual) || !baseTree) tree.manual = true;
		output.push(tree);
		emitted.add(treeId);
	};

	// 先按底稿顺序，再按新树首次出现的轮次顺序
	for (const tree of treesIn) emit(String(tree?.id ?? ""));
	const extra = [...virtual.values()].filter((node) => !removed.has(node.key) && !emitted.has(node.treeId)).sort((a, b) => a.qIndex - b.qIndex);
	for (const node of extra) emit(node.treeId);

	const excluded = [];
	for (const [key, override] of overrideByKey) {
		if (override.active !== false) continue;
		const node = virtual.get(key);
		if (!node) continue;
		const tree = output.find((item) => item.id === node.treeId) ?? treesIn.find((item) => item.id === node.treeId) ?? null;
		const members = (override.hideSubtree ? subtreeKeys(key) : [key])
			.map((memberKey) => virtual.get(memberKey))
			.filter(Boolean)
			.map((member) => ({ key: member.key, qIndex: member.qIndex, label: member.label }))
			.sort((a, b) => a.qIndex - b.qIndex || String(a.key).localeCompare(String(b.key)));
		excluded.push({
			key,
			qIndex: node.qIndex,
			label: node.label,
			treeId: node.treeId,
			treeTitle: tree?.title ?? "",
			subtree: override.hideSubtree === true,
			count: members.length,
			members,
			manual: true,
		});
	}
	excluded.sort((a, b) => a.qIndex - b.qIndex || String(a.key).localeCompare(String(b.key)));

	return { ...base, trees: output, staleOverrides: stale, excluded };
}
