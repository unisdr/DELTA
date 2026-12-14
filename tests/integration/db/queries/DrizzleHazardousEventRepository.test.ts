import "../setup";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import { beforeAll, describe, it, expect, vi } from "vitest";
import { and, eq, sql, TransactionRollbackError } from "drizzle-orm";
import { dr } from "~/db.server";
import type { Tx } from "~/db.server";
import { getPinoLogger } from "~/infrastructure/logging/PinoLogger.server";
import { eventTable } from "~/drizzle/schema/eventTable";
import { disasterEventTable } from "~/drizzle/schema/disasterEventTable";
import { hazardousEventTable } from "~/drizzle/schema/hazardousEventTable";
import { eventRelationshipTable } from "~/drizzle/schema/eventRelationshipTable";
import { divisionTable } from "~/drizzle/schema/divisionTable";
import { hazardousEventGeomTable } from "~/drizzle/schema/hazardousEventGeomTable";
import { hazardousEventDivisionTable } from "~/drizzle/schema/hazardousEventDivisionTable";
import { hazardousEventHazardDriverTable } from "~/domains/hazardous-events/infrastructure/hazardousEventHazardDriverTable";
import { hazardousEventAttachmentTable } from "~/domains/hazardous-events/infrastructure/hazardousEventAttachmentTable";
import { hazardousEventFieldValueTable } from "~/domains/hazardous-events/infrastructure/hazardousEventFieldValueTable";
import { hazardousEventCustomFieldValueTable } from "~/domains/hazardous-events/infrastructure/hazardousEventCustomFieldValueTable";
import { hazardousEventSpatialObservationTable } from "~/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationTable";
import { hazardousEventSpatialObservationGeomTable } from "~/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationGeomTable";
import { hazardousEventSpatialObservationDivisionTable } from "~/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationDivisionTable";
import { hazardDriverTable } from "~/domains/hazardous-events/infrastructure/hazardDriverTable";
import { hazardTypeFieldDefinitionTable } from "~/domains/hazardous-events/infrastructure/hazardTypeFieldDefinitionTable";
import { hazardTypeCustomFieldDefinitionTable } from "~/domains/hazardous-events/infrastructure/hazardTypeCustomFieldDefinitionTable";
import { DrizzleHazardousEventRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server";
import {
	API_IMPORT_ID_CONFLICT,
	OUTGOING_EVENT_RELATIONSHIP_CONFLICT,
} from "~/domains/hazardous-events/application/ports/IHazardousEventRepository";
import type { SpatialObservationRecord } from "~/domains/hazardous-events/application/ports/IHazardousEventRepository";
import { DrizzleWorkflowRepository } from "~/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.server";
import { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import { WorkflowInstance } from "~/domains/validation-workflow/domain/WorkflowInstance";
import { DrizzleHazardTaxonomyRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardTaxonomyRepository.server";
import { DrizzleCausalChainRepository } from "~/domains/hazardous-events/infrastructure/DrizzleCausalChainRepository.server";
import { DrizzleHipCrosswalkAdapter } from "~/domains/hazardous-events/infrastructure/DrizzleHipCrosswalkAdapter.server";
import { DrizzleTransactionRunner } from "~/infrastructure/DrizzleTransactionRunner.server";
import { pgErrorCode } from "~/infrastructure/pgErrorCode.server";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import { hipsVersionTable } from "~/domains/hazardous-events/infrastructure/hipsVersionTable";
import { hazardTypeTable } from "~/domains/hazardous-events/infrastructure/hazardTypeTable";
import { hazardClusterTable } from "~/domains/hazardous-events/infrastructure/hazardClusterTable";
import { specificHazardTable } from "~/domains/hazardous-events/infrastructure/specificHazardTable";
import { seedTextContent } from "../models/textContentTestHelpers";
import { UpdateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/UpdateHazardousEvent";
import { LocalDiskAttachmentStorageAdapter } from "~/domains/shared/attachments/infrastructure/LocalDiskAttachmentStorageAdapter.server";
import { DrizzleAuditLogAdapter } from "~/domains/shared/audit-log/infrastructure/DrizzleAuditLogAdapter.server";
import type { ILogger } from "~/shared/logging/ILogger";
import { HazardousEvent } from "~/domains/hazardous-events/domain/HazardousEvent";
import type { HazardousEventProps } from "~/domains/hazardous-events/domain/HazardousEvent";
import {
	ConcurrentModificationError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import {
	seedCountryAccount,
	seedHipChain,
	seedSpecificHazard,
	seedUser,
} from "../models/hazardousEventTestHelpers";
import { seedFieldDefinitionDeps } from "../models/hazardTypeFieldDefinitionTestHelpers";

async function seedHazardDriverRow(tenantId: string): Promise<string> {
	const [row] = await dr
		.insert(hazardDriverTable)
		.values({ name: `Driver ${randomUUID()}`, countryAccountsId: tenantId })
		.returning({ id: hazardDriverTable.id });
	return row.id;
}

async function seedFieldDefinition(): Promise<string> {
	const { hazardType, dataType, unit } = await seedFieldDefinitionDeps();
	const [row] = await dr
		.insert(hazardTypeFieldDefinitionTable)
		.values({
			hazardTypeId: hazardType.id,
			fieldKey: `field-${randomUUID()}`,
			label: "Field",
			dataType: dataType.id,
			required: false,
			unit: unit.id,
		})
		.returning({ id: hazardTypeFieldDefinitionTable.id });
	return row.id;
}

async function seedCustomFieldDefinition(tenantId: string): Promise<string> {
	const { hazardType, dataType, unit } = await seedFieldDefinitionDeps();
	const [row] = await dr
		.insert(hazardTypeCustomFieldDefinitionTable)
		.values({
			countryAccountsId: tenantId,
			hazardTypeId: hazardType.id,
			fieldKey: `custom-field-${randomUUID()}`,
			label: "Custom Field",
			dataType: dataType.id,
			required: false,
			unit: unit.id,
		})
		.returning({ id: hazardTypeCustomFieldDefinitionTable.id });
	return row.id;
}

interface RawHazardousEventOverrides {
	id?: string;
	tenantId?: string;
	specificHazardId?: string | null;
	startDate?: string;
	endDate?: string;
	recordOriginator?: string;
	hazardousEventStatus?: "forecasted" | "ongoing" | "passed";
	createdByUserId?: string | null;
	updatedAt?: Date | null;
	createdAt?: Date;
}

/** Raw multi-table seed bypassing the adapter under test -- the only way to construct a row the domain itself would reject. */
async function seedRawHazardousEvent(
	overrides: RawHazardousEventOverrides = {},
) {
	const tenantId = overrides.tenantId ?? (await seedCountryAccount());
	const specificHazardId =
		overrides.specificHazardId === undefined
			? await seedSpecificHazard()
			: overrides.specificHazardId;
	const [event] = await dr
		.insert(eventTable)
		.values({ id: overrides.id })
		.returning({ id: eventTable.id });
	await dr.insert(hazardousEventTable).values({
		id: event.id,
		countryAccountsId: tenantId,
		specificHazardId,
		startDate: overrides.startDate ?? "2026-01-01",
		endDate: overrides.endDate ?? "",
		nationalSpecification: "",
		description: "",
		chainsExplanation: "",
		magnitude: "",
		recordOriginator: overrides.recordOriginator ?? "",
		dataSource: "",
		createdByUserId: overrides.createdByUserId ?? null,
		updatedAt: overrides.updatedAt ?? null,
		...(overrides.createdAt !== undefined
			? { createdAt: overrides.createdAt }
			: {}),
		...(overrides.hazardousEventStatus !== undefined
			? { hazardousEventStatus: overrides.hazardousEventStatus }
			: {}),
	});
	return { id: event.id, tenantId: tenantId as string };
}

/** Full type->cluster->specificHazard chain; returns all three ids, unlike seedSpecificHazard()'s leaf-only id. */
async function seedTaxonomyChain(): Promise<{
	hazardTypeId: string;
	hazardClusterId: string;
	specificHazardId: string;
}> {
	const [hipsVersion] = await dr
		.insert(hipsVersionTable)
		.values({ versionNo: `HIPs ${randomUUID()}` })
		.returning({ id: hipsVersionTable.id });
	const [type] = await dr
		.insert(hazardTypeTable)
		.values({
			id: randomUUID(),
			nameTextContentId: await seedTextContent(`Type ${randomUUID()}`),
			hipsVersionId: hipsVersion.id,
		})
		.returning({ id: hazardTypeTable.id });
	const [cluster] = await dr
		.insert(hazardClusterTable)
		.values({
			id: randomUUID(),
			nameTextContentId: await seedTextContent(`Cluster ${randomUUID()}`),
			hazardTypeId: type.id,
		})
		.returning({ id: hazardClusterTable.id });
	const [specificHazard] = await dr
		.insert(specificHazardTable)
		.values({
			id: randomUUID(),
			nameTextContentId: await seedTextContent(`Hazard ${randomUUID()}`),
			code: `code-${randomUUID()}`,
			hazardClusterId: cluster.id,
		})
		.returning({ id: specificHazardTable.id });
	return {
		hazardTypeId: type.id,
		hazardClusterId: cluster.id,
		specificHazardId: specificHazard.id,
	};
}

/** Raw insert into workflow_instance for a HazardousEvent entity -- same raw-insert style as
 * DrizzleWorkflowRepository.test.ts's own insertInvalidRow(). */
async function seedWorkflowInstance(
	entityId: string,
	overrides: {
		status?:
			| "DRAFT"
			| "SUBMITTED"
			| "REVISION_REQUESTED"
			| "APPROVED"
			| "REJECTED"
			| "PUBLISHED";
		submittedByUserId?: string | null;
		validatedByUserId?: string | null;
		approvedByUserId?: string | null;
		publishedByUserId?: string | null;
	} = {},
): Promise<void> {
	await dr.insert(workflowInstanceTable).values({
		entityId,
		entityType: "HE",
		status: overrides.status ?? "DRAFT",
		submittedByUserId: overrides.submittedByUserId ?? null,
		validatedByUserId: overrides.validatedByUserId ?? null,
		approvedByUserId: overrides.approvedByUserId ?? null,
		publishedByUserId: overrides.publishedByUserId ?? null,
	});
}

async function insertHazardDriverLink(
	hazardousEventId: string,
	hazardDriverId: string,
): Promise<void> {
	await dr
		.insert(hazardousEventHazardDriverTable)
		.values({ hazardousEventId, hazardDriverId });
}

async function insertAttachment(
	hazardousEventId: string,
	overrides: { id?: string } = {},
): Promise<string> {
	const [row] = await dr
		.insert(hazardousEventAttachmentTable)
		.values({
			id: overrides.id ?? randomUUID(),
			hazardousEventId,
			title: "Attachment",
			type: "File",
			fileKey: `key-${randomUUID()}`,
			fileName: "file.pdf",
			fileType: "application/pdf",
			fileSize: 1024,
		})
		.returning({ id: hazardousEventAttachmentTable.id });
	return row.id;
}

async function insertFieldValue(
	hazardousEventId: string,
	hazardTypeFieldDefinitionId: string,
	value = "value",
): Promise<void> {
	await dr
		.insert(hazardousEventFieldValueTable)
		.values({ hazardousEventId, hazardTypeFieldDefinitionId, value });
}

/** Common scalar fields for a new entity, each a distinct non-empty value -- a dropped/swapped column in toRow()/toProps() would otherwise still pass, indistinguishable from a DB default.
 * createdByUserId/updatedByUserId/submittedByUserId have no FK constraint (`approvalWorkflowFields` is plain `uuid()`), so any valid uuid works here, not just a seeded user. */
function baseNewEventProps(
	id: string,
	tenantId: string,
	specificHazardId: string,
): HazardousEventProps {
	return {
		id,
		tenantId,
		specificHazardId,
		startDate: "2026-01-01",
		endDate: "2026-01-10",
		nationalSpecification: "national-spec",
		description: "original description",
		chainsExplanation: "original chains explanation",
		magnitude: "5.5",
		recordOriginator: "original originator",
		dataSource: "original source",
		hazardousEventStatus: "ongoing",
		specificHazardLocalName: "original local name",
		specificHazardNationalName: "original national name",
		apiImportId: `api-import-${randomUUID()}`,
		createdByUserId: randomUUID(),
		updatedByUserId: randomUUID(),
		submittedByUserId: randomUUID(),
		submittedAt: new Date("2026-01-01T06:00:00Z"),
		createdAt: new Date("2026-01-01T00:00:00Z"),
		updatedAt: null,
		hazardDriverIds: [],
		attachments: [],
		fieldValues: [],
		customFieldValues: [],
	};
}

/** Asserts every scalar field toRow()/toProps() maps -- catches a dropped/swapped column a narrower assertion would miss. */
function expectScalarFieldsMatch(
	actual: HazardousEvent,
	expected: HazardousEventProps,
): void {
	expect(actual.tenantId).toBe(expected.tenantId);
	expect(actual.specificHazardId).toBe(expected.specificHazardId);
	expect(actual.startDate).toBe(expected.startDate);
	expect(actual.endDate).toBe(expected.endDate);
	expect(actual.nationalSpecification).toBe(expected.nationalSpecification);
	expect(actual.description).toBe(expected.description);
	expect(actual.chainsExplanation).toBe(expected.chainsExplanation);
	expect(actual.magnitude).toBe(expected.magnitude);
	expect(actual.recordOriginator).toBe(expected.recordOriginator);
	expect(actual.dataSource).toBe(expected.dataSource);
	expect(actual.hazardousEventStatus).toBe(expected.hazardousEventStatus);
	expect(actual.specificHazardLocalName).toBe(expected.specificHazardLocalName);
	expect(actual.specificHazardNationalName).toBe(
		expected.specificHazardNationalName,
	);
	expect(actual.apiImportId).toBe(expected.apiImportId);
	expect(actual.createdByUserId).toBe(expected.createdByUserId);
	expect(actual.updatedByUserId).toBe(expected.updatedByUserId);
	expect(actual.submittedByUserId).toBe(expected.submittedByUserId);
	expect(actual.submittedAt?.getTime()).toBe(expected.submittedAt?.getTime());
	expect(actual.createdAt.getTime()).toBe(expected.createdAt.getTime());
	expect(actual.updatedAt?.getTime()).toBe(expected.updatedAt?.getTime());
}

/** Builds a valid HazardousEvent backed by real FK-referenced ids (specificHazardId/hazardDriverIds/field-definition ids), not placeholder strings a FK would reject. */
function makeHazardousEventEntity(
	props: HazardousEventProps,
	validHazardDriverIds: ReadonlySet<string> = new Set(props.hazardDriverIds),
	validCustomFieldDefinitionIds: ReadonlySet<string> = new Set(
		props.customFieldValues.map((cfv) => cfv.hazardTypeCustomFieldDefinitionId),
	),
): HazardousEvent {
	return HazardousEvent.create(
		props,
		validHazardDriverIds,
		validCustomFieldDefinitionIds,
	);
}

async function seedDivisionRow(tenantId: string | null): Promise<string> {
	const [row] = await dr
		.insert(divisionTable)
		.values({
			name: { en: `Division ${randomUUID()}` },
			countryAccountsId: tenantId,
		})
		.returning({ id: divisionTable.id });
	return row.id;
}

/** Bypasses the adapter so read-path tests don't depend on saveSpatialObservation. */
async function seedRawSpatialObservation(
	hazardousEventId: string,
	overrides: { id?: string; observationTime?: Date; note?: string | null } = {},
) {
	const [row] = await dr
		.insert(hazardousEventSpatialObservationTable)
		.values({
			id: overrides.id,
			hazardousEventId,
			observationTime: overrides.observationTime ?? new Date(),
			note: overrides.note ?? null,
		})
		.returning();
	return row;
}

async function seedRawGeom(
	observationId: string,
	geometry: unknown,
): Promise<void> {
	await dr.insert(hazardousEventSpatialObservationGeomTable).values({
		hazardousEventSpatialObservationId: observationId,
		geom: sql`ST_GeomFromGeoJSON(${JSON.stringify(geometry)})`,
	});
}

async function seedRawDivisionLink(
	observationId: string,
	divisionId: string,
): Promise<void> {
	await dr.insert(hazardousEventSpatialObservationDivisionTable).values({
		hazardousEventSpatialObservationId: observationId,
		divisionId,
	});
}

function makeSpatialObservationRecord(
	hazardousEventId: string,
	overrides: Partial<SpatialObservationRecord> = {},
): SpatialObservationRecord {
	const now = new Date("2026-01-01T00:00:00Z");
	return {
		id: randomUUID(),
		hazardousEventId,
		observationTime: now,
		note: null,
		geometries: [],
		divisionIds: [],
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

async function insertCustomFieldValue(
	hazardousEventId: string,
	hazardTypeCustomFieldDefinitionId: string,
	value = "value",
): Promise<void> {
	await dr.insert(hazardousEventCustomFieldValueTable).values({
		hazardousEventId,
		hazardTypeCustomFieldDefinitionId,
		value,
	});
}

describe("DrizzleHazardousEventRepository", () => {
	describe("findById", () => {
		it("resolves a persisted entity's full shape including all four child collections", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const hazardDriverId = await seedHazardDriverRow(tenantId);
			await insertHazardDriverLink(id, hazardDriverId);
			await insertAttachment(id);
			const fieldDefinitionId = await seedFieldDefinition();
			await insertFieldValue(id, fieldDefinitionId, "field-value");
			const customFieldDefinitionId = await seedCustomFieldDefinition(tenantId);
			await insertCustomFieldValue(id, customFieldDefinitionId, "custom-value");
			const repo = new DrizzleHazardousEventRepository(dr);

			const found = await repo.findById(id, tenantId);

			expect(found.id).toBe(id);
			expect(found.tenantId).toBe(tenantId);
			expect(found.hazardDriverIds).toEqual([hazardDriverId]);
			expect(found.attachments).toHaveLength(1);
			expect(found.attachments[0].title).toBe("Attachment");
			expect(found.fieldValues).toEqual([
				{
					hazardTypeFieldDefinitionId: fieldDefinitionId,
					value: "field-value",
				},
			]);
			expect(found.customFieldValues).toEqual([
				{
					hazardTypeCustomFieldDefinitionId: customFieldDefinitionId,
					value: "custom-value",
				},
			]);
		});

		it("throws NotFoundError for a missing id", async () => {
			const tenantId = await seedCountryAccount();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.findById(randomUUID(), tenantId as string),
			).rejects.toThrow(NotFoundError);
		});

		it("throws NotFoundError for a foreign-tenant id, not a cross-tenant leak", async () => {
			const { id } = await seedRawHazardousEvent();
			const otherTenantId = await seedCountryAccount();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.findById(id, otherTenantId as string)).rejects.toThrow(
				NotFoundError,
			);
		});

		it("propagates ValidationError unmodified for a row that fails rehydration", async () => {
			// specificHazardId NULL bypasses write-side validation (DEF-031-shaped row).
			const { id, tenantId } = await seedRawHazardousEvent({
				specificHazardId: null,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.findById(id, tenantId)).rejects.toThrow(
				ValidationError,
			);
		});

		it("rejects with NotFoundError, not a driver error, for a malformed id", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			const err = await repo
				.findById("not-a-uuid", tenantId)
				.catch((e: unknown) => e);

			expect(err).toBeInstanceOf(NotFoundError);
			expect((err as Error).message).not.toMatch(/select|query/i);
		});

		it("gives a malformed id and a missing id the same NotFoundError code", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			const malformed = await repo
				.findById("not-a-uuid", tenantId)
				.catch((e: unknown) => e);
			const missing = await repo
				.findById(randomUUID(), tenantId)
				.catch((e: unknown) => e);

			expect(malformed).toBeInstanceOf(NotFoundError);
			expect(missing).toBeInstanceOf(NotFoundError);
			expect((malformed as NotFoundError).code).toBe(
				(missing as NotFoundError).code,
			);
		});

		it("rejects a malformed id without querying, so a caller's tx stays usable", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			const found = await dr.transaction(async (tx) => {
				await expect(repo.findById("not-a-uuid", tenantId, tx)).rejects.toThrow(
					NotFoundError,
				);
				return repo.findById(id, tenantId, tx);
			});

			expect(found.id).toBe(id);
		});

		it("still resolves an existing id written in uppercase", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			const found = await repo.findById(id.toUpperCase(), tenantId);

			expect(found.id).toBe(id);
		});

		it("surfaces a malformed tenantId as the driver error, not NotFoundError", async () => {
			const repo = new DrizzleHazardousEventRepository(dr);

			const err = await repo
				.findById(randomUUID(), "not-a-uuid")
				.catch((e: unknown) => e);

			expect(err).not.toBeInstanceOf(NotFoundError);
			expect(pgErrorCode(err)).toBe("22P02");
		});

		it("propagates a non-22P02 driver error unchanged", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			// A statement in an already-aborted transaction fails with 25P02, a real driver error.
			const err = await dr
				.transaction(async (tx) => {
					await tx.execute(sql`select 1/0`).catch(() => undefined);
					await repo.findById(randomUUID(), tenantId, tx);
				})
				.catch((e: unknown) => e);

			expect(err).not.toBeInstanceOf(NotFoundError);
			expect(pgErrorCode(err)).toBe("25P02");
		});

		it("rejects each of two concurrent malformed lookups and leaves the db usable", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			const results = await Promise.allSettled([
				repo.findById("bad-1", tenantId),
				repo.findById("bad-2", tenantId),
			]);

			expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
			for (const r of results) {
				expect(r.status === "rejected" && r.reason).toBeInstanceOf(
					NotFoundError,
				);
			}
			await expect(repo.findById(id, tenantId)).resolves.toBeDefined();
		});
	});

	describe("findAll", () => {
		// Matches legacy's own hazardevent.ts:244 orderBy (desc(updatedAt)) -- most-recently-updated
		// first, not insertion/creation order.
		it("returns only rows for the given tenantId, most-recently-updated first, deterministic across repeated calls", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const otherTenantId = (await seedCountryAccount()) as string;
			const base = new Date("2026-02-01T00:00:00Z").getTime();
			const seeded = [
				await seedRawHazardousEvent({ tenantId, updatedAt: new Date(base) }),
				await seedRawHazardousEvent({
					tenantId,
					updatedAt: new Date(base + 1000),
				}),
				await seedRawHazardousEvent({
					tenantId,
					updatedAt: new Date(base + 2000),
				}),
			];
			await seedRawHazardousEvent({ tenantId: otherTenantId });
			const repo = new DrizzleHazardousEventRepository(dr);

			const firstCall = await repo.findAll(tenantId, { page: 1, pageSize: 10 });
			const secondCall = await repo.findAll(tenantId, {
				page: 1,
				pageSize: 10,
			});

			expect(firstCall.map((e) => e.id)).toEqual(
				[...seeded].reverse().map((s) => s.id),
			);
			expect(secondCall.map((e) => e.id)).toEqual(firstCall.map((e) => e.id));
		});

		it("respects page and pageSize without skipping or repeating a row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const base = new Date("2026-02-02T00:00:00Z").getTime();
			const seeded = [
				await seedRawHazardousEvent({ tenantId, updatedAt: new Date(base) }),
				await seedRawHazardousEvent({
					tenantId,
					updatedAt: new Date(base + 1000),
				}),
				await seedRawHazardousEvent({
					tenantId,
					updatedAt: new Date(base + 2000),
				}),
			];
			const repo = new DrizzleHazardousEventRepository(dr);

			const firstPage = await repo.findAll(tenantId, { page: 1, pageSize: 2 });
			const secondPage = await repo.findAll(tenantId, {
				page: 2,
				pageSize: 2,
			});

			expect(firstPage.map((e) => e.id)).toEqual([seeded[2].id, seeded[1].id]);
			expect(secondPage.map((e) => e.id)).toEqual([seeded[0].id]);
		});

		it("skips a row that fails rehydration, logging a warning, without affecting other rows on the page", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const valid = await seedRawHazardousEvent({ tenantId });
			// specificHazardId NULL fails HazardousEvent.create()'s own validation on rehydration.
			const invalid = await seedRawHazardousEvent({
				tenantId,
				specificHazardId: null,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			// Matches DrizzleWorkflowRepository.test.ts's own skip-and-log precedent (5a).
			const warnSpy = vi
				.spyOn(getPinoLogger(), "warn")
				.mockImplementation(() => {});
			try {
				const result = await repo.findAll(tenantId, { page: 1, pageSize: 10 });

				expect(result.map((e) => e.id)).toEqual([valid.id]);
				expect(warnSpy).toHaveBeenCalledTimes(1);
				expect(warnSpy).toHaveBeenCalledWith(
					expect.objectContaining({
						msg: "hazardous_event.invariant_violation_skipped",
						id: invalid.id,
					}),
				);
			} finally {
				warnSpy.mockRestore();
			}
		});
	});

	describe("countAll", () => {
		it("counts only rows for the given tenantId, ignoring pagination", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const otherTenantId = (await seedCountryAccount()) as string;
			await seedRawHazardousEvent({ tenantId });
			await seedRawHazardousEvent({ tenantId });
			await seedRawHazardousEvent({ tenantId });
			await seedRawHazardousEvent({ tenantId: otherTenantId });
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.countAll(tenantId)).resolves.toBe(3);
		});

		it("resolves 0 for a tenant with no rows", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.countAll(tenantId)).resolves.toBe(0);
		});
	});

	describe("findAll with specificHazardId filter", () => {
		it("matches only the event with that specificHazardId", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const firstSpecificHazardId = await seedSpecificHazard();
			const secondSpecificHazardId = await seedSpecificHazard();
			const first = await seedRawHazardousEvent({
				tenantId,
				specificHazardId: firstSpecificHazardId,
			});
			await seedRawHazardousEvent({
				tenantId,
				specificHazardId: secondSpecificHazardId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ specificHazardId: firstSpecificHazardId },
			);

			expect(result.map((e) => e.id)).toEqual([first.id]);
		});
	});

	describe("findAll with hazardClusterId filter", () => {
		it("matches via the taxonomy join", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const firstChain = await seedTaxonomyChain();
			const secondChain = await seedTaxonomyChain();
			const first = await seedRawHazardousEvent({
				tenantId,
				specificHazardId: firstChain.specificHazardId,
			});
			await seedRawHazardousEvent({
				tenantId,
				specificHazardId: secondChain.specificHazardId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ hazardClusterId: firstChain.hazardClusterId },
			);

			expect(result.map((e) => e.id)).toEqual([first.id]);
		});
	});

	describe("findAll with hazardTypeId filter", () => {
		it("matches via the two-hop taxonomy join", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const firstChain = await seedTaxonomyChain();
			const secondChain = await seedTaxonomyChain();
			const first = await seedRawHazardousEvent({
				tenantId,
				specificHazardId: firstChain.specificHazardId,
			});
			await seedRawHazardousEvent({
				tenantId,
				specificHazardId: secondChain.specificHazardId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ hazardTypeId: firstChain.hazardTypeId },
			);

			expect(result.map((e) => e.id)).toEqual([first.id]);
		});
	});

	describe("findAll with recordStatus filter", () => {
		it("restricts to matching workflow_instance rows", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const matching = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(matching.id, { status: "SUBMITTED" });
			const nonMatching = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(nonMatching.id, { status: "DRAFT" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordStatus: "SUBMITTED" },
			);

			expect(result.map((e) => e.id)).toEqual([matching.id]);
		});

		it("excludes a row with no workflow_instance when recordStatus is set", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const noInstance = await seedRawHazardousEvent({ tenantId });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordStatus: "SUBMITTED" },
			);

			expect(result.map((e) => e.id)).not.toContain(noInstance.id);
		});

		it("includes a row with no workflow_instance when recordStatus is not set", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const noInstance = await seedRawHazardousEvent({ tenantId });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{},
			);

			expect(result.map((e) => e.id)).toContain(noInstance.id);
		});
	});

	describe("findAll with allowedStatuses filter", () => {
		it("restricts to the given set", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const matching = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(matching.id, { status: "APPROVED" });
			const nonMatching = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(nonMatching.id, { status: "DRAFT" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ allowedStatuses: ["APPROVED", "PUBLISHED"] },
			);

			expect(result.map((e) => e.id)).toEqual([matching.id]);
		});

		it("combines with recordStatus as AND, excluding a contradictory combination", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(event.id, { status: "DRAFT" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordStatus: "DRAFT", allowedStatuses: ["APPROVED", "PUBLISHED"] },
			);

			expect(result.map((e) => e.id)).not.toContain(event.id);
		});

		it("includes a matching combination", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(event.id, { status: "PUBLISHED" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{
					recordStatus: "PUBLISHED",
					allowedStatuses: ["APPROVED", "PUBLISHED"],
				},
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});
	});

	describe("findAll with viewMyRecords filter", () => {
		it("matches by creation", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const event = await seedRawHazardousEvent({
				tenantId,
				createdByUserId: userId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ viewMyRecords: true, userId },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("matches by a workflow_instance action, not creation", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const otherUserId = await seedUser();
			const event = await seedRawHazardousEvent({
				tenantId,
				createdByUserId: otherUserId,
			});
			await seedWorkflowInstance(event.id, { publishedByUserId: userId });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ viewMyRecords: true, userId },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("matches by a workflow_instance approvedByUserId action", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const otherUserId = await seedUser();
			const event = await seedRawHazardousEvent({
				tenantId,
				createdByUserId: otherUserId,
			});
			await seedWorkflowInstance(event.id, { approvedByUserId: userId });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ viewMyRecords: true, userId },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("matches by a workflow_instance validatedByUserId action", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const otherUserId = await seedUser();
			const event = await seedRawHazardousEvent({
				tenantId,
				createdByUserId: otherUserId,
			});
			await seedWorkflowInstance(event.id, { validatedByUserId: userId });
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ viewMyRecords: true, userId },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("excludes a record with no relation to the given user", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const otherUserId = await seedUser();
			const event = await seedRawHazardousEvent({
				tenantId,
				createdByUserId: otherUserId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ viewMyRecords: true, userId },
			);

			expect(result.map((e) => e.id)).not.toContain(event.id);
		});
	});

	describe("findAll with pendingMyAction filter", () => {
		it("matches a record awaiting revision from the given user", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const event = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(event.id, {
				status: "REVISION_REQUESTED",
				submittedByUserId: userId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ pendingMyAction: true, userId },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("excludes a different status even with a matching submitter", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const event = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(event.id, {
				status: "SUBMITTED",
				submittedByUserId: userId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ pendingMyAction: true, userId },
			);

			expect(result.map((e) => e.id)).not.toContain(event.id);
		});

		// Mutation-audit gap: a matching status alone isn't enough -- the submitter check must
		// also run (catches and() silently losing its submittedByUserId condition).
		it("excludes a matching status submitted by a different user", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const userId = await seedUser();
			const otherUserId = await seedUser();
			const event = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(event.id, {
				status: "REVISION_REQUESTED",
				submittedByUserId: otherUserId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ pendingMyAction: true, userId },
			);

			expect(result.map((e) => e.id)).not.toContain(event.id);
		});
	});

	describe("findAll with fromDate/toDate filters", () => {
		it("fromDate excludes a row with an earlier startDate", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			await seedRawHazardousEvent({ tenantId, startDate: "2023-01-01" });
			const later = await seedRawHazardousEvent({
				tenantId,
				startDate: "2024-06-01",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ fromDate: "2024-01-01" },
			);

			expect(result.map((e) => e.id)).toEqual([later.id]);
		});

		// Mutation-audit gap: a row exactly ON the boundary had no assertion (catches >= vs > ).
		it("fromDate includes a row whose startDate exactly equals the filter boundary", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const onBoundary = await seedRawHazardousEvent({
				tenantId,
				startDate: "2024-01-01",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ fromDate: "2024-01-01" },
			);

			expect(result.map((e) => e.id)).toContain(onBoundary.id);
		});

		// countAll, not findAll: an empty startDate fails HazardousEvent.create()'s invariant, so
		// findAll would silently skip it regardless of filter (false positive); countAll never rehydrates.
		it("fromDate excludes a row with an empty startDate", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			await seedRawHazardousEvent({ tenantId, startDate: "" });
			await seedRawHazardousEvent({ tenantId, startDate: "2024-06-01" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const count = await repo.countAll(tenantId, { fromDate: "2024-01-01" });

			expect(count).toBe(1);
		});

		it("a year-only startDate compares at year precision", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const yearOnly = await seedRawHazardousEvent({
				tenantId,
				startDate: "2024",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ fromDate: "2024-01-01" },
			);

			expect(result.map((e) => e.id)).toContain(yearOnly.id);
		});

		// toDate mirrors fromDate but on endDate with <=, not >= -- a distinct column/operator pair
		// the dateCondition helper also handles; this closes a code-review-flagged coverage gap.
		it("toDate excludes a row with a later endDate", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			// startDate must precede endDate (HazardousEvent.create()'s own ordering invariant,
			// Decision 3) or the row fails rehydration and findAll silently skips it -- a
			// false-positive pass, the exact trap the "empty startDate" test above avoids by using
			// countAll instead.
			const earlier = await seedRawHazardousEvent({
				tenantId,
				startDate: "2020-01-01",
				endDate: "2024-01-01",
			});
			await seedRawHazardousEvent({
				tenantId,
				startDate: "2020-01-01",
				endDate: "2024-06-01",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ toDate: "2024-03-01" },
			);

			expect(result.map((e) => e.id)).toEqual([earlier.id]);
		});

		// Mutation-audit gap: a row exactly ON the boundary had no assertion (catches <= vs <).
		it("toDate includes a row whose endDate exactly equals the filter boundary", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const onBoundary = await seedRawHazardousEvent({
				tenantId,
				startDate: "2020-01-01",
				endDate: "2024-03-01",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ toDate: "2024-03-01" },
			);

			expect(result.map((e) => e.id)).toContain(onBoundary.id);
		});

		it("toDate excludes a row with an empty endDate", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			await seedRawHazardousEvent({ tenantId, endDate: "" });
			await seedRawHazardousEvent({ tenantId, endDate: "2024-01-01" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const count = await repo.countAll(tenantId, { toDate: "2024-06-01" });

			expect(count).toBe(1);
		});
	});

	describe("findAll with recordingOrganization filter", () => {
		it("a partial match qualifies", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "Ministry of Health",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordingOrganization: "Ministry" },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("match is case-insensitive", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "Ministry of Health",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordingOrganization: "ministry" },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
		});

		it("a non-matching value excludes the row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "Ministry of Health",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordingOrganization: "Ministry of Finance" },
			);

			expect(result.map((e) => e.id)).not.toContain(event.id);
		});

		// Code-review finding: a literal '_' in the filter value (SQL LIKE's single-char wildcard)
		// must match itself only -- an unescaped "_" would also match "NorthXEast", which must stay
		// excluded.
		it("a literal underscore in the filter value does not act as a single-char SQL wildcard", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "North_East Office",
			});
			const other = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "NorthXEast Office",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordingOrganization: "North_East" },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
			expect(result.map((e) => e.id)).not.toContain(other.id);
		});

		// Mutation-audit gap: only "_" was tested; a narrowed regex that stops escaping "%" would
		// let it act as SQL LIKE's own any-sequence wildcard instead of matching itself literally.
		it("a literal percent sign in the filter value does not act as a SQL wildcard", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const event = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "100% Ready Office",
			});
			const other = await seedRawHazardousEvent({
				tenantId,
				recordOriginator: "100X Ready Office",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ recordingOrganization: "100%" },
			);

			expect(result.map((e) => e.id)).toContain(event.id);
			expect(result.map((e) => e.id)).not.toContain(other.id);
		});
	});

	describe("findAll with multiple filter dimensions (AND composition)", () => {
		it("two dimensions both narrow the result", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const chain = await seedTaxonomyChain();
			await seedRawHazardousEvent({
				tenantId,
				specificHazardId: chain.specificHazardId,
				hazardousEventStatus: "forecasted",
			});
			const matching = await seedRawHazardousEvent({
				tenantId,
				specificHazardId: chain.specificHazardId,
				hazardousEventStatus: "ongoing",
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				{ hazardTypeId: chain.hazardTypeId, hazardousEventStatus: "ongoing" },
			);

			expect(result.map((e) => e.id)).toEqual([matching.id]);
		});
	});

	describe("countAll reflects the same filters as findAll", () => {
		it("countAll and findAll agree on a filtered query", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const matchingA = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(matchingA.id, { status: "SUBMITTED" });
			const matchingB = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(matchingB.id, { status: "SUBMITTED" });
			const matchingC = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(matchingC.id, { status: "SUBMITTED" });
			const nonMatchingD = await seedRawHazardousEvent({ tenantId });
			await seedWorkflowInstance(nonMatchingD.id, { status: "DRAFT" });
			await seedRawHazardousEvent({ tenantId });
			const repo = new DrizzleHazardousEventRepository(dr);
			const filters = { recordStatus: "SUBMITTED" as const };

			const count = await repo.countAll(tenantId, filters);
			const found = await repo.findAll(
				tenantId,
				{ page: 1, pageSize: 10 },
				filters,
			);

			expect(count).toBe(found.length);
			expect(count).toBe(3);
		});

		it("omitting filters counts every tenant-scoped row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			await seedRawHazardousEvent({ tenantId });
			await seedRawHazardousEvent({ tenantId });
			await seedRawHazardousEvent({ tenantId });
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.countAll(tenantId)).resolves.toBe(3);
		});
	});

	describe("insert", () => {
		it("round-trips a brand-new entity with non-empty values in all four child collections through a subsequent findById", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const hazardDriverId = await seedHazardDriverRow(tenantId);
			const fieldDefinitionId = await seedFieldDefinition();
			const customFieldDefinitionId = await seedCustomFieldDefinition(tenantId);
			const id = randomUUID();
			// Discarded by the repository, which mints its own fresh UUID at insert time
			// (design.md Decision 6) -- never asserted against the found row's id below.
			const attachmentId = randomUUID();
			const attachment = {
				id: attachmentId,
				title: "Attachment",
				type: "File" as const,
				url: null,
				tag: null,
				fileKey: "key-1",
				fileName: "file.pdf",
				fileType: "application/pdf",
				fileSize: 1024,
			};
			const props = {
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [hazardDriverId],
				attachments: [attachment],
				fieldValues: [
					{
						hazardTypeFieldDefinitionId: fieldDefinitionId,
						value: "field-value",
					},
				],
				customFieldValues: [
					{
						hazardTypeCustomFieldDefinitionId: customFieldDefinitionId,
						value: "custom-value",
					},
				],
			};
			const entity = makeHazardousEventEntity(props);
			const repo = new DrizzleHazardousEventRepository(dr);

			const inserted = await repo.insert(entity);

			expect(inserted.id).toBe(id);
			expectScalarFieldsMatch(inserted, props);
			const found = await repo.findById(id, tenantId);
			expectScalarFieldsMatch(found, props);
			expect(found.hazardDriverIds).toEqual([hazardDriverId]);
			// id is the repository's own freshly-minted UUID, not attachmentId (Decision 6).
			expect(found.attachments).toEqual([
				{ ...attachment, id: expect.any(String) },
			]);
			expect(found.fieldValues).toEqual([
				{
					hazardTypeFieldDefinitionId: fieldDefinitionId,
					value: "field-value",
				},
			]);
			expect(found.customFieldValues).toEqual([
				{
					hazardTypeCustomFieldDefinitionId: customFieldDefinitionId,
					value: "custom-value",
				},
			]);
		});

		it("persists an entity with every child collection empty, with no child rows and no malformed-empty-insert error", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const entity = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.insert(entity)).resolves.toBeDefined();
			const found = await repo.findById(id, tenantId);
			expect(found.hazardDriverIds).toEqual([]);
			expect(found.attachments).toEqual([]);
			expect(found.fieldValues).toEqual([]);
			expect(found.customFieldValues).toEqual([]);
		});

		it("rejects an id collision, not silently overwriting the existing row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			await repo.insert(
				makeHazardousEventEntity(
					baseNewEventProps(id, tenantId, specificHazardId),
				),
			);

			const colliding = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "a different event sharing the same id",
			});
			await expect(repo.insert(colliding)).rejects.toThrow(ConflictError);
			const found = await repo.findById(id, tenantId);
			expect(found.description).toBe("original description");
		});

		it("rejects with ConflictError, not a duplicate-id message, when apiImportId collides within the same tenant", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const sharedApiImportId = `api-import-${randomUUID()}`;
			const repo = new DrizzleHazardousEventRepository(dr);
			await repo.insert(
				makeHazardousEventEntity({
					...baseNewEventProps(randomUUID(), tenantId, specificHazardId),
					apiImportId: sharedApiImportId,
				}),
			);

			const second = makeHazardousEventEntity({
				...baseNewEventProps(randomUUID(), tenantId, specificHazardId),
				apiImportId: sharedApiImportId,
			});
			const err = await repo.insert(second).catch((e: unknown) => e);
			expect(err).toBeInstanceOf(ConflictError);
			expect((err as ConflictError).message).toContain("apiImportId");
		});

		// Removed (ca-shared-attachments-module, Decision 6): the repository now mints a fresh
		// UUID per attachment, so client-supplied-id PK collisions (this test's old scenario)
		// can no longer happen.

		// Sibling-code mapping: a 23503 must reject typed, not leak as a raw driver exception.
		it("rejects with ValidationError, rolling back the whole transaction, when a child collection references a nonexistent id", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const unseededDriverId = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.insert(
					makeHazardousEventEntity({
						...baseNewEventProps(id, tenantId, specificHazardId),
						hazardDriverIds: [unseededDriverId],
					}),
				),
			).rejects.toThrow(ValidationError);

			await expect(repo.findById(id, tenantId)).rejects.toThrow(NotFoundError);
			const eventRows = await dr
				.select()
				.from(eventTable)
				.where(eq(eventTable.id, id));
			expect(eventRows).toHaveLength(0);
		});

		// Decision 2 regression: loadChildCollections() read via a hard-coded this.db instead of
		// the resolved executor would see no child rows here, since nothing has committed yet.
		it("called with an externally-supplied, not-yet-committed tx, resolves with all four child collections populated", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const hazardDriverId = await seedHazardDriverRow(tenantId);
			const id = randomUUID();
			const entity = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [hazardDriverId],
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const inserted = await dr.transaction((tx) => repo.insert(entity, tx));

			expect(inserted.hazardDriverIds).toEqual([hazardDriverId]);
		});
	});

	describe("update", () => {
		it("persists a matching expectedUpdatedAt and fully replaces all four child collections", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const oldDriverId = await seedHazardDriverRow(tenantId);
			const newDriverId = await seedHazardDriverRow(tenantId);
			const oldFieldDefinitionId = await seedFieldDefinition();
			const newFieldDefinitionId = await seedFieldDefinition();
			const oldCustomFieldDefinitionId =
				await seedCustomFieldDefinition(tenantId);
			const newCustomFieldDefinitionId =
				await seedCustomFieldDefinition(tenantId);
			// Kept across update() via syncAttachments().
			const sharedAttachmentId = randomUUID();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const originalProps = {
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [oldDriverId],
				attachments: [
					{
						id: sharedAttachmentId,
						title: "Shared",
						type: "File" as const,
						url: null,
						tag: null,
						fileKey: "key-shared",
						fileName: "shared.pdf",
						fileType: "application/pdf",
						fileSize: 10,
					},
					{
						id: randomUUID(),
						title: "Removed",
						type: "File" as const,
						url: null,
						tag: null,
						fileKey: "key-removed",
						fileName: "removed.pdf",
						fileType: "application/pdf",
						fileSize: 20,
					},
				],
				fieldValues: [
					{
						hazardTypeFieldDefinitionId: oldFieldDefinitionId,
						value: "old-field-value",
					},
				],
				customFieldValues: [
					{
						hazardTypeCustomFieldDefinitionId: oldCustomFieldDefinitionId,
						value: "old-custom-value",
					},
				],
			};
			const original = makeHazardousEventEntity(originalProps);
			const persistedOriginal = await repo.insert(original);
			const persistedSharedId = persistedOriginal.attachments.find(
				(a) => a.fileKey === "key-shared",
			)!.id;

			const addedAttachmentId = randomUUID();
			const changedProps = {
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [newDriverId],
				description: "updated description",
				updatedAt: new Date("2026-01-02T00:00:00Z"),
				attachments: [
					{
						id: persistedSharedId,
						title: "Shared",
						type: "File" as const,
						url: null,
						tag: null,
						fileKey: "key-shared",
						fileName: "shared.pdf",
						fileType: "application/pdf",
						fileSize: 10,
					},
					{
						id: addedAttachmentId,
						title: "Added",
						type: "File" as const,
						url: null,
						tag: null,
						fileKey: "key-added",
						fileName: "added.pdf",
						fileType: "application/pdf",
						fileSize: 30,
					},
				],
				fieldValues: [
					{
						hazardTypeFieldDefinitionId: newFieldDefinitionId,
						value: "new-field-value",
					},
				],
				customFieldValues: [
					{
						hazardTypeCustomFieldDefinitionId: newCustomFieldDefinitionId,
						value: "new-custom-value",
					},
				],
			};
			const changed = makeHazardousEventEntity(changedProps);
			const updated = await repo.update(changed, original.updatedAt);

			expectScalarFieldsMatch(updated, changedProps);
			const found = await repo.findById(id, tenantId);
			expectScalarFieldsMatch(found, changedProps);
			expect(found.hazardDriverIds).toEqual([newDriverId]);
			const sharedAfter = found.attachments.find(
				(a) => a.fileKey === "key-shared",
			);
			const addedAfter = found.attachments.find(
				(a) => a.fileKey === "key-added",
			);
			expect(sharedAfter?.id).toBe(persistedSharedId);
			expect(addedAfter?.id).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
			);
			expect(addedAfter?.id).not.toBe(addedAttachmentId);
			expect(found.attachments.map((a) => a.fileKey).sort()).toEqual(
				["key-added", "key-shared"].sort(),
			);
			expect(found.fieldValues).toEqual([
				{
					hazardTypeFieldDefinitionId: newFieldDefinitionId,
					value: "new-field-value",
				},
			]);
			expect(found.customFieldValues).toEqual([
				{
					hazardTypeCustomFieldDefinitionId: newCustomFieldDefinitionId,
					value: "new-custom-value",
				},
			]);
		});

		it("leaves attachment rows, IDs, and createdAt untouched when replaceAttachments is false", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const inserted = await repo.insert(
				makeHazardousEventEntity({
					...baseNewEventProps(id, tenantId, specificHazardId),
					attachments: [
						{
							id: randomUUID(),
							title: "Existing link",
							type: "Link" as const,
							url: "https://example.com/1",
							tag: null,
							fileKey: null,
							fileName: null,
							fileType: null,
							fileSize: null,
						},
					],
				}),
			);
			const existingAttachmentId = inserted.attachments[0].id;
			const [beforeRow] = await dr
				.select()
				.from(hazardousEventAttachmentTable)
				.where(eq(hazardousEventAttachmentTable.id, existingAttachmentId));

			const changed = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "scalar only update",
				updatedAt: new Date("2026-01-03T00:00:00Z"),
				attachments: [],
			});
			const updated = await repo.update(
				changed,
				inserted.updatedAt,
				undefined,
				{
					replaceAttachments: false,
				},
			);

			expect(updated.description).toBe("scalar only update");
			expect(updated.attachments).toEqual(inserted.attachments);
			const [afterRow] = await dr
				.select()
				.from(hazardousEventAttachmentTable)
				.where(eq(hazardousEventAttachmentTable.id, existingAttachmentId));
			expect(afterRow).toEqual(beforeRow);
		});

		it("preserves owned attachment IDs and createdAt in place while minting fresh UUIDs for new, blank, non-UUID, duplicate, and foreign IDs", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const eventId = randomUUID();
			const foreignEventId = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);

			const persistedMain = await repo.insert(
				makeHazardousEventEntity({
					...baseNewEventProps(eventId, tenantId, specificHazardId),
					attachments: [
						{
							id: randomUUID(),
							title: "Kept link",
							type: "Link" as const,
							url: "https://example.com/kept",
							tag: null,
							fileKey: null,
							fileName: null,
							fileType: null,
							fileSize: null,
						},
						{
							id: randomUUID(),
							title: "Removed link",
							type: "Link" as const,
							url: "https://example.com/removed",
							tag: null,
							fileKey: null,
							fileName: null,
							fileType: null,
							fileSize: null,
						},
					],
				}),
			);
			const persistedForeign = await repo.insert(
				makeHazardousEventEntity({
					...baseNewEventProps(foreignEventId, tenantId, specificHazardId),
					attachments: [
						{
							id: randomUUID(),
							title: "Foreign link",
							type: "Link" as const,
							url: "https://example.com/foreign",
							tag: null,
							fileKey: null,
							fileName: null,
							fileType: null,
							fileSize: null,
						},
					],
				}),
			);

			const keptId = persistedMain.attachments.find(
				(a) => a.title === "Kept link",
			)!.id;
			const foreignId = persistedForeign.attachments[0].id;
			const [keptBefore] = await dr
				.select()
				.from(hazardousEventAttachmentTable)
				.where(eq(hazardousEventAttachmentTable.id, keptId));

			const updateTime = new Date(
				(keptBefore.updatedAt?.getTime() ?? Date.now()) + 60_000,
			);
			const changed = makeHazardousEventEntity({
				...baseNewEventProps(eventId, tenantId, specificHazardId),
				updatedAt: updateTime,
				attachments: [
					{
						id: keptId,
						title: "Kept link renamed",
						type: "Link" as const,
						url: "https://example.com/kept-v2",
						tag: [{ id: "s1", name: "Sector" }],
						fileKey: null,
						fileName: null,
						fileType: null,
						fileSize: null,
					},
					{
						id: keptId,
						title: "Duplicate id item",
						type: "Link" as const,
						url: "https://example.com/dup",
						tag: null,
						fileKey: null,
						fileName: null,
						fileType: null,
						fileSize: null,
					},
					{
						id: foreignId,
						title: "Claimed foreign id",
						type: "Link" as const,
						url: "https://example.com/forged",
						tag: null,
						fileKey: null,
						fileName: null,
						fileType: null,
						fileSize: null,
					},
					{
						id: "temp-widget-1",
						title: "Temp widget id",
						type: "Link" as const,
						url: "https://example.com/temp",
						tag: null,
						fileKey: null,
						fileName: null,
						fileType: null,
						fileSize: null,
					},
					{
						id: "",
						title: "Blank CSV id",
						type: "Link" as const,
						url: "https://example.com/blank",
						tag: null,
						fileKey: null,
						fileName: null,
						fileType: null,
						fileSize: null,
					},
				],
			});

			const updated = await repo.update(
				changed,
				persistedMain.updatedAt,
				undefined,
				{ replaceAttachments: true },
			);

			const keptAfter = updated.attachments.find(
				(a) => a.title === "Kept link renamed",
			)!;
			expect(keptAfter.id).toBe(keptId);
			expect(keptAfter.url).toBe("https://example.com/kept-v2");
			expect(keptAfter.tag).toEqual([{ id: "s1", name: "Sector" }]);
			const [keptRowAfter] = await dr
				.select()
				.from(hazardousEventAttachmentTable)
				.where(eq(hazardousEventAttachmentTable.id, keptId));
			expect(keptRowAfter.createdAt.getTime()).toBe(
				keptBefore.createdAt.getTime(),
			);
			expect(keptRowAfter.updatedAt?.getTime()).toBe(
				changed.updatedAt!.getTime(),
			);
			expect(keptRowAfter.updatedAt?.getTime()).toBeGreaterThan(
				keptBefore.updatedAt!.getTime(),
			);

			const dupAfter = updated.attachments.find(
				(a) => a.title === "Duplicate id item",
			)!;
			const foreignClaimedAfter = updated.attachments.find(
				(a) => a.title === "Claimed foreign id",
			)!;
			const tempAfter = updated.attachments.find(
				(a) => a.title === "Temp widget id",
			)!;
			const blankAfter = updated.attachments.find(
				(a) => a.title === "Blank CSV id",
			)!;
			for (const item of [
				dupAfter,
				foreignClaimedAfter,
				tempAfter,
				blankAfter,
			]) {
				expect(item.id).toMatch(
					/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
				);
				expect(item.id).not.toBe(keptId);
				expect(item.id).not.toBe(foreignId);
			}
			expect(
				updated.attachments.find((a) => a.title === "Removed link"),
			).toBeUndefined();

			const foreignReloaded = await repo.findById(foreignEventId, tenantId);
			expect(foreignReloaded.attachments).toHaveLength(1);
			expect(foreignReloaded.attachments[0].id).toBe(foreignId);
			expect(foreignReloaded.attachments[0].title).toBe("Foreign link");
		});

		it("accepts a null expectedUpdatedAt for a row never updated since insert()", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			await repo.insert(original);
			expect(original.updatedAt).toBeNull();

			const changed = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "first update",
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			});
			await expect(repo.update(changed, null)).resolves.toBeDefined();
			const found = await repo.findById(id, tenantId);
			expect(found.description).toBe("first update");
		});

		// Chains a real findById-read token through two further updates: match, then stale.
		it("accepts a real (non-null) expectedUpdatedAt read back from findById, and rejects a now-stale one", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			await repo.insert(
				makeHazardousEventEntity(
					baseNewEventProps(id, tenantId, specificHazardId),
				),
			);
			await repo.update(
				makeHazardousEventEntity({
					...baseNewEventProps(id, tenantId, specificHazardId),
					description: "first update",
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				}),
				null,
			);
			const afterFirstUpdate = await repo.findById(id, tenantId);
			expect(afterFirstUpdate.updatedAt).not.toBeNull();

			const second = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "second update",
				updatedAt: new Date("2026-01-03T00:00:00Z"),
			});
			await expect(
				repo.update(second, afterFirstUpdate.updatedAt),
			).resolves.toBeDefined();

			const third = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "third update (stale)",
				updatedAt: new Date("2026-01-04T00:00:00Z"),
			});
			// Reuses the now-stale token -- proves the equality check, not just "accepted once".
			await expect(
				repo.update(third, afterFirstUpdate.updatedAt),
			).rejects.toThrow(ConcurrentModificationError);
		});

		// Pins the millisecond-truncated comparison (Decision 3) against a microsecond-precision value.
		it("matches a legacy-shaped, microsecond-precision updated_at via the millisecond-truncated comparison", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			await repo.insert(
				makeHazardousEventEntity(
					baseNewEventProps(id, tenantId, specificHazardId),
				),
			);
			const legacyTimestamp = "2026-01-02 03:04:05.123456";
			await dr.execute(
				sql`UPDATE hazardous_event SET updated_at = ${legacyTimestamp}::timestamp WHERE id = ${id}::uuid`,
			);

			const beforeUpdate = await repo.findById(id, tenantId);
			expect(beforeUpdate.updatedAt?.toISOString()).toBe(
				"2026-01-02T03:04:05.123Z",
			);

			const changed = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "post-legacy-row update",
				updatedAt: new Date("2026-01-05T00:00:00Z"),
			});
			await expect(
				repo.update(changed, beforeUpdate.updatedAt),
			).resolves.toBeDefined();
		});

		// Forces a non-UTC session to prove Decision 3's "no ::timestamptz cast" genuinely holds.
		it("is unaffected by the session's own TimeZone, confirming no ::timestamptz cast (design.md Decision 3)", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			await repo.insert(
				makeHazardousEventEntity(
					baseNewEventProps(id, tenantId, specificHazardId),
				),
			);
			await repo.update(
				makeHazardousEventEntity({
					...baseNewEventProps(id, tenantId, specificHazardId),
					description: "first update",
					updatedAt: new Date("2026-01-02T00:00:00Z"),
				}),
				null,
			);
			const afterFirstUpdate = await repo.findById(id, tenantId);

			await dr.execute(sql`SET TIME ZONE 'Asia/Kolkata'`);
			try {
				const changed = makeHazardousEventEntity({
					...baseNewEventProps(id, tenantId, specificHazardId),
					description: "update under a non-UTC session timezone",
					updatedAt: new Date("2026-01-03T00:00:00Z"),
				});
				await expect(
					repo.update(changed, afterFirstUpdate.updatedAt),
				).resolves.toBeDefined();
			} finally {
				await dr.execute(sql`RESET TIME ZONE`);
			}
		});

		it("rejects a stale expectedUpdatedAt with ConcurrentModificationError, touching no child collection", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const keptDriverId = await seedHazardDriverRow(tenantId);
			const fieldDefinitionId = await seedFieldDefinition();
			const customFieldDefinitionId = await seedCustomFieldDefinition(tenantId);
			const keptAttachmentId = randomUUID();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [keptDriverId],
			});
			await repo.insert(original);
			const firstUpdateProps = {
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [keptDriverId],
				updatedAt: new Date("2026-01-02T00:00:00Z"),
				attachments: [
					{
						id: keptAttachmentId,
						title: "Kept",
						type: "File" as const,
						url: null,
						tag: null,
						fileKey: "key-kept",
						fileName: "kept.pdf",
						fileType: "application/pdf",
						fileSize: 10,
					},
				],
				fieldValues: [
					{
						hazardTypeFieldDefinitionId: fieldDefinitionId,
						value: "kept-field-value",
					},
				],
				customFieldValues: [
					{
						hazardTypeCustomFieldDefinitionId: customFieldDefinitionId,
						value: "kept-custom-value",
					},
				],
			};
			const firstUpdate = makeHazardousEventEntity(firstUpdateProps);
			await repo.update(firstUpdate, original.updatedAt);

			// Everything emptied/changed -- would be the wrong result if rejection didn't stop it.
			const staleAttempt = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [],
				attachments: [],
				fieldValues: [],
				customFieldValues: [],
				description: "stale write",
				updatedAt: new Date("2026-01-03T00:00:00Z"),
			});
			await expect(
				repo.update(staleAttempt, original.updatedAt),
			).rejects.toThrow(ConcurrentModificationError);

			const found = await repo.findById(id, tenantId);
			expectScalarFieldsMatch(found, firstUpdateProps);
			expect(found.hazardDriverIds).toEqual([keptDriverId]);
			// id is the repository's own freshly-minted UUID, not keptAttachmentId (Decision 6).
			expect(found.attachments).toEqual(
				firstUpdateProps.attachments.map((a) => ({
					...a,
					id: expect.any(String),
				})),
			);
			expect(found.fieldValues).toEqual(firstUpdateProps.fieldValues);
			expect(found.customFieldValues).toEqual(
				firstUpdateProps.customFieldValues,
			);
		});

		it("lets exactly one of two concurrent updates against the same previously-read row win, with no interleaving", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const driverA = await seedHazardDriverRow(tenantId);
			const driverB = await seedHazardDriverRow(tenantId);
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			await repo.insert(original);

			// Distinct hazardDriverIds too -- "no interleaving" must hold for every field, not one.
			const callerAProps = {
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "caller A",
				hazardDriverIds: [driverA],
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			};
			const callerBProps = {
				...baseNewEventProps(id, tenantId, specificHazardId),
				description: "caller B",
				hazardDriverIds: [driverB],
				updatedAt: new Date("2026-01-03T00:00:00Z"),
			};
			const callerA = makeHazardousEventEntity(callerAProps);
			const callerB = makeHazardousEventEntity(callerBProps);

			const outcomes = await Promise.allSettled([
				repo.update(callerA, original.updatedAt),
				repo.update(callerB, original.updatedAt),
			]);

			const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
			const rejected = outcomes.filter((o) => o.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
				ConcurrentModificationError,
			);

			const found = await repo.findById(id, tenantId);
			const winnerDescription = (
				fulfilled[0] as PromiseFulfilledResult<HazardousEvent>
			).value.description;
			const winnerProps =
				winnerDescription === "caller A" ? callerAProps : callerBProps;
			expect(["caller A", "caller B"]).toContain(winnerDescription);
			expectScalarFieldsMatch(found, winnerProps);
			expect(found.hazardDriverIds).toEqual(winnerProps.hazardDriverIds);
		});

		it("rejects with ConcurrentModificationError, not resurrecting the row, when the row no longer exists", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			await repo.insert(original);
			// Raw delete bypasses the adapter's own delete(), isolating update()'s CAS guard.
			await dr
				.delete(hazardousEventTable)
				.where(eq(hazardousEventTable.id, id));
			await dr.delete(eventTable).where(eq(eventTable.id, id));

			const staleUpdate = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			});
			await expect(
				repo.update(staleUpdate, original.updatedAt),
			).rejects.toThrow(ConcurrentModificationError);

			await expect(repo.findById(id, tenantId)).rejects.toThrow(NotFoundError);
		});

		it("rejects with ConflictError, not ConcurrentModificationError, when the id belongs to a different tenant", async () => {
			const tenantA = (await seedCountryAccount()) as string;
			const tenantB = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity(
				baseNewEventProps(id, tenantA, specificHazardId),
			);
			await repo.insert(original);

			const wrongTenantAttempt = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantB, specificHazardId),
				description: "wrong tenant",
			});
			const err = await repo
				.update(wrongTenantAttempt, original.updatedAt)
				.catch((e: unknown) => e);
			// CME extends ConflictError -- the explicit `.not` confirms this is identity-mismatch.
			expect(err).toBeInstanceOf(ConflictError);
			expect(err).not.toBeInstanceOf(ConcurrentModificationError);

			const found = await repo.findById(id, tenantA);
			expect(found.description).toBe("original description");
		});

		it("rejects with ValidationError, touching no child collection, on malformed input (22P02)", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const keptDriverId = await seedHazardDriverRow(tenantId);
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [keptDriverId],
			});
			await repo.insert(original);

			const malformed = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [],
				updatedByUserId: "not-a-uuid",
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			});
			await expect(repo.update(malformed, original.updatedAt)).rejects.toThrow(
				ValidationError,
			);

			const found = await repo.findById(id, tenantId);
			expect(found.hazardDriverIds).toEqual([keptDriverId]);
			expect(found.updatedByUserId).toBe(original.updatedByUserId);
		});

		it("rejects with ValidationError, rolling back the delete-and-reinsert, when a changed child collection references a nonexistent id", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const keptDriverId = await seedHazardDriverRow(tenantId);
			const unseededDriverId = randomUUID();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const original = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [keptDriverId],
			});
			await repo.insert(original);

			const changed = makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				hazardDriverIds: [unseededDriverId],
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			});
			await expect(repo.update(changed, original.updatedAt)).rejects.toThrow(
				ValidationError,
			);

			// Rollback must restore the original collection, not leave it empty post-delete.
			const found = await repo.findById(id, tenantId);
			expect(found.hazardDriverIds).toEqual([keptDriverId]);
		});
	});

	describe("touchUpdatedAt", () => {
		it("sets updatedAt when previously null and advances monotonically within the same millisecond", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const initial = await repo.findById(id, tenantId);
			expect(initial.updatedAt).toBeNull();

			const t1 = new Date("2026-01-02T03:04:05.123Z");
			await dr.transaction(async (tx) => {
				await repo.touchUpdatedAt(id, tenantId, t1, tx);
			});
			const afterFirst = await repo.findById(id, tenantId);
			expect(afterFirst.updatedAt?.getTime()).toBe(t1.getTime());

			// Same millisecond call must still advance monotonically so optimistic locks trigger.
			await dr.transaction(async (tx) => {
				await repo.touchUpdatedAt(id, tenantId, t1, tx);
			});
			const afterSecond = await repo.findById(id, tenantId);
			expect(afterSecond.updatedAt?.getTime()).toBe(t1.getTime() + 1);

			await dr.transaction(async (tx) => {
				await repo.touchUpdatedAt(id, tenantId, t1, tx);
			});
			const afterThird = await repo.findById(id, tenantId);
			expect(afterThird.updatedAt?.getTime()).toBe(t1.getTime() + 2);
		});

		it("respects millisecond bump and optimistic-lock equality under non-UTC PostgreSQL session TIME ZONE", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const t1 = new Date("2026-01-02T03:04:05.123Z");

			await dr.execute(sql`SET TIME ZONE 'Asia/Kolkata'`);
			try {
				await dr.transaction(async (tx) => {
					await repo.touchUpdatedAt(id, tenantId, t1, tx);
				});
				const afterFirst = await repo.findById(id, tenantId);
				expect(afterFirst.updatedAt?.getTime()).toBe(t1.getTime());

				await dr.transaction(async (tx) => {
					await repo.touchUpdatedAt(id, tenantId, t1, tx);
				});
				const afterSecond = await repo.findById(id, tenantId);
				expect(afterSecond.updatedAt?.getTime()).toBe(t1.getTime() + 1);

				const next = makeHazardousEventEntity({
					...baseNewEventProps(id, tenantId, afterSecond.specificHazardId),
					description: "after non-UTC touch",
					updatedAt: new Date("2026-01-02T03:04:06.000Z"),
				});
				const updated = await repo.update(next, afterSecond.updatedAt);
				expect(updated.description).toBe("after non-UTC touch");
			} finally {
				await dr.execute(sql`RESET TIME ZONE`);
			}
		});

		it("throws NotFoundError for missing, foreign-tenant, or malformed IDs without poisoning tx", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const otherTenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				dr.transaction((tx) =>
					repo.touchUpdatedAt(randomUUID(), tenantId, new Date(), tx),
				),
			).rejects.toThrow(NotFoundError);

			await expect(
				dr.transaction((tx) =>
					repo.touchUpdatedAt(id, otherTenantId, new Date(), tx),
				),
			).rejects.toThrow(NotFoundError);

			await dr.transaction(async (tx) => {
				await expect(
					repo.touchUpdatedAt("not-a-uuid", tenantId, new Date(), tx),
				).rejects.toThrow(NotFoundError);
				// Transaction must remain usable after catching malformed-id NotFoundError.
				const stillReadable = await repo.findById(id, tenantId, tx);
				expect(stillReadable.id).toBe(id);
			});
		});
	});

	describe("delete", () => {
		it("removes the hazardous_event row, incoming event_relationship rows, and the event supertype row, in one transaction", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const { id: causeId } = await seedRawHazardousEvent({ tenantId });
			// This event (id) as the effect/child side -- the incoming role delete() cleans up.
			await dr
				.insert(eventRelationshipTable)
				.values({ parentId: causeId, childId: id, type: "caused_by" });
			const repo = new DrizzleHazardousEventRepository(dr);

			await repo.delete(id, tenantId);

			const heRows = await dr
				.select()
				.from(hazardousEventTable)
				.where(eq(hazardousEventTable.id, id));
			const eventRows = await dr
				.select()
				.from(eventTable)
				.where(eq(eventTable.id, id));
			const relationshipRows = await dr
				.select()
				.from(eventRelationshipTable)
				.where(eq(eventRelationshipTable.childId, id));
			expect(heRows).toHaveLength(0);
			expect(eventRows).toHaveLength(0);
			expect(relationshipRows).toHaveLength(0);
		});

		it("cascades to remove all four child collections, not just the parent rows", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const hazardDriverId = await seedHazardDriverRow(tenantId);
			const fieldDefinitionId = await seedFieldDefinition();
			const customFieldDefinitionId = await seedCustomFieldDefinition(tenantId);
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			await repo.insert(
				makeHazardousEventEntity({
					...baseNewEventProps(id, tenantId, specificHazardId),
					hazardDriverIds: [hazardDriverId],
					attachments: [
						{
							id: randomUUID(),
							title: "Attachment",
							type: "File" as const,
							url: null,
							tag: null,
							fileKey: "key-1",
							fileName: "file.pdf",
							fileType: "application/pdf",
							fileSize: 1,
						},
					],
					fieldValues: [
						{
							hazardTypeFieldDefinitionId: fieldDefinitionId,
							value: "field-value",
						},
					],
					customFieldValues: [
						{
							hazardTypeCustomFieldDefinitionId: customFieldDefinitionId,
							value: "custom-value",
						},
					],
				}),
			);

			await repo.delete(id, tenantId);

			const driverRows = await dr
				.select()
				.from(hazardousEventHazardDriverTable)
				.where(eq(hazardousEventHazardDriverTable.hazardousEventId, id));
			const attachmentRows = await dr
				.select()
				.from(hazardousEventAttachmentTable)
				.where(eq(hazardousEventAttachmentTable.hazardousEventId, id));
			const fieldValueRows = await dr
				.select()
				.from(hazardousEventFieldValueTable)
				.where(eq(hazardousEventFieldValueTable.hazardousEventId, id));
			const customFieldValueRows = await dr
				.select()
				.from(hazardousEventCustomFieldValueTable)
				.where(eq(hazardousEventCustomFieldValueTable.hazardousEventId, id));
			expect(driverRows).toHaveLength(0);
			expect(attachmentRows).toHaveLength(0);
			expect(fieldValueRows).toHaveLength(0);
			expect(customFieldValueRows).toHaveLength(0);
		});

		it("touches nothing for a foreign-tenant id -- not the hazardous_event row, not any event_relationship row, not the event row", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const otherTenantId = (await seedCountryAccount()) as string;
			const { id: causeId } = await seedRawHazardousEvent({ tenantId });
			await dr
				.insert(eventRelationshipTable)
				.values({ parentId: causeId, childId: id, type: "caused_by" });
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(repo.delete(id, otherTenantId)).resolves.toBeUndefined();

			await expect(repo.findById(id, tenantId)).resolves.toBeDefined();
			const relationshipRows = await dr
				.select()
				.from(eventRelationshipTable)
				.where(eq(eventRelationshipTable.childId, id));
			expect(relationshipRows).toHaveLength(1);
			const eventRows = await dr
				.select()
				.from(eventTable)
				.where(eq(eventTable.id, id));
			expect(eventRows).toHaveLength(1);
		});

		it("rejects with ConflictError, rolling back the whole transaction, when a pre-existing outgoing event_relationship row exists", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const { id: effectId } = await seedRawHazardousEvent({ tenantId });
			const { id: causeId } = await seedRawHazardousEvent({ tenantId });
			// Outgoing role (Decision 8's inherited gap) must map to ConflictError, not leak raw.
			await dr
				.insert(eventRelationshipTable)
				.values({ parentId: id, childId: effectId, type: "caused_by" });
			// Also an incoming row -- rollback must leave both roles intact, not just this one.
			await dr
				.insert(eventRelationshipTable)
				.values({ parentId: causeId, childId: id, type: "caused_by" });
			const repo = new DrizzleHazardousEventRepository(dr);

			const rejection = repo.delete(id, tenantId);
			await expect(rejection).rejects.toThrow(ConflictError);
			// Explicit marker the presentation layer keys the "caused by" message off (6l); message/status unchanged.
			await expect(rejection).rejects.toMatchObject({
				message: "Delete events that are caused by this event first",
				statusHint: 409,
				context: {
					id,
					tenantId,
					reason: OUTGOING_EVENT_RELATIONSHIP_CONFLICT,
				},
			});

			// Whole transaction rolled back -- nothing partially deleted.
			await expect(repo.findById(id, tenantId)).resolves.toBeDefined();
			const outgoingRows = await dr
				.select()
				.from(eventRelationshipTable)
				.where(eq(eventRelationshipTable.parentId, id));
			expect(outgoingRows).toHaveLength(1);
			const incomingRows = await dr
				.select()
				.from(eventRelationshipTable)
				.where(eq(eventRelationshipTable.childId, id));
			expect(incomingRows).toHaveLength(1);
		});

		it("resolves normally for a malformed id, leaving every hazardous_event, event_relationship and event row", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const { id: causeId } = await seedRawHazardousEvent({ tenantId });
			await dr
				.insert(eventRelationshipTable)
				.values({ parentId: causeId, childId: id, type: "caused_by" });
			const countRows = async () => ({
				he: (await dr.select().from(hazardousEventTable)).length,
				rel: (await dr.select().from(eventRelationshipTable)).length,
				ev: (await dr.select().from(eventTable)).length,
			});
			const before = await countRows();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.delete("not-a-uuid", tenantId),
			).resolves.toBeUndefined();

			expect(await countRows()).toEqual(before);
		});

		it("surfaces a malformed tenantId as the driver error and deletes nothing", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			const err = await repo.delete(id, "not-a-uuid").catch((e: unknown) => e);

			expect(pgErrorCode(err)).toBe("22P02");
			await expect(repo.findById(id, tenantId)).resolves.toBeDefined();
		});

		it("leaves a caller's tx usable after a malformed-id delete inside it", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			const found = await dr.transaction(async (tx) => {
				await repo.delete("not-a-uuid", tenantId, tx);
				return repo.findById(id, tenantId, tx);
			});

			expect(found.id).toBe(id);
		});

		it("resolves both calls without throwing when delete() is called twice concurrently for the same zero-dependency event", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				Promise.all([repo.delete(id, tenantId), repo.delete(id, tenantId)]),
			).resolves.toEqual([undefined, undefined]);
		});

		// Only one specific 23503 constraint is mapped to ConflictError -- any other rethrows raw.
		it("lets an unmapped 23503 (a referencing disaster_event row) propagate raw, not mapped to ConflictError", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const [disasterEventRow] = await dr
				.insert(eventTable)
				.values({})
				.returning({ id: eventTable.id });
			await dr
				.insert(disasterEventTable)
				.values({ id: disasterEventRow.id, hazardousEventId: id });
			const repo = new DrizzleHazardousEventRepository(dr);

			const err = await repo.delete(id, tenantId).catch((e: unknown) => e);

			expect(err).not.toBeInstanceOf(ConflictError);
			expect(err).not.toBeInstanceOf(ValidationError);
			const cause = (err as { cause?: { code?: string; constraint?: string } })
				.cause;
			expect(cause?.code).toBe("23503");
			expect(cause?.constraint).toBe(
				"disaster_event_hazardous_event_id_hazardous_event_id_fk",
			);
			// Whole transaction rolled back -- nothing partially deleted.
			await expect(repo.findById(id, tenantId)).resolves.toBeDefined();
		});
	});

	describe("countReferencingDisasterEvents", () => {
		async function seedDisasterEvent(
			hazardousEventId: string,
			countryAccountsId: string | null,
		): Promise<void> {
			const [event] = await dr
				.insert(eventTable)
				.values({})
				.returning({ id: eventTable.id });
			await dr.insert(disasterEventTable).values({
				id: event.id,
				hazardousEventId,
				countryAccountsId,
			});
		}

		it("resolves zero when no disaster_event row references the given hazardousEventId", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.countReferencingDisasterEvents(id, tenantId),
			).resolves.toBe(0);
		});

		it("resolves the count of multiple referencing disaster_event rows", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			await seedDisasterEvent(id, tenantId);
			await seedDisasterEvent(id, tenantId);
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.countReferencingDisasterEvents(id, tenantId),
			).resolves.toBe(2);
		});

		it("excludes a disaster_event row referencing a different hazardousEventId", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const { id: otherId } = await seedRawHazardousEvent({ tenantId });
			await seedDisasterEvent(otherId, tenantId);
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.countReferencingDisasterEvents(id, tenantId),
			).resolves.toBe(0);
		});

		it("still counts a referencing disaster_event row belonging to a different tenant", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const otherTenantId = (await seedCountryAccount()) as string;
			await seedDisasterEvent(id, otherTenantId);
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.countReferencingDisasterEvents(id, tenantId),
			).resolves.toBe(1);
		});

		it("still counts a referencing disaster_event row with a null countryAccountsId", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			await seedDisasterEvent(id, null);
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.countReferencingDisasterEvents(id, tenantId),
			).resolves.toBe(1);
		});

		it("is unaffected by a tenantId argument unrelated to either the hazardous_event or disaster_event rows' own tenant", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			await seedDisasterEvent(id, tenantId);
			const unrelatedTenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.countReferencingDisasterEvents(id, unrelatedTenantId),
			).resolves.toBe(1);
		});
	});

	describe("findByIdForUpdate", () => {
		it("resolves the matching entity, including child collections, under an open tx", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const hazardDriverId = await seedHazardDriverRow(tenantId);
			await insertHazardDriverLink(id, hazardDriverId);
			const repo = new DrizzleHazardousEventRepository(dr);

			const found = await dr.transaction((tx) =>
				repo.findByIdForUpdate(id, tenantId, tx),
			);

			expect(found.id).toBe(id);
			expect(found.hazardDriverIds).toEqual([hazardDriverId]);
		});

		it("throws NotFoundError for a missing id", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				dr.transaction((tx) =>
					repo.findByIdForUpdate(randomUUID(), tenantId, tx),
				),
			).rejects.toThrow(NotFoundError);
		});

		it("throws NotFoundError for a malformed id inside a tx", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				dr.transaction((tx) =>
					repo.findByIdForUpdate("not-a-uuid", tenantId, tx),
				),
			).rejects.toThrow(NotFoundError);
		});

		it("leaves the caller's tx usable after a malformed-id NotFoundError", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			const found = await dr.transaction(async (tx) => {
				await expect(
					repo.findByIdForUpdate("not-a-uuid", tenantId, tx),
				).rejects.toThrow(NotFoundError);
				return repo.findByIdForUpdate(id, tenantId, tx);
			});

			expect(found.id).toBe(id);
		});

		it("throws NotFoundError for a foreign-tenant id, same as findById", async () => {
			const { id } = await seedRawHazardousEvent();
			const otherTenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				dr.transaction((tx) => repo.findByIdForUpdate(id, otherTenantId, tx)),
			).rejects.toThrow(NotFoundError);
		});

		it("propagates ValidationError unmodified for a row that fails rehydration", async () => {
			const { id, tenantId } = await seedRawHazardousEvent({
				specificHazardId: null,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				dr.transaction((tx) => repo.findByIdForUpdate(id, tenantId, tx)),
			).rejects.toThrow(ValidationError);
		});

		// PGlite can't discriminate FOR UPDATE from no lock at all (design.md Risks) — this proves
		// the write waits for the transaction to end, not specifically that the lock enforces it.
		it("blocks a concurrent disaster_event insert referencing the locked row until the lock-holding transaction ends, then fails with a foreign-key violation once the row is deleted", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			let releaseLock: () => void = () => {};
			const lockAcquired = new Promise<void>((resolve) => {
				releaseLock = resolve;
			});
			let finishTx: () => void = () => {};
			const holdTx = new Promise<void>((resolve) => {
				finishTx = resolve;
			});

			const txPromise = dr.transaction(async (tx) => {
				await repo.findByIdForUpdate(id, tenantId, tx);
				releaseLock();
				await holdTx;
				// Deletes the locked row before the transaction commits -- this is what the
				// blocked insert, below, must fail against once it's finally allowed through.
				await repo.delete(id, tenantId, tx);
			});

			await lockAcquired;

			const insertPromise = (async () => {
				const [event] = await dr
					.insert(eventTable)
					.values({})
					.returning({ id: eventTable.id });
				await dr.insert(disasterEventTable).values({
					id: event.id,
					hazardousEventId: id,
					countryAccountsId: tenantId,
				});
				return event.id;
			})();

			const raceOutcome = await Promise.race([
				insertPromise.then(() => "insert-finished" as const),
				new Promise<"timeout">((resolve) =>
					setTimeout(() => resolve("timeout"), 200),
				),
			]);
			expect(raceOutcome).toBe("timeout");

			finishTx();
			await txPromise;

			// The blocked insert, once unblocked by the commit, fails with a foreign-key
			// violation against the now-deleted row -- not a silent success (DEF-033's own fix).
			await expect(insertPromise).rejects.toThrow();
			const remaining = await dr
				.select()
				.from(disasterEventTable)
				.where(eq(disasterEventTable.hazardousEventId, id));
			expect(remaining).toHaveLength(0);
		});
	});

	describe("findCurrentSpatialObservation", () => {
		it("resolves null when no observation exists", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.findCurrentSpatialObservation(id, tenantId),
			).resolves.toBeNull();
		});

		it("resolves the single observation with geometries and divisionIds populated", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const divisionId = await seedDivisionRow(tenantId);
			const observation = await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-01-01T00:00:00Z"),
				note: "a note",
			});
			await seedRawGeom(observation.id, { type: "Point", coordinates: [1, 1] });
			await seedRawDivisionLink(observation.id, divisionId);
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findCurrentSpatialObservation(id, tenantId);

			expect(result?.id).toBe(observation.id);
			expect(result?.hazardousEventId).toBe(id);
			expect(result?.observationTime.getTime()).toBe(
				observation.observationTime.getTime(),
			);
			expect(result?.updatedAt.getTime()).toBe(observation.updatedAt.getTime());
			expect(result?.note).toBe("a note");
			expect(result?.geometries).toEqual([
				{ type: "Point", coordinates: [1, 1] },
			]);
			expect(result?.divisionIds).toEqual([divisionId]);
		});

		// A backfilled earlier observationTime inserted after a later one must not become "current".
		it("does not select a backfilled earlier observationTime inserted after a later one", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const later = await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-03-01T00:00:00Z"),
			});
			await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-01-15T00:00:00Z"),
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findCurrentSpatialObservation(id, tenantId);

			expect(result?.id).toBe(later.id);
		});

		// Companion to the test above with insertion order reversed -- together they rule out a
		// coincidental insertion-order match standing in for a real ORDER BY.
		it("still selects the later observationTime when it is inserted first, not just when it is inserted last", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-01-15T00:00:00Z"),
			});
			const later = await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-03-01T00:00:00Z"),
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findCurrentSpatialObservation(id, tenantId);

			expect(result?.id).toBe(later.id);
		});

		it("resolves null for a hazardousEventId belonging to a different tenant", async () => {
			const { id } = await seedRawHazardousEvent();
			await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-01-01T00:00:00Z"),
			});
			const otherTenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.findCurrentSpatialObservation(id, otherTenantId),
			).resolves.toBeNull();
		});

		// Decision 2/9 regression shape, same as findSpatialObservationByTime's own tx test below.
		it("called with an externally-supplied, not-yet-committed tx, sees the caller's own uncommitted observation row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const entity = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			const observationTime = new Date("2026-02-01T00:00:00Z");

			const result = await dr.transaction(async (tx) => {
				await repo.insert(entity, tx);
				await tx
					.insert(hazardousEventSpatialObservationTable)
					.values({ hazardousEventId: id, observationTime });
				return repo.findCurrentSpatialObservation(id, tenantId, tx);
			});

			expect(result).not.toBeNull();
		});
	});

	describe("findSpatialObservationByTime", () => {
		it("resolves the exact-time match with geometries/divisionIds populated", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const divisionId = await seedDivisionRow(tenantId);
			const observationTime = new Date("2026-02-01T00:00:00Z");
			const observation = await seedRawSpatialObservation(id, {
				observationTime,
				note: "exact match",
			});
			await seedRawGeom(observation.id, { type: "Point", coordinates: [3, 3] });
			await seedRawDivisionLink(observation.id, divisionId);
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findSpatialObservationByTime(
				id,
				observationTime,
				tenantId,
			);

			expect(result?.id).toBe(observation.id);
			expect(result?.hazardousEventId).toBe(id);
			expect(result?.updatedAt.getTime()).toBe(observation.updatedAt.getTime());
			expect(result?.geometries).toEqual([
				{ type: "Point", coordinates: [3, 3] },
			]);
			expect(result?.divisionIds).toEqual([divisionId]);
		});

		// Decision 2/9 regression shape: a hard-coded this.db read would not see this still-open
		// transaction's own uncommitted observation row.
		it("called with an externally-supplied, not-yet-committed tx, sees the caller's own uncommitted observation row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const entity = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			const observationTime = new Date("2026-02-01T00:00:00Z");

			const result = await dr.transaction(async (tx) => {
				await repo.insert(entity, tx);
				await tx
					.insert(hazardousEventSpatialObservationTable)
					.values({ hazardousEventId: id, observationTime });
				return repo.findSpatialObservationByTime(
					id,
					observationTime,
					tenantId,
					tx,
				);
			});

			expect(result).not.toBeNull();
		});

		it("resolves null for a different observationTime", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			await seedRawSpatialObservation(id, {
				observationTime: new Date("2026-02-01T00:00:00Z"),
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.findSpatialObservationByTime(
					id,
					new Date("2026-02-02T00:00:00Z"),
					tenantId,
				),
			).resolves.toBeNull();
		});

		it("resolves null for a foreign-tenant hazardousEventId at an observationTime that has a real observation under a different tenant", async () => {
			const { id } = await seedRawHazardousEvent();
			const observationTime = new Date("2026-02-01T00:00:00Z");
			await seedRawSpatialObservation(id, { observationTime });
			const otherTenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);

			await expect(
				repo.findSpatialObservationByTime(id, observationTime, otherTenantId),
			).resolves.toBeNull();
		});

		// This is the exact query RecordSpatialObservationUseCase's own duplicate-conflict check relies on.
		it("resolves the existing record (not null) for an already-seeded exact observationTime", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const observationTime = new Date("2026-02-01T00:00:00Z");
			const observation = await seedRawSpatialObservation(id, {
				observationTime,
			});
			const repo = new DrizzleHazardousEventRepository(dr);

			const result = await repo.findSpatialObservationByTime(
				id,
				observationTime,
				tenantId,
			);

			expect(result).not.toBeNull();
			expect(result?.id).toBe(observation.id);
		});
	});

	describe("saveSpatialObservation", () => {
		it("saves an observation with more division links than one insert's bind-parameter limit (6d-2)", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const inserted = await dr.execute<{ id: string }>(sql`
				INSERT INTO division (name, country_accounts_id)
				SELECT jsonb_build_object('en', 'Bulk ' || g), ${tenantId}::uuid
				FROM generate_series(1, 40000) g
				RETURNING id`);
			const divisionIds = inserted.rows.map((row) => row.id);
			const repo = new DrizzleHazardousEventRepository(dr);

			const saved = await repo.saveSpatialObservation(
				id,
				makeSpatialObservationRecord(id, { divisionIds }),
				tenantId,
			);

			expect(saved.divisionIds).toHaveLength(40_000);
		}, 120_000);

		it("rejects with ValidationError when observation.hazardousEventId differs from the hazardousEventId parameter, writing no row", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(randomUUID());

			await expect(
				repo.saveSpatialObservation(id, observation, tenantId),
			).rejects.toThrow(ValidationError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
		});

		it("rejects with NotFoundError for a hazardousEventId that doesn't exist, writing no row", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);
			const missingId = randomUUID();
			const observation = makeSpatialObservationRecord(missingId);

			await expect(
				repo.saveSpatialObservation(missingId, observation, tenantId),
			).rejects.toThrow(NotFoundError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(
					eq(hazardousEventSpatialObservationTable.hazardousEventId, missingId),
				);
			expect(rows).toHaveLength(0);
		});

		it("rejects with NotFoundError for a hazardousEventId that exists under a different tenant, writing no row", async () => {
			const { id } = await seedRawHazardousEvent();
			const otherTenantId = (await seedCountryAccount()) as string;
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id);

			await expect(
				repo.saveSpatialObservation(id, observation, otherTenantId),
			).rejects.toThrow(NotFoundError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
		});

		// Guards against a weakened id filter: a tenant that owns other events must still be
		// rejected for a foreign event, not let the tenant-only half of the check pass it through.
		it("rejects with NotFoundError for a foreign-tenant hazardousEventId even when the acting tenant owns other hazardous events of its own", async () => {
			const { id: foreignId } = await seedRawHazardousEvent();
			const { tenantId: actingTenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(foreignId);

			await expect(
				repo.saveSpatialObservation(foreignId, observation, actingTenantId),
			).rejects.toThrow(NotFoundError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(
					eq(hazardousEventSpatialObservationTable.hazardousEventId, foreignId),
				);
			expect(rows).toHaveLength(0);
		});

		it("rejects with ValidationError when a divisionIds entry belongs to a different tenant, writing no parent or geometry row", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const otherTenantId = (await seedCountryAccount()) as string;
			const foreignDivisionId = await seedDivisionRow(otherTenantId);
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id, {
				geometries: [{ type: "Point", coordinates: [1, 1] }],
				divisionIds: [foreignDivisionId],
			});

			await expect(
				repo.saveSpatialObservation(id, observation, tenantId),
			).rejects.toThrow(ValidationError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
			// Scoped to this test's own observation.id, not the whole table (shared across every test here).
			const geomRows = await dr
				.select()
				.from(hazardousEventSpatialObservationGeomTable)
				.where(
					eq(
						hazardousEventSpatialObservationGeomTable.hazardousEventSpatialObservationId,
						observation.id,
					),
				);
			expect(geomRows).toHaveLength(0);
		});

		// Guards against a weakened division tenant filter: owning a real division of its own
		// must not let the tenant's foreign-division check pass by coincidence of a non-empty result.
		it("rejects with ValidationError for a foreign-tenant divisionId even when the acting tenant owns a real division of its own", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const ownDivisionId = await seedDivisionRow(tenantId);
			const otherTenantId = (await seedCountryAccount()) as string;
			const foreignDivisionId = await seedDivisionRow(otherTenantId);
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id, {
				divisionIds: [ownDivisionId, foreignDivisionId],
			});

			await expect(
				repo.saveSpatialObservation(id, observation, tenantId),
			).rejects.toThrow(ValidationError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
		});

		it("persists a brand-new observation across all three tables and round-trips via findSpatialObservationByTime", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const divisionId = await seedDivisionRow(tenantId);
			const repo = new DrizzleHazardousEventRepository(dr);
			const createdAt = new Date("2026-01-01T00:00:00Z");
			const observationTime = new Date("2026-02-01T00:00:00Z");
			const observation = makeSpatialObservationRecord(id, {
				observationTime,
				note: "a note",
				geometries: [{ type: "Point", coordinates: [1, 1] }],
				divisionIds: [divisionId],
				createdAt,
				updatedAt: createdAt,
			});

			const saved = await repo.saveSpatialObservation(
				id,
				observation,
				tenantId,
			);

			expect(saved.geometries).toEqual([
				{ type: "Point", coordinates: [1, 1] },
			]);
			expect(saved.divisionIds).toEqual([divisionId]);
			expect(saved.createdAt.getTime()).toBe(createdAt.getTime());

			const found = await repo.findSpatialObservationByTime(
				id,
				observationTime,
				tenantId,
			);
			expect(found?.geometries).toEqual([
				{ type: "Point", coordinates: [1, 1] },
			]);
			expect(found?.divisionIds).toEqual([divisionId]);
		});

		it("replacing an existing observation updates its fields, preserves createdAt, and drops stale geom/division rows rather than merging", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const divisionA = await seedDivisionRow(tenantId);
			const repo = new DrizzleHazardousEventRepository(dr);
			const createdAt = new Date("2026-01-01T00:00:00Z");
			const observationTime = new Date("2026-02-01T00:00:00Z");
			const original = makeSpatialObservationRecord(id, {
				observationTime,
				note: "original",
				geometries: [
					{ type: "Point", coordinates: [1, 1] },
					{ type: "Point", coordinates: [2, 2] },
				],
				divisionIds: [divisionA],
				createdAt,
				updatedAt: createdAt,
			});
			await repo.saveSpatialObservation(id, original, tenantId);

			// A caller-supplied createdAt that differs from the original must still be ignored on replace.
			const replacement = makeSpatialObservationRecord(id, {
				id: original.id,
				observationTime,
				note: "replaced",
				geometries: [{ type: "Point", coordinates: [9, 9] }],
				divisionIds: [],
				createdAt: new Date("2026-05-01T00:00:00Z"),
				updatedAt: new Date("2026-05-01T00:00:00Z"),
			});

			const saved = await repo.saveSpatialObservation(
				id,
				replacement,
				tenantId,
			);

			expect(saved.note).toBe("replaced");
			expect(saved.geometries).toEqual([
				{ type: "Point", coordinates: [9, 9] },
			]);
			expect(saved.divisionIds).toEqual([]);
			expect(saved.createdAt.getTime()).toBe(createdAt.getTime());
			// The SET clause must advance updatedAt on replace -- dropping it from onConflictDoUpdate
			// would leave this stale at the original insert's value.
			expect(saved.updatedAt.getTime()).toBe(replacement.updatedAt.getTime());

			const found = await repo.findSpatialObservationByTime(
				id,
				observationTime,
				tenantId,
			);
			expect(found?.geometries).toEqual([
				{ type: "Point", coordinates: [9, 9] },
			]);
			expect(found?.divisionIds).toEqual([]);
			expect(found?.updatedAt.getTime()).toBe(replacement.updatedAt.getTime());
		});

		it("rejects with ConflictError when observation.id is already used under a different hazardousEventId, leaving the original unchanged", async () => {
			const { id: hazardousEventIdA, tenantId } = await seedRawHazardousEvent();
			const { id: hazardousEventIdB } = await seedRawHazardousEvent({
				tenantId,
			});
			const repo = new DrizzleHazardousEventRepository(dr);
			const observationA = makeSpatialObservationRecord(hazardousEventIdA, {
				observationTime: new Date("2026-02-01T00:00:00Z"),
				note: "original",
			});
			await repo.saveSpatialObservation(
				hazardousEventIdA,
				observationA,
				tenantId,
			);

			const colliding = makeSpatialObservationRecord(hazardousEventIdB, {
				id: observationA.id,
				observationTime: new Date("2026-03-01T00:00:00Z"),
				note: "colliding",
			});

			await expect(
				repo.saveSpatialObservation(hazardousEventIdB, colliding, tenantId),
			).rejects.toThrow(ConflictError);

			const found = await repo.findSpatialObservationByTime(
				hazardousEventIdA,
				observationA.observationTime,
				tenantId,
			);
			expect(found?.note).toBe("original");
		});

		// Regression guard: a hard-coded this.db read inside the ownership check would not see this still-open transaction's own uncommitted hazardous_event row.
		it("called with an externally-supplied, not-yet-committed tx, sees the caller's own uncommitted hazardous_event row for the ownership check", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const id = randomUUID();
			const repo = new DrizzleHazardousEventRepository(dr);
			const entity = makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			);
			const observation = makeSpatialObservationRecord(id, {
				observationTime: new Date("2026-02-01T00:00:00Z"),
			});

			const saved = await dr.transaction(async (tx) => {
				await repo.insert(entity, tx);
				return repo.saveSpatialObservation(id, observation, tenantId, tx);
			});

			expect(saved.id).toBe(observation.id);
		});

		// Same lock-then-delete race as DEF-033's own test above, but racing saveSpatialObservation's
		// insert against its own parent-row FK, proving mapSpatialWriteError disambiguates this from
		// the division-id case rather than mislabeling it.
		it("maps a 23503 against a hazardous_event row deleted mid-race to NotFoundError, not the division-id message", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id, {
				observationTime: new Date("2026-02-01T00:00:00Z"),
			});

			let releaseLock: () => void = () => {};
			const lockAcquired = new Promise<void>((resolve) => {
				releaseLock = resolve;
			});
			let finishTx: () => void = () => {};
			const holdTx = new Promise<void>((resolve) => {
				finishTx = resolve;
			});

			const txPromise = dr.transaction(async (tx) => {
				await repo.findByIdForUpdate(id, tenantId, tx);
				releaseLock();
				await holdTx;
				await repo.delete(id, tenantId, tx);
			});

			await lockAcquired;

			const savePromise = repo.saveSpatialObservation(
				id,
				observation,
				tenantId,
			);

			const raceOutcome = await Promise.race([
				savePromise.then(() => "save-finished" as const),
				new Promise<"timeout">((resolve) =>
					setTimeout(() => resolve("timeout"), 200),
				),
			]);
			expect(raceOutcome).toBe("timeout");

			finishTx();
			await txPromise;

			await expect(savePromise).rejects.toThrow(NotFoundError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
		});

		it("rejects with ValidationError, writing no row, when observation.id is not a valid uuid (22P02)", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id, {
				id: "not-a-uuid",
				observationTime: new Date("2026-02-01T00:00:00Z"),
			});

			await expect(
				repo.saveSpatialObservation(id, observation, tenantId),
			).rejects.toThrow(ValidationError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
		});

		it("rejects with ValidationError when divisionIds contains a duplicate id that collides on the DB's own unique constraint", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const divisionId = await seedDivisionRow(tenantId);
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id, {
				observationTime: new Date("2026-02-01T00:00:00Z"),
				divisionIds: [divisionId, divisionId],
			});

			await expect(
				repo.saveSpatialObservation(id, observation, tenantId),
			).rejects.toThrow(ValidationError);
		});

		it("rejects a malformed geometries element with ValidationError, writing no row", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const observation = makeSpatialObservationRecord(id, {
				observationTime: new Date("2026-02-01T00:00:00Z"),
				geometries: [{ type: "Point" }],
			});

			await expect(
				repo.saveSpatialObservation(id, observation, tenantId),
			).rejects.toThrow(ValidationError);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, id));
			expect(rows).toHaveLength(0);
		});

		it("lets exactly one of two concurrent saveSpatialObservation calls for the same hazardousEventId/observationTime succeed, the other rejecting with ConflictError", async () => {
			const { id, tenantId } = await seedRawHazardousEvent();
			const repo = new DrizzleHazardousEventRepository(dr);
			const observationTime = new Date("2026-02-01T00:00:00Z");
			const observationA = makeSpatialObservationRecord(id, {
				observationTime,
			});
			const observationB = makeSpatialObservationRecord(id, {
				observationTime,
			});

			const outcomes = await Promise.allSettled([
				repo.saveSpatialObservation(id, observationA, tenantId),
				repo.saveSpatialObservation(id, observationB, tenantId),
			]);

			const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
			const rejected = outcomes.filter((o) => o.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
				ConflictError,
			);

			const rows = await dr
				.select()
				.from(hazardousEventSpatialObservationTable)
				.where(
					and(
						eq(hazardousEventSpatialObservationTable.hazardousEventId, id),
						eq(
							hazardousEventSpatialObservationTable.observationTime,
							observationTime,
						),
					),
				);
			expect(rows).toHaveLength(1);
		});
	});
});

