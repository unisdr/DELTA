import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	HazardousEvent,
	type HazardousEventProps,
} from "../../domain/HazardousEvent";
import type { CausalEdge } from "../../domain/CausalChain";
import type { Tx } from "~/db.server";
import { ConflictError, NotFoundError, ValidationError } from "~/shared/errors";
import type { ILogger } from "~/shared/logging/ILogger";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import { WorkflowInstance } from "~/domains/validation-workflow/domain/WorkflowInstance";
import type { IWorkflowRepository } from "~/domains/validation-workflow/application/ports/IWorkflowRepository";
import { InitializeWorkflowInstanceUseCase } from "~/domains/validation-workflow/application/use-cases/InitializeWorkflowInstance";
import type { IHazardousEventRepository } from "../ports/IHazardousEventRepository";
import type { ICausalChainRepository } from "../ports/ICausalChainRepository";
import type { IHazardTaxonomyRepository } from "../ports/IHazardTaxonomyRepository";
import type {
	HipCrosswalkIds,
	IHipCrosswalkPort,
} from "../ports/IHipCrosswalkPort";
import type {
	RecordSpatialObservationCommand,
	RecordSpatialObservationUseCase,
} from "./RecordSpatialObservation";
import type { SpatialObservationDto } from "../dto/SpatialObservationDto";
import type {
	IAttachmentStoragePort,
	StagedFileReference,
} from "~/domains/shared/attachments/application/ports/IAttachmentStoragePort";
import type {
	AuditLogEntry,
	IAuditLogPort,
} from "~/domains/shared/audit-log/application/ports/IAuditLogPort";
import {
	CreateHazardousEventUseCase,
	type CreateHazardousEventCommand,
} from "./CreateHazardousEvent";

/** No real transaction semantics -- placeholder tx, matching this codebase's own inline-fake convention. */
const fakeTx = {} as Tx;

class FakeTransactionRunner implements ITransactionRunner {
	runCalls = 0;

	constructor(private readonly callLog: string[] = []) {}

	async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
		this.runCalls += 1;
		const result = await fn(fakeTx);
		// A genuine tick between fn resolving and run() itself resolving -- lets a test tell
		// "logged after run() resolves" apart from "logged as fn's own last line" (the two
		// produce an identical callLog order without this marker, since there's otherwise no
		// gap between them).
		await Promise.resolve();
		this.callLog.push("transactionRunner.run.resolving");
		return result;
	}
}

class FakeLogger implements ILogger {
	info = vi.fn(() => {
		this.callLog?.push("logger.info");
	});
	warn = vi.fn();
	error = vi.fn();
	debug = vi.fn();

	constructor(private readonly callLog?: string[]) {}
}

/** Fake conformance matches ICausalChainRepository.test.ts's own fake but adds call-arg capture + configurable behavior, needed to exercise CreateHazardousEventUseCase's branches. */
class FakeCausalChainRepository implements ICausalChainRepository {
	readonly findReachableEdgesFromCalls: string[] = [];
	readonly saveEdgeCalls: {
		edge: CausalEdge;
		causalityExplanation: string | null;
		tx?: Tx;
	}[] = [];
	/** Needed to construct a contrived cycle regardless of the internally-generated id. */
	findReachableEdgesFromBehavior:
		| readonly CausalEdge[]
		| Error
		| ((nodeId: string) => readonly CausalEdge[]) = [];
	saveEdgeBehavior: "succeed" | Error = "succeed";

	constructor(private readonly callLog: string[] = []) {}

	async findReachableEdgesFrom(nodeId: string): Promise<readonly CausalEdge[]> {
		this.findReachableEdgesFromCalls.push(nodeId);
		if (this.findReachableEdgesFromBehavior instanceof Error) {
			throw this.findReachableEdgesFromBehavior;
		}
		if (typeof this.findReachableEdgesFromBehavior === "function") {
			return this.findReachableEdgesFromBehavior(nodeId);
		}
		return this.findReachableEdgesFromBehavior;
	}

	async saveEdge(
		edge: CausalEdge,
		causalityExplanation: string | null,
		tx?: Tx,
	): Promise<void> {
		this.saveEdgeCalls.push({ edge, causalityExplanation, tx });
		this.callLog.push("causalChain.saveEdge");
		if (this.saveEdgeBehavior instanceof Error) {
			throw this.saveEdgeBehavior;
		}
	}

	readonly replaceCauseEdgeCalls: string[] = [];

	async replaceCauseEdge(effectId: string): Promise<void> {
		this.replaceCauseEdgeCalls.push(effectId);
	}

	async countEdgesTouching(): Promise<number> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findCauseEdge(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findEffectEdges(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}
}

interface TaxonomyLookupCall {
	ids: readonly string[];
	tenantId: string;
}

class FakeHazardTaxonomyRepository implements IHazardTaxonomyRepository {
	readonly findValidHazardDriverIdsCalls: TaxonomyLookupCall[] = [];
	readonly findValidCustomFieldDefinitionIdsCalls: TaxonomyLookupCall[] = [];

	constructor(
		private readonly validHazardDriverIds: ReadonlySet<string>,
		private readonly validCustomFieldDefinitionIds: ReadonlySet<string>,
	) {}

	async findValidHazardDriverIds(
		ids: readonly string[],
		tenantId: string,
	): Promise<ReadonlySet<string>> {
		this.findValidHazardDriverIdsCalls.push({ ids, tenantId });
		return new Set(ids.filter((id) => this.validHazardDriverIds.has(id)));
	}

