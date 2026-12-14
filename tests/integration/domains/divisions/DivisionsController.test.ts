import "../../db/setup";
import "reflect-metadata";

import { Test, type TestingModule } from "@nestjs/testing";
import { type ExecutionContext, type INestApplication } from "@nestjs/common";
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

import { dr } from "~/db.server";
import { apiKeyTable } from "~/drizzle/schema/apiKeyTable";
import { userCountryAccountsTable } from "~/drizzle/schema/userCountryAccountsTable";
import { divisionTable } from "~/drizzle/schema/divisionTable";
import { CoreModule } from "~/infrastructure/CoreModule.server";
import { mountOpenApiDocs } from "~/init.server";
import { ListDivisionsUseCase } from "~/domains/divisions/application/use-cases/ListDivisions";
import { ApiKeyOrSessionAuthGuard } from "~/infrastructure/guards";
import { getRequestContext } from "~/utils/requestContext.server";
import { insertTenant, insertUser } from "../notices/testHelpers";

async function createApiKey(options: {
	userId: string;
	tenantId: string;
	role: string;
}): Promise<string> {
	const secret = `delta_div_key_${crypto.randomUUID()}`;
	await dr.insert(apiKeyTable).values({
		secret,
		name: "Division Test API Key",
		managedByUserId: options.userId,
		countryAccountsId: options.tenantId,
	});

	await dr.insert(userCountryAccountsTable).values({
		userId: options.userId,
		countryAccountsId: options.tenantId,
		role: options.role,
	});

	return secret;
}

