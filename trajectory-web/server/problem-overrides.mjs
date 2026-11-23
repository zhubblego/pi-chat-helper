/**
 * problem-overrides.mjs — 问题树人工覆盖层（纯函数，无 IO）。
 *
 * 底稿（topic_tree.tree_json）始终保持模型最新结果；人工修正单独存在
 * topic_tree_override.payload_json，读取时经 applyProblemOverrides() 合成。
 * 空覆盖恒等于底稿，重拆保留人工意图，随时一键恢复自动。
 */
import { buildHierarchicalTrees } from "./problem-tree.mjs";

/** 显式将子问题提为根问题的哨兵值（null / undefined 表示跟随底稿）。 */
export const ROOT_PARENT = "__root__";

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value.trim().length > 0;
}

export function emptyProblemOverrides() {
	return { rounds: {}, issues: {} };
}

export function normalizeOverridesPayload(raw) {
	const out = emptyProblemOverrides();
	if (!isPlainObject(raw)) return out;
	if (isPlainObject(raw.rounds)) {
		for (const [key, item] of Object.entries(raw.rounds)) {
			if (!isNonEmptyString(key) || !isPlainObject(item)) continue;
			const clean = {};
			if (isNonEmptyString(item.issueId)) clean.issueId = item.issueId.trim().slice(0, 64);
			if (item.excluded === true) clean.excluded = true;
			if (Object.keys(clean).length) out.rounds[key] = clean;
		}
	}
	if (isPlainObject(raw.issues)) {
		for (const [id, item] of Object.entries(raw.issues)) {
			if (!isNonEmptyString(id) || !isPlainObject(item)) continue;
			const clean = {};
			if (isNonEmptyString(item.title)) clean.title = item.title.trim().slice(0, 80);
			if (typeof item.goal === "string" && item.goal.trim()) clean.goal = item.goal.trim().slice(0, 160);
			if (item.parentId === ROOT_PARENT || isNonEmptyString(item.parentId)) {
				clean.parentId = String(item.parentId).trim().slice(0, 64);
			}
			if (isNonEmptyString(item.mergedInto)) clean.mergedInto = item.mergedInto.trim().slice(0, 64);
			if (item.manual === true) clean.manual = true;
			if (item.hidden === true) clean.hidden = true;
			if (Object.keys(clean).length) out.issues[id] = clean;
		}
	}
	return out;
}

function resolveMerge(issuesMap, id) {
	let cur = id;
	const seen = new Set();
	while (cur) {
		if (seen.has(cur)) return null;
		seen.add(cur);
		const item = issuesMap.get(cur);
		if (!item) return null;
		if (!item.mergedInto) return item.id;
		cur = item.mergedInto;
	}
	return null;
}

function isDescendant(issuesMap, ancestorId, targetId) {
	let cur = targetId;
	const seen = new Set();
	while (cur) {
		if (cur === ancestorId) return true;
		if (seen.has(cur)) return false;
		seen.add(cur);
		const item = issuesMap.get(cur);
		cur = item?.parentId ? resolveMerge(issuesMap, item.parentId) : null;
	}
	return false;
}

/**
 * 校验轮次级人工覆盖 patch。
 * @param {{issues:object[], rounds:object[]}} effectiveFlat 当前合成后的平铺树（含底稿与已有人工问题）
 * @param {object} patch { key, issueId?, excluded?, newIssue?:{ title, goal?, parentId? } }
 */
