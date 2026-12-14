import "../../db/setup";
import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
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
import { auditLogsTable } from "~/drizzle/schema/auditLogsTable";
import { eventTable } from "~/drizzle/schema/eventTable";
import { hazardousEventTable } from "~/drizzle/schema/hazardousEventTable";
import { DrizzleTransactionRunner } from "~/infrastructure/DrizzleTransactionRunner.server";
import { DrizzleHazardousEventRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server";
import { DrizzleCausalChainRepository } from "~/domains/hazardous-events/infrastructure/DrizzleCausalChainRepository.server";
import { DrizzleHazardTaxonomyRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardTaxonomyRepository.server";
import { DrizzleHipCrosswalkAdapter } from "~/domains/hazardous-events/infrastructure/DrizzleHipCrosswalkAdapter.server";
import { DrizzleWorkflowRepository } from "~/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.server";
import { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import {
	WorkflowInstance,
	type Status,
} from "~/domains/validation-workflow/domain/WorkflowInstance";
import {
	HazardousEvent,
	type HazardousEventAttachmentProps,
	type HazardousEventProps,
} from "~/domains/hazardous-events/domain/HazardousEvent";
import { UpdateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/UpdateHazardousEvent";
import { AddHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment";
import { DeleteHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment";
import { DrizzleHazardousEventAttachmentRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardousEventAttachmentRepository.server";
import { LocalDiskAttachmentStorageAdapter } from "~/domains/shared/attachments/infrastructure/LocalDiskAttachmentStorageAdapter.server";
import { DrizzleAuditLogAdapter } from "~/domains/shared/audit-log/infrastructure/DrizzleAuditLogAdapter.server";
import {
	AuthorizationError,
	ConcurrentModificationError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import type { ILogger } from "~/shared/logging/ILogger";
import {
	seedCountryAccount,
	seedSpecificHazard,
	seedUser,
} from "../../db/models/hazardousEventTestHelpers";

class NoOpLogger implements ILogger {
	info(): void {}
	warn(): void {}
	error(): void {}
	debug(): void {}
}

class RecordingLogger implements ILogger {
	infoCalls: Record<string, unknown>[] = [];
	info(data: Record<string, unknown>): void {
		this.infoCalls.push(data);
	}
	warn(): void {}
	error(): void {}
	debug(): void {}
}

function baseEventProps(
	id: string,
	tenantId: string,
	specificHazardId: string,
	overrides: Partial<HazardousEventProps> = {},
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
		createdAt: new Date("2026-01-01T00:00:00Z"),
		updatedAt: null,
		hazardDriverIds: [],
		attachments: [],
		fieldValues: [],
		customFieldValues: [],
		...overrides,
	};
}

/** Code-review (Gate 8) finding -- the rollback tests below assert on the event's own row but
 * not on audit_logs, leaving design.md Decision 6's "succeed or fail together" guarantee
 * unproven against the real adapter. */
async function auditRowsFor(recordId: string) {
	return dr
		.select()
		.from(auditLogsTable)
		.where(eq(auditLogsTable.recordId, recordId));
}

/** Builds every collaborator a fresh test needs, wired exactly like the real DI module
 * (HazardousEventsModule.server.ts) -- real Drizzle adapters + a real LocalDiskAttachmentStorageAdapter
 * pointed at this test's own per-test temp directory, no mocks. */
function createHarness(uploadRoot: string, logger: ILogger = new NoOpLogger()) {
	const hazardousEventRepository = new DrizzleHazardousEventRepository(dr);
	const workflowRepository = new DrizzleWorkflowRepository(dr);
	const causalChainRepository = new DrizzleCausalChainRepository(dr);
	const taxonomyRepository = new DrizzleHazardTaxonomyRepository(dr);
	const transactionRunner = new DrizzleTransactionRunner(dr);
	const hipCrosswalkPort = new DrizzleHipCrosswalkAdapter(dr);
	const recordSpatialObservationUseCase = { execute: vi.fn() };
	const attachmentStoragePort = new LocalDiskAttachmentStorageAdapter(
		uploadRoot,
	);
	const useCase = new UpdateHazardousEventUseCase(
		logger,
		taxonomyRepository,
		hazardousEventRepository,
		new GetWorkflowInstanceByEntityUseCase(workflowRepository),
		causalChainRepository,
		recordSpatialObservationUseCase,
		transactionRunner,
		hipCrosswalkPort,
		attachmentStoragePort,
		new DrizzleAuditLogAdapter(dr),
	);
	return {
		hazardousEventRepository,
		workflowRepository,
		causalChainRepository,
		taxonomyRepository,
		transactionRunner,
		hipCrosswalkPort,
		recordSpatialObservationUseCase,
		attachmentStoragePort,
		useCase,
	};
}

function fileAttachment(
	overrides: Partial<HazardousEventAttachmentProps> = {},
): HazardousEventAttachmentProps {
	return {
		id: randomUUID(),
		title: "Existing file",
		type: "File",
		url: null,
		tag: null,
		fileKey: "existing-file-key",
		fileName: "existing.pdf",
		fileType: "application/pdf",
		fileSize: 123,
		...overrides,
	};
}

function linkAttachment(
	overrides: Partial<HazardousEventAttachmentProps> = {},
): HazardousEventAttachmentProps {
	return {
		id: randomUUID(),
		title: "Existing link",
		type: "Link",
		url: "https://example.com/resource",
		tag: null,
		fileKey: null,
		fileName: null,
		fileType: null,
		fileSize: null,
		...overrides,
	};
}

function permanentFilePath(
	uploadRoot: string,
	tenantId: string,
	eventId: string,
	fileKey: string,
): string {
	return path.join(
		uploadRoot,
		`tenant-${tenantId}`,
		"hazardous-event",
		eventId,
		fileKey,
	);
}

describe("UpdateHazardousEventUseCase against real adapters (DEF-026 rollback proof)", () => {
	it("a stubbed ConflictError from the delegated spatial-observation call leaves the HazardousEvent's prior field values intact", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
		const harness = createHarness(uploadRoot);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId),
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);

		harness.recordSpatialObservationUseCase.execute.mockRejectedValue(
			new ConflictError("duplicate observationTime", {}),
		);

		await expect(
			harness.useCase.execute({
				id,
				tenantId,
				actingUserId: await seedUser(),
				description: "attempted new description",
				spatialObservation: { geometries: [], divisionIds: [] },
			}),
		).rejects.toThrow(ConflictError);

		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.description).toBe("original description");
		// record() already ran (immediately after update(), before the spatial-observation
		// delegation) -- the same rollback must remove its row too (design.md Decision 6).
		expect(await auditRowsFor(id)).toHaveLength(0);

		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	// Spec's own "whole write sequence rolls back" scenario, the replaceCauseEdge half -- the
	// fakes-based unit test for this path (UpdateHazardousEvent.test.ts) cannot prove a real
	// rollback, since its fake causalChainRepository has no transactional semantics.
	it("a stubbed Error from replaceCauseEdge leaves both the HazardousEvent's prior field values and its prior causal link intact", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const effectId = randomUUID();
		const priorCauseId = randomUUID();
		const newCauseId = randomUUID();
		const uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
		const harness = createHarness(uploadRoot);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				{
					...baseEventProps(effectId, tenantId, specificHazardId),
					startDate: "2026-06-01",
				},
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: effectId,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				{
					...baseEventProps(priorCauseId, tenantId, specificHazardId),
					startDate: "2026-01-01",
				},
				new Set(),
				new Set(),
			),
		);
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				{
					...baseEventProps(newCauseId, tenantId, specificHazardId),
					startDate: "2026-02-01",
				},
				new Set(),
				new Set(),
			),
		);
		await harness.causalChainRepository.saveEdge(
			{ causeId: priorCauseId, effectId },
			null,
		);

		vi.spyOn(
			harness.causalChainRepository,
			"replaceCauseEdge",
		).mockRejectedValueOnce(new Error("boom-replace-cause-edge"));

		await expect(
			harness.useCase.execute({
				id: effectId,
				tenantId,
				actingUserId: await seedUser(),
				description: "attempted new description",
				causeId: newCauseId,
			}),
		).rejects.toThrow("boom-replace-cause-edge");

		const found = await harness.hazardousEventRepository.findById(
			effectId,
			tenantId,
		);
		expect(found.description).toBe("original description");
		const edgesFromPriorCause =
			await harness.causalChainRepository.findReachableEdgesFrom(priorCauseId);
		expect(edgesFromPriorCause).toContainEqual({
			causeId: priorCauseId,
			effectId,
		});
		const edgesFromNewCause =
			await harness.causalChainRepository.findReachableEdgesFrom(newCauseId);
		expect(edgesFromNewCause).toEqual([]);
		expect(await auditRowsFor(effectId)).toHaveLength(0);

		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	// Migrated from RecordSpatialObservation.test.ts (design.md Decision 6 addendum) --
	// RecordSpatialObservationUseCase no longer logs its own success; this use case, its only
	// current caller, does so itself, after its own outer transaction has actually committed
	// against the real adapter (not just after a fake's trivial await).
	it("logs spatial_observation.recorded, after the real transaction has committed, when a spatial observation is bundled", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
		const logger = new RecordingLogger();
		const harness = createHarness(uploadRoot, logger);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId),
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);

		const observationTime = new Date("2026-03-01T00:00:00.000Z");
		harness.recordSpatialObservationUseCase.execute.mockResolvedValue({
			id: randomUUID(),
			hazardousEventId: id,
			observationTime: observationTime.toISOString(),
			note: null,
			geometries: [],
			divisionIds: [],
			createdAt: observationTime.toISOString(),
			updatedAt: observationTime.toISOString(),
		});

		await harness.useCase.execute({
			id,
			tenantId,
			actingUserId: await seedUser(),
			description: "updated description",
			spatialObservation: { observationTime, geometries: [], divisionIds: [] },
		});

		// By the time this call returns, the transaction has genuinely committed against the
		// real adapter -- a fresh read confirms the persisted state the log describes.
		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.description).toBe("updated description");

		expect(logger.infoCalls).toHaveLength(2);
		expect(logger.infoCalls[0].msg).toBe("hazardous_event.updated");
		expect(logger.infoCalls[1]).toEqual({
			msg: "spatial_observation.recorded",
			hazardousEventId: id,
			tenantId,
			observationTime: observationTime.toISOString(),
		});

		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	// design.md Decision 17 (task 9d.12's real-rollback proof) -- stamp() runs inside the same tx
	// as the update, immediately after it; a failure there must roll back the update too.
	it("a stubbed rejection on IHipCrosswalkPort.stamp() leaves the HazardousEvent's prior field values intact", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
		const harness = createHarness(uploadRoot);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId),
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);

		vi.spyOn(harness.hipCrosswalkPort, "stamp").mockRejectedValueOnce(
			new Error("boom-stamp"),
		);

		await expect(
			harness.useCase.execute({
				id,
				tenantId,
				actingUserId: await seedUser(),
				description: "attempted new description",
			}),
		).rejects.toThrow("boom-stamp");

		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.description).toBe("original description");
		expect(await auditRowsFor(id)).toHaveLength(0);

		await fs.rm(uploadRoot, { recursive: true, force: true });
	});
});

