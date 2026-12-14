import {
	afterEach,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from "vitest";
import {
	HazardousEvent,
	type HazardousEventProps,
} from "../../domain/HazardousEvent";
import type { CausalEdge } from "../../domain/CausalChain";
import type { Tx } from "~/db.server";
import {
	AuthorizationError,
	ConcurrentModificationError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import type { ILogger } from "~/shared/logging/ILogger";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import {
	WorkflowInstance,
	type Status,
} from "~/domains/validation-workflow/domain/WorkflowInstance";
import type { IWorkflowRepository } from "~/domains/validation-workflow/application/ports/IWorkflowRepository";
import { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import type {
	HazardousEventUpdateOptions,
	IHazardousEventRepository,
} from "../ports/IHazardousEventRepository";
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
	AttachmentDescriptor,
	IAttachmentStoragePort,
	StagedFileReference,
} from "~/domains/shared/attachments/application/ports/IAttachmentStoragePort";
import type { HazardousEventAttachmentInput } from "../dto/HazardousEventAttachmentInput";
import type {
	AuditLogEntry,
	IAuditLogPort,
} from "~/domains/shared/audit-log/application/ports/IAuditLogPort";
import {
	UpdateHazardousEventUseCase,
	type UpdateHazardousEventCommand,
} from "./UpdateHazardousEvent";

class FakeLogger implements ILogger {
	info = vi.fn(() => {
		this.callLog?.push("logger.info");
	});
	warn = vi.fn();
	error = vi.fn();
	debug = vi.fn();

	constructor(private readonly callLog?: string[]) {}
}

/** No real transaction semantics — just invokes fn with a placeholder tx (same inline-fake convention used for every other port here). */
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

class FakeHazardousEventRepository implements IHazardousEventRepository {
	readonly updateCalls: {
		entity: HazardousEvent;
		expectedUpdatedAt: Date | null;
		tx?: Tx;
		options?: HazardousEventUpdateOptions;
	}[] = [];
	readonly findByIdCalls: { id: string; tenantId: string }[] = [];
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
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async countAll(): Promise<number> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async delete(): Promise<void> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async countReferencingDisasterEvents(): Promise<number> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findByIdForUpdate(): Promise<HazardousEvent> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findCurrentSpatialObservation(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findSpatialObservations(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findSpatialObservationByTime(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findIdByApiImportId(): Promise<never> {
		throw new Error("findIdByApiImportId is not used by this test");
	}

	async findExportRows(): Promise<never> {
		throw new Error("findExportRows is not used by this test");
	}

	async saveSpatialObservation(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async insert(): Promise<never> {
		throw new Error(
			"UpdateHazardousEventUseCase never calls insert() — it only ever updates an existing entity",
		);
	}

	/** In-memory CAS, matching `IHazardousEventRepository.test.ts`'s conformance fake -- the real conditional-SQL CAS is `DrizzleHazardousEventRepository`'s own concern. */
	async update(
		entity: HazardousEvent,
		expectedUpdatedAt: Date | null,
		tx?: Tx,
		options?: HazardousEventUpdateOptions,
	): Promise<HazardousEvent> {
		this.updateCalls.push({ entity, expectedUpdatedAt, tx, options });
		const key = this.key(entity.id, entity.tenantId);
		const current = this.store.get(key);
		if (current === undefined) {
			throw new ConcurrentModificationError(
				"HazardousEvent no longer exists for this id/tenantId",
				{ id: entity.id, tenantId: entity.tenantId },
			);
		}
		const currentUpdatedAt = current.updatedAt;
		const matches =
			currentUpdatedAt === null
				? expectedUpdatedAt === null
				: expectedUpdatedAt !== null &&
					currentUpdatedAt.getTime() === expectedUpdatedAt.getTime();
		if (!matches) {
			throw new ConcurrentModificationError(
				"HazardousEvent has been modified since it was read",
				{ id: entity.id, tenantId: entity.tenantId },
			);
		}
		this.store.set(key, entity);
		this.callLog.push("hazardousEvent.update");
		return entity;
	}

	async touchUpdatedAt(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}
}

class FakeWorkflowRepository implements IWorkflowRepository {
	readonly findByEntityCalls: {
		entityId: string;
		entityType: string;
		tx?: Tx;
	}[] = [];
	/** Consumed one per lookup before falling back to the seeded store. */
	findByEntitySequence: (WorkflowInstance | Error | null)[] = [];
	private readonly store = new Map<string, WorkflowInstance>();

	constructor(seed: readonly WorkflowInstance[] = []) {
		for (const instance of seed) {
			this.store.set(instance.entityId, instance);
		}
	}

	async findByEntity(
		entityId: string,
		entityType: string,
		tx?: Tx,
	): Promise<WorkflowInstance | null> {
		this.findByEntityCalls.push({ entityId, entityType, tx });
		const next = this.findByEntitySequence.shift();
		if (next instanceof Error) {
			throw next;
		}
		if (next !== undefined) {
			return next;
		}
		return this.store.get(entityId) ?? null;
	}

	async findByEntityIds(): Promise<WorkflowInstance[]> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async insert(): Promise<WorkflowInstance> {
		throw new Error(
			"UpdateHazardousEventUseCase never writes a WorkflowInstance",
		);
	}

	async update(): Promise<WorkflowInstance> {
		throw new Error(
			"UpdateHazardousEventUseCase never writes a WorkflowInstance",
		);
	}

	async deleteByEntity(): Promise<void> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}
}

/** An opt-in barrier lets concurrent callers be driven to observe the same pre-write snapshot. */
class FakeCausalChainRepository implements ICausalChainRepository {
	readonly findReachableEdgesFromCalls: string[] = [];
	readonly saveEdgeCalls: {
		edge: CausalEdge;
		causalityExplanation: string | null;
	}[] = [];
	readonly replaceCauseEdgeCalls: {
		effectId: string;
		newCause: { causeId: string; causalityExplanation: string | null } | null;
		tx?: Tx;
	}[] = [];
	findReachableEdgesFromBehavior:
		| readonly CausalEdge[]
		| Error
		| ((nodeId: string) => readonly CausalEdge[])
		| undefined;
	concurrentBarrierSize = 0;
	private edges: CausalEdge[];
	private readonly barrierResolvers: (() => void)[] = [];

	constructor(seedEdges: readonly CausalEdge[] = []) {
		this.edges = [...seedEdges];
	}

	async findReachableEdgesFrom(nodeId: string): Promise<readonly CausalEdge[]> {
		this.findReachableEdgesFromCalls.push(nodeId);
		if (this.concurrentBarrierSize > 0) {
			await this.awaitBarrier();
		}
		if (this.findReachableEdgesFromBehavior instanceof Error) {
			throw this.findReachableEdgesFromBehavior;
		}
		if (typeof this.findReachableEdgesFromBehavior === "function") {
			return this.findReachableEdgesFromBehavior(nodeId);
		}
		if (this.findReachableEdgesFromBehavior !== undefined) {
			return this.findReachableEdgesFromBehavior;
		}
		return this.realReachableEdgesFrom(nodeId);
	}

	private awaitBarrier(): Promise<void> {
		return new Promise<void>((resolve) => {
			this.barrierResolvers.push(resolve);
			if (this.barrierResolvers.length >= this.concurrentBarrierSize) {
				const resolvers = this.barrierResolvers.splice(0);
				for (const resolver of resolvers) resolver();
			}
		});
	}

	private realReachableEdgesFrom(nodeId: string): readonly CausalEdge[] {
		const adjacency = new Map<string, CausalEdge[]>();
		for (const edge of this.edges) {
			const existing = adjacency.get(edge.causeId);
			if (existing) {
				existing.push(edge);
			} else {
				adjacency.set(edge.causeId, [edge]);
			}
		}
		const visited = new Set<string>([nodeId]);
		const queue = [nodeId];
		const reachable: CausalEdge[] = [];
		let head = 0;
		while (head < queue.length) {
			const current = queue[head++];
			for (const edge of adjacency.get(current) ?? []) {
				reachable.push(edge);
				if (!visited.has(edge.effectId)) {
					visited.add(edge.effectId);
					queue.push(edge.effectId);
				}
			}
		}
		return reachable;
	}

	async saveEdge(
		edge: CausalEdge,
		causalityExplanation: string | null,
	): Promise<void> {
		this.saveEdgeCalls.push({ edge, causalityExplanation });
		this.edges.push(edge);
	}

	async replaceCauseEdge(
		effectId: string,
		newCause: { causeId: string; causalityExplanation: string | null } | null,
		tx?: Tx,
	): Promise<void> {
		this.replaceCauseEdgeCalls.push({ effectId, newCause, tx });
		this.edges = this.edges.filter((edge) => edge.effectId !== effectId);
		if (newCause !== null) {
			this.edges.push({ causeId: newCause.causeId, effectId });
		}
	}

	async countEdgesTouching(): Promise<number> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findCauseEdge(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	async findEffectEdges(): Promise<never> {
		throw new Error("not used by UpdateHazardousEventUseCase's own tests");
	}

	all(): readonly CausalEdge[] {
		return [...this.edges];
	}
}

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

class FakeAttachmentStoragePort implements IAttachmentStoragePort {
	readonly promoteCalls: {
		descriptor: AttachmentDescriptor;
		staged: StagedFileReference;
	}[] = [];
	readonly deleteCalls: {
		descriptor: AttachmentDescriptor;
		fileKey: string;
	}[] = [];
	/** fileKey -> Error, for the partial-delete-failure test (Gate 8 finding). */
	deleteFailuresByFileKey = new Map<string, Error>();

	constructor(private readonly callLog: string[] = []) {}

	async stage(): Promise<StagedFileReference> {
		throw new Error("not used by this test file");
	}

	async promote(
		descriptor: AttachmentDescriptor,
		staged: StagedFileReference,
	): Promise<{ fileKey: string; fileSize: number; fileName: string }> {
		this.promoteCalls.push({ descriptor, staged });
		this.callLog.push("attachmentStoragePort.promote");
		// Deterministic, derived from input -- lets a test assert fileKey without real filesystem behavior.
		return {
			fileKey: `promoted-${staged.name}`,
			fileSize: 1,
			fileName: staged.name,
		};
	}

	async delete(
		descriptor: AttachmentDescriptor,
		fileKey: string,
	): Promise<void> {
		this.deleteCalls.push({ descriptor, fileKey });
		this.callLog.push("attachmentStoragePort.delete");
		const failure = this.deleteFailuresByFileKey.get(fileKey);
		if (failure !== undefined) {
			throw failure;
		}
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

const baseEventProps: HazardousEventProps = {
	id: "event-A",
	tenantId: "tenant-1",
	specificHazardId: "hazard-1",
	startDate: "2026-01-01",
	endDate: "",
	nationalSpecification: "national spec",
	description: "Original",
	chainsExplanation: "chains",
	magnitude: "5.2",
	recordOriginator: "originator",
	dataSource: "source",
	hazardousEventStatus: null,
	specificHazardLocalName: "Local name",
	specificHazardNationalName: null,
	apiImportId: null,
	createdByUserId: "user-1",
	updatedByUserId: null,
	submittedByUserId: null,
	submittedAt: null,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	updatedAt: null,
	hazardDriverIds: ["driver-a"],
	attachments: [],
	fieldValues: [],
	customFieldValues: [
		{ hazardTypeCustomFieldDefinitionId: "custom-a", value: "orig" },
	],
};

function makeEvent(
	overrides: Partial<HazardousEventProps> = {},
): HazardousEvent {
	return HazardousEvent.create(
		{ ...baseEventProps, ...overrides },
		new Set(["driver-a"]),
		new Set(["custom-a"]),
	);
}

function makeWorkflow(entityId: string): WorkflowInstance {
	return WorkflowInstance.createDraft({
		id: `workflow-${entityId}`,
		entityId,
		entityType: "HE",
		now: new Date("2026-01-01T00:00:00.000Z"),
	});
}

function makeWorkflowIn(status: Status): WorkflowInstance {
	const at = new Date("2026-01-02T00:00:00.000Z");
	const submitted = status === "DRAFT" ? null : "user-1";
	const published = status === "PUBLISHED" ? "user-1" : null;
	return WorkflowInstance.create({
		id: "workflow-event-A",
		entityId: "event-A",
		entityType: "HE",
		status,
		submittedByUserId: submitted,
		submittedAt: submitted && at,
		validatedByUserId: published,
		validatedAt: published && at,
		approvedByUserId: null,
		approvedAt: null,
		publishedByUserId: published,
		publishedAt: published && at,
		createdAt: at,
		updatedAt: at,
	});
}

function makeCommand(
	overrides: Partial<UpdateHazardousEventCommand> & {
		id: string;
		tenantId: string;
	},
): UpdateHazardousEventCommand {
	return { actingUserId: "user-2", ...overrides };
}

interface HarnessOptions {
	seedEvents?: readonly HazardousEvent[];
	seedWorkflows?: readonly WorkflowInstance[];
	seedCausalEdges?: readonly CausalEdge[];
	validHazardDriverIds?: ReadonlySet<string>;
	validCustomFieldDefinitionIds?: ReadonlySet<string>;
}

function createHarness(options: HarnessOptions = {}) {
	const callLog: string[] = [];
	const logger = new FakeLogger(callLog);
	const taxonomyRepository = new FakeHazardTaxonomyRepository(
		options.validHazardDriverIds ?? new Set(["driver-a"]),
		options.validCustomFieldDefinitionIds ?? new Set(["custom-a"]),
	);
	const hazardousEventRepository = new FakeHazardousEventRepository(
		options.seedEvents ?? [makeEvent()],
		callLog,
	);
	const workflowRepository = new FakeWorkflowRepository(
		options.seedWorkflows ?? [makeWorkflow("event-A")],
	);
	const causalChainRepository = new FakeCausalChainRepository(
		options.seedCausalEdges ?? [],
	);
	const recordSpatialObservationUseCase =
		new FakeRecordSpatialObservationUseCase(callLog);
	const transactionRunner = new FakeTransactionRunner(callLog);
	const hipCrosswalkPort = new FakeHipCrosswalkPort(callLog);
	const attachmentStoragePort = new FakeAttachmentStoragePort(callLog);
	const auditLogPort = new FakeAuditLogPort(callLog);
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
		auditLogPort,
	);
	return {
		callLog,
		hipCrosswalkPort,
		attachmentStoragePort,
		auditLogPort,
		logger,
		taxonomyRepository,
		hazardousEventRepository,
		workflowRepository,
		causalChainRepository,
		recordSpatialObservationUseCase,
		transactionRunner,
		useCase,
	};
}

describe("UpdateHazardousEventUseCase", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-02-01T10:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("partial-patch semantics", () => {
		it("replaces a present scalar field and leaves every other field unchanged", async () => {
			const harness = createHarness();

			const dto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(dto.description).toBe("Updated");
			expect(dto.magnitude).toBe("5.2");
			expect(dto.nationalSpecification).toBe("national spec");
			expect(dto.specificHazardLocalName).toBe("Local name");
		});

		it("leaves an absent scalar field unchanged", async () => {
			const harness = createHarness();

			const dto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(dto.magnitude).toBe("5.2");
		});

		it("sets a nullable field to null on an explicit null", async () => {
			const harness = createHarness();

			const dto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					specificHazardLocalName: null,
				}),
			);

			expect(dto.specificHazardLocalName).toBeNull();
		});

		it("fully replaces a present collection field", async () => {
			const harness = createHarness({
				validHazardDriverIds: new Set(["driver-c"]),
			});

			const dto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					hazardDriverIds: ["driver-c"],
				}),
			);

			expect(dto.hazardDriverIds).toEqual(["driver-c"]);
		});

		it("carries attachments/fieldValues over unchanged when absent, and fully replaces them when present", async () => {
			const existingAttachment = {
				id: "attachment-1",
				title: "Original",
				type: "File" as const,
				url: null,
				tag: null,
				fileKey: "key-1",
				fileName: "file-1.pdf",
				fileType: "application/pdf",
				fileSize: 100,
			};
			const existingFieldValue = {
				hazardTypeFieldDefinitionId: "field-1",
				value: "original value",
			};
			const harness = createHarness({
				seedEvents: [
					makeEvent({
						attachments: [existingAttachment],
						fieldValues: [existingFieldValue],
					}),
				],
			});

			const unchangedDto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);
			expect(unchangedDto.attachments).toEqual([existingAttachment]);
			expect(unchangedDto.fieldValues).toEqual([existingFieldValue]);
			// Attachments field absent -- no promote/delete call at all (design.md spec:
			// "An absent attachments field leaves existing files untouched").
			expect(harness.attachmentStoragePort.deleteCalls).toEqual([]);

			const newAttachment: HazardousEventAttachmentInput = {
				kind: "link",
				id: "attachment-2",
				title: "New",
				tag: null,
				url: "https://example.com/new",
			};
			const newFieldValue = {
				hazardTypeFieldDefinitionId: "field-2",
				value: "new value",
			};
			const replacedDto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					attachments: [newAttachment],
					fieldValues: [newFieldValue],
				}),
			);
			expect(replacedDto.attachments).toEqual([
				{
					id: "attachment-2",
					title: "New",
					type: "Link",
					url: "https://example.com/new",
					tag: null,
					fileKey: null,
					fileName: null,
					fileType: null,
					fileSize: null,
				},
			]);
			expect(replacedDto.fieldValues).toEqual([newFieldValue]);
			// The old File-type attachment is gone from the new collection -- its on-disk file must
			// be deleted (spec: "Removing a File-type attachment deletes its on-disk file").
			expect(harness.attachmentStoragePort.deleteCalls).toEqual([
				{
					descriptor: {
						tenantId: "tenant-1",
						ownerType: "hazardous-event",
						ownerId: "event-A",
					},
					fileKey: "key-1",
				},
			]);
		});

		// Gate 8 finding / Decision 7 addendum: a delete() failure on one removed attachment must
		// not roll back the row write that already committed the other removals -- it's logged, not thrown, and every other fileKey is still attempted.
		it("still commits the row write when one of several removed File-type attachments fails to delete, logging the failure instead of propagating it", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({
						attachments: [
							{
								id: "attachment-1",
								title: "First",
								type: "File",
								url: null,
								tag: null,
								fileKey: "key-1",
								fileName: "file-1.pdf",
								fileType: "application/pdf",
								fileSize: 100,
							},
							{
								id: "attachment-2",
								title: "Second",
								type: "File",
								url: null,
								tag: null,
								fileKey: "key-2",
								fileName: "file-2.pdf",
								fileType: "application/pdf",
								fileSize: 200,
							},
						],
					}),
				],
			});
			harness.attachmentStoragePort.deleteFailuresByFileKey.set(
				"key-1",
				Object.assign(new Error("EPERM: locked"), { code: "EPERM" }),
			);

			const result = await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1", attachments: [] }),
			);

			// Row write committed despite the mid-loop failure.
			expect(result.attachments).toEqual([]);
			// Both removed attachments' deletes were attempted, not just the one before the failure.
			expect(
				harness.attachmentStoragePort.deleteCalls.map((c) => c.fileKey).sort(),
			).toEqual(["key-1", "key-2"]);
			// The failure was logged, not thrown back out of execute().
			expect(harness.logger.error).toHaveBeenCalledWith(
				expect.objectContaining({
					msg: "hazardous_event_attachment.delete_failed",
					fileKey: "key-1",
				}),
			);
		});

		it("re-validates a carried-over collection id and throws if it is no longer valid", async () => {
			const harness = createHarness({
				validHazardDriverIds: new Set(),
				validCustomFieldDefinitionIds: new Set(["custom-a"]),
			});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						description: "Updated",
					}),
				),
			).rejects.toThrow(/hazardDriverId driver-a/);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("re-validates a carried-over customFieldValues definition id and throws if it is no longer valid", async () => {
			const harness = createHarness({
				validHazardDriverIds: new Set(["driver-a"]),
				validCustomFieldDefinitionIds: new Set(),
			});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						description: "Updated",
					}),
				),
			).rejects.toThrow(/hazardTypeCustomFieldDefinitionId custom-a/);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("surfaces HazardousEvent.create()'s ValidationError for a non-array hazardDriverIds, querying taxonomy with an empty id list", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				hazardDriverIds: "not-an-array",
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.taxonomyRepository.findValidHazardDriverIdsCalls).toEqual([
				{ ids: [], tenantId: "tenant-1" },
			]);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("surfaces HazardousEvent.create()'s ValidationError for a non-array customFieldValues, querying taxonomy with an empty id list", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				customFieldValues: "not-an-array",
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(
				harness.taxonomyRepository.findValidCustomFieldDefinitionIdsCalls,
			).toEqual([{ ids: [], tenantId: "tenant-1" }]);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("strips a non-string element from hazardDriverIds before querying the taxonomy repository, surfacing HazardousEvent.create()'s own ValidationError for the raw array", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				hazardDriverIds: ["driver-a", 42],
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.taxonomyRepository.findValidHazardDriverIdsCalls).toEqual([
				{ ids: ["driver-a"], tenantId: "tenant-1" },
			]);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("surfaces HazardousEvent.create()'s ValidationError for a null element in customFieldValues", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				customFieldValues: [null],
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				ValidationError,
			);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("strips a non-object element from customFieldValues before querying the taxonomy repository, surfacing HazardousEvent.create()'s own ValidationError for the raw array", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				customFieldValues: [
					{ hazardTypeCustomFieldDefinitionId: "custom-a", value: "orig" },
					undefined,
				],
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError(
					"customFieldValues must not contain a null, undefined, or non-object element",
				),
			);
			expect(
				harness.taxonomyRepository.findValidCustomFieldDefinitionIdsCalls,
			).toEqual([{ ids: ["custom-a"], tenantId: "tenant-1" }]);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("re-validates startDate/endDate ordering against the merged values", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({ startDate: "2026-01-01", endDate: "2026-06" }),
				],
			});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						startDate: "2026-07-01",
					}),
				),
			).rejects.toThrow(ValidationError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("replaces every present field with the command's value", async () => {
			const harness = createHarness({
				validHazardDriverIds: new Set(["driver-z"]),
				validCustomFieldDefinitionIds: new Set(["custom-z"]),
			});

			const dto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					specificHazardId: "hazard-2",
					startDate: "2026-03-01",
					endDate: "2026-03-10",
					nationalSpecification: "new national spec",
					description: "new description",
					chainsExplanation: "new chains",
					magnitude: "7.0",
					recordOriginator: "new originator",
					dataSource: "new source",
					hazardousEventStatus: "ongoing",
					specificHazardLocalName: "new local",
					specificHazardNationalName: "new national",
					hazardDriverIds: ["driver-z"],
					attachments: [],
					fieldValues: [],
					customFieldValues: [
						{ hazardTypeCustomFieldDefinitionId: "custom-z", value: "new" },
					],
				}),
			);

			expect(dto.specificHazardId).toBe("hazard-2");
			expect(dto.startDate).toBe("2026-03-01");
			expect(dto.endDate).toBe("2026-03-10");
			expect(dto.nationalSpecification).toBe("new national spec");
			expect(dto.description).toBe("new description");
			expect(dto.chainsExplanation).toBe("new chains");
			expect(dto.magnitude).toBe("7.0");
			expect(dto.recordOriginator).toBe("new originator");
			expect(dto.dataSource).toBe("new source");
			expect(dto.hazardousEventStatus).toBe("ongoing");
			expect(dto.specificHazardLocalName).toBe("new local");
			expect(dto.specificHazardNationalName).toBe("new national");
			expect(dto.hazardDriverIds).toEqual(["driver-z"]);
			expect(dto.customFieldValues).toEqual([
				{ hazardTypeCustomFieldDefinitionId: "custom-z", value: "new" },
			]);
		});

		it("leaves every field at its existing value when only id/tenantId/actingUserId are present", async () => {
			const harness = createHarness();

			const dto = await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1" }),
			);

			expect(dto.specificHazardId).toBe("hazard-1");
			expect(dto.startDate).toBe("2026-01-01");
			expect(dto.endDate).toBe("");
			expect(dto.nationalSpecification).toBe("national spec");
			expect(dto.description).toBe("Original");
			expect(dto.chainsExplanation).toBe("chains");
			expect(dto.magnitude).toBe("5.2");
			expect(dto.recordOriginator).toBe("originator");
			expect(dto.dataSource).toBe("source");
			expect(dto.hazardousEventStatus).toBeNull();
			expect(dto.specificHazardLocalName).toBe("Local name");
			expect(dto.specificHazardNationalName).toBeNull();
			expect(dto.hazardDriverIds).toEqual(["driver-a"]);
			expect(dto.customFieldValues).toEqual([
				{ hazardTypeCustomFieldDefinitionId: "custom-a", value: "orig" },
			]);
			expect(dto.apiImportId).toBeNull();
			expect(dto.createdByUserId).toBe("user-1");
			expect(dto.submittedByUserId).toBeNull();
			expect(dto.submittedAt).toBeNull();
			expect(dto.createdAt).toBe("2026-01-01T00:00:00.000Z");
		});

		it("always sets updatedByUserId to actingUserId and updatedAt to the current time, regardless of which other fields change", async () => {
			const harness = createHarness();

			const dto = await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1" }),
			);

			expect(dto.updatedByUserId).toBe("user-2");
			expect(dto.updatedAt).toBe("2026-02-01T10:00:00.000Z");
		});

		it("sets hazardousEventStatus and specificHazardNationalName to null on an explicit null", async () => {
			const harness = createHarness({
				seedEvents: [makeEvent({ hazardousEventStatus: "ongoing" })],
			});

			const dto = await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					hazardousEventStatus: null,
					specificHazardNationalName: null,
				}),
			);

			expect(dto.hazardousEventStatus).toBeNull();
			expect(dto.specificHazardNationalName).toBeNull();
		});
	});

	it("throws NotFoundError with zero writes when command.id does not exist under command.tenantId", async () => {
		const harness = createHarness();

		await expect(
			harness.useCase.execute(
				makeCommand({ id: "missing-event", tenantId: "tenant-1" }),
			),
		).rejects.toThrow(NotFoundError);
		expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
		expect(
			harness.taxonomyRepository.findValidHazardDriverIdsCalls,
		).toHaveLength(0);
		expect(harness.logger.info).not.toHaveBeenCalled();
	});

	it("throws NotFoundError with zero writes for a cross-tenant command.id", async () => {
		const harness = createHarness();

		await expect(
			harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-2" }),
			),
		).rejects.toThrow(NotFoundError);
		expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
		expect(harness.logger.info).not.toHaveBeenCalled();
	});

	it("updates successfully with workflowStatus null when no WorkflowInstance exists for the existing event (DEF-031)", async () => {
		const harness = createHarness({ seedWorkflows: [] });

		const dto = await harness.useCase.execute(
			makeCommand({
				id: "event-A",
				tenantId: "tenant-1",
				description: "Updated",
			}),
		);

		expect(dto.workflowStatus).toBeNull();
		expect(dto.description).toBe("Updated");
		expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
	});

	it("logs workflowStatusMissing true on success when no WorkflowInstance exists (DEF-031)", async () => {
		const harness = createHarness({ seedWorkflows: [] });

		await harness.useCase.execute(
			makeCommand({ id: "event-A", tenantId: "tenant-1" }),
		);

		expect(harness.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({
				msg: "hazardous_event.updated",
				workflowStatusMissing: true,
			}),
		);
	});

	it("does not log workflowStatusMissing when a WorkflowInstance exists", async () => {
		const harness = createHarness();

		await harness.useCase.execute(
			makeCommand({ id: "event-A", tenantId: "tenant-1" }),
		);

		expect(harness.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({ msg: "hazardous_event.updated" }),
		);
		expect(harness.logger.info).not.toHaveBeenCalledWith(
			expect.objectContaining({
				msg: "hazardous_event.updated",
				workflowStatusMissing: true,
			}),
		);
	});

	// Parameterized per field (matches DeleteHazardousEvent.test.ts); pins the exact message,
	// not just the class, so a mutant swapping the field-name argument still fails.
	it.each([
		["id", { id: 12345, tenantId: "tenant-1" }],
		["tenantId", { id: "event-A", tenantId: 12345 }],
		[
			"actingUserId",
			{ id: "event-A", tenantId: "tenant-1", actingUserId: 12345 },
		],
	])(
		"throws ValidationError for a non-string %s, with zero writes",
		async (fieldName, overrides) => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				...overrides,
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError(`${fieldName} must not be empty`),
			);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		},
	);

	it.each([
		["id", { id: "", tenantId: "tenant-1" }],
		["tenantId", { id: "event-A", tenantId: "" }],
		["actingUserId", { id: "event-A", tenantId: "tenant-1", actingUserId: "" }],
	])(
		"throws ValidationError for an empty-string %s, with zero writes",
		async (fieldName, overrides) => {
			const harness = createHarness();
			const command = makeCommand(overrides);

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError(`${fieldName} must not be empty`),
			);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.hazardousEventRepository.findByIdCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		},
	);

	it("rejects a runtime-bypassing null on a non-nullable field, with zero writes", async () => {
		const harness = createHarness();
		const command = {
			...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
			startDate: null,
		} as unknown as UpdateHazardousEventCommand;

		await expect(harness.useCase.execute(command)).rejects.toThrow(
			ValidationError,
		);
		expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
		expect(harness.logger.info).not.toHaveBeenCalled();
	});

	it("propagates a generic Error from the HazardousEvent update, with no causal-chain write", async () => {
		const harness = createHarness();
		harness.hazardousEventRepository.update = async () => {
			throw new Error("boom-hazardous-event-save");
		};

		await expect(
			harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1", causeId: null }),
			),
		).rejects.toThrow("boom-hazardous-event-save");
		expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(0);
		expect(harness.logger.info).not.toHaveBeenCalled();
	});

	describe("a changed causal link", () => {
		function harnessWithCause(
			overrides: Partial<HarnessOptions> = {},
		): ReturnType<typeof createHarness> {
			return createHarness({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2025-12-01" }),
				],
				seedWorkflows: [makeWorkflow("event-A"), makeWorkflow("cause-1")],
				...overrides,
			});
		}

		it("rejects a non-existent causeId, with zero writes", async () => {
			const harness = harnessWithCause();

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "missing-cause",
					}),
				),
			).rejects.toThrow(NotFoundError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(
				harness.causalChainRepository.findReachableEdgesFromCalls,
			).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("rejects a causeId belonging to a different tenant, with zero writes", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({
						id: "cause-2",
						tenantId: "tenant-2",
						startDate: "2025-01-01",
					}),
				],
				seedWorkflows: [makeWorkflow("event-A")],
			});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-2",
					}),
				),
			).rejects.toThrow(NotFoundError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("rejects a causeId that would close a cycle, with zero writes", async () => {
			const harness = harnessWithCause();
			harness.causalChainRepository.findReachableEdgesFromBehavior = (
				nodeId,
			) => [{ causeId: nodeId, effectId: "cause-1" }];

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-1",
					}),
				),
			).rejects.toThrow(ConflictError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("propagates a generic Error from findReachableEdgesFrom rejecting, with zero writes", async () => {
			const harness = harnessWithCause();
			harness.causalChainRepository.findReachableEdgesFromBehavior = new Error(
				"boom-find-reachable",
			);

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-1",
					}),
				),
			).rejects.toThrow("boom-find-reachable");
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("rejects a causeId whose startDate is later than the updated event's own startDate", async () => {
			const harness = harnessWithCause({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2026-06-01" }),
				],
			});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-1",
					}),
				),
			).rejects.toThrow(ConflictError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("re-checks the cycle/temporal rules against the merged startDate when both startDate and causeId change together", async () => {
			const harness = harnessWithCause({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2020-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2026-06-01" }),
				],
			});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						startDate: "2026-12-01",
						causeId: "cause-1",
					}),
				),
			).resolves.toBeDefined();
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				1,
			);
		});

		it("accepts a causeId whose startDate equals the updated event's own startDate", async () => {
			const harness = harnessWithCause({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2026-01-01" }),
				],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-1",
				}),
			);

			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				1,
			);
		});

		it("defaults a null causalityExplanation when omitted from the command", async () => {
			const harness = harnessWithCause();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-1",
				}),
			);

			expect(
				harness.causalChainRepository.replaceCauseEdgeCalls[0].newCause
					?.causalityExplanation,
			).toBeNull();
		});

		it("persists a given causalityExplanation on the new edge", async () => {
			const harness = harnessWithCause();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-1",
					causalityExplanation: "upstream flooding",
				}),
			);

			expect(
				harness.causalChainRepository.replaceCauseEdgeCalls[0].newCause
					?.causalityExplanation,
			).toBe("upstream flooding");
		});

		it("does not block on the temporal check when either startDate is malformed", async () => {
			const harness = harnessWithCause({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2020-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2026-9-1" }),
				],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-1",
				}),
			);

			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				1,
			);
		});

		it("rejects a self-cause (causeId equal to the event's own id)", async () => {
			const harness = harnessWithCause();

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "event-A",
					}),
				),
			).rejects.toThrow(ConflictError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("does not re-trigger the cycle or temporal check, and does not alter the existing link, when startDate changes but causeId is omitted", async () => {
			const harness = harnessWithCause({
				seedCausalEdges: [{ causeId: "cause-1", effectId: "event-A" }],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					startDate: "2027-01-01",
				}),
			);

			expect(
				harness.causalChainRepository.findReachableEdgesFromCalls,
			).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.causalChainRepository.all()).toEqual([
				{ causeId: "cause-1", effectId: "event-A" },
			]);
		});
	});

	describe("causeId tri-state", () => {
		it("performs no causal-chain read or write when causeId is absent, leaving the existing link untouched", async () => {
			const harness = createHarness({
				seedCausalEdges: [{ causeId: "cause-1", effectId: "event-A" }],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(
				harness.causalChainRepository.findReachableEdgesFromCalls,
			).toHaveLength(0);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				0,
			);
			expect(harness.causalChainRepository.all()).toEqual([
				{ causeId: "cause-1", effectId: "event-A" },
			]);
		});

		it("clears an existing causal link with no replacement on an explicit null", async () => {
			const harness = createHarness({
				seedCausalEdges: [{ causeId: "cause-1", effectId: "event-A" }],
			});

			await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1", causeId: null }),
			);

			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toEqual([
				{ effectId: "event-A", newCause: null, tx: fakeTx },
			]);
			expect(harness.causalChainRepository.all()).toEqual([]);
		});

		it("clears an existing causal link identically on an empty string", async () => {
			const harness = createHarness({
				seedCausalEdges: [{ causeId: "cause-1", effectId: "event-A" }],
			});

			await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1", causeId: "" }),
			);

			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toEqual([
				{ effectId: "event-A", newCause: null, tx: fakeTx },
			]);
			expect(harness.causalChainRepository.all()).toEqual([]);
		});

		it("replaces an existing causal link with a new one, keyed on the fetched cause entity's own id", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-2", startDate: "2025-01-01" }),
				],
				seedWorkflows: [makeWorkflow("event-A"), makeWorkflow("cause-2")],
				seedCausalEdges: [{ causeId: "cause-1", effectId: "event-A" }],
			});
			const canonicalCause = makeEvent({
				id: "cause-2-canonical",
				startDate: "2025-01-01",
			});
			const realFindById = harness.hazardousEventRepository.findById.bind(
				harness.hazardousEventRepository,
			);
			harness.hazardousEventRepository.findById = async (id, tenantId) =>
				id === "cause-2" ? canonicalCause : realFindById(id, tenantId);

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-2",
				}),
			);

			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toEqual([
				{
					effectId: "event-A",
					newCause: {
						causeId: "cause-2-canonical",
						causalityExplanation: null,
					},
					tx: fakeTx,
				},
			]);
			expect(harness.causalChainRepository.all()).toEqual([
				{ causeId: "cause-2-canonical", effectId: "event-A" },
			]);
		});

		// Folded from the former two-step ("delete then save") shape: replaceCauseEdge's atomicity means there's no longer an observable "prior edge already deleted, then a separate save fails" intermediate state above the port (design.md Decision 4, point 4). The real adapter now rolls the HazardousEvent update back too (DEF-026) -- a fake transactionRunner has no rollback semantics, so this only checks call counts, not persisted state.
		it("propagates a generic Error from replaceCauseEdge, after the HazardousEvent update call was made", async () => {
			const harness = createHarness();
			harness.causalChainRepository.replaceCauseEdge = async () => {
				throw new Error("boom-replace-cause-edge");
			};

			await expect(
				harness.useCase.execute(
					makeCommand({ id: "event-A", tenantId: "tenant-1", causeId: null }),
				),
			).rejects.toThrow("boom-replace-cause-edge");
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
			// 2nd arg is the previously-read updatedAt (null, the seed's default), not fresh.
			expect(
				harness.hazardousEventRepository.updateCalls[0].expectedUpdatedAt,
			).toBeNull();
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("throws ValidationError when causeId is present but not a string", async () => {
			const harness = createHarness();
			const command = {
				...makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				causeId: 12345,
			} as unknown as UpdateHazardousEventCommand;

			await expect(harness.useCase.execute(command)).rejects.toThrow(
				new ValidationError("causeId must be a string or null when present"),
			);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(0);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});
	});

	describe("transaction wrapping (design.md Decision 1 — ITransactionRunner)", () => {
		it("calls transactionRunner.run exactly once, passing the same tx to update, replaceCauseEdge, and the delegated spatialObservation call", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2025-01-01" }),
				],
				seedWorkflows: [makeWorkflow("event-A"), makeWorkflow("cause-1")],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-1",
					spatialObservation: { geometries: [], divisionIds: [] },
				}),
			);

			expect(harness.transactionRunner.runCalls).toBe(1);
			expect(harness.hazardousEventRepository.updateCalls[0].tx).toBe(fakeTx);
			expect(harness.causalChainRepository.replaceCauseEdgeCalls[0].tx).toBe(
				fakeTx,
			);
			expect(harness.recordSpatialObservationUseCase.executeCalls[0].tx).toBe(
				fakeTx,
			);
		});

		it("a rejection from the delegated spatialObservation call propagates from execute() unmodified", async () => {
			const harness = createHarness();
			const thrown = new ConflictError("duplicate observationTime", {});
			harness.recordSpatialObservationUseCase.executeBehavior = thrown;

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						spatialObservation: { geometries: [], divisionIds: [] },
					}),
				),
			).rejects.toBe(thrown);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("emits the structured log only after run() resolves, not as the last operation inside the transaction callback", async () => {
			const harness = createHarness();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(harness.callLog).toEqual([
				"hipCrosswalkPort.resolve",
				"hazardousEvent.update",
				"auditLogPort.record",
				"hipCrosswalkPort.stamp",
				"transactionRunner.run.resolving",
				"logger.info",
			]);
		});
	});

	describe("a bundled spatial reading", () => {
		it("delegates to the collaborator with tenantId/hazardousEventId from the command, overriding any value planted in spatialObservation", async () => {
			const harness = createHarness();
			const observationTime = new Date("2026-03-01T00:00:00.000Z");
			const command = {
				...makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					spatialObservation: {
						observationTime,
						geometries: [{ type: "Point" }],
						divisionIds: ["division-1"],
						note: "a note",
						confirmReplace: true,
					},
				}),
				spatialObservation: {
					tenantId: "attacker-tenant",
					hazardousEventId: "attacker-event",
					observationTime,
					geometries: [{ type: "Point" }],
					divisionIds: ["division-1"],
					note: "a note",
					confirmReplace: true,
				},
			} as unknown as UpdateHazardousEventCommand;

			await harness.useCase.execute(command);

			expect(harness.recordSpatialObservationUseCase.executeCalls).toHaveLength(
				1,
			);
			const [call] = harness.recordSpatialObservationUseCase.executeCalls;
			expect(call.tenantId).toBe("tenant-1");
			expect(call.hazardousEventId).toBe("event-A");
			expect(call.observationTime).toBe(observationTime);
			expect(call.geometries).toEqual([{ type: "Point" }]);
			expect(call.divisionIds).toEqual(["division-1"]);
			expect(call.note).toBe("a note");
			expect(call.confirmReplace).toBe(true);
		});

		it("makes no call to the collaborator when spatialObservation is absent", async () => {
			const harness = createHarness();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(harness.recordSpatialObservationUseCase.executeCalls).toHaveLength(
				0,
			);
		});

		// The real adapter rolls back the field/causal-link changes too (DEF-026); the fake has
		// no rollback semantics, so this only checks call counts/order (Task 7.7's PGlite test proves the real rollback).
		it("propagates a ConflictError from the delegated call, after the HazardousEvent update and causal-link calls were made", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-1", startDate: "2025-01-01" }),
				],
				seedWorkflows: [makeWorkflow("event-A"), makeWorkflow("cause-1")],
			});
			harness.recordSpatialObservationUseCase.executeBehavior =
				new ConflictError("duplicate observationTime", {});

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-1",
						spatialObservation: { geometries: [], divisionIds: [] },
					}),
				),
			).rejects.toThrow(ConflictError);
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
			expect(
				harness.hazardousEventRepository.updateCalls[0].expectedUpdatedAt,
			).toBeNull();
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				1,
			);
			expect(harness.callLog).toEqual([
				"hipCrosswalkPort.resolve",
				"hazardousEvent.update",
				"auditLogPort.record",
				"hipCrosswalkPort.stamp",
				"spatialObservation.execute",
			]);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});
	});

	describe("concurrent callers racing to set each other's causeId", () => {
		function seedRacingEvents(): HarnessOptions {
			return {
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "event-B", startDate: "2026-01-01" }),
				],
				seedWorkflows: [makeWorkflow("event-A"), makeWorkflow("event-B")],
			};
		}

		it("lets each call's cycle check evaluate correctly against its own stale snapshot, jointly writing a cycle", async () => {
			const harness = createHarness(seedRacingEvents());
			harness.causalChainRepository.concurrentBarrierSize = 2;

			const results = await Promise.allSettled([
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "event-B",
					}),
				),
				harness.useCase.execute(
					makeCommand({
						id: "event-B",
						tenantId: "tenant-1",
						causeId: "event-A",
					}),
				),
			]);

			expect(results[0].status).toBe("fulfilled");
			expect(results[1].status).toBe("fulfilled");
			const finalEdges = harness.causalChainRepository.all();
			expect(finalEdges).toContainEqual({
				causeId: "event-B",
				effectId: "event-A",
			});
			expect(finalEdges).toContainEqual({
				causeId: "event-A",
				effectId: "event-B",
			});
		});

		it("control: run the same two updates sequentially, and the second rejects with ConflictError", async () => {
			const harness = createHarness(seedRacingEvents());

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "event-B",
				}),
			);

			await expect(
				harness.useCase.execute(
					makeCommand({
						id: "event-B",
						tenantId: "tenant-1",
						causeId: "event-A",
					}),
				),
			).rejects.toThrow(ConflictError);
			// Exactly once: the first call succeeded and logged; the rejected second call must not add a log.
			expect(harness.logger.info).toHaveBeenCalledTimes(1);
		});

		// Pre-DEF-037 this test proved the lost-update bug; pins the now-corrected behavior.
		it("lets exactly one of two concurrent calls racing to set the same effect's causeId win; the loser rejects with ConcurrentModificationError before reaching replaceCauseEdge", async () => {
			const harness = createHarness({
				seedEvents: [
					makeEvent({ id: "event-A", startDate: "2026-01-01" }),
					makeEvent({ id: "cause-X", startDate: "2025-01-01" }),
					makeEvent({ id: "cause-Y", startDate: "2025-06-01" }),
				],
				seedWorkflows: [
					makeWorkflow("event-A"),
					makeWorkflow("cause-X"),
					makeWorkflow("cause-Y"),
				],
			});

			const results = await Promise.allSettled([
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-X",
					}),
				),
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						causeId: "cause-Y",
					}),
				),
			]);

			const fulfilled = results.filter((r) => r.status === "fulfilled");
			const rejected = results.filter((r) => r.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
				ConcurrentModificationError,
			);
			// Only the winner's causal-edge write happens -- the loser's update() throws first.
			expect(harness.causalChainRepository.replaceCauseEdgeCalls).toHaveLength(
				1,
			);
			const finalEdgesForEffect = harness.causalChainRepository
				.all()
				.filter((edge) => edge.effectId === "event-A");
			expect(finalEdgesForEffect).toHaveLength(1);
			expect(["cause-X", "cause-Y"]).toContain(finalEdgesForEffect[0].causeId);
		});
	});

	it("returns a HazardousEventDto reflecting the merged, persisted state and the existing, unmodified workflowStatus", async () => {
		const harness = createHarness({
			seedWorkflows: [
				WorkflowInstance.create({
					id: "workflow-event-A",
					entityId: "event-A",
					entityType: "HE",
					status: "REVISION_REQUESTED",
					submittedByUserId: "user-1",
					submittedAt: new Date("2026-01-02T00:00:00.000Z"),
					validatedByUserId: null,
					validatedAt: null,
					approvedByUserId: null,
					approvedAt: null,
					publishedByUserId: null,
					publishedAt: null,
					createdAt: new Date("2026-01-01T00:00:00.000Z"),
					updatedAt: new Date("2026-01-01T00:00:00.000Z"),
				}),
			],
		});

		const dto = await harness.useCase.execute(
			makeCommand({
				id: "event-A",
				tenantId: "tenant-1",
				description: "Updated",
			}),
		);

		expect(dto.description).toBe("Updated");
		expect(dto.workflowStatus).toBe("REVISION_REQUESTED");
	});

	it("reads the WorkflowInstance by entityType HE", async () => {
		const harness = createHarness();

		await harness.useCase.execute(
			makeCommand({ id: "event-A", tenantId: "tenant-1" }),
		);

		expect(harness.workflowRepository.findByEntityCalls).toEqual([
			{ entityId: "event-A", entityType: "HE" },
			{ entityId: "event-A", entityType: "HE", tx: fakeTx },
		]);
	});

	it("logs hazardous_event.updated exactly once on success, with the exact expected payload", async () => {
		const harness = createHarness();

		await harness.useCase.execute(
			makeCommand({
				id: "event-A",
				tenantId: "tenant-1",
				description: "Updated",
			}),
		);

		expect(harness.logger.info).toHaveBeenCalledTimes(1);
		expect(harness.logger.info).toHaveBeenCalledWith({
			msg: "hazardous_event.updated",
			hazardousEventId: "event-A",
			tenantId: "tenant-1",
			causeAction: "unchanged",
			spatialObservationIncluded: false,
		});
	});

	it("logs spatialObservationIncluded: true when a spatialObservation is bundled", async () => {
		const harness = createHarness();

		await harness.useCase.execute(
			makeCommand({
				id: "event-A",
				tenantId: "tenant-1",
				spatialObservation: { geometries: [], divisionIds: [] },
			}),
		);

		expect(harness.logger.info).toHaveBeenCalledWith(
			expect.objectContaining({ spatialObservationIncluded: true }),
		);
	});

	// Migrated from RecordSpatialObservation.test.ts: that use case no longer logs its own success;
	// this use case, its only caller, does so itself after its own outer transaction resolves.
	describe("spatial_observation.recorded logging", () => {
		it("logs spatial_observation.recorded, after the transaction resolves, when a spatial observation is bundled", async () => {
			const harness = createHarness();
			const observationTime = new Date("2026-03-01T00:00:00.000Z");

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					spatialObservation: {
						observationTime,
						geometries: [],
						divisionIds: [],
					},
				}),
			);

			expect(harness.logger.info).toHaveBeenCalledWith({
				msg: "spatial_observation.recorded",
				hazardousEventId: "event-A",
				tenantId: "tenant-1",
				observationTime: observationTime.toISOString(),
			});
			// Both log calls must fire strictly after the transaction-resolving marker, never mid-transaction.
			const resolvingIndex = harness.callLog.indexOf(
				"transactionRunner.run.resolving",
			);
			const logIndices = harness.callLog.reduce<number[]>(
				(indices, entry, index) =>
					entry === "logger.info" ? [...indices, index] : indices,
				[],
			);
			expect(resolvingIndex).toBeGreaterThan(-1);
			expect(logIndices).toHaveLength(2);
			expect(logIndices.every((index) => index > resolvingIndex)).toBe(true);
		});

		it("does not log spatial_observation.recorded when no spatial observation is bundled", async () => {
			const harness = createHarness();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(harness.logger.info).not.toHaveBeenCalledWith(
				expect.objectContaining({ msg: "spatial_observation.recorded" }),
			);
		});
	});

	describe("optimistic locking", () => {
		// A hardcoded `null` 2nd argument would pass every other scenario here undetected.
		it("calls update() with the previously-read, non-null updatedAt, not a freshly-computed value", async () => {
			const seededUpdatedAt = new Date("2026-01-05T12:30:00.000Z");
			const harness = createHarness({
				seedEvents: [makeEvent({ id: "event-A", updatedAt: seededUpdatedAt })],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
				}),
			);

			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
			const { expectedUpdatedAt } =
				harness.hazardousEventRepository.updateCalls[0];
			expect(expectedUpdatedAt).not.toBeNull();
			expect(expectedUpdatedAt?.getTime()).toBe(seededUpdatedAt.getTime());
			// Distinct from the merged entity's own new ("now") updatedAt -- confirms it's the token.
			const mergedEntityUpdatedAt =
				harness.hazardousEventRepository.updateCalls[0].entity.updatedAt;
			expect(mergedEntityUpdatedAt?.getTime()).not.toBe(
				seededUpdatedAt.getTime(),
			);
		});

		it("propagates a ConcurrentModificationError from update() unmodified, with no retry", async () => {
			const harness = createHarness();
			const thrown = new ConcurrentModificationError(
				"HazardousEvent has been modified since it was read",
				{ id: "event-A", tenantId: "tenant-1" },
			);
			let updateCallCount = 0;
			harness.hazardousEventRepository.update = async () => {
				updateCallCount += 1;
				throw thrown;
			};

			// toBe (identity) -- toThrow(type) alone wouldn't catch a catch-and-rethrow-new.
			await expect(
				harness.useCase.execute(
					makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				),
			).rejects.toBe(thrown);
			expect(updateCallCount).toBe(1);
			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		it("lets exactly one of two concurrent execute() calls for the same event win, the other rejecting with ConcurrentModificationError", async () => {
			const harness = createHarness();

			const [first, second] = await Promise.allSettled([
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						description: "caller A",
					}),
				),
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						description: "caller B",
					}),
				),
			]);

			const outcomes = [first, second];
			const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
			const rejected = outcomes.filter((o) => o.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
				ConcurrentModificationError,
			);

			const persisted = await harness.hazardousEventRepository.findById(
				"event-A",
				"tenant-1",
			);
			const winnerDescription = (
				fulfilled[0] as PromiseFulfilledResult<{ description: string }>
			).value.description;
			expect(persisted.description).toBe(winnerDescription);
			expect(["caller A", "caller B"]).toContain(persisted.description);
		});
	});

	// design.md Decision 17 (task 9d): IHipCrosswalkPort composition -- resolve() with the
	// merged, final specificHazardId (command's new value when present, else the existing
	// event's own), before the transaction; stamp() inside it, immediately after update().
	describe("IHipCrosswalkPort composition (design.md Decision 17)", () => {
		it("re-stamps using the existing event's own specificHazardId when the command omits it", async () => {
			const harness = createHarness();

			await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1", description: "x" }),
			);

			expect(harness.hipCrosswalkPort.resolveCalls).toEqual(["hazard-1"]);
		});

		it("re-stamps using the command's new specificHazardId when provided", async () => {
			const harness = createHarness();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					specificHazardId: "hazard-2",
				}),
			);

			expect(harness.hipCrosswalkPort.resolveCalls).toEqual(["hazard-2"]);
		});

		it("stamp() writes an explicit null for a level the new crosswalk resolves to null, clearing any previously-stamped value rather than leaving it stale", async () => {
			const harness = createHarness();
			const partiallyNullIds: HipCrosswalkIds = {
				hipHazardId: "hip-hazard-2",
				hipClusterId: null,
				hipTypeId: "hip-type-2",
			};
			harness.hipCrosswalkPort.resolveResult = partiallyNullIds;

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					specificHazardId: "hazard-2",
				}),
			);

			expect(harness.hipCrosswalkPort.stampCalls).toEqual([
				{
					eventId: "event-A",
					tenantId: "tenant-1",
					ids: partiallyNullIds,
					tx: expect.anything(),
				},
			]);
		});

		// Same fake-level limitation as CreateHazardousEvent.test.ts's equivalent test (no rollback
		// semantics) -- the real rollback guarantee is proven against the real adapter (DEF-026 suite).
		it("propagates a rejection from stamp(), logging nothing", async () => {
			const harness = createHarness();
			const thrown = new Error("boom-stamp");
			harness.hipCrosswalkPort.stampBehavior = thrown;

			await expect(
				harness.useCase.execute(
					makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				),
			).rejects.toBe(thrown);

			expect(harness.logger.info).not.toHaveBeenCalled();
		});

		// Mandatory concurrent-callers scenario (design.md, under Decision 17's "Concurrency"
		// passage): stamp() is strictly placed
		// after update() succeeds, so the losing caller -- rejected by update()'s own optimistic
		// lock -- must never reach stamp() at all.
		it("never calls stamp() for the losing caller of two concurrent execute() calls on the same event", async () => {
			const harness = createHarness();

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						description: "caller A",
					}),
				),
				harness.useCase.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						description: "caller B",
					}),
				),
			]);

			const rejected = outcomes.filter((o) => o.status === "rejected");
			expect(rejected).toHaveLength(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
				ConcurrentModificationError,
			);
			expect(harness.hipCrosswalkPort.stampCalls).toHaveLength(1);
		});
	});

	// design.md Decision 6: record() runs inside the transaction, immediately after update() succeeds.
	describe("IAuditLogPort composition (design.md Decision 6)", () => {
		it("calls record() with the pre-update and post-update rows, the command's own actingUserId/tenantId, and the same tx", async () => {
			const harness = createHarness();

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					actingUserId: "user-9",
					description: "Updated description",
				}),
			);

			expect(harness.auditLogPort.recordCalls).toHaveLength(1);
			const [{ entry, tx }] = harness.auditLogPort.recordCalls;
			expect(entry).toMatchObject({
				tableName: "hazardous_event",
				recordId: "event-A",
				userId: "user-9",
				action: "Update hazardous event",
				countryAccountsId: "tenant-1",
			});
			expect((entry.oldValues as { description: string }).description).toBe(
				"Original",
			);
			expect((entry.newValues as { description: string }).description).toBe(
				"Updated description",
			);
			expect(tx).toBeDefined();
		});

		it("propagates a rejection from record(), logging nothing", async () => {
			const harness = createHarness();
			const thrown = new Error("boom-audit-record");
			harness.auditLogPort.recordBehavior = thrown;

			await expect(
				harness.useCase.execute(
					makeCommand({ id: "event-A", tenantId: "tenant-1" }),
				),
			).rejects.toBe(thrown);

			expect(harness.logger.info).not.toHaveBeenCalled();
		});
	});
});

