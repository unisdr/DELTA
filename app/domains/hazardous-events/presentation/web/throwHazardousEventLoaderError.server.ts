import { DomainError } from "~/shared/errors/DomainError";
import { toErrorResponseDetails } from "~/shared/errors/toErrorResponseDetails";
import type { ErrorResponse } from "~/shared/errors/ErrorResponse";
import { getRequestContext } from "~/utils/requestContext.server";
import { getPinoLogger } from "~/infrastructure/logging/PinoLogger.server";

const INTERNAL_ERROR_MESSAGE =
	"An unexpected error occurred. Please try again later.";

function currentTraceId(): string {
	return getRequestContext()?.traceId ?? crypto.randomUUID();
}

function errorEnvelope(
	error: Pick<ErrorResponse["error"], "code" | "message" | "details">,
	traceId = currentTraceId(),
): ErrorResponse {
	return {
		success: false,
		error: {
			...error,
			traceId,
			timestamp: new Date().toISOString(),
		},
	};
}

/** Throws an ADR-003 error Response, logging only a 5xx (ADR-004); a thrown Response passes through unlogged. */
export function throwHazardousEventLoaderError(
	err: unknown,
	context: { logMsg: string; url: string },
): never {
	if (err instanceof DomainError) {
		const details = toErrorResponseDetails(err);
		const traceId = currentTraceId();
		if (err.statusHint >= 500) {
			getPinoLogger().error({
				msg: context.logMsg,
				err,
				url: context.url,
				traceId,
			});
		}
		throw Response.json(
			errorEnvelope(
				{
					code: err.code,
					message: err.message,
					...(details !== undefined ? { details } : {}),
				},
				traceId,
			),
			{ status: err.statusHint },
		);
	}
	if (err instanceof Response) {
		throw err;
	}
	getPinoLogger().error({ msg: context.logMsg, err, url: context.url });
	throw Response.json(
		errorEnvelope({ code: "INTERNAL_ERROR", message: INTERNAL_ERROR_MESSAGE }),
		{ status: 500 },
	);
}
