import "../db/setup";
import { describe, it, expect, beforeAll } from "vitest";
import { eq } from "drizzle-orm";
import { dr } from "~/db.server";
import {
	countryAccountsTable,
	countryAccountStatuses,
} from "~/drizzle/schema/countryAccountsTable";
import { getUserRoleFromSession, initCookieStorage } from "~/utils/session";
import { requireViewDataPermission } from "~/domains/hazardous-events/presentation/web/requireViewDataPermission.server";
import {
	buildSessionCookie,
	insertTenant,
	insertUser,
} from "../domains/notices/testHelpers";

// v0.3.3 resolves a session role only for memberships in ACTIVE country
// accounts. On dev the he-preview routes authorize through
// getUserRoleFromSession(), so this also guards the dev-only HE surface.

function requestWithCookie(cookie: string): Request {
	return new Request("http://localhost:3000/en/he-preview", {
		headers: { Cookie: cookie },
	});
}

async function suspendTenant(tenantId: string): Promise<void> {
	await dr
		.update(countryAccountsTable)
		.set({ status: countryAccountStatuses.INACTIVE })
		.where(eq(countryAccountsTable.id, tenantId));
}

describe("active-tenant role resolution", () => {
	beforeAll(() => {
		initCookieStorage();
	});

	it("returns the membership role for an ACTIVE tenant", async () => {
		const tenantId = await insertTenant();
		const userId = await insertUser();
		const cookie = await buildSessionCookie({ userId, tenantId, role: "data-viewer" });

		expect(await getUserRoleFromSession(requestWithCookie(cookie))).toBe(
			"data-viewer",
		);
	});

	it("returns no role once the tenant is suspended", async () => {
		const tenantId = await insertTenant();
		const userId = await insertUser();
		const cookie = await buildSessionCookie({ userId, tenantId, role: "admin" });
		await suspendTenant(tenantId);

		expect(await getUserRoleFromSession(requestWithCookie(cookie))).toBeUndefined();
	});

	it("he-preview ViewData check passes for an active tenant and denies a suspended one", async () => {
		const tenantId = await insertTenant();
		const userId = await insertUser();
		const cookie = await buildSessionCookie({ userId, tenantId, role: "data-viewer" });

		await expect(
			requireViewDataPermission({ request: requestWithCookie(cookie) }),
		).resolves.toBe("data-viewer");

		await suspendTenant(tenantId);

		let thrown: unknown;
		try {
			await requireViewDataPermission({ request: requestWithCookie(cookie) });
		} catch (e) {
			thrown = e;
		}
		expect(thrown).toBeInstanceOf(Response);
		expect((thrown as Response).status).toBe(403);
	});
});
