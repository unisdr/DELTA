export interface DivisionTreeNode {
	id: string;
	parentId: string | null;
	name: string;
	children: DivisionTreeNode[];
	has_children: boolean;
	hiddenData: Record<string, string>;
	path: string;
	ids: string;
}

/** One shared request per URL, cleared on failure; keyed by URL since it carries the language. */
const treePromises = new Map<string, Promise<readonly DivisionTreeNode[]>>();
const resolvedTrees = new Map<string, readonly DivisionTreeNode[]>();
const treeListeners = new Set<() => void>();

/** Notifies when any tree resolves, so readers that errored or waited pick it up. */
export function subscribeDivisionTree(listener: () => void): () => void {
	treeListeners.add(listener);
	return () => {
		treeListeners.delete(listener);
	};
}

/** The tree for `url` if a fetch already resolved, so a new reader can skip a loading frame. */
export function cachedDivisionTree(
	url: string,
): readonly DivisionTreeNode[] | null {
	return resolvedTrees.get(url) ?? null;
}

/** `url` is the caller's own lang-prefixed path, e.g. "/en/api/division/tree". */
export function fetchDivisionTree(
	url: string,
): Promise<readonly DivisionTreeNode[]> {
	const cached = treePromises.get(url);
	if (cached) {
		return cached;
	}
	const promise = fetch(url, { method: "GET" })
		.then((response) => {
			if (!response.ok) {
				throw new Error("Failed to load division tree");
			}
			return response.json();
		})
		.then((tree: readonly DivisionTreeNode[]) => {
			resolvedTrees.set(url, tree);
			treeListeners.forEach((listener) => listener());
			return tree;
		})
		.catch((err) => {
			treePromises.delete(url);
			throw err;
		});
	treePromises.set(url, promise);
	return promise;
}

export function findNode(
	nodes: readonly DivisionTreeNode[],
	id: string,
): DivisionTreeNode | null {
	for (const node of nodes) {
		if (node.id === id) {
			return node;
		}
		const found = findNode(node.children, id);
		if (found) {
			return found;
		}
	}
	return null;
}

/** Ids of nodes that have children -- the ones Expand All/Collapse All act on. */
export function collectParentIds(nodes: readonly DivisionTreeNode[]): string[] {
	return nodes.flatMap((node) =>
		node.children.length > 0
			? [node.id, ...collectParentIds(node.children)]
			: [],
	);
}

/** Case-insensitive name match; keeps each match's ancestors so its path stays visible. */
export function filterDivisionTree(
	nodes: readonly DivisionTreeNode[],
	query: string,
): DivisionTreeNode[] {
	const needle = query.trim().toLowerCase();
	if (needle === "") {
		return [...nodes];
	}
	return nodes.flatMap((node) => {
		const children = filterDivisionTree(node.children, needle);
		return node.name.toLowerCase().includes(needle) || children.length > 0
			? [{ ...node, children }]
			: [];
	});
}

export type DivisionCheckState = "unchecked" | "indeterminate" | "checked";

function collectLeafIds(node: DivisionTreeNode): string[] {
	if (node.children.length === 0) {
		return [node.id];
	}
	return node.children.flatMap(collectLeafIds);
}

function buildNodeIndex(
	nodes: readonly DivisionTreeNode[],
): Map<string, DivisionTreeNode> {
	const index = new Map<string, DivisionTreeNode>();
	const visit = (list: readonly DivisionTreeNode[]) => {
		for (const node of list) {
			index.set(node.id, node);
			if (node.children.length > 0) {
				visit(node.children);
			}
		}
	};
	visit(nodes);
	return index;
}

function computeStatesFromLeaves(
	nodes: readonly DivisionTreeNode[],
	checkedLeaves: ReadonlySet<string>,
): Map<string, DivisionCheckState> {
	const states = new Map<string, DivisionCheckState>();
	const visit = (node: DivisionTreeNode): DivisionCheckState => {
		if (node.children.length === 0) {
			const state: DivisionCheckState = checkedLeaves.has(node.id)
				? "checked"
				: "unchecked";
			states.set(node.id, state);
			return state;
		}
		const childStates = node.children.map(visit);
		const allChecked = childStates.every((s) => s === "checked");
		const allUnchecked = childStates.every((s) => s === "unchecked");
		const state: DivisionCheckState = allChecked
			? "checked"
			: allUnchecked
				? "unchecked"
				: "indeterminate";
		states.set(node.id, state);
		return state;
	};
	for (const node of nodes) {
		visit(node);
	}
	return states;
}

function collectTopCheckedIds(
	nodes: readonly DivisionTreeNode[],
	checkStates: ReadonlyMap<string, DivisionCheckState>,
): string[] {
	const result: string[] = [];
	const visit = (list: readonly DivisionTreeNode[]) => {
		for (const node of list) {
			const state = checkStates.get(node.id) ?? "unchecked";
			if (state === "checked") {
				result.push(node.id);
			} else if (state === "indeterminate") {
				visit(node.children);
			}
		}
	};
	visit(nodes);
	return result;
}

function splitSelectionByTree(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
): { checkedLeaves: Set<string>; unknownIds: string[] } {
	const nodeById = buildNodeIndex(nodes);
	const checkedLeaves = new Set<string>();
	const unknownIds: string[] = [];
	const seenUnknown = new Set<string>();

	for (const id of selectedIds) {
		const node = nodeById.get(id);
		if (!node) {
			if (!seenUnknown.has(id)) {
				seenUnknown.add(id);
				unknownIds.push(id);
			}
			continue;
		}
		for (const leafId of collectLeafIds(node)) {
			checkedLeaves.add(leafId);
		}
	}

	return { checkedLeaves, unknownIds };
}

