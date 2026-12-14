import { isEditLocked } from "~/domains/validation-workflow/domain/EditLock";
import type { Status } from "~/domains/validation-workflow/domain/WorkflowInstance";
import { isWorkflowActionAuthorized } from "~/domains/validation-workflow/application/isWorkflowActionAuthorized";

const DATA_COLLECTOR_DELETABLE: ReadonlySet<Status> = new Set([
	"DRAFT",
	"REVISION_REQUESTED",
	"REJECTED",
]);

/** canEditDataCollectionRecord (roles.ts:487-520) in CA's Status vocabulary. Application-layer
 * so the CSV import and web callers share the same rule (OD-7). */
export function isStatusAwareEditBlocked(
	role: string | undefined | null,
	workflowStatus: Status | null,
): boolean {
	return role === "data-viewer" || isEditLocked(workflowStatus);
}

/** canDeleteDataCollectionRecord (roles.ts) in CA's Status vocabulary; a null status fails
 * closed for data-collector (design.md OD-1). Shared by REST, web list row, and delete guard. */
export function isStatusAwareDeleteBlocked(
	role: string | undefined | null,
	workflowStatus: Status | null,
): boolean {
	if (role === "admin" || role === "data-validator") {
		return false;
	}
	if (role === "data-collector") {
		return (
			workflowStatus === null || !DATA_COLLECTOR_DELETABLE.has(workflowStatus)
		);
	}
	return true;
}

/** Who may import a non-draft workflow status (NOD-2): the direct-publish rule, never a second literal. */
export function canImportNonDraftStatus(role: string | null): boolean {
	return isWorkflowActionAuthorized("direct-publish", role ?? undefined);
}
