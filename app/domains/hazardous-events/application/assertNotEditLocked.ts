import { isEditLocked } from "~/domains/validation-workflow/domain/EditLock";
import type { WorkflowInstance } from "~/domains/validation-workflow/domain/WorkflowInstance";
import { AuthorizationError } from "~/shared/errors";

/** `context.reason` discriminator: tells a lock refusal apart from a role refusal. */
export const EDIT_LOCKED = "EDIT_LOCKED";

/** One helper for the use cases' lock checks, so the refusal's message and context cannot drift (6n D5). */
export function assertNotEditLocked(
	workflow: WorkflowInstance | null,
	hazardousEventId: string,
): void {
	const workflowStatus = workflow?.status ?? null;
	if (isEditLocked(workflowStatus)) {
		throw new AuthorizationError(
			"Record cannot be edited in its current workflow status",
			{ reason: EDIT_LOCKED, hazardousEventId, workflowStatus },
		);
	}
}