describe("UpdateHazardousEventUseCase: caller version and attachment rules (6d-2)", () => {
	const seededUpdatedAt = new Date("2026-01-05T12:30:00.000Z");

	it("rejects with ConcurrentModificationError when the event changed since the caller's read", async () => {
		const harness = createHarness({
			seedEvents: [makeEvent({ id: "event-A", updatedAt: seededUpdatedAt })],
		});

		await expect(
			harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "Updated",
					expectedUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
				}),
			),
		).rejects.toBeInstanceOf(ConcurrentModificationError);
		expect(harness.hazardousEventRepository.updateCalls).toEqual([]);
	});

	it("rejects a caller's null version when the event has since been updated", async () => {
		const harness = createHarness({
			seedEvents: [makeEvent({ id: "event-A", updatedAt: seededUpdatedAt })],
		});

		await expect(
			harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					description: "U",
					expectedUpdatedAt: null,
				}),
			),
		).rejects.toBeInstanceOf(ConcurrentModificationError);
	});

	it("proceeds when the caller's version matches", async () => {
		const harness = createHarness({
			seedEvents: [makeEvent({ id: "event-A", updatedAt: seededUpdatedAt })],
		});

		await harness.useCase.execute(
			makeCommand({
				id: "event-A",
				tenantId: "tenant-1",
				description: "Updated",
				expectedUpdatedAt: new Date(seededUpdatedAt.getTime()),
			}),
		);

		expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
	});

	it.each([
		[
			"a data: link",
			{
				kind: "link" as const,
				id: "a",
				title: "L",
				tag: null,
				url: "data:text/html,x",
			},
		],
		[
			"a malformed tag",
			{
				kind: "link" as const,
				id: "a",
				title: "L",
				tag: [{ id: 1 }] as unknown as ReadonlyArray<{
					id: string;
					name: string;
				}>,
				url: "https://a.example",
			},
		],
	])(
		"rejects %s with a ValidationError on attachments before any write",
		async (_, attachment) => {
			const harness = createHarness({
				seedEvents: [makeEvent({ id: "event-A" })],
			});

			const error = await harness.useCase
				.execute(
					makeCommand({
						id: "event-A",
						tenantId: "tenant-1",
						attachments: [attachment],
					}),
				)
				.catch((err: unknown) => err);

			expect(error).toBeInstanceOf(ValidationError);
			expect((error as ValidationError).context).toMatchObject({
				field: "attachments",
			});
			expect(harness.hazardousEventRepository.updateCalls).toEqual([]);
		},
	);
});