describe("UpdateHazardousEventUseCase with a malformed causeId (6b)", () => {
	it("rejects with the same error class as an unknown well-formed causeId and changes nothing", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const effectId = randomUUID();
		const uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
		const harness = createHarness(uploadRoot);
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(effectId, tenantId, specificHazardId),
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: effectId,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);
		const actingUserId = await seedUser();
		const updateWithCause = (causeId: string) =>
			harness.useCase
				.execute({
					id: effectId,
					tenantId,
					actingUserId,
					description: "attempted new description",
					causeId,
				})
				.catch((e: unknown) => e);

		const malformed = await updateWithCause("not-a-uuid");
		const unknown = await updateWithCause(randomUUID());

		expect(unknown).toBeInstanceOf(NotFoundError);
		expect(malformed).toBeInstanceOf(NotFoundError);
		const found = await harness.hazardousEventRepository.findById(
			effectId,
			tenantId,
		);
		expect(found.description).toBe("original description");
		expect(await auditRowsFor(effectId)).toHaveLength(0);

		await fs.rm(uploadRoot, { recursive: true, force: true });
	});
});

// specs/shared-audit-log-port, specs/update-hazardous-event -- a successful update writes
// exactly one correctly-shaped audit_logs row (ca-shared-audit-log).
describe("UpdateHazardousEventUseCase audit log write (ca-shared-audit-log)", () => {
	it("writes exactly one audit_logs row with the pre-update row as oldValues and the post-update row as newValues", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const actingUserId = await seedUser();
		const uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
		const harness = createHarness(uploadRoot);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId),
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);

		await harness.useCase.execute({
			id,
			tenantId,
			actingUserId,
			description: "updated description",
		});

		const rows = await auditRowsFor(id);
		expect(rows).toHaveLength(1);
		const [row] = rows;
		expect(row.tableName).toBe("hazardous_event");
		expect(row.userId).toBe(actingUserId);
		expect(row.action).toBe("Update hazardous event");
		expect(row.countryAccountsId).toBe(tenantId);
		expect((row.oldValues as { description: string }).description).toBe(
			"original description",
		);
		expect((row.newValues as { description: string }).description).toBe(
			"updated description",
		);

		await fs.rm(uploadRoot, { recursive: true, force: true });
	});
});

