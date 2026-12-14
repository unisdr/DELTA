import "../setup";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { dr } from "~/db.server";
import { countryAccounts } from "../testSchema/countryAccounts";
import { countriesTable } from "../testSchema/countriesTable";
import { entityValidationRejectionTable } from "../testSchema/entityValidationRejectionTable";
import { eventTable } from "../testSchema/eventTable";
import { hazardousEventTable } from "../testSchema/hazardousEventTable";
import { userCountryAccounts } from "../testSchema/userCountryAccounts";
import { userTable } from "../testSchema/userTable";
import { workflowHistoryTable } from "../testSchema/workflowHistoryTable";
import { workflowInstanceTable } from "../testSchema/workflowInstanceTable";
import { DrizzleWorkflowRepository } from "~/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.server";
import type { EntityType } from "~/domains/validation-workflow/domain/WorkflowInstance";

const MIGRATION_PATH = resolve(
	import.meta.dirname,
	"../../../../app/drizzle/migrations/20261210153500_repair_workflow_instance_and_history.sql",
);

const repository = new DrizzleWorkflowRepository(dr);

async function runRepairMigration(): Promise<void> {
	const rawSql = readFileSync(MIGRATION_PATH, "utf8");
	const statements = rawSql
		.split("--> statement-breakpoint")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	for (const statement of statements) {
		await dr.execute(sql.raw(statement));
	}
}

async function seedTenant(shortDescription: string): Promise<string> {
	const [country] = await dr
		.insert(countriesTable)
		.values({ name: `Country ${randomUUID()}` })
		.returning({ id: countriesTable.id });
	const [account] = await dr
		.insert(countryAccounts)
		.values({ shortDescription, countryId: country.id })
		.returning({ id: countryAccounts.id });
	return account.id;
}

async function seedTenantUser(
	countryAccountsId: string,
	options: {
		role?: string;
		isPrimaryAdmin?: boolean;
		addedAt?: Date;
	} = {},
): Promise<string> {
	const [user] = await dr
		.insert(userTable)
		.values({ email: `user-${randomUUID()}@test.com` })
		.returning({ id: userTable.id });
	await dr.insert(userCountryAccounts).values({
		userId: user.id,
		countryAccountsId,
		role: options.role ?? "admin",
		isPrimaryAdmin: options.isPrimaryAdmin ?? false,
		addedAt: options.addedAt ?? new Date("2026-01-01T00:00:00.000Z"),
	});
	return user.id;
}

async function seedPlainUser(): Promise<string> {
	const [user] = await dr
		.insert(userTable)
		.values({ email: `user-${randomUUID()}@test.com` })
		.returning({ id: userTable.id });
	return user.id;
}

async function seedRawHazardousEvent(
	countryAccountsId: string | null,
	overrides: Partial<typeof hazardousEventTable.$inferInsert> = {},
): Promise<string> {
	const [ev] = await dr
		.insert(eventTable)
		.values({})
		.returning({ id: eventTable.id });
	await dr.insert(hazardousEventTable).values({
		id: ev.id,
		countryAccountsId,
		approvalStatus: "draft",
		createdAt: new Date("2026-05-01T00:00:00.000Z"),
		updatedAt: new Date("2026-06-01T00:00:00.000Z"),
		...overrides,
	});
	return ev.id;
}

async function getRawWorkflowRow(entityId: string, entityType: EntityType) {
	const rows = await dr
		.select()
		.from(workflowInstanceTable)
		.where(
			and(
				eq(workflowInstanceTable.entityId, entityId),
				eq(workflowInstanceTable.entityType, entityType),
			),
		);
	return rows[0] ?? null;
}

function extractCombinedErrorMessage(err: unknown): string {
	const errObj = err as { message?: string; cause?: { message?: string } };
	return `${errObj?.message ?? ""}\n${errObj?.cause?.message ?? ""}`;
}

