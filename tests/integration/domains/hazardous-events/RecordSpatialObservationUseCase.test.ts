import "../../db/setup";
import { randomUUID } from "crypto";
import { eq, TransactionRollbackError } from "drizzle-orm";
import {
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { dr, type Tx } from "~/db.server";
import { DrizzleTransactionRunner } from "~/infrastructure/DrizzleTransactionRunner.server";
import { DrizzleAuditLogAdapter } from "~/domains/shared/audit-log/infrastructure/DrizzleAuditLogAdapter.server";
import { DrizzleCausalChainRepository } from "~/domains/hazardous-events/infrastructure/DrizzleCausalChainRepository.server";
import { hazardousEventTable } from "~/drizzle/schema/hazardousEventTable";
import { auditLogsTable } from "~/drizzle/schema/auditLogsTable";
import { DrizzleDivisionRepository } from "~/domains/hazardous-events/infrastructure/DrizzleDivisionRepository.server";
import { DrizzleHazardTaxonomyRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardTaxonomyRepository.server";
import { DrizzleHazardousEventRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server";
import { DrizzleHipCrosswalkAdapter } from "~/domains/hazardous-events/infrastructure/DrizzleHipCrosswalkAdapter.server";
import { hazardousEventSpatialObservationTable } from "~/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationTable";
import { DrizzleWorkflowRepository } from "~/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.server";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import { InitializeWorkflowInstanceUseCase } from "~/domains/validation-workflow/application/use-cases/InitializeWorkflowInstance";
import {
	WorkflowInstance,
	type Status,
} from "~/domains/validation-workflow/domain/WorkflowInstance";
import {
	HazardousEvent,
	type HazardousEventProps,
} from "~/domains/hazardous-events/domain/HazardousEvent";
import { CreateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/CreateHazardousEvent";
import { RecordSpatialObservationUseCase } from "~/domains/hazardous-events/application/use-cases/RecordSpatialObservation";
import { UpdateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/UpdateHazardousEvent";
import {
	AuthorizationError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import type { ILogger } from "~/shared/logging/ILogger";
import {
	seedCountryAccount,
	seedSpecificHazard,
	seedUser,
} from "../../db/models/hazardousEventTestHelpers";

const POINT = { type: "Point", coordinates: [77, 28] };
const at = new Date("2026-01-02T00:00:00Z");

class NoOpLogger implements ILogger {
	info(): void {}
	warn(): void {}
	error(): void {}
	debug(): void {}
}

function createHarness() {
	const hazardousEventRepository = new DrizzleHazardousEventRepository(dr);
	const workflowRepository = new DrizzleWorkflowRepository(dr);
	const workflowLookup = new GetWorkflowInstanceByEntityUseCase(
		workflowRepository,
	);
	const transactionRunner = new DrizzleTransactionRunner(dr);
	const auditLogPort = new DrizzleAuditLogAdapter(dr);
	const useCase = new RecordSpatialObservationUseCase(
		hazardousEventRepository,
		new DrizzleDivisionRepository(dr),
		workflowLookup,
		transactionRunner,
		auditLogPort,
	);
	const taxonomyRepository = new DrizzleHazardTaxonomyRepository(dr);
	const causalChainRepository = new DrizzleCausalChainRepository(dr);
	const hipCrosswalkPort = new DrizzleHipCrosswalkAdapter(dr);
	// Never reached: no command here carries attachments.
	const attachmentStoragePort = { promote: vi.fn(), delete: vi.fn() };
	const createUseCase = new CreateHazardousEventUseCase(
		new NoOpLogger(),
		taxonomyRepository,
		hazardousEventRepository,
		new InitializeWorkflowInstanceUseCase(workflowRepository),
		causalChainRepository,
		useCase,
		transactionRunner,
		hipCrosswalkPort,
		attachmentStoragePort,
		auditLogPort,
	);
	const updateUseCase = new UpdateHazardousEventUseCase(
		new NoOpLogger(),
		taxonomyRepository,
		hazardousEventRepository,
		workflowLookup,
		causalChainRepository,
		useCase,
		transactionRunner,
		hipCrosswalkPort,
		attachmentStoragePort,
		auditLogPort,
	);
	return {
		hazardousEventRepository,
		workflowRepository,
		workflowLookup,
		useCase,
		createUseCase,
		updateUseCase,
	};
}

function eventProps(
	id: string,
	tenantId: string,
	specificHazardId: string,
): HazardousEventProps {
	return {
		id,
		tenantId,
		specificHazardId,
		startDate: "2026-01-01",
		endDate: "",
		nationalSpecification: "",
		description: "original description",
		chainsExplanation: "",
		magnitude: "",
		recordOriginator: "",
		dataSource: "",
		hazardousEventStatus: null,
		specificHazardLocalName: null,
		specificHazardNationalName: null,
		apiImportId: null,
		createdByUserId: null,
		updatedByUserId: null,
		submittedByUserId: null,
		submittedAt: null,
		createdAt: at,
		updatedAt: null,
		hazardDriverIds: [],
		attachments: [],
		fieldValues: [],
		customFieldValues: [],
	};
}

async function observationsOf(hazardousEventId: string) {
	return dr
		.select()
		.from(hazardousEventSpatialObservationTable)
		.where(
			eq(
				hazardousEventSpatialObservationTable.hazardousEventId,
				hazardousEventId,
			),
		);
}

async function runAndRollBack(fn: (outer: Tx) => Promise<void>) {
	try {
		await dr.transaction(async (outer) => {
			await fn(outer);
			outer.rollback();
		});
	} catch (err) {
		if (!(err instanceof TransactionRollbackError)) {
			throw err;
		}
	}
}

describe("RecordSpatialObservationUseCase workflow edit lock (6n)", () => {
	let harness: ReturnType<typeof createHarness>;
	let tenantId: string;
	let specificHazardId: string;
	let userId: string;

	beforeAll(async () => {
		// Warms PGlite and the adapter modules once, outside any per-test timeout.
		tenantId = (await seedCountryAccount()) as string;
		specificHazardId = await seedSpecificHazard();
		userId = await seedUser();
	}, 60_000);

	beforeEach(() => {
		harness = createHarness();
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function seedEvent(status: Status | null): Promise<string> {
		const id = randomUUID();
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				eventProps(id, tenantId, specificHazardId),
				new Set(),
				new Set(),
			),
		);
		if (status !== null) {
			const draft = WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: at,
			});
			const actor = { userId, now: at };
			const instance: Partial<Record<Status, () => WorkflowInstance>> = {
				SUBMITTED: () => draft.submit(actor),
				APPROVED: () => draft.submit(actor).approve(actor),
				PUBLISHED: () => draft.directPublish(actor),
			};
			await harness.workflowRepository.insert(instance[status]?.() ?? draft);
		}
		return id;
	}

	function record(id: string, tx?: Tx, tenant = tenantId) {
		return harness.useCase.execute({
			tenantId: tenant,
			hazardousEventId: id,
			geometries: [POINT],
			divisionIds: [],
			tx,
		});
	}

	it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"refuses a reading for an event in %s and adds no row",
		async (status) => {
			const id = await seedEvent(status);

			const error = await record(id).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(AuthorizationError);
			expect((error as AuthorizationError).context).toStrictEqual({
				reason: "EDIT_LOCKED",
				hazardousEventId: id,
				workflowStatus: status,
			});
			expect(await observationsOf(id)).toHaveLength(0);
		},
	);

	it("refuses when the caller's own transaction already locked the event", async () => {
		const id = await seedEvent("DRAFT");
		const draft = await harness.workflowRepository.findByEntity(id, "HE");

		await runAndRollBack(async (outer) => {
			await harness.workflowRepository.update(
				(draft as WorkflowInstance).submit({ userId, now: new Date() }),
				(draft as WorkflowInstance).updatedAt,
				outer,
			);
			await expect(record(id, outer)).rejects.toBeInstanceOf(
				AuthorizationError,
			);
			// Read on `outer`, before the rollback could hide a stray write.
			expect(
				await outer
					.select()
					.from(hazardousEventSpatialObservationTable)
					.where(
						eq(hazardousEventSpatialObservationTable.hazardousEventId, id),
					),
			).toHaveLength(0);
		});

		expect(await observationsOf(id)).toHaveLength(0);
	});

	it.each(["DRAFT", null] as const)(
		"records a reading for an event in %s",
		async (status) => {
			const id = await seedEvent(status);

			const dto = await record(id);

			expect(dto.hazardousEventId).toBe(id);
			expect(await observationsOf(id)).toHaveLength(1);
		},
	);

	it("saves as reading-then-transition when the transition lands after the status read", async () => {
		const id = await seedEvent("DRAFT");
		const findExisting =
			harness.hazardousEventRepository.findSpatialObservationByTime.bind(
				harness.hazardousEventRepository,
			);
		vi.spyOn(
			harness.hazardousEventRepository,
			"findSpatialObservationByTime",
		).mockImplementation(async (...args) => {
			const draft = (await harness.workflowRepository.findByEntity(
				id,
				"HE",
			)) as WorkflowInstance;
			await harness.workflowRepository.update(
				draft.submit({ userId, now: new Date() }),
				draft.updatedAt,
			);
			return findExisting(...args);
		});

		await record(id);

		expect(await observationsOf(id)).toHaveLength(1);
		expect(
			(await harness.workflowRepository.findByEntity(id, "HE"))?.status,
		).toBe("SUBMITTED");
	});

	it("records the reading bundled with a create: the nested check sees DRAFT", async () => {
		const lookupSpy = vi.spyOn(harness.workflowLookup, "execute");

		const created = await harness.createUseCase.execute({
			tenantId,
			specificHazardId,
			startDate: "2026-01-01",
			endDate: "",
			nationalSpecification: "",
			description: "",
			chainsExplanation: "",
			magnitude: "",
			recordOriginator: "",
			dataSource: "",
			hazardousEventStatus: null,
			specificHazardLocalName: null,
			specificHazardNationalName: null,
			apiImportId: null,
			actingUserId: userId,
			hazardDriverIds: [],
			attachments: [],
			fieldValues: [],
			customFieldValues: [],
			spatialObservation: { geometries: [POINT], divisionIds: [] },
		});

		expect(lookupSpy).toHaveBeenCalledTimes(1);
		expect((await lookupSpy.mock.results[0].value)?.status).toBe("DRAFT");
		await expect(
			harness.hazardousEventRepository.findById(created.id, tenantId),
		).resolves.toBeDefined();
		expect(
			(await harness.workflowRepository.findByEntity(created.id, "HE"))?.status,
		).toBe("DRAFT");
		expect(await observationsOf(created.id)).toHaveLength(1);
	});

	it("records the reading bundled with an update of a DRAFT event: the nested check passes", async () => {
		const id = await seedEvent("DRAFT");
		const lookupSpy = vi.spyOn(harness.workflowLookup, "execute");

		await harness.updateUseCase.execute({
			id,
			tenantId,
			actingUserId: userId,
			description: "new description",
			spatialObservation: { geometries: [POINT], divisionIds: [] },
		});

		// Update's two reads, then the nested one on the same transaction.
		expect(lookupSpy).toHaveBeenCalledTimes(3);
		expect(lookupSpy.mock.calls[2][0].tx).toBe(lookupSpy.mock.calls[1][0].tx);
		expect(lookupSpy.mock.calls[2][0].tx).toBeDefined();
		expect(await observationsOf(id)).toHaveLength(1);
	});

	it("reports NotFoundError for another tenant's PUBLISHED event", async () => {
		const id = await seedEvent("PUBLISHED");
		const otherTenantId = (await seedCountryAccount()) as string;

		await expect(record(id, undefined, otherTenantId)).rejects.toBeInstanceOf(
			NotFoundError,
		);
		expect(await observationsOf(id)).toHaveLength(0);
	});

	describe("a corrupt workflow (6n D12)", () => {
		async function seedCorruptEvent(): Promise<string> {
			const id = await seedEvent(null);
			await dr.insert(workflowInstanceTable).values({
				entityId: id,
				entityType: "HE",
				status: "SUBMITTED",
				submittedByUserId: null,
				submittedAt: null,
			});
			return id;
		}

		async function descriptionOf(id: string) {
			const event = await harness.hazardousEventRepository.findById(
				id,
				tenantId,
			);
			return event.description;
		}

		it("refuses the reading and adds no row", async () => {
			const id = await seedCorruptEvent();

			const error = await record(id).catch((e: unknown) => e);

			expect(error).toBeInstanceOf(WorkflowInstanceCorruptedError);
			expect((error as Error).cause).toBeInstanceOf(ValidationError);
			expect(await observationsOf(id)).toHaveLength(0);
		});

		it("rolls a caller's earlier write back", async () => {
			const id = await seedCorruptEvent();

			await expect(
				dr.transaction(async (outer) => {
					await outer
						.update(hazardousEventTable)
						.set({ description: "written by the caller" })
						.where(eq(hazardousEventTable.id, id));
					await record(id, outer);
				}),
			).rejects.toBeInstanceOf(WorkflowInstanceCorruptedError);

			expect(await descriptionOf(id)).toBe("original description");
			expect(await observationsOf(id)).toHaveLength(0);
		});

		it("rolls back a bundled update when only the nested check meets the corruption", async () => {
			const id = await seedEvent("DRAFT");
			const update = harness.hazardousEventRepository.update.bind(
				harness.hazardousEventRepository,
			);
			// Corrupts the row after Update's own two reads, on the same transaction.
			vi.spyOn(harness.hazardousEventRepository, "update").mockImplementation(
				async (...args) => {
					const saved = await update(...args);
					const tx = args[2] as Tx;
					await tx
						.update(workflowInstanceTable)
						.set({ status: "SUBMITTED" })
						.where(eq(workflowInstanceTable.entityId, id));
					return saved;
				},
			);

			await expect(
				harness.updateUseCase.execute({
					id,
					tenantId,
					actingUserId: userId,
					description: "new description",
					spatialObservation: { geometries: [POINT], divisionIds: [] },
				}),
			).rejects.toBeInstanceOf(WorkflowInstanceCorruptedError);

			expect(await descriptionOf(id)).toBe("original description");
			expect(await observationsOf(id)).toHaveLength(0);
			expect(
				await dr
					.select()
					.from(auditLogsTable)
					.where(eq(auditLogsTable.recordId, id)),
			).toHaveLength(0);
		});

		it("reports NotFoundError for another tenant's corrupt event", async () => {
			const id = await seedCorruptEvent();
			const otherTenantId = (await seedCountryAccount()) as string;

			await expect(record(id, undefined, otherTenantId)).rejects.toBeInstanceOf(
				NotFoundError,
			);
		});
	});

	describe("atomic standalone write + audit (#889)", () => {
		it("rolls back the spatial observation when auditLogPort.record fails on a standalone call", async () => {
			const id = await seedEvent("DRAFT");
			const failingAudit = {
				record: vi.fn(async () => {
					throw new Error("audit insert failed");
				}),
			};
			const workflowRepository = new DrizzleWorkflowRepository(dr);
			const useCase = new RecordSpatialObservationUseCase(
				new DrizzleHazardousEventRepository(dr),
				new DrizzleDivisionRepository(dr),
				new GetWorkflowInstanceByEntityUseCase(workflowRepository),
				new DrizzleTransactionRunner(dr),
				failingAudit,
			);

			await expect(
				useCase.execute({
					tenantId,
					hazardousEventId: id,
					observationTime: at,
					geometries: [POINT],
					divisionIds: [],
					actingUserId: userId,
					auditAction: "API: Record spatial observation",
				}),
			).rejects.toThrow("audit insert failed");

			expect(await observationsOf(id)).toHaveLength(0);
		});
	});
});
