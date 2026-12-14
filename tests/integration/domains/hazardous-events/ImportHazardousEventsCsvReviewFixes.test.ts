import "../../db/setup";
import { randomUUID } from "crypto";
import { Writable } from "node:stream";
import pino from "pino";
import { eq, sql } from "drizzle-orm";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { LOG_SERIALIZERS } from "~/infrastructure/logging/PinoLogger.server";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { dr } from "~/db.server";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import { hazardousEventTable } from "~/drizzle/schema/hazardousEventTable";
import { hazardousEventCausalityTable } from "~/domains/hazardous-events/infrastructure/hazardousEventCausalityTable";
import { ConcurrentModificationError } from "~/shared/errors";
import {
	seedCountryAccount,
	seedHipChain,
} from "../../db/models/hazardousEventTestHelpers";
import {
	RecordingLogger,
	attachmentRowsOf,
	buildCsvHarness,
	causalityForEffect,
	corruptWorkflow,
	csvTable,
	exportAndReparse,
	observationCount,
	runImport,
	seedCaEvent,
	seedCaEventWithFile,
	seedLegacyEvent,
	seedLegacyParentLink,
	seedTaxonomyWithRefs,
	seedUser,
	setInfiniteSubmittedAt,
	tenantSnapshot,
	type CsvHarness,
} from "./hazardousEventCsvTestHarness";

// Regression scenarios for review findings M1-M7, m2, m3, plus row rules not covered elsewhere.
vi.setConfig({ testTimeout: 30_000 });

let harness: CsvHarness;

beforeAll(async () => {
	await dr.execute(sql`select 1`);
}, 60_000);

beforeEach(() => {
	harness = buildCsvHarness();
});

afterEach(() => {
	harness.cleanup();
	vi.restoreAllMocks();
});

async function setupTenant() {
	const tenantId = await seedCountryAccount();
	const userId = await seedUser();
	const tax = await seedTaxonomyWithRefs();
	return { tenantId, userId, tax };
}

async function seedExplainedCause(causeId: string, effectId: string) {
	await dr.insert(hazardousEventCausalityTable).values({
		causeHazardousEventId: causeId,
		effectHazardousEventId: effectId,
		causalityExplanation: "flood triggered landslide",
	});
}

async function rowOf(id: string) {
	const [row] = await dr
		.select()
		.from(hazardousEventTable)
		.where(eq(hazardousEventTable.id, id));
	return row;
}

describe("M1: an unchanged parent keeps the cause link's explanation", () => {
	it("re-importing an export with only description changed leaves causality_explanation intact", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const causeId = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides: { startDate: "2024-01-01" },
		});
		const effectId = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		await seedExplainedCause(causeId, effectId);
		const exported = await exportAndReparse(harness, tenantId);
		const descriptionAt = exported.header.indexOf("description");
		const idAt = exported.header.indexOf("id");
		const rows = exported.rows.map((row) =>
			row[idAt] === effectId
				? row.map((cell, i) => (i === descriptionAt ? "changed" : cell))
				: row,
		);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			header: exported.header,
			rows,
		});

		expect(result).toMatchObject({ ok: true, updated: 1, unchanged: 1 });
		const [edge] = await causalityForEffect(effectId);
		expect(edge.causeHazardousEventId).toBe(causeId);
		expect(edge.causalityExplanation).toBe("flood triggered landslide");
	});
});

describe("M2: an effect with several causes exports once and re-imports", () => {
	it("findExportRows returns one projection per event even with two cause edges", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const [a, b, effect] = await Promise.all(
			[0, 1, 2].map(() =>
				seedCaEvent(harness, {
					tenantId,
					specificHazardId: tax.specificHazardId,
				}),
			),
		);
		await seedExplainedCause(a, effect);
		await seedExplainedCause(b, effect);

		const rows =
			await harness.hazardousEventRepository.findExportRows(tenantId);
		expect(rows.filter((row) => row.id === effect)).toHaveLength(1);
		expect([a, b].sort()[0]).toBe(
			rows.find((row) => row.id === effect)?.causeId,
		);

		const exported = await exportAndReparse(harness, tenantId);
		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			header: exported.header,
			rows: exported.rows,
		});
		expect(result).toMatchObject({ ok: true, unchanged: 3 });
	});
});

describe("N4: a parent change on a multi-cause effect is rejected", () => {
	async function seedMultiCauseEffect() {
		const { tenantId, userId, tax } = await setupTenant();
		const [a, b, other, effect] = await Promise.all(
			[0, 1, 2, 3].map(() =>
				seedCaEvent(harness, {
					tenantId,
					specificHazardId: tax.specificHazardId,
				}),
			),
		);
		await seedExplainedCause(a, effect);
		await seedExplainedCause(b, effect);
		return { tenantId, userId, a, b, other, effect };
	}

	it("findExportRows counts every cause edge of the effect", async () => {
		const { tenantId, a, effect } = await seedMultiCauseEffect();

		const rows =
			await harness.hazardousEventRepository.findExportRows(tenantId);

		expect(rows.find((row) => row.id === effect)?.causeCount).toBe(2);
		expect(rows.find((row) => row.id === a)?.causeCount).toBe(0);
	});

	it.each([
		["another event", "other"],
		["empty (clear)", "clear"],
	] as const)(
		"parent changed to %s gives parent_multiple_causes and keeps both cause edges",
		async (_label, target) => {
			const { tenantId, userId, a, b, other, effect } =
				await seedMultiCauseEffect();
			const exported = await exportAndReparse(harness, tenantId);
			const parentAt = exported.header.indexOf("parent");
			const idAt = exported.header.indexOf("id");
			const effectIndex = exported.rows.findIndex(
				(row) => row[idAt] === effect,
			);
			const rows = exported.rows.map((row, index) =>
				index === effectIndex
					? row.map((cell, i) =>
							i === parentAt ? (target === "other" ? other : "") : cell,
						)
					: row,
			);
			const before = await tenantSnapshot(tenantId);

			const result = await runImport(harness, {
				tenantId,
				actingUserId: userId,
				mode: "update",
				header: exported.header,
				rows,
			});

			expect(result).toMatchObject({
				ok: false,
				rowErrors: [
					{
						line: 2 + effectIndex,
						code: "parent_multiple_causes",
						column: "parent",
					},
				],
			});
			const edges = await causalityForEffect(effect);
			expect(edges.map((edge) => edge.causeHazardousEventId).sort()).toEqual(
				[a, b].sort(),
			);
			expect(await tenantSnapshot(tenantId)).toEqual(before);
		},
	);
});

