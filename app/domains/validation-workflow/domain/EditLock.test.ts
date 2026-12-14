import { describe, expect, it } from "vitest";
import { isEditLocked } from "./EditLock";
import { STATUS_VALUES } from "./WorkflowInstance";

describe("isEditLocked", () => {
	it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"locks a record in %s",
		(status) => {
			expect(isEditLocked(status)).toBe(true);
		},
	);

	it.each(["DRAFT", "REVISION_REQUESTED", "REJECTED"] as const)(
		"does not lock a record in %s",
		(status) => {
			expect(isEditLocked(status)).toBe(false);
		},
	);

	it("does not lock a record with no workflow instance (DEF-031)", () => {
		expect(isEditLocked(null)).toBe(false);
	});

	it.each(STATUS_VALUES)("has a defined boolean result for %s", (status) => {
		expect(typeof isEditLocked(status)).toBe("boolean");
	});

	it.each([...STATUS_VALUES, null])(
		"gives the same answer twice for %s",
		(status) => {
			expect(isEditLocked(status)).toBe(isEditLocked(status));
		},
	);
});
