import { z } from "zod";
import { createZodDto } from "nestjs-zod";

export const recordSpatialObservationRequestSchema = z.object({
	geometries: z.array(z.unknown()).default([]),
	divisionIds: z.array(z.string().uuid()).default([]),
});

export class RecordSpatialObservationRequest extends createZodDto(
	recordSpatialObservationRequestSchema,
) {}