describe("M3: the unchanged check compares the resolved hazard", () => {
	it("re-running an upsert file that names the hazard only by specificHazardId is unchanged (published, admin)", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const file = csvTable(
			[
				"apiImportId",
				"specificHazardId",
				"hipHazardId",
				"hipClusterId",
				"hipTypeId",
				"approvalStatus",
				"startDate",
				"endDate",
				"recordOriginator",
			],
			[
				{
					apiImportId: `ONB-${randomUUID()}`,
					specificHazardId: tax.specificHazardId,
					approvalStatus: "published",
					startDate: "2025-01-01",
					endDate: "2025-01-02",
					recordOriginator: "Onboarding",
				},
			],
		);
		const first = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "upsert",
			...file,
		});
		expect(first).toMatchObject({ ok: true, created: 1 });
		const before = await tenantSnapshot(tenantId);

		const second = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "upsert",
			...file,
		});

		expect(second).toMatchObject({
			ok: true,
			created: 0,
			updated: 0,
			unchanged: 1,
		});
		expect(await tenantSnapshot(tenantId)).toEqual(before);
	});

	it("a row naming only hipHazardId with empty cluster and type cells is unchanged", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			workflow: "PUBLISHED",
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			...csvTable(
				["id", "hipHazardId", "hipClusterId", "hipTypeId"],
				[{ id, hipHazardId: tax.hipHazardId }],
			),
		});

		expect(result).toMatchObject({ ok: true, unchanged: 1 });
	});

	it("a row naming a different hazard is a change", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const other = await seedTaxonomyWithRefs();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(
				["id", "specificHazardId"],
				[{ id, specificHazardId: other.specificHazardId }],
			),
		});

		expect(result).toMatchObject({ ok: true, updated: 1 });
		expect((await rowOf(id)).specificHazardId).toBe(other.specificHazardId);
	});
});

describe("M4: text with leading or trailing whitespace round-trips", () => {
	it("an exported description 'foo ' re-imports as unchanged for a published event", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides: { description: "foo ", recordOriginator: " Field survey" },
			workflow: "PUBLISHED",
		});
		const exported = await exportAndReparse(harness, tenantId);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			header: exported.header,
			rows: exported.rows,
		});

		expect(result).toMatchObject({ ok: true, unchanged: 1 });
	});
});

describe("M5: a cleared CA cause is not brought back by the legacy parent", () => {
	it("a migrated event whose CA cause was cleared exports an empty parent", async () => {
		const { tenantId, tax } = await setupTenant();
		const legacyParent = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		const child = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		await seedLegacyParentLink(legacyParent, child);

		const exported = await exportAndReparse(harness, tenantId);
		const row = exported.rows.find(
			(cells) => cells[exported.header.indexOf("id")] === child,
		);
		expect(row?.[exported.header.indexOf("parent")]).toBe("");
	});

	it("an unmigrated event still exports its legacy parent", async () => {
		const { tenantId } = await setupTenant();
		const parent = await seedLegacyEvent({ tenantId });
		const child = await seedLegacyEvent({ tenantId });
		await seedLegacyParentLink(parent, child);

		const exported = await exportAndReparse(harness, tenantId);
		const row = exported.rows.find(
			(cells) => cells[exported.header.indexOf("id")] === child,
		);
		expect(row?.[exported.header.indexOf("parent")]).toBe(parent);
	});
});

describe("M6: a matched upsert row cannot empty a required cell", () => {
	it("an empty recordOriginator on a matched upsert row is a required error, and nothing is written", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const apiImportId = `M6-${randomUUID()}`;
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides: { apiImportId },
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "upsert",
			...csvTable(
				["apiImportId", "recordOriginator"],
				[{ apiImportId, recordOriginator: "" }],
			),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ line: 2, code: "required", column: "recordOriginator" }],
		});
		expect((await rowOf(id)).recordOriginator).toBe("Field survey");
	});
});