// ---------------------------------------------------------------------------
// tasks.md 4.3 / specs/ca-shared-attachments-module/specs/update-hazardous-event/spec.md --
// promote()/delete() wiring for File-type attachments on update. Each test gets its own
// mkdtemp uploadRoot (isolated from the real uploads/ tree and from every other test), per
// LocalDiskAttachmentStorageAdapter.test.ts's own convention.
// ---------------------------------------------------------------------------
describe("UpdateHazardousEventUseCase attachment promote/delete wiring (design.md Decision 7)", () => {
	let uploadRoot: string;

	beforeEach(async () => {
		uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-test-"),
		);
	});

	afterEach(async () => {
		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	it("A newly-added File-type attachment is promoted on update", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const harness = createHarness(uploadRoot);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, { attachments: [] }),
				new Set(),
				new Set(),
			),
		);

		const staged = await harness.attachmentStoragePort.stage(tenantId, {
			name: "new.pdf",
			content: Buffer.from("x"),
		});
		const tempPath = path.join(
			uploadRoot,
			`tenant-${tenantId}`,
			"temp",
			staged.name,
		);
		// Non-vacuity guard: prove the staged file genuinely exists before the update, so the
		// "moved" assertion below can't pass simply because there was never anything to move.
		await expect(fs.stat(tempPath)).resolves.toBeDefined();

		await harness.useCase.execute({
			id,
			tenantId,
			actingUserId: await seedUser(),
			attachments: [
				{
					kind: "newFile",
					id: "a1",
					title: "New",
					tag: null,
					stagedFileName: staged.name,
					contentType: "application/pdf",
				},
			],
		});

		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.attachments).toHaveLength(1);
		const [attachment] = found.attachments;
		expect(attachment.type).toBe("File");
		expect(attachment.fileKey).toBe(staged.name);
		expect(attachment.fileName).toBe("new.pdf");
		expect(attachment.fileType).toBe("application/pdf");
		expect(attachment.fileSize).toBe(1);

		const permanentPath = permanentFilePath(
			uploadRoot,
			tenantId,
			id,
			attachment.fileKey as string,
		);
		await expect(fs.stat(permanentPath)).resolves.toBeDefined();
		await expect(fs.stat(tempPath)).rejects.toThrow();
	});

	it("Removing a File-type attachment deletes its on-disk file", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const harness = createHarness(uploadRoot);

		// Genuinely promoted via the real adapter (not a hand-constructed fileKey) -- a stage()
		// + promote() pair, exactly as resolveAttachmentsForWrite's own "newFile" branch does it.
		const staged = await harness.attachmentStoragePort.stage(tenantId, {
			name: "to-remove.pdf",
			content: Buffer.from("y"),
		});
		const { fileKey, fileSize } = await harness.attachmentStoragePort.promote(
			{ tenantId, ownerType: "hazardous-event", ownerId: id },
			staged,
		);
		const permanentPath = permanentFilePath(uploadRoot, tenantId, id, fileKey);
		// Non-vacuity guard: the file must exist before the update for "deleted" to mean anything.
		await expect(fs.stat(permanentPath)).resolves.toBeDefined();

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, {
					attachments: [
						fileAttachment({
							fileKey,
							fileName: "to-remove.pdf",
							fileType: "application/pdf",
							fileSize,
						}),
					],
				}),
				new Set(),
				new Set(),
			),
		);

		// Installed after seeding -- the seed's own promote() call above must not be counted.
		const deleteSpy = vi.spyOn(harness.attachmentStoragePort, "delete");

		await harness.useCase.execute({
			id,
			tenantId,
			actingUserId: await seedUser(),
			attachments: [],
		});

		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.attachments).toHaveLength(0);
		expect(deleteSpy).toHaveBeenCalledWith(
			{ tenantId, ownerType: "hazardous-event", ownerId: id },
			fileKey,
		);
		await expect(fs.stat(permanentPath)).rejects.toThrow();
	});

	it("Removing a Link-type attachment requires no file-storage call", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const harness = createHarness(uploadRoot);

		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, {
					attachments: [linkAttachment()],
				}),
				new Set(),
				new Set(),
			),
		);

		const deleteSpy = vi.spyOn(harness.attachmentStoragePort, "delete");
		const promoteSpy = vi.spyOn(harness.attachmentStoragePort, "promote");

		await harness.useCase.execute({
			id,
			tenantId,
			actingUserId: await seedUser(),
			attachments: [],
		});

		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.attachments).toHaveLength(0);
		expect(deleteSpy).not.toHaveBeenCalled();
		expect(promoteSpy).not.toHaveBeenCalled();
	});

	it("An absent attachments field leaves existing files untouched", async () => {
		const tenantId = (await seedCountryAccount()) as string;
		const specificHazardId = await seedSpecificHazard();
		const id = randomUUID();
		const harness = createHarness(uploadRoot);

		const staged = await harness.attachmentStoragePort.stage(tenantId, {
			name: "untouched.pdf",
			content: Buffer.from("z"),
		});
		const { fileKey, fileSize } = await harness.attachmentStoragePort.promote(
			{ tenantId, ownerType: "hazardous-event", ownerId: id },
			staged,
		);
		const permanentPath = permanentFilePath(uploadRoot, tenantId, id, fileKey);
		await expect(fs.stat(permanentPath)).resolves.toBeDefined();

		const persisted = await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, {
					attachments: [
						fileAttachment({
							fileKey,
							fileName: "untouched.pdf",
							fileType: "application/pdf",
							fileSize,
						}),
					],
				}),
				new Set(),
				new Set(),
			),
		);

		// Installed after seeding, so only this update's own calls (there should be none) count.
		const deleteSpy = vi.spyOn(harness.attachmentStoragePort, "delete");
		const promoteSpy = vi.spyOn(harness.attachmentStoragePort, "promote");

		// `attachments` key genuinely absent -- not `attachments: []` -- matching the command
		// field's `| undefined` optionality (design.md; UpdateHazardousEvent.ts's own
		// `command.attachments !== undefined` branch).
		await harness.useCase.execute({
			id,
			tenantId,
			actingUserId: await seedUser(),
			description: "a real field change, so the update genuinely writes a row",
		});

		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.description).toBe(
			"a real field change, so the update genuinely writes a row",
		);
		expect(found.attachments).toHaveLength(1);
		const [attachment] = found.attachments;
		expect(attachment.id).toBe(persisted.attachments[0].id);
		expect(attachment.type).toBe("File");
		expect(attachment.fileKey).toBe(fileKey);
		expect(attachment.fileName).toBe("untouched.pdf");
		expect(attachment.fileType).toBe("application/pdf");
		expect(attachment.fileSize).toBe(fileSize);

		expect(deleteSpy).not.toHaveBeenCalled();
		expect(promoteSpy).not.toHaveBeenCalled();
		await expect(fs.stat(permanentPath)).resolves.toBeDefined();
	});
});

