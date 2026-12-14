import "../db/setup";
import { describe, it, expect } from "vitest";
import { dr } from "~/db.server";
import { userTable } from "~/drizzle/schema/userTable";
import { apiKeyTable } from "../db/testSchema/apiKeyTable";
import { userCountryAccounts } from "../db/testSchema/userCountryAccounts";
import { ApiKeyRepository } from "~/db/queries/apiKeyRepository";
import { CountryAccountsRepository } from "~/db/queries/countryAccountsRepository";
import { passwordHash } from "~/utils/passwordUtil";
import { toSafeClientUserSession } from "~/routes/$lang+/_authenticated";
import { insertTenant } from "../domains/notices/testHelpers";

// F-01 (sensitive data exposure) regression coverage for the two v0.3.3
// remediation paths, as integrated into dev:
//   1. country-account primary-admin `user` relation -> safe columns only
//   2. API-key `managedByUser` relation -> safe columns only
// plus the authenticated-layout session projection sent to the client.

const SENSITIVE_USER_FIELDS = [
	"password",
	"totpSecret",
	"totpSecretUrl",
	"resetPasswordToken",
	"inviteCode",
] as const;

function expectNoSensitiveUserFields(user: unknown) {
	expect(user).toBeDefined();
	const record = user as Record<string, unknown>;
	for (const field of SENSITIVE_USER_FIELDS) {
		expect(record[field], `user.${field} must not be projected`).toBeUndefined();
	}
}

async function seedTenantWithAdminAndKey() {
	const tenantId = await insertTenant();
	const [admin] = await dr
		.insert(userTable)
		.values({
			email: `f01-${crypto.randomUUID()}@example.com`,
			password: passwordHash("SuperSecretPassword!1"),
			totpSecret: "BASE32TOTPSECRET",
			totpSecretUrl: "otpauth://totp/delta?secret=BASE32TOTPSECRET",
			resetPasswordToken: "secret-reset",
			inviteCode: "secret-invite",
			emailVerified: true,
		})
		.returning();
	await dr.insert(userCountryAccounts).values({
		userId: admin.id,
		countryAccountsId: tenantId,
		role: "admin",
		isPrimaryAdmin: true,
	});
	const [key] = await dr
		.insert(apiKeyTable)
		.values({
			name: `F01 key ${crypto.randomUUID().slice(0, 8)}`,
			secret: `secret-${crypto.randomUUID()}`,
			managedByUserId: admin.id,
			countryAccountsId: tenantId,
		})
		.returning();
	return { tenantId, admin, key };
}

describe("F-01 path 1: country-account primary-admin user projection", () => {
	it("getAllWithUserCountryAccountsAndUser projects only safe user columns", async () => {
		const { tenantId, admin } = await seedTenantWithAdminAndKey();
		const accounts =
			await CountryAccountsRepository.getAllWithUserCountryAccountsAndUser();
		const found = accounts.find((a) => a.id === tenantId);
		const user = found?.userCountryAccounts[0]?.user;
		expect((user as { email?: string })?.email).toBe(admin.email);
		expectNoSensitiveUserFields(user);
	});

	it("getAllWithUserCountryAccountsAndUserPaginated projects only safe user columns", async () => {
		const { tenantId, admin } = await seedTenantWithAdminAndKey();
		const accounts =
			await CountryAccountsRepository.getAllWithUserCountryAccountsAndUserPaginated(
				0,
				500,
			);
		const found = accounts.find((a) => a.id === tenantId);
		const user = found?.userCountryAccounts[0]?.user;
		expect((user as { email?: string })?.email).toBe(admin.email);
		expectNoSensitiveUserFields(user);
	});

	it("getByIdWithCountryAndPrimaryAdminUser projects only safe user columns", async () => {
		const { tenantId, admin } = await seedTenantWithAdminAndKey();
		const account =
			await CountryAccountsRepository.getByIdWithCountryAndPrimaryAdminUser(
				tenantId,
			);
		const user = account?.userCountryAccounts[0]?.user;
		expect((user as { email?: string })?.email).toBe(admin.email);
		expectNoSensitiveUserFields(user);
	});
});

describe("F-01 path 2: API-key managedByUser projection", () => {
	it("getById projects only safe managedByUser columns", async () => {
		const { key, admin } = await seedTenantWithAdminAndKey();
		const row = await ApiKeyRepository.getById(key.id);
		expect(row?.managedByUser?.email).toBe(admin.email);
		expectNoSensitiveUserFields(row?.managedByUser);
	});

	it("getByIdAndCountryAccountsId projects only safe columns and is tenant-scoped", async () => {
		const { key, admin, tenantId } = await seedTenantWithAdminAndKey();
		const row = await ApiKeyRepository.getByIdAndCountryAccountsId(
			key.id,
			tenantId,
		);
		expect(row?.managedByUser?.email).toBe(admin.email);
		expectNoSensitiveUserFields(row?.managedByUser);

		const otherTenantId = await insertTenant();
		expect(
			await ApiKeyRepository.getByIdAndCountryAccountsId(key.id, otherTenantId),
		).toBeUndefined();
		expect(
			await ApiKeyRepository.getByIdAndCountryAccountsId("not-a-uuid", tenantId),
		).toBeUndefined();
	});

	it("getByCountryAccountsIdWithUser projects only safe managedByUser columns", async () => {
		const { tenantId, admin } = await seedTenantWithAdminAndKey();
		const rows = await ApiKeyRepository.getByCountryAccountsIdWithUser(tenantId);
		expect(rows).toHaveLength(1);
		expect(rows[0].managedByUser?.email).toBe(admin.email);
		expectNoSensitiveUserFields(rows[0].managedByUser);
	});

	it("listByCountryAccountsId (dev settings list) exposes only the manager email", async () => {
		const { tenantId, admin } = await seedTenantWithAdminAndKey();
		const result = await ApiKeyRepository.listByCountryAccountsId(tenantId, {
			page: 1,
			pageSize: 10,
			sort: "name",
			dir: "asc",
		});
		expect(result.items).toHaveLength(1);
		expect(result.items[0].managedByUser).toEqual({ email: admin.email });
	});
});

describe("F-01: authenticated layout session projection", () => {
	it("toSafeClientUserSession drops credentials and secrets", () => {
		const safe = toSafeClientUserSession({
			user: {
				id: "u1",
				email: "a@example.com",
				firstName: "A",
				lastName: "B",
				emailVerified: true,
				totpEnabled: false,
				password: "hash",
				totpSecret: "secret",
				totpSecretUrl: "otpauth://x",
				resetPasswordToken: "token",
				inviteCode: "invite",
			},
			sessionId: "s1",
			session: { id: "s1" },
		} as any);
		expect(safe).toEqual({
			user: {
				id: "u1",
				email: "a@example.com",
				firstName: "A",
				lastName: "B",
				emailVerified: true,
				totpEnabled: false,
			},
		});
	});
});
