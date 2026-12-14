import type { IHazardousEventRepository } from "../ports/IHazardousEventRepository";
import type { ICausalChainRepository } from "../ports/ICausalChainRepository";
import type {
	EventCausalityReferenceCounts,
	IEventCausalityRepository,
} from "~/domains/event-causality/application/ports/IEventCausalityRepository";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import type { WorkflowInstance } from "~/domains/validation-workflow/domain/WorkflowInstance";
import type { DeleteWorkflowInstanceUseCase } from "~/domains/validation-workflow/application/use-cases/DeleteWorkflowInstance";
import type { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import type { ILogger } from "~/shared/logging/ILogger";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import type { IAttachmentStoragePort } from "~/domains/shared/attachments/application/ports/IAttachmentStoragePort";
import type { IAuditLogPort } from "~/domains/shared/audit-log/application/ports/IAuditLogPort";
import {
	HAZARDOUS_EVENT_AUDIT_TABLE_NAME,
	mapHazardousEventFields,
} from "../dto/HazardousEventDto";
import { deleteAttachmentFiles } from "./deleteAttachmentFiles";
import {
	AuthorizationError,
	ConflictError,
	NotFoundError,
} from "~/shared/errors";
import { assertNonEmptyString } from "../assertNonEmptyString";
import { isStatusAwareDeleteBlocked } from "../editPolicy";

export interface DeleteHazardousEventCommand {
	id: string;
	tenantId: string;
	actingUserId: string;
	/** Enforces status-aware delete policy unconditionally before mutating (Decision #887). */
	actingUserRole: string | null;
	/** Optional override for the audit_logs.action label (defaults to "delete"). */
	auditAction?: string;
}

export type DeleteHazardousEventDependent =
	| { type: "DISASTER_EVENT"; count: number }
	| {
			type: "EVENT_CAUSALITY";
			/** Same-tenant count only — crossTenantReferenceExists is the only signal for the rest. */
			count: number;
			crossTenantReferenceExists: boolean;
	  }
	| { type: "CAUSAL_CHAIN"; count: number };

function buildDependents(
	disasterEventCount: number,
	eventCausalityCounts: EventCausalityReferenceCounts,
	causalChainCount: number,
): DeleteHazardousEventDependent[] {
	const dependents: DeleteHazardousEventDependent[] = [];
	if (disasterEventCount > 0) {
		dependents.push({ type: "DISASTER_EVENT", count: disasterEventCount });
	}
	const eventCausalityTotal =
		eventCausalityCounts.sameTenantCount +
		eventCausalityCounts.crossTenantCount;
	if (eventCausalityTotal > 0) {
		dependents.push({
			type: "EVENT_CAUSALITY",
			count: eventCausalityCounts.sameTenantCount,
			crossTenantReferenceExists: eventCausalityCounts.crossTenantCount > 0,
		});
	}
	if (causalChainCount > 0) {
		dependents.push({ type: "CAUSAL_CHAIN", count: causalChainCount });
	}
	return dependents;
}

export class DeleteHazardousEventUseCase {
	constructor(
		private readonly logger: ILogger,
		private readonly hazardousEventRepository: IHazardousEventRepository,
		private readonly eventCausalityRepository: IEventCausalityRepository,
		private readonly causalChainRepository: ICausalChainRepository,
		private readonly deleteWorkflowInstanceUseCase: Pick<
			DeleteWorkflowInstanceUseCase,
			"execute"
		>,
		private readonly transactionRunner: ITransactionRunner,
		// Narrowed to the one method actually used (Gate 5/SOLID ISP finding).
		private readonly attachmentStoragePort: Pick<
			IAttachmentStoragePort,
			"delete"
		>,
		private readonly auditLogPort: Pick<IAuditLogPort, "record">,
		private readonly getWorkflowInstanceByEntityUseCase: Pick<
			GetWorkflowInstanceByEntityUseCase,
			"execute"
		>,
	) {}

	async execute(command: DeleteHazardousEventCommand): Promise<void> {
		assertNonEmptyString(command.id, "id");
		assertNonEmptyString(command.tenantId, "tenantId");
		assertNonEmptyString(command.actingUserId, "actingUserId");

		// Unlocked, unchanged -- still throws NotFoundError unconditionally for a genuinely
		// missing or foreign-tenant id (design.md Decision 8).
		await this.hazardousEventRepository.findById(command.id, command.tenantId);

		let existingWorkflow: WorkflowInstance | null;
		try {
			existingWorkflow = await this.getWorkflowInstanceByEntityUseCase.execute({
				entityId: command.id,
				entityType: "HE",
			});
		} catch (err) {
			if (!(err instanceof WorkflowInstanceCorruptedError)) {
				throw err;
			}
			// Swallowed, so logged here: the role rule below decides on an unknown status (6n D22).
			this.logger.warn({
				msg: "hazardous_event.workflow_corrupted",
				hazardousEventId: command.id,
				tenantId: command.tenantId,
				err,
			});
			existingWorkflow = null;
		}
		if (
			isStatusAwareDeleteBlocked(
				command.actingUserRole,
				existingWorkflow?.status ?? null,
			)
		) {
			throw new AuthorizationError(
				"Record cannot be deleted in its current workflow status",
			);
		}

		const deleted = await this.transactionRunner.run(async (tx) => {
			let locked;
			try {
				locked = await this.hazardousEventRepository.findByIdForUpdate(
					command.id,
					command.tenantId,
					tx,
				);
			} catch (err) {
				// Can only mean a concurrent transaction deleted this row while this call waited
				// for the lock, since the findById above already confirmed it existed.
				if (err instanceof NotFoundError) {
					return false;
				}
				throw err;
			}

			const [disasterEventCount, eventCausalityCounts, causalChainCount] =
				await Promise.all([
					this.hazardousEventRepository.countReferencingDisasterEvents(
						command.id,
						command.tenantId,
						tx,
					),
					this.eventCausalityRepository.countReferences(
						command.id,
						command.tenantId,
						tx,
					),
					this.causalChainRepository.countEdgesTouching(command.id, tx),
				]);

			const dependents = buildDependents(
				disasterEventCount,
				eventCausalityCounts,
				causalChainCount,
			);

			if (dependents.length > 0) {
				throw new ConflictError(
					"Cannot delete a hazardous event that has dependents",
					{
						hazardousEventId: command.id,
						dependents,
					},
				);
			}

			await this.deleteWorkflowInstanceUseCase.execute({
				entityId: command.id,
				entityType: "HE",
				tx,
			});
			await this.hazardousEventRepository.delete(
				command.id,
				command.tenantId,
				tx,
			);

			// Same tx as the delete (Decision 6); lowercase "delete" reproduces legacy's quirk (Decision 3).
			await this.auditLogPort.record(
				{
					tableName: HAZARDOUS_EVENT_AUDIT_TABLE_NAME,
					recordId: command.id,
					userId: command.actingUserId,
					action: command.auditAction ?? "delete",
					oldValues: mapHazardousEventFields(locked),
					newValues: null,
					countryAccountsId: command.tenantId,
				},
				tx,
			);

			// After the row delete succeeds, not before -- a blocked delete (dependents.length > 0
			// above) must leave attachments untouched; deleting first then throwing would orphan a file whose DB row remains.
			const fileKeysToDelete = locked.attachments
				.filter((attachment) => attachment.type === "File")
				.map((attachment) => attachment.fileKey)
				.filter((fileKey): fileKey is string => fileKey !== null);
			await deleteAttachmentFiles(
				this.attachmentStoragePort,
				this.logger,
				command.tenantId,
				command.id,
				fileKeysToDelete,
			);

			return true;
		});

		if (!deleted) {
			return;
		}

		this.logger.info({
			msg: "hazardous_event.deleted",
			hazardousEventId: command.id,
			tenantId: command.tenantId,
			actingUserId: command.actingUserId,
		});
	}
}
