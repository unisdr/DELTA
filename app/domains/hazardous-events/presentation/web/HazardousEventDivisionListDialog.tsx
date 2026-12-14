import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Minus } from "lucide-react";
import {
	Checkbox,
	Tree,
	TreeItem,
	TreeItemContent,
	useLocale,
	type Key,
	type Selection,
} from "react-aria-components";
import { Dialog } from "~/design-system/components/Dialog";
import { LegacyButton as Button } from "~/design-system/components/LegacyButton";
import {
	applyDivisionSelectionDelta,
	collectParentIds,
	deriveDivisionSelection,
	filterDivisionTree,
	removeDivisionSelection,
	type DivisionCheckState,
	type DivisionTreeNode,
} from "./divisionTree";
import { useDivisionTree, divisionLabel } from "./useDivisionTree";

export interface HazardousEventDivisionListDialogProps {
	isOpen: boolean;
	/** Pre-checked when the dialog opens (e.g. the row being edited). */
	initialSelectedIds: readonly string[];
	/** Commits this session's canonical checked divisions. Never called on Discard/close. */
	onApply: (ids: readonly string[]) => void;
	onDiscard: () => void;
}

// Legacy's tree toggle is font-size x-small; text-xs is Tailwind's nearest.
const TOGGLE_CLASS = "mg-button--small !inline-flex !text-xs !leading-3.5";

function DivisionTreeNodeRow({
	node,
	checkStates,
	direction,
}: {
	node: DivisionTreeNode;
	checkStates: ReadonlyMap<string, DivisionCheckState>;
	direction: "ltr" | "rtl";
}) {
	const checkState = checkStates.get(node.id) ?? "unchecked";
	return (
		<TreeItem
			key={node.id}
			id={node.id}
			textValue={node.name}
			className="dts-division-tree-item outline-none data-focus-visible:ring-2 data-focus-visible:ring-blue-200"
		>
			<TreeItemContent>
				{({ hasChildItems, isExpanded }) => (
					<div className="flex items-center gap-2 py-1">
						{hasChildItems ? (
							<Button variant="system" slot="chevron" className={TOGGLE_CLASS}>
								<span aria-hidden="true">
									{isExpanded ? "▼" : direction === "rtl" ? "◄" : "►"}
								</span>
							</Button>
						) : (
							// Same classes as the toggle, so leaf names line up with their siblings'.
							<span
								aria-hidden="true"
								className={`mg-button mg-button-system invisible ${TOGGLE_CLASS}`}
							>
								►
							</span>
						)}
						<Checkbox
							slot="selection"
							isIndeterminate={checkState === "indeterminate"}
							className="group flex cursor-pointer items-center"
						>
							{({ isSelected, isIndeterminate }) => (
								<span
									aria-hidden="true"
									className={[
										"flex size-4 items-center justify-center rounded-sm border transition-colors",
										"group-data-focus-visible:ring-2 group-data-focus-visible:ring-blue-200",
										isSelected || isIndeterminate
											? "border-accent bg-accent text-fg-inverse"
											: "border-gray-400 bg-white text-transparent",
									].join(" ")}
								>
									{isIndeterminate ? (
										<Minus className="size-3 stroke-[3]" aria-hidden="true" />
									) : isSelected ? (
										<Check className="size-3 stroke-[3]" aria-hidden="true" />
									) : null}
								</span>
							)}
						</Checkbox>
						<span className="text-gray-800">{node.name}</span>
					</div>
				)}
			</TreeItemContent>
			{node.children.map((child) => (
				<DivisionTreeNodeRow
					key={child.id}
					node={child}
					checkStates={checkStates}
					direction={direction}
				/>
			))}
		</TreeItem>
	);
}

