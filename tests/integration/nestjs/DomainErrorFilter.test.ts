// reflect-metadata MUST be the very first import so that the Reflect polyfill
// is in place before any NestJS decorator metadata is evaluated.
import "reflect-metadata";

import { Test } from "@nestjs/testing";
import {
	BadRequestException,
	Controller,
	Get,
	Module,
	Param,
	ParseUUIDPipe,
	Post,
	UnauthorizedException,
	UseGuards,
	UseInterceptors,
	type CanActivate,
	type ExecutionContext,
	type INestApplication,
	type MiddlewareConsumer,
	type NestModule,
	NotFoundException,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { APP_FILTER } from "@nestjs/core";
import supertest from "supertest";
import {
	describe,
	it,
	expect,
	beforeAll,
	beforeEach,
	afterAll,
	afterEach,
	vi,
} from "vitest";
import { I18nService } from "nestjs-i18n";

import {
	NotFoundError,
	ValidationError,
	AuthorizationError,
	ConflictError,
} from "~/shared/errors/DomainError";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import {
	contextMixin,
	getPinoLogger,
	LOG_SERIALIZERS,
} from "~/infrastructure/logging/PinoLogger.server";
import { InvalidLocaleTagError } from "~/shared/i18n/resolveLocale";
import { DomainErrorFilter } from "~/infrastructure/DomainErrorFilter.server";
import { RequestContextMiddleware } from "~/infrastructure/RequestContextMiddleware.server";
import { getRequestContext } from "~/utils/requestContext.server";

// ---------------------------------------------------------------------------
// Stub controller — one GET route per error type tested
// ---------------------------------------------------------------------------

const CORRUPT_ENTITY_ID = "11111111-2222-4333-8444-555555555555";
const CORRUPT_CAUSE_MESSAGE = "SUBMITTED requires submittedAt";

@Controller("/test")
class StubController {
	@Get("/not-found")
	throwNotFound() {
		throw new NotFoundError("Notice", "abc-123");
	}

	@Get("/validation")
	throwValidation() {
		throw new ValidationError("Title must not be empty");
	}

	@Get("/validation-field")
	throwValidationWithField() {
		throw new ValidationError("bad", { field: "title", tenantId: "t-1" });
	}

	@Get("/validation-field-a")
	throwValidationWithFieldA() {
		throw new ValidationError("bad", { field: "a" });
	}

	@Get("/authorization")
	throwAuthorization() {
		throw new AuthorizationError("Insufficient permissions");
	}

	@Get("/conflict")
	throwConflict() {
		throw new ConflictError("Notice already exists");
	}

	@Get("/workflow-corrupted")
	throwWorkflowCorrupted() {
		throw new WorkflowInstanceCorruptedError(CORRUPT_ENTITY_ID, "HE", {
			cause: new ValidationError(CORRUPT_CAUSE_MESSAGE),
		});
	}

	@Get("/unknown")
	throwUnknown() {
		throw new Error("Database connection lost");
	}

	@Get("/nest-exception")
	throwNestException() {
		// NestJS HttpException — passed through with its own status code wrapped in
		// the ADR-003 envelope (code: "HTTP_ERROR"). Not collapsed into 500 because
		// NestJS uses HttpException for legitimate infrastructure responses
		// (unmatched routes, ValidationPipe failures) that carry semantically
		// correct status codes.
		throw new NotFoundException();
	}

	@Get("/bad-request")
	throwBadRequest() {
		// Simulates a ValidationPipe-style BadRequestException carrying structured
		// field-level error details. The filter must surface these via getResponse()
		// rather than exception.message so callers receive the full error payload.
		throw new BadRequestException({
			message: ["title must not be empty", "title must be a string"],
			error: "Bad Request",
			statusCode: 400,
		});
	}

	@Get("/invalid-locale-tag")
	throwInvalidLocaleTag() {
		// Framework-agnostic error type from resolveLocale() (design.md Decision 4) --
		// not an HttpException, so it needs its own filter branch and its own coverage here.
		throw new InvalidLocaleTagError(["en", "fr", "es"]);
	}
}

// ---------------------------------------------------------------------------
// Nested module — no filter registration here; relies solely on APP_FILTER
// propagation from the parent TestModule.
// ---------------------------------------------------------------------------

@Controller("/nested")
class NestedStubController {
	@Get("/not-found")
	throwNotFound() {
		throw new NotFoundError("Notice", "nested-456");
	}
}

@Module({
	controllers: [NestedStubController],
	// Deliberately no APP_FILTER provider — the filter must reach this module
	// only because it was registered with APP_FILTER in the parent TestModule.
})
class NestedModule {}

@Module({
	imports: [NestedModule],
	controllers: [StubController],
	providers: [
		{
			// Register the filter globally via the DI token so it applies to all
			// controllers without per-controller decoration (Decision 2).
			provide: APP_FILTER,
			useClass: DomainErrorFilter,
		},
	],
})
class TestModule {}

// ---------------------------------------------------------------------------
// Second module — the same filter, behind RequestContextMiddleware (6n D26)
// ---------------------------------------------------------------------------

/** One entry per place that saw a request's context. */
const contextsSeen: { url: string; traceId?: string }[] = [];

/** Runs first, so guard, pipe and multipart failures are recorded too. */
class RecordContextGuard implements CanActivate {
	canActivate(context: ExecutionContext): boolean {
		const { url } = context.switchToHttp().getRequest<{ url: string }>();
		contextsSeen.push({
			url,
			traceId: getRequestContext()?.traceId,
		});
		return true;
	}
}

class RefusingGuard implements CanActivate {
	canActivate(): boolean {
		throw new UnauthorizedException();
	}
}

const THROWN: Record<string, () => Error> = {
	"domain-4xx": () => new ConflictError("Notice already exists"),
	"domain-5xx": () => new WorkflowInstanceCorruptedError("he-1", "HE"),
	"invalid-locale": () => new InvalidLocaleTagError(["en"]),
	"http-exception": () => new NotFoundException(),
	"plain-error": () => new Error("Database connection lost"),
};

@Controller("/context")
@UseGuards(RecordContextGuard)
class ContextController {
	@Get("/throw/:kind")
	throwKind(@Param("kind") kind: string) {
		contextsSeen.push({
			url: `/context/throw/${kind}`,
			traceId: getRequestContext()?.traceId,
		});
		getPinoLogger().info({ msg: "handler line" });
		throw THROWN[kind]();
	}

	@Get("/guarded")
	@UseGuards(RefusingGuard)
	guarded() {}

	@Get("/piped/:id")
	piped(@Param("id", new ParseUUIDPipe()) id: string) {
		return id;
	}

	@Post("/upload")
	@UseInterceptors(FileInterceptor("file", { limits: { fileSize: 16 } }))
	upload() {
		throw new ConflictError("Attachment already exists");
	}
}

@Module({
	controllers: [ContextController],
	providers: [{ provide: APP_FILTER, useClass: DomainErrorFilter }],
})
class ContextTestModule implements NestModule {
	configure(consumer: MiddlewareConsumer) {
		consumer.apply(RequestContextMiddleware).forRoutes(ContextController);
	}
}

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe("DomainErrorFilter", () => {
	let app: INestApplication;
	let request: ReturnType<typeof supertest>;

	beforeAll(async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [TestModule],
		}).compile();

		// createNestApplication + listen(0) gives a real HTTP surface on an
		// ephemeral port — avoids port conflicts in parallel test runs.
		app = moduleRef.createNestApplication();
		await app.listen(0);
		request = supertest(app.getHttpServer());
	});

	afterAll(async () => {
		await app.close();
	});

	// -------------------------------------------------------------------------
	// Status code mapping
	// -------------------------------------------------------------------------

	it("NotFoundError maps to HTTP 404", async () => {
		const res = await request.get("/test/not-found");
		expect(res.status).toBe(404);
	});

	it("ValidationError maps to HTTP 422", async () => {
		const res = await request.get("/test/validation");
		expect(res.status).toBe(422);
	});

	it("AuthorizationError maps to HTTP 403", async () => {
		const res = await request.get("/test/authorization");
		expect(res.status).toBe(403);
	});

	it("ConflictError maps to HTTP 409", async () => {
		const res = await request.get("/test/conflict");
		expect(res.status).toBe(409);
	});

	// -------------------------------------------------------------------------
	// ErrorResponse body shape
	// -------------------------------------------------------------------------

	it("NotFoundError body has correct code and success=false", async () => {
		const res = await request.get("/test/not-found");
		expect(res.body).toMatchObject({
			success: false,
			error: {
				code: "NOT_FOUND",
				message: "Notice not found",
			},
		});
	});

	it("ValidationError body has correct code", async () => {
		const res = await request.get("/test/validation");
		expect(res.body).toMatchObject({
			success: false,
			error: { code: "VALIDATION_ERROR", message: "Title must not be empty" },
		});
	});

	it("AuthorizationError body has correct code", async () => {
		const res = await request.get("/test/authorization");
		expect(res.body).toMatchObject({
			success: false,
			error: { code: "FORBIDDEN", message: "Insufficient permissions" },
		});
	});

	it("ConflictError body has correct code", async () => {
		const res = await request.get("/test/conflict");
		expect(res.body).toMatchObject({
			success: false,
			error: { code: "CONFLICT", message: "Notice already exists" },
		});
	});

	// -------------------------------------------------------------------------
	// Context / details field
	// -------------------------------------------------------------------------

	it("NotFoundError omits error.details and never sends its id (ADR-003, 6b D8)", async () => {
		// NotFoundError's context is { entity, id }; none of it may reach the client.
		const res = await request.get("/test/not-found");
		expect(res.body.error).not.toHaveProperty("details");
		expect(JSON.stringify(res.body)).not.toContain("abc-123");
	});

	it("ValidationError with a field sends only { field } (6b D8)", async () => {
		const res = await request.get("/test/validation-field");
		expect(res.body.error.details).toEqual({ field: "title" });
		expect(JSON.stringify(res.body)).not.toContain("t-1");
	});

	it("concurrent requests do not share details (6b D8)", async () => {
		const [withField, notFound] = await Promise.all([
			request.get("/test/validation-field-a"),
			request.get("/test/not-found"),
		]);
		expect(withField.body.error.details).toEqual({ field: "a" });
		expect(notFound.body.error).not.toHaveProperty("details");
	});

	it("ValidationError without context omits error.details", async () => {
		// ValidationError is constructed without a context argument above, so
		// context is undefined and details must not appear in the response.
		const res = await request.get("/test/validation");
		expect(res.body.error).not.toHaveProperty("details");
	});

	// -------------------------------------------------------------------------
	// traceId and timestamp
	// -------------------------------------------------------------------------

	it("traceId matches UUID v4 pattern", async () => {
		const res = await request.get("/test/not-found");
		expect(res.body.error.traceId).toMatch(/^[0-9a-f-]{36}$/i);
	});

	it("timestamp is a valid ISO 8601 date string", async () => {
		const res = await request.get("/test/not-found");
		const ts = res.body.error.timestamp;
		expect(typeof ts).toBe("string");
		expect(new Date(ts).toISOString()).toBe(ts);
	});

	// -------------------------------------------------------------------------
	// Unknown / non-DomainError exceptions
	// -------------------------------------------------------------------------

	it("unknown Error returns HTTP 500", async () => {
		const res = await request.get("/test/unknown");
		expect(res.status).toBe(500);
	});

	it("unknown Error body has INTERNAL_ERROR code and generic message", async () => {
		const res = await request.get("/test/unknown");
		expect(res.body).toMatchObject({
			success: false,
			error: {
				code: "INTERNAL_ERROR",
				message: "An unexpected error occurred. Please try again later.",
			},
		});
	});

	it("unknown Error body does NOT contain original error message", async () => {
		const res = await request.get("/test/unknown");
		expect(JSON.stringify(res.body)).not.toContain("Database connection lost");
	});

	it("unknown Error body does NOT contain a stack trace fragment", async () => {
		const res = await request.get("/test/unknown");
		const bodyStr = JSON.stringify(res.body);
		// Stack traces contain 'at ' followed by function name or file path.
		expect(bodyStr).not.toMatch(/\bat\s+\S/);
	});

	it("NestJS HttpException passes through its status code with HTTP_ERROR code", async () => {
		// NotFoundException is an HttpException with status 404. The filter must use
		// exception.getStatus() (not hard-code 500) so that infrastructure-level HTTP
		// semantics are preserved. The body must still conform to the ADR-003 envelope.
		const res = await request.get("/test/nest-exception");
		expect(res.status).toBe(404);
		expect(res.body).toMatchObject({
			success: false,
			error: {
				code: "HTTP_ERROR",
			},
		});
		expect(res.body.error.traceId).toMatch(/^[0-9a-f-]{36}$/i);
		expect(typeof res.body.error.timestamp).toBe("string");
	});

	// -------------------------------------------------------------------------
	// Concurrent requests produce distinct traceIds
	// -------------------------------------------------------------------------

	it("two concurrent requests produce distinct traceIds", async () => {
		const [res1, res2] = await Promise.all([
			request.get("/test/not-found"),
			request.get("/test/not-found"),
		]);
		expect(res1.body.error.traceId).not.toBe(res2.body.error.traceId);
	});

	// -------------------------------------------------------------------------
	// HttpException with structured details (BadRequestException)
	// -------------------------------------------------------------------------

	it("BadRequestException returns HTTP 400 with HTTP_ERROR code", async () => {
		const res = await request.get("/test/bad-request");
		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({
			success: false,
			error: { code: "HTTP_ERROR" },
		});
	});

	it("BadRequestException preserves structured validation details in error.details", async () => {
		// When a ValidationPipe (or explicit BadRequestException) carries a structured
		// payload, the filter must forward it via getResponse() rather than discarding
		// it in favour of exception.message. Field-level errors are the primary
		// information callers need to fix a 400.
		const res = await request.get("/test/bad-request");
		expect(res.body.error.details).toMatchObject({
			message: ["title must not be empty", "title must be a string"],
			error: "Bad Request",
			statusCode: 400,
		});
	});

	// -------------------------------------------------------------------------
	// InvalidLocaleTagError (framework-agnostic type, not an HttpException)
	// -------------------------------------------------------------------------

	it("InvalidLocaleTagError returns HTTP 400 with its own code", async () => {
		const res = await request.get("/test/invalid-locale-tag");
		expect(res.status).toBe(400);
		expect(res.body).toMatchObject({
			success: false,
			error: {
				code: "INVALID_LOCALE_TAG",
				message: "Invalid Accept-Language tag",
			},
		});
	});

	it("InvalidLocaleTagError lists supportedLocales in error.details", async () => {
		const res = await request.get("/test/invalid-locale-tag");
		expect(res.body.error.details).toEqual({
			supportedLocales: ["en", "fr", "es"],
		});
	});

	// -------------------------------------------------------------------------
	// Logging of a DomainError (6n D13)
	// -------------------------------------------------------------------------

	describe("logging a DomainError (6n D13)", () => {
		const LEVELS = ["debug", "info", "warn", "error"] as const;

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
			const res = await request.get("/test/workflow-corrupted");

			expect(res.status).toBe(500);
			expect(res.body.error.code).toBe("WORKFLOW_INSTANCE_CORRUPTED");
			expect(res.body.error).not.toHaveProperty("details");
			expect(res.text).not.toContain(CORRUPT_ENTITY_ID);
			expect(res.text).not.toContain(CORRUPT_CAUSE_MESSAGE);
		});

		it("uses the translated generic_retry text when a translator is available", async () => {
			const moduleRef = await Test.createTestingModule({
				imports: [TestModule],
			})
				.useMocker((token) =>
					token === I18nService
						? { t: (key: string) => `translated:${key}` }
						: undefined,
				)
				.compile();
			const translatedApp = moduleRef.createNestApplication();
			await translatedApp.listen(0);
			try {
				const res = await supertest(translatedApp.getHttpServer()).get(
					"/test/workflow-corrupted",
				);
				expect(res.body.error.message).toBe(
					"translated:common.error.generic_retry",
				);
			} finally {
				await translatedApp.close();
			}
		});

		it("logs a 500 DomainError exactly once, at error, with its cause and the body's traceId", async () => {
			const res = await request.get("/test/workflow-corrupted");

			expect(lines()).toHaveLength(1);
			const [{ level, data }] = lines();
			expect(level).toBe("error");
			expect(data.err).toBeInstanceOf(WorkflowInstanceCorruptedError);
			expect(data.traceId).toBe(res.body.error.traceId);
			expect(JSON.stringify(LOG_SERIALIZERS.err(data.err))).toContain(
				CORRUPT_CAUSE_MESSAGE,
			);
		});

		it.each([
			[403, "authorization"],
			[404, "not-found"],
			[409, "conflict"],
			[422, "validation"],
		])("does not log a %i DomainError", async (status, path) => {
			const res = await request.get(`/test/${path}`);

			expect(res.status).toBe(status);
			expect(lines()).toEqual([]);
		});

		it("gives two failures at once their own traceIds", async () => {
			const responses = await Promise.all([
				request.get("/test/workflow-corrupted"),
				request.get("/test/workflow-corrupted"),
			]);

			const traceIds = responses.map((res) => res.body.error.traceId);
			expect(new Set(traceIds).size).toBe(2);
			expect(
				lines()
					.map(({ data }) => data.traceId)
					.sort(),
			).toEqual(traceIds.sort());
		});

		it.each(["unknown", "nest-exception"])(
			"writes no application log line for /test/%s, as before",
			async (path) => {
				const consoleSpy = vi
					.spyOn(console, "error")
					.mockImplementation(() => {});

				await request.get(`/test/${path}`);

				expect(lines()).toEqual([]);
				expect(consoleSpy).toHaveBeenCalledTimes(path === "unknown" ? 1 : 0);
			},
		);
	});

	// -------------------------------------------------------------------------
	// APP_FILTER propagation to nested modules (W1)
	// -------------------------------------------------------------------------

	it("APP_FILTER propagates to controllers in nested modules", async () => {
		// NestedModule has no APP_FILTER provider of its own — the filter must
		// reach NestedStubController solely via the APP_FILTER token in TestModule.
		// A switch from APP_FILTER to useGlobalFilters() would break this test
		// because useGlobalFilters() does not cover lazily-imported or nested
		// modules in the same way APP_FILTER (scoped to the DI container) does.
		const res = await request.get("/nested/not-found");
		expect(res.status).toBe(404);
		expect(res.body).toMatchObject({
			success: false,
			error: { code: "NOT_FOUND" },
		});
	});

	// -------------------------------------------------------------------------
	// Unmatched-route 404s get a documentationUrl (design.md Decision 15)
	// -------------------------------------------------------------------------

	it("an unmatched route's 404 includes a documentationUrl pointing at /api/v2/docs", async () => {
		// Genuinely unmatched route — Nest 404s it itself, unlike /test/nest-exception's deliberate throw.
		const res = await request.get("/this-path-matches-no-route");
		expect(res.status).toBe(404);
		expect(res.body.documentationUrl).toMatch(
			/^https?:\/\/[^/]+\/api\/v2\/docs$/,
		);
	});

	it("a resource-not-found 404 (NotFoundError) does not include a documentationUrl", async () => {
		const res = await request.get("/test/not-found");
		expect(res.status).toBe(404);
		expect(res.body).not.toHaveProperty("documentationUrl");
	});
});

