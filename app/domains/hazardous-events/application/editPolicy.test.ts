import { describe, expect, it } from "vitest";
import { STATUS_VALUES } from "~/domains/validation-workflow/domain/WorkflowInstance";
import { isEditLocked } from "~/domains/validation-workflow/domain/EditLock";
import { roleHasPermission, roles } from "~/frontend/user/roles";
import {
	canImportNonDraftStatus,
	isStatusAwareDeleteBlocked,
	isStatusAwareEditBlocked,
} from "./editPolicy";

describe("isStatusAwareEditBlocked", () => {
	it("is not blocked for a non-data-viewer role and a non-blocked status (DRAFT)", () => {
		expect(isStatusAwareEditBlocked("data-collector", "DRAFT")).toBe(false);
	});

	it("is not blocked for a non-data-viewer role and REVISION_REQUESTED", () => {
		expect(
			isStatusAwareEditBlocked("data-collector", "REVISION_REQUESTED"),
		).toBe(false);
	});

	it("is not blocked for a null workflowStatus (DEF-031 legacy row)", () => {
		expect(isStatusAwareEditBlocked("admin", null)).toBe(false);
	});

	it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"is blocked for status %s regardless of role",
		(workflowStatus) => {
			expect(isStatusAwareEditBlocked("admin", workflowStatus)).toBe(true);
			expect(isStatusAwareEditBlocked("data-validator", workflowStatus)).toBe(
				true,
			);
			expect(isStatusAwareEditBlocked("data-collector", workflowStatus)).toBe(
				true,
			);
		},
	);

	it("is blocked for a data-viewer role even at a non-blocked status (DRAFT)", () => {
		expect(isStatusAwareEditBlocked("data-viewer", "DRAFT")).toBe(true);
	});

	it("is not blocked for a null/undefined role at a non-blocked status (DRAFT)", () => {
		expect(isStatusAwareEditBlocked(null, "DRAFT")).toBe(false);
		expect(isStatusAwareEditBlocked(undefined, "DRAFT")).toBe(false);
	});
});

describe("isStatusAwareEditBlocked: edge/domain split (6n)", () => {
	const LOCKED: readonly unknown[] = ["SUBMITTED", "APPROVED", "PUBLISHED"];
	const ROLES = Object.keys(roles);
	const STATUSES = [...STATUS_VALUES, null];
	const editDataRoles = ROLES.filter((role) =>
		roleHasPermission(role, "EditData"),
	);
	function pairs<R>(roleList: readonly R[]) {
		return roleList.flatMap((role) =>
			STATUSES.map((status) => ({ role, status })),
		);
	}

	it.each(pairs([...ROLES, null, undefined]))(
		"keeps its result for role $role and status $status",
		({ role, status }) => {
			expect(isStatusAwareEditBlocked(role, status)).toBe(
				role === "data-viewer" || LOCKED.includes(status),
			);
		},
	);

	it.each(pairs(editDataRoles))(
		"equals EditData plus the edit lock for role $role and status $status",
		({ role, status }) => {
			expect(roleHasPermission(role, "EditData") && !isEditLocked(status)).toBe(
				!isStatusAwareEditBlocked(role, status),
			);
		},
	);

	it("EditData is held by exactly the three editing roles", () => {
		expect([...editDataRoles].sort()).toEqual([
			"admin",
			"data-collector",
			"data-validator",
		]);
	});

	it.each(["data-viewer", "super_admin", null, undefined])(
		"role %s does not hold EditData",
		(role) => {
			expect(roleHasPermission(role, "EditData")).toBe(false);
		},
	);

	it.each(
		pairs([...ROLES.filter((role) => role !== "data-viewer"), null, undefined]),
	)(
		"equals the edit lock for role $role and status $status",
		({ role, status }) => {
			expect(isStatusAwareEditBlocked(role, status)).toBe(isEditLocked(status));
		},
	);
});

describe("isStatusAwareDeleteBlocked (Decision #887)", () => {
	const COLLECTOR_DELETABLE: readonly unknown[] = [
		"DRAFT",
		"REVISION_REQUESTED",
		"REJECTED",
	];
	const ROLES = Object.keys(roles);
	const STATUSES = [...STATUS_VALUES, null];
	const allPairs = [...ROLES, null, undefined].flatMap((role) =>
		STATUSES.map((status) => ({ role, status })),
	);

	it.each(allPairs)(
		"returns expected result for role $role and status $status",
		({ role, status }) => {
			const expectedBlocked =
				role === "admin" || role === "data-validator"
					? false
					: role === "data-collector"
						? !COLLECTOR_DELETABLE.includes(status)
						: true;

			expect(isStatusAwareDeleteBlocked(role, status)).toBe(expectedBlocked);
		},
	);

	it("fails closed for unrecognized roles in every status", () => {
		for (const status of STATUSES) {
			expect(isStatusAwareDeleteBlocked("unknown-role", status)).toBe(true);
			expect(isStatusAwareDeleteBlocked("", status)).toBe(true);
		}
	});
});

describe("canImportNonDraftStatus", () => {
	it("is true for admin only", () => {
		expect(canImportNonDraftStatus("admin")).toBe(true);
		for (const role of [
			"data-collector",
			"data-validator",
			"data-viewer",
			"",
			null,
		]) {
			expect(canImportNonDraftStatus(role), String(role)).toBe(false);
		}
	});
});
