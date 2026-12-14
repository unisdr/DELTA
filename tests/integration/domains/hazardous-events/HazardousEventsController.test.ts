import "../../db/setup";
import "reflect-metadata";
import fs from "node:fs";
import path from "node:path";

import { Test, type TestingModule } from "@nestjs/testing";
import { type INestApplication } from "@nestjs/common";
import supertest from "supertest";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";

import { dr } from "~/db.server";
import { apiKeyTable } from "~/drizzle/schema/apiKeyTable";
import { userCountryAccountsTable } from "~/drizzle/schema/userCountryAccountsTable";
import { eventTable } from "~/drizzle/schema/eventTable";
import { disasterEventTable } from "~/drizzle/schema/disasterEventTable";
import { auditLogsTable } from "~/drizzle/schema/auditLogsTable";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import { divisionTable } from "~/drizzle/schema/divisionTable";
import { sectorTable } from "~/drizzle/schema/sectorTable";
import { hazardousEventAttachmentTable } from "~/domains/hazardous-events/infrastructure/hazardousEventAttachmentTable";
import { CoreModule } from "~/infrastructure/CoreModule.server";
import { mountOpenApiDocs } from "~/init.server";
import { insertTenant, insertUser } from "../notices/testHelpers";
import { seedSpecificHazard } from "../../db/models/hazardousEventTestHelpers";

async function createApiKey(options: {
	userId: string;
	tenantId: string;
	role?: string;
}): Promise<string> {
	const secret = `delta_key_${crypto.randomUUID()}`;
	await dr.insert(apiKeyTable).values({
		secret,
		name: "Test API Key",
		managedByUserId: options.userId,
		countryAccountsId: options.tenantId,
	});

	if (options.role) {
		await dr.insert(userCountryAccountsTable).values({
			userId: options.userId,
			countryAccountsId: options.tenantId,
			role: options.role,
		});
	}

	return secret;
}