describe("M7: the edit rule uses the workflow status read inside the transaction", () => {
	it("an event published after the snapshot is not edited by a non-admin", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		const findExportRows = harness.hazardousEventRepository.findExportRows.bind(
			harness.hazardousEventRepository,
		);
		// Publish between the snapshot and the row write, inside the same transaction.
		vi.spyOn(
			harness.hazardousEventRepository,
			"findExportRows",
		).mockImplementation(async (tenant, tx) => {
			const rows = await findExportRows(tenant, tx);
			const instance = await harness.workflowRepository.findByEntity(
				id,
				"HE",
				tx,
			);
			if (instance !== null) {
				const now = new Date();
				await harness.workflowRepository.update(
					instance.directPublish({ userId, now }),
					instance.updatedAt,
					tx,
				);
			}
			return rows;
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			...csvTable(["id", "description"], [{ id, description: "changed" }]),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ line: 2, code: "not_editable" }],
		});
		expect((await rowOf(id)).description).toBe("d1");
	});
});

describe("m2: upper-case UUID cells", () => {
	it("an upper-case id and specificHazardId match their lower-case rows", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(
				["id", "specificHazardId", "description"],
				[
					{
						id: id.toUpperCase(),
						specificHazardId: tax.specificHazardId.toUpperCase(),
						description: "changed",
					},
				],
			),
		});

		expect(result).toMatchObject({ ok: true, updated: 1 });
	});
});

describe("m3: an upsert match missing from the snapshot is a conflict", () => {
	it("reports conflict on apiImportId when the id appears after the snapshot", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const apiImportId = `RACE-${randomUUID()}`;
		const realId = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides: { apiImportId },
		});
		const findExportRows = harness.hazardousEventRepository.findExportRows.bind(
			harness.hazardousEventRepository,
		);
		// Simulates another import committing the row after this snapshot.
		vi.spyOn(
			harness.hazardousEventRepository,
			"findExportRows",
		).mockImplementation(async (tenant, tx) =>
			(await findExportRows(tenant, tx)).filter((row) => row.id !== realId),
		);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "upsert",
			...csvTable(
				["apiImportId", "description"],
				[{ apiImportId, description: "changed" }],
			),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ line: 2, code: "conflict", column: "apiImportId" }],
		});
	});
});

describe("row rules the earlier suites did not cover", () => {
	it("api_import_id_immutable: an update row cannot change a stored apiImportId", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides: { apiImportId: "OLD-ID" },
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(["id", "apiImportId"], [{ id, apiImportId: "NEW-ID" }]),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ code: "api_import_id_immutable", column: "apiImportId" }],
		});
		expect((await rowOf(id)).apiImportId).toBe("OLD-ID");
	});

	it("a self-referencing parent is a conflict on column parent", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(["id", "parent"], [{ id, parent: id }]),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ code: "conflict", column: "parent" }],
		});
	});

	it("a ConcurrentModificationError from Update becomes concurrent_modification", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		vi.spyOn(harness.hazardousEventRepository, "update").mockRejectedValueOnce(
			new ConcurrentModificationError("modified since read", { id }),
		);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(["id", "description"], [{ id, description: "changed" }]),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ line: 2, code: "concurrent_modification" }],
		});
	});

	it("status_not_permitted on the update path for a non-admin", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			...csvTable(
				["id", "approvalStatus"],
				[{ id, approvalStatus: "published" }],
			),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ code: "status_not_permitted", column: "approvalStatus" }],
		});
		const instance = await harness.workflowRepository.findByEntity(id, "HE");
		expect(instance?.status).toBe("DRAFT");
	});

	it("an event with no WorkflowInstance is editable by import", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			workflow: null,
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			...csvTable(["id", "description"], [{ id, description: "changed" }]),
		});

		expect(result).toMatchObject({ ok: true, updated: 1 });
		expect((await rowOf(id)).description).toBe("changed");
		expect(await harness.workflowRepository.findByEntity(id, "HE")).toBeNull();
	});
});

describe("gate 8 round 2: a failed hazard edit on a migrated row is never silently unchanged (N1)", () => {
	async function exportedRowFor(tenantId: string, id: string) {
		const exported = await exportAndReparse(harness, tenantId);
		const row = exported.rows.find(
			(cells) => cells[exported.header.indexOf("id")] === id,
		);
		if (row === undefined) throw new Error("exported row missing");
		return { header: exported.header, row };
	}

	it.each([
		["hipHazardId", "99999999", "not_found"],
		["specificHazardId", "not-a-uuid", "invalid_id"],
	])("editing %s to %s reports %s", async (column, value, code) => {
		const { tenantId, userId, tax } = await setupTenant();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		const { header, row } = await exportedRowFor(tenantId, id);
		const edited = row.map((cell, i) => (header[i] === column ? value : cell));

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			header,
			rows: [edited],
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ code, column }],
		});
	});

	it("editing only hipHazardId to another hazard (specificHazardId left as exported) reports hip_mismatch", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const other = await seedTaxonomyWithRefs();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});
		const { header, row } = await exportedRowFor(tenantId, id);
		const edited = row.map((cell, i) =>
			header[i] === "hipHazardId" ? other.hipHazardId : cell,
		);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			header,
			rows: [edited],
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ code: "hip_mismatch" }],
		});
	});
});

