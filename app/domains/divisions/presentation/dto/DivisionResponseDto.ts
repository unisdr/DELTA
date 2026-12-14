import { z } from "zod";
import { createZodDto } from "nestjs-zod";

export const divisionListItemResponseSchema = z.object({
	id: z.string().uuid(),
	parentId: z.string().uuid().nullable(),
	level: z.number().int().nullable(),
	nationalId: z.string().nullable(),
	importId: z.string().nullable(),
	name: z.record(z.string(), z.string()),
});

export class DivisionListItemResponseSchema extends createZodDto(
	divisionListItemResponseSchema,
) {}

export const listDivisionsQuerySchema = z.object({
	parentId: z.string().uuid().optional(),
	level: z.coerce.number().int().positive().optional(),
	search: z.string().optional(),
});

export class ListDivisionsQueryDto extends createZodDto(
	listDivisionsQuerySchema,
) {}