function SelectedDivisionChips({
	selectedIds,
	fullTree,
	onRemove,
}: {
	selectedIds: readonly string[];
	fullTree: readonly DivisionTreeNode[];
	onRemove: (id: string) => void;
}) {
	const { t } = useTranslation("hazardous-events");
	return (
		<div className="shrink-0 pt-4">
			<p className="mb-2 font-bold text-gray-800">
				{t("form.spatial_footprint.division_dialog.selected_caption")}
			</p>
			<div className="flex max-h-24 min-h-10 flex-wrap content-start gap-1 overflow-y-auto">
				{selectedIds.map((id) => {
					const label = divisionLabel(fullTree, id, t);
					return (
						<span
							key={id}
							className="inline-flex items-center gap-2 rounded-sm border border-gray-300 bg-gray-100 px-2 py-1 text-gray-800"
						>
							{label}
							<button
								type="button"
								className="cursor-pointer"
								aria-label={t("form.spatial_footprint.division_dialog.remove", {
									name: label,
									// React escapes already; i18next would turn "/" into &#x2F;.
									interpolation: { escapeValue: false },
								})}
								onClick={() => onRemove(id)}
							>
								<i className="pi pi-times text-xs" aria-hidden="true" />
							</button>
						</span>
					);
				})}
			</div>
		</div>
	);
}

/** Legacy's "Select geographic level" tree: Expand/Collapse All, search, cascading tri-state
 * checkboxes, Apply/Discard -- with a fixed width so picks never widen it. */