describe("gate 8 round 2: rule order and pass-through (N5, N6)", () => {
	it("a changed unmigrated row reports not_migrated before an unresolvable legacy HIP id", async () => {
		const { tenantId, userId } = await setupTenant();
		// A real legacy chain with no CA taxonomy row pointing at it: unresolvable.
		const hip = await seedHipChain();
		const id = await seedLegacyEvent({ tenantId, hip });

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(
				["id", "hipHazardId", "description"],
				[{ id, hipHazardId: "h-x", description: "changed" }],
			),
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ code: "not_migrated" }],
		});
	});

	it("an upper-case parent id links the lower-case event", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const parent = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides: { startDate: "2024-01-01" },
		});
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
		});

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(["id", "parent"], [{ id, parent: parent.toUpperCase() }]),
		});

		expect(result).toMatchObject({ ok: true, updated: 1 });
		const [edge] = await causalityForEffect(id);
		expect(edge.causeHazardousEventId).toBe(parent);
	});

	it("row errors use the parser's per-row line numbers", async () => {
		const { tenantId, userId, tax } = await setupTenant();

		const result = await harness.importUseCase.execute({
			tenantId,
			actingUserId: userId,
			role: "admin",
			mode: "create",
			header: ["specificHazardId", "startDate", "endDate", "recordOriginator"],
			rows: [
				[tax.specificHazardId, "2025-01-01", "2025-01-02", "ok"],
				[tax.specificHazardId, "2025-13-45", "2025-01-02", "bad"],
			],
			firstDataLine: 2,
			lineNumbers: [4, 9],
		});

		expect(result).toMatchObject({
			ok: false,
			rowErrors: [{ line: 9, code: "invalid_date", column: "startDate" }],
		});
	});
});

describe("gate 8 round 3: cluster/type cells alone never change a migrated hazard (F1)", () => {
	it("a row supplying only a different hipTypeId is unchanged and writes nothing", async () => {
		const { tenantId, userId, tax } = await setupTenant();
		const other = await seedTaxonomyWithRefs();
		const id = await seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			workflow: "PUBLISHED",
		});
		const before = await tenantSnapshot(tenantId);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			role: "data-collector",
			mode: "update",
			...csvTable(
				["id", "hipTypeId", "hipClusterId"],
				[{ id, hipTypeId: other.hipTypeId, hipClusterId: other.hipClusterId }],
			),
		});

		expect(result).toMatchObject({ ok: true, unchanged: 1, updated: 0 });
		expect(await tenantSnapshot(tenantId)).toEqual(before);
	});
});

describe("gate 10: a real query error logs no parameters (m6d)", () => {
	it("logs a repository's DrizzleQueryError without the query parameter", async () => {
		const { tenantId } = await setupTenant();
		const sentinel = "SENTINEL\u0000PARAM";
		const err: unknown = await harness.hazardousEventRepository
			.findIdByApiImportId(sentinel, tenantId)
			.then(
				() => undefined,
				(rejection: unknown) => rejection,
			);
		expect(err).toBeInstanceOf(DrizzleQueryError);

		const chunks: string[] = [];
		const stream = new Writable({
			write(chunk, _encoding, callback) {
				chunks.push(chunk.toString());
				callback();
			},
		});
		pino({ serializers: LOG_SERIALIZERS }, stream).error({
			msg: "lookup failed",
			err,
		});

		const output = chunks.join("");
		expect(output).toContain('"code":"22021"');
		expect(output).not.toContain("SENTINEL");
	});
});

describe("gate 10: the error list is bounded (finding 3)", () => {
	it("returns the first 200 errors in line order and the total count", async () => {
		const { tenantId, userId } = await setupTenant();
		const records = Array.from({ length: 250 }, () => ({
			startDate: "2025-13-45",
			endDate: "2025",
			recordOriginator: "bounded",
			specificHazardId: "",
		}));

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "create",
			...csvTable(Object.keys(records[0]), records),
		});

		if (result.ok) throw new Error("expected a rejected import");
		expect(result.fileErrors.length + result.rowErrors.length).toBe(200);
		expect(result.errorCount).toBe(500);
		expect(result.rowErrors[0].line).toBe(2);
	});

	it("truncates an echoed header column name to 100 characters", async () => {
		const { tenantId, userId } = await setupTenant();
		const longColumn = "x".repeat(5_000);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "create",
			header: ["startDate", "endDate", "recordOriginator", longColumn],
			rows: [["2025", "2025", "a", "b"]],
		});

		if (result.ok) throw new Error("expected a rejected import");
		expect(result.fileErrors).toEqual([
			{ code: "unknown_column", column: "x".repeat(100) },
		]);
		expect(result.errorCount).toBe(1);
	});

	it("logs the total error count, not the truncated length", async () => {
		const logger = new RecordingLogger();
		harness.cleanup();
		harness = buildCsvHarness(logger);
		const { tenantId, userId } = await setupTenant();
		const records = Array.from({ length: 250 }, () => ({
			startDate: "2025-13-45",
			endDate: "2025",
			recordOriginator: "bounded",
			specificHazardId: "",
		}));

		await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "create",
			...csvTable(Object.keys(records[0]), records),
		});

		expect(
			logger.infoCalls.find(
				(call) => call.msg === "hazardous_events.csv_import_rejected",
			),
		).toMatchObject({ fileErrorCount: 0, rowErrorCount: 500 });
	});
});

describe("gate 10: a NUL character is a row error, not a 500 (finding 2)", () => {
	it.each(["hipHazardId", "description"])(
		"a NUL in %s gives invalid_character and writes nothing",
		async (column) => {
			const { tenantId, userId, tax } = await setupTenant();
			const before = await tenantSnapshot(tenantId);
			const record: Record<string, string> = {
				startDate: "2025",
				endDate: "2025",
				recordOriginator: "nul-test",
				hipHazardId: tax.hipHazardId,
				description: "ok",
				[column]: "bad\u0000value",
			};

			const result = await runImport(harness, {
				tenantId,
				actingUserId: userId,
				mode: "create",
				...csvTable(Object.keys(record), [record]),
			});

			expect(result).toMatchObject({ ok: false });
			expect(result.ok ? [] : result.rowErrors).toContainEqual({
				line: 2,
				code: "invalid_character",
				column,
			});
			expect(await tenantSnapshot(tenantId)).toEqual(before);
		},
	);
});