export function validateRoundOverride(effectiveFlat, patch) {
	if (!isPlainObject(patch) || !isNonEmptyString(patch.key)) return { ok: false, reason: "missing-key" };
	const rounds = Array.isArray(effectiveFlat?.rounds) ? effectiveFlat.rounds : [];
	const issues = Array.isArray(effectiveFlat?.issues) ? effectiveFlat.issues : [];
	const roundExists = rounds.some((r) => r.key === patch.key);
	if (!roundExists) return { ok: false, reason: "missing-round" };

	const issueIds = new Set(issues.map((i) => i.id));
	if (patch.issueId !== undefined && patch.issueId !== null) {
		if (!isNonEmptyString(patch.issueId) || !issueIds.has(patch.issueId)) {
			return { ok: false, reason: "missing-issue" };
		}
	}
	if (patch.excluded !== undefined && typeof patch.excluded !== "boolean") {
		return { ok: false, reason: "bad-excluded" };
	}
	if (patch.newIssue !== undefined) {
		if (!isPlainObject(patch.newIssue) || !isNonEmptyString(patch.newIssue.title)) {
			return { ok: false, reason: "bad-new-issue" };
		}
		const pid = patch.newIssue.parentId;
		if (pid !== undefined && pid !== null && pid !== "" && (!isNonEmptyString(pid) || !issueIds.has(pid))) {
			return { ok: false, reason: "missing-parent-issue" };
		}
	}
	return { ok: true };
}

/**
 * 校验问题级人工覆盖 patch（防自环、防父子环、防合并进后代）。
 * @param {{issues:object[], rounds:object[]}} effectiveFlat
 * @param {object} patch { issueId, title?, goal?, parentId?, mergedInto?, hidden? }
 */
export function validateIssueOverride(effectiveFlat, patch) {
	if (!isPlainObject(patch) || !isNonEmptyString(patch.issueId)) return { ok: false, reason: "missing-issue-id" };
	const issues = Array.isArray(effectiveFlat?.issues) ? effectiveFlat.issues : [];
	const map = new Map(issues.map((item) => [item.id, { ...item }]));
	const target = map.get(patch.issueId);
	if (!target) return { ok: false, reason: "missing-issue" };

	if (patch.title !== undefined && patch.title !== null && (typeof patch.title !== "string" || !patch.title.trim())) {
		return { ok: false, reason: "bad-title" };
	}
	if (patch.goal !== undefined && patch.goal !== null && typeof patch.goal !== "string") {
		return { ok: false, reason: "bad-goal" };
	}
	if (patch.hidden !== undefined && typeof patch.hidden !== "boolean") {
		return { ok: false, reason: "bad-hidden" };
	}
	if (patch.parentId !== undefined && patch.parentId !== null && patch.parentId !== ROOT_PARENT) {
		if (!isNonEmptyString(patch.parentId) || !map.has(patch.parentId)) {
			return { ok: false, reason: "missing-parent-issue" };
		}
		if (patch.parentId === patch.issueId || isDescendant(map, patch.issueId, patch.parentId)) {
			return { ok: false, reason: "cycle" };
		}
	}
	if (patch.mergedInto !== undefined && patch.mergedInto !== null) {
		if (!isNonEmptyString(patch.mergedInto) || !map.has(patch.mergedInto)) {
			return { ok: false, reason: "missing-merge-target" };
		}
		if (patch.mergedInto === patch.issueId || isDescendant(map, patch.issueId, patch.mergedInto)) {
			return { ok: false, reason: "merge-cycle" };
		}
	}
	return { ok: true };
}

/**
 * 合成底稿与人工覆盖层，直接输出前端主题视图需要的 trees[]、excluded[]、staleOverrides[] 以及平铺 flat（供增量拆分复用）。
 * @param {{issues?:object[], rounds?:object[], version?:string|null, model?:string|null, batchSize?:number|null, stats?:object|null, updatedAt?:string|null}} base
 * @param {{rounds?:Record<string,object>, issues?:Record<string,object>}} [overridesInput]
 */
