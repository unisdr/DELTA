import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
	HazardousEvent,
	type HazardousEventProps,
} from "../../domain/HazardousEvent";
import {
	AuthorizationError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import type { Tx } from "~/db.server";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import type {
	GetWorkflowInstanceByEntityQuery,
	GetWorkflowInstanceByEntityUseCase,
} from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import {
	WorkflowInstance,
	type Status,
} from "~/domains/validation-workflow/domain/WorkflowInstance";
import type { AuditLogEntry } from "~/domains/shared/audit-log/application/ports/IAuditLogPort";
import { getPinoLogger } from "~/infrastructure/logging/PinoLogger.server";
import type {
	HazardousEventAttachmentRecord,
	IHazardousEventAttachmentRepository,
} from "../ports/IHazardousEventAttachmentRepository";
import type { StoreAttachmentFileInput } from "../ports/IHazardousEventAttachmentStorageService";
import {
	AddHazardousEventAttachmentUseCase,
	type AddHazardousEventAttachmentCommand,
} from "./AddHazardousEventAttachment";

const VALID_TAG = { id: "sector-1", name: "Health" };

const eventProps: HazardousEventProps = {
	id: "he-1",
	tenantId: "tenant-1",
	specificHazardId: "hazard-1",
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
	createdByUserId: null,
	updatedByUserId: null,
	submittedByUserId: null,
	submittedAt: null,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	updatedAt: null,
	hazardDriverIds: [],
	attachments: [],
	fieldValues: [],
	customFieldValues: [],
};

function makeWorkflowIn(status: Status): WorkflowInstance {
	const at = new Date("2026-01-02T00:00:00.000Z");
	const submitted = status === "DRAFT" ? null : "user-1";
	const published = status === "PUBLISHED" ? "user-1" : null;
	return WorkflowInstance.create({
		id: "workflow-he-1",
		entityId: "he-1",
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

/** Returns `sequence` one per lookup, then `seeded` (default: no instance). */
class FakeWorkflowLookup implements Pick<
	GetWorkflowInstanceByEntityUseCase,
	"execute"
> {
	readonly calls: GetWorkflowInstanceByEntityQuery[] = [];
	sequence: (WorkflowInstance | Error | null)[] = [];

	constructor(private readonly seeded: WorkflowInstance | Error | null) {}

	async execute(
		query: GetWorkflowInstanceByEntityQuery,
	): Promise<WorkflowInstance | null> {
		this.calls.push(query);
		const queued = this.sequence.shift();
		const next = queued !== undefined ? queued : this.seeded;
		if (next instanceof Error) {
			throw next;
		}
		return next;
	}
}

function createHarness(workflow: WorkflowInstance | Error | null = null) {
	const callOrder: string[] = [];
	const fakeTx = { id: "fake-tx" } as unknown as Tx;
	let committedBumpCount = 0;
	let pendingBump = false;

	const findById = vi.fn(async (id: string, tenantId: string) => {
		if (id !== eventProps.id || tenantId !== eventProps.tenantId) {
			throw new NotFoundError("HazardousEvent", id);
		}
		return HazardousEvent.create(eventProps, new Set(), new Set());
	});
	const touchUpdatedAt = vi.fn(
		async (_id: string, _tenantId: string, _now: Date, _tx: Tx) => {
			callOrder.push("touchUpdatedAt");
			pendingBump = true;
		},
	);
	const transactionRunner: ITransactionRunner = {
		run: vi.fn(async (fn) => {
			pendingBump = false;
			try {
				const result = await fn(fakeTx);
				if (pendingBump) {
					committedBumpCount += 1;
					pendingBump = false;
				}
				return result;
			} catch (err) {
				pendingBump = false;
				throw err;
			}
		}),
	};
	const attachmentRepository = {
		insert: vi.fn(
			async (
				attachment: Omit<
					HazardousEventAttachmentRecord,
					"createdAt" | "updatedAt"
				>,
				_tx?: Tx,
			): Promise<HazardousEventAttachmentRecord> => {
				callOrder.push("insert");
				return {
					...attachment,
					createdAt: new Date("2026-01-03T00:00:00.000Z"),
					updatedAt: new Date("2026-01-03T00:00:00.000Z"),
				};
			},
		),
		findByHazardousEventId: vi.fn(async () => []),
		findById: vi.fn(async () => null),
		delete: vi.fn(async () => null),
	} satisfies IHazardousEventAttachmentRepository;
	const storageService = {
		// The real adapter also refuses a bad extension only here.
		storeAttachmentFile: vi.fn(async (input: StoreAttachmentFileInput) => {
			if (!input.originalName.endsWith(".pdf")) {
				throw new ValidationError("Invalid file type");
			}
			return {
				fileKey: "stored-key",
				fileName: input.originalName,
				fileType: input.mimeType,
				fileSize: input.buffer.length,
			};
		}),
		deleteAttachmentFile: vi.fn(async () => {}),
	};
	const taxonomyRepository = {
		findSectorsByIds: vi.fn(async (ids: readonly string[]) =>
			ids.includes(VALID_TAG.id)
				? new Map([[VALID_TAG.id, VALID_TAG]])
				: new Map<string, typeof VALID_TAG>(),
		),
	};
	const logger = { warn: vi.fn() };
	const auditLogPort = {
		record: vi.fn(async (_entry: AuditLogEntry, _tx?: Tx) => {}),
	};
	const workflowLookup = new FakeWorkflowLookup(workflow);
	const useCase = new AddHazardousEventAttachmentUseCase(
		logger,
		{ findById, touchUpdatedAt },
		attachmentRepository,
		workflowLookup,
		transactionRunner,
		storageService,
		taxonomyRepository,
		auditLogPort,
	);
	return {
		callOrder,
		fakeTx,
		getCommittedBumpCount: () => committedBumpCount,
		logger,
		findById,
		touchUpdatedAt,
		transactionRunner,
		attachmentRepository,
		storageService,
		taxonomyRepository,
		auditLogPort,
		workflowLookup,
		useCase,
	};
}

type Harness = ReturnType<typeof createHarness>;

const baseCommand = {
	tenantId: "tenant-1",
	hazardousEventId: "he-1",
	tagIds: [VALID_TAG.id],
	actingUserId: "user-1",
	auditAction: "API: Add attachment",
} satisfies AddHazardousEventAttachmentCommand;

const fileCommand: AddHazardousEventAttachmentCommand = {
	...baseCommand,
	file: {
		originalName: "report.pdf",
		mimeType: "application/pdf",
		buffer: Buffer.from("%PDF"),
	},
};

const linkCommand: AddHazardousEventAttachmentCommand = {
	...baseCommand,
	type: "Link",
	title: "Report",
	url: "https://example.org/report",
};

const KINDS = [
	["file", fileCommand],
	["link", linkCommand],
] as const;

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("expected the promise to reject");
}

function expectLockRefusal(error: unknown, workflowStatus: Status) {
	expect(error).toBeInstanceOf(AuthorizationError);
	expect((error as AuthorizationError).message).toBe(
		"Record cannot be edited in its current workflow status",
	);
	expect((error as AuthorizationError).context).toStrictEqual({
		reason: "EDIT_LOCKED",
		hazardousEventId: "he-1",
		workflowStatus,
	});
}

function expectNoWork(harness: Harness) {
	expect(harness.taxonomyRepository.findSectorsByIds).not.toHaveBeenCalled();
	expect(harness.storageService.storeAttachmentFile).not.toHaveBeenCalled();
	expect(harness.storageService.deleteAttachmentFile).not.toHaveBeenCalled();
	expect(harness.touchUpdatedAt).not.toHaveBeenCalled();
	expect(harness.attachmentRepository.insert).not.toHaveBeenCalled();
	expect(harness.auditLogPort.record).not.toHaveBeenCalled();
}

describe("AddHazardousEventAttachmentUseCase: workflow edit lock (6n D20)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	describe.each(KINDS)("a %s", (kind, command) => {
		it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
			"is refused for an event in %s, with no role and no other work",
			async (status) => {
				const harness = createHarness(makeWorkflowIn(status));

				const error = await captureRejection(harness.useCase.execute(command));

				expectLockRefusal(error, status);
				expectNoWork(harness);
			},
		);

		it.each(["DRAFT", "REVISION_REQUESTED", "REJECTED", null] as const)(
			"is stored, returned and audited for an event in %s as before",
			async (status) => {
				const harness = createHarness(status && makeWorkflowIn(status));

				const dto = await harness.useCase.execute(command);

				expect(dto).toMatchObject({
					hazardousEventId: "he-1",
					type: kind === "file" ? "File" : "Link",
					tag: [VALID_TAG],
					fileKey: kind === "file" ? "stored-key" : null,
					createdAt: "2026-01-03T00:00:00.000Z",
				});
				expect(harness.attachmentRepository.insert).toHaveBeenCalledTimes(1);
				expect(
					harness.storageService.storeAttachmentFile,
				).toHaveBeenCalledTimes(kind === "file" ? 1 : 0);
				expect(harness.auditLogPort.record.mock.calls).toEqual([
					[
						{
							tableName: "hazardous_event",
							recordId: "he-1",
							userId: "user-1",
							action: "API: Add attachment",
							oldValues: null,
							newValues: dto,
							countryAccountsId: "tenant-1",
						},
						harness.fakeTx,
					],
				]);
			},
		);
	});

	it("has no role in its command type (checked by tsc, 6n D21)", () => {
		expectTypeOf<AddHazardousEventAttachmentCommand>().not.toHaveProperty(
			"actingUserRole",
		);
	});

	describe("precedence", () => {
		it.each(["tenantId", "hazardousEventId"])(
			"reports an empty %s before the lock",
			async (field) => {
				const harness = createHarness(makeWorkflowIn("PUBLISHED"));

				const error = await captureRejection(
					harness.useCase.execute({ ...linkCommand, [field]: "" }),
				);

				expect(error).toBeInstanceOf(ValidationError);
				expect(harness.workflowLookup.calls).toEqual([]);
			},
		);

		it("reports NotFoundError for another tenant's locked event, with no workflow read", async () => {
			const harness = createHarness(makeWorkflowIn("PUBLISHED"));

			const error = await captureRejection(
				harness.useCase.execute({ ...linkCommand, tenantId: "tenant-2" }),
			);

			expect(error).toBeInstanceOf(NotFoundError);
			expect(harness.workflowLookup.calls).toEqual([]);
			expectNoWork(harness);
		});

		it.each<[string, AddHazardousEventAttachmentCommand]>([
			["an invalid tag", { ...linkCommand, tagIds: ["no-such-sector"] }],
			["an unsafe URL", { ...linkCommand, url: "javascript:alert(1)" }],
			[
				"a bad extension",
				{
					...fileCommand,
					file: {
						originalName: "run.exe",
						mimeType: "application/octet-stream",
						buffer: Buffer.from("MZ"),
					},
				},
			],
		])("reports the lock, not %s", async (_label, command) => {
			const harness = createHarness(makeWorkflowIn("SUBMITTED"));

			const error = await captureRejection(harness.useCase.execute(command));

			expectLockRefusal(error, "SUBMITTED");
			expectNoWork(harness);
		});
	});

	describe("status read", () => {
		it("looks the event up once", async () => {
			const harness = createHarness(makeWorkflowIn("DRAFT"));

			await harness.useCase.execute(linkCommand);

			expect(harness.workflowLookup.calls).toEqual([
				{ entityId: "he-1", entityType: "HE" },
			]);
		});

		it("stores when the read precedes the transition, and does nothing once a read sees it", async () => {
			const harness = createHarness();
			harness.workflowLookup.sequence = [
				makeWorkflowIn("DRAFT"),
				makeWorkflowIn("SUBMITTED"),
			];

			await harness.useCase.execute(fileCommand);
			const error = await captureRejection(
				harness.useCase.execute(fileCommand),
			);

			expectLockRefusal(error, "SUBMITTED");
			expect(harness.storageService.storeAttachmentFile).toHaveBeenCalledTimes(
				1,
			);
			expect(harness.attachmentRepository.insert).toHaveBeenCalledTimes(1);
			expect(harness.auditLogPort.record).toHaveBeenCalledTimes(1);
		});

		it("refuses both of two concurrent calls for a PUBLISHED event", async () => {
			const harness = createHarness(makeWorkflowIn("PUBLISHED"));

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(fileCommand),
				harness.useCase.execute(linkCommand),
			]);

			for (const outcome of outcomes) {
				expect(outcome.status).toBe("rejected");
				expectLockRefusal(
					(outcome as PromiseRejectedResult).reason,
					"PUBLISHED",
				);
			}
			expectNoWork(harness);
		});

		it("propagates any other lookup error unchanged", async () => {
			const failure = new Error("connection lost");
			const harness = createHarness(failure);

			const error = await captureRejection(
				harness.useCase.execute(linkCommand),
			);

			expect(error).toBe(failure);
			expectNoWork(harness);
		});
	});

	describe("a corrupt workflow", () => {
		const cause = new ValidationError("SUBMITTED requires submittedAt");
		const corrupted = new WorkflowInstanceCorruptedError("he-1", "HE", {
			cause,
		});

		it.each(KINDS)(
			"refuses a %s with no other work and no log",
			async (_kind, command) => {
				const harness = createHarness(corrupted);
				const spies = (["debug", "info", "warn", "error"] as const).map(
					(level) =>
						vi.spyOn(getPinoLogger(), level).mockImplementation(() => {}),
				);

				const error = await captureRejection(harness.useCase.execute(command));

				expect(error).toBe(corrupted);
				expect((error as Error).cause).toBe(cause);
				expectNoWork(harness);
				for (const spy of spies) {
					expect(spy).not.toHaveBeenCalled();
				}
			},
		);

		it("reports NotFoundError for another tenant's event, with no workflow read", async () => {
			const harness = createHarness(corrupted);

			const error = await captureRejection(
				harness.useCase.execute({ ...linkCommand, tenantId: "tenant-2" }),
			);

			expect(error).toBeInstanceOf(NotFoundError);
			expect(harness.workflowLookup.calls).toEqual([]);
		});

		it("refuses both of two concurrent calls", async () => {
			const harness = createHarness(corrupted);

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(fileCommand),
				harness.useCase.execute(linkCommand),
			]);

			expect(outcomes).toEqual([
				{ status: "rejected", reason: corrupted },
				{ status: "rejected", reason: corrupted },
			]);
			expectNoWork(harness);
		});
	});

	it("removes the stored file when the insert fails", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const failure = new Error("insert failed");
		harness.attachmentRepository.insert.mockRejectedValueOnce(failure);

		const error = await captureRejection(harness.useCase.execute(fileCommand));

		expect(error).toBe(failure);
		expect(harness.storageService.deleteAttachmentFile.mock.calls).toEqual([
			["stored-key", "tenant-1", "he-1"],
		]);
		expect(harness.auditLogPort.record).not.toHaveBeenCalled();
	});
});