export function HazardousEventDivisionListDialog({
	isOpen,
	initialSelectedIds,
	onApply,
	onDiscard,
}: HazardousEventDivisionListDialogProps) {
	const { t } = useTranslation("hazardous-events");
	const { direction } = useLocale();
	const state = useDivisionTree(isOpen);
	const [staged, setStaged] = useState<readonly string[]>(initialSelectedIds);
	const [expanded, setExpanded] = useState<Set<Key>>(new Set());
	const [query, setQuery] = useState("");
	const [wasOpen, setWasOpen] = useState(isOpen);

	// Each open starts from the caller's ids, collapsed and unfiltered (legacy). Reset during render
	// so no frame shows the last session; state, not a ref: StrictMode-safe.
	if (isOpen !== wasOpen) {
		setWasOpen(isOpen);
		if (isOpen) {
			setStaged(initialSelectedIds);
			setExpanded(new Set());
			setQuery("");
		}
	}

	const fullTree = state.tree;
	const visibleTree = useMemo(
		() => filterDivisionTree(fullTree, query),
		[fullTree, query],
	);
	const { checkStates, canonicalSelected } = useMemo(
		() => deriveDivisionSelection(fullTree, staged),
		[fullTree, staged],
	);
	const checkedKeys = useMemo(() => {
		const keys = new Set<string>();
		for (const [id, checkState] of checkStates) {
			if (checkState === "checked") {
				keys.add(id);
			}
		}
		return keys;
	}, [checkStates]);
	const parentIds = useMemo(() => collectParentIds(visibleTree), [visibleTree]);
	const allExpanded = parentIds.every((id) => expanded.has(id));
	const noneExpanded = parentIds.every((id) => !expanded.has(id));

	function handleSearch(next: string) {
		setQuery(next);
		// Matches are only useful if visible -- open every level that leads to one.
		setExpanded(
			new Set(
				next.trim() ? collectParentIds(filterDivisionTree(fullTree, next)) : [],
			),
		);
	}

	function collectVisibleIds(nodes: readonly DivisionTreeNode[]): string[] {
		return nodes.flatMap((n) => [n.id, ...collectVisibleIds(n.children)]);
	}

	function handleSelectionChange(keys: Selection) {
		if (keys === "all") {
			const allVisibleIds = collectVisibleIds(visibleTree).filter(
				(id) => !checkedKeys.has(id),
			);
			setStaged((prev) =>
				applyDivisionSelectionDelta(fullTree, prev, allVisibleIds, []),
			);
			return;
		}
		const nextSet = new Set([...keys].map(String));
		const addedIds = [...nextSet].filter((id) => !checkedKeys.has(id));
		const removedIds = [...checkedKeys].filter((id) => !nextSet.has(id));
		setStaged((prev) =>
			applyDivisionSelectionDelta(fullTree, prev, addedIds, removedIds),
		);
	}

	return (
		<Dialog
			variant="item"
			size="medium"
			isOpen={isOpen}
			onOpenChange={(open) => {
				if (!open) onDiscard();
			}}
			title={t("form.spatial_footprint.division_dialog.title")}
			closeLabel={t("form.close")}
			footer={
				<>
					<Button variant="accent" onPress={() => onApply(canonicalSelected)}>
						<i className="pi pi-check" aria-hidden="true" />
						{t("form.spatial_footprint.division_dialog.apply")}
					</Button>
					<Button variant="muted-outline" onPress={onDiscard}>
						<i className="pi pi-times" aria-hidden="true" />
						{t("form.spatial_footprint.division_dialog.discard")}
					</Button>
				</>
			}
		>
			<div className="mb-4 flex shrink-0 flex-wrap items-center justify-end gap-2">
				<Button
					variant="muted-outline"
					disabled={state.status !== "ready" || allExpanded}
					onPress={() => setExpanded(new Set(parentIds))}
				>
					{t("form.spatial_footprint.division_dialog.expand_all")}
				</Button>
				<Button
					variant="muted-outline"
					disabled={state.status !== "ready" || noneExpanded}
					onPress={() => setExpanded(new Set())}
				>
					{t("form.spatial_footprint.division_dialog.collapse_all")}
				</Button>
				<input
					type="search"
					value={query}
					onChange={(e) => handleSearch(e.target.value)}
					onKeyDown={(e) => {
						// Escape clears the search first; the dialog's own Escape would discard the picks.
						if (e.key === "Escape" && query !== "") {
							e.preventDefault();
							e.stopPropagation();
							handleSearch("");
						}
					}}
					placeholder={t(
						"form.spatial_footprint.division_dialog.search_placeholder",
					)}
					aria-label={t(
						"form.spatial_footprint.division_dialog.search_placeholder",
					)}
					className="min-w-0 rounded-md border border-gray-300 bg-white p-3 text-base text-gray-600 max-sm:w-full"
				/>
			</div>

			{/* Fixed height so the dialog never grows as levels expand; shrinks (to min-h-24) on short screens. */}
			<div className="h-96 min-h-24 overflow-auto border-b border-dotted border-gray-400">
				<p className="mb-4 text-gray-800">
					{t("form.spatial_footprint.division_dialog.root_caption")}
				</p>
				{state.status === "loading" && (
					<p role="status">
						{t("form.spatial_footprint.division_dialog.loading")}
					</p>
				)}
				{state.status === "error" && (
					<p role="alert">
						{t("form.spatial_footprint.division_dialog.error")}
					</p>
				)}
				{state.status === "ready" && fullTree.length === 0 && (
					<p>{t("form.spatial_footprint.division_dialog.empty")}</p>
				)}
				{state.status === "ready" &&
					fullTree.length > 0 &&
					visibleTree.length === 0 && (
						<p>{t("form.spatial_footprint.division_dialog.no_results")}</p>
					)}
				{state.status === "ready" && visibleTree.length > 0 && (
					<Tree
						aria-label={t("form.spatial_footprint.division_dialog.title")}
						selectionMode="multiple"
						selectionBehavior="toggle"
						escapeKeyBehavior="none"
						selectedKeys={checkedKeys}
						onSelectionChange={handleSelectionChange}
						expandedKeys={expanded}
						onExpandedChange={setExpanded}
					>
						{visibleTree.map((node) => (
							<DivisionTreeNodeRow
								key={node.id}
								node={node}
								checkStates={checkStates}
								direction={direction}
							/>
						))}
					</Tree>
				)}
			</div>

			<SelectedDivisionChips
				selectedIds={canonicalSelected}
				fullTree={fullTree}
				onRemove={(id) =>
					setStaged((prev) => removeDivisionSelection(fullTree, prev, id))
				}
			/>
		</Dialog>
	);
}