describe("UpdateHazardousEventUseCase: workflow edit lock (6n)", () => {
	const command = makeCommand({
		id: "event-A",
		tenantId: "tenant-1",
		description: "Updated",
	});
	const newFile: HazardousEventAttachmentInput = {
		kind: "newFile",
		id: "attachment-new",
		title: "New file",
		tag: null,
		stagedFileName: "staged.pdf",
		contentType: "application/pdf",
	};
	const existingFile = {
		id: "attachment-old",
		title: "Old file",
		type: "File" as const,
		url: null,
		tag: null,
		fileKey: "old-key",
		fileName: "old.pdf",
		fileType: "application/pdf",
		fileSize: 1,
	};

	type Harness = ReturnType<typeof createHarness>;

	async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
		return promise.then(
			() => {
				throw new Error("expected the update to be refused");
			},
			(error: unknown) => error,
		);
	}

	function expectLockRefusal(error: unknown, workflowStatus: Status) {
		expect(error).toBeInstanceOf(AuthorizationError);
		expect((error as AuthorizationError).message).toBe(
			"Record cannot be edited in its current workflow status",
		);
		expect((error as AuthorizationError).context).toStrictEqual({
			reason: "EDIT_LOCKED",
			hazardousEventId: "event-A",
			workflowStatus,
		});
	}

	function expectNoSideEffects(harness: Harness) {
		expect(harness.hazardousEventRepository.updateCalls).toEqual([]);
		expect(harness.auditLogPort.recordCalls).toEqual([]);
		expect(harness.hipCrosswalkPort.stampCalls).toEqual([]);
		expect(harness.causalChainRepository.replaceCauseEdgeCalls).toEqual([]);
		expect(harness.recordSpatialObservationUseCase.executeCalls).toEqual([]);
		expect(harness.attachmentStoragePort.promoteCalls).toEqual([]);
		expect(harness.attachmentStoragePort.deleteCalls).toEqual([]);
		expect(harness.logger.info).not.toHaveBeenCalled();
	}

	describe.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"%s event",
		(status) => {
			it("is refused with no side effect, with no role anywhere in the call", async () => {
				const harness = createHarness({
					seedEvents: [
						makeEvent({ attachments: [existingFile] }),
						makeEvent({ id: "cause-X" }),
					],
					seedWorkflows: [makeWorkflowIn(status)],
				});

				const error = await rejectionOf(
					harness.useCase.execute({
						...command,
						attachments: [newFile],
						causeId: "cause-X",
						spatialObservation: { geometries: [], divisionIds: [] },
					}),
				);

				expectLockRefusal(error, status);
				expectNoSideEffects(harness);
				// Refused early: no field validation read and no transaction.
				expect(harness.transactionRunner.runCalls).toBe(0);
				expect(
					harness.taxonomyRepository.findValidHazardDriverIdsCalls,
				).toEqual([]);
				expect(
					harness.taxonomyRepository.findValidCustomFieldDefinitionIdsCalls,
				).toEqual([]);
				expect(harness.hipCrosswalkPort.resolveCalls).toEqual([]);
			});
		},
	);

	it("promotes no file for a PUBLISHED event when the command only adds a File attachment", async () => {
		const harness = createHarness({
			seedWorkflows: [makeWorkflowIn("PUBLISHED")],
		});

		await rejectionOf(
			harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					attachments: [newFile],
				}),
			),
		);

		expect(harness.attachmentStoragePort.promoteCalls).toEqual([]);
		expect(harness.attachmentStoragePort.deleteCalls).toEqual([]);
	});

	it("records neither a spatial reading nor a cause for a SUBMITTED event", async () => {
		const harness = createHarness({
			seedEvents: [makeEvent(), makeEvent({ id: "cause-X" })],
			seedWorkflows: [makeWorkflowIn("SUBMITTED")],
		});

		const error = await rejectionOf(
			harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					causeId: "cause-X",
					spatialObservation: { geometries: [], divisionIds: [] },
				}),
			),
		);

		expectLockRefusal(error, "SUBMITTED");
		expect(harness.causalChainRepository.replaceCauseEdgeCalls).toEqual([]);
		expect(harness.recordSpatialObservationUseCase.executeCalls).toEqual([]);
	});

	it("ignores a leftover actingUserRole on the caller's object (6n D21)", async () => {
		const harness = createHarness({ seedWorkflows: [makeWorkflowIn("DRAFT")] });
		const callerInput = { ...command, actingUserRole: "data-viewer" };

		await harness.useCase.execute(callerInput);

		const persisted = await harness.hazardousEventRepository.findById(
			"event-A",
			"tenant-1",
		);
		expect(persisted.description).toBe("Updated");
	});

	it("has no role in its command type (checked by tsc, 6n D21)", () => {
		expectTypeOf<UpdateHazardousEventCommand>().not.toHaveProperty(
			"actingUserRole",
		);
	});

	it.each(["DRAFT", "REVISION_REQUESTED", "REJECTED", null] as const)(
		"updates an event in %s as before",
		async (status) => {
			const harness = createHarness({
				seedWorkflows: status === null ? [] : [makeWorkflowIn(status)],
			});

			const result = await harness.useCase.execute(command);

			expect(result.workflowStatus).toBe(status);
			const persisted = await harness.hazardousEventRepository.findById(
				"event-A",
				"tenant-1",
			);
			expect(persisted.description).toBe("Updated");
		},
	);

	describe("precedence", () => {
		it("reports the lock, not a missing cause", async () => {
			const harness = createHarness({
				seedWorkflows: [makeWorkflowIn("SUBMITTED")],
			});

			const error = await rejectionOf(
				harness.useCase.execute({ ...command, causeId: "no-such-event" }),
			);

			expectLockRefusal(error, "SUBMITTED");
			expect(harness.taxonomyRepository.findValidHazardDriverIdsCalls).toEqual(
				[],
			);
			expect(harness.hipCrosswalkPort.resolveCalls).toEqual([]);
		});

		it("reports NotFoundError for another tenant's locked event", async () => {
			const harness = createHarness({
				seedWorkflows: [makeWorkflowIn("PUBLISHED")],
			});

			const error = await rejectionOf(
				harness.useCase.execute({ ...command, tenantId: "tenant-2" }),
			);

			expect(error).toBeInstanceOf(NotFoundError);
		});

		it.each([
			["an empty tenantId", { tenantId: "" }],
			["an empty id", { id: "" }],
			["an empty actingUserId", { actingUserId: "" }],
			[
				"a disallowed attachment",
				{
					attachments: [
						{
							kind: "link" as const,
							id: "a",
							title: "L",
							tag: null,
							url: "data:text/html,x",
						},
					],
				},
			],
		])("reports %s before the lock", async (_label, overrides) => {
			const harness = createHarness({
				seedWorkflows: [makeWorkflowIn("PUBLISHED")],
			});

			const error = await rejectionOf(
				harness.useCase.execute({ ...command, ...overrides }),
			);

			expect(error).toBeInstanceOf(ValidationError);
		});

		it.each([
			["a causal cycle", { causeId: "effect-X" }],
			["a cause starting after the effect", { causeId: "late-X" }],
			[
				"an invalid entity field",
				{ startDate: "2026-06-01", endDate: "2026-01-01" },
			],
		])("reports the lock, not %s", async (_label, overrides) => {
			const options = {
				seedEvents: [
					makeEvent(),
					makeEvent({ id: "effect-X" }),
					makeEvent({ id: "late-X", startDate: "2026-12-01" }),
				],
				seedCausalEdges: [{ causeId: "event-A", effectId: "effect-X" }],
			};
			const unlocked = createHarness(options);
			const locked = createHarness({
				...options,
				seedWorkflows: [makeWorkflowIn("SUBMITTED")],
			});

			// Proves the command is really invalid, so the lock is what outranks it.
			const invalid = await rejectionOf(
				unlocked.useCase.execute({ ...command, ...overrides }),
			);
			const error = await rejectionOf(
				locked.useCase.execute({ ...command, ...overrides }),
			);

			expect(invalid).not.toBeInstanceOf(AuthorizationError);
			expectLockRefusal(error, "SUBMITTED");
		});

		it("reports a stale expectedUpdatedAt before the lock", async () => {
			const harness = createHarness({
				seedWorkflows: [makeWorkflowIn("PUBLISHED")],
			});

			const error = await rejectionOf(
				harness.useCase.execute({
					...command,
					expectedUpdatedAt: new Date("2025-01-01T00:00:00.000Z"),
				}),
			);

			expect(error).toBeInstanceOf(ConcurrentModificationError);
		});
	});

	describe("status read inside the transaction", () => {
		it("refuses with nothing written when the status becomes locked before the in-transaction read", async () => {
			const harness = createHarness();
			harness.workflowRepository.findByEntitySequence = [
				makeWorkflowIn("DRAFT"),
				makeWorkflowIn("SUBMITTED"),
			];

			const error = await rejectionOf(
				harness.useCase.execute({
					...command,
					attachments: [newFile],
					spatialObservation: { geometries: [], divisionIds: [] },
				}),
			);

			expectLockRefusal(error, "SUBMITTED");
			expectNoSideEffects(harness);
			expect(harness.workflowRepository.findByEntityCalls).toHaveLength(2);
			expect(harness.workflowRepository.findByEntityCalls[1].tx).toBe(fakeTx);
		});

		it("commits when both reads see DRAFT", async () => {
			const harness = createHarness();
			harness.workflowRepository.findByEntitySequence = [
				makeWorkflowIn("DRAFT"),
				makeWorkflowIn("DRAFT"),
			];

			const result = await harness.useCase.execute(command);

			expect(result.workflowStatus).toBe("DRAFT");
			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
		});

		// Distinct unlocked statuses: two DRAFT reads could not tell which one was returned.
		it.each([
			["without", undefined],
			["with", {} as Tx],
		])(
			"returns the in-transaction status %s a caller tx",
			async (_label, tx) => {
				const harness = createHarness();
				harness.workflowRepository.findByEntitySequence = [
					makeWorkflowIn("DRAFT"),
					makeWorkflowIn("REVISION_REQUESTED"),
				];

				const result = await harness.useCase.execute({ ...command, tx });

				expect(result.workflowStatus).toBe("REVISION_REQUESTED");
				expect(harness.workflowRepository.findByEntityCalls[0].tx).toBe(tx);
			},
		);

		it("logs workflowStatusMissing from the in-transaction read", async () => {
			const created = createHarness();
			created.workflowRepository.findByEntitySequence = [
				null,
				makeWorkflowIn("DRAFT"),
			];
			const missing = createHarness();
			missing.workflowRepository.findByEntitySequence = [
				makeWorkflowIn("DRAFT"),
				null,
			];

			await created.useCase.execute(command);
			await missing.useCase.execute(command);

			expect(created.logger.info).toHaveBeenCalledWith(
				expect.not.objectContaining({ workflowStatusMissing: true }),
			);
			expect(missing.logger.info).toHaveBeenCalledWith(
				expect.objectContaining({ workflowStatusMissing: true }),
			);
		});

		it("refuses both of two concurrent updates of a PUBLISHED event, writing nothing", async () => {
			const harness = createHarness({
				seedWorkflows: [makeWorkflowIn("PUBLISHED")],
			});

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(command),
				harness.useCase.execute(command),
			]);

			for (const outcome of outcomes) {
				expect(outcome.status).toBe("rejected");
				expectLockRefusal(
					(outcome as PromiseRejectedResult).reason,
					"PUBLISHED",
				);
			}
			expectNoSideEffects(harness);
		});
	});

	describe("a corrupt workflow (6n D12)", () => {
		const cause = new ValidationError("SUBMITTED requires submittedAt");
		const corrupted = new WorkflowInstanceCorruptedError("event-A", "HE", {
			cause,
		});
		const bundled = {
			...command,
			attachments: [newFile],
			spatialObservation: { geometries: [], divisionIds: [] },
		};

		function expectNothingLogged(harness: Harness) {
			for (const level of ["debug", "info", "warn", "error"] as const) {
				expect(harness.logger[level]).not.toHaveBeenCalled();
			}
		}

		it.each([
			["the first read", [corrupted]],
			["the in-transaction read only", [makeWorkflowIn("DRAFT"), corrupted]],
		])(
			"refuses with no side effect and no log when %s is corrupt",
			async (_label, sequence) => {
				const harness = createHarness();
				harness.workflowRepository.findByEntitySequence = [...sequence];

				const error = await rejectionOf(harness.useCase.execute(bundled));

				expect(error).toBe(corrupted);
				expect((error as Error).cause).toBe(cause);
				expectNoSideEffects(harness);
				expectNothingLogged(harness);
				expect(harness.workflowRepository.findByEntityCalls).toHaveLength(
					sequence.length,
				);
			},
		);

		it("propagates a nested spatial refusal unchanged, unlogged", async () => {
			const harness = createHarness();
			harness.recordSpatialObservationUseCase.executeBehavior = corrupted;

			const error = await rejectionOf(
				harness.useCase.execute({ ...bundled, attachments: undefined }),
			);

			expect(error).toBe(corrupted);
			expect((error as Error).cause).toBe(cause);
			expectNothingLogged(harness);
		});

		it("reports NotFoundError for another tenant's event, with no workflow read", async () => {
			const harness = createHarness();
			harness.workflowRepository.findByEntitySequence = [corrupted];

			const error = await rejectionOf(
				harness.useCase.execute({ ...command, tenantId: "tenant-2" }),
			);

			expect(error).toBeInstanceOf(NotFoundError);
			expect(harness.workflowRepository.findByEntityCalls).toEqual([]);
		});

		it("reports the corruption, not a missing cause", async () => {
			const harness = createHarness();
			harness.workflowRepository.findByEntitySequence = [corrupted];

			const error = await rejectionOf(
				harness.useCase.execute({ ...command, causeId: "no-such-event" }),
			);

			expect(error).toBe(corrupted);
		});

		it("refuses both of two concurrent updates, writing nothing", async () => {
			const harness = createHarness();
			harness.workflowRepository.findByEntitySequence = [corrupted, corrupted];

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(command),
				harness.useCase.execute(command),
			]);

			expect(outcomes).toEqual([
				{ status: "rejected", reason: corrupted },
				{ status: "rejected", reason: corrupted },
			]);
			expectNoSideEffects(harness);
		});
	});
});