// ---------------------------------------------------------------------------
// ca-he-csv-migration tasks.md 3.2 -- specs/update-hazardous-event (optional caller tx).
// ---------------------------------------------------------------------------
/** Rolls back `fn`'s caller transaction, swallowing only Drizzle's own rollback signal. */
async function runAndRollBack(fn: (outer: Tx) => Promise<void>): Promise<void> {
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

describe("UpdateHazardousEventUseCase with a caller transaction (ca-he-csv-migration)", () => {
	const seededUpdatedAt = new Date("2026-01-02T00:00:00Z");
	let uploadRoot: string;
	let tenantId: string;
	let specificHazardId: string;
	let actingUserId: string;

	beforeAll(async () => {
		// Warms PGlite and the adapter modules once, outside any per-test timeout.
		tenantId = (await seedCountryAccount()) as string;
		specificHazardId = await seedSpecificHazard();
		actingUserId = await seedUser();
	}, 60_000);

	beforeEach(async () => {
		uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-tx-test-"),
		);
	});

	afterEach(async () => {
		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	async function seedCommittedEvent(
		harness: ReturnType<typeof createHarness>,
	): Promise<string> {
		const id = randomUUID();
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, {
					updatedAt: seededUpdatedAt,
				}),
				new Set(),
				new Set(),
			),
		);
		await harness.workflowRepository.insert(
			WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: new Date("2026-01-01T00:00:00Z"),
			}),
		);
		return id;
	}

	async function storedRow(id: string) {
		const [row] = await dr
			.select()
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, id));
		return row;
	}

	it("Scenario: An update inside a caller transaction is undone by the caller's rollback -- description and updated_at unchanged, no new audit row", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedCommittedEvent(harness);

		await runAndRollBack(async (outer) => {
			await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "new",
				tx: outer,
			});
			// Proves the write happened on `outer` before the rollback.
			const [inTx] = await outer
				.select({ description: hazardousEventTable.description })
				.from(hazardousEventTable)
				.where(eq(hazardousEventTable.id, id));
			expect(inTx.description).toBe("new");
		});

		const row = await storedRow(id);
		expect(row.description).toBe("original description");
		expect(row.updatedAt?.getTime()).toBe(seededUpdatedAt.getTime());
		expect(await auditRowsFor(id)).toHaveLength(0);
	});

	// Spec example "2025-13-45" is accepted by the entity, so startDate > endDate is used instead.
	it("Scenario: A rejected update throws inside the caller transaction -- ValidationError, and outer is still usable for further statements", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedCommittedEvent(harness);
		const followUpId = randomUUID();

		await dr.transaction(async (outer) => {
			await expect(
				harness.useCase.execute({
					id,
					tenantId,
					actingUserId,
					startDate: "2026-06-01",
					endDate: "2026-01-01",
					tx: outer,
				}),
			).rejects.toBeInstanceOf(ValidationError);
			await outer.insert(eventTable).values({ id: followUpId });
		});

		expect(
			await dr.select().from(eventTable).where(eq(eventTable.id, followUpId)),
		).toHaveLength(1);
		expect((await storedRow(id)).startDate).toBe("2026-01-01");
		expect(await auditRowsFor(id)).toHaveLength(0);
	});

	it("Requirement (NOD-12): an event inserted earlier in the same caller transaction is visible to an update with that tx", async () => {
		const harness = createHarness(uploadRoot);
		const id = randomUUID();

		await dr.transaction(async (outer) => {
			await harness.hazardousEventRepository.insert(
				HazardousEvent.create(
					baseEventProps(id, tenantId, specificHazardId),
					new Set(),
					new Set(),
				),
				outer,
			);
			const result = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "updated in the same tx",
				tx: outer,
			});
			expect(result.description).toBe("updated in the same tx");
		});

		expect((await storedRow(id)).description).toBe("updated in the same tx");
	});

	it("Requirement: one hazardous_event.updated log line when a caller transaction is given", async () => {
		const logger = new RecordingLogger();
		const harness = createHarness(uploadRoot, logger);
		const id = await seedCommittedEvent(harness);

		await runAndRollBack(async (outer) => {
			await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "new",
				tx: outer,
			});
		});

		const updatedLogs = logger.infoCalls.filter(
			(c) => c.msg === "hazardous_event.updated",
		);
		expect(updatedLogs).toHaveLength(1);
		expect(updatedLogs[0]).toMatchObject({ hazardousEventId: id });
	});
});