describe("AddHazardousEventAttachmentUseCase: optimistic-lock transaction (#885)", () => {
	it.each(KINDS)(
		"touches parent updatedAt before inserting %s inside the same transaction",
		async (_kind, command) => {
			const harness = createHarness(makeWorkflowIn("DRAFT"));

			await harness.useCase.execute(command);

			expect(harness.callOrder).toEqual(["touchUpdatedAt", "insert"]);
			expect(harness.getCommittedBumpCount()).toBe(1);
			expect(harness.touchUpdatedAt).toHaveBeenCalledWith(
				"he-1",
				"tenant-1",
				expect.any(Date),
				harness.fakeTx,
			);
			expect(harness.attachmentRepository.insert).toHaveBeenCalledWith(
				expect.objectContaining({ hazardousEventId: "he-1" }),
				harness.fakeTx,
			);
		},
	);

	it("cleans up the stored file and skips insert when touchUpdatedAt throws NotFoundError", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const notFound = new NotFoundError("HazardousEvent", "he-1");
		harness.touchUpdatedAt.mockRejectedValueOnce(notFound);

		const error = await captureRejection(harness.useCase.execute(fileCommand));

		expect(error).toBe(notFound);
		expect(harness.attachmentRepository.insert).not.toHaveBeenCalled();
		expect(harness.getCommittedBumpCount()).toBe(0);
		expect(harness.storageService.deleteAttachmentFile.mock.calls).toEqual([
			["stored-key", "tenant-1", "he-1"],
		]);
	});

	it("rolls back touchUpdatedAt and cleans up the stored file when insert throws ConflictError", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const conflict = new ConflictError(
			"HazardousEventAttachment already exists",
			{
				id: "dup-id",
			},
		);
		harness.attachmentRepository.insert.mockRejectedValueOnce(conflict);

		const error = await captureRejection(harness.useCase.execute(fileCommand));

		expect(error).toBe(conflict);
		expect(harness.getCommittedBumpCount()).toBe(0);
		expect(harness.storageService.deleteAttachmentFile.mock.calls).toEqual([
			["stored-key", "tenant-1", "he-1"],
		]);
		expect(harness.auditLogPort.record).not.toHaveBeenCalled();
	});
});