function orderCanonicalIds(
	nodes: readonly DivisionTreeNode[],
	previousSelectedIds: readonly string[],
	checkStates: ReadonlyMap<string, DivisionCheckState>,
	unknownIds: readonly string[],
): string[] {
	const topCheckedIds = collectTopCheckedIds(nodes, checkStates);
	const canonicalSet = new Set<string>([...topCheckedIds, ...unknownIds]);
	const ordered: string[] = [];
	const seen = new Set<string>();

	for (const id of previousSelectedIds) {
		if (canonicalSet.has(id) && !seen.has(id)) {
			seen.add(id);
			ordered.push(id);
		}
	}
	for (const id of topCheckedIds) {
		if (!seen.has(id)) {
			seen.add(id);
			ordered.push(id);
		}
	}
	for (const id of unknownIds) {
		if (!seen.has(id)) {
			seen.add(id);
			ordered.push(id);
		}
	}

	return ordered;
}

/** Derives both full-tree check states and canonical highest-fully-checked IDs in one pass. */
export function deriveDivisionSelection(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
): {
	checkStates: ReadonlyMap<string, DivisionCheckState>;
	canonicalSelected: string[];
} {
	if (nodes.length === 0) {
		return {
			checkStates: new Map(),
			canonicalSelected: [...new Set(selectedIds)],
		};
	}
	const { checkedLeaves, unknownIds } = splitSelectionByTree(
		nodes,
		selectedIds,
	);
	const checkStates = computeStatesFromLeaves(nodes, checkedLeaves);
	return {
		checkStates,
		canonicalSelected: orderCanonicalIds(
			nodes,
			selectedIds,
			checkStates,
			unknownIds,
		),
	};
}

/** Post-order tri-state derivation against the full tree (never a filtered subset). */
export function computeDivisionCheckStates(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
): ReadonlyMap<string, DivisionCheckState> {
	return deriveDivisionSelection(nodes, selectedIds).checkStates;
}

/** Normalizes selection to highest fully checked nodes plus unknown IDs, keeping pick order. */
export function canonicalizeDivisionSelection(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
): string[] {
	return deriveDivisionSelection(nodes, selectedIds).canonicalSelected;
}

/** Clicking a partially checked parent completes its subtree instead of clearing it, so every
 * non-checked state promotes to checked while checked clears the subtree. */
export function toggleDivisionNode(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
	nodeId: string,
): string[] {
	const target = findNode(nodes, nodeId);
	if (!target) {
		return [...selectedIds];
	}
	const { checkedLeaves, unknownIds } = splitSelectionByTree(
		nodes,
		selectedIds,
	);
	const currentStates = computeStatesFromLeaves(nodes, checkedLeaves);
	const targetLeaves = collectLeafIds(target);

	if (currentStates.get(nodeId) === "checked") {
		for (const leafId of targetLeaves) {
			checkedLeaves.delete(leafId);
		}
	} else {
		for (const leafId of targetLeaves) {
			checkedLeaves.add(leafId);
		}
	}

	const nextStates = computeStatesFromLeaves(nodes, checkedLeaves);
	return orderCanonicalIds(nodes, selectedIds, nextStates, unknownIds);
}

/** Applies a single- or multi-key selection delta (e.g. Shift+Click range or Select All) in one
 * pass so batching a parent and its child never cancels out. */
export function applyDivisionSelectionDelta(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
	addedIds: readonly string[],
	removedIds: readonly string[],
): string[] {
	if (addedIds.length === 1 && removedIds.length === 0) {
		return toggleDivisionNode(nodes, selectedIds, addedIds[0]);
	}
	if (removedIds.length === 1 && addedIds.length === 0) {
		return toggleDivisionNode(nodes, selectedIds, removedIds[0]);
	}
	if (addedIds.length === 0 && removedIds.length === 0) {
		return [...selectedIds];
	}

	const nodeById = buildNodeIndex(nodes);
	const { checkedLeaves, unknownIds } = splitSelectionByTree(
		nodes,
		selectedIds,
	);

	for (const id of removedIds) {
		const target = nodeById.get(id);
		if (target) {
			for (const leafId of collectLeafIds(target)) {
				checkedLeaves.delete(leafId);
			}
		}
	}
	for (const id of addedIds) {
		const target = nodeById.get(id);
		if (target) {
			for (const leafId of collectLeafIds(target)) {
				checkedLeaves.add(leafId);
			}
		}
	}

	const nextStates = computeStatesFromLeaves(nodes, checkedLeaves);
	return orderCanonicalIds(nodes, selectedIds, nextStates, unknownIds);
}

/** Removes a chip from the canonical selection; stale IDs absent from `nodes` are dropped
 * directly so deleted divisions stay removable. */
export function removeDivisionSelection(
	nodes: readonly DivisionTreeNode[],
	selectedIds: readonly string[],
	idToRemove: string,
): string[] {
	const target = findNode(nodes, idToRemove);
	if (!target) {
		return [...new Set(selectedIds.filter((id) => id !== idToRemove))];
	}
	const { checkedLeaves, unknownIds } = splitSelectionByTree(
		nodes,
		selectedIds,
	);
	for (const leafId of collectLeafIds(target)) {
		checkedLeaves.delete(leafId);
	}
	const nextStates = computeStatesFromLeaves(nodes, checkedLeaves);
	return orderCanonicalIds(nodes, selectedIds, nextStates, unknownIds);
}