/** No-op logger -- logging isn't under test here. */
class NoOpLogger implements ILogger {
	info(): void {}
	warn(): void {}
	error(): void {}
	debug(): void {}
}

/** Test-only subclass: barriers both racers' findById() calls so both read the same pre-write
 * token before either writes. Gated here, not on update() -- PGlite fully serializes concurrent
 * db.transaction() calls, so gating inside update() (now called within transactionRunner.run())
 * would deadlock the second caller's transaction open. */
class RaceBarrierHazardousEventRepository extends DrizzleHazardousEventRepository {
	private arrivals = 0;
	private release: () => void = () => {};
	private readonly barrier = new Promise<void>((resolve) => {
		this.release = resolve;
	});

	override async findById(
		id: string,
		tenantId: string,
		tx?: Tx,
	): Promise<HazardousEvent> {
		this.arrivals += 1;
		if (this.arrivals >= 2) {
			this.release();
		}
		await this.barrier;
		return super.findById(id, tenantId, tx);
	}
}

describe("UpdateHazardousEventUseCase against the real adapter", () => {
	it("lets exactly one of two concurrent execute() calls for the same event win, racing against the real DrizzleHazardousEventRepository", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const actingUserId = await seedUser();
		const id = randomUUID();
		const setupRepo = new DrizzleHazardousEventRepository(dr);
		const workflowRepository = new DrizzleWorkflowRepository(dr);
		const taxonomyRepository = new DrizzleHazardTaxonomyRepository(dr);
		const causalChainRepository = new DrizzleCausalChainRepository(dr);
		const recordSpatialObservationUseCase = {
			execute: async (): Promise<never> => {
				throw new Error("not used -- no spatialObservation is sent");
			},
		};

		await setupRepo.insert(
			makeHazardousEventEntity(
				baseNewEventProps(id, tenantId, specificHazardId),
			),
		);
		await workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);
		// Non-null updatedAt -- exercises the date_trunc CAS branch, the common production path.
		await setupRepo.update(
			makeHazardousEventEntity({
				...baseNewEventProps(id, tenantId, specificHazardId),
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			}),
			null,
		);
		const beforeRace = await setupRepo.findById(id, tenantId);
		expect(beforeRace.updatedAt).not.toBeNull();

		const raceRepo = new RaceBarrierHazardousEventRepository(dr);
		// Never actually touched -- this test's command omits `attachments` entirely, so
		// resolveAttachmentsForWrite's early-return path means no promote()/delete() call happens.
		const attachmentStoragePort = new LocalDiskAttachmentStorageAdapter(
			path.join(os.tmpdir(), "delta-test-uploads-unused"),
		);
		const useCase = new UpdateHazardousEventUseCase(
			new NoOpLogger(),
			taxonomyRepository,
			raceRepo,
			new GetWorkflowInstanceByEntityUseCase(workflowRepository),
			causalChainRepository,
			recordSpatialObservationUseCase,
			new DrizzleTransactionRunner(dr),
			new DrizzleHipCrosswalkAdapter(dr),
			attachmentStoragePort,
			new DrizzleAuditLogAdapter(dr),
		);

		const outcomes = await Promise.allSettled([
			useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "caller A",
			}),
			useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "caller B",
			}),
		]);

		const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
		const rejected = outcomes.filter((o) => o.status === "rejected");
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
			ConcurrentModificationError,
		);

		const found = await setupRepo.findById(id, tenantId);
		expect(["caller A", "caller B"]).toContain(found.description);
		const winnerDescription = (
			fulfilled[0] as PromiseFulfilledResult<{ description: string }>
		).value.description;
		expect(found.description).toBe(winnerDescription);
	});
});