describe("AddHazardousEventAttachmentUseCase: atomic audit & rollback cleanup warn (#888, #889)", () => {
	it("records audit log inside the same transaction as touchUpdatedAt and insert", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));

		await harness.useCase.execute(fileCommand);

		expect(harness.auditLogPort.record).toHaveBeenCalledWith(
			expect.objectContaining({
				recordId: "he-1",
				action: "API: Add attachment",
				countryAccountsId: "tenant-1",
			}),
			harness.fakeTx,
		);
	});

	it("rolls back the transaction and cleans up the stored file when auditLogPort.record fails", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const auditErr = new Error("audit write failed");
		harness.auditLogPort.record.mockRejectedValueOnce(auditErr);

		const error = await captureRejection(harness.useCase.execute(fileCommand));

		expect(error).toBe(auditErr);
		expect(harness.getCommittedBumpCount()).toBe(0);
		expect(harness.storageService.deleteAttachmentFile.mock.calls).toEqual([
			["stored-key", "tenant-1", "he-1"],
		]);
		expect(harness.logger.warn).not.toHaveBeenCalled();
	});

	it("logs one structured warn when rollback file cleanup fails and still rethrows the original error (#888)", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const repoErr = new Error("insert failed");
		const cleanupErr = new Error("unlink EACCES");
		harness.attachmentRepository.insert.mockRejectedValueOnce(repoErr);
		harness.storageService.deleteAttachmentFile.mockRejectedValueOnce(
			cleanupErr,
		);

		const error = await captureRejection(harness.useCase.execute(fileCommand));

		expect(error).toBe(repoErr);
		expect(harness.logger.warn.mock.calls).toEqual([
			[
				{
					msg: "hazardous_event_attachment.cleanup_failed",
					tenantId: "tenant-1",
					hazardousEventId: "he-1",
					fileKey: "stored-key",
					err: cleanupErr,
				},
			],
		]);
	});
});
