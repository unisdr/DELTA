import { z } from "zod";
import { createZodDto } from "nestjs-zod";
import { HAZARDOUS_EVENT_STATUS_VALUES } from "~/domains/hazardous-events/domain/HazardousEvent";
import { flexibleDateSchema } from "./CreateHazardousEventRequest";
import {
	isValidFlexibleDateFormat,
	normalizeFlexibleDateCeiling,
	normalizeFlexibleDateFloor,
} from "~/domains/shared/domain/flexibleDateFormat";

export const updateHazardousEventRequestSchema = z
	.object({
		specificHazardId: z.string().uuid().optional(),
		startDate: flexibleDateSchema.optional(),
		endDate: flexibleDateSchema.optional(),
		nationalSpecification: z.string().optional(),
		description: z.string().optional(),
		chainsExplanation: z.string().optional(),
		magnitude: z.string().optional(),
		recordOriginator: z.string().trim().min(1).optional(),
		dataSource: z.string().optional(),
		hazardousEventStatus: z
			.enum(HAZARDOUS_EVENT_STATUS_VALUES)
			.nullable()
			.optional(),
		specificHazardLocalName: z.string().nullable().optional(),
		specificHazardNationalName: z.string().nullable().optional(),
		causeId: z.string().uuid().nullable().optional(),
		causalityExplanation: z.string().nullable().optional(),
	})
	.refine(
		(data) => {
			if (
				data.startDate &&
				data.endDate &&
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

export class UpdateHazardousEventRequest extends createZodDto(
	updateHazardousEventRequestSchema,
) {}