	async findValidCustomFieldDefinitionIds(
		ids: readonly string[],
		tenantId: string,
	): Promise<ReadonlySet<string>> {
		this.findValidCustomFieldDefinitionIdsCalls.push({ ids, tenantId });
		return new Set(
			ids.filter((id) => this.validCustomFieldDefinitionIds.has(id)),
		);
	}
}

/** Rebuilds a full HazardousEventProps snapshot from an entity's own getters -- needed to construct an "enriched on write" clone without bypassing HazardousEvent.create()'s validation. */
function snapshotProps(entity: HazardousEvent): HazardousEventProps {
	return {
		id: entity.id,
		tenantId: entity.tenantId,
		specificHazardId: entity.specificHazardId,
		startDate: entity.startDate,
		endDate: entity.endDate,
		nationalSpecification: entity.nationalSpecification,
		description: entity.description,
		chainsExplanation: entity.chainsExplanation,
		magnitude: entity.magnitude,
		recordOriginator: entity.recordOriginator,
		dataSource: entity.dataSource,
		hazardousEventStatus: entity.hazardousEventStatus,
		specificHazardLocalName: entity.specificHazardLocalName,
		specificHazardNationalName: entity.specificHazardNationalName,
		apiImportId: entity.apiImportId,
		createdByUserId: entity.createdByUserId,
		updatedByUserId: entity.updatedByUserId,
		submittedByUserId: entity.submittedByUserId,
		submittedAt: entity.submittedAt,
		createdAt: entity.createdAt,
		updatedAt: entity.updatedAt,
		hazardDriverIds: entity.hazardDriverIds,
		attachments: entity.attachments,
		fieldValues: entity.fieldValues,
		customFieldValues: entity.customFieldValues,
	};
}

/** insert() returns a distinct "enriched on write" clone -- proves callers use the resolved value. */
class FakeHazardousEventRepository implements IHazardousEventRepository {
	readonly insertCalls: HazardousEvent[] = [];
	readonly insertTxCalls: (Tx | undefined)[] = [];
	readonly findByIdCalls: { id: string; tenantId: string }[] = [];
	insertBehavior: "succeed" | Error = "succeed";
	private readonly store = new Map<string, HazardousEvent>();

	constructor(
		seed: readonly HazardousEvent[] = [],
		private readonly callLog: string[] = [],
	) {
		for (const entity of seed) {
			this.store.set(this.key(entity.id, entity.tenantId), entity);
		}
	}

	private key(id: string, tenantId: string): string {
		return `${tenantId}:${id}`;
	}

	async findById(id: string, tenantId: string): Promise<HazardousEvent> {
		this.findByIdCalls.push({ id, tenantId });
		const found = this.store.get(this.key(id, tenantId));
		if (!found) {
			throw new NotFoundError("HazardousEvent", id);
		}
		return found;
	}