// ---------------------------------------------------------------------------
// ca-he-csv-spatial-attachments tasks.md 6.1 -- specs/update-hazardous-event (deferred deletion, D7).
// ---------------------------------------------------------------------------
describe("UpdateHazardousEventUseCase returns removed files to a caller transaction (6d-2, D7)", () => {
	let uploadRoot: string;
	let tenantId: string;
	let specificHazardId: string;
	let actingUserId: string;

	beforeAll(async () => {
		tenantId = (await seedCountryAccount()) as string;
		specificHazardId = await seedSpecificHazard();
		actingUserId = await seedUser();
	}, 60_000);

	beforeEach(async () => {
		uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-deferred-"),
		);
	});

	afterEach(async () => {
		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	/** An event holding one genuinely promoted File-type attachment K. */
	async function seedEventWithFile(harness: ReturnType<typeof createHarness>) {
		const id = randomUUID();
		const staged = await harness.attachmentStoragePort.stage(tenantId, {
			name: "kept-or-removed.pdf",
			content: Buffer.from("k"),
		});
		const { fileKey, fileSize } = await harness.attachmentStoragePort.promote(
			{ tenantId, ownerType: "hazardous-event", ownerId: id },
			staged,
		);
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, {
					attachments: [
						fileAttachment({
							fileKey,
							fileName: "kept-or-removed.pdf",
							fileType: "application/pdf",
							fileSize,
						}),
					],
				}),
				new Set(),
				new Set(),
			),
		);
		const filePath = permanentFilePath(uploadRoot, tenantId, id, fileKey);
		await expect(fs.stat(filePath)).resolves.toBeDefined();
		return { id, fileKey, filePath };
	}

	it("Scenario: Removed files are returned, not deleted, under a caller transaction -- and a rollback leaves K listed and on disk", async () => {
		const harness = createHarness(uploadRoot);
		const { id, fileKey, filePath } = await seedEventWithFile(harness);
		const deleteSpy = vi.spyOn(harness.attachmentStoragePort, "delete");
		let returned: readonly string[] | undefined;

		await runAndRollBack(async (outer) => {
			const result = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				attachments: [],
				tx: outer,
			});
			returned = result.fileKeysToDelete;
		});

		expect(returned).toEqual([fileKey]);
		expect(deleteSpy).not.toHaveBeenCalled();
		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.attachments.map((a) => a.fileKey)).toEqual([fileKey]);
		await expect(fs.stat(filePath)).resolves.toBeDefined();
	});

	it("returns K when the caller commits, still without deleting it", async () => {
		const harness = createHarness(uploadRoot);
		const { id, fileKey, filePath } = await seedEventWithFile(harness);
		const deleteSpy = vi.spyOn(harness.attachmentStoragePort, "delete");
		let returned: readonly string[] | undefined;

		await dr.transaction(async (outer) => {
			const result = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				attachments: [],
				tx: outer,
			});
			returned = result.fileKeysToDelete;
		});

		expect(returned).toEqual([fileKey]);
		expect(deleteSpy).not.toHaveBeenCalled();
		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.attachments).toHaveLength(0);
		await expect(fs.stat(filePath)).resolves.toBeDefined();
	});

	it("returns no keys under a caller transaction when the file is kept", async () => {
		const harness = createHarness(uploadRoot);
		const { id, fileKey } = await seedEventWithFile(harness);
		let returned: readonly string[] | undefined;

		await runAndRollBack(async (outer) => {
			const result = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				attachments: [
					{
						kind: "existingFile",
						id: "",
						title: "Renamed",
						tag: null,
						fileKey,
					},
				],
				tx: outer,
			});
			returned = result.fileKeysToDelete;
		});

		expect(returned).toEqual([]);
	});

	it("Scenario: Without a caller transaction removed files are still deleted, and fileKeysToDelete is []", async () => {
		const harness = createHarness(uploadRoot);
		const { id, fileKey, filePath } = await seedEventWithFile(harness);
		const deleteSpy = vi.spyOn(harness.attachmentStoragePort, "delete");

		const result = await harness.useCase.execute({
			id,
			tenantId,
			actingUserId,
			attachments: [],
		});

		expect(result.fileKeysToDelete).toEqual([]);
		expect(deleteSpy).toHaveBeenCalledWith(
			{ tenantId, ownerType: "hazardous-event", ownerId: id },
			fileKey,
		);
		await expect(fs.stat(filePath)).rejects.toThrow();
	});
});

