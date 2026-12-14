import type { IHazardousEventRepository } from "../ports/IHazardousEventRepository";
import type { IDivisionRepository } from "../ports/IDivisionRepository";
import type { SpatialObservationWithDivisionsDto } from "../dto/SpatialObservationDto";
import { toSpatialObservationDto } from "../dto/SpatialObservationDto";
import { assertNonEmptyString } from "../assertNonEmptyString";

export interface ListSpatialObservationsQuery {
	tenantId: string;
	hazardousEventId: string;
}

/**
 * Lists all spatial observations for a tenant-owned hazardous event, ordered newest-first
 * (`observationTime DESC`, so index 0 matches `GetHazardousEventByIdUseCase`'s
 * `currentSpatialObservation`), enriched with localized division names.
 */
export class ListSpatialObservationsUseCase {
	constructor(
		private readonly hazardousEventRepository: Pick<
			IHazardousEventRepository,
			"findById" | "findSpatialObservations"
		>,
		private readonly divisionRepository: Pick<
			IDivisionRepository,
			"findNamesByIds"
		>,
	) {}

	async execute(
		query: ListSpatialObservationsQuery,
	): Promise<SpatialObservationWithDivisionsDto[]> {
		assertNonEmptyString(query.tenantId, "tenantId");
		assertNonEmptyString(query.hazardousEventId, "hazardousEventId");

		// Verifies the event exists and belongs to the caller's tenant; throws NotFoundError if not.
		await this.hazardousEventRepository.findById(
			query.hazardousEventId,
			query.tenantId,
		);

		const records = await this.hazardousEventRepository.findSpatialObservations(
			query.hazardousEventId,
			query.tenantId,
		);

		const uniqueDivisionIds = [
			...new Set(records.flatMap((record) => record.divisionIds)),
		];
		const divisionNames =
			uniqueDivisionIds.length > 0
				? await this.divisionRepository.findNamesByIds(
						uniqueDivisionIds,
						query.tenantId,
					)
				: new Map<string, Record<string, string>>();

		return records.map((record) => {
			const {
				observationTime: _observationTime,
				note: _note,
				...rest
			} = toSpatialObservationDto(record);
			return {
				...rest,
				divisions: record.divisionIds.map((id) => ({
					id,
					name: divisionNames.get(id) ?? {},
				})),
			};
		});
	}
}
