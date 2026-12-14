import { describe, it, expect, vi, beforeEach } from "vitest";
import { apiAuth } from "~/backend.server/models/api_key";
import { ApiKeyRepository } from "~/db/queries/apiKeyRepository";
import { CountryAccountsRepository } from "~/db/queries/countryAccountsRepository";
import { countryAccountStatuses } from "~/drizzle/schema/countryAccountsTable";

// Valid UUID fixtures: since v0.3.3 apiAuth() also loads the key's country
// account (suspended tenants -> 403), and that column is a uuid.
const KEY_ID = "0b6f1f9e-3c3a-4f7e-9a51-2d7c8e1a4b01";
const USER_ID = "5d2e9c47-8a1b-4c3d-9e6f-7a8b9c0d1e02";
const TENANT_ID = "9f8e7d6c-5b4a-4321-8fed-cba987654303";

function fakeKeyRecord() {
	return {
		id: KEY_ID,
		secret: "valid-secret-key",
		name: "Test Key",
		managedByUserId: USER_ID,
		countryAccountsId: TENANT_ID,
		createdAt: new Date(),
		updatedAt: null,
	};
}

function fakeCountryAccount(status: number) {
	return {
		id: TENANT_ID,
		shortDescription: "Test",
		countryId: null,
		status,
		type: "official",
		createdAt: new Date(),
		updatedAt: null,
	};
}

describe("apiAuth", () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	it("throws a 401 Response when the X-Auth header is missing", async () => {
		const req = new Request("http://localhost/api/test");

		try {
			await apiAuth(req);
			expect.unreachable("apiAuth should have thrown a 401 Response");
		} catch (err) {
			expect(err).toBeInstanceOf(Response);
			const response = err as Response;
			expect(response.status).toBe(401);
		}
	});

	it("throws a 401 Response when the key secret is not found in database (getBySecret returns empty array) — DEF-002", async () => {
		vi.spyOn(ApiKeyRepository, "getBySecret").mockResolvedValue([] as any);

		const req = new Request("http://localhost/api/test", {
			headers: { "X-Auth": "non-existent-secret-key" },
		});

		try {
			await apiAuth(req);
			expect.unreachable(
				"apiAuth should have thrown a 401 Response for non-existent key",
			);
		} catch (err) {
			expect(err).toBeInstanceOf(Response);
			const response = err as Response;
			expect(response.status).toBe(401);
		}
	});

	it("returns the key record when a valid secret is found and its tenant is active", async () => {
		const fakeKey = fakeKeyRecord();
		vi.spyOn(ApiKeyRepository, "getBySecret").mockResolvedValue([
			fakeKey,
		] as any);
		const getAccount = vi
			.spyOn(CountryAccountsRepository, "getById")
			.mockResolvedValue(
				fakeCountryAccount(countryAccountStatuses.ACTIVE) as any,
			);

		const req = new Request("http://localhost/api/test", {
			headers: { "X-Auth": "valid-secret-key" },
		});

		const result = await apiAuth(req);
		expect(result).toEqual(fakeKey);
		expect(getAccount).toHaveBeenCalledWith(TENANT_ID);
	});

	it("throws a 403 Response when the key's country account is inactive (suspended)", async () => {
		vi.spyOn(ApiKeyRepository, "getBySecret").mockResolvedValue([
			fakeKeyRecord(),
		] as any);
		vi.spyOn(CountryAccountsRepository, "getById").mockResolvedValue(
			fakeCountryAccount(countryAccountStatuses.INACTIVE) as any,
		);

		const req = new Request("http://localhost/api/test", {
			headers: { "X-Auth": "valid-secret-key" },
		});

		try {
			await apiAuth(req);
			expect.unreachable("apiAuth should have thrown a 403 Response");
		} catch (err) {
			expect(err).toBeInstanceOf(Response);
			expect((err as Response).status).toBe(403);
		}
	});

	it("throws a 403 Response when the key's country account no longer exists", async () => {
		vi.spyOn(ApiKeyRepository, "getBySecret").mockResolvedValue([
			fakeKeyRecord(),
		] as any);
		vi.spyOn(CountryAccountsRepository, "getById").mockResolvedValue(
			null as any,
		);

		const req = new Request("http://localhost/api/test", {
			headers: { "X-Auth": "valid-secret-key" },
		});

		try {
			await apiAuth(req);
			expect.unreachable("apiAuth should have thrown a 403 Response");
		} catch (err) {
			expect(err).toBeInstanceOf(Response);
			expect((err as Response).status).toBe(403);
		}
	});
});