describe("DivisionsController (GET /api/v2/divisions)", () => {
	let app: INestApplication;
	let moduleRef: TestingModule;
	let request: ReturnType<typeof supertest>;

	let tenantAId: string;
	let tenantBId: string;
	let apiKeyViewerA: string;
	let apiKeyViewerB: string;

	let govA1Id: string;
	let govA2Id: string;
	let distA1Id: string;
	let govB1Id: string;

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
		const userA = await insertUser();
		apiKeyViewerA = await createApiKey({
			userId: userA,
			tenantId: tenantAId,
			role: "data-viewer",
		});

		tenantBId = await insertTenant();
		const userB = await insertUser();
		apiKeyViewerB = await createApiKey({
			userId: userB,
			tenantId: tenantBId,
			role: "data-viewer",
		});

		const [govA1] = await dr
			.insert(divisionTable)
			.values({
				countryAccountsId: tenantAId,
				nationalId: "YE-19",
				importId: "imp-mahrah",
				level: 1,
				name: { en: "Al Mahrah Governorate", ar: "المهرة" },
			})
			.returning({ id: divisionTable.id });
		govA1Id = govA1.id;

		const [govA2] = await dr
			.insert(divisionTable)
			.values({
				countryAccountsId: tenantAId,
				nationalId: "YE-30",
				level: 1,
				name: { en: "Ad Dali' Governorate", ar: "الضالع" },
			})
			.returning({ id: divisionTable.id });
		govA2Id = govA2.id;

		const [distA1] = await dr
			.insert(divisionTable)
			.values({
				countryAccountsId: tenantAId,
				parentId: govA1Id,
				nationalId: "YE-1901",
				level: 2,
				name: { en: "Al Ghaydah District", ar: "الغيضة" },
			})
			.returning({ id: divisionTable.id });
		distA1Id = distA1.id;

		const [govB1] = await dr
			.insert(divisionTable)
			.values({
				countryAccountsId: tenantBId,
				nationalId: "OT-01",
				level: 1,
				name: { en: "Other Tenant Province" },
			})
			.returning({ id: divisionTable.id });
		govB1Id = govB1.id;
	});

	afterAll(async () => {
		await app.close();
		await moduleRef.close();
	});

	it("rejects unauthenticated requests with 401 Unauthorized", async () => {
		const res = await request.get("/api/v2/divisions");
		expect(res.status).toBe(401);
	});

	it("returns only the caller tenant's divisions without heavy geometry columns", async () => {
		const res = await request
			.get("/api/v2/divisions")
			.set("X-Auth", apiKeyViewerA);

		expect(res.status).toBe(200);
		expect(res.body).toHaveLength(3);

		const ids = res.body.map((d: any) => d.id);
		expect(ids).toEqual(expect.arrayContaining([govA1Id, govA2Id, distA1Id]));
		expect(ids).not.toContain(govB1Id);

		// Ordered by level ASC: level 1 rows precede level 2 row
		expect(res.body[0].level).toBe(1);
		expect(res.body[1].level).toBe(1);
		expect(res.body[2].level).toBe(2);

		const mahrah = res.body.find((d: any) => d.id === govA1Id);
		expect(mahrah).toEqual({
			id: govA1Id,
			parentId: null,
			level: 1,
			nationalId: "YE-19",
			importId: "imp-mahrah",
			name: { en: "Al Mahrah Governorate", ar: "المهرة" },
		});
		expect(mahrah).not.toHaveProperty("geom");
		expect(mahrah).not.toHaveProperty("bbox");
		expect(mahrah).not.toHaveProperty("geojson");

		// Tenant B sees only its own division
		const resB = await request
			.get("/api/v2/divisions")
			.set("X-Auth", apiKeyViewerB);
		expect(resB.status).toBe(200);
		expect(resB.body).toHaveLength(1);
		expect(resB.body[0].id).toBe(govB1Id);
	});

	it("filters by level, parentId, and localized search substring", async () => {
		const level1 = await request
			.get("/api/v2/divisions?level=1")
			.set("X-Auth", apiKeyViewerA);
		expect(level1.status).toBe(200);
		expect(level1.body).toHaveLength(2);

		const children = await request
			.get(`/api/v2/divisions?parentId=${govA1Id}`)
			.set("X-Auth", apiKeyViewerA);
		expect(children.status).toBe(200);
		expect(children.body).toHaveLength(1);
		expect(children.body[0].id).toBe(distA1Id);

		const searchEn = await request
			.get("/api/v2/divisions?search=mahrah")
			.set("X-Auth", apiKeyViewerA);
		expect(searchEn.status).toBe(200);
		expect(searchEn.body).toHaveLength(1);
		expect(searchEn.body[0].id).toBe(govA1Id);

		const searchAr = await request
			.get(`/api/v2/divisions?search=${encodeURIComponent("الضالع")}`)
			.set("X-Auth", apiKeyViewerA);
		expect(searchAr.status).toBe(200);
		expect(searchAr.body).toHaveLength(1);
		expect(searchAr.body[0].id).toBe(govA2Id);
	});

	it("returns 400 Bad Request on invalid parentId or level query parameters", async () => {
		const badParent = await request
			.get("/api/v2/divisions?parentId=not-a-uuid")
			.set("X-Auth", apiKeyViewerA);
		expect(badParent.status).toBe(400);

		const badLevel = await request
			.get("/api/v2/divisions?level=0")
			.set("X-Auth", apiKeyViewerA);
		expect(badLevel.status).toBe(400);
	});

	it("documents GET /api/v2/divisions in OpenAPI /api/v2/docs-json", async () => {
		const res = await request.get("/api/v2/docs-json");
		expect(res.status).toBe(200);
		expect(res.body.paths).toHaveProperty("/api/v2/divisions");
		expect(Object.keys(res.body.paths["/api/v2/divisions"])).toContain("get");
	});

	describe("an error envelope carries the request context's traceId (6n D26)", () => {
		let contexts: { tenantId: string | null; traceId: string }[];
		let consoleError: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			contexts = [];
			consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
		});

		afterEach(() => {
			vi.restoreAllMocks();
		});

		function recordContext() {
			const context = getRequestContext();
			if (!context) {
				throw new Error("no request context");
			}
			contexts.push({ tenantId: context.tenantId, traceId: context.traceId });
		}

		/** Recorded in the first guard: guard and pipe failures never reach the use case. */
		function recordInGuard() {
			const original = ApiKeyOrSessionAuthGuard.prototype.canActivate;
			vi.spyOn(
				ApiKeyOrSessionAuthGuard.prototype,
				"canActivate",
			).mockImplementation(function (
				this: ApiKeyOrSessionAuthGuard,
				context: ExecutionContext,
			) {
				recordContext();
				return original.call(this, context);
			});
		}

		function failInUseCase() {
			vi.spyOn(
				moduleRef.get(ListDivisionsUseCase),
				"execute",
			).mockImplementation(async () => {
				recordContext();
				throw new Error("connection lost");
			});
		}

		it("when the use case fails, in the body and the logged line", async () => {
			failInUseCase();

			const res = await request
				.get("/api/v2/divisions")
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(500);
			expect(contexts).toHaveLength(1);
			expect(res.body.error.traceId).toBe(contexts[0].traceId);
			expect(consoleError.mock.calls).toEqual([
				[expect.objectContaining({ traceId: contexts[0].traceId })],
			]);
		});

		it("on an invalid query (400)", async () => {
			recordInGuard();

			const res = await request
				.get("/api/v2/divisions?level=0")
				.set("X-Auth", apiKeyViewerA);

			expect(res.status).toBe(400);
			expect(contexts).toHaveLength(1);
			expect(res.body.error.traceId).toBe(contexts[0].traceId);
		});

		it("without authentication (401)", async () => {
			recordInGuard();

			const res = await request.get("/api/v2/divisions");

			expect(res.status).toBe(401);
			expect(contexts).toHaveLength(1);
			expect(res.body.error.traceId).toBe(contexts[0].traceId);
		});

		it("for two tenants failing at once, each its own", async () => {
			failInUseCase();

			const [resA, resB] = await Promise.all([
				request.get("/api/v2/divisions").set("X-Auth", apiKeyViewerA),
				request.get("/api/v2/divisions").set("X-Auth", apiKeyViewerB),
			]);

			const idA = resA.body.error.traceId;
			const idB = resB.body.error.traceId;
			expect(idA).not.toBe(idB);
			expect(contexts).toHaveLength(2);
			expect(contexts).toEqual(
				expect.arrayContaining([
					{ tenantId: tenantAId, traceId: idA },
					{ tenantId: tenantBId, traceId: idB },
				]),
			);
		});
	});
});
