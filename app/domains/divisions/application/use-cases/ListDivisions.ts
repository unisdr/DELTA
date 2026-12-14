import type {
	DivisionListItemDto,
	IDivisionQueryRepository,
	ListDivisionsFilters,
} from "../ports/IDivisionQueryRepository";
import { ValidationError } from "~/shared/errors";

export interface ListDivisionsQuery extends ListDivisionsFilters {
	tenantId: string;
}

export class ListDivisionsUseCase {
	constructor(
		private readonly divisionQueryRepository: IDivisionQueryRepository,
	) {}

	async execute(query: ListDivisionsQuery): Promise<DivisionListItemDto[]> {
		if (typeof query.tenantId !== "string" || query.tenantId.trim() === "") {
			throw new ValidationError("tenantId must not be empty");
		}

		const search = query.search?.trim();
		return this.divisionQueryRepository.findAll(query.tenantId, {
			parentId: query.parentId,
			level: query.level,
			search: search && search.length > 0 ? search : undefined,
		});
	}
}
