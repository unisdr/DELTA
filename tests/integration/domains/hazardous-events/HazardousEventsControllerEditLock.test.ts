import "../../db/setup";
import "reflect-metadata";
import fs from "node:fs";
import path from "node:path";

import { Test, type TestingModule } from "@nestjs/testing";
import { type ExecutionContext, type INestApplication } from "@nestjs/common";
import supertest from "supertest";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { eq } from "drizzle-orm";

import { dr } from "~/db.server";
import { apiKeyTable } from "~/drizzle/schema/apiKeyTable";
import { userCountryAccountsTable } from "~/drizzle/schema/userCountryAccountsTable";
import { auditLogsTable } from "~/drizzle/schema/auditLogsTable";
import { hazardousEventTable } from "~/drizzle/schema/hazardousEventTable";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import { hazardousEventAttachmentTable } from "~/domains/hazardous-events/infrastructure/hazardousEventAttachmentTable";
import { hazardousEventSpatialObservationTable } from "~/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationTable";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import { AddHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment";
import { DeleteHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/DeleteHazardousEvent";
import { DeleteHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment";
import { RecordSpatialObservationUseCase } from "~/domains/hazardous-events/application/use-cases/RecordSpatialObservation";
import { UpdateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/UpdateHazardousEvent";
import { GetHazardousEventByIdUseCase } from "~/domains/hazardous-events/application/use-cases/GetHazardousEventById";
import { CoreModule } from "~/infrastructure/CoreModule.server";
import {
	contextMixin,
	getPinoLogger,
	LOG_SERIALIZERS,
} from "~/infrastructure/logging/PinoLogger.server";
import { HAZARDOUS_EVENT_REPOSITORY } from "~/domains/hazardous-events/infrastructure/HazardousEventRepositoryToken";
import { ApiKeyOrSessionAuthGuard } from "~/infrastructure/guards";
import { getRequestContext } from "~/utils/requestContext.server";
import { insertTenant, insertUser } from "../notices/testHelpers";
import { seedSpecificHazard } from "../../db/models/hazardousEventTestHelpers";

const BASE = "/api/v2/hazardous-events";
const LOCKED = ["SUBMITTED", "APPROVED", "PUBLISHED"] as const;
const LEVELS = ["debug", "info", "warn", "error"] as const;

interface LogLine {
	level: (typeof LEVELS)[number] | "console.error";
	/** A logger line as Pino would write it, context mixin included; a console.error line raw. */
	data: Record<string, unknown>;
}

function recordLogs(): LogLine[] {
	const lines: LogLine[] = [];
	for (const level of LEVELS) {
		vi.spyOn(getPinoLogger(), level).mockImplementation((data) => {
			lines.push({ level, data: { ...contextMixin(), ...data } });
		});
	}
	vi.spyOn(console, "error").mockImplementation((data) => {
		lines.push({ level: "console.error", data });
	});
	return lines;
}

/** Records each request's context traceId in the first guard, so every later failure is covered. */
function recordContexts(): (string | undefined)[] {
	const traceIds: (string | undefined)[] = [];
	const original = ApiKeyOrSessionAuthGuard.prototype.canActivate;
	vi.spyOn(
		ApiKeyOrSessionAuthGuard.prototype,
		"canActivate",
	).mockImplementation(function (
		this: ApiKeyOrSessionAuthGuard,
		context: ExecutionContext,
	) {
		traceIds.push(getRequestContext()?.traceId);
		return original.call(this, context);
	});
	return traceIds;
}

function failures(lines: readonly LogLine[]): readonly LogLine[] {
	return lines.filter(({ level }) => level !== "debug" && level !== "info");
}

async function createApiKey(tenantId: string, role?: string): Promise<string> {
	const userId = await insertUser();
	const secret = `delta_key_${crypto.randomUUID()}`;
	await dr.insert(apiKeyTable).values({
		secret,
		name: "Edit lock API key",
		managedByUserId: userId,
		countryAccountsId: tenantId,
	});
	if (role) {
		await dr
			.insert(userCountryAccountsTable)
			.values({ userId, countryAccountsId: tenantId, role });
	}
	return secret;
}

function uploadRoot(tenantId: string): string {
	return path.resolve(process.cwd(), "uploads", `tenant-${tenantId}`);
}

function uploadedFiles(tenantId: string, eventId: string): string[] {
	const dir = path.join(uploadRoot(tenantId), "hazardous-event", eventId);
	return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

describe("HazardousEventsController: edit lock and corrupt workflow (6n)", () => {
	let app: INestApplication;
	let moduleRef: TestingModule;
	let request: ReturnType<typeof supertest>;
	let specificHazardId: string;

	let tenantA: string;
	let tenantB: string;
	let adminA: string;
	let validatorA: string;
	let collectorA: string;
	let viewerA: string;
	let noRoleA: string;
	let adminB: string;

	beforeAll(async () => {
		moduleRef = await Test.createTestingModule({
			imports: [CoreModule],
		}).compile();
		app = moduleRef.createNestApplication();
		app.setGlobalPrefix("/api/v2");
		await app.init();
		await app.listen(0);
		request = supertest(app.getHttpServer());

		tenantA = await insertTenant();
		tenantB = await insertTenant();
		adminA = await createApiKey(tenantA, "admin");
		validatorA = await createApiKey(tenantA, "data-validator");
		collectorA = await createApiKey(tenantA, "data-collector");
		viewerA = await createApiKey(tenantA, "data-viewer");
		noRoleA = await createApiKey(tenantA);
		adminB = await createApiKey(tenantB, "admin");
		specificHazardId = await seedSpecificHazard();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await app.close();
		await moduleRef.close();
		for (const tenantId of [tenantA, tenantB]) {
			fs.rmSync(uploadRoot(tenantId), { recursive: true, force: true });
		}
	});

	/** A DRAFT event with one stored file attachment. */
	async function seedDraft(key = adminA) {
		const created = await request.post(BASE).set("X-Auth", key).send({
			specificHazardId,
			startDate: "2026-01-01",
			endDate: "2026-01-05",
			recordOriginator: "Edit lock agency",
			description: "Original",
		});
		expect(created.status).toBe(201);
		const id: string = created.body.id;
		const file = await request
			.post(`${BASE}/${id}/attachments/files`)
			.set("X-Auth", key)
			.attach("file", Buffer.from("%PDF-1.4 original"), "original.pdf");
		expect(file.status).toBe(201);
		return { id, attachmentId: file.body.id as string };
	}

	/** SUBMITTED with a null submitted pair breaks WorkflowInstance's invariants. */
	async function seedCorrupt(key = adminA) {
		const seeded = await seedDraft(key);
		const [row] = await dr
			.update(workflowInstanceTable)
			.set({ status: "SUBMITTED" })
			.where(eq(workflowInstanceTable.entityId, seeded.id))
			.returning({ id: workflowInstanceTable.id });
		return { ...seeded, workflowRowId: row.id };
	}

	it("GET /:id asks for a corrupt workflow to degrade, explicitly", async () => {
		const { id } = await seedDraft();
		const execute = vi.spyOn(
			moduleRef.get(GetHazardousEventByIdUseCase),
			"execute",
		);

		const res = await request.get(`${BASE}/${id}`).set("X-Auth", adminA);

		expect(res.status).toBe(200);
		expect(execute).toHaveBeenCalledWith({
			id,
			tenantId: tenantA,
			onCorruptWorkflow: "degrade",
		});
	});

	/** Valid attribution pairs for each locked status (WorkflowInstance.create). */
	async function seedLocked(status: (typeof LOCKED)[number], key = adminA) {
		const seeded = await seedDraft(key);
		const userId = await insertUser();
		const at = new Date();
		const pairs = {
			SUBMITTED: { submittedByUserId: userId, submittedAt: at },
			APPROVED: {
				validatedByUserId: userId,
				validatedAt: at,
				approvedByUserId: userId,
				approvedAt: at,
			},
			PUBLISHED: {
				validatedByUserId: userId,
				validatedAt: at,
				publishedByUserId: userId,
				publishedAt: at,
			},
		};
		await dr
			.update(workflowInstanceTable)
			.set({ status, ...pairs[status] })
			.where(eq(workflowInstanceTable.entityId, seeded.id));
		return seeded;
	}

	/** Everything a refused request must leave unchanged. */
	async function snapshot(id: string, tenantId = tenantA) {
		return {
			event: await dr
				.select()
				.from(hazardousEventTable)
				.where(eq(hazardousEventTable.id, id)),
			workflow: await dr
				.select()
				.from(workflowInstanceTable)
				.where(eq(workflowInstanceTable.entityId, id)),
			attachments: await dr
				.select()
				.from(hazardousEventAttachmentTable)
				.where(eq(hazardousEventAttachmentTable.hazardousEventId, id)),
			observations: await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id)),
			audit: await dr
				.select()
				.from(auditLogsTable)
				.where(eq(auditLogsTable.recordId, id)),
			files: uploadedFiles(tenantId, id),
		};
	}

	interface Target {
		id: string;
		attachmentId: string;
	}

	const put = (key: string, id: string) =>
		request
			.put(`${BASE}/${id}`)
			.set("X-Auth", key)
			.send({ description: "Changed" });
	const upload = (key: string, id: string) =>
		request
			.post(`${BASE}/${id}/attachments/files`)
			.set("X-Auth", key)
			.attach("file", Buffer.from("%PDF-1.4 new"), "new.pdf");
	const getOne = (key: string, id: string) =>
		request.get(`${BASE}/${id}`).set("X-Auth", key);
	const remove = (key: string, id: string) =>
		request.delete(`${BASE}/${id}`).set("X-Auth", key);

	const EDITS: [string, (key: string, target: Target) => supertest.Test][] = [
		["PUT", (key, { id }) => put(key, id)],
		[
			"spatial",
			(key, { id }) =>
				request
					.post(`${BASE}/${id}/spatial-observations`)
					.set("X-Auth", key)
					.send({ geometries: [], divisionIds: [] }),
		],
		["file", (key, { id }) => upload(key, id)],
		[
			"link",
			(key, { id }) =>
				request
					.post(`${BASE}/${id}/attachments/links`)
					.set("X-Auth", key)
					.send({ title: "New", url: "https://example.org/new" }),
		],
		[
			"attachment delete",
			(key, { id, attachmentId }) =>
				request
					.delete(`${BASE}/${id}/attachments/${attachmentId}`)
					.set("X-Auth", key),
		],
	];

	function expectCorruptEnvelope(
		res: supertest.Response,
		{ workflowRowId }: { workflowRowId: string },
	) {
		expect(res.status).toBe(500);
		expect(res.body.error.code).toBe("WORKFLOW_INSTANCE_CORRUPTED");
		expect(res.body.error).not.toHaveProperty("details");
		expectNoInternals(res, workflowRowId);
	}

	function expectNoInternals(res: supertest.Response, workflowRowId: string) {
		expect(res.text).not.toContain("requires submitted");
		expect(res.text).not.toContain(workflowRowId);
	}

	function expectCorruptWarn(line: LogLine, id: string) {
		expect(line.level).toBe("warn");
		expect(line.data.msg).toBe("hazardous_event.workflow_corrupted");
		expect(line.data.hazardousEventId).toBe(id);
		expect(line.data.err).toBeInstanceOf(WorkflowInstanceCorruptedError);
		expect(JSON.stringify(LOG_SERIALIZERS.err(line.data.err))).toContain(
			"requires submitted",
		);
	}

	describe.each(LOCKED)("a %s event", (status) => {
		it("answers 403 to each edit endpoint for an admin, changing nothing and logging no failure", async () => {
			const target = await seedLocked(status);
			const before = await snapshot(target.id);
			const lines = recordLogs();

			for (const [endpoint, send] of EDITS) {
				const res = await send(adminA, target);
				expect([endpoint, res.status, res.body.error?.code]).toEqual([
					endpoint,
					403,
					"FORBIDDEN",
				]);
				expect(res.body.error).not.toHaveProperty("details");
			}

			expect(await snapshot(target.id)).toEqual(before);
			expect(failures(lines)).toEqual([]);
		});

		it.each(["admin", "data-validator"] as const)(
			"lets a %s delete it with 204 (Decision #887)",
			async (role) => {
				const key = role === "admin" ? adminA : validatorA;
				const target = await seedLocked(status);

				const res = await remove(key, target.id);

				expect(res.status).toBe(204);
				const { event, workflow, attachments, files } = await snapshot(
					target.id,
				);
				expect([event, workflow, attachments, files]).toEqual([[], [], [], []]);
			},
		);

		it("answers 403 to a data-collector delete, changing nothing (Decision #887)", async () => {
			const target = await seedLocked(status);
			const before = await snapshot(target.id);

			const res = await remove(collectorA, target.id);

			expect(res.status).toBe(403);
			expect(res.body.error?.code).toBe("FORBIDDEN");
			expect(await snapshot(target.id)).toEqual(before);
		});
	});

	it.each(["DRAFT", "REVISION_REQUESTED"] as const)(
		"lets a data-collector delete a %s event with 204 (Decision #887)",
		async (status) => {
			const target = await seedDraft();
			if (status === "REVISION_REQUESTED") {
				const userId = await insertUser();
				await dr
					.update(workflowInstanceTable)
					.set({
						status: "REVISION_REQUESTED",
						submittedByUserId: userId,
						submittedAt: new Date(),
					})
					.where(eq(workflowInstanceTable.entityId, target.id));
			}

			const res = await remove(collectorA, target.id);

			expect(res.status).toBe(204);
			const { event, workflow, attachments, files } = await snapshot(target.id);
			expect([event, workflow, attachments, files]).toEqual([[], [], [], []]);
		},
	);

	describe("a corrupt event", () => {
		it.each(["admin", "data-collector"])(
			"answers 500 to each edit endpoint for a %s, changing nothing and logging one error each",
			async (role) => {
				const key = role === "admin" ? adminA : collectorA;
				const target = await seedCorrupt();
				const before = await snapshot(target.id);

				for (const [, send] of EDITS) {
					const lines = recordLogs();
					const res = await send(key, target);
					expectCorruptEnvelope(res, target);
					expect(failures(lines)).toHaveLength(1);
					const [{ level, data }] = failures(lines);
					expect(level).toBe("error");
					expect(data.err).toBeInstanceOf(WorkflowInstanceCorruptedError);
					expect(data.traceId).toBe(res.body.error.traceId);
					vi.restoreAllMocks();
				}

				expect(await snapshot(target.id)).toEqual(before);
			},
		);

		it("leaves no file behind when an upload is refused", async () => {
			const target = await seedCorrupt();
			const before = uploadedFiles(tenantA, target.id);
			expect(before).toHaveLength(1);

			const res = await upload(adminA, target.id);

			expectCorruptEnvelope(res, target);
			expect(uploadedFiles(tenantA, target.id)).toEqual(before);
		});

		it("is readable: 200, null status, the same properties as without a workflow row, one warn", async () => {
			const corrupt = await seedCorrupt();
			const rowless = await seedDraft();
			await dr
				.delete(workflowInstanceTable)
				.where(eq(workflowInstanceTable.entityId, rowless.id));
			const rowlessRes = await getOne(viewerA, rowless.id);
			const lines = recordLogs();

			const res = await getOne(viewerA, corrupt.id);

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({
				id: corrupt.id,
				description: "Original",
				workflowStatus: null,
			});
			expect(rowlessRes.body.workflowStatus).toBeNull();
			expect(Object.keys(res.body).sort()).toEqual(
				Object.keys(rowlessRes.body).sort(),
			);
			expectNoInternals(res, corrupt.workflowRowId);
			expect(failures(lines)).toHaveLength(1);
			expectCorruptWarn(failures(lines)[0], corrupt.id);
		});

		it("does not mix with a valid event read at the same time", async () => {
			const corrupt = await seedCorrupt();
			const valid = await seedDraft();
			const lines = recordLogs();

			const [corruptRes, validRes] = await Promise.all([
				getOne(adminA, corrupt.id),
				getOne(adminA, valid.id),
			]);

			expect([corruptRes.status, corruptRes.body.workflowStatus]).toEqual([
				200,
				null,
			]);
			expect([validRes.status, validRes.body.workflowStatus]).toEqual([
				200,
				"DRAFT",
			]);
			expect(failures(lines)).toHaveLength(1);
			expectCorruptWarn(failures(lines)[0], corrupt.id);
		});

		it.each(["admin", "data-validator"])(
			"can be deleted by a %s: 204, one warn, no error",
			async (role) => {
				const key = role === "admin" ? adminA : validatorA;
				const target = await seedCorrupt();
				const lines = recordLogs();

				const res = await remove(key, target.id);

				expect(res.status).toBe(204);
				const { event, workflow, attachments, files, audit } = await snapshot(
					target.id,
				);
				expect([event, workflow, attachments, files]).toEqual([[], [], [], []]);
				expect(
					audit.filter(
						({ action }) => action === "API: Delete hazardous event",
					),
				).toHaveLength(1);
				expect(failures(lines)).toHaveLength(1);
				expectCorruptWarn(failures(lines)[0], target.id);
			},
		);

		it("cannot be deleted by a data-collector: 403, nothing deleted, one warn", async () => {
			const target = await seedCorrupt();
			const before = await snapshot(target.id);
			const lines = recordLogs();

			const res = await remove(collectorA, target.id);

			expect(res.status).toBe(403);
			expect(await snapshot(target.id)).toEqual(before);
			expect(failures(lines)).toHaveLength(1);
			expectCorruptWarn(failures(lines)[0], target.id);
		});

		it("is deleted once by two admins at once, never with a 500", async () => {
			const target = await seedCorrupt();
			const otherAdminA = await createApiKey(tenantA, "admin");

			const responses = await Promise.all([
				remove(adminA, target.id),
				remove(otherAdminA, target.id),
			]);

			const statuses = responses.map(({ status }) => status);
			expect(statuses).toContain(204);
			expect(statuses.every((code) => code === 204 || code === 404)).toBe(true);
			const { event, audit } = await snapshot(target.id);
			expect(event).toEqual([]);
			expect(
				audit.filter(({ action }) => action === "API: Delete hazardous event"),
			).toHaveLength(1);
		});
	});

	it("answers 403 to a data-collector's delete of an event with no workflow row", async () => {
		const { id } = await seedDraft();
		await dr
			.delete(workflowInstanceTable)
			.where(eq(workflowInstanceTable.entityId, id));
		const before = await snapshot(id);
		const lines = recordLogs();

		const res = await remove(collectorA, id);

		expect(res.status).toBe(403);
		expect(await snapshot(id)).toEqual(before);
		expect(failures(lines)).toEqual([]);
	});

	it.each(["locked", "corrupt"])(
		"answers every edit, read and delete by id for another tenant's %s event like an unknown id",
		async (kind) => {
			const foreign =
				kind === "locked"
					? await seedLocked("PUBLISHED", adminB)
					: await seedCorrupt(adminB);
			const unknown = { ...foreign, id: crypto.randomUUID() };
			const before = await snapshot(foreign.id, tenantB);
			const lines = recordLogs();
			const endpoints: [string, (typeof EDITS)[number][1]][] = [
				...EDITS,
				["GET", (key, { id }) => getOne(key, id)],
				["DELETE", (key, { id }) => remove(key, id)],
			];

			for (const [endpoint, send] of endpoints) {
				const res = await send(adminA, foreign);
				const unknownRes = await send(adminA, unknown);
				const { traceId: _t, timestamp: _ts, ...error } = res.body.error;
				expect([endpoint, res.status]).toEqual([endpoint, 404]);
				expect(unknownRes.status).toBe(404);
				expect(unknownRes.body.error).toMatchObject(error);
			}

			expect(await snapshot(foreign.id, tenantB)).toEqual(before);
			expect(failures(lines)).toEqual([]);
		},
	);

	it.each(["data-viewer", "no role"])(
		"answers 403 to every edit and delete of a DRAFT event for %s, calling no use case",
		async (role) => {
			const key = role === "data-viewer" ? viewerA : noRoleA;
			const target = await seedDraft();
			const before = await snapshot(target.id);
			const lines = recordLogs();
			const executes = [
				UpdateHazardousEventUseCase,
				RecordSpatialObservationUseCase,
				AddHazardousEventAttachmentUseCase,
				DeleteHazardousEventAttachmentUseCase,
				DeleteHazardousEventUseCase,
			].map((useCase) => vi.spyOn(useCase.prototype, "execute"));

			for (const [endpoint, send] of EDITS) {
				const res = await send(key, target);
				expect([endpoint, res.status]).toEqual([endpoint, 403]);
			}
			expect((await remove(key, target.id)).status).toBe(403);

			for (const execute of executes) {
				expect(execute).not.toHaveBeenCalled();
			}
			expect(await snapshot(target.id)).toEqual(before);
			expect(failures(lines)).toEqual([]);
		},
	);

	it("validates the request before the lock: 400, 422, 422 and 413", async () => {
		const { id } = await seedLocked("PUBLISHED");
		const before = await snapshot(id);

		const malformedId = await put(adminA, "not-a-uuid");
		const invalidBody = await put(adminA, id).send({ specificHazardId: null });
		const noFile = await request
			.post(`${BASE}/${id}/attachments/files`)
			.set("X-Auth", adminA)
			.field("title", "No file");
		const oversized = await request
			.post(`${BASE}/${id}/attachments/files`)
			.set("X-Auth", adminA)
			.attach("file", Buffer.alloc(10 * 1024 * 1024 + 1, 0x61), "big.pdf");

		expect(malformedId.status).toBe(400);
		expect(invalidBody.status).toBe(422);
		expect(noFile.status).toBe(422);
		expect(oversized.status).toBe(413);
		expect(await snapshot(id)).toEqual(before);
	});

	it("refuses both of two edits at once on a locked event", async () => {
		const { id } = await seedLocked("APPROVED");
		const before = await snapshot(id);

		const responses = await Promise.all([put(adminA, id), put(adminA, id)]);

		expect(responses.map(({ status }) => status)).toEqual([403, 403]);
		expect(await snapshot(id)).toEqual(before);
	});

	it("answers 500 with distinct traceIds to two edits at once on a corrupt event", async () => {
		const target = await seedCorrupt();
		const before = await snapshot(target.id);
		const lines = recordLogs();

		const responses = await Promise.all([
			put(adminA, target.id),
			upload(collectorA, target.id),
		]);

		for (const res of responses) {
			expectCorruptEnvelope(res, target);
		}
		const traceIds = responses.map((res) => res.body.error.traceId);
		expect(new Set(traceIds).size).toBe(2);
		expect(failures(lines).map(({ level }) => level)).toEqual([
			"error",
			"error",
		]);
		expect(
			failures(lines)
				.map(({ data }) => data.traceId)
				.sort(),
		).toEqual(traceIds.sort());
		expect(await snapshot(target.id)).toEqual(before);
	});

	describe("the request context's traceId (6n D26)", () => {
		it("is in the body and the error line of a corrupt edit, and is the use case's own", async () => {
			const target = await seedCorrupt();
			const lines = recordLogs();
			const useCase = moduleRef.get(UpdateHazardousEventUseCase);
			const original = useCase.execute.bind(useCase);
			let contextTraceId: string | undefined;
			vi.spyOn(useCase, "execute").mockImplementation((command) => {
				contextTraceId = getRequestContext()?.traceId;
				return original(command);
			});

			const res = await put(adminA, target.id);

			expectCorruptEnvelope(res, target);
			expect(contextTraceId).toBeDefined();
			expect(res.body.error.traceId).toBe(contextTraceId);
			expect(
				failures(lines).map(({ level, data }) => [level, data.traceId]),
			).toEqual([["error", contextTraceId]]);
		});

		it("is in the warn, the console.error line and the body when a corrupt read fails later", async () => {
			const target = await seedCorrupt();
			const lines = recordLogs();
			const contexts = recordContexts();
			vi.spyOn(
				moduleRef.get(HAZARDOUS_EVENT_REPOSITORY),
				"findCurrentSpatialObservation",
			).mockRejectedValue(new Error("connection lost"));

			const res = await getOne(adminA, target.id);

			expect(res.status).toBe(500);
			expect(res.body.error.code).toBe("INTERNAL_ERROR");
			expect(contexts[0]).toBeDefined();
			expect(res.body.error.traceId).toBe(contexts[0]);
			expect(
				failures(lines).map(({ level, data }) => [level, data.traceId]),
			).toEqual([
				["warn", contexts[0]],
				["console.error", contexts[0]],
			]);
		});

		it.each([
			["an unauthenticated 401", 401, (id: string) => put("no-such-key", id)],
			["a permission 403", 403, (id: string) => put(viewerA, id)],
			["a 400 id", 400, (_id: string) => put(adminA, "not-a-uuid")],
			[
				"a 422 body",
				422,
				(id: string) => put(adminA, id).send({ specificHazardId: null }),
			],
			[
				"a 413 upload",
				413,
				(id: string) =>
					request
						.post(`${BASE}/${id}/attachments/files`)
						.set("X-Auth", adminA)
						.attach(
							"file",
							Buffer.alloc(10 * 1024 * 1024 + 1, 0x61),
							"big.pdf",
						),
			],
		])("is in the body of %s", async (_label, status, send) => {
			const { id } = await seedDraft();
			const contexts = recordContexts();

			const res = await send(id);

			expect(res.status).toBe(status);
			expect(contexts[0]).toBeDefined();
			expect(res.body.error.traceId).toBe(contexts[0]);
		});

		it("stays each tenant's own when two of them fail at once", async () => {
			const targetA = await seedCorrupt(adminA);
			const targetB = await seedCorrupt(adminB);
			const lines = recordLogs();
			const contexts = recordContexts();

			const [resA, resB] = await Promise.all([
				put(adminA, targetA.id),
				put(adminB, targetB.id),
			]);

			const idA = resA.body.error.traceId;
			const idB = resB.body.error.traceId;
			expect(idA).not.toBe(idB);
			expect([...contexts].sort()).toEqual([idA, idB].sort());
			const own = failures(lines).map(({ data }) => [
				data.tenantId,
				data.traceId,
			]);
			expect(own).toHaveLength(2);
			expect(own).toEqual(
				expect.arrayContaining([
					[tenantA, idA],
					[tenantB, idB],
				]),
			);
		});
	});
});
