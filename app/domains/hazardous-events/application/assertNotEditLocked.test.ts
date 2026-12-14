import { describe, expect, it } from "vitest";
import {
	WorkflowInstance,
	type Status,
} from "~/domains/validation-workflow/domain/WorkflowInstance";
import { AuthorizationError } from "~/shared/errors";
import { EDIT_LOCKED, assertNotEditLocked } from "./assertNotEditLocked";

const at = new Date("2026-01-02T00:00:00.000Z");

function workflowIn(status: Status): WorkflowInstance {
	const submitted = status === "DRAFT" ? null : "user-1";
	const published = status === "PUBLISHED" ? "user-1" : null;
	return WorkflowInstance.create({
		id: "workflow-1",
		entityId: "event-A",
		entityType: "HE",
		status,
		submittedByUserId: submitted,
		submittedAt: submitted && at,
		validatedByUserId: published,
		validatedAt: published && at,
		approvedByUserId: null,
		approvedAt: null,
		publishedByUserId: published,
		publishedAt: published && at,
		createdAt: at,
		updatedAt: at,
	});
}

describe("assertNotEditLocked", () => {
	it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"refuses an event in %s with the shared message and context",
		(status) => {
			let thrown: unknown;
			try {
				assertNotEditLocked(workflowIn(status), "event-A");
			} catch (error) {
				thrown = error;
			}

			expect(thrown).toBeInstanceOf(AuthorizationError);
			expect(thrown).toMatchObject({
				message: "Record cannot be edited in its current workflow status",
				code: "FORBIDDEN",
				statusHint: 403,
			});
			expect((thrown as AuthorizationError).context).toStrictEqual({
				reason: EDIT_LOCKED,
				hazardousEventId: "event-A",
				workflowStatus: status,
			});
		},
	);

	it.each(["DRAFT", "REVISION_REQUESTED", "REJECTED"] as const)(
		"does not refuse an event in %s",
		(status) => {
			expect(() =>
				assertNotEditLocked(workflowIn(status), "event-A"),
			).not.toThrow();
		},
	);

	it("does not refuse an event with no workflow instance", () => {
		expect(() => assertNotEditLocked(null, "event-A")).not.toThrow();
	});

	it("pins the reason value callers match on", () => {
		expect(EDIT_LOCKED).toBe("EDIT_LOCKED");
	});
});
