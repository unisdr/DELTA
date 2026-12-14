import { describe, expect, it } from "vitest";

import { LOG_SERIALIZERS } from "~/infrastructure/logging/PinoLogger.server";
import {
	AuthorizationError,
	ConflictError,
	DomainError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";

import { WorkflowInstanceCorruptedError } from "./WorkflowInstanceErrors";

const ENTITY_ID = "11111111-2222-4333-8444-555555555555";

describe("WorkflowInstanceCorruptedError", () => {
	it("is a DomainError and none of the mapped subtypes", () => {
		const err = new WorkflowInstanceCorruptedError(ENTITY_ID, "HE");

		expect(err).toBeInstanceOf(DomainError);
		expect(err).not.toBeInstanceOf(ValidationError);
		expect(err).not.toBeInstanceOf(ConflictError);
		expect(err).not.toBeInstanceOf(NotFoundError);
		expect(err).not.toBeInstanceOf(AuthorizationError);
	});

	it("has its code, status hint, context and i18n key", () => {
		const err = new WorkflowInstanceCorruptedError(ENTITY_ID, "HE");

		expect(err.name).toBe("WorkflowInstanceCorruptedError");
		expect(err.code).toBe("WORKFLOW_INSTANCE_CORRUPTED");
		expect(err.statusHint).toBe(500);
		expect(err.context).toEqual({ entityId: ENTITY_ID, entityType: "HE" });
		expect(err.i18nKey).toBe("common.error.generic_retry");
	});

	it.each(["HE", "DE", "DR"] as const)(
		"has the same client-safe message for %s, naming no id and no status",
		(entityType) => {
			const err = new WorkflowInstanceCorruptedError(ENTITY_ID, entityType);

			expect(err.message).toBe(
				"An unexpected error occurred. Please try again later.",
			);
		},
	);

	it("keeps the original error as its cause, and the serialized log line contains the cause's message", () => {
		const cause = new ValidationError("SUBMITTED requires submittedAt");
		const err = new WorkflowInstanceCorruptedError(ENTITY_ID, "HE", { cause });

		expect(err.cause).toBe(cause);
		expect(JSON.stringify(LOG_SERIALIZERS.err(err))).toContain(
			"SUBMITTED requires submittedAt",
		);
	});

	it("has no own cause when none is given", () => {
		const err = new WorkflowInstanceCorruptedError(ENTITY_ID, "HE");

		expect(Object.hasOwn(err, "cause")).toBe(false);
	});
});