describe("20261210153500_repair_workflow_instance_and_history migration", () => {
	beforeEach(async () => {
		await dr.delete(workflowHistoryTable);
		await dr.delete(workflowInstanceTable);
		await dr.delete(entityValidationRejectionTable);
		await dr.delete(hazardousEventTable);
		await dr.delete(eventTable);
		await dr.delete(userCountryAccounts);
		await dr.delete(countryAccounts);
		await dr.delete(countriesTable);
		await dr.delete(userTable);
	});

	it("repairs userless and author-attributed PUBLISHED rows using HE author/editor before tenant primary admin (3.1, 3.2)", async () => {
		const tenantId = await seedTenant("Tenant A");
		const primaryAdminId = await seedTenantUser(tenantId, {
			role: "admin",
			isPrimaryAdmin: true,
		});
		const authorId = await seedTenantUser(tenantId, {
			role: "data-collector",
		});

		const heCreatedAt = new Date("2026-02-01T10:00:00.000Z");
		const heUpdatedAt = new Date("2026-03-01T12:00:00.000Z");

		const heWithAuthor = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "published",
			createdByUserId: authorId,
			updatedByUserId: null,
			createdAt: heCreatedAt,
			updatedAt: heUpdatedAt,
		});
		const heUserless = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "published",
			createdByUserId: null,
			updatedByUserId: null,
			createdAt: heCreatedAt,
			updatedAt: heUpdatedAt,
		});

		await dr.insert(workflowInstanceTable).values([
			{
				entityId: heWithAuthor,
				entityType: "HE",
				status: "PUBLISHED",
			},
			{
				entityId: heUserless,
				entityType: "HE",
				status: "PUBLISHED",
			},
		]);

		await runRepairMigration();

		const authorInstance = await repository.findByEntity(heWithAuthor, "HE");
		expect(authorInstance?.status).toBe("PUBLISHED");
		expect(authorInstance?.validatedByUserId).toBe(authorId);
		expect(authorInstance?.publishedByUserId).toBe(authorId);
		expect(authorInstance?.validatedAt?.toISOString()).toBe(
			heUpdatedAt.toISOString(),
		);
		expect(authorInstance?.publishedAt?.toISOString()).toBe(
			heUpdatedAt.toISOString(),
		);

		const userlessInstance = await repository.findByEntity(heUserless, "HE");
		expect(userlessInstance?.status).toBe("PUBLISHED");
		expect(userlessInstance?.validatedByUserId).toBe(primaryAdminId);
		expect(userlessInstance?.publishedByUserId).toBe(primaryAdminId);
		expect(userlessInstance?.validatedAt?.toISOString()).toBe(
			heUpdatedAt.toISOString(),
		);
		expect(userlessInstance?.publishedAt?.toISOString()).toBe(
			heUpdatedAt.toISOString(),
		);
	});

	it("uses defensive tenant admin and earliest-user fallbacks when no is_primary_admin=true exists (3.1)", async () => {
		const tenantAdminOnly = await seedTenant("No Primary Admin");
		await seedTenantUser(tenantAdminOnly, {
			role: "data-collector",
			addedAt: new Date("2026-01-01T00:00:00.000Z"),
		});
		const earliestAdminId = await seedTenantUser(tenantAdminOnly, {
			role: "admin",
			addedAt: new Date("2026-02-01T00:00:00.000Z"),
		});
		await seedTenantUser(tenantAdminOnly, {
			role: "admin",
			addedAt: new Date("2026-03-01T00:00:00.000Z"),
		});

		const tenantNoAdmin = await seedTenant("No Admin");
		const earliestUserId = await seedTenantUser(tenantNoAdmin, {
			role: "data-collector",
			addedAt: new Date("2026-01-01T00:00:00.000Z"),
		});
		await seedTenantUser(tenantNoAdmin, {
			role: "data-validator",
			addedAt: new Date("2026-02-01T00:00:00.000Z"),
		});

		const he1 = await seedRawHazardousEvent(tenantAdminOnly, {
			approvalStatus: "published",
		});
		const he2 = await seedRawHazardousEvent(tenantNoAdmin, {
			approvalStatus: "waiting-for-validation",
		});

		await dr.insert(workflowInstanceTable).values([
			{ entityId: he1, entityType: "HE", status: "PUBLISHED" },
			{ entityId: he2, entityType: "HE", status: "SUBMITTED" },
		]);

		await runRepairMigration();

		const inst1 = await repository.findByEntity(he1, "HE");
		expect(inst1?.validatedByUserId).toBe(earliestAdminId);
		expect(inst1?.publishedByUserId).toBe(earliestAdminId);

		const inst2 = await repository.findByEntity(he2, "HE");
		expect(inst2?.submittedByUserId).toBe(earliestUserId);
	});

	it("clears misplaced entity_validation_rejection data from validated_* across DRAFT, REVISION_REQUESTED, APPROVED, and PUBLISHED (3.3)", async () => {
		const tenantId = await seedTenant("Rejector Cleanup");
		const primaryAdminId = await seedTenantUser(tenantId, {
			role: "admin",
			isPrimaryAdmin: true,
		});
		const rejectorId = await seedTenantUser(tenantId, {
			role: "data-validator",
		});
		const submitterId = await seedTenantUser(tenantId, {
			role: "data-collector",
		});
		const publisherId = await seedTenantUser(tenantId, { role: "admin" });

		const rejectedAtIso = "2026-04-01T08:00:00";
		const rejectedAtDate = new Date("2026-04-01T08:00:00.000Z");
		const publishedAtDate = new Date("2026-04-05T09:00:00.000Z");

		const heDraft = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "draft",
		});
		const heRevision = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "needs-revision",
		});
		const heApprovedWithRejection = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "validated",
			validatedByUserId: null,
			validatedAt: null,
		});
		// PUBLISHED row that falsely passed WorkflowInstance.create() because rejector was in validated_*
		const hePublishedWithRejection = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "published",
			validatedByUserId: null,
			validatedAt: null,
			publishedByUserId: publisherId,
			publishedAt: publishedAtDate,
		});

		await dr.insert(entityValidationRejectionTable).values([
			{
				entityId: heDraft,
				entityType: "hazardous_event",
				rejectedByUserId: rejectorId,
				rejectionMessage: "Fix draft",
				rejectedAt: rejectedAtIso,
			},
			{
				entityId: heRevision,
				entityType: "hazardous_event",
				rejectedByUserId: rejectorId,
				rejectionMessage: "Fix revision",
				rejectedAt: rejectedAtIso,
			},
			{
				entityId: heApprovedWithRejection,
				entityType: "hazardous_event",
				rejectedByUserId: rejectorId,
				rejectionMessage: "Earlier rejection before approve",
				rejectedAt: rejectedAtIso,
			},
			{
				entityId: hePublishedWithRejection,
				entityType: "hazardous_event",
				rejectedByUserId: rejectorId,
				rejectionMessage: "Earlier rejection",
				rejectedAt: rejectedAtIso,
			},
		]);

		await dr.insert(workflowInstanceTable).values([
			{
				entityId: heDraft,
				entityType: "HE",
				status: "DRAFT",
				validatedByUserId: rejectorId,
				validatedAt: rejectedAtDate,
			},
			{
				entityId: heRevision,
				entityType: "HE",
				status: "REVISION_REQUESTED",
				submittedByUserId: null,
				submittedAt: null,
				validatedByUserId: rejectorId,
				validatedAt: rejectedAtDate,
			},
			{
				entityId: heApprovedWithRejection,
				entityType: "HE",
				status: "APPROVED",
				validatedByUserId: rejectorId,
				validatedAt: rejectedAtDate,
				approvedByUserId: publisherId,
				approvedAt: publishedAtDate,
			},
			{
				entityId: hePublishedWithRejection,
				entityType: "HE",
				status: "PUBLISHED",
				submittedByUserId: submitterId,
				submittedAt: new Date("2026-03-30T00:00:00.000Z"),
				validatedByUserId: rejectorId,
				validatedAt: rejectedAtDate,
				approvedByUserId: publisherId,
				approvedAt: publishedAtDate,
				publishedByUserId: publisherId,
				publishedAt: publishedAtDate,
			},
		]);

		await runRepairMigration();

		const draftInst = await repository.findByEntity(heDraft, "HE");
		expect(draftInst?.validatedByUserId).toBeNull();
		expect(draftInst?.validatedAt).toBeNull();

		const revInst = await repository.findByEntity(heRevision, "HE");
		expect(revInst?.submittedByUserId).toBe(primaryAdminId);
		expect(revInst?.validatedByUserId).toBeNull();
		expect(revInst?.validatedAt).toBeNull();

		const appInst = await repository.findByEntity(
			heApprovedWithRejection,
			"HE",
		);
		expect(appInst?.validatedByUserId).toBeNull();
		expect(appInst?.validatedAt).toBeNull();
		expect(appInst?.approvedByUserId).toBe(publisherId);

		const pubInst = await repository.findByEntity(
			hePublishedWithRejection,
			"HE",
		);
		expect(pubInst?.validatedByUserId).toBe(publisherId);
		expect(pubInst?.validatedAt?.toISOString()).toBe(
			publishedAtDate.toISOString(),
		);
		expect(pubInst?.approvedByUserId).toBe(publisherId);
		expect(pubInst?.publishedByUserId).toBe(publisherId);
	});

	it("copies he.validated_* to wi.validated_* while preserving valid wi.approved_*, and fixes split pairs and REQUIRED_NULL violations (3.3)", async () => {
		const tenantId = await seedTenant("Copy & Nulls");
		const primaryAdminId = await seedTenantUser(tenantId, {
			role: "admin",
			isPrimaryAdmin: true,
		});
		const validatorId = await seedTenantUser(tenantId, {
			role: "data-validator",
		});
		const publisherId = await seedTenantUser(tenantId, { role: "admin" });

		const valAt = new Date("2026-04-02T10:00:00.000Z");
		const pubAt = new Date("2026-04-03T11:00:00.000Z");

		const hePublished = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "published",
			validatedByUserId: validatorId,
			validatedAt: valAt,
			publishedByUserId: publisherId,
			publishedAt: pubAt,
		});
		const heApprovedSplit = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "validated",
			validatedByUserId: validatorId,
			validatedAt: valAt,
		});
		const heSubmittedDirty = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "waiting-for-validation",
		});
		const heDraftDirty = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "draft",
		});

		await dr.insert(workflowInstanceTable).values([
			{
				entityId: hePublished,
				entityType: "HE",
				status: "PUBLISHED",
				approvedByUserId: validatorId,
				approvedAt: valAt,
				publishedByUserId: publisherId,
				publishedAt: pubAt,
			},
			{
				entityId: heApprovedSplit,
				entityType: "HE",
				status: "APPROVED",
				// Asymmetric split approved_* from 20261015100122 + forbidden published_*
				approvedByUserId: validatorId,
				approvedAt: null,
				publishedByUserId: publisherId,
				publishedAt: pubAt,
			},
			{
				entityId: heSubmittedDirty,
				entityType: "HE",
				status: "SUBMITTED",
				// Missing submitted_*, split validated_*, forbidden approved_* & published_*
				validatedByUserId: validatorId,
				validatedAt: null,
				approvedByUserId: validatorId,
				approvedAt: valAt,
				publishedByUserId: publisherId,
				publishedAt: pubAt,
			},
			{
				entityId: heDraftDirty,
				entityType: "HE",
				status: "DRAFT",
				submittedByUserId: validatorId,
				submittedAt: valAt,
				approvedByUserId: validatorId,
				approvedAt: valAt,
				publishedByUserId: publisherId,
				publishedAt: pubAt,
			},
		]);

		await runRepairMigration();

		const pubInst = await repository.findByEntity(hePublished, "HE");
		expect(pubInst?.validatedByUserId).toBe(validatorId);
		expect(pubInst?.validatedAt?.toISOString()).toBe(valAt.toISOString());
		expect(pubInst?.approvedByUserId).toBe(validatorId);
		expect(pubInst?.approvedAt?.toISOString()).toBe(valAt.toISOString());
		expect(pubInst?.publishedByUserId).toBe(publisherId);

		const appInst = await repository.findByEntity(heApprovedSplit, "HE");
		expect(appInst?.validatedByUserId).toBe(validatorId);
		expect(appInst?.validatedAt?.toISOString()).toBe(valAt.toISOString());
		expect(appInst?.approvedByUserId).toBe(validatorId);
		expect(appInst?.approvedAt?.toISOString()).toBe(valAt.toISOString());
		expect(appInst?.publishedByUserId).toBeNull();
		expect(appInst?.publishedAt).toBeNull();

		const subInst = await repository.findByEntity(heSubmittedDirty, "HE");
		expect(subInst?.submittedByUserId).toBe(primaryAdminId);
		expect(subInst?.validatedByUserId).toBeNull();
		expect(subInst?.validatedAt).toBeNull();
		expect(subInst?.approvedByUserId).toBeNull();
		expect(subInst?.publishedByUserId).toBeNull();

		const draftInst = await repository.findByEntity(heDraftDirty, "HE");
		expect(draftInst?.submittedByUserId).toBeNull();
		expect(draftInst?.validatedByUserId).toBeNull();
		expect(draftInst?.approvedByUserId).toBeNull();
		expect(draftInst?.publishedByUserId).toBeNull();
	});

	it("inserts missing HE workflow_instance rows from approvalStatus and preserves existing status (4.5)", async () => {
		const tenantId = await seedTenant("Missing Backfill");
		const primaryAdminId = await seedTenantUser(tenantId, {
			role: "admin",
			isPrimaryAdmin: true,
		});

		const heMissingDraft = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "draft",
		});
		const heMissingSubmitted = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "waiting-for-validation",
		});
		const heMissingRevision = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "needs-revision",
		});
		const heMissingApproved = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "validated",
		});
		const heMissingPublished = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "published",
		});

		// Existing workflow_instance whose status differs from legacy approvalStatus must keep wi.status
		const heExistingWins = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "draft",
		});
		await dr.insert(workflowInstanceTable).values({
			entityId: heExistingWins,
			entityType: "HE",
			status: "PUBLISHED",
		});

		await runRepairMigration();

		expect((await repository.findByEntity(heMissingDraft, "HE"))?.status).toBe(
			"DRAFT",
		);
		const sub = await repository.findByEntity(heMissingSubmitted, "HE");
		expect(sub?.status).toBe("SUBMITTED");
		expect(sub?.submittedByUserId).toBe(primaryAdminId);

		const rev = await repository.findByEntity(heMissingRevision, "HE");
		expect(rev?.status).toBe("REVISION_REQUESTED");
		expect(rev?.submittedByUserId).toBe(primaryAdminId);

		expect(
			(await repository.findByEntity(heMissingApproved, "HE"))?.status,
		).toBe("APPROVED");

		const pub = await repository.findByEntity(heMissingPublished, "HE");
		expect(pub).not.toBeNull();
		expect(pub?.status).toBe("PUBLISHED");
		expect(pub?.validatedByUserId).toBe(primaryAdminId);
		expect(pub?.publishedByUserId).toBe(primaryAdminId);

		// Verify initial workflow_history rows were seeded using primaryAdminId (not a cross-tenant user)
		const pubHistory = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.instanceId, pub?.id ?? ""));
		expect(pubHistory.length).toBeGreaterThanOrEqual(4);
		expect(pubHistory.every((h) => h.actingUserId === primaryAdminId)).toBe(
			true,
		);

		const existingWinsInst = await repository.findByEntity(
			heExistingWins,
			"HE",
		);
		expect(existingWinsInst?.status).toBe("PUBLISHED");
		expect(existingWinsInst?.publishedByUserId).toBe(primaryAdminId);
	});

	it("leaves REJECTED rows (without synthesizing history) and non-HE (DE, DR) rows untouched", async () => {
		const tenantId = await seedTenant("Untouched Scope");
		await seedTenantUser(tenantId, { role: "admin", isPrimaryAdmin: true });

		const heRejected = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "draft",
		});
		const deId = randomUUID();
		const drId = randomUUID();

		const [rejWi] = await dr
			.insert(workflowInstanceTable)
			.values([
				{
					entityId: heRejected,
					entityType: "HE",
					status: "REJECTED",
				},
				{
					entityId: deId,
					entityType: "DE",
					status: "PUBLISHED",
				},
				{
					entityId: drId,
					entityType: "DR",
					status: "SUBMITTED",
				},
			])
			.returning({ id: workflowInstanceTable.id });

		await runRepairMigration();

		const rejRow = await getRawWorkflowRow(heRejected, "HE");
		expect(rejRow?.status).toBe("REJECTED");
		expect(rejRow?.validatedByUserId).toBeNull();

		const rejHistory = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.instanceId, rejWi.id));
		expect(rejHistory).toHaveLength(0);

		const deRow = await getRawWorkflowRow(deId, "DE");
		expect(deRow?.validatedByUserId).toBeNull();
		expect(deRow?.publishedByUserId).toBeNull();

		const drRow = await getRawWorkflowRow(drId, "DR");
		expect(drRow?.submittedByUserId).toBeNull();
	});

	it("reassigns cross-tenant workflow_history acting_user_id to tenant fallback while preserving valid same-tenant history (3.4)", async () => {
		const tenantA = await seedTenant("Tenant A");
		const tenantB = await seedTenant("Tenant B");
		const outsiderUserId = await seedTenantUser(tenantA, {
			role: "admin",
			isPrimaryAdmin: true,
		});
		const primaryAdminB = await seedTenantUser(tenantB, {
			role: "admin",
			isPrimaryAdmin: true,
		});
		const memberB = await seedTenantUser(tenantB, { role: "data-validator" });
		const authorB = await seedTenantUser(tenantB, { role: "data-collector" });

		const heUserless = await seedRawHazardousEvent(tenantB, {
			approvalStatus: "published",
		});
		const heWithAuthor = await seedRawHazardousEvent(tenantB, {
			approvalStatus: "published",
			createdByUserId: authorB,
		});

		const [wi1] = await dr
			.insert(workflowInstanceTable)
			.values({
				entityId: heUserless,
				entityType: "HE",
				status: "PUBLISHED",
				validatedByUserId: primaryAdminB,
				validatedAt: new Date("2026-06-01T00:00:00.000Z"),
				publishedByUserId: primaryAdminB,
				publishedAt: new Date("2026-06-01T00:00:00.000Z"),
			})
			.returning({ id: workflowInstanceTable.id });

		const [wi2] = await dr
			.insert(workflowInstanceTable)
			.values({
				entityId: heWithAuthor,
				entityType: "HE",
				status: "PUBLISHED",
				validatedByUserId: primaryAdminB,
				validatedAt: new Date("2026-06-01T00:00:00.000Z"),
				publishedByUserId: primaryAdminB,
				publishedAt: new Date("2026-06-01T00:00:00.000Z"),
			})
			.returning({ id: workflowInstanceTable.id });

		const [histCrossUserless] = await dr
			.insert(workflowHistoryTable)
			.values({
				instanceId: wi1.id,
				fromStatus: null,
				toStatus: "DRAFT",
				actingUserId: outsiderUserId,
			})
			.returning({ id: workflowHistoryTable.id });

		const [histSameTenant] = await dr
			.insert(workflowHistoryTable)
			.values({
				instanceId: wi1.id,
				fromStatus: "SUBMITTED",
				toStatus: "APPROVED",
				actingUserId: memberB,
			})
			.returning({ id: workflowHistoryTable.id });

		const [histCrossWithAuthor] = await dr
			.insert(workflowHistoryTable)
			.values({
				instanceId: wi2.id,
				fromStatus: null,
				toStatus: "DRAFT",
				actingUserId: outsiderUserId,
			})
			.returning({ id: workflowHistoryTable.id });

		await runRepairMigration();

		const [afterCrossUserless] = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.id, histCrossUserless.id));
		expect(afterCrossUserless.actingUserId).toBe(primaryAdminB);

		const [afterSameTenant] = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.id, histSameTenant.id));
		expect(afterSameTenant.actingUserId).toBe(memberB);

		const [afterCrossAuthor] = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.id, histCrossWithAuthor.id));
		expect(afterCrossAuthor.actingUserId).toBe(authorB);
	});

	it("repairs cross-tenant workflow_history in a zero-user tenant when HE updated_by/created_by is present", async () => {
		const emptyTenantId = await seedTenant("NoUser With Author");
		const authorId = await seedPlainUser();
		const outsiderId = await seedPlainUser();
		const now = new Date("2026-06-01T00:00:00.000Z");

		const heId = await seedRawHazardousEvent(emptyTenantId, {
			approvalStatus: "published",
			createdByUserId: authorId,
			validatedByUserId: authorId,
			validatedAt: now,
			publishedByUserId: authorId,
			publishedAt: now,
		});
		const [wi] = await dr
			.insert(workflowInstanceTable)
			.values({
				entityId: heId,
				entityType: "HE",
				status: "PUBLISHED",
				validatedByUserId: authorId,
				validatedAt: now,
				publishedByUserId: authorId,
				publishedAt: now,
			})
			.returning({ id: workflowInstanceTable.id });
		const [wh] = await dr
			.insert(workflowHistoryTable)
			.values({
				instanceId: wi.id,
				fromStatus: null,
				toStatus: "DRAFT",
				actingUserId: outsiderId,
			})
			.returning({ id: workflowHistoryTable.id });

		await runRepairMigration();

		const [afterWh] = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.id, wh.id));
		expect(afterWh.actingUserId).toBe(authorId);
	});

	it("fails loudly when a tenant owning a userless HE requiring fallback has zero users", async () => {
		const emptyTenantId = await seedTenant("Zero Users Tenant");
		const heId = await seedRawHazardousEvent(emptyTenantId, {
			approvalStatus: "published",
		});
		await dr.insert(workflowInstanceTable).values({
			entityId: heId,
			entityType: "HE",
			status: "PUBLISHED",
		});

		let caught: unknown;
		try {
			await runRepairMigration();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeDefined();
		expect(extractCombinedErrorMessage(caught)).toContain(emptyTenantId);
	});

	it("fails loudly for a zero-user tenant when a missing published HE only has submitted_by_user_id", async () => {
		const emptyTenantId = await seedTenant("NoUser Missing Pub");
		const externalUserId = await seedPlainUser();
		await seedRawHazardousEvent(emptyTenantId, {
			approvalStatus: "published",
			submittedByUserId: externalUserId,
		});

		let caught: unknown;
		try {
			await runRepairMigration();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeDefined();
		expect(extractCombinedErrorMessage(caught)).toContain(emptyTenantId);
	});

	it("is idempotent across repeated runs", async () => {
		const tenantId = await seedTenant("Idempotent Tenant");
		const primaryAdminId = await seedTenantUser(tenantId, {
			role: "admin",
			isPrimaryAdmin: true,
		});
		const outsiderId = await seedPlainUser();

		const heBroken = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "published",
		});
		const heMissing = await seedRawHazardousEvent(tenantId, {
			approvalStatus: "waiting-for-validation",
		});

		const [wiBroken] = await dr
			.insert(workflowInstanceTable)
			.values({
				entityId: heBroken,
				entityType: "HE",
				status: "PUBLISHED",
			})
			.returning({ id: workflowInstanceTable.id });

		await dr.insert(workflowHistoryTable).values({
			instanceId: wiBroken.id,
			fromStatus: null,
			toStatus: "DRAFT",
			actingUserId: outsiderId,
		});

		await runRepairMigration();

		const snapshotWiAfterFirst = await dr
			.select()
			.from(workflowInstanceTable)
			.orderBy(workflowInstanceTable.entityId);
		const snapshotWhAfterFirst = await dr
			.select()
			.from(workflowHistoryTable)
			.orderBy(workflowHistoryTable.id);

		await runRepairMigration();

		const snapshotWiAfterSecond = await dr
			.select()
			.from(workflowInstanceTable)
			.orderBy(workflowInstanceTable.entityId);
		const snapshotWhAfterSecond = await dr
			.select()
			.from(workflowHistoryTable)
			.orderBy(workflowHistoryTable.id);

		expect(snapshotWiAfterSecond).toEqual(snapshotWiAfterFirst);
		expect(snapshotWhAfterSecond).toEqual(snapshotWhAfterFirst);

		const repairedBroken = await repository.findByEntity(heBroken, "HE");
		const repairedMissing = await repository.findByEntity(heMissing, "HE");
		expect(repairedBroken?.publishedByUserId).toBe(primaryAdminId);
		expect(repairedMissing?.submittedByUserId).toBe(primaryAdminId);
	});

	it("skips unassigned tenantless hazardous_event rows (country_accounts_id IS NULL) without mutating workflow_instance or workflow_history", async () => {
		const plainUserId = await seedPlainUser();
		const heWithExistingWi = await seedRawHazardousEvent(null, {
			approvalStatus: "published",
		});
		const heMissingWi = await seedRawHazardousEvent(null, {
			approvalStatus: "published",
		});

		const [existingWi] = await dr
			.insert(workflowInstanceTable)
			.values({
				entityId: heWithExistingWi,
				entityType: "HE",
				status: "PUBLISHED",
			})
			.returning({ id: workflowInstanceTable.id });

		const [existingWh] = await dr
			.insert(workflowHistoryTable)
			.values({
				instanceId: existingWi.id,
				fromStatus: null,
				toStatus: "DRAFT",
				actingUserId: plainUserId,
			})
			.returning({ id: workflowHistoryTable.id });

		await runRepairMigration();

		const afterWi = await getRawWorkflowRow(heWithExistingWi, "HE");
		expect(afterWi?.submittedByUserId).toBeNull();
		expect(afterWi?.submittedAt).toBeNull();
		expect(afterWi?.validatedByUserId).toBeNull();
		expect(afterWi?.validatedAt).toBeNull();
		expect(afterWi?.approvedByUserId).toBeNull();
		expect(afterWi?.approvedAt).toBeNull();
		expect(afterWi?.publishedByUserId).toBeNull();
		expect(afterWi?.publishedAt).toBeNull();

		const insertedForMissing = await getRawWorkflowRow(heMissingWi, "HE");
		expect(insertedForMissing).toBeNull();

		const [afterWh] = await dr
			.select()
			.from(workflowHistoryTable)
			.where(eq(workflowHistoryTable.id, existingWh.id));
		expect(afterWh.actingUserId).toBe(plainUserId);
	});
});
