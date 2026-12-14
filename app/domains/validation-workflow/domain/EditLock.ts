import type { Status } from "./WorkflowInstance";

// Record, not Set: a new Status fails tsc until its lock state is decided (6n D1).
const EDIT_LOCKED_BY_STATUS: Record<Status, boolean> = {
	DRAFT: false,
	SUBMITTED: true,
	REVISION_REQUESTED: false,
	APPROVED: true,
	REJECTED: false,
	PUBLISHED: true,
};

/** Status-only, so a caller without a role gets the same answer; null is unlocked (DEF-031). */
export function isEditLocked(status: Status | null): boolean {
	return status !== null && EDIT_LOCKED_BY_STATUS[status];
}
