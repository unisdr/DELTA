import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
	HazardousEvent,
	type HazardousEventProps,
} from "../../domain/HazardousEvent";
import {
	AuthorizationError,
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
import type { HazardousEventAttachmentRecord } from "../ports/IHazardousEventAttachmentRepository";
import {
	DeleteHazardousEventAttachmentUseCase,
	type DeleteHazardousEventAttachmentCommand,
} from "./DeleteHazardousEventAttachment";

const attachment: HazardousEventAttachmentRecord = {
	id: "attachment-1",
	hazardousEventId: "he-1",
	type: "File",
	title: "Report",
	url: null,
	tag: null,
	fileKey: "stored-key",
	fileName: "report.pdf",
	fileType: "application/pdf",
	fileSize: 4,
	createdAt: new Date("2026-01-01T00:00:00.000Z"),
	updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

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
	// Like the real adapter, deletes by event id and attachment id together.
	const rows = [
		attachment,
		{ ...attachment, id: "attachment-other", hazardousEventId: "he-2" },
	];
	const attachmentRepository = {
		delete: vi.fn(
			async (hazardousEventId: string, attachmentId: string, _tx?: Tx) => {
				callOrder.push("delete");
				const index = rows.findIndex(
					(row) =>
						row.id === attachmentId &&
						row.hazardousEventId === hazardousEventId,
				);
				return index === -1 ? null : rows.splice(index, 1)[0];
			},
		),
	};
	const logger = { warn: vi.fn() };
	const storageService = { deleteAttachmentFile: vi.fn(async () => {}) };
	const auditLogPort = {
		record: vi.fn(async (_entry: AuditLogEntry, _tx?: Tx) => {}),
	};
	const workflowLookup = new FakeWorkflowLookup(workflow);
	const useCase = new DeleteHazardousEventAttachmentUseCase(
		logger,
		{ findById, touchUpdatedAt },
		attachmentRepository,
		workflowLookup,
		transactionRunner,
		storageService,
		auditLogPort,
	);
	return {
		callOrder,
		fakeTx,
		getCommittedBumpCount: () => committedBumpCount,
		logger,
		rows,
		findById,
		touchUpdatedAt,
		transactionRunner,
		attachmentRepository,
		storageService,
		auditLogPort,
		workflowLookup,
		useCase,
	};
}

type Harness = ReturnType<typeof createHarness>;

const command: DeleteHazardousEventAttachmentCommand = {
	tenantId: "tenant-1",
	hazardousEventId: "he-1",
	attachmentId: "attachment-1",
	actingUserId: "user-1",
	auditAction: "API: Delete attachment",
};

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
	expect(harness.touchUpdatedAt).not.toHaveBeenCalled();
	expect(harness.attachmentRepository.delete).not.toHaveBeenCalled();
	expect(harness.storageService.deleteAttachmentFile).not.toHaveBeenCalled();
	expect(harness.auditLogPort.record).not.toHaveBeenCalled();
}