// ---------------------------------------------------------------------------
// ca-he-csv-migration tasks.md 5.1 -- specs/hazardous-event-repository-port
// (findIdByApiImportId, findExportRows).
// ---------------------------------------------------------------------------
interface ExportSeedOverrides {
	id?: string;
	tenantId: string | null;
	specificHazardId: string | null;
	apiImportId?: string | null;
	approvalStatus?: "draft" | "published";
	hip?: { hipHazardId: string; hipClusterId: string; hipTypeId: string };
}

/** Direct insert, so a null tenant, a null specific hazard or legacy columns can be seeded. */
async function seedExportEvent(
	overrides: ExportSeedOverrides,
): Promise<string> {
	const [event] = await dr
		.insert(eventTable)
		.values({ id: overrides.id })
		.returning({ id: eventTable.id });
	await dr.insert(hazardousEventTable).values({
		id: event.id,
		countryAccountsId: overrides.tenantId,
		specificHazardId: overrides.specificHazardId,
		apiImportId: overrides.apiImportId ?? null,
		startDate: "2026-01-01",
		...(overrides.approvalStatus !== undefined
			? { approvalStatus: overrides.approvalStatus }
			: {}),
		...(overrides.hip ?? {}),
	});
	return event.id;
}

describe("DrizzleHazardousEventRepository CSV ports (ca-he-csv-migration)", () => {
	const repo = new DrizzleHazardousEventRepository(dr);

	beforeAll(async () => {
		// Warms PGlite and the adapter modules once, outside any per-test timeout.
		await seedCountryAccount();
	}, 60_000);

	describe("findIdByApiImportId", () => {
		it("Scenario: Match in the tenant -- resolves with that event's id", async () => {
			const tenantId = (await seedCountryAccount()) as string;
			const apiImportId = `A1-${randomUUID()}`;
			const id = await seedExportEvent({
				tenantId,
				specificHazardId: await seedSpecificHazard(),
				apiImportId,
			});

			await expect(
				repo.findIdByApiImportId(apiImportId, tenantId),
			).resolves.toBe(id);
		});

		it("Scenario: Same id in another tenant is not visible -- resolves null", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const t2 = (await seedCountryAccount()) as string;
			const apiImportId = `A1-${randomUUID()}`;
			await seedExportEvent({
				tenantId: t2,
				specificHazardId: await seedSpecificHazard(),
				apiImportId,
			});

			await expect(
				repo.findIdByApiImportId(apiImportId, t1),
			).resolves.toBeNull();
		});

		it("Scenario: A null-tenant legacy row is not visible -- resolves null", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const apiImportId = `A1-${randomUUID()}`;
			await seedExportEvent({
				tenantId: null,
				specificHazardId: null,
				apiImportId,
			});

			await expect(
				repo.findIdByApiImportId(apiImportId, t1),
			).resolves.toBeNull();
		});

		it("an empty apiImportId resolves null and does not match rows whose api_import_id is empty", async () => {
			const t1 = (await seedCountryAccount()) as string;
			await seedExportEvent({
				tenantId: t1,
				specificHazardId: await seedSpecificHazard(),
				apiImportId: "",
			});

			await expect(repo.findIdByApiImportId("", t1)).resolves.toBeNull();
		});

		it("Scenario: Uncommitted insert in the same transaction is visible -- resolves with the id when read with tx", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const apiImportId = `A1-${randomUUID()}`;
			const id = randomUUID();

			let found: string | null = null;
			try {
				await dr.transaction(async (tx) => {
					await tx.insert(eventTable).values({ id });
					await tx.insert(hazardousEventTable).values({
						id,
						countryAccountsId: t1,
						specificHazardId,
						apiImportId,
					});
					found = await repo.findIdByApiImportId(apiImportId, t1, tx);
					tx.rollback();
				});
			} catch (err) {
				if (!(err instanceof TransactionRollbackError)) {
					throw err;
				}
			}

			expect(found).toBe(id);
			await expect(
				repo.findIdByApiImportId(apiImportId, t1),
			).resolves.toBeNull();
		});
	});

	describe("findExportRows", () => {
		it("Scenario: A row that findAll skips is returned -- specificHazardId null in findExportRows, still skipped by findAll", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const nullHazardId = await seedExportEvent({
				tenantId: t1,
				specificHazardId: null,
			});

			const rows = await repo.findExportRows(t1);
			expect(rows.map((r) => r.id)).toEqual([nullHazardId]);
			expect(rows[0].specificHazardId).toBeNull();

			const warnSpy = vi
				.spyOn(getPinoLogger(), "warn")
				.mockImplementation(() => {});
			try {
				const listed = await repo.findAll(t1, { page: 1, pageSize: 10 });
				expect(listed.map((e) => e.id)).not.toContain(nullHazardId);
			} finally {
				warnSpy.mockRestore();
			}
		});

		it("Scenario: Tenant scope and order -- only T1 events, sorted by id ascending", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const t2 = (await seedCountryAccount()) as string;
			const specificHazardId = await seedSpecificHazard();
			const ids = [randomUUID(), randomUUID(), randomUUID()].sort().reverse();
			// Seeded in descending id order, so an insertion-order result would fail.
			for (const id of ids) {
				await seedExportEvent({ id, tenantId: t1, specificHazardId });
			}
			const otherTenantId = await seedExportEvent({
				tenantId: t2,
				specificHazardId,
			});

			const rows = await repo.findExportRows(t1);

			expect(rows.map((r) => r.id)).toEqual([...ids].sort());
			expect(rows.map((r) => r.id)).not.toContain(otherTenantId);
			expect(rows.every((r) => r.tenantId === t1)).toBe(true);
		});

		it("Scenario: Legacy fallback values are carried for an unmigrated row -- workflowStatus null, legacy status published, parent P", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const hip = await seedHipChain();
			const id = await seedExportEvent({
				tenantId: t1,
				specificHazardId: null,
				approvalStatus: "published",
				hip,
			});
			const [parent] = await dr
				.insert(eventTable)
				.values({})
				.returning({ id: eventTable.id });
			await dr
				.insert(eventRelationshipTable)
				.values({ parentId: parent.id, childId: id, type: "caused_by" });

			const [row] = await repo.findExportRows(t1);

			expect(row.id).toBe(id);
			expect(row.workflowStatus).toBeNull();
			expect(row.legacyApprovalStatus).toBe("published");
			expect(row.legacyParentId).toBe(parent.id);
			expect(row.causeId).toBeNull();
			expect(row.legacyHipHazardId).toBe(hip.hipHazardId);
			expect(row.legacyHipClusterId).toBe(hip.hipClusterId);
			expect(row.legacyHipTypeId).toBe(hip.hipTypeId);
			expect(row.hazardSourceRefId).toBeNull();
		});

		it("a CA row carries its workflow status and attribution, CA cause id, and the three taxonomy source refs", async () => {
			const t1 = (await seedCountryAccount()) as string;
			const refs = {
				hipTypeId: `type-ref-${randomUUID()}`,
				hipClusterId: `cluster-ref-${randomUUID()}`,
				hipHazardId: `hazard-ref-${randomUUID()}`,
			};
			const specificHazardId = await seedSpecificHazard(refs);
			const causeId = await seedExportEvent({ tenantId: t1, specificHazardId });
			const effectId = await seedExportEvent({
				tenantId: t1,
				specificHazardId,
			});
			const submitterId = await seedUser();
			const submittedAt = new Date("2026-02-01T00:00:00Z");
			await new DrizzleWorkflowRepository(dr).insert(
				WorkflowInstance.createDraft({
					id: randomUUID(),
					entityId: effectId,
					entityType: "HE",
					now: submittedAt,
				}).submit({ userId: submitterId, now: submittedAt }),
			);
			await new DrizzleCausalChainRepository(dr).saveEdge(
				{ causeId, effectId },
				null,
			);

			const rows = await repo.findExportRows(t1);
			const effect = rows.find((r) => r.id === effectId);

			expect(rows).toHaveLength(2);
			expect(effect).toMatchObject({
				specificHazardId,
				workflowStatus: "SUBMITTED",
				workflowSubmittedByUserId: submitterId,
				causeId,
				hazardSourceRefId: refs.hipHazardId,
				clusterSourceRefId: refs.hipClusterId,
				typeSourceRefId: refs.hipTypeId,
			});
			expect(effect?.workflowSubmittedAt?.getTime()).toBe(
				submittedAt.getTime(),
			);
			expect(rows.find((r) => r.id === causeId)?.causeId).toBeNull();
		});

		describe("attachment projection (6d-2, D9)", () => {
			it("Scenario: Attachments of the event are carried -- the Link's URL, the File's key and type", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const id = await seedExportEvent({
					tenantId: t1,
					specificHazardId: await seedSpecificHazard(),
				});
				await dr.insert(hazardousEventAttachmentTable).values([
					{
						hazardousEventId: id,
						title: "Report",
						type: "Link",
						url: "https://example.com/a",
						tag: [{ id: "t", name: "Tag" }],
					},
					{
						hazardousEventId: id,
						title: "Scan",
						type: "File",
						fileKey: "k.pdf",
						fileName: "scan.pdf",
						fileType: "application/pdf",
						fileSize: 3,
					},
				]);

				const [row] = await repo.findExportRows(t1);

				const byType = new Map(row.attachments.map((a) => [a.type, a]));
				expect(row.attachments).toHaveLength(2);
				expect(byType.get("Link")).toStrictEqual({
					type: "Link",
					title: "Report",
					url: "https://example.com/a",
					tag: [{ id: "t", name: "Tag" }],
					fileKey: null,
					fileType: null,
				});
				expect(byType.get("File")).toStrictEqual({
					type: "File",
					title: "Scan",
					url: null,
					tag: null,
					fileKey: "k.pdf",
					fileType: "application/pdf",
				});
			});

			it("carries no attachments as [] and the legacy jsonb as stored", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const id = await seedExportEvent({
					tenantId: t1,
					specificHazardId: null,
				});
				const legacy = [
					{
						id: "a",
						title: "F",
						file_option: "File",
						file: { name: "/uploads/x/f.pdf", tenantPath: "uploads/tenant-x" },
					},
				];
				await dr
					.update(hazardousEventTable)
					.set({ attachments: legacy })
					.where(eq(hazardousEventTable.id, id));

				const [row] = await repo.findExportRows(t1);

				expect(row.attachments).toEqual([]);
				expect(row.legacyAttachments).toEqual(legacy);
			});

			it("tenant scope: another tenant's attachments never appear on a T1 row", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const t2 = (await seedCountryAccount()) as string;
				const specificHazardId = await seedSpecificHazard();
				await seedExportEvent({ tenantId: t1, specificHazardId });
				const foreign = await seedExportEvent({
					tenantId: t2,
					specificHazardId,
				});
				await dr.insert(hazardousEventAttachmentTable).values({
					hazardousEventId: foreign,
					title: "Foreign",
					type: "Link",
					url: "https://foreign.example",
				});

				const [row] = await repo.findExportRows(t1);

				expect(row.attachments).toEqual([]);
			});
		});

		describe("footprint projection (6d-2, D9)", () => {
			const POINT = { type: "Point", coordinates: [77.2, 28.6] };
			const LINE = {
				type: "LineString",
				coordinates: [
					[77, 28],
					[78, 29],
				],
			};

			async function legacyGeom(eventId: string, geometry: unknown) {
				await dr.insert(hazardousEventGeomTable).values({
					hazardousEventId: eventId,
					geom: sql`ST_GeomFromGeoJSON(${JSON.stringify(geometry)})`,
				});
			}

			it("Scenario: The current observation is the latest by observation time -- the later-dated one inserted first", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const division = await seedDivisionRow(t1);
				const id = await seedExportEvent({
					tenantId: t1,
					specificHazardId: await seedSpecificHazard(),
				});
				const later = await seedRawSpatialObservation(id, {
					observationTime: new Date("2026-03-01T00:00:00Z"),
				});
				await seedRawGeom(later.id, POINT);
				await seedRawGeom(later.id, LINE);
				await seedRawDivisionLink(later.id, division);
				const earlier = await seedRawSpatialObservation(id, {
					observationTime: new Date("2026-02-01T00:00:00Z"),
				});
				await seedRawGeom(earlier.id, LINE);

				const [row] = await repo.findExportRows(t1);

				expect(row.currentObservation?.observationTime.getTime()).toBe(
					new Date("2026-03-01T00:00:00Z").getTime(),
				);
				expect(row.currentObservation?.divisionIds).toEqual([division]);
				expect(
					[...(row.currentObservation?.geometries ?? [])]
						.map((g) => JSON.stringify(g))
						.sort(),
				).toEqual([JSON.stringify(LINE), JSON.stringify(POINT)].sort());
			});

			it("carries an empty current observation as empty lists, not null", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const id = await seedExportEvent({
					tenantId: t1,
					specificHazardId: await seedSpecificHazard(),
				});
				await seedRawSpatialObservation(id, {
					observationTime: new Date("2026-03-01T00:00:00Z"),
				});

				const [row] = await repo.findExportRows(t1);

				expect(row.currentObservation).toMatchObject({
					geometries: [],
					divisionIds: [],
				});
			});

			it("is null without an observation, with empty legacy fallbacks", async () => {
				const t1 = (await seedCountryAccount()) as string;
				await seedExportEvent({
					tenantId: t1,
					specificHazardId: await seedSpecificHazard(),
				});

				const [row] = await repo.findExportRows(t1);

				expect(row.currentObservation).toBeNull();
				expect(row.legacyGeometries).toEqual([]);
				expect(row.legacyDivisionIds).toEqual([]);
			});

			it("Scenario: Legacy fallback values are carried -- legacy geometry and division rows", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const division = await seedDivisionRow(t1);
				const id = await seedExportEvent({
					tenantId: t1,
					specificHazardId: null,
				});
				await legacyGeom(id, POINT);
				await dr
					.insert(hazardousEventDivisionTable)
					.values({ hazardousEventId: id, divisionId: division });

				const [row] = await repo.findExportRows(t1);

				expect(row.currentObservation).toBeNull();
				expect(row.legacyGeometries).toEqual([POINT]);
				expect(row.legacyDivisionIds).toEqual([division]);
			});

			it("tenant scope: another tenant's footprint never appears on a T1 row", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const t2 = (await seedCountryAccount()) as string;
				const specificHazardId = await seedSpecificHazard();
				const own = await seedExportEvent({ tenantId: t1, specificHazardId });
				const foreign = await seedExportEvent({
					tenantId: t2,
					specificHazardId,
				});
				const observation = await seedRawSpatialObservation(foreign, {
					observationTime: new Date("2026-03-01T00:00:00Z"),
				});
				await seedRawGeom(observation.id, POINT);
				await legacyGeom(foreign, LINE);

				const rows = await repo.findExportRows(t1);

				expect(rows.map((r) => r.id)).toEqual([own]);
				expect(rows[0].currentObservation).toBeNull();
				expect(rows[0].legacyGeometries).toEqual([]);
			});

			it("reads on a caller transaction, seeing an uncommitted observation", async () => {
				const t1 = (await seedCountryAccount()) as string;
				const id = await seedExportEvent({
					tenantId: t1,
					specificHazardId: await seedSpecificHazard(),
				});
				let seen: unknown = undefined;
				try {
					await dr.transaction(async (tx) => {
						await tx.insert(hazardousEventSpatialObservationTable).values({
							hazardousEventId: id,
							observationTime: new Date("2026-03-01T00:00:00Z"),
						});
						const [row] = await repo.findExportRows(t1, tx);
						seen = row.currentObservation;
						tx.rollback();
					});
				} catch (err) {
					if (!(err instanceof TransactionRollbackError)) throw err;
				}

				expect(seen).toMatchObject({ geometries: [], divisionIds: [] });
				const [after] = await repo.findExportRows(t1);
				expect(after.currentObservation).toBeNull();
			});
		});
	});
});

