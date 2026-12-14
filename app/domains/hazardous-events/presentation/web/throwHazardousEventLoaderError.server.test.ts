import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import {
	getPinoLogger,
	LOG_SERIALIZERS,
} from "~/infrastructure/logging/PinoLogger.server";
import {
	AuthorizationError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import { withRequestContext } from "~/utils/requestContext.server";

import { throwHazardousEventLoaderError } from "./throwHazardousEventLoaderError.server";

const ENTITY_ID = "11111111-2222-4333-8444-555555555555";
const CAUSE_MESSAGE = "SUBMITTED requires submittedAt";
const CONTEXT = { logMsg: "Unhandled error in test", url: "http://x/en/edit" };

const LEVELS = ["debug", "info", "warn", "error"] as const;

function corrupted() {
	return new WorkflowInstanceCorruptedError(ENTITY_ID, "HE", {
		cause: new ValidationError(CAUSE_MESSAGE),
	});
}

function thrownBy(err: unknown): unknown {
	try {
		throwHazardousEventLoaderError(err, CONTEXT);
	} catch (thrown) {
		return thrown;
	}
}

async function responseFor(err: unknown) {
	const thrown = thrownBy(err);
	if (!(thrown instanceof Response)) {
		throw new Error("expected a thrown Response");
	}
	const text = await thrown.text();
	return { status: thrown.status, text, body: JSON.parse(text) };
}

describe("throwHazardousEventLoaderError", () => {
	beforeEach(() => {
		for (const level of LEVELS) {
			vi.spyOn(getPinoLogger(), level).mockImplementation(() => {});
		}
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function lines() {
		return LEVELS.flatMap((level) =>
			vi
				.mocked(getPinoLogger()[level])
				.mock.calls.map(([data]) => ({ level, data })),
		);
	}

	it("answers WorkflowInstanceCorruptedError with a client-safe 500 envelope", async () => {
		const { status, text, body } = await responseFor(corrupted());

		expect(status).toBe(500);
		expect(body.error.code).toBe("WORKFLOW_INSTANCE_CORRUPTED");
		expect(body.error).not.toHaveProperty("details");
		expect(text).not.toContain(ENTITY_ID);
		expect(text).not.toContain(CAUSE_MESSAGE);
	});

	it("logs a 500 DomainError exactly once, at error, with its cause and the envelope's traceId", async () => {
		const err = corrupted();

		const { body } = await responseFor(err);

		expect(lines()).toEqual([
			{
				level: "error",
				data: {
					msg: CONTEXT.logMsg,
					err,
					url: CONTEXT.url,
					traceId: body.error.traceId,
				},
			},
		]);
		expect(JSON.stringify(LOG_SERIALIZERS.err(lines()[0].data.err))).toContain(
			CAUSE_MESSAGE,
		);
	});

	it("uses the request context's traceId for the line and the envelope", async () => {
		const { body } = await withRequestContext(() => responseFor(corrupted()), {
			traceId: "trace-ctx",
		});

		expect(body.error.traceId).toBe("trace-ctx");
		expect(lines()).toHaveLength(1);
		expect(lines()[0].data.traceId).toBe("trace-ctx");
	});

	it.each([
		[403, new AuthorizationError("no")],
		[404, new NotFoundError("HazardousEvent", ENTITY_ID)],
		[409, new ConflictError("conflict")],
		[422, new ValidationError("bad", { field: "startDate" })],
	])("does not log a %i DomainError", async (status, err) => {
		const response = await responseFor(err);

		expect(response.status).toBe(status);
		expect(lines()).toEqual([]);
	});

	it("gives two failures at once their own traceIds", async () => {
		const run = (traceId: string) =>
			withRequestContext(() => responseFor(corrupted()), { traceId });

		const [a, b] = await Promise.all([run("trace-a"), run("trace-b")]);

		expect([a.body.error.traceId, b.body.error.traceId]).toEqual([
			"trace-a",
			"trace-b",
		]);
		expect(
			lines()
				.map(({ data }) => data.traceId)
				.sort(),
		).toEqual(["trace-a", "trace-b"]);
	});

	it("rethrows a thrown Response unchanged and logs nothing", () => {
		const response = new Response(null, { status: 302 });

		expect(thrownBy(response)).toBe(response);
		expect(lines()).toEqual([]);
	});

	it("still masks and logs a plain Error as INTERNAL_ERROR", async () => {
		const err = new Error("connection lost");

		const { status, text, body } = await responseFor(err);

		expect(status).toBe(500);
		expect(body.error.code).toBe("INTERNAL_ERROR");
		expect(text).not.toContain("connection lost");
		expect(lines()).toEqual([
			{
				level: "error",
				data: { msg: CONTEXT.logMsg, err, url: CONTEXT.url },
			},
		]);
	});
});