describe("DomainErrorFilter: the request context's traceId (6n D26)", () => {
	const UUID = /^[0-9a-f-]{36}$/i;

	let app: INestApplication;
	let request: ReturnType<typeof supertest>;
	/** Logger lines as Pino would write them, context mixin included; console.error lines raw. */
	let lines: Record<string, unknown>[];

	beforeAll(async () => {
		const moduleRef = await Test.createTestingModule({
			imports: [TestModule, ContextTestModule],
		}).compile();
		app = moduleRef.createNestApplication();
		await app.listen(0);
		request = supertest(app.getHttpServer());
	});

	afterAll(async () => {
		await app.close();
	});

	beforeEach(() => {
		contextsSeen.length = 0;
		lines = [];
		for (const level of ["debug", "info", "warn", "error"] as const) {
			vi.spyOn(getPinoLogger(), level).mockImplementation((data) => {
				lines.push({ level, ...contextMixin(), ...data });
			});
		}
		vi.spyOn(console, "error").mockImplementation((data) => {
			lines.push({ level: "console.error", ...data });
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	function contextTraceId(url: string): string {
		const ids = new Set(
			contextsSeen
				.filter((seen) => seen.url === url)
				.map(({ traceId }) => traceId),
		);
		expect(ids.size).toBe(1);
		const [traceId] = ids;
		expect(traceId).toMatch(UUID);
		return traceId as string;
	}

	function failureLines() {
		return lines.filter(({ level }) => level !== "info");
	}

	it.each([
		["domain-4xx", 409, null],
		["domain-5xx", 500, "error"],
		["invalid-locale", 400, null],
		["http-exception", 404, null],
		["plain-error", 500, "console.error"],
	] as const)(
		"%s: the body and every line carry the context's traceId",
		async (kind, status, level) => {
			const url = `/context/throw/${kind}`;

			const res = await request.get(url);

			expect(res.status).toBe(status);
			const traceId = contextTraceId(url);
			expect(res.body.error.traceId).toBe(traceId);
			expect(failureLines().map((line) => line.level)).toEqual(
				level === null ? [] : [level],
			);
			expect(lines[0].msg).toBe("handler line");
			for (const line of lines) {
				expect(line.traceId).toBe(traceId);
			}
		},
	);

	it.each([
		["guard 401", "/context/guarded", 401],
		["pipe 400", "/context/piped/not-a-uuid", 400],
	])("a %s carries the context's traceId", async (_label, url, status) => {
		const res = await request.get(url);

		expect(res.status).toBe(status);
		expect(res.body.error.traceId).toBe(contextTraceId(url));
	});

	it.each([
		["a failing handler", 4, 409],
		["an oversized file", 64, 413],
	])("a multipart request keeps its context: %s", async (_l, size, status) => {
		const res = await request
			.post("/context/upload")
			.attach("file", Buffer.alloc(size, 0x61), "file.txt");

		expect(res.status).toBe(status);
		expect(res.body.error.traceId).toBe(contextTraceId("/context/upload"));
	});

	it("two requests at once each carry their own context's traceId", async () => {
		const urls = ["/context/throw/domain-5xx", "/context/throw/plain-error"];

		const responses = await Promise.all(urls.map((url) => request.get(url)));

		const bodyIds = responses.map((res) => res.body.error.traceId);
		expect(bodyIds).toEqual(urls.map(contextTraceId));
		expect(bodyIds[0]).not.toBe(bodyIds[1]);
		const lineIds = ["error", "console.error"].map(
			(level) => lines.find((line) => line.level === level)?.traceId,
		);
		expect(lineIds).toEqual(bodyIds);
	});

	describe("with no request context", () => {
		it("an unmatched route gets a generated UUID", async () => {
			const res = await request.get("/no-such-route");

			expect(res.status).toBe(404);
			expect(res.body.error.traceId).toMatch(UUID);
			expect(contextsSeen).toEqual([]);
		});

		it.each([
			["workflow-corrupted", "error"],
			["unknown", "console.error"],
		])("the body and the line share it for /test/%s", async (path, level) => {
			const res = await request.get(`/test/${path}`);

			expect(res.body.error.traceId).toMatch(UUID);
			expect(lines.map((line) => [line.level, line.traceId])).toEqual([
				[level, res.body.error.traceId],
			]);
		});

		it("two requests at once get different ids", async () => {
			const [first, second] = await Promise.all([
				request.get("/no-such-route"),
				request.get("/no-such-route"),
			]);

			expect(first.body.error.traceId).not.toBe(second.body.error.traceId);
		});
	});
});