	async findAll(): Promise<HazardousEvent[]> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async delete(): Promise<void> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async countReferencingDisasterEvents(): Promise<number> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async countAll(): Promise<number> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findByIdForUpdate(): Promise<HazardousEvent> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findCurrentSpatialObservation(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findSpatialObservations(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findSpatialObservationByTime(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async findIdByApiImportId(): Promise<never> {
		throw new Error("findIdByApiImportId is not used by this test");
	}

	async findExportRows(): Promise<never> {
		throw new Error("findExportRows is not used by this test");
	}

	async saveSpatialObservation(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async touchUpdatedAt(): Promise<never> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async insert(entity: HazardousEvent, tx?: Tx): Promise<HazardousEvent> {
		this.insertCalls.push(entity);
		this.insertTxCalls.push(tx);
		if (this.insertBehavior instanceof Error) {
			throw this.insertBehavior;
		}
		const saved = HazardousEvent.create(
			{
				...snapshotProps(entity),
				dataSource: `${entity.dataSource} (saved)`,
			},
			new Set(entity.hazardDriverIds),
			new Set(
				entity.customFieldValues.map(
					(cfv) => cfv.hazardTypeCustomFieldDefinitionId,
				),
			),
		);
		this.store.set(this.key(saved.id, saved.tenantId), saved);
		this.callLog.push("hazardousEvent.insert");
		return saved;
	}

	async update(): Promise<never> {
		throw new Error(
			"CreateHazardousEventUseCase never calls update() — it only ever inserts",
		);
	}
}

class FakeWorkflowRepository implements IWorkflowRepository {
	readonly insertCalls: WorkflowInstance[] = [];
	readonly insertTxCalls: (Tx | undefined)[] = [];
	insertBehavior: "succeed" | "succeed-enriched" | Error = "succeed";

	constructor(private readonly callLog: string[] = []) {}

	async findByEntity(): Promise<WorkflowInstance | null> {
		return null;
	}

	async findByEntityIds(): Promise<WorkflowInstance[]> {
		return [];
	}

	async deleteByEntity(): Promise<void> {
		throw new Error("not used by CreateHazardousEventUseCase's own tests");
	}

	async update(): Promise<never> {
		throw new Error(
			"CreateHazardousEventUseCase never calls update() — it only ever inserts",
		);
	}

	async insert(instance: WorkflowInstance, tx?: Tx): Promise<WorkflowInstance> {
		this.insertCalls.push(instance);
		this.insertTxCalls.push(tx);
		this.callLog.push("workflow.insert");
		if (this.insertBehavior instanceof Error) {
			throw this.insertBehavior;
		}
		if (this.insertBehavior === "succeed-enriched") {
			// Contrived, test-only enrichment -- proves toHazardousEventDto uses insert()'s resolved WorkflowInstance, not the pre-insert one (mirrors FakeHazardousEventRepository's own dataSource-suffix enrichment).
			return WorkflowInstance.create({
				id: instance.id,
				entityId: instance.entityId,
				entityType: instance.entityType,
				status: "SUBMITTED",
				submittedByUserId: "enrichment-marker",
				submittedAt: instance.createdAt,
				validatedByUserId: null,
				validatedAt: null,
				approvedByUserId: null,
				approvedAt: null,
				publishedByUserId: null,
				publishedAt: null,
				createdAt: instance.createdAt,
				updatedAt: instance.updatedAt,
			});
		}
		return instance;
	}
}

/** Mirrors UpdateHazardousEvent.test.ts's own fake exactly (same collaborator, same shape). */
class FakeRecordSpatialObservationUseCase implements Pick<
	RecordSpatialObservationUseCase,
	"execute"
> {
	readonly executeCalls: RecordSpatialObservationCommand[] = [];
	executeBehavior: "succeed" | Error = "succeed";

	constructor(private readonly callLog: string[] = []) {}

	async execute(
		command: RecordSpatialObservationCommand,
	): Promise<SpatialObservationDto> {
		this.executeCalls.push(command);
		this.callLog.push("spatialObservation.execute");
		if (this.executeBehavior instanceof Error) {
			throw this.executeBehavior;
		}
		const now = new Date().toISOString();
		return {
			id: "observation-1",
			hazardousEventId: command.hazardousEventId,
			observationTime: (command.observationTime ?? new Date()).toISOString(),
			note: command.note ?? null,
			geometries: command.geometries,
			divisionIds: command.divisionIds,
			createdAt: now,
			updatedAt: now,
		};
	}
}

const DEFAULT_HIP_IDS: HipCrosswalkIds = {
	hipHazardId: null,
	hipClusterId: null,
	hipTypeId: null,
};

class FakeHipCrosswalkPort implements IHipCrosswalkPort {
	readonly resolveCalls: string[] = [];
	readonly stampCalls: {
		eventId: string;
		tenantId: string;
		ids: HipCrosswalkIds;
		tx: Tx;
	}[] = [];
	resolveResult: HipCrosswalkIds = DEFAULT_HIP_IDS;
	stampBehavior: "succeed" | Error = "succeed";

	constructor(private readonly callLog: string[] = []) {}

	async resolve(specificHazardId: string): Promise<HipCrosswalkIds> {
		this.resolveCalls.push(specificHazardId);
		this.callLog.push("hipCrosswalkPort.resolve");
		return this.resolveResult;
	}

	async stamp(
		eventId: string,
		tenantId: string,
		ids: HipCrosswalkIds,
		tx: Tx,
	): Promise<void> {
		this.stampCalls.push({ eventId, tenantId, ids, tx });
		this.callLog.push("hipCrosswalkPort.stamp");
		if (this.stampBehavior instanceof Error) {
			throw this.stampBehavior;
		}
	}
}

/** Not exercised here (no File-type attachment submitted) -- promote/delete coverage lives in the PGlite integration tests (tasks.md 4.1). */
class FakeAttachmentStoragePort implements IAttachmentStoragePort {
	constructor(private readonly callLog: string[] = []) {}

	async stage(): Promise<StagedFileReference> {
		throw new Error("not used by this test file");
	}

	async promote(): Promise<{
		fileKey: string;
		fileSize: number;
		fileName: string;
	}> {
		this.callLog.push("attachmentStoragePort.promote");
		return { fileKey: "fake-key", fileSize: 1, fileName: "fake-name" };
	}

	async delete(): Promise<void> {
		this.callLog.push("attachmentStoragePort.delete");
	}

	async retrieve(): Promise<Buffer> {
		throw new Error("not used by this test file");
	}
}

class FakeAuditLogPort implements Pick<IAuditLogPort, "record"> {
	readonly recordCalls: { entry: AuditLogEntry; tx: Tx | undefined }[] = [];
	recordBehavior: "succeed" | Error = "succeed";

	constructor(private readonly callLog: string[] = []) {}

	async record(entry: AuditLogEntry, tx?: Tx): Promise<void> {
		this.recordCalls.push({ entry, tx });
		this.callLog.push("auditLogPort.record");
		if (this.recordBehavior instanceof Error) {
			throw this.recordBehavior;
		}
	}
}

const baseCommand: CreateHazardousEventCommand = {
	tenantId: "tenant-1",
	specificHazardId: "hazard-1",
	startDate: "2026-01-01",
	endDate: "2026-01-02",
	nationalSpecification: "national spec",
	description: "description",
	chainsExplanation: "chains explanation",
	magnitude: "5.0",
	recordOriginator: "originator",
	dataSource: "source",
	hazardousEventStatus: null,
	specificHazardLocalName: null,
	specificHazardNationalName: null,
	apiImportId: null,
	actingUserId: "user-1",
	hazardDriverIds: [],
	attachments: [],
	fieldValues: [],
	customFieldValues: [],
};

function makeCommand(
	overrides: Partial<CreateHazardousEventCommand> = {},
): CreateHazardousEventCommand {
	return { ...baseCommand, ...overrides };
}

const causeHazardousEventProps: HazardousEventProps = {
	id: "cause-1",
	tenantId: "tenant-1",
	specificHazardId: "hazard-cause",
	startDate: "2025-12-01",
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
	createdByUserId: null,
	updatedByUserId: null,
	submittedByUserId: null,
	submittedAt: null,
	createdAt: new Date("2025-12-01T00:00:00.000Z"),
	updatedAt: null,
	hazardDriverIds: [],
	attachments: [],
	fieldValues: [],
	customFieldValues: [],
};

function makeCauseEvent(
	overrides: Partial<HazardousEventProps> = {},
): HazardousEvent {
	return HazardousEvent.create(
		{ ...causeHazardousEventProps, ...overrides },
		new Set(),
		new Set(),
	);
}

interface HarnessOptions {
	seedCauseEvents?: readonly HazardousEvent[];
	validHazardDriverIds?: ReadonlySet<string>;
	validCustomFieldDefinitionIds?: ReadonlySet<string>;
}

function createHarness(options: HarnessOptions = {}) {
	const callLog: string[] = [];
	const logger = new FakeLogger(callLog);
	const taxonomyRepository = new FakeHazardTaxonomyRepository(
		options.validHazardDriverIds ?? new Set(),
		options.validCustomFieldDefinitionIds ?? new Set(),
	);
	const hazardousEventRepository = new FakeHazardousEventRepository(
		options.seedCauseEvents ?? [],
		callLog,
	);
	const workflowRepository = new FakeWorkflowRepository(callLog);
	const causalChainRepository = new FakeCausalChainRepository(callLog);
	const recordSpatialObservationUseCase =
		new FakeRecordSpatialObservationUseCase(callLog);
	const transactionRunner = new FakeTransactionRunner(callLog);
	const hipCrosswalkPort = new FakeHipCrosswalkPort(callLog);
	const attachmentStoragePort = new FakeAttachmentStoragePort(callLog);
	const auditLogPort = new FakeAuditLogPort(callLog);
	const useCase = new CreateHazardousEventUseCase(
		logger,
		taxonomyRepository,
		hazardousEventRepository,
		new InitializeWorkflowInstanceUseCase(workflowRepository),
		causalChainRepository,
		recordSpatialObservationUseCase,
		transactionRunner,
		hipCrosswalkPort,
		attachmentStoragePort,
		auditLogPort,
	);
	return {
		callLog,
		logger,
		taxonomyRepository,
		hazardousEventRepository,
		workflowRepository,
		causalChainRepository,
		recordSpatialObservationUseCase,
		transactionRunner,
		hipCrosswalkPort,
		attachmentStoragePort,
		auditLogPort,
		useCase,
	};
}

describe("CreateHazardousEventUseCase", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-02-01T10:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("happy path with no causeId", () => {
		it("persists a HazardousEvent whose every scalar field matches the command, and makes no causal-chain call", async () => {
			const harness = createHarness();
			const command = makeCommand();

			await harness.useCase.execute(command);

			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
			const savedEntity = harness.hazardousEventRepository.insertCalls[0];
			expect(savedEntity.tenantId).toBe(command.tenantId);
			expect(savedEntity.specificHazardId).toBe(command.specificHazardId);
			expect(savedEntity.startDate).toBe(command.startDate);
			expect(savedEntity.endDate).toBe(command.endDate);
			expect(savedEntity.nationalSpecification).toBe(
				command.nationalSpecification,
			);
			expect(savedEntity.description).toBe(command.description);
			expect(savedEntity.chainsExplanation).toBe(command.chainsExplanation);
			expect(savedEntity.magnitude).toBe(command.magnitude);
			expect(savedEntity.recordOriginator).toBe(command.recordOriginator);
			expect(savedEntity.dataSource).toBe(command.dataSource);
			expect(savedEntity.hazardousEventStatus).toBe(
				command.hazardousEventStatus,
			);
			expect(savedEntity.specificHazardLocalName).toBe(
				command.specificHazardLocalName,
			);
			expect(savedEntity.specificHazardNationalName).toBe(
				command.specificHazardNationalName,
			);
			expect(savedEntity.apiImportId).toBe(command.apiImportId);
			expect(
				harness.causalChainRepository.findReachableEdgesFromCalls,
			).toHaveLength(0);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
		});

		it("computes valid id sets via IHazardTaxonomyRepository scoped to command.tenantId, and persists only ids present in those sets", async () => {
			const harness = createHarness({
				validHazardDriverIds: new Set(["driver-1"]),
				validCustomFieldDefinitionIds: new Set(["custom-1"]),
			});
			const command = makeCommand({
				hazardDriverIds: ["driver-1"],
				customFieldValues: [
					{ hazardTypeCustomFieldDefinitionId: "custom-1", value: "v1" },
				],
			});

			await harness.useCase.execute(command);

			expect(harness.taxonomyRepository.findValidHazardDriverIdsCalls).toEqual([
				{ ids: ["driver-1"], tenantId: "tenant-1" },
			]);
			expect(
				harness.taxonomyRepository.findValidCustomFieldDefinitionIdsCalls,
			).toEqual([{ ids: ["custom-1"], tenantId: "tenant-1" }]);
			const savedEntity = harness.hazardousEventRepository.insertCalls[0];
			expect(savedEntity.hazardDriverIds).toEqual(["driver-1"]);
			expect(savedEntity.customFieldValues).toEqual(command.customFieldValues);
		});

		it("survives a non-array hazardDriverIds without a raw TypeError, surfacing HazardousEvent.create()'s own ValidationError, and queries the taxonomy repository with an empty id list", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				hazardDriverIds: "not-an-array",
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.taxonomyRepository.findValidHazardDriverIdsCalls).toEqual([
				{ ids: [], tenantId: "tenant-1" },
			]);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("passes only well-typed string ids to the taxonomy repository query when hazardDriverIds contains a non-string element (the filter's own consumer, independent of HazardousEvent.create()'s later re-validation of the raw array)", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				hazardDriverIds: ["driver-1", 42, "driver-2"],
			} as unknown as CreateHazardousEventCommand;

			// HazardousEvent.create() still rejects the raw (unsanitized) array on its own membership/shape checks -- this test is about what the taxonomy query received, which happens strictly before that.
			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.taxonomyRepository.findValidHazardDriverIdsCalls).toEqual([
				{ ids: ["driver-1", "driver-2"], tenantId: "tenant-1" },
			]);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("survives a non-array customFieldValues without a raw TypeError, surfacing HazardousEvent.create()'s own ValidationError, and queries the taxonomy repository with an empty id list", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				customFieldValues: "not-an-array",
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(
				harness.taxonomyRepository.findValidCustomFieldDefinitionIdsCalls,
			).toEqual([{ ids: [], tenantId: "tenant-1" }]);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("survives a null element in customFieldValues without a raw TypeError, surfacing HazardousEvent.create()'s own ValidationError", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				customFieldValues: [null],
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("survives an undefined element in customFieldValues without a raw TypeError, surfacing HazardousEvent.create()'s own ValidationError", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				customFieldValues: [undefined],
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("survives a non-string hazardTypeCustomFieldDefinitionId without a raw TypeError, surfacing HazardousEvent.create()'s own ValidationError", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				customFieldValues: [
					{ hazardTypeCustomFieldDefinitionId: 123, value: "v" },
				],
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("throws ValidationError when causeId is present but not a string (e.g. deserialized JSON from an untyped caller)", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				causeId: 12345,
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError("causeId must be a string when present"),
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.hazardousEventRepository.findByIdCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("throws ValidationError for a non-string tenantId (e.g. deserialized JSON from an untyped caller), with zero writes", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				tenantId: 12345,
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError("tenantId must not be empty"),
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(
				harness.taxonomyRepository.findValidHazardDriverIdsCalls,
			).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("throws ValidationError for a non-string actingUserId, with zero writes", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				actingUserId: 12345,
			} as unknown as CreateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError("actingUserId must not be empty"),
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("throws ValidationError for an empty-string actingUserId, with zero writes", async () => {
			const harness = createHarness();
			const command = makeCommand({ actingUserId: "" });

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError("actingUserId must not be empty"),
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("generates id internally, sets createdByUserId from actingUserId, updatedAt null, and a single internally-computed createdAt", async () => {
			const harness = createHarness();
			const command = makeCommand();

			await harness.useCase.execute(command);

			const savedEntity = harness.hazardousEventRepository.insertCalls[0];
			expect(savedEntity.id).toEqual(expect.any(String));
			expect(savedEntity.id.length).toBeGreaterThan(0);
			expect(savedEntity.createdByUserId).toBe(command.actingUserId);
			expect(savedEntity.updatedAt).toBeNull();
			expect(savedEntity.createdAt.toISOString()).toBe(
				"2026-02-01T10:00:00.000Z",
			);
		});
	});

	describe("transaction wrapping (design.md Decision 1 — ITransactionRunner)", () => {
		it("calls transactionRunner.run exactly once, passing the same tx to insert, workflow insert, and saveEdge", async () => {
			const harness = createHarness({ seedCauseEvents: [makeCauseEvent()] });
			const command = makeCommand({ causeId: "cause-1" });

			await harness.useCase.execute(command);

			expect(harness.transactionRunner.runCalls).toBe(1);
			expect(harness.hazardousEventRepository.insertTxCalls).toEqual([fakeTx]);
			expect(harness.workflowRepository.insertTxCalls).toEqual([fakeTx]);
			expect(harness.causalChainRepository.saveEdgeCalls[0].tx).toBe(fakeTx);
		});

		it("emits the structured log only after run() resolves, not as the last operation inside the transaction callback", async () => {
			const harness = createHarness();
			const command = makeCommand();

			await harness.useCase.execute(command);

			expect(harness.callLog).toEqual([
				"hipCrosswalkPort.resolve",
				"hazardousEvent.insert",
				"auditLogPort.record",
				"hipCrosswalkPort.stamp",
				"workflow.insert",
				"transactionRunner.run.resolving",
				"logger.info",
			]);
		});
	});

	it("propagates the ValidationError HazardousEvent.create() throws, without saving", async () => {
		const harness = createHarness({ validHazardDriverIds: new Set() });
		const command = makeCommand({ hazardDriverIds: ["driver-not-in-set"] });

		await expect(harness.useCase.execute(command)).rejects.toThrow(
			ValidationError,
		);
		expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
		expect(harness.logger.info).not.toHaveBeenCalled();
	});

	it("treats an empty-string causeId as absent, same as omitted", async () => {
		const harness = createHarness();
		const command = makeCommand({ causeId: "" });

		await harness.useCase.execute(command);

		expect(harness.hazardousEventRepository.findByIdCalls).toHaveLength(0);
		expect(
			harness.causalChainRepository.findReachableEdgesFromCalls,
		).toHaveLength(0);
		expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
		expect(harness.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({ hasCause: false }),
		);
	});

	it("propagates a generic Error from the HazardousEvent save, with no later write", async () => {
		const harness = createHarness();
		harness.hazardousEventRepository.insertBehavior = new Error(
			"boom-hazardous-event-save",
		);
		const command = makeCommand();

		await expect(harness.useCase.execute(command)).rejects.toThrow(
			"boom-hazardous-event-save",
		);
		expect(harness.workflowRepository.insertCalls).toHaveLength(0);
		expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
		expect(harness.logger.info).not.toHaveBeenCalled();
	});

	describe("with a valid causeId", () => {
		function harnessWithCause(): ReturnType<typeof createHarness> {
			return createHarness({ seedCauseEvents: [makeCauseEvent()] });
		}

		it("persists the event, then the workflow instance, then the edge, in that order", async () => {
			const harness = harnessWithCause();
			const command = makeCommand({
				causeId: "cause-1",
				causalityExplanation: "upstream flooding",
			});

			await harness.useCase.execute(command);

			expect(harness.callLog).toEqual([
				"hipCrosswalkPort.resolve",
				"hazardousEvent.insert",
				"auditLogPort.record",
				"hipCrosswalkPort.stamp",
				"workflow.insert",
				"causalChain.saveEdge",
				"transactionRunner.run.resolving",
				"logger.info",
			]);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(1);
			const [edgeCall] = harness.causalChainRepository.saveEdgeCalls;
			const savedEntityId = harness.hazardousEventRepository.insertCalls[0].id;
			expect(edgeCall.edge).toEqual({
				causeId: "cause-1",
				effectId: savedEntityId,
			});
			expect(edgeCall.causalityExplanation).toBe("upstream flooding");
		});

		it("uses the fetched cause entity's own id for the saved edge, not the raw causeId input", async () => {
			const harness = harnessWithCause();
			const canonicalCause = makeCauseEvent({ id: "cause-1-canonical" });
			harness.hazardousEventRepository.findById = async () => canonicalCause;
			const command = makeCommand({ causeId: "cause-1" });

			await harness.useCase.execute(command);

			const [edgeCall] = harness.causalChainRepository.saveEdgeCalls;
			expect(edgeCall.edge.causeId).toBe("cause-1-canonical");
		});

		it("defaults a null causalityExplanation when omitted from the command", async () => {
			const harness = harnessWithCause();
			const command = makeCommand({ causeId: "cause-1" });

			await harness.useCase.execute(command);

			expect(
				harness.causalChainRepository.saveEdgeCalls[0].causalityExplanation,
			).toBeNull();
		});

		it("calls findReachableEdgesFrom with the newly-generated id, not causeId, and proceeds with an empty (real-adapter-shaped) edge set", async () => {
			const harness = harnessWithCause();
			const command = makeCommand({ causeId: "cause-1" });
			harness.causalChainRepository.findReachableEdgesFromBehavior = [];

			await harness.useCase.execute(command);

			const savedEntityId = harness.hazardousEventRepository.insertCalls[0].id;
			expect(harness.causalChainRepository.findReachableEdgesFromCalls).toEqual(
				[savedEntityId],
			);
			expect(savedEntityId).not.toBe("cause-1");
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(1);
		});

		it("propagates NotFoundError from findById when the cause does not exist, with zero writes", async () => {
			const harness = createHarness();
			const command = makeCommand({ causeId: "missing-cause" });

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				NotFoundError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("rejects a causeId belonging to a different tenant (same-tenant-only, design.md Decision 4), with zero writes", async () => {
			const harness = createHarness({
				seedCauseEvents: [makeCauseEvent({ tenantId: "tenant-2" })],
			});
			const command = makeCommand({
				tenantId: "tenant-1",
				causeId: "cause-1",
			});

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				NotFoundError,
			);
			expect(harness.hazardousEventRepository.findByIdCalls).toContainEqual({
				id: "cause-1",
				tenantId: "tenant-1",
			});
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("propagates a ConflictError from a contrived cycle and blocks every write", async () => {
			const harness = harnessWithCause();
			const command = makeCommand({ causeId: "cause-1" });
			// Contrived per design.md Decision 1's own test implication: a real adapter can never produce this for a brand-new id, but the branch must still be exercisable.
			harness.causalChainRepository.findReachableEdgesFromBehavior = (
				nodeId,
			) => [{ causeId: nodeId, effectId: "cause-1" }];

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ConflictError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("propagates a generic Error from findReachableEdgesFrom rejecting, blocking every write (fail-closed, design.md Decision 2)", async () => {
			const harness = harnessWithCause();
			harness.causalChainRepository.findReachableEdgesFromBehavior = new Error(
				"boom-find-reachable",
			);
			const command = makeCommand({ causeId: "cause-1" });

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				"boom-find-reachable",
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		// The real adapter rolls the HazardousEvent insert back too (DEF-026, Task 7.4's PGlite
		// test); the fake has no rollback semantics, so this only checks propagation.
		it("propagates a generic Error from the workflow insert, blocking the edge save", async () => {
			const harness = harnessWithCause();
			harness.workflowRepository.insertBehavior = new Error(
				"boom-workflow-save",
			);
			const command = makeCommand({ causeId: "cause-1" });

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				"boom-workflow-save",
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("propagates a generic Error from the edge save", async () => {
			const harness = harnessWithCause();
			harness.causalChainRepository.saveEdgeBehavior = new Error(
				"boom-edge-save",
			);
			const command = makeCommand({ causeId: "cause-1" });

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				"boom-edge-save",
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
			expect(harness.workflowRepository.insertCalls).toHaveLength(1);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("supports two same-cause creates in one Promise.all, each producing its own distinct effectId/edge (no shared mutable state to race over)", async () => {
			const harness = harnessWithCause();
			const commandOne = makeCommand({
				causeId: "cause-1",
				specificHazardId: "hazard-A",
			});
			const commandTwo = makeCommand({
				causeId: "cause-1",
				specificHazardId: "hazard-B",
			});

			await Promise.all([
				harness.useCase.execute(commandOne),
				harness.useCase.execute(commandTwo),
			]);

			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(2);
			const effectIds = harness.causalChainRepository.saveEdgeCalls.map(
				(call) => call.edge.effectId,
			);
			expect(new Set(effectIds).size).toBe(2);
			for (const call of harness.causalChainRepository.saveEdgeCalls) {
				expect(call.edge.causeId).toBe("cause-1");
			}
		});
	});

	it("initializes and persists a WorkflowInstance at DRAFT with every attribution field null", async () => {
		const harness = createHarness();
		const command = makeCommand();

		await harness.useCase.execute(command);

		expect(harness.workflowRepository.insertCalls).toHaveLength(1);
		const savedWorkflow = harness.workflowRepository.insertCalls[0];
		const savedEntityId = harness.hazardousEventRepository.insertCalls[0].id;
		expect(savedWorkflow.entityId).toBe(savedEntityId);
		expect(savedWorkflow.entityType).toBe("HE");
		expect(savedWorkflow.status).toBe("DRAFT");
		expect(savedWorkflow.submittedByUserId).toBeNull();
		expect(savedWorkflow.submittedAt).toBeNull();
		expect(savedWorkflow.validatedByUserId).toBeNull();
		expect(savedWorkflow.validatedAt).toBeNull();
		expect(savedWorkflow.approvedByUserId).toBeNull();
		expect(savedWorkflow.approvedAt).toBeNull();
		expect(savedWorkflow.publishedByUserId).toBeNull();
		expect(savedWorkflow.publishedAt).toBeNull();
		expect(savedWorkflow.createdAt.toISOString()).toBe(
			savedWorkflow.updatedAt.toISOString(),
		);
	});

	it("returns a DTO with workflowStatus DRAFT that reflects save()'s resolved values, not the pre-save instances", async () => {
		const harness = createHarness();
		const command = makeCommand();

		const dto = await harness.useCase.execute(command);

		const savedEntity = harness.hazardousEventRepository.insertCalls[0];
		expect(dto.workflowStatus).toBe("DRAFT");
		expect(dto.id).toBe(savedEntity.id);
		expect(dto.createdAt).toBe(savedEntity.createdAt.toISOString());
		expect(dto.dataSource).toBe(`${command.dataSource} (saved)`);
		expect(dto.dataSource).not.toBe(command.dataSource);
	});

	it("returns a DTO whose workflowStatus reflects workflowRepository.insert()'s resolved value, not the pre-insert DRAFT instance", async () => {
		const harness = createHarness();
		harness.workflowRepository.insertBehavior = "succeed-enriched";
		const command = makeCommand();

		const dto = await harness.useCase.execute(command);

		expect(dto.workflowStatus).toBe("SUBMITTED");
	});

	it("logs hazardous_event.created exactly once on success, with the exact expected payload", async () => {
		const harness = createHarness();
		const command = makeCommand();

		await harness.useCase.execute(command);

		const savedEntity = harness.hazardousEventRepository.insertCalls[0];
		expect(harness.logger.info).toHaveBeenCalledTimes(1);
		expect(harness.logger.info).toHaveBeenCalledWith({
			msg: "hazardous_event.created",
			hazardousEventId: savedEntity.id,
			tenantId: command.tenantId,
			hasCause: false,
		});
	});

	it("logs hasCause: true when a causeId is present", async () => {
		const harness = createHarness({ seedCauseEvents: [makeCauseEvent()] });
		const command = makeCommand({ causeId: "cause-1" });

		await harness.useCase.execute(command);

		expect(harness.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({ hasCause: true }),
		);
	});

	describe("spatialObservation (design.md Decision 3)", () => {
		it("records it inside the same transaction, with the newly-created event's id and tx, logging success only after commit", async () => {
			const harness = createHarness();
			const command = makeCommand({
				spatialObservation: {
					geometries: [{ type: "Point" }],
					divisionIds: [],
				},
			});

			await harness.useCase.execute(command);

			const savedEntityId = harness.hazardousEventRepository.insertCalls[0].id;
			expect(harness.recordSpatialObservationUseCase.executeCalls).toHaveLength(
				1,
			);
			const [call] = harness.recordSpatialObservationUseCase.executeCalls;
			expect(call.hazardousEventId).toBe(savedEntityId);
			expect(call.tx).toBe(fakeTx);
			expect(call.geometries).toEqual([{ type: "Point" }]);
			expect(harness.callLog).toEqual([
				"hipCrosswalkPort.resolve",
				"hazardousEvent.insert",
				"auditLogPort.record",
				"hipCrosswalkPort.stamp",
				"workflow.insert",
				"spatialObservation.execute",
				"transactionRunner.run.resolving",
				"logger.info",
				"logger.info",
			]);
		});

		it("overrides tenantId/hazardousEventId planted on the spatialObservation payload with the command's own values", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand(),
				spatialObservation: {
					tenantId: "attacker-tenant",
					hazardousEventId: "attacker-event",
					geometries: [],
					divisionIds: [],
				},
			} as unknown as CreateHazardousEventCommand;

			await harness.useCase.execute(command);

			const savedEntityId = harness.hazardousEventRepository.insertCalls[0].id;
			const [call] = harness.recordSpatialObservationUseCase.executeCalls;
			expect(call.tenantId).toBe("tenant-1");
			expect(call.hazardousEventId).toBe(savedEntityId);
		});

		it("logs spatial_observation.recorded with the exact expected payload (test-quality-auditor finding)", async () => {
			const harness = createHarness();
			const observationTime = new Date("2026-03-01T00:00:00.000Z");
			const command = makeCommand({
				spatialObservation: {
					geometries: [{ type: "Point" }],
					divisionIds: [],
					observationTime,
				},
			});

			await harness.useCase.execute(command);

			const savedEntityId = harness.hazardousEventRepository.insertCalls[0].id;
			expect(harness.logger.info).toHaveBeenNthCalledWith(2, {
				msg: "spatial_observation.recorded",
				hazardousEventId: savedEntityId,
				tenantId: command.tenantId,
				observationTime: observationTime.toISOString(),
			});
		});

		it("makes no call to the collaborator when spatialObservation is absent", async () => {
			const harness = createHarness();
			const command = makeCommand();

			await harness.useCase.execute(command);

			expect(harness.recordSpatialObservationUseCase.executeCalls).toHaveLength(
				0,
			);
		});

		it("propagates a rejection from the delegated spatialObservation call, after the event/workflow inserts were attempted", async () => {
			const harness = createHarness();
			const thrown = new Error("boom-spatial-observation");
			harness.recordSpatialObservationUseCase.executeBehavior = thrown;
			const command = makeCommand({
				spatialObservation: { geometries: [], divisionIds: [] },
			});

			await expect(harness.useCase.execute(command)).rejects.toBe(thrown);
			expect(harness.logger.info).not.toHaveBeenCalled();
			expect(harness.callLog).toEqual([
				"hipCrosswalkPort.resolve",
				"hazardousEvent.insert",
				"auditLogPort.record",
				"hipCrosswalkPort.stamp",
				"workflow.insert",
				"spatialObservation.execute",
			]);
		});
	});

	describe("assertCauseStartsNoLaterThanEffect (design.md Decision 4)", () => {
		it("rejects a cause whose startDate is later than the new event's startDate, before any write", async () => {
			const harness = createHarness({
				seedCauseEvents: [makeCauseEvent({ startDate: "2026-06-01" })],
			});
			const command = makeCommand({
				startDate: "2026-01-01",
				causeId: "cause-1",
			});

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ConflictError,
			);
			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(0);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("passes when the cause's startDate is no later than the new event's startDate", async () => {
			const harness = createHarness({
				seedCauseEvents: [makeCauseEvent({ startDate: "2026-01-01" })],
			});
			const command = makeCommand({
				startDate: "2026-01-01",
				causeId: "cause-1",
			});

			await harness.useCase.execute(command);

			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
			expect(harness.causalChainRepository.saveEdgeCalls).toHaveLength(1);
		});

		it("skips the check (does not reject on this basis) when either startDate is a malformed flexible date", async () => {
			const harness = createHarness({
				seedCauseEvents: [makeCauseEvent({ startDate: "not-a-real-date" })],
			});
			const command = makeCommand({
				startDate: "2026-01-01",
				causeId: "cause-1",
			});

			await harness.useCase.execute(command);

			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
		});
	});

	// design.md Decision 17 (task 9d): IHipCrosswalkPort composition -- resolve() before the
	// transaction, stamp() inside it immediately after the HazardousEvent insert.
	describe("IHipCrosswalkPort composition (design.md Decision 17)", () => {
		it("calls resolve() with command.specificHazardId, then stamp() inside the transaction with the saved event's id, tenantId, the resolved ids, and the same tx", async () => {
			const harness = createHarness();
			const resolvedIds: HipCrosswalkIds = {
				hipHazardId: "hip-hazard-1",
				hipClusterId: "hip-cluster-1",
				hipTypeId: "hip-type-1",
			};
			harness.hipCrosswalkPort.resolveResult = resolvedIds;
			const command = makeCommand();

			await harness.useCase.execute(command);

			expect(harness.hipCrosswalkPort.resolveCalls).toEqual([
				command.specificHazardId,
			]);
			const savedEntity = harness.hazardousEventRepository.insertCalls[0];
			expect(harness.hipCrosswalkPort.stampCalls).toEqual([
				{
					eventId: savedEntity.id,
					tenantId: command.tenantId,
					ids: resolvedIds,
					tx: fakeTx,
				},
			]);
		});

		// Same no-rollback-semantics caveat as the "blocking the edge save" tests above; the real
		// rollback guarantee is proven against the real adapter (task 9d.13, DEF-026 rollback-proof suite).
		it("propagates a rejection from stamp(), logging nothing (rollback proof needs the real adapter, not this fake)", async () => {
			const harness = createHarness();
			const thrown = new Error("boom-stamp");
			harness.hipCrosswalkPort.stampBehavior = thrown;
			const command = makeCommand();

			await expect(harness.useCase.execute(command)).rejects.toBe(thrown);

			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});
	});

	// design.md Decision 6: record() runs inside the transaction, immediately after the event insert.
	describe("IAuditLogPort composition (design.md Decision 6)", () => {
		it("calls record() with the saved event's id, the command's own actingUserId/tenantId, and the same tx", async () => {
			const harness = createHarness();
			const command = makeCommand();

			await harness.useCase.execute(command);

			const savedEntity = harness.hazardousEventRepository.insertCalls[0];
			expect(harness.auditLogPort.recordCalls).toEqual([
				{
					entry: {
						tableName: "hazardous_event",
						recordId: savedEntity.id,
						userId: command.actingUserId,
						action: "Create hazardous event",
						oldValues: null,
						newValues: expect.objectContaining({ id: savedEntity.id }),
						countryAccountsId: command.tenantId,
					},
					tx: fakeTx,
				},
			]);
		});

		it("propagates a rejection from record(), logging nothing (rollback proof needs the real adapter, not this fake)", async () => {
			const harness = createHarness();
			const thrown = new Error("boom-audit-record");
			harness.auditLogPort.recordBehavior = thrown;
			const command = makeCommand();

			await expect(harness.useCase.execute(command)).rejects.toBe(thrown);

			expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
			expect(harness.workflowRepository.insertCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});
	});
});

describe("CreateHazardousEventUseCase: attachment rules for every caller (6d-2, D12)", () => {
	it.each([
		[
			"a javascript: link",
			{
				kind: "link" as const,
				id: "a",
				title: "L",
				tag: null,
				url: "javascript:alert(1)",
			},
		],
		[
			"an empty link",
			{ kind: "link" as const, id: "a", title: "L", tag: null, url: "" },
		],
		[
			"a malformed tag",
			{
				kind: "link" as const,
				id: "a",
				title: "L",
				tag: [null] as unknown as ReadonlyArray<{ id: string; name: string }>,
				url: "https://a.example",
			},
		],
	])(
		"rejects %s with a ValidationError on attachments before any write",
		async (_, attachment) => {
			const harness = createHarness();

			const error = await harness.useCase
				.execute(makeCommand({ attachments: [attachment] }))
				.catch((err: unknown) => err);

			expect(error).toBeInstanceOf(ValidationError);
			expect((error as ValidationError).context).toMatchObject({
				field: "attachments",
			});
			expect(harness.hazardousEventRepository.insertCalls).toEqual([]);
		},
	);

	it("accepts an https link", async () => {
		const harness = createHarness();

		await harness.useCase.execute(
			makeCommand({
				attachments: [
					{
						kind: "link",
						id: "a",
						title: "L",
						tag: [{ id: "t", name: "T" }],
						url: "https://a.example",
					},
				],
			}),
		);

		expect(harness.hazardousEventRepository.insertCalls).toHaveLength(1);
	});
});