describe("6n: the event is locked between the import's status check and the write", () => {
	it("a write-raised lock refusal gives not_editable and rolls the file back", async () => {
		harness.cleanup();
		let lockedId: string | undefined;
		let actor = "";
		harness = buildCsvHarness(new RecordingLogger(), {
			// On one PGlite connection, the same-tx change stands in for another commit.
			wrapImportWorkflowLookup: (lookup, workflowRepository) => ({
				async execute(query) {
					const seen = await lookup.execute(query);
					if (seen !== null && query.entityId === lockedId) {
						await workflowRepository.update(
							seen.submit({ userId: actor, now: new Date() }),
							seen.updatedAt,
							query.tx,
						);
					}
					return seen;
				},
			}),
		});
		const { tenantId, userId, tax } = await setupTenant();
		actor = userId;
		const [other, id] = await Promise.all(
			[0, 1].map(() =>
				seedCaEvent(harness, {
					tenantId,
					specificHazardId: tax.specificHazardId,
				}),
			),
		);
		lockedId = id;
		const before = await tenantSnapshot(tenantId);

		const result = await runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode: "update",
			...csvTable(
				["id", "description"],
				[
					{ id: other, description: "changed first" },
					{ id, description: "changed" },
				],
			),
		});

		expect(result.ok === false && result.rowErrors).toStrictEqual([
			{ line: 3, code: "not_editable" },
		]);
		expect(await tenantSnapshot(tenantId)).toEqual(before);
	});
});

