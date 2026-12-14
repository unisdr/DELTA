export interface DivisionListItemDto {
	id: string;
	parentId: string | null;
	level: number | null;
	nationalId: string | null;
	importId: string | null;
	name: Record<string, string>;
}

export interface ListDivisionsFilters {
	parentId?: string;
	level?: number;
	search?: string;
}

/**
 * Tenant-scoped read port for the shared `division` geographic reference table.
 * Deliberately excludes heavy geometry columns (`geom`, `bbox`, `geojson`) from list projections.
 */
export interface IDivisionQueryRepository {
	findAll(
		tenantId: string,
		filters?: ListDivisionsFilters,
	): Promise<DivisionListItemDto[]>;
}