describe("HazardousEventsController", () => {
	let app: INestApplication;
	let moduleRef: TestingModule;
	let request: ReturnType<typeof supertest>;

	let tenantAId: string;
	let userAId: string;
	let apiKeyEditorA: string;
	let apiKeyViewerA: string;

	let tenantBId: string;
	let userBId: string;
	let apiKeyEditorB: string;

	let specificHazardId: string;

	beforeAll(async () => {
		moduleRef = await Test.createTestingModule({
			imports: [CoreModule],
		}).compile();

		app = moduleRef.createNestApplication();
		app.setGlobalPrefix("/api/v2");
		mountOpenApiDocs(app);
		await app.init();
		await app.listen(0);
		request = supertest(app.getHttpServer());

		tenantAId = await insertTenant();
		userAId = await insertUser();
		apiKeyEditorA = await createApiKey({
			userId: userAId,
			tenantId: tenantAId,
			role: "data-collector", // has EditData and ViewData
		});

		const viewerUserId = await insertUser();
		apiKeyViewerA = await createApiKey({
			userId: viewerUserId,
			tenantId: tenantAId,
			role: "data-viewer", // has ViewData only
		});

		tenantBId = await insertTenant();
		userBId = await insertUser();
		apiKeyEditorB = await createApiKey({
			userId: userBId,
			tenantId: tenantBId,
			role: "data-collector",
		});

		specificHazardId = await seedSpecificHazard();
	});

	afterAll(async () => {
		await app.close();
		await moduleRef.close();
	});

	describe("Authentication & Authorization Guards", () => {
		it("rejects unauthenticated requests with 401 Unauthorized", async () => {
			const resGet = await request.get("/api/v2/hazardous-events");
			expect(resGet.status).toBe(401);

			const resPost = await request.post("/api/v2/hazardous-events").send({});
			expect(resPost.status).toBe(401);

			const resInvalidKey = await request
				.get("/api/v2/hazardous-events")
				.set("X-Auth", "invalid-key");
			expect(resInvalidKey.status).toBe(401);
		});

		it("rejects mutating endpoints with 403 Forbidden when caller lacks EditData permission", async () => {
			const resPost = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyViewerA)
				.send({
					specificHazardId,
					startDate: "2026-01-01",
					endDate: "2026-01-02",
				});
			expect(resPost.status).toBe(403);

			const validUuid = crypto.randomUUID();
			const resPut = await request
				.put(`/api/v2/hazardous-events/${validUuid}`)
				.set("X-Auth", apiKeyViewerA)
				.send({ description: "Updated" });
			expect(resPut.status).toBe(403);

			const resDelete = await request
				.delete(`/api/v2/hazardous-events/${validUuid}`)
				.set("X-Auth", apiKeyViewerA);
			expect(resDelete.status).toBe(403);

			const resSpatial = await request
				.post(`/api/v2/hazardous-events/${validUuid}/spatial-observations`)
				.set("X-Auth", apiKeyViewerA)
				.send({ geometries: [], divisionIds: [] });
			expect(resSpatial.status).toBe(403);
		});

		it("rejects GET endpoints with 403 Forbidden when caller lacks ViewData permission", async () => {
			const noRoleUserId = await insertUser();
			const apiKeyNoRole = await createApiKey({
				userId: noRoleUserId,
				tenantId: tenantAId,
			});

			const resList = await request
				.get("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyNoRole);
			expect(resList.status).toBe(403);

			const resTaxonomy = await request
				.get("/api/v2/hazardous-events/taxonomy")
				.set("X-Auth", apiKeyNoRole);
			expect(resTaxonomy.status).toBe(403);

			const resDownload = await request
				.get(
					`/api/v2/hazardous-events/${crypto.randomUUID()}/attachments/${crypto.randomUUID()}/download`,
				)
				.set("X-Auth", apiKeyNoRole);
			expect(resDownload.status).toBe(403);
		});
	});

	describe("POST /api/v2/hazardous-events", () => {
		it("returns 422 Unprocessable Entity when request body fails zod validation", async () => {
			const res = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					// Missing required specificHazardId and startDate/endDate
					description: "Missing required fields",
				});

			expect(res.status).toBe(422);
			expect(res.body.error?.message).toBe("Validation failed");
			expect(res.body.error?.details).toBeDefined();
		});

		it("returns 422 Unprocessable Entity when recordOriginator is missing or blank", async () => {
			const resMissing = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-01-10",
					endDate: "2026-01-15",
				});

			expect(resMissing.status).toBe(422);
			expect(resMissing.body.error?.message).toBe("Validation failed");

			const resBlank = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-01-10",
					endDate: "2026-01-15",
					recordOriginator: "   ",
				});

			expect(resBlank.status).toBe(422);
			expect(resBlank.body.error?.message).toBe("Validation failed");
		});

		it("returns 422 Unprocessable Entity when dates fail flexible date format validation", async () => {
			const resInvalidMonth = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-100-44",
					endDate: "2026-01-44",
					recordOriginator: "National Disaster Agency",
					description: "Invalid date format",
				});

			expect(resInvalidMonth.status).toBe(422);
			expect(resInvalidMonth.body.error?.message).toBe("Validation failed");

			const resReversedDates = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-01-20",
					endDate: "2026-01-10",
					recordOriginator: "National Disaster Agency",
					description: "Start later than end",
				});

			expect(resReversedDates.status).toBe(422);
			expect(resReversedDates.body.error?.message).toBe("Validation failed");
		});

		it("creates a new event with 201 Created and ignores any payload tenantId", async () => {
			const res = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-01-10",
					endDate: "2026-01-15",
					recordOriginator: "National Disaster Agency",
					description: "Flood in District A",
					nationalSpecification: "Flash Flood",
					// Attempt to spoof tenant ID to tenant B
					tenantId: tenantBId,
					countryAccountsId: tenantBId,
				});

			expect(res.status).toBe(201);
			expect(res.body.id).toBeDefined();
			// Multi-tenancy check: Must be assigned to tenant A, not spoofed tenant B
			expect(res.body.tenantId).toBe(tenantAId);
			expect(res.body.createdByUserId).toBe(userAId);
			expect(res.body.workflowStatus).toBe("DRAFT");
			expect(res.body.description).toBe("Flood in District A");
			expect(res.body.recordOriginator).toBe("National Disaster Agency");
		});

		it("ignores removed fields (hazardDriverIds, fieldValues, customFieldValues)", async () => {
			const res = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-01-10",
					endDate: "2026-01-15",
					recordOriginator: "National Disaster Agency",
					description: "Ignore Removed Fields",
					hazardDriverIds: [crypto.randomUUID()],
					fieldValues: [
						{ hazardTypeFieldDefinitionId: crypto.randomUUID(), value: "v" },
					],
					customFieldValues: [
						{
							hazardTypeCustomFieldDefinitionId: crypto.randomUUID(),
							value: "cv",
						},
					],
				});

			expect(res.status).toBe(201);
			expect(res.body.hazardDriverIds).toEqual([]);
			expect(res.body.fieldValues).toEqual([]);
			expect(res.body.customFieldValues).toEqual([]);
		});
	});

	describe("GET /api/v2/hazardous-events", () => {
		it("returns 200 OK with list result and ADR-007 plain format, omitting unsupported form fields", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-01-10",
					endDate: "2026-01-15",
					recordOriginator: "National Disaster Agency",
					description: "List Item Check",
				});
			expect(createRes.status).toBe(201);

			const res = await request
				.get("/api/v2/hazardous-events?page=1&pageSize=10")
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body.items)).toBe(true);
			expect(typeof res.body.totalCount).toBe("number");
			expect(typeof res.body.unfilteredTotalCount).toBe("number");
			// Ensure no legacy envelope
			expect(res.body.ok).toBeUndefined();
			expect(res.body.res).toBeUndefined();
			// Ensure omitted fields are not returned in list items
			expect(res.body.items.length).toBeGreaterThan(0);
			for (const item of res.body.items) {
				expect(item).not.toHaveProperty("hazardDriverIds");
				expect(item).not.toHaveProperty("fieldValues");
				expect(item).not.toHaveProperty("customFieldValues");
			}
		});

		it("data-viewer role queries only receive approved/published events", async () => {
			const res = await request
				.get("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body.items)).toBe(true);
			for (const item of res.body.items) {
				expect(["APPROVED", "PUBLISHED"]).toContain(item.workflowStatus);
			}
		});
	});

	describe("GET /api/v2/hazardous-events/specific-hazards", () => {
		it("returns 200 OK with list of specific hazards", async () => {
			const res = await request
				.get("/api/v2/hazardous-events/specific-hazards")
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body)).toBe(true);
			expect(res.body.length).toBeGreaterThan(0);
			const found = res.body.find(
				(item: { id: string }) => item.id === specificHazardId,
			);
			expect(found).toBeDefined();
			expect(found.id).toBe(specificHazardId);
			expect(found.code).toBeDefined();
			expect(found.name).toBeDefined();
			expect(found.clusterId).toBeDefined();
		});

		it("allows access with ViewData permission (data-viewer role)", async () => {
			const res = await request
				.get("/api/v2/hazardous-events/specific-hazards")
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body)).toBe(true);
		});

		it("rejects unauthenticated requests with 401 Unauthorized", async () => {
			const res = await request.get(
				"/api/v2/hazardous-events/specific-hazards",
			);
			expect(res.status).toBe(401);
		});
	});

	describe("GET /api/v2/hazardous-events/taxonomy", () => {
		it("returns 200 OK with full taxonomy options", async () => {
			const res = await request
				.get("/api/v2/hazardous-events/taxonomy")
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body.types)).toBe(true);
			expect(Array.isArray(res.body.clusters)).toBe(true);
			expect(Array.isArray(res.body.specificHazards)).toBe(true);
			expect(res.body.types.length).toBeGreaterThan(0);
			expect(res.body.clusters.length).toBeGreaterThan(0);
			expect(res.body.specificHazards.length).toBeGreaterThan(0);
			const found = res.body.specificHazards.find(
				(item: { id: string }) => item.id === specificHazardId,
			);
			expect(found).toBeDefined();
		});

		it("allows access with ViewData permission (data-viewer role)", async () => {
			const res = await request
				.get("/api/v2/hazardous-events/taxonomy")
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(200);
		});

		it("rejects unauthenticated requests with 401 Unauthorized", async () => {
			const res = await request.get("/api/v2/hazardous-events/taxonomy");
			expect(res.status).toBe(401);
		});
	});

	describe("GET /api/v2/hazardous-events/:id", () => {
		it("returns 400 Bad Request if :id is not a valid UUID", async () => {
			const res = await request
				.get("/api/v2/hazardous-events/not-a-valid-uuid")
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(400);
		});

		it("returns 404 Not Found if event does not exist", async () => {
			const nonExistentId = crypto.randomUUID();
			const res = await request
				.get(`/api/v2/hazardous-events/${nonExistentId}`)
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(404);
		});

		it("returns 404 Not Found if event belongs to another tenant", async () => {
			// Create event in Tenant B
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorB)
				.send({
					specificHazardId,
					startDate: "2026-02-01",
					endDate: "2026-02-05",
					recordOriginator: "National Disaster Agency",
				});
			expect(createRes.status).toBe(201);
			const eventBId = createRes.body.id;

			// Tenant A tries to access event B
			const res = await request
				.get(`/api/v2/hazardous-events/${eventBId}`)
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(404);
		});

		it("returns 200 OK with event details for existing event in caller tenant", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-03-01",
					endDate: "2026-03-05",
					recordOriginator: "National Disaster Agency",
					description: "Detailed Event",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const res = await request
				.get(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(200);
			expect(res.body.id).toBe(eventId);
			expect(res.body.tenantId).toBe(tenantAId);
			expect(res.body.description).toBe("Detailed Event");
			expect(res.body.workflowStatus).toBe("DRAFT");
		});
	});

	describe("PUT /api/v2/hazardous-events/:id", () => {
		it("returns 400 Bad Request on invalid UUID", async () => {
			const res = await request
				.put("/api/v2/hazardous-events/invalid-uuid")
				.set("X-Auth", apiKeyEditorA)
				.send({ description: "Test" });

			expect(res.status).toBe(400);
		});

		it("returns 404 Not Found on nonexistent event", async () => {
			const nonExistentId = crypto.randomUUID();
			const res = await request
				.put(`/api/v2/hazardous-events/${nonExistentId}`)
				.set("X-Auth", apiKeyEditorA)
				.send({ description: "Test" });

			expect(res.status).toBe(404);
		});

		it("returns 422 Unprocessable Entity on invalid body payload", async () => {
			const res = await request
				.put(`/api/v2/hazardous-events/${crypto.randomUUID()}`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					startDate: "2026-04-20",
					endDate: "2026-04-10",
				});

			expect(res.status).toBe(422);
			expect(res.body.error?.message).toBe("Validation failed");
		});

		it("returns 422 Unprocessable Entity when attempting to set required fields to null or blank", async () => {
			const eventId = crypto.randomUUID();
			const invalidPayloads = [
				{ specificHazardId: null },
				{ specificHazardId: "" },
				{ startDate: null },
				{ startDate: "" },
				{ endDate: null },
				{ endDate: "" },
				{ recordOriginator: null },
				{ recordOriginator: "" },
				{ recordOriginator: "   " },
			];

			for (const payload of invalidPayloads) {
				const res = await request
					.put(`/api/v2/hazardous-events/${eventId}`)
					.set("X-Auth", apiKeyEditorA)
					.send(payload);

				expect(res.status).toBe(422);
				expect(res.body.error?.message).toBe("Validation failed");
			}
		});

		it("returns 200 OK on valid update", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-04-01",
					endDate: "2026-04-05",
					recordOriginator: "National Disaster Agency",
					description: "Before Update",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const updateRes = await request
				.put(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					description: "After Update",
					magnitude: "Category 3",
				});

			expect(updateRes.status).toBe(200);
			expect(updateRes.body.id).toBe(eventId);
			expect(updateRes.body.description).toBe("After Update");
			expect(updateRes.body.magnitude).toBe("Category 3");
			expect(updateRes.body).not.toHaveProperty("workflowStatus");
		});

		it("ignores removed fields (attachments, spatialObservation, hazardDriverIds, fieldValues, customFieldValues) and preserves existing sub-resources", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-04-01",
					endDate: "2026-04-05",
					recordOriginator: "National Disaster Agency",
					description: "Preserve Sub-Resources",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const addLinkRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Existing Report",
					url: "https://example.org/report",
				});
			expect(addLinkRes.status).toBe(201);

			const updateRes = await request
				.put(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					description: "Updated Core Only",
					hazardDriverIds: [crypto.randomUUID()],
					attachments: [],
					fieldValues: [{ fieldKey: "k", value: "v" }],
					customFieldValues: [{ fieldKey: "ck", value: "cv" }],
					spatialObservation: { geometries: [], divisionIds: [] },
				});

			expect(updateRes.status).toBe(200);
			expect(updateRes.body.description).toBe("Updated Core Only");

			const listAttachmentsRes = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyEditorA);
			expect(listAttachmentsRes.status).toBe(200);
			expect(listAttachmentsRes.body).toHaveLength(1);
			expect(listAttachmentsRes.body[0].title).toBe("Existing Report");
		});
	});

	describe("DELETE /api/v2/hazardous-events/:id", () => {
		it("returns 400 Bad Request on invalid UUID", async () => {
			const res = await request
				.delete("/api/v2/hazardous-events/invalid-uuid")
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(400);
		});

		it("returns 404 Not Found on nonexistent event", async () => {
			const nonExistentId = crypto.randomUUID();
			const res = await request
				.delete(`/api/v2/hazardous-events/${nonExistentId}`)
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(404);
		});

		it("returns 409 Conflict if event has dependent records", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-05-01",
					endDate: "2026-05-05",
					recordOriginator: "National Disaster Agency",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			// Insert dependent disaster event
			const [ev] = await dr
				.insert(eventTable)
				.values({})
				.returning({ id: eventTable.id });
			await dr.insert(disasterEventTable).values({
				id: ev.id,
				hazardousEventId: eventId,
				countryAccountsId: tenantAId,
			});

			const res = await request
				.delete(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(409);
			expect(res.body.error?.code).toBe("CONFLICT");
			expect(res.body.error?.message).toBeDefined();
			expect(res.body.error?.details).toBeUndefined();
		});

		it("returns 204 No Content when deleting an event without dependents", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-06-01",
					endDate: "2026-06-05",
					recordOriginator: "National Disaster Agency",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const deleteRes = await request
				.delete(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA);

			expect(deleteRes.status).toBe(204);
			expect(deleteRes.text).toBe("");

			// Verify event no longer exists
			const getRes = await request
				.get(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA);
			expect(getRes.status).toBe(404);
		});
	});

	describe("POST /api/v2/hazardous-events/:id/spatial-observations", () => {
		it("returns 201 Created on valid spatial observation with geometries and divisionIds", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-07-01",
					endDate: "2026-07-05",
					recordOriginator: "National Disaster Agency",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const obsRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					geometries: [],
					divisionIds: [],
				});

			expect(obsRes.status).toBe(201);
			expect(obsRes.body.id).toBeDefined();
			expect(obsRes.body.hazardousEventId).toBe(eventId);
			expect(obsRes.body.geometries).toEqual([]);
			expect(obsRes.body.divisionIds).toEqual([]);
		});

		it("ignores removed fields (observationTime, note, confirmReplace) if sent by a client", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-08-01",
					endDate: "2026-08-05",
					recordOriginator: "National Disaster Agency",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const obsRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					observationTime: "2020-01-01T00:00:00.000Z",
					note: "Should be ignored",
					confirmReplace: true,
					geometries: [],
					divisionIds: [],
				});

			expect(obsRes.status).toBe(201);
			expect(obsRes.body.note).toBeNull();
			expect(obsRes.body.observationTime).not.toBe("2020-01-01T00:00:00.000Z");
		});
	});

	describe("GET /api/v2/hazardous-events/:id/spatial-observations", () => {
		it("returns spatial observations newest-first with geometries, divisionIds, and resolved division names", async () => {
			const [div1] = await dr
				.insert(divisionTable)
				.values({
					countryAccountsId: tenantAId,
					name: { en: "Al Mahrah Governorate", ar: "المهرة" },
					level: 1,
				})
				.returning({ id: divisionTable.id });
			const [div2] = await dr
				.insert(divisionTable)
				.values({
					countryAccountsId: tenantAId,
					name: { en: "Ad Dali' Governorate", ar: "الضالع" },
					level: 1,
				})
				.returning({ id: divisionTable.id });

			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-09-01",
					endDate: "2026-09-05",
					recordOriginator: "National Disaster Agency",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const polygon = {
				type: "Polygon",
				coordinates: [
					[
						[44.0, 14.0],
						[45.0, 14.0],
						[45.0, 15.0],
						[44.0, 14.0],
					],
				],
			};
			const line = {
				type: "LineString",
				coordinates: [
					[44.0, 14.0],
					[46.0, 16.0],
				],
			};

			// Earlier empty observation
			const obs1 = await request
				.post(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					geometries: [],
					divisionIds: [],
				});
			expect(obs1.status).toBe(201);

			await new Promise((resolve) => setTimeout(resolve, 10));

			// Latest observation with geometries + divisions
			const obs2 = await request
				.post(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					geometries: [polygon, line],
					divisionIds: [div1.id, div2.id],
				});
			expect(obs2.status).toBe(201);

			// Readable by data-viewer (ViewData)
			const listRes = await request
				.get(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyViewerA);

			expect(listRes.status).toBe(200);
			expect(listRes.body).toHaveLength(2);

			// Index 0 is the latest observation
			expect(listRes.body[0].id).toBe(obs2.body.id);
			expect(listRes.body[0]).not.toHaveProperty("observationTime");
			expect(listRes.body[0]).not.toHaveProperty("note");
			expect(listRes.body[0].geometries).toHaveLength(2);
			expect(listRes.body[0].geometries.map((g: any) => g.type)).toEqual(
				expect.arrayContaining(["Polygon", "LineString"]),
			);
			expect(listRes.body[0].divisionIds).toEqual(
				expect.arrayContaining([div1.id, div2.id]),
			);
			expect(listRes.body[0].divisions).toEqual(
				expect.arrayContaining([
					{
						id: div1.id,
						name: { en: "Al Mahrah Governorate", ar: "المهرة" },
					},
					{
						id: div2.id,
						name: { en: "Ad Dali' Governorate", ar: "الضالع" },
					},
				]),
			);

			// Index 1 is the earlier observation
			expect(listRes.body[1].id).toBe(obs1.body.id);
			expect(listRes.body[1].divisions).toEqual([]);

			// Cross-tenant isolation -> 404
			const foreignRes = await request
				.get(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyEditorB);
			expect(foreignRes.status).toBe(404);

			// Invalid UUID -> 400
			const invalidRes = await request
				.get("/api/v2/hazardous-events/not-a-uuid/spatial-observations")
				.set("X-Auth", apiKeyViewerA);
			expect(invalidRes.status).toBe(400);
		});
	});

	describe("Hazardous Event Attachments (/api/v2/hazardous-events/:id/attachments)", () => {
		let eventId: string;

		beforeAll(async () => {
			const res = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-05-01",
					endDate: "2026-05-10",
					recordOriginator: "National Disaster Agency",
					description: "Event with attachments",
				});
			expect(res.status).toBe(201);
			eventId = res.body.id;
		});

		it("POST /attachments/links saves a link attachment into hazardous_event_attachment returning 201 Created", async () => {
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Situation Report #1",
					url: "https://example.org/sitrep-1",
				});

			expect(res.status).toBe(201);
			expect(res.body.id).toBeDefined();
			expect(res.body.hazardousEventId).toBe(eventId);
			expect(res.body.type).toBe("Link");
			expect(res.body.title).toBe("Situation Report #1");
			expect(res.body.url).toBe("https://example.org/sitrep-1");
			expect(res.body.tag).toBeNull();
			expect(res.body.fileKey).toBeNull();
			expect(res.body.fileName).toBeNull();
			expect(res.body.fileType).toBeNull();
			expect(res.body.fileSize).toBeNull();
			expect(res.body.createdAt).toBeDefined();
			expect(res.body.updatedAt).toBeDefined();
		});

		it("POST /attachments/files uploads a physical file via multipart/form-data and DELETE removes the physical file from disk", async () => {
			const fileBuffer = Buffer.from(
				"%PDF-1.4 sample PDF content for hazardous event",
			);
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("title", "Physical Uploaded Report")
				.attach("file", fileBuffer, "sample_report.pdf");

			expect(res.status).toBe(201);
			expect(res.body.id).toBeDefined();
			expect(res.body.hazardousEventId).toBe(eventId);
			expect(res.body.type).toBe("File");
			expect(res.body.title).toBe("Physical Uploaded Report");
			expect(res.body.fileName).toBe("sample_report.pdf");
			expect(res.body.fileType).toBe("application/pdf");
			expect(res.body.fileSize).toBe(fileBuffer.length);
			// Bare filename (`{uuid}__{name}`) matching he-preview's attachmentLink.ts contract
			expect(res.body.fileKey).toMatch(/^[0-9a-f-]{36}__sample_report\.pdf$/i);

			// Verify the physical file actually exists on disk under tenant/hazardous-event/eventId
			const absolutePath = path.resolve(
				process.cwd(),
				"uploads",
				`tenant-${tenantAId}`,
				"hazardous-event",
				eventId,
				res.body.fileKey,
			);
			expect(fs.existsSync(absolutePath)).toBe(true);

			// Delete it and verify physical file is cleaned up
			const deleteRes = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${res.body.id}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteRes.status).toBe(204);
			expect(fs.existsSync(absolutePath)).toBe(false);
		});

		it("DELETE also removes physical file on disk for bare-filename fileKeys persisted by he-preview", async () => {
			const bareFileKey = `${crypto.randomUUID()}__he_preview_file.pdf`;
			const eventUploadDir = path.resolve(
				process.cwd(),
				"uploads",
				`tenant-${tenantAId}`,
				"hazardous-event",
				eventId,
			);
			fs.mkdirSync(eventUploadDir, { recursive: true });
			const diskPath = path.resolve(eventUploadDir, bareFileKey);
			fs.writeFileSync(diskPath, Buffer.from("%PDF-1.4 from he-preview"));
			expect(fs.existsSync(diskPath)).toBe(true);

			const attId = crypto.randomUUID();
			await dr.insert(hazardousEventAttachmentTable).values({
				id: attId,
				hazardousEventId: eventId,
				type: "File",
				title: "HE Preview File",
				url: null,
				tag: null,
				fileKey: bareFileKey,
				fileName: "he_preview_file.pdf",
				fileType: "application/pdf",
				fileSize: 23,
			});

			const deleteRes = await request
				.delete(`/api/v2/hazardous-events/${eventId}/attachments/${attId}`)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteRes.status).toBe(204);
			expect(fs.existsSync(diskPath)).toBe(false);
		});

		it("preserves link attachment ID across PUT /api/v2/hazardous-events/:id so DELETE succeeds (#886)", async () => {
			const createLinkRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Survives PUT",
					url: "https://example.org/survives-put",
				});
			expect(createLinkRes.status).toBe(201);
			const attachmentId = createLinkRes.body.id as string;

			const putRes = await request
				.put(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA)
				.send({ description: "Updated after link added" });
			expect(putRes.status).toBe(200);

			const deleteRes = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteRes.status).toBe(204);

			const listRes = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyEditorA);
			expect(listRes.status).toBe(200);
			expect(
				listRes.body.some((a: { id: string }) => a.id === attachmentId),
			).toBe(false);
		});

		it("preserves file attachment ID across PUT /api/v2/hazardous-events/:id for download and DELETE (#886)", async () => {
			const fileBuffer = Buffer.from("%PDF-1.4 survives PUT download");
			const uploadRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("title", "File Survives PUT")
				.attach("file", fileBuffer, "survives_put.pdf");
			expect(uploadRes.status).toBe(201);
			const attachmentId = uploadRes.body.id as string;

			const putRes = await request
				.put(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA)
				.send({ description: "Updated after file uploaded" });
			expect(putRes.status).toBe(200);

			const downloadRes = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}/download`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(downloadRes.status).toBe(200);
			expect(Buffer.from(downloadRes.body)).toEqual(fileBuffer);

			const deleteRes = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteRes.status).toBe(204);
		});

		it("POST /attachments/files defaults title to original filename when omitted", async () => {
			const fileBuffer = Buffer.from("sample doc content");
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.attach("file", fileBuffer, "notes.doc");

			expect(res.status).toBe(201);
			expect(res.body.title).toBe("notes.doc");
			expect(res.body.fileName).toBe("notes.doc");

			// Cleanup
			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${res.body.id}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});

		it("POST /attachments/files rejects unsupported file extension with 422 Unprocessable Entity", async () => {
			const fileBuffer = Buffer.from("malicious binary content");
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("title", "Forbidden Executable")
				.attach("file", fileBuffer, "malware.exe");

			expect(res.status).toBe(422);
			expect(res.body.error?.message).toContain("Invalid file type");
		});

		it("POST /attachments/files missing file field rejects with 422 Unprocessable Entity", async () => {
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("title", "Only Title No File");

			expect(res.status).toBe(422);
			expect(res.body.error?.message).toContain("file is required");
		});

		it("GET lists all attachments for the event returning 200 OK", async () => {
			const res = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyEditorA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body)).toBe(true);
			expect(res.body.length).toBeGreaterThan(0);
			const attachment = res.body.find(
				(a: { title: string }) => a.title === "Situation Report #1",
			);
			expect(attachment).toBeDefined();
			expect(attachment.hazardousEventId).toBe(eventId);
			expect(attachment.type).toBe("Link");
			expect(attachment.url).toBe("https://example.org/sitrep-1");
			expect(attachment.tag).toBeNull();
		});

		it("GET returns File and Link attachments with type, url, tag, and nullable file fields matching he-preview", async () => {
			const fileAttId = crypto.randomUUID();
			const linkAttId = crypto.randomUUID();
			await dr.insert(hazardousEventAttachmentTable).values([
				{
					id: fileAttId,
					hazardousEventId: eventId,
					type: "File",
					title: "Tagged File",
					url: null,
					tag: [{ id: "tag-1", name: "Agriculture (Productive)" }],
					fileKey: "2e86cf39-382f-4f51-a6dc-34036a0a101c__report.pdf",
					fileName: "report.pdf",
					fileType: "application/pdf",
					fileSize: 680093,
				},
				{
					id: linkAttId,
					hazardousEventId: eventId,
					type: "Link",
					title: "External Reference",
					url: "https://abc.com",
					tag: [
						{ id: "tag-2", name: "Community infrastructure (Infrastructures)" },
					],
					fileKey: null,
					fileName: null,
					fileType: null,
					fileSize: null,
				},
			]);

			const res = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(200);

			const fileAtt = res.body.find((a: any) => a.id === fileAttId);
			expect(fileAtt).toMatchObject({
				id: fileAttId,
				hazardousEventId: eventId,
				type: "File",
				title: "Tagged File",
				url: null,
				tag: [{ id: "tag-1", name: "Agriculture (Productive)" }],
				fileKey: "2e86cf39-382f-4f51-a6dc-34036a0a101c__report.pdf",
				fileName: "report.pdf",
				fileType: "application/pdf",
				fileSize: 680093,
			});

			const linkAtt = res.body.find((a: any) => a.id === linkAttId);
			expect(linkAtt).toMatchObject({
				id: linkAttId,
				hazardousEventId: eventId,
				type: "Link",
				title: "External Reference",
				url: "https://abc.com",
				tag: [
					{ id: "tag-2", name: "Community infrastructure (Infrastructures)" },
				],
				fileKey: null,
				fileName: null,
				fileType: null,
				fileSize: null,
			});

			// Downloading a Link attachment returns 404 (no physical file)
			const downloadLinkRes = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${linkAttId}/download`,
				)
				.set("X-Auth", apiKeyViewerA);
			expect(downloadLinkRes.status).toBe(404);
		});

		it("GET /taxonomy exposes level-2 sectors and POST /:id/attachments creates Link and File attachments with server-resolved tagIds", async () => {
			const [parentSector] = await dr
				.insert(sectorTable)
				.values({
					level: 1,
					name: { en: "Productive" },
				})
				.returning({ id: sectorTable.id });

			const [childSector] = await dr
				.insert(sectorTable)
				.values({
					parentId: parentSector.id,
					level: 2,
					name: { en: "Agriculture" },
				})
				.returning({ id: sectorTable.id });

			// 1. GET /taxonomy includes level-2 sector formatted with parent name and excludes level-1 parent
			const taxRes = await request
				.get("/api/v2/hazardous-events/taxonomy")
				.set("X-Auth", apiKeyViewerA);
			expect(taxRes.status).toBe(200);
			expect(Array.isArray(taxRes.body.sectors)).toBe(true);
			expect(taxRes.body.sectors).toEqual(
				expect.arrayContaining([
					{ id: childSector.id, name: "Agriculture (Productive)" },
				]),
			);
			expect(
				taxRes.body.sectors.some((s: any) => s.id === parentSector.id),
			).toBe(false);

			// 2. POST /attachments/links with tagIds resolves canonical { id, name } server-side
			const linkRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "UNDRR Report",
					url: "https://example.org/report",
					tagIds: [childSector.id],
				});
			expect(linkRes.status).toBe(201);
			expect(linkRes.body).toMatchObject({
				hazardousEventId: eventId,
				type: "Link",
				title: "UNDRR Report",
				url: "https://example.org/report",
				tag: [{ id: childSector.id, name: "Agriculture (Productive)" }],
				fileKey: null,
				fileName: null,
				fileType: null,
				fileSize: null,
			});

			// 3. POST /attachments/files multipart upload with tagIds resolves canonical tag
			const fileRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("title", "Tagged Upload")
				.field("tagIds", JSON.stringify([childSector.id]))
				.attach("file", Buffer.from("pdf bytes"), "tagged.pdf");
			expect(fileRes.status).toBe(201);
			expect(fileRes.body).toMatchObject({
				type: "File",
				title: "Tagged Upload",
				url: null,
				tag: [{ id: childSector.id, name: "Agriculture (Productive)" }],
				fileName: "tagged.pdf",
			});

			// 4. Rejects unsafe non-http(s) URL with 422
			const badUrlRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "XSS Link",
					url: "javascript:alert(1)",
				});
			expect(badUrlRes.status).toBe(422);

			// 5. Rejects level-1 sector id in tagIds with 422 (must be level 2)
			const badTagRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Wrong Level Tag",
					url: "https://example.org/ok",
					tagIds: [parentSector.id],
				});
			expect(badTagRes.status).toBe(422);

			// 6. DELETE Link attachment returns 204 cleanly
			const delLinkRes = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${linkRes.body.id}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(delLinkRes.status).toBe(204);

			// Cleanup uploaded file
			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${fileRes.body.id}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});

		it("GET allows data-viewer role with ViewData permission", async () => {
			const res = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(200);
			expect(Array.isArray(res.body)).toBe(true);
		});

		it("POST /attachments/links rejects with 422 when required fields are missing", async () => {
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Missing url",
				});

			expect(res.status).toBe(422);
			expect(res.body.error?.message).toBe("Validation failed");
		});

		it("POST /attachments/links and /files reject with 403 when caller lacks EditData permission", async () => {
			const resLink = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyViewerA)
				.send({
					title: "Attempted by viewer",
					url: "https://example.org/viewer",
				});
			expect(resLink.status).toBe(403);

			const resFile = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyViewerA)
				.attach("file", Buffer.from("x"), "viewer.pdf");
			expect(resFile.status).toBe(403);
		});

		it("rejects operations on nonexistent or cross-tenant event with 404 Not Found", async () => {
			const nonExistentId = crypto.randomUUID();
			const resGet = await request
				.get(`/api/v2/hazardous-events/${nonExistentId}/attachments`)
				.set("X-Auth", apiKeyEditorA);
			expect(resGet.status).toBe(404);

			// Cross-tenant access attempt by tenant B
			const resCrossTenant = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyEditorB);
			expect(resCrossTenant.status).toBe(404);

			const resPostCrossTenant = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorB)
				.send({
					title: "Cross tenant attempt",
					url: "https://example.org/cross-tenant",
				});
			expect(resPostCrossTenant.status).toBe(404);
		});

		it("rejects unauthenticated requests with 401 Unauthorized", async () => {
			const resGet = await request.get(
				`/api/v2/hazardous-events/${eventId}/attachments`,
			);
			expect(resGet.status).toBe(401);

			const resPostLink = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.send({});
			expect(resPostLink.status).toBe(401);

			const resPostFile = await request.post(
				`/api/v2/hazardous-events/${eventId}/attachments/files`,
			);
			expect(resPostFile.status).toBe(401);
		});

		it("DELETE removes an attachment returning 204 No Content", async () => {
			// First, create a link attachment to delete
			const createRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Attachment To Delete",
					url: "https://example.org/to-delete",
				});
			expect(createRes.status).toBe(201);
			const attachmentId = createRes.body.id;

			// Delete it
			const deleteRes = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteRes.status).toBe(204);

			// Verify it's no longer listed
			const listRes = await request
				.get(`/api/v2/hazardous-events/${eventId}/attachments`)
				.set("X-Auth", apiKeyEditorA);
			expect(listRes.status).toBe(200);
			const found = listRes.body.find(
				(a: { id: string }) => a.id === attachmentId,
			);
			expect(found).toBeUndefined();
		});

		it("DELETE returns 404 when attachment does not exist", async () => {
			const nonExistentAttachmentId = crypto.randomUUID();
			const res = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${nonExistentAttachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(res.status).toBe(404);
		});

		it("DELETE returns 404 on cross-tenant event or attachment", async () => {
			// Create attachment under tenant A
			const createRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({
					title: "Tenant A Attachment",
					url: "https://example.org/tenant-a",
				});
			const attachmentId = createRes.body.id;

			// Tenant B attempts to delete Tenant A's attachment
			const res = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorB);
			expect(res.status).toBe(404);
		});

		it("DELETE returns 400 when :id or :attachmentId is not a UUID", async () => {
			const resBadEventId = await request
				.delete(
					`/api/v2/hazardous-events/not-a-uuid/attachments/${crypto.randomUUID()}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(resBadEventId.status).toBe(400);

			const resBadAttachmentId = await request
				.delete(`/api/v2/hazardous-events/${eventId}/attachments/not-a-uuid`)
				.set("X-Auth", apiKeyEditorA);
			expect(resBadAttachmentId.status).toBe(400);
		});

		it("DELETE returns 403 when caller lacks EditData permission", async () => {
			const res = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${crypto.randomUUID()}`,
				)
				.set("X-Auth", apiKeyViewerA);
			expect(res.status).toBe(403);
		});

		it("DELETE returns 401 when unauthenticated", async () => {
			const res = await request.delete(
				`/api/v2/hazardous-events/${eventId}/attachments/${crypto.randomUUID()}`,
			);
			expect(res.status).toBe(401);
		});

		it("GET :id/attachments/:attachmentId/download streams the attachment binary file returning 200 OK", async () => {
			const fileBuffer = Buffer.from(
				"%PDF-1.4 sample PDF for download verification",
			);
			const createRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("title", "Downloadable Report")
				.attach("file", fileBuffer, "download_test.pdf");

			expect(createRes.status).toBe(201);
			const attachmentId = createRes.body.id;

			const downloadRes = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}/download`,
				)
				.set("X-Auth", apiKeyEditorA);

			expect(downloadRes.status).toBe(200);
			expect(downloadRes.headers["content-type"]).toBe("application/pdf");
			expect(downloadRes.headers["content-disposition"]).toContain(
				'attachment; filename="download_test.pdf"',
			);
			expect(downloadRes.body).toEqual(fileBuffer);

			// Clean up
			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});

		it("GET :id/attachments/:attachmentId/download allows data-viewer role with ViewData permission", async () => {
			const fileBuffer = Buffer.from("sample content for viewer");
			const createRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.attach("file", fileBuffer, "viewer_test.pdf");

			expect(createRes.status).toBe(201);
			const attachmentId = createRes.body.id;

			const downloadRes = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}/download`,
				)
				.set("X-Auth", apiKeyViewerA);

			expect(downloadRes.status).toBe(200);
			expect(downloadRes.body).toEqual(fileBuffer);

			// Clean up
			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});

		it("GET :id/attachments/:attachmentId/download returns 404 for nonexistent or cross-tenant attachment", async () => {
			const nonExistentAttachmentId = crypto.randomUUID();
			const res = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${nonExistentAttachmentId}/download`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(res.status).toBe(404);

			// Cross-tenant access attempt by tenant B
			const fileBuffer = Buffer.from("tenant a private file");
			const createRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.attach("file", fileBuffer, "private.pdf");
			const attachmentId = createRes.body.id;

			const resCrossTenant = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}/download`,
				)
				.set("X-Auth", apiKeyEditorB);
			expect(resCrossTenant.status).toBe(404);

			// Clean up
			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});

		it("GET :id/attachments/:attachmentId/download returns 404 when physical file is missing from storage", async () => {
			const attachmentId = crypto.randomUUID();
			await dr.insert(hazardousEventAttachmentTable).values({
				id: attachmentId,
				hazardousEventId: eventId,
				type: "File",
				title: "Missing File Metadata",
				url: null,
				tag: null,
				fileKey: `/uploads/tenant-${tenantAId}/hazardous-event/${eventId}/does-not-exist.pdf`,
				fileName: "does-not-exist.pdf",
				fileType: "application/pdf",
				fileSize: 256,
			});

			const downloadRes = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}/download`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(downloadRes.status).toBe(404);

			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});

		it("GET :id/attachments/:attachmentId/download returns 400 when :id or :attachmentId is not a UUID", async () => {
			const resBadEventId = await request
				.get(
					`/api/v2/hazardous-events/not-a-uuid/attachments/${crypto.randomUUID()}/download`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(resBadEventId.status).toBe(400);

			const resBadAttachmentId = await request
				.get(
					`/api/v2/hazardous-events/${eventId}/attachments/not-a-uuid/download`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(resBadAttachmentId.status).toBe(400);
		});

		it("GET :id/attachments/:attachmentId/download rejects unauthenticated requests with 401 Unauthorized", async () => {
			const res = await request.get(
				`/api/v2/hazardous-events/${eventId}/attachments/${crypto.randomUUID()}/download`,
			);
			expect(res.status).toBe(401);
		});

		it("POST /attachments/files rejects files exceeding 10MB with 413 Payload Too Large", async () => {
			const oversizedBuffer = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
			const res = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.attach("file", oversizedBuffer, "too_large.pdf");
			expect(res.status).toBe(413);
		});

		it("POST /attachments/files with duplicate id returns 409 Conflict and cleans up physical file", async () => {
			const duplicateId = crypto.randomUUID();
			const eventUploadDir = path.resolve(
				process.cwd(),
				"uploads",
				`tenant-${tenantAId}`,
				"hazardous-event",
				eventId,
			);

			const firstRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("id", duplicateId)
				.field("title", "Original")
				.attach("file", Buffer.from("%PDF-1.4 original"), "original.pdf");
			expect(firstRes.status).toBe(201);

			const filesBefore = fs.existsSync(eventUploadDir)
				? fs.readdirSync(eventUploadDir)
				: [];

			const dupRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.field("id", duplicateId)
				.field("title", "Duplicate")
				.attach("file", Buffer.from("%PDF-1.4 duplicate"), "duplicate.pdf");
			expect(dupRes.status).toBe(409);

			const filesAfter = fs.existsSync(eventUploadDir)
				? fs.readdirSync(eventUploadDir)
				: [];
			expect(filesAfter).toEqual(filesBefore);

			// Clean up
			await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${duplicateId}`,
				)
				.set("X-Auth", apiKeyEditorA);
		});
	});

	describe("OpenAPI Documentation", () => {
		it("GET /api/v2/docs-json covers all Hazardous Events routes", async () => {
			const res = await request.get("/api/v2/docs-json");

			expect(res.status).toBe(200);
			const paths = Object.keys(res.body.paths);

			expect(paths).toContain("/api/v2/hazardous-events");
			expect(paths).toContain("/api/v2/hazardous-events/specific-hazards");
			expect(paths).toContain("/api/v2/hazardous-events/taxonomy");
			expect(paths).toContain("/api/v2/hazardous-events/{id}");
			expect(paths).toContain(
				"/api/v2/hazardous-events/{id}/spatial-observations",
			);
			expect(paths).toContain("/api/v2/hazardous-events/{id}/attachments");
			expect(paths).toContain(
				"/api/v2/hazardous-events/{id}/attachments/files",
			);
			expect(paths).toContain(
				"/api/v2/hazardous-events/{id}/attachments/links",
			);
			expect(paths).toContain(
				"/api/v2/hazardous-events/{id}/attachments/{attachmentId}",
			);
			expect(paths).toContain(
				"/api/v2/hazardous-events/{id}/attachments/{attachmentId}/download",
			);

			const listOps = Object.keys(res.body.paths["/api/v2/hazardous-events"]);
			expect(listOps).toEqual(expect.arrayContaining(["get", "post"]));

			const specificHazardOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/specific-hazards"],
			);
			expect(specificHazardOps).toContain("get");

			const taxonomyOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/taxonomy"],
			);
			expect(taxonomyOps).toContain("get");

			const byIdOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/{id}"],
			);
			expect(byIdOps).toEqual(expect.arrayContaining(["get", "put", "delete"]));

			const spatialOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/{id}/spatial-observations"],
			);
			expect(spatialOps).toEqual(expect.arrayContaining(["get", "post"]));

			const attachmentOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/{id}/attachments"],
			);
			expect(attachmentOps).toContain("get");

			const attachmentFilesOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/{id}/attachments/files"],
			);
			expect(attachmentFilesOps).toContain("post");

			const attachmentLinksOps = Object.keys(
				res.body.paths["/api/v2/hazardous-events/{id}/attachments/links"],
			);
			expect(attachmentLinksOps).toContain("post");

			const attachmentMemberOps = Object.keys(
				res.body.paths[
					"/api/v2/hazardous-events/{id}/attachments/{attachmentId}"
				],
			);
			expect(attachmentMemberOps).toContain("delete");

			const attachmentDownloadOps = Object.keys(
				res.body.paths[
					"/api/v2/hazardous-events/{id}/attachments/{attachmentId}/download"
				],
			);
			expect(attachmentDownloadOps).toContain("get");

			const createSchema =
				res.body.components?.schemas?.CreateHazardousEventRequest;
			const createProps = createSchema?.properties ?? {};
			expect(createProps).not.toHaveProperty("hazardDriverIds");
			expect(createProps).not.toHaveProperty("fieldValues");
			expect(createProps).not.toHaveProperty("customFieldValues");
			expect(createSchema?.required).toEqual(
				expect.arrayContaining([
					"specificHazardId",
					"startDate",
					"endDate",
					"recordOriginator",
				]),
			);

			const updateProps =
				res.body.components?.schemas?.UpdateHazardousEventRequest?.properties ??
				{};
			expect(updateProps).not.toHaveProperty("hazardDriverIds");
			expect(updateProps).not.toHaveProperty("attachments");
			expect(updateProps).not.toHaveProperty("fieldValues");
			expect(updateProps).not.toHaveProperty("customFieldValues");
			expect(updateProps).not.toHaveProperty("spatialObservation");
			expect(updateProps).not.toHaveProperty("workflowStatus");

			const updateResponseProps =
				res.body.components?.schemas?.UpdateHazardousEventResponseSchema
					?.properties ?? {};
			expect(updateResponseProps).toHaveProperty("id");
			expect(updateResponseProps).not.toHaveProperty("workflowStatus");

			const listItemProps =
				res.body.components?.schemas?.HazardousEventListResponseSchema
					?.properties?.items?.items?.properties ?? {};
			expect(listItemProps).toHaveProperty("id");
			expect(listItemProps).not.toHaveProperty("hazardDriverIds");
			expect(listItemProps).not.toHaveProperty("fieldValues");
			expect(listItemProps).not.toHaveProperty("customFieldValues");
		});
	});

	describe("API Audit Logging", () => {
		it("records audit_logs entries with 'API: ' prefix for all mutating POST, PUT, and DELETE endpoints", async () => {
			const createRes = await request
				.post("/api/v2/hazardous-events")
				.set("X-Auth", apiKeyEditorA)
				.send({
					specificHazardId,
					startDate: "2026-10-01",
					endDate: "2026-10-05",
					recordOriginator: "Audit Test Agency",
					description: "Audit Test",
				});
			expect(createRes.status).toBe(201);
			const eventId = createRes.body.id;

			const updateRes = await request
				.put(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA)
				.send({ description: "Audit Test Updated" });
			expect(updateRes.status).toBe(200);

			const spatialRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
				.set("X-Auth", apiKeyEditorA)
				.send({ geometries: [], divisionIds: [] });
			expect(spatialRes.status).toBe(201);

			const linkRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
				.set("X-Auth", apiKeyEditorA)
				.send({ title: "Audit Link", url: "https://example.org/audit" });
			expect(linkRes.status).toBe(201);

			const fileRes = await request
				.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
				.set("X-Auth", apiKeyEditorA)
				.attach("file", Buffer.from("%PDF-1.4 audit content"), {
					filename: "audit.pdf",
					contentType: "application/pdf",
				});
			expect(fileRes.status).toBe(201);

			const deleteAttRes = await request
				.delete(
					`/api/v2/hazardous-events/${eventId}/attachments/${linkRes.body.id}`,
				)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteAttRes.status).toBe(204);

			const deleteEventRes = await request
				.delete(`/api/v2/hazardous-events/${eventId}`)
				.set("X-Auth", apiKeyEditorA);
			expect(deleteEventRes.status).toBe(204);

			const rows = await dr
				.select({
					action: auditLogsTable.action,
					userId: auditLogsTable.userId,
					countryAccountsId: auditLogsTable.countryAccountsId,
				})
				.from(auditLogsTable)
				.where(eq(auditLogsTable.recordId, eventId));

			const actions = rows.map((r) => r.action);
			expect(actions).toEqual(
				expect.arrayContaining([
					"API: Create hazardous event",
					"API: Update hazardous event",
					"API: Record spatial observation",
					"API: Add link attachment",
					"API: Add file attachment",
					"API: Delete attachment",
					"API: Delete hazardous event",
				]),
			);
			for (const row of rows) {
				expect(row.userId).toBe(userAId);
				expect(row.countryAccountsId).toBe(tenantAId);
			}
		});
	});

	describe("Workflow Status Mutation Guards", () => {
		it.each(["PUBLISHED", "APPROVED", "SUBMITTED"] as const)(
			"returns 403 Forbidden for PUT, spatial observations, and attachment mutations when workflowStatus is %s (even for admin)",
			async (lockedStatus) => {
				const adminUserId = await insertUser();
				const apiKeyAdminA = await createApiKey({
					userId: adminUserId,
					tenantId: tenantAId,
					role: "admin",
				});

				// Create event and an attachment while in DRAFT
				const createRes = await request
					.post("/api/v2/hazardous-events")
					.set("X-Auth", apiKeyEditorA)
					.send({
						specificHazardId,
						startDate: "2026-11-01",
						endDate: "2026-11-05",
						recordOriginator: "Workflow Guard Agency",
						description: `Event for ${lockedStatus}`,
					});
				expect(createRes.status).toBe(201);
				const eventId = createRes.body.id;

				const linkRes = await request
					.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
					.set("X-Auth", apiKeyEditorA)
					.send({ title: "Draft Link", url: "https://example.org/draft" });
				expect(linkRes.status).toBe(201);
				const attachmentId = linkRes.body.id;

				// Transition workflow status to lockedStatus with valid attribution pairs
				const now = new Date();
				const statusUpdate =
					lockedStatus === "PUBLISHED"
						? {
								status: lockedStatus,
								validatedByUserId: adminUserId,
								validatedAt: now,
								publishedByUserId: adminUserId,
								publishedAt: now,
							}
						: lockedStatus === "SUBMITTED"
							? {
									status: lockedStatus,
									submittedByUserId: userAId,
									submittedAt: now,
								}
							: {
									status: lockedStatus,
									validatedByUserId: adminUserId,
									validatedAt: now,
									approvedByUserId: adminUserId,
									approvedAt: now,
								};
				await dr
					.update(workflowInstanceTable)
					.set(statusUpdate)
					.where(eq(workflowInstanceTable.entityId, eventId));

				// Even admin cannot directly edit, add spatial observations, or mutate attachments
				const putRes = await request
					.put(`/api/v2/hazardous-events/${eventId}`)
					.set("X-Auth", apiKeyAdminA)
					.send({ description: "Attempted Edit" });
				expect(putRes.status).toBe(403);

				const spatialRes = await request
					.post(`/api/v2/hazardous-events/${eventId}/spatial-observations`)
					.set("X-Auth", apiKeyAdminA)
					.send({ geometries: [], divisionIds: [] });
				expect(spatialRes.status).toBe(403);

				const addLinkRes = await request
					.post(`/api/v2/hazardous-events/${eventId}/attachments/links`)
					.set("X-Auth", apiKeyAdminA)
					.send({ title: "Blocked Link", url: "https://example.org/blocked" });
				expect(addLinkRes.status).toBe(403);

				const addFileRes = await request
					.post(`/api/v2/hazardous-events/${eventId}/attachments/files`)
					.set("X-Auth", apiKeyAdminA)
					.attach("file", Buffer.from("%PDF-1.4 blocked"), {
						filename: "blocked.pdf",
						contentType: "application/pdf",
					});
				expect(addFileRes.status).toBe(403);

				const deleteAttRes = await request
					.delete(
						`/api/v2/hazardous-events/${eventId}/attachments/${attachmentId}`,
					)
					.set("X-Auth", apiKeyAdminA);
				expect(deleteAttRes.status).toBe(403);

				// data-collector also cannot delete locked events
				const deleteEventCollectorRes = await request
					.delete(`/api/v2/hazardous-events/${eventId}`)
					.set("X-Auth", apiKeyEditorA);
				expect(deleteEventCollectorRes.status).toBe(403);

				// Verify original attachment was preserved
				const listAttRes = await request
					.get(`/api/v2/hazardous-events/${eventId}/attachments`)
					.set("X-Auth", apiKeyAdminA);
				expect(listAttRes.status).toBe(200);
				expect(listAttRes.body).toHaveLength(1);
			},
		);
	});
});
