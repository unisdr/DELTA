import type { IHazardousEventRepository } from "../ports/IHazardousEventRepository";
import type { IHazardousEventAttachmentRepository } from "../ports/IHazardousEventAttachmentRepository";
import type { IHazardousEventAttachmentStorageService } from "../ports/IHazardousEventAttachmentStorageService";
import type { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import type { IAuditLogPort } from "~/domains/shared/audit-log/application/ports/IAuditLogPort";
import type { ILogger } from "~/shared/logging/ILogger";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import { HAZARDOUS_EVENT_AUDIT_TABLE_NAME } from "../dto/HazardousEventDto";
import { assertNonEmptyString } from "../assertNonEmptyString";
import { assertNotEditLocked } from "../assertNotEditLocked";
import { NotFoundError } from "~/shared/errors";

export interface DeleteHazardousEventAttachmentCommand {
	tenantId: string;
	hazardousEventId: string;
	attachmentId: string;
	actingUserId?: string;
	auditAction?: string;
}

export class DeleteHazardousEventAttachmentUseCase {
	constructor(
		private readonly logger: Pick<ILogger, "warn">,
		private readonly hazardousEventRepository: Pick<
			IHazardousEventRepository,
			"findById" | "touchUpdatedAt"
		>,
		private readonly attachmentRepository: Pick<
			IHazardousEventAttachmentRepository,
			"delete"
		>,
		private readonly getWorkflowInstanceByEntityUseCase: Pick<
			GetWorkflowInstanceByEntityUseCase,
			"execute"
		>,
		private readonly transactionRunner: ITransactionRunner,
		private readonly storageService?: Pick<
			IHazardousEventAttachmentStorageService,
			"deleteAttachmentFile"
		>,
		private readonly auditLogPort?: Pick<IAuditLogPort, "record">,
	) {}

	async execute(command: DeleteHazardousEventAttachmentCommand): Promise<void> {
		assertNonEmptyString(command.tenantId, "tenantId");
		assertNonEmptyString(command.hazardousEventId, "hazardousEventId");
		assertNonEmptyString(command.attachmentId, "attachmentId");

		// Verifies the parent event exists and belongs to the caller's tenant; throws NotFoundError if not.
		await this.hazardousEventRepository.findById(
			command.hazardousEventId,
			command.tenantId,
		);

		const workflow = await this.getWorkflowInstanceByEntityUseCase.execute({
			entityId: command.hazardousEventId,
			entityType: "HE",
		});
		// Before the attachment lookup: a locked event must not reveal which ids exist (6n D20).
		assertNotEditLocked(workflow, command.hazardousEventId);

		const deleted = await this.transactionRunner.run(async (tx) => {
			// Lock parent and bump updatedAt before deleting so overlapping updates see a conflict (#885).
			await this.hazardousEventRepository.touchUpdatedAt(
				command.hazardousEventId,
				command.tenantId,
				new Date(),
				tx,
			);
			const removed = await this.attachmentRepository.delete(
				command.hazardousEventId,
				command.attachmentId,
				tx,
			);
			if (!removed) {
				// Thrown inside the tx so touchUpdatedAt rolls back when the attachment does not exist.
				throw new NotFoundError(
					"HazardousEventAttachment",
					command.attachmentId,
				);
			}
			if (command.auditAction && command.actingUserId && this.auditLogPort) {
				await this.auditLogPort.record(
					{
						tableName: HAZARDOUS_EVENT_AUDIT_TABLE_NAME,
						recordId: command.hazardousEventId,
						userId: command.actingUserId,
						action: command.auditAction,
						oldValues: removed,
						newValues: null,
						countryAccountsId: command.tenantId,
					},
					tx,
				);
			}
			return removed;
		});

		// Delete physical file only after the DB + audit transaction commits (#889);
		// log warn and swallow cleanup failure per ADR-004 so an already-committed delete does not 500.
		if (this.storageService && deleted.fileKey) {
			try {
				await this.storageService.deleteAttachmentFile(
					deleted.fileKey,
					command.tenantId,
					command.hazardousEventId,
				);
			} catch (cleanupErr) {
				this.logger.warn({
					msg: "hazardous_event_attachment.cleanup_failed",
					tenantId: command.tenantId,
					hazardousEventId: command.hazardousEventId,
					fileKey: deleted.fileKey,
					err: cleanupErr,
				});
			}
		}
	}
}