describe("6n: a row that would change an event whose workflow is corrupt", () => {
	const SKIP_MSG = "hazardous_events.csv_row_skipped";
	const REJECTED_MSG = "hazardous_events.csv_import_rejected";
	const IMPORTED_MSG = "hazardous_events.csv_imported";

	type Tenant = Awaited<ReturnType<typeof setupTenant>>;

	function seed(
		{ tenantId, tax }: Tenant,
		overrides: Parameters<typeof seedCaEvent>[1]["overrides"] = {},
	) {
		return seedCaEvent(harness, {
			tenantId,
			specificHazardId: tax.specificHazardId,
			overrides,
		});
	}

	async function seedCorrupt(
		tenant: Tenant,
		overrides: Parameters<typeof seedCaEvent>[1]["overrides"] = {},
	) {
		const id = await seed(tenant, overrides);
		await corruptWorkflow(id);
		return id;
	}

	function importRows(
		{ tenantId, userId }: Tenant,
		columns: string[],
		records: Record<string, string>[],
		mode = "update",
		role: string | null = "admin",
	) {
		return runImport(harness, {
			tenantId,
			actingUserId: userId,
			mode,
			role,
			...csvTable(columns, records),
		});
	}

	function rebuild(options: Parameters<typeof buildCsvHarness>[1]) {
		harness.cleanup();
		harness = buildCsvHarness(new RecordingLogger(), options);
	}

	const linesOf = (
		level: "infoCalls" | "warnCalls" | "errorCalls",
		msg: string,
	) => harness.logger[level].filter((line) => line.msg === msg);

	async function stateOf(id: string) {
		const workflow = await dr
			.select()
			.from(workflowInstanceTable)
			.where(eq(workflowInstanceTable.entityId, id));
		return { event: await rowOf(id), workflow };
	}

	function expectCauseLogged(err: unknown) {
		expect(err).toBeInstanceOf(WorkflowInstanceCorruptedError);
		const cause = (err as Error).cause as Error;
		expect(cause.message).not.toBe("");
		expect(JSON.stringify(LOG_SERIALIZERS.err(err))).toContain(cause.message);
		return cause.message;
	}

	it("Scenario: A corrupt record's row is skipped and the rest is imported", async () => {
		const tenant = await setupTenant();
		const a = await seed(tenant);
		const b = await seedCorrupt(tenant);
		const c = await seed(tenant);
		const before = await stateOf(b);

		const result = await importRows(
			tenant,
			["id", "description"],
			[a, b, c].map((id) => ({ id, description: "changed" })),
		);

		expect(result).toMatchObject({
			ok: true,
			updated: 2,
			created: 0,
			unchanged: 0,
			skippedCount: 1,
			skippedRows: [{ line: 3, code: "workflow_corrupted" }],
		});
		expect((await rowOf(a)).description).toBe("changed");
		expect((await rowOf(c)).description).toBe("changed");
		expect(await stateOf(b)).toEqual(before);

		const warns = linesOf("warnCalls", SKIP_MSG);
		expect(warns).toEqual([
			{
				msg: SKIP_MSG,
				tenantId: tenant.tenantId,
				mode: "update",
				line: 3,
				hazardousEventId: b,
				err: expect.any(WorkflowInstanceCorruptedError),
			},
		]);
		const causeMessage = expectCauseLogged(warns[0].err);
		expect(harness.logger.warnCalls).toHaveLength(1);
		expect(harness.logger.errorCalls).toEqual([]);
		expect(linesOf("infoCalls", IMPORTED_MSG)).toEqual([
			{
				msg: IMPORTED_MSG,
				tenantId: tenant.tenantId,
				mode: "update",
				created: 0,
				updated: 2,
				unchanged: 0,
				skipped: 1,
			},
		]);
		const text = JSON.stringify(result);
		expect(text).not.toContain(causeMessage);
		expect(text).not.toContain(b);
		expect(text).not.toContain("CorruptedError");
	});

	it("Scenario: A status-only change is skipped too", async () => {
		const tenant = await setupTenant();
		const b = await seedCorrupt(tenant);
		const before = await stateOf(b);

		const result = await importRows(
			tenant,
			["id", "approvalStatus"],
			[{ id: b, approvalStatus: "published" }],
		);

		expect(result).toMatchObject({ ok: true, updated: 0, skippedCount: 1 });
		expect(await stateOf(b)).toEqual(before);
	});

	it("Scenario: An upsert match is skipped too", async () => {
		const tenant = await setupTenant();
		const b = await seedCorrupt(tenant, { apiImportId: "B1" });
		const before = await stateOf(b);

		const result = await importRows(
			tenant,
			[
				"apiImportId",
				"specificHazardId",
				"startDate",
				"endDate",
				"recordOriginator",
				"description",
			],
			[
				{
					apiImportId: "B1",
					specificHazardId: tenant.tax.specificHazardId,
					startDate: "2025-01-01",
					endDate: "2025-01-05",
					recordOriginator: "Field survey",
					description: "changed",
				},
			],
			"upsert",
		);

		expect(result).toMatchObject({
			ok: true,
			mode: "upsert",
			created: 0,
			updated: 0,
			skippedRows: [{ line: 2, code: "workflow_corrupted" }],
		});
		expect(await stateOf(b)).toEqual(before);
	});

	it("skips before another row rule is applied (Q9)", async () => {
		const tenant = await setupTenant();
		const b = await seedLegacyEvent({ tenantId: tenant.tenantId });
		await dr
			.insert(workflowInstanceTable)
			.values({ entityId: b, entityType: "HE", status: "SUBMITTED" });
		const unmigrated = await seedLegacyEvent({ tenantId: tenant.tenantId });
		const row = (id: string) => [{ id, description: "changed" }];

		const skipped = await importRows(tenant, ["id", "description"], row(b));
		// Proves the same row breaks a rule when the workflow is not corrupt.
		const refused = await importRows(
			tenant,
			["id", "description"],
			row(unmigrated),
		);

		expect(skipped).toMatchObject({ ok: true, skippedCount: 1 });
		expect(refused.ok === false && refused.rowErrors).toMatchObject([
			{ line: 2, code: "not_migrated" },
		]);
	});

	it("deletes no file for a skipped row that removes an attachment", async () => {
		const tenant = await setupTenant();
		const { id } = await seedCaEventWithFile(harness, {
			tenantId: tenant.tenantId,
			specificHazardId: tenant.tax.specificHazardId,
		});
		const exported = await exportAndReparse(harness, tenant.tenantId);
		await corruptWorkflow(id);
		const at = exported.header.indexOf("attachments");

		const result = await runImport(harness, {
			tenantId: tenant.tenantId,
			actingUserId: tenant.userId,
			mode: "update",
			header: ["id", "attachments"],
			rows: [[id, "[]"]],
		});

		expect(at).toBeGreaterThan(-1);
		expect(exported.rows[0][at]).not.toBe("[]");
		expect(result).toMatchObject({ ok: true, skippedCount: 1 });
		expect(harness.storageEvents.filter(({ op }) => op === "delete")).toEqual(
			[],
		);
		expect(await attachmentRowsOf(id)).toHaveLength(1);
	});

	it("Scenario: An unchanged row for a corrupt record stays unchanged", async () => {
		const tenant = await setupTenant();
		const b = await seedCorrupt(tenant);

		const result = await importRows(
			tenant,
			["id", "description"],
			[{ id: b, description: "d1" }],
		);

		expect(result).toMatchObject({
			ok: true,
			unchanged: 1,
			skippedCount: 0,
			skippedRows: [],
		});
		expect(harness.logger.warnCalls).toEqual([]);
	});

	it("Scenario: An unchanged row stays unchanged when the workflow has an infinite timestamp", async () => {
		const tenant = await setupTenant();
		const b = await seed(tenant);
		await setInfiniteSubmittedAt(b);

		const result = await importRows(
			tenant,
			["id", "description"],
			[{ id: b, description: "d1" }],
		);

		expect(result).toMatchObject({ ok: true, unchanged: 1, skippedCount: 0 });
		// Proves the row really is corrupt.
		await expect(
			harness.workflowRepository.findByEntity(b, "HE"),
		).rejects.toBeInstanceOf(WorkflowInstanceCorruptedError);
	});

	it.each([
		["a null submitted pair", corruptWorkflow],
		["an infinite timestamp", setInfiniteSubmittedAt],
	])(
		"re-imports the exported row of a record with %s as unchanged",
		async (_label, corrupt) => {
			const tenant = await setupTenant();
			await corrupt(await seed(tenant));
			const exported = await exportAndReparse(harness, tenant.tenantId);

			const result = await runImport(harness, {
				tenantId: tenant.tenantId,
				actingUserId: tenant.userId,
				mode: "update",
				header: exported.header,
				rows: exported.rows,
			});

			expect(exported.rows).toHaveLength(1);
			expect(result).toMatchObject({ ok: true, unchanged: 1, skippedCount: 0 });
			expect(harness.logger.warnCalls).toEqual([]);
		},
	);

	it("Scenario: A corrupt record the file does not name has no effect", async () => {
		const tenant = await setupTenant();
		const a = await seed(tenant);
		await seedCorrupt(tenant);

		const result = await importRows(
			tenant,
			["id", "description"],
			[{ id: a, description: "changed" }],
		);

		expect(result).toMatchObject({ ok: true, updated: 1, skippedCount: 0 });
	});

	it("Scenario: Every row is skipped", async () => {
		const tenant = await setupTenant();
		const ids = [await seedCorrupt(tenant), await seedCorrupt(tenant)];
		const before = await tenantSnapshot(tenant.tenantId);

		const result = await importRows(
			tenant,
			["id", "description"],
			ids.map((id) => ({ id, description: "changed" })),
		);

		expect(result).toEqual({
			ok: true,
			mode: "update",
			created: 0,
			updated: 0,
			unchanged: 0,
			skippedCount: 2,
			skippedRows: [
				{ line: 2, code: "workflow_corrupted" },
				{ line: 3, code: "workflow_corrupted" },
			],
			ignoredColumns: [],
		});
		expect(await tenantSnapshot(tenant.tenantId)).toEqual(before);
		expect(linesOf("infoCalls", IMPORTED_MSG)).toMatchObject([
			{ created: 0, updated: 0, unchanged: 0, skipped: 2 },
		]);
		expect(linesOf("warnCalls", SKIP_MSG)).toHaveLength(2);
		expect(harness.logger.errorCalls).toEqual([]);
	});

	function expectOneErrorRejection(tenant: Tenant, line: number) {
		const rejected = linesOf("errorCalls", REJECTED_MSG);
		expect(rejected).toEqual([
			{
				msg: REJECTED_MSG,
				tenantId: tenant.tenantId,
				mode: "update",
				fileErrorCount: 0,
				rowErrorCount: 1,
				line,
				err: expect.any(WorkflowInstanceCorruptedError),
			},
		]);
		expectCauseLogged(rejected[0].err);
		expect(harness.logger.errorCalls).toHaveLength(1);
		expect(harness.logger.warnCalls).toEqual([]);
		expect(linesOf("infoCalls", REJECTED_MSG)).toEqual([]);
		expect(linesOf("infoCalls", IMPORTED_MSG)).toEqual([]);
	}

	it("Scenario: Corruption first detected by a write rolls the file back", async () => {
		let target = "";
		rebuild({
			// On one PGlite connection, the same-tx change stands in for another commit.
			wrapImportWorkflowLookup: (lookup) => ({
				async execute(query) {
					const seen = await lookup.execute(query);
					if (query.entityId === target) {
						await corruptWorkflow(target, query.tx);
					}
					return seen;
				},
			}),
		});
		const tenant = await setupTenant();
		const a = await seed(tenant);
		target = await seed(tenant);
		const before = await tenantSnapshot(tenant.tenantId);

		const result = await importRows(
			tenant,
			["id", "description"],
			[a, target].map((id) => ({ id, description: "changed" })),
		);

		expect(result).toEqual({
			ok: false,
			mode: "update",
			fileErrors: [],
			rowErrors: [{ line: 3, code: "workflow_corrupted" }],
			errorCount: 1,
			ignoredColumns: [],
		});
		expect(await tenantSnapshot(tenant.tenantId)).toEqual(before);
		expectOneErrorRejection(tenant, 3);
	});

	it("Scenario: Corruption detected after the row's field write rolls the file back", async () => {
		const inTx: string[] = [];
		rebuild({
			beforeApplyStatus: async (entityId, tx) => {
				const [row] = await tx
					.select({ description: hazardousEventTable.description })
					.from(hazardousEventTable)
					.where(eq(hazardousEventTable.id, entityId));
				inTx.push(row.description);
				await corruptWorkflow(entityId, tx);
			},
		});
		const tenant = await setupTenant();
		const b = await seed(tenant);
		const before = await tenantSnapshot(tenant.tenantId);

		const result = await importRows(
			tenant,
			["id", "description", "approvalStatus"],
			[{ id: b, description: "changed", approvalStatus: "published" }],
		);

		// Proves the field was written before the status change met the corruption.
		expect(inTx).toEqual(["changed"]);
		expect(result.ok === false && result.rowErrors).toStrictEqual([
			{ line: 2, code: "workflow_corrupted" },
		]);
		expect(await tenantSnapshot(tenant.tenantId)).toEqual(before);
		expectOneErrorRejection(tenant, 2);
	});

	it("rolls the file back when only the nested spatial call meets the corruption", async () => {
		const tenant = await setupTenant();
		const b = await seed(tenant);
		const before = await tenantSnapshot(tenant.tenantId);
		const record = harness.recordSpatialObservationUseCase;
		const execute = record.execute.bind(record);
		const recordSpy = vi
			.spyOn(record, "execute")
			.mockImplementation(async (command) => {
				await corruptWorkflow(b, command.tx);
				return execute(command);
			});

		const result = await importRows(
			tenant,
			["id", "description", "spatialFootprint"],
			[
				{
					id: b,
					description: "changed",
					spatialFootprint: JSON.stringify([
						{
							map_option: "Map coordinates",
							geojson: {
								type: "Feature",
								geometry: { type: "Point", coordinates: [77, 28] },
								properties: {},
							},
						},
					]),
				},
			],
		);

		expect(recordSpy).toHaveBeenCalledTimes(1);
		expect(result.ok === false && result.rowErrors).toStrictEqual([
			{ line: 2, code: "workflow_corrupted" },
		]);
		expect(await tenantSnapshot(tenant.tenantId)).toEqual(before);
		expect(await observationCount(b)).toBe(0);
		expectOneErrorRejection(tenant, 2);
	});

	it("Scenario: A later failing row rolls back a file that also has skipped rows", async () => {
		const tenant = await setupTenant();
		const b = await seedCorrupt(tenant);
		const a = await seed(tenant);
		const before = await tenantSnapshot(tenant.tenantId);

		const result = await importRows(
			tenant,
			["id", "description"],
			[b, a, randomUUID()].map((id) => ({ id, description: "changed" })),
		);

		expect(result).toEqual({
			ok: false,
			mode: "update",
			fileErrors: [],
			rowErrors: [{ line: 4, code: "not_found", column: "id" }],
			errorCount: 1,
			ignoredColumns: [],
		});
		expect(await tenantSnapshot(tenant.tenantId)).toEqual(before);
		expect(linesOf("warnCalls", SKIP_MSG)).toHaveLength(1);
		expect(linesOf("infoCalls", REJECTED_MSG)).toHaveLength(1);
		expect(harness.logger.errorCalls).toEqual([]);
	});

	it("Scenario: Other rows may name a skipped row's event as parent -- linked by its stored values", async () => {
		const tenant = await setupTenant();
		const b = await seedCorrupt(tenant, { startDate: "2024-01-01" });
		const a = await seed(tenant);

		// The file's startDate for B would be after A's; it does not apply.
		const result = await importRows(
			tenant,
			["id", "startDate", "parent"],
			[
				{ id: b, startDate: "2025-01-04", parent: "" },
				{ id: a, startDate: "2025-01-01", parent: b },
			],
		);

		expect(result).toMatchObject({ ok: true, updated: 1, skippedCount: 1 });
		expect(await causalityForEffect(a)).toMatchObject([
			{ causeHazardousEventId: b },
		]);
	});

	it.each([
		["cause_after_effect", { startDate: "2025-01-04" }, false],
		["conflict", { startDate: "2025-01-01" }, true],
	] as const)(
		"rolls back with %s when a skipped parent's stored values do not allow the link",
		async (code, overrides, cyclic) => {
			const tenant = await setupTenant();
			const b = await seedCorrupt(tenant, overrides);
			const a = await seed(tenant);
			if (cyclic) {
				await seedExplainedCause(a, b);
			}
			const before = await tenantSnapshot(tenant.tenantId);

			const result = await importRows(
				tenant,
				["id", "startDate", "parent"],
				[
					{ id: b, startDate: "2024-01-01", parent: "" },
					{ id: a, startDate: "2025-01-01", parent: b },
				],
			);

			expect(result.ok === false && result.rowErrors).toMatchObject([
				{ line: 3, code, column: "parent" },
			]);
			expect(await tenantSnapshot(tenant.tenantId)).toEqual(before);
		},
	);

	it("Scenario: Another tenant's corrupt event is not found, not skipped", async () => {
		const tenant = await setupTenant();
		const foreign = await seedCorrupt(await setupTenant());
		const answer = (id: string) =>
			importRows(
				tenant,
				["id", "description"],
				[{ id, description: "changed" }],
			);

		const result = await answer(foreign);

		expect(result.ok === false && result.rowErrors).toEqual([
			{ line: 2, code: "not_found", column: "id" },
		]);
		expect(result).toEqual(await answer(randomUUID()));
		expect(harness.logger.warnCalls).toEqual([]);
	});

	it("Scenario: Two imports that skip the same corrupt record", async () => {
		const tenant = await setupTenant();
		const b = await seedCorrupt(tenant);
		const [a, c] = [await seed(tenant), await seed(tenant)];
		const before = await stateOf(b);

		const results = await Promise.all(
			[a, c].map((id) =>
				importRows(
					tenant,
					["id", "description"],
					[
						{ id, description: "changed" },
						{ id: b, description: "changed" },
					],
				),
			),
		);

		for (const result of results) {
			expect(result).toMatchObject({
				ok: true,
				updated: 1,
				skippedRows: [{ line: 3, code: "workflow_corrupted" }],
			});
		}
		expect(await stateOf(b)).toEqual(before);
	});

	it("Scenario: Many skipped rows are each logged", async () => {
		const tenant = await setupTenant();
		const ids: string[] = [];
		for (let i = 0; i < 250; i += 1) {
			ids.push(await seedCorrupt(tenant));
		}

		const result = await importRows(
			tenant,
			["id", "description"],
			ids.map((id) => ({ id, description: "changed" })),
		);

		expect(result).toMatchObject({ ok: true, updated: 0, skippedCount: 250 });
		expect(
			result.ok === true && result.skippedRows.map(({ line }) => line),
		).toEqual(Array.from({ length: 200 }, (_, i) => i + 2));
		expect(linesOf("warnCalls", SKIP_MSG).map(({ line }) => line)).toEqual(
			Array.from({ length: 250 }, (_, i) => i + 2),
		);
	});

	it("Scenario: Skipped rows are counted in the success log", async () => {
		const tenant = await setupTenant();
		const a = await seed(tenant);
		const ids = [await seedCorrupt(tenant), await seedCorrupt(tenant)];

		await importRows(
			tenant,
			["id", "description"],
			[a, ...ids].map((id) => ({ id, description: "changed" })),
		);

		expect(linesOf("infoCalls", IMPORTED_MSG)).toMatchObject([{ skipped: 2 }]);
		expect(linesOf("warnCalls", SKIP_MSG)).toHaveLength(2);
		expect(harness.logger.errorCalls).toEqual([]);
	});
});