describe("UpdateHazardousEventUseCase: replaceAttachments option (#885/#886)", () => {
	it("passes { replaceAttachments: false } when command.attachments is omitted", async () => {
		const existing = makeEvent();
		const harness = createHarness({
			seedEvents: [existing],
			seedWorkflows: [makeWorkflow("event-A")],
		});

		await harness.useCase.execute(
			makeCommand({
				id: "event-A",
				tenantId: "tenant-1",
				description: "Updated description",
			}),
		);

		expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
		expect(harness.hazardousEventRepository.updateCalls[0].options).toEqual({
			replaceAttachments: false,
		});
	});

	it.each([
		{
			label: "empty array",
			attachments: [],
		},
		{
			label: "non-empty array",
			attachments: [
				{
					kind: "link" as const,
					id: "link-1",
					title: "Link",
					tag: null,
					url: "https://example.com",
				},
			],
		},
	])(
		"passes { replaceAttachments: true } when command.attachments is $label",
		async ({ attachments }) => {
			const existing = makeEvent();
			const harness = createHarness({
				seedEvents: [existing],
				seedWorkflows: [makeWorkflow("event-A")],
			});

			await harness.useCase.execute(
				makeCommand({
					id: "event-A",
					tenantId: "tenant-1",
					attachments,
				}),
			);

			expect(harness.hazardousEventRepository.updateCalls).toHaveLength(1);
			expect(harness.hazardousEventRepository.updateCalls[0].options).toEqual({
				replaceAttachments: true,
			});
		},
	);

	it("advances persisted updatedAt monotonically when existingEvent.updatedAt already equals wall-clock now", async () => {
		const sameMs = new Date("2026-02-01T10:00:00.000Z");
		vi.useFakeTimers();
		vi.setSystemTime(sameMs);
		try {
			const existing = makeEvent({ updatedAt: sameMs });
			const harness = createHarness({
				seedEvents: [existing],
				seedWorkflows: [makeWorkflow("event-A")],
			});

			const dto = await harness.useCase.execute(
				makeCommand({ id: "event-A", tenantId: "tenant-1" }),
			);

			expect(dto.updatedAt).toBe("2026-02-01T10:00:00.001Z");
		} finally {
			vi.useRealTimers();
		}
	});
});
