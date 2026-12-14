import "../../db/setup";
import "reflect-metadata";

import { Test, type TestingModule } from "@nestjs/testing";
import { type INestApplication } from "@nestjs/common";
import { eq } from "drizzle-orm";
import supertest from "supertest";
import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";

import { dr } from "~/db.server";
import { apiKeyTable } from "~/drizzle/schema/apiKeyTable";
import {
	countryAccountsTable,
	countryAccountStatuses,
} from "~/drizzle/schema/countryAccountsTable";
import { noticesTable } from "~/drizzle/schema/noticesTable";
import { CoreModule } from "~/infrastructure/CoreModule.server";
import { initCookieStorage } from "~/utils/session";
import {
	insertTenant,
	insertUser,
	insertTenantMembership,
	buildSessionCookie,
} from "./testHelpers";

// v0.3.3 parity for the dev modular-guard stack (ApiKeyOrSessionAuthGuard +
// PermissionsGuard): every notice route requires ManageCountrySettings, for
// session callers and X-Auth callers alike, and suspended tenants are refused.

async function insertApiKey(userId: string, tenantId: string): Promise<string> {
	const secret = `delta_test_key_${crypto.randomUUID()}`;
	await dr.insert(apiKeyTable).values({
		secret,
		name: `Key ${crypto.randomUUID().slice(0, 8)}`,
		managedByUserId: userId,
		countryAccountsId: tenantId,
	});
	return secret;
}

async function insertNotice(tenantId: string): Promise<string> {
	const [row] = await dr
		.insert(noticesTable)
		.values({
			countryAccountsId: tenantId,
			title: "Notice",
			body: null,
			locale: "en",
			isPublished: false,
			audience: "all",
		})
		.returning({ id: noticesTable.id });
	return row.id;
}

async function suspendTenant(tenantId: string): Promise<void> {
	await dr
		.update(countryAccountsTable)
		.set({ status: countryAccountStatuses.INACTIVE })
		.where(eq(countryAccountsTable.id, tenantId));
}

describe("Notices authorization (v0.3.3 parity on dev guards)", () => {
	let app: INestApplication;
	let request: ReturnType<typeof supertest>;
	let moduleRef: TestingModule;
	let tenantId: string;

	beforeAll(() => {
		initCookieStorage();
	});

	beforeEach(async () => {
		moduleRef = await Test.createTestingModule({
			imports: [CoreModule],
		}).compile();
		app = moduleRef.createNestApplication();
		await app.init();
		await app.listen(0);
		request = supertest(app.getHttpServer());
		tenantId = await insertTenant();
	});

	afterEach(async () => {
		await app?.close();
		await moduleRef?.close();
	});

	describe("X-Auth API keys", () => {
		it("allows all notice routes for a key managed by a tenant admin", async () => {
			const adminId = await insertUser();
			await insertTenantMembership({ userId: adminId, tenantId, role: "admin" });
			const secret = await insertApiKey(adminId, tenantId);
			const id = await insertNotice(tenantId);

			expect((await request.get("/notices").set("X-Auth", secret)).status).toBe(200);
			expect(
				(await request.get(`/notices/${id}`).set("X-Auth", secret)).status,
			).toBe(200);
			expect(
				(
					await request
						.post("/notices")
						.set("X-Auth", secret)
						.send({ title: "Ok", body: null, locale: "en", isPublished: false })
				).status,
			).toBe(201);
		});

		it("rejects every notice route (reads included) with 403 for a key managed by a non-admin", async () => {
			const id = await insertNotice(tenantId);

			for (const role of ["data-viewer", "data-collector", "data-validator"]) {
				const userId = await insertUser();
				await insertTenantMembership({ userId, tenantId, role });
				const secret = await insertApiKey(userId, tenantId);

				expect((await request.get("/notices").set("X-Auth", secret)).status).toBe(403);
				expect(
					(await request.get(`/notices/${id}`).set("X-Auth", secret)).status,
				).toBe(403);
				expect(
					(
						await request
							.post("/notices")
							.set("X-Auth", secret)
							.send({ title: "No", body: null, locale: "en", isPublished: false })
					).status,
				).toBe(403);
				expect(
					(
						await request
							.put(`/notices/${id}`)
							.set("X-Auth", secret)
							.send({ title: "No" })
					).status,
				).toBe(403);
				expect(
					(await request.delete(`/notices/${id}`).set("X-Auth", secret)).status,
				).toBe(403);
			}
		});

		it("rejects a key whose manager has no membership in the key's tenant with 403 (fails closed)", async () => {
			const userId = await insertUser();
			const secret = await insertApiKey(userId, tenantId);

			expect((await request.get("/notices").set("X-Auth", secret)).status).toBe(403);
		});

		it("rejects an admin-managed key of a suspended tenant with 403", async () => {
			const adminId = await insertUser();
			await insertTenantMembership({ userId: adminId, tenantId, role: "admin" });
			const secret = await insertApiKey(adminId, tenantId);
			await suspendTenant(tenantId);

			expect((await request.get("/notices").set("X-Auth", secret)).status).toBe(403);
		});
	});

	describe("session cookies", () => {
		it("rejects an admin session on a suspended tenant with 403", async () => {
			const adminId = await insertUser();
			const cookie = await buildSessionCookie({ userId: adminId, tenantId });
			await suspendTenant(tenantId);

			expect((await request.get("/notices").set("Cookie", cookie)).status).toBe(403);
		});

		it("rejects a TOTP-enabled admin whose session has not completed TOTP with 401", async () => {
			const adminId = await insertUser({ totpEnabled: true });
			const cookie = await buildSessionCookie({
				userId: adminId,
				tenantId,
				totpAuthed: false,
			});

			expect((await request.get("/notices").set("Cookie", cookie)).status).toBe(401);
		});

		it("allows a TOTP-enabled admin whose session completed TOTP", async () => {
			const adminId = await insertUser({ totpEnabled: true });
			const cookie = await buildSessionCookie({
				userId: adminId,
				tenantId,
				totpAuthed: true,
			});

			expect((await request.get("/notices").set("Cookie", cookie)).status).toBe(200);
		});
	});
});
