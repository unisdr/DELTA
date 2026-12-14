import { Controller, Get, Inject, Query, Req, UseGuards } from "@nestjs/common";
import {
	ApiBadRequestResponse,
	ApiForbiddenResponse,
	ApiOkResponse,
	ApiQuery,
	ApiSecurity,
	ApiTags,
	ApiUnauthorizedResponse,
} from "@nestjs/swagger";
import { ZodValidationPipe } from "nestjs-zod";
import {
	ApiKeyOrSessionAuthGuard,
	PermissionsGuard,
	RequirePermission,
	type AuthenticatedRequest,
} from "~/infrastructure/guards";
import { ListDivisionsUseCase } from "../application/use-cases/ListDivisions";
import {
	DivisionListItemResponseSchema,
	ListDivisionsQueryDto,
} from "./dto/DivisionResponseDto";

@ApiTags("divisions")
@Controller("divisions")
@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)
@ApiSecurity("x-auth")
@ApiUnauthorizedResponse({ description: "Authentication required." })
@ApiForbiddenResponse({ description: "Insufficient permissions." })
export class DivisionsController {
	constructor(
		@Inject(ListDivisionsUseCase)
		private readonly listDivisionsUseCase: ListDivisionsUseCase,
	) {}

	@Get()
	@RequirePermission("ViewData")
	@ApiQuery({
		name: "parentId",
		required: false,
		type: String,
		description: "Filter divisions by direct parent division UUID.",
	})
	@ApiQuery({
		name: "level",
		required: false,
		type: Number,
		description: "Filter divisions by administrative level (e.g. 1, 2, 3).",
	})
	@ApiQuery({
		name: "search",
		required: false,
		type: String,
		description: "Case-insensitive substring match against localized names.",
	})
	@ApiOkResponse({
		type: [DivisionListItemResponseSchema],
		description:
			"Tenant-scoped list of geographic divisions (ordered by level, then id).",
	})
	@ApiBadRequestResponse({
		description: "Invalid query parameter (e.g. non-UUID parentId or level).",
	})
	async list(
		@Req() req: AuthenticatedRequest,
		@Query(new ZodValidationPipe(ListDivisionsQueryDto))
		query: ListDivisionsQueryDto,
	) {
		return this.listDivisionsUseCase.execute({
			tenantId: req.tenantId,
			parentId: query.parentId,
			level: query.level,
			search: query.search,
		});
	}
}