describe("DeleteHazardousEventAttachmentUseCase: workflow edit lock (6n D20)", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each(["SUBMITTED", "APPROVED", "PUBLISHED"] as const)(
		"refuses for an event in %s, with no role and no other work",
		async (status) => {
			const harness = createHarness(makeWorkflowIn(status));

			const error = await captureRejection(harness.useCase.execute(command));

			expectLockRefusal(error, status);
			expectNoWork(harness);
		},
	);

	it.each(["DRAFT", "REVISION_REQUESTED", "REJECTED", null] as const)(
		"deletes the row and file and audits for an event in %s as before",
		async (status) => {
			const harness = createHarness(status && makeWorkflowIn(status));

			await harness.useCase.execute(command);

			expect(harness.rows.map((row) => row.id)).toEqual(["attachment-other"]);
			expect(harness.storageService.deleteAttachmentFile.mock.calls).toEqual([
				["stored-key", "tenant-1", "he-1"],
			]);
			expect(harness.auditLogPort.record.mock.calls).toEqual([
				[
					{
						tableName: "hazardous_event",
						recordId: "he-1",
						userId: "user-1",
						action: "API: Delete attachment",
						oldValues: attachment,
						newValues: null,
						countryAccountsId: "tenant-1",
					},
					harness.fakeTx,
				],
			]);
		},
	);

	it("has no role in its command type (checked by tsc, 6n D21)", () => {
		expectTypeOf<DeleteHazardousEventAttachmentCommand>().not.toHaveProperty(
			"actingUserRole",
		);
	});

	describe("precedence", () => {
		it.each(["tenantId", "hazardousEventId", "attachmentId"])(
			"reports an empty %s before the lock",
			async (field) => {
				const harness = createHarness(makeWorkflowIn("PUBLISHED"));

				const error = await captureRejection(
					harness.useCase.execute({ ...command, [field]: "" }),
				);

				expect(error).toBeInstanceOf(ValidationError);
				expect(harness.workflowLookup.calls).toEqual([]);
			},
		);

		it("reports NotFoundError for another tenant's locked event, with no workflow read", async () => {
			const harness = createHarness(makeWorkflowIn("PUBLISHED"));

			const error = await captureRejection(
				harness.useCase.execute({ ...command, tenantId: "tenant-2" }),
			);

			expect(error).toBeInstanceOf(NotFoundError);
			expect(harness.workflowLookup.calls).toEqual([]);
			expectNoWork(harness);
		});

		it.each(["no-such-attachment", "attachment-other"])(
			"reports the lock for attachment id %s, as for an existing one",
			async (attachmentId) => {
				const harness = createHarness(makeWorkflowIn("PUBLISHED"));

				const error = await captureRejection(
					harness.useCase.execute({ ...command, attachmentId }),
				);

				expectLockRefusal(error, "PUBLISHED");
				expectNoWork(harness);
			},
		);

		it("reports NotFoundError on an unlocked event for another event's attachment, which is kept", async () => {
			const harness = createHarness(makeWorkflowIn("DRAFT"));

			const error = await captureRejection(
				harness.useCase.execute({
					...command,
					attachmentId: "attachment-other",
				}),
			);

			expect(error).toBeInstanceOf(NotFoundError);
			expect(harness.rows).toHaveLength(2);
			expect(
				harness.storageService.deleteAttachmentFile,
			).not.toHaveBeenCalled();
			expect(harness.auditLogPort.record).not.toHaveBeenCalled();
		});
	});

	describe("status read", () => {
		it("looks the event up once", async () => {
			const harness = createHarness(makeWorkflowIn("DRAFT"));

			await harness.useCase.execute(command);

			expect(harness.workflowLookup.calls).toEqual([
				{ entityId: "he-1", entityType: "HE" },
			]);
		});

		it.each([
			["SUBMITTED", 2],
			["DRAFT", 1],
		] as const)(
			"a call whose one read returns %s leaves %i attachment rows",
			async (seen, remaining) => {
				const harness = createHarness(makeWorkflowIn("SUBMITTED"));
				harness.workflowLookup.sequence = [makeWorkflowIn(seen)];

				const [outcome] = await Promise.allSettled([
					harness.useCase.execute(command),
				]);

				expect(outcome.status).toBe(
					seen === "DRAFT" ? "fulfilled" : "rejected",
				);
				if (outcome.status === "rejected") {
					expectLockRefusal(outcome.reason, "SUBMITTED");
					expectNoWork(harness);
				}
				expect(harness.rows).toHaveLength(remaining);
			},
		);

		it("refuses both of two concurrent calls for a PUBLISHED event", async () => {
			const harness = createHarness(makeWorkflowIn("PUBLISHED"));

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
			expectNoWork(harness);
		});

		it("lets one of two concurrent deletions of a DRAFT event's attachment win; the other is NotFoundError", async () => {
			const harness = createHarness(makeWorkflowIn("DRAFT"));

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(command),
				harness.useCase.execute(command),
			]);

			expect(outcomes.map(({ status }) => status).sort()).toEqual([
				"fulfilled",
				"rejected",
			]);
			const rejected = outcomes.find(({ status }) => status === "rejected");
			expect((rejected as PromiseRejectedResult).reason).toBeInstanceOf(
				NotFoundError,
			);
			expect(harness.storageService.deleteAttachmentFile).toHaveBeenCalledTimes(
				1,
			);
			expect(harness.auditLogPort.record).toHaveBeenCalledTimes(1);
		});

		it("propagates any other lookup error unchanged", async () => {
			const failure = new Error("connection lost");
			const harness = createHarness(failure);

			const error = await captureRejection(harness.useCase.execute(command));

			expect(error).toBe(failure);
			expectNoWork(harness);
		});
	});

	describe("a corrupt workflow", () => {
		const cause = new ValidationError("SUBMITTED requires submittedAt");
		const corrupted = new WorkflowInstanceCorruptedError("he-1", "HE", {
			cause,
		});

		it("refuses with no other work and no log", async () => {
			const harness = createHarness(corrupted);
			const spies = (["debug", "info", "warn", "error"] as const).map((level) =>
				vi.spyOn(getPinoLogger(), level).mockImplementation(() => {}),
			);

			const error = await captureRejection(harness.useCase.execute(command));

			expect(error).toBe(corrupted);
			expect((error as Error).cause).toBe(cause);
			expectNoWork(harness);
			for (const spy of spies) {
				expect(spy).not.toHaveBeenCalled();
			}
		});

		it("reports NotFoundError for another tenant's event, with no workflow read", async () => {
			const harness = createHarness(corrupted);

			const error = await captureRejection(
				harness.useCase.execute({ ...command, tenantId: "tenant-2" }),
			);

			expect(error).toBeInstanceOf(NotFoundError);
			expect(harness.workflowLookup.calls).toEqual([]);
		});

		it("refuses both of two concurrent calls", async () => {
			const harness = createHarness(corrupted);

			const outcomes = await Promise.allSettled([
				harness.useCase.execute(command),
				harness.useCase.execute(command),
			]);

			expect(outcomes).toEqual([
				{ status: "rejected", reason: corrupted },
				{ status: "rejected", reason: corrupted },
			]);
			expectNoWork(harness);
		});
	});
});

