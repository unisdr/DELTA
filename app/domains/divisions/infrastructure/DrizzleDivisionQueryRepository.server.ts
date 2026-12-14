import { Inject, Injectable } from "@nestjs/common";
import { and, asc, eq, sql, type SQL } from "drizzle-orm";
import type { Dr } from "~/db.server";
import { DRIZZLE_CLIENT } from "~/infrastructure/DrizzleProvider.server";
import { divisionTable } from "~/drizzle/schema/divisionTable";
import type {
	DivisionListItemDto,
	IDivisionQueryRepository,
	ListDivisionsFilters,
} from "../application/ports/IDivisionQueryRepository";

export const DIVISION_QUERY_REPOSITORY = Symbol("DIVISION_QUERY_REPOSITORY");

function escapeLikePattern(value: string): string {
	return value.replace(/[%_\\]/g, "\\$&");
}

@Injectable()
export class DrizzleDivisionQueryRepository implements IDivisionQueryRepository {
	constructor(@Inject(DRIZZLE_CLIENT) private readonly db: Dr) {}

	async findAll(
		tenantId: string,
		filters?: ListDivisionsFilters,
	): Promise<DivisionListItemDto[]> {
		const conditions: SQL[] = [eq(divisionTable.countryAccountsId, tenantId)];

		if (filters?.parentId) {
			conditions.push(eq(divisionTable.parentId, filters.parentId));
		}
		if (filters?.level !== undefined) {
			conditions.push(eq(divisionTable.level, filters.level));
		}
		if (filters?.search) {
			const pattern = `%${escapeLikePattern(filters.search)}%`;
			conditions.push(
				sql`EXISTS (SELECT 1 FROM jsonb_each_text(${divisionTable.name}) AS kv WHERE kv.value ILIKE ${pattern} ESCAPE '\\')`,
			);
		}

		const rows = await this.db
			.select({
				id: divisionTable.id,
				parentId: divisionTable.parentId,
				level: divisionTable.level,
				nationalId: divisionTable.nationalId,
				importId: divisionTable.importId,
				name: divisionTable.name,
			})
			.from(divisionTable)
			.where(and(...conditions))
			.orderBy(asc(divisionTable.level), asc(divisionTable.id));

		return rows.map((row) => ({
			id: row.id,
			parentId: row.parentId ?? null,
			level: row.level ?? null,
			nationalId: row.nationalId ?? null,
			importId: row.importId ?? null,
			name: (row.name ?? {}) as Record<string, string>,
		}));
	}
}