// ca-he-csv-spatial-attachments task 2.2: the CSV unchanged check mirrors this round trip (OD-8).
describe("PostGIS GeoJSON round trip pinned for the CSV footprint comparator (OD-8)", () => {
	beforeAll(async () => {
		await dr.execute(sql`select 1`);
	}, 60_000);

	async function roundTrip(geojson: unknown): Promise<unknown> {
		const result = await dr.execute<{ g: string }>(
			sql`select ST_AsGeoJSON(ST_GeomFromGeoJSON(${JSON.stringify(geojson)})) as g`,
		);
		return JSON.parse(result.rows[0].g);
	}

	it("rounds coordinates to 9 decimal places and drops trailing zeros", async () => {
		await expect(
			roundTrip({
				type: "Point",
				coordinates: [77.123456789012345, 28.1000000004],
			}),
		).resolves.toStrictEqual({
			type: "Point",
			coordinates: [77.123456789, 28.1],
		});
	});

	// Ties round half-even on the shortest decimal text, not on the binary value: toFixed(9) gives
	// 2.000000001, 0.123456789 and -77.123456789 for the first three.
	it.each([
		[2.0000000005, 2],
		[0.1234567895, 0.12345679],
		[-77.1234567895, -77.12345679],
		[0.99999999995, 1],
		[1.0000000006, 1.000000001],
		[0.1234567894999, 0.123456789],
		[12.3456789012345, 12.345678901],
		[0.0000123456789, 0.000012346],
		[1.04e-8, 0.00000001],
		[1234567890.1234567, 1234567890.1234567],
	])("prints %s as %s", async (input, printed) => {
		await expect(
			roundTrip({ type: "Point", coordinates: [input, 0] }),
		).resolves.toStrictEqual({ type: "Point", coordinates: [printed, 0] });
	});

	it.each([1e-8, -1e-8, 9.9e-9, 1.5e-9, -1e-10, 1e15, 1.5e15])(
		"prints %s unrounded (magnitude at most 1e-8 or at least 1e15)",
		async (input) => {
			await expect(
				roundTrip({ type: "Point", coordinates: [input, 0] }),
			).resolves.toStrictEqual({ type: "Point", coordinates: [input, 0] });
		},
	);

	it("keeps a Z ordinate", async () => {
		await expect(
			roundTrip({ type: "Point", coordinates: [77.2, 28.6, 120.5] }),
		).resolves.toStrictEqual({
			type: "Point",
			coordinates: [77.2, 28.6, 120.5],
		});
	});

	it("drops a fourth ordinate", async () => {
		await expect(
			roundTrip({ type: "Point", coordinates: [77.2, 28.6, 120.5, 9] }),
		).resolves.toStrictEqual({
			type: "Point",
			coordinates: [77.2, 28.6, 120.5],
		});
	});

	it("drops bbox, crs and foreign members", async () => {
		await expect(
			roundTrip({
				type: "Point",
				coordinates: [77.2, 28.6],
				bbox: [77.2, 28.6, 77.2, 28.6],
				crs: { type: "name", properties: { name: "EPSG:4326" } },
				foreign: { a: 1 },
			}),
		).resolves.toStrictEqual({ type: "Point", coordinates: [77.2, 28.6] });
	});

	// Mixed 2D/3D input is stored padded with Z=0, which the CSV comparator must account for.
	it("pads a 2D position with Z=0 when another position has Z", async () => {
		await expect(
			roundTrip({
				type: "LineString",
				coordinates: [
					[0, 0],
					[1, 1, 5],
				],
			}),
		).resolves.toStrictEqual({
			type: "LineString",
			coordinates: [
				[0, 0, 0],
				[1, 1, 5],
			],
		});
	});

	it("keeps a self-intersecting ring unrepaired (OD-4)", async () => {
		const bowtie = {
			type: "Polygon",
			coordinates: [
				[
					[0, 0],
					[1, 1],
					[1, 0],
					[0, 1],
					[0, 0],
				],
			],
		};
		await expect(roundTrip(bowtie)).resolves.toStrictEqual(bowtie);
	});
});

