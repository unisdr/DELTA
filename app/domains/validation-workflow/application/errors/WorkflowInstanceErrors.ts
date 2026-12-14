import { DomainError, NotFoundError } from "~/shared/errors/DomainError";
import type { EntityType } from "../../domain/WorkflowInstance";

/** `ConflictError.context.reason` when the domain has no path to the target status (NOD-4). */
export const STATUS_CHANGE_NOT_SUPPORTED = "status_change_not_supported";

/**
 * Matches NotFoundError's trivial-subclass precedent, extended for a composite (entityId, entityType) key:
 * NotFoundError's constructor takes a single (entity, id) pair, so entityType is folded into the entity name.
 */
export class WorkflowInstanceNotFoundError extends NotFoundError {
	constructor(entityId: string, entityType: EntityType) {
		super(`WorkflowInstance(${entityType})`, entityId);
	}
}

/** Not a ValidationError/ConflictError/NotFoundError: callers map those to user-fixable outcomes. */
export class WorkflowInstanceCorruptedError extends DomainError {
	readonly code = "WORKFLOW_INSTANCE_CORRUPTED";
	readonly statusHint = 500;

	constructor(
		entityId: string,
		entityType: EntityType,
		options?: ErrorOptions,
	) {
		super(
			"An unexpected error occurred. Please try again later.",
			{ entityId, entityType },
			"common.error.generic_retry",
			options,
		);
	}
}