describe("DeleteHazardousEventAttachmentUseCase: optimistic-lock transaction (#885)", () => {
	it("touches parent updatedAt before deleting attachment inside the same transaction", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));

		await harness.useCase.execute(command);

		expect(harness.callOrder).toEqual(["touchUpdatedAt", "delete"]);
		expect(harness.getCommittedBumpCount()).toBe(1);
		expect(harness.touchUpdatedAt).toHaveBeenCalledWith(
			"he-1",
			"tenant-1",
			expect.any(Date),
			harness.fakeTx,
		);
		expect(harness.attachmentRepository.delete).toHaveBeenCalledWith(
			"he-1",
			"attachment-1",
			harness.fakeTx,
		);
	});

	it("throws NotFoundError and rolls back touchUpdatedAt when attachment does not exist", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));

		const error = await captureRejection(
			harness.useCase.execute({ ...command, attachmentId: "missing-att" }),
		);

		expect(error).toBeInstanceOf(NotFoundError);
		expect(harness.getCommittedBumpCount()).toBe(0);
		expect(harness.storageService.deleteAttachmentFile).not.toHaveBeenCalled();
		expect(harness.auditLogPort.record).not.toHaveBeenCalled();
	});

	it("does not delete attachment or file when touchUpdatedAt throws NotFoundError", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const notFound = new NotFoundError("HazardousEvent", "he-1");
		harness.touchUpdatedAt.mockRejectedValueOnce(notFound);

		const error = await captureRejection(harness.useCase.execute(command));

		expect(error).toBe(notFound);
		expect(harness.attachmentRepository.delete).not.toHaveBeenCalled();
		expect(harness.storageService.deleteAttachmentFile).not.toHaveBeenCalled();
		expect(harness.getCommittedBumpCount()).toBe(0);
	});
});

describe("DeleteHazardousEventAttachmentUseCase: atomic audit & post-commit file cleanup (#889)", () => {
	it("records audit log inside the same transaction and deletes the stored file only after commit", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const events: string[] = [];
		harness.auditLogPort.record.mockImplementationOnce(async (_entry, tx) => {
			events.push(tx === harness.fakeTx ? "audit-in-tx" : "audit-no-tx");
		});
		harness.storageService.deleteAttachmentFile.mockImplementationOnce(
			async () => {
				events.push(
					harness.getCommittedBumpCount() === 1
						? "delete-file-after-commit"
						: "delete-file-before-commit",
				);
			},
		);

		await harness.useCase.execute(command);

		expect(events).toEqual(["audit-in-tx", "delete-file-after-commit"]);
		expect(harness.logger.warn).not.toHaveBeenCalled();
	});

	it("rolls back the transaction and skips file deletion when auditLogPort.record fails", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const auditErr = new Error("audit write failed");
		harness.auditLogPort.record.mockRejectedValueOnce(auditErr);

		const error = await captureRejection(harness.useCase.execute(command));

		expect(error).toBe(auditErr);
		expect(harness.getCommittedBumpCount()).toBe(0);
		expect(harness.storageService.deleteAttachmentFile).not.toHaveBeenCalled();
	});

	it("logs one structured warn and resolves when post-commit file deletion fails", async () => {
		const harness = createHarness(makeWorkflowIn("DRAFT"));
		const cleanupErr = new Error("unlink EPERM");
		harness.storageService.deleteAttachmentFile.mockRejectedValueOnce(
			cleanupErr,
		);

		await expect(harness.useCase.execute(command)).resolves.toBeUndefined();

		expect(harness.getCommittedBumpCount()).toBe(1);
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