export function applyProblemOverrides(base, overridesInput = emptyProblemOverrides()) {
	const overrides = normalizeOverridesPayload(overridesInput);
	const baseIssues = Array.isArray(base?.issues) ? base.issues : [];
	const baseRounds = Array.isArray(base?.rounds) ? base.rounds : [];
	const staleOverrides = [];
	const staleSeen = new Set();
	const markStale = (key, reason) => {
		const id = `${key}\u0000${reason}`;
		if (staleSeen.has(id)) return;
		staleSeen.add(id);
		staleOverrides.push({ key, reason });
	};

	const roundOverrideKeys = Object.keys(overrides.rounds);
	const issueOverrideKeys = Object.keys(overrides.issues);
	const overrideCount = { rounds: roundOverrideKeys.length, issues: issueOverrideKeys.length };

	if (!baseIssues.length && !baseRounds.length) {
		return {
			version: base?.version ?? null,
			model: base?.model ?? null,
			batchSize: base?.batchSize ?? null,
			stats: base?.stats ?? null,
			updatedAt: base?.updatedAt ?? null,
			trees: [],
			flat: { issues: [], rounds: [] },
			allRounds: [],
			staleOverrides,
			excluded: [],
			overrideCount,
		};
	}

	// 1. 构造工作问题表：先放底稿，再补人工新建问题（manual: true）
	const issueMap = new Map();
	for (const item of baseIssues) {
		if (!item?.id) continue;
		issueMap.set(item.id, {
			id: item.id,
			parentId: item.parentId ?? null,
			mergedInto: null,
			title: item.title ?? item.id,
			goal: item.goal ?? "",
			manual: false,
			hidden: false,
		});
	}
	for (const [id, ov] of Object.entries(overrides.issues)) {
		if (ov.manual && !issueMap.has(id)) {
			issueMap.set(id, {
				id,
				parentId: ov.parentId === ROOT_PARENT ? null : ov.parentId ?? null,
				mergedInto: null,
				title: ov.title ?? id,
				goal: ov.goal ?? "",
				manual: true,
				hidden: Boolean(ov.hidden),
			});
		}
	}

	// 2. 应用问题级覆盖（标题、目标、隐藏、改父、合并）
	for (const [id, ov] of Object.entries(overrides.issues)) {
		const item = issueMap.get(id);
		if (!item) {
			markStale(id, "missing-issue");
			continue;
		}
		if (ov.title) {
			item.title = ov.title;
			item.manual = true;
		}
		if (ov.goal !== undefined) {
			item.goal = ov.goal;
			item.manual = true;
		}
		if (ov.hidden) {
			item.hidden = true;
			item.manual = true;
		}
	}

	// 改父与合并分两步做防环检查
	for (const [id, ov] of Object.entries(overrides.issues)) {
		const item = issueMap.get(id);
		if (!item || ov.parentId === undefined) continue;
		if (ov.parentId === ROOT_PARENT) {
			item.parentId = null;
			item.manual = true;
			continue;
		}
		if (!issueMap.has(ov.parentId)) {
			markStale(id, "missing-parent-issue");
			continue;
		}
		if (ov.parentId === id || isDescendant(issueMap, id, ov.parentId)) {
			markStale(id, "cycle");
			continue;
		}
		item.parentId = ov.parentId;
		item.manual = true;
	}

	for (const [id, ov] of Object.entries(overrides.issues)) {
		const item = issueMap.get(id);
		if (!item || !ov.mergedInto) continue;
		const target = resolveMerge(issueMap, ov.mergedInto);
		if (!target) {
			markStale(id, "missing-merge-target");
			continue;
		}
		if (target === id || isDescendant(issueMap, id, target)) {
			markStale(id, "merge-cycle");
			continue;
		}
		item.mergedInto = target;
		item.parentId = null;
		item.manual = true;
		for (const child of issueMap.values()) {
			if (!child.mergedInto && child.id !== target && child.parentId === id) {
				child.parentId = target;
			}
		}
	}

	// 清理断裂父引用，标记被隐藏子树
	for (const item of issueMap.values()) {
		if (item.mergedInto) continue;
		if (item.parentId) {
			const pid = resolveMerge(issueMap, item.parentId);
			item.parentId = pid && pid !== item.id ? pid : null;
		}
	}
	const isIssueHidden = (issueId) => {
		let cur = resolveMerge(issueMap, issueId);
		const seen = new Set();
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const item = issueMap.get(cur);
			if (!item) return false;
			if (item.hidden) return true;
			cur = item.parentId;
		}
		return false;
	};

	// 3. 应用轮次级覆盖（改归属、移出）
	const baseRoundMap = new Map(baseRounds.map((r) => [r.key, r]));
	for (const key of Object.keys(overrides.rounds)) {
		if (!baseRoundMap.has(key)) markStale(key, "missing-round");
	}

	const visibleRounds = [];
	const allRounds = [];
	const excluded = [];
	const hiddenIssueBuckets = new Map();

	for (const baseRound of baseRounds) {
		const ov = overrides.rounds[baseRound.key] ?? null;
		let issueId = resolveMerge(issueMap, baseRound.issueId) ?? baseRound.issueId;
		let manual = false;
		let uncertain = Boolean(baseRound.uncertain);

		if (ov?.issueId) {
			const resolved = resolveMerge(issueMap, ov.issueId);
			if (resolved && issueMap.has(resolved)) {
				issueId = resolved;
				manual = true;
				// 人工确认归属后不再标待确认
				uncertain = false;
			} else {
				markStale(baseRound.key, "missing-issue");
			}
		}

		const roundObj = {
			key: baseRound.key,
			qIndex: baseRound.qIndex,
			issueId,
			label: baseRound.label ?? "",
			uncertain,
			reason: uncertain ? baseRound.reason ?? "" : "",
			...(manual ? { manual: true } : {}),
		};
		allRounds.push(roundObj);

		if (ov?.excluded) {
			const issue = issueMap.get(issueId);
			excluded.push({
				key: baseRound.key,
				qIndex: baseRound.qIndex,
				label: baseRound.label ?? "",
				issueId,
				issueTitle: issue?.title ?? "",
				subtree: false,
				count: 1,
				members: [{ key: baseRound.key, qIndex: baseRound.qIndex, label: baseRound.label ?? "" }],
				manual: true,
			});
			continue;
		}

		if (isIssueHidden(issueId)) {
			// 找到最顶层被直接标记 hidden=true 的祖先问题，按子问题归组展示在「已移出」页
			let hiddenRoot = issueId;
			let cur = issueId;
			const seen = new Set();
			while (cur && !seen.has(cur)) {
				seen.add(cur);
				const item = issueMap.get(cur);
				if (item?.hidden) hiddenRoot = cur;
				cur = item?.parentId ?? null;
			}
			if (!hiddenIssueBuckets.has(hiddenRoot)) hiddenIssueBuckets.set(hiddenRoot, []);
			hiddenIssueBuckets.get(hiddenRoot).push(roundObj);
			continue;
		}

		visibleRounds.push(roundObj);
	}

	// 把被隐藏整个问题的轮次也归入 excluded（按首轮聚合，点击恢复即恢复该问题）
	for (const [hiddenIssueId, members] of hiddenIssueBuckets) {
		members.sort((a, b) => a.qIndex - b.qIndex);
		const first = members[0];
		const issue = issueMap.get(hiddenIssueId);
		excluded.push({
			key: first.key,
			qIndex: first.qIndex,
			label: first.label,
			issueId: hiddenIssueId,
			issueTitle: issue?.title ?? hiddenIssueId,
			hiddenIssueId,
			subtree: true,
			count: members.length,
			members: members.map((m) => ({ key: m.key, qIndex: m.qIndex, label: m.label })),
			manual: true,
		});
	}
	excluded.sort((a, b) => a.qIndex - b.qIndex || a.key.localeCompare(b.key));

	const activeIssues = [...issueMap.values()]
		.filter((item) => !item.mergedInto && !isIssueHidden(item.id))
		.map((item) => ({
			id: item.id,
			parentId: item.parentId && !isIssueHidden(item.parentId) ? item.parentId : null,
			title: item.title,
			goal: item.goal,
			...(item.manual ? { manual: true } : {}),
		}));

	const flat = { issues: activeIssues, rounds: visibleRounds };
	const trees = buildHierarchicalTrees(flat);

	return {
		version: base?.version ?? null,
		model: base?.model ?? null,
		batchSize: base?.batchSize ?? null,
		stats: base?.stats ?? null,
		updatedAt: base?.updatedAt ?? null,
		trees,
		flat,
		allRounds,
		staleOverrides,
		excluded,
		overrideCount,
	};
}