describe("apiImportId conflict carries the port's reason (SOLID round 2, finding 9)", () => {
	async function conflictOf(promise: Promise<unknown>): Promise<ConflictError> {
		const err = await promise.then(
			() => null,
			(caught: unknown) => caught,
		);
		if (!(err instanceof ConflictError)) {
			throw new Error(`expected a ConflictError, got ${String(err)}`);
		}
		return err;
	}

	it("insert() of a second event with the tenant's apiImportId rejects with context.reason API_IMPORT_ID_CONFLICT", async () => {
		const repo = new DrizzleHazardousEventRepository(dr);
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const apiImportId = `dup-${randomUUID()}`;
		await repo.insert(
			makeHazardousEventEntity({
				...baseNewEventProps(randomUUID(), tenantId, specificHazardId),
				apiImportId,
			}),
		);

		const err = await conflictOf(
			repo.insert(
				makeHazardousEventEntity({
					...baseNewEventProps(randomUUID(), tenantId, specificHazardId),
					apiImportId,
				}),
			),
		);

		expect(err.context?.reason).toBe(API_IMPORT_ID_CONFLICT);
	});

	it("update() onto another event's apiImportId rejects with the same reason", async () => {
		const repo = new DrizzleHazardousEventRepository(dr);
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const first = baseNewEventProps(randomUUID(), tenantId, specificHazardId);
		const second = baseNewEventProps(randomUUID(), tenantId, specificHazardId);
		await repo.insert(makeHazardousEventEntity(first));
		await repo.insert(makeHazardousEventEntity(second));

		const err = await conflictOf(
			repo.update(
				makeHazardousEventEntity({ ...second, apiImportId: first.apiImportId }),
				null,
			),
		);

		expect(err.context?.reason).toBe(API_IMPORT_ID_CONFLICT);
	});
});