describe("UpdateHazardousEventUseCase workflow edit lock (6n)", () => {
	const seededUpdatedAt = new Date("2026-01-02T00:00:00Z");
	let uploadRoot: string;
	let tenantId: string;
	let specificHazardId: string;
	let actingUserId: string;

	beforeAll(async () => {
		tenantId = (await seedCountryAccount()) as string;
		specificHazardId = await seedSpecificHazard();
		actingUserId = await seedUser();
	}, 60_000);

	beforeEach(async () => {
		uploadRoot = await fs.mkdtemp(
			path.join(os.tmpdir(), "delta-update-he-lock-test-"),
		);
	});

	afterEach(async () => {
		await fs.rm(uploadRoot, { recursive: true, force: true });
	});

	async function seedEvent(
		harness: ReturnType<typeof createHarness>,
		status: Status | null,
	): Promise<string> {
		const id = randomUUID();
		await harness.hazardousEventRepository.insert(
			HazardousEvent.create(
				baseEventProps(id, tenantId, specificHazardId, {
					updatedAt: seededUpdatedAt,
					attachments: [linkAttachment()],
				}),
				new Set(),
				new Set(),
			),
		);
		if (status !== null) {
			const draft = WorkflowInstance.createDraft({
				id: randomUUID(),
				entityId: id,
				entityType: "HE",
				now: seededUpdatedAt,
			});
			const actor = { userId: actingUserId, now: seededUpdatedAt };
			const instance: Partial<Record<Status, () => WorkflowInstance>> = {
				SUBMITTED: () => draft.submit(actor),
				APPROVED: () => draft.submit(actor).approve(actor),
				PUBLISHED: () => draft.directPublish(actor),
			};
			await harness.workflowRepository.insert(instance[status]?.() ?? draft);
		}
		return id;
	}

	async function expectUnchanged(
		harness: ReturnType<typeof createHarness>,
		id: string,
	) {
		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.description).toBe("original description");
		expect(found.updatedAt?.getTime()).toBe(seededUpdatedAt.getTime());
		expect(found.attachments).toHaveLength(1);
		expect(await auditRowsFor(id)).toHaveLength(0);
	}

	it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"refuses an update of an event in %s and changes nothing",
		async (status) => {
			const harness = createHarness(uploadRoot);
			const id = await seedEvent(harness, status);

			const error = await harness.useCase
				.execute({
					id,
					tenantId,
					actingUserId,
					description: "new",
					attachments: [],
				})
				.catch((e: unknown) => e);

			expect(error).toBeInstanceOf(AuthorizationError);
			expect((error as AuthorizationError).context).toStrictEqual({
				reason: "EDIT_LOCKED",
				hazardousEventId: id,
				workflowStatus: status,
			});
			await expectUnchanged(harness, id);
		},
	);

	it("refuses when the caller's own transaction already locked the event", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedEvent(harness, "DRAFT");
		const draft = (await harness.workflowRepository.findByEntity(
			id,
			"HE",
		)) as WorkflowInstance;

		await runAndRollBack(async (outer) => {
			await harness.workflowRepository.update(
				draft.submit({ userId: actingUserId, now: new Date() }),
				draft.updatedAt,
				outer,
			);
			await expect(
				harness.useCase.execute({
					id,
					tenantId,
					actingUserId,
					description: "new",
					tx: outer,
				}),
			).rejects.toBeInstanceOf(AuthorizationError);
			// Read on `outer`, before the rollback could hide a stray write.
			const [inTx] = await outer
				.select({ description: hazardousEventTable.description })
				.from(hazardousEventTable)
				.where(eq(hazardousEventTable.id, id));
			expect(inTx.description).toBe("original description");
			expect(
				await outer
					.select()
					.from(auditLogsTable)
					.where(eq(auditLogsTable.recordId, id)),
			).toHaveLength(0);
		});

		await expectUnchanged(harness, id);
	});

	it("refuses under a caller transaction when only the in-transaction read sees the lock", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedEvent(harness, "DRAFT");
		const resolve = harness.hipCrosswalkPort.resolve.bind(
			harness.hipCrosswalkPort,
		);
		// Locks the event on `outer` between the two status reads.
		vi.spyOn(harness.hipCrosswalkPort, "resolve").mockImplementation(
			async (hazardId, tx) => {
				const draft = (await harness.workflowRepository.findByEntity(
					id,
					"HE",
					tx,
				)) as WorkflowInstance;
				await harness.workflowRepository.update(
					draft.submit({ userId: actingUserId, now: new Date() }),
					draft.updatedAt,
					tx,
				);
				return resolve(hazardId, tx);
			},
		);

		await dr.transaction(async (outer) => {
			await expect(
				harness.useCase.execute({
					id,
					tenantId,
					actingUserId,
					description: "new",
					attachments: [],
					tx: outer,
				}),
			).rejects.toBeInstanceOf(AuthorizationError);
		});

		await expectUnchanged(harness, id);
		expect(
			(await harness.workflowRepository.findByEntity(id, "HE"))?.status,
		).toBe("SUBMITTED");
	});

	it("commits as edit-then-transition when the transition lands after the in-transaction read", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedEvent(harness, "DRAFT");
		const stamp = harness.hipCrosswalkPort.stamp.bind(harness.hipCrosswalkPort);
		// On one PGlite connection, the same-tx change stands in for another commit.
		vi.spyOn(harness.hipCrosswalkPort, "stamp").mockImplementation(
			async (eventId, tenant, ids, tx) => {
				const draft = (await harness.workflowRepository.findByEntity(
					id,
					"HE",
					tx,
				)) as WorkflowInstance;
				await harness.workflowRepository.update(
					draft.submit({ userId: actingUserId, now: new Date() }),
					draft.updatedAt,
					tx,
				);
				await stamp(eventId, tenant, ids, tx);
			},
		);

		const result = await harness.useCase.execute({
			id,
			tenantId,
			actingUserId,
			description: "new",
		});

		expect(result.workflowStatus).toBe("DRAFT");
		const found = await harness.hazardousEventRepository.findById(id, tenantId);
		expect(found.description).toBe("new");
		expect(
			(await harness.workflowRepository.findByEntity(id, "HE"))?.status,
		).toBe("SUBMITTED");
	});

	it("refuses, writing nothing, when only the in-transaction read sees the lock", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedEvent(harness, "DRAFT");
		const resolve = harness.hipCrosswalkPort.resolve.bind(
			harness.hipCrosswalkPort,
		);
		// Commits the transition between the two status reads.
		vi.spyOn(harness.hipCrosswalkPort, "resolve").mockImplementation(
			async (hazardId, tx) => {
				const draft = (await harness.workflowRepository.findByEntity(
					id,
					"HE",
				)) as WorkflowInstance;
				await harness.workflowRepository.update(
					draft.submit({ userId: actingUserId, now: new Date() }),
					draft.updatedAt,
				);
				return resolve(hazardId, tx);
			},
		);

		await expect(
			harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "new",
				attachments: [],
			}),
		).rejects.toBeInstanceOf(AuthorizationError);

		await expectUnchanged(harness, id);
	});

	it.each(["DRAFT", null] as const)(
		"updates an event in %s",
		async (status) => {
			const harness = createHarness(uploadRoot);
			const id = await seedEvent(harness, status);

			const result = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "new",
			});

			expect(result.workflowStatus).toBe(status);
			const found = await harness.hazardousEventRepository.findById(
				id,
				tenantId,
			);
			expect(found.description).toBe("new");
		},
	);

	it("reports NotFoundError for another tenant's PUBLISHED event", async () => {
		const harness = createHarness(uploadRoot);
		const id = await seedEvent(harness, "PUBLISHED");
		const otherTenantId = (await seedCountryAccount()) as string;

		await expect(
			harness.useCase.execute({
				id,
				tenantId: otherTenantId,
				actingUserId,
				description: "new",
			}),
		).rejects.toBeInstanceOf(NotFoundError);
		await expectUnchanged(harness, id);
	});

	describe("a corrupt workflow (6n D12)", () => {
		async function corruptRow(entityId: string, tx: Tx = dr) {
			await tx.insert(workflowInstanceTable).values({
				entityId,
				entityType: "HE",
				status: "SUBMITTED",
				submittedByUserId: null,
				submittedAt: null,
			});
		}

		it("refuses the update and changes nothing", async () => {
			const harness = createHarness(uploadRoot);
			const id = await seedEvent(harness, null);
			await corruptRow(id);

			const error = await harness.useCase
				.execute({
					id,
					tenantId,
					actingUserId,
					description: "new",
					attachments: [],
				})
				.catch((e: unknown) => e);

			expect(error).toBeInstanceOf(WorkflowInstanceCorruptedError);
			expect((error as Error).cause).toBeInstanceOf(ValidationError);
			await expectUnchanged(harness, id);
		});

		it("rolls a caller's transaction back when the refusal is not caught", async () => {
			const harness = createHarness(uploadRoot);
			const id = await seedEvent(harness, null);
			await corruptRow(id);

			await expect(
				dr.transaction(async (outer) => {
					await outer
						.update(hazardousEventTable)
						.set({ description: "written by the caller" })
						.where(eq(hazardousEventTable.id, id));
					await harness.useCase.execute({
						id,
						tenantId,
						actingUserId,
						description: "new",
						tx: outer,
					});
				}),
			).rejects.toBeInstanceOf(WorkflowInstanceCorruptedError);

			await expectUnchanged(harness, id);
		});

		it("rolls the field change back when the nested spatial call refuses", async () => {
			const harness = createHarness(uploadRoot);
			const id = await seedEvent(harness, "DRAFT");
			let inTx: string | undefined;
			harness.recordSpatialObservationUseCase.execute.mockImplementation(
				async ({ tx }: { tx: Tx }) => {
					const [row] = await tx
						.select({ description: hazardousEventTable.description })
						.from(hazardousEventTable)
						.where(eq(hazardousEventTable.id, id));
					inTx = row.description;
					await tx
						.update(workflowInstanceTable)
						.set({ status: "SUBMITTED" })
						.where(eq(workflowInstanceTable.entityId, id));
					await harness.workflowRepository.findByEntity(id, "HE", tx);
				},
			);

			await expect(
				harness.useCase.execute({
					id,
					tenantId,
					actingUserId,
					description: "new",
					spatialObservation: { geometries: [], divisionIds: [] },
				}),
			).rejects.toBeInstanceOf(WorkflowInstanceCorruptedError);

			// Proves the field was written before the refusal.
			expect(inTx).toBe("new");
			await expectUnchanged(harness, id);
		});

		it("reports NotFoundError for another tenant's corrupt event", async () => {
			const harness = createHarness(uploadRoot);
			const id = await seedEvent(harness, null);
			await corruptRow(id);
			const otherTenantId = (await seedCountryAccount()) as string;

			await expect(
				harness.useCase.execute({
					id,
					tenantId: otherTenantId,
					actingUserId,
					description: "new",
				}),
			).rejects.toBeInstanceOf(NotFoundError);
			await expectUnchanged(harness, id);
		});
	});

	describe("attachment ID stability & concurrency (#885/#886)", () => {
		let tenantId: string;
		let specificHazardId: string;
		let actingUserId: string;

		beforeEach(async () => {
			tenantId = (await seedCountryAccount()) as string;
			specificHazardId = await seedSpecificHazard();
			actingUserId = await seedUser();
		});

		it("preserves Link and File attachment UUIDs across partial updates omitting attachments", async () => {
			const harness = createHarness(uploadRoot);
			const id = randomUUID();
			const inserted = await harness.hazardousEventRepository.insert(
				HazardousEvent.create(
					baseEventProps(id, tenantId, specificHazardId, {
						attachments: [
							linkAttachment({ title: "Link 1", url: "https://example.com/1" }),
							fileAttachment({ title: "File 1", fileKey: "k-1" }),
						],
					}),
					new Set(),
					new Set(),
				),
			);
			const linkId = inserted.attachments.find((a) => a.type === "Link")!.id;
			const fileId = inserted.attachments.find((a) => a.type === "File")!.id;

			const updated = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				description: "updated scalar field",
			});

			expect(updated.attachments.find((a) => a.type === "Link")?.id).toBe(
				linkId,
			);
			expect(updated.attachments.find((a) => a.type === "File")?.id).toBe(
				fileId,
			);
		});

		it("preserves kept Link and blank-id existingFile UUIDs while applying adds and removals", async () => {
			const harness = createHarness(uploadRoot);
			const id = randomUUID();
			const inserted = await harness.hazardousEventRepository.insert(
				HazardousEvent.create(
					baseEventProps(id, tenantId, specificHazardId, {
						attachments: [
							linkAttachment({
								title: "Kept Link",
								url: "https://example.com/k",
							}),
							linkAttachment({
								title: "Removed Link",
								url: "https://example.com/r",
							}),
							fileAttachment({ title: "Kept File", fileKey: "k-kept" }),
						],
					}),
					new Set(),
					new Set(),
				),
			);
			const keptLinkId = inserted.attachments.find(
				(a) => a.title === "Kept Link",
			)!.id;
			const keptFileId = inserted.attachments.find(
				(a) => a.title === "Kept File",
			)!.id;

			const updated = await harness.useCase.execute({
				id,
				tenantId,
				actingUserId,
				attachments: [
					{
						kind: "link",
						id: keptLinkId,
						title: "Kept Link Renamed",
						tag: null,
						url: "https://example.com/k",
					},
					{
						kind: "existingFile",
						id: "",
						title: "Kept File Renamed",
						tag: null,
						fileKey: "k-kept",
					},
					{
						kind: "link",
						id: "temp-new-1",
						title: "New Link",
						tag: null,
						url: "https://example.com/new",
					},
				],
			});

			expect(updated.attachments).toHaveLength(3);
			expect(
				updated.attachments.find((a) => a.title === "Kept Link Renamed")?.id,
			).toBe(keptLinkId);
			expect(
				updated.attachments.find((a) => a.title === "Kept File Renamed")?.id,
			).toBe(keptFileId);
			expect(
				updated.attachments.find((a) => a.title === "Removed Link"),
			).toBeUndefined();
			const newLink = updated.attachments.find((a) => a.title === "New Link")!;
			expect(newLink.id).toMatch(
				/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
			);
		});

		it("rejects Update with ConcurrentModificationError when AddHazardousEventAttachmentUseCase commits between read and update", async () => {
			const harness = createHarness(uploadRoot);
			const attachmentRepository =
				new DrizzleHazardousEventAttachmentRepository(dr);
			const addAttachment = new AddHazardousEventAttachmentUseCase(
				{ warn: vi.fn() },
				harness.hazardousEventRepository,
				attachmentRepository,
				new GetWorkflowInstanceByEntityUseCase(harness.workflowRepository),
				harness.transactionRunner,
			);
			const id = randomUUID();
			await harness.hazardousEventRepository.insert(
				HazardousEvent.create(
					baseEventProps(id, tenantId, specificHazardId, {
						attachments: [linkAttachment()],
					}),
					new Set(),
					new Set(),
				),
			);

			const originalRun = harness.transactionRunner.run.bind(
				harness.transactionRunner,
			);
			let addedId = "";
			vi.spyOn(harness.transactionRunner, "run").mockImplementationOnce(
				async (fn) => {
					const created = await addAttachment.execute({
						tenantId,
						hazardousEventId: id,
						type: "Link",
						title: "Overlapping Link",
						url: "https://example.com/overlap",
					});
					addedId = created.id;
					return originalRun(fn);
				},
			);

			await expect(
				harness.useCase.execute({
					id,
					tenantId,
					actingUserId,
					description: "overlapping update",
				}),
			).rejects.toThrow(ConcurrentModificationError);

			const reloaded = await harness.hazardousEventRepository.findById(
				id,
				tenantId,
			);
			expect(reloaded.description).toBe("original description");
			expect(reloaded.attachments.some((a) => a.id === addedId)).toBe(true);
		});

		it("rejects Update with ConcurrentModificationError when DeleteHazardousEventAttachmentUseCase commits between read and update", async () => {
			const harness = createHarness(uploadRoot);
			const attachmentRepository =
				new DrizzleHazardousEventAttachmentRepository(dr);
			const deleteAttachment = new DeleteHazardousEventAttachmentUseCase(
				{ warn: vi.fn() },
				harness.hazardousEventRepository,
				attachmentRepository,
				new GetWorkflowInstanceByEntityUseCase(harness.workflowRepository),
				harness.transactionRunner,
			);
			const id = randomUUID();
			const inserted = await harness.hazardousEventRepository.insert(
				HazardousEvent.create(
					baseEventProps(id, tenantId, specificHazardId, {
						attachments: [linkAttachment({ title: "To delete" })],
					}),
					new Set(),
					new Set(),
				),
			);
			const targetAttachmentId = inserted.attachments[0].id;

			const originalRun = harness.transactionRunner.run.bind(
				harness.transactionRunner,
			);
			vi.spyOn(harness.transactionRunner, "run").mockImplementationOnce(
				async (fn) => {
					await deleteAttachment.execute({
						tenantId,
						hazardousEventId: id,
						attachmentId: targetAttachmentId,
					});
					return originalRun(fn);
				},
			);

			await expect(
				harness.useCase.execute({
					id,
					tenantId,
					actingUserId,
					description: "overlapping update",
				}),
			).rejects.toThrow(ConcurrentModificationError);

			const reloaded = await harness.hazardousEventRepository.findById(
				id,
				tenantId,
			);
			expect(reloaded.description).toBe("original description");
			expect(reloaded.attachments).toEqual([]);
		});
	});
});
