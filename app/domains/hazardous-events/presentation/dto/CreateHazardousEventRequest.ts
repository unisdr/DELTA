import { z } from "zod";
import { createZodDto } from "nestjs-zod";
import { HAZARDOUS_EVENT_STATUS_VALUES } from "~/domains/hazardous-events/domain/HazardousEvent";
import {
	isValidFlexibleDateFormat,
	normalizeFlexibleDateCeiling,
	normalizeFlexibleDateFloor,
} from "~/domains/shared/domain/flexibleDateFormat";

export const flexibleDateSchema = z
	.string()
	.min(1)
	.refine(isValidFlexibleDateFormat, {
		message:
			"Invalid date format: must be YYYY, YYYY-MM, or YYYY-MM-DD (zero-padded, valid calendar date)",
	});

const attachmentTagSchema = z
	.array(z.object({ id: z.string().min(1), name: z.string().min(1) }))
	.nullable()
	.default(null);

export const hazardousEventAttachmentRequestSchema = z.discriminatedUnion(
	"kind",
	[
		z.object({
			kind: z.literal("link"),
			id: z
				.string()
				.uuid()
				.default(() => crypto.randomUUID()),
			title: z.string().min(1),
			tag: attachmentTagSchema,
			url: z.string().min(1),
		}),
		z.object({
			kind: z.literal("existingFile"),
			id: z
				.string()
				.uuid()
				.default(() => crypto.randomUUID()),
			title: z.string().min(1),
			tag: attachmentTagSchema,
			fileKey: z.string().min(1),
		}),
		z.object({
			kind: z.literal("newFile"),
			id: z
				.string()
				.uuid()
				.default(() => crypto.randomUUID()),
			title: z.string().min(1),
			tag: attachmentTagSchema,
			stagedFileName: z.string().min(1),
			contentType: z.string().min(1),
		}),
	],
);

export const createHazardousEventRequestSchema = z
	.object({
		specificHazardId: z.string().uuid(),
		startDate: flexibleDateSchema,
		endDate: flexibleDateSchema,
		nationalSpecification: z.string().default(""),
		description: z.string().default(""),
		chainsExplanation: z.string().default(""),
		magnitude: z.string().default(""),
		recordOriginator: z.string().trim().min(1),
		dataSource: z.string().default(""),
		hazardousEventStatus: z
			.enum(HAZARDOUS_EVENT_STATUS_VALUES)
			.nullable()
			.optional()
			.default(null),
		specificHazardLocalName: z.string().nullable().optional().default(null),
		specificHazardNationalName: z.string().nullable().optional().default(null),
		apiImportId: z.string().nullable().optional().default(null),
		attachments: z.array(hazardousEventAttachmentRequestSchema).default([]),
		causeId: z.string().uuid().optional(),
		causalityExplanation: z.string().nullable().optional().default(null),
	})
	.refine(
		(data) => {
			if (
				isValidFlexibleDateFormat(data.startDate) &&
				isValidFlexibleDateFormat(data.endDate)
			) {
				return (
					normalizeFlexibleDateFloor(data.startDate) <=
					normalizeFlexibleDateCeiling(data.endDate)
				);
			}
			return true;
		},
		{
			message: "startDate must not be later than endDate",
			path: ["endDate"],
		},
	);

export class CreateHazardousEventRequest extends createZodDto(
	createHazardousEventRequestSchema,
) {}
