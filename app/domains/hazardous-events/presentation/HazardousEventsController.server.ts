import {
	Body,
	Controller,
	Delete,
	Get,
	HttpCode,
	Inject,
	Param,
	Post,
	Put,
	Req,
	StreamableFile,
	UnprocessableEntityException,
	UploadedFile,
	UseGuards,
	UseInterceptors,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ZodValidationPipe, createZodValidationPipe } from "nestjs-zod";
import { z } from "zod";
import {
	ApiBadRequestResponse,
	ApiBody,
	ApiConflictResponse,
	ApiConsumes,
	ApiCreatedResponse,
	ApiForbiddenResponse,
	ApiNotFoundResponse,
	ApiOkResponse,
	ApiNoContentResponse,
	ApiPayloadTooLargeResponse,
	ApiQuery,
	ApiSecurity,
	ApiUnauthorizedResponse,
	ApiUnprocessableEntityResponse,
} from "@nestjs/swagger";

import {
	ApiKeyOrSessionAuthGuard,
	PermissionsGuard,
	RequirePermission,
	type AuthenticatedRequest,
} from "./guards";
import {
	HazardousEventIdParam,
	ApiHazardousEventIdParam,
} from "./dto/HazardousEventIdParam";
import {
	HazardousEventAttachmentIdParam,
	ApiHazardousEventAttachmentIdParam,
} from "./dto/HazardousEventAttachmentIdParam";
import { CreateHazardousEventRequest } from "./dto/CreateHazardousEventRequest";
import { UpdateHazardousEventRequest } from "./dto/UpdateHazardousEventRequest";
import { RecordSpatialObservationRequest } from "./dto/RecordSpatialObservationRequest";
import {
	CreateLinkAttachmentRequest,
	parseFileAttachmentMultipartBody,
} from "./dto/CreateHazardousEventAttachmentRequest";
import { ValidationError } from "~/shared/errors";
import { MAX_ATTACHMENT_FILE_SIZE } from "~/domains/shared/attachments/domain/attachmentFileConstraints";
import {
	HazardousEventResponseSchema,
	UpdateHazardousEventResponseSchema,
	HazardousEventDetailResponseSchema,
	HazardousEventListResponseSchema,
	SpatialObservationResponseSchema,
	SpatialObservationListItemResponseSchema,
	SpecificHazardOptionResponseSchema,
	HazardTaxonomyResponseSchema,
	HazardousEventAttachmentResponseSchema,
} from "./dto/HazardousEventResponseDto";

import { ListHazardousEventsUseCase } from "~/domains/hazardous-events/application/use-cases/ListHazardousEvents";
import { GetHazardousEventByIdUseCase } from "~/domains/hazardous-events/application/use-cases/GetHazardousEventById";
import { CreateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/CreateHazardousEvent";
import { UpdateHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/UpdateHazardousEvent";
import { DeleteHazardousEventUseCase } from "~/domains/hazardous-events/application/use-cases/DeleteHazardousEvent";
import { RecordSpatialObservationUseCase } from "~/domains/hazardous-events/application/use-cases/RecordSpatialObservation";
import { ListSpatialObservationsUseCase } from "~/domains/hazardous-events/application/use-cases/ListSpatialObservations";
import { GetHazardTaxonomyOptionsUseCase } from "~/domains/hazardous-events/application/use-cases/GetHazardTaxonomyOptionsUseCase";
import { AddHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment";
import { ListHazardousEventAttachmentsUseCase } from "~/domains/hazardous-events/application/use-cases/ListHazardousEventAttachments";
import { DeleteHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment";
import { DownloadHazardousEventAttachmentUseCase } from "~/domains/hazardous-events/application/use-cases/DownloadHazardousEventAttachment";

import { parsePagination } from "./web/parsePagination";
import { parseHazardousEventListFilters } from "./web/parseHazardousEventListFilters";

// 422 for bodies vs. ZodValidationPipe's 400 default for :id (design.md Decision 4).
// DTO passed explicitly per instance — inferred param metatype isn't reliable under this project's build.
const ZodBodyValidationPipe = createZodValidationPipe({
	createValidationException: (error) =>
		new UnprocessableEntityException({
			message: "Validation failed",
			details: (error as z.ZodError).issues,
		}),
});

@Controller("hazardous-events")
@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)
@ApiSecurity("x-auth")
@ApiUnauthorizedResponse({ description: "Authentication required." })
@ApiForbiddenResponse({ description: "Insufficient permissions." })
export class HazardousEventsController {
	constructor(
		@Inject(ListHazardousEventsUseCase)
		private readonly listHazardousEventsUseCase: ListHazardousEventsUseCase,
		@Inject(GetHazardousEventByIdUseCase)
		private readonly getHazardousEventByIdUseCase: GetHazardousEventByIdUseCase,
		@Inject(CreateHazardousEventUseCase)
		private readonly createHazardousEventUseCase: CreateHazardousEventUseCase,
		@Inject(UpdateHazardousEventUseCase)
		private readonly updateHazardousEventUseCase: UpdateHazardousEventUseCase,
		@Inject(DeleteHazardousEventUseCase)
		private readonly deleteHazardousEventUseCase: DeleteHazardousEventUseCase,
		@Inject(RecordSpatialObservationUseCase)
		private readonly recordSpatialObservationUseCase: RecordSpatialObservationUseCase,
		@Inject(ListSpatialObservationsUseCase)
		private readonly listSpatialObservationsUseCase: ListSpatialObservationsUseCase,
		@Inject(GetHazardTaxonomyOptionsUseCase)
		private readonly getHazardTaxonomyOptionsUseCase: GetHazardTaxonomyOptionsUseCase,
		@Inject(AddHazardousEventAttachmentUseCase)
		private readonly addHazardousEventAttachmentUseCase: AddHazardousEventAttachmentUseCase,
		@Inject(ListHazardousEventAttachmentsUseCase)
		private readonly listHazardousEventAttachmentsUseCase: ListHazardousEventAttachmentsUseCase,
		@Inject(DeleteHazardousEventAttachmentUseCase)
		private readonly deleteHazardousEventAttachmentUseCase: DeleteHazardousEventAttachmentUseCase,
		@Inject(DownloadHazardousEventAttachmentUseCase)
		private readonly downloadHazardousEventAttachmentUseCase: DownloadHazardousEventAttachmentUseCase,
	) {}

	@Get()
	@RequirePermission("ViewData")
	@ApiQuery({ name: "page", required: false, type: Number })
	@ApiQuery({ name: "pageSize", required: false, type: Number })
	@ApiOkResponse({ type: HazardousEventListResponseSchema })
	async list(@Req() req: AuthenticatedRequest) {
		const searchParams = new URL(req.url, "http://placeholder.invalid")
			.searchParams;
		const { page, pageSize } = parsePagination(searchParams);
		const filters = parseHazardousEventListFilters(searchParams);
		const result = await this.listHazardousEventsUseCase.execute({
			tenantId: req.tenantId,
			userId: req.userId,
			role: req.role ?? null,
			page,
			pageSize,
			filters,
		});
		return {
			...result,
			items: result.items.map(
				({
					hazardDriverIds: _hazardDriverIds,
					fieldValues: _fieldValues,
					customFieldValues: _customFieldValues,
					...item
				}) => item,
			),
		};
	}

	@Get("specific-hazards")
	@RequirePermission("ViewData")
	@ApiOkResponse({
		type: [SpecificHazardOptionResponseSchema],
		description: "List of all specific hazards available for selection.",
	})
	async listSpecificHazards() {
		const options = await this.getHazardTaxonomyOptionsUseCase.execute();
		return options.specificHazards;
	}

	@Get("taxonomy")
	@RequirePermission("ViewData")
	@ApiOkResponse({
		type: HazardTaxonomyResponseSchema,
		description:
			"Complete hazard taxonomy hierarchy (types, clusters, specific hazards).",
	})
	async getTaxonomy() {
		return this.getHazardTaxonomyOptionsUseCase.execute();
	}

	@Get(":id")
	@RequirePermission("ViewData")
	@ApiHazardousEventIdParam()
	@ApiOkResponse({ type: HazardousEventDetailResponseSchema })
	@ApiBadRequestResponse({ description: "`id` is not a UUID." })
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	async getById(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
	) {
		return this.getHazardousEventByIdUseCase.execute({
			id: params.id,
			tenantId: req.tenantId,
			onCorruptWorkflow: "degrade",
		});
	}

	@Post()
	@RequirePermission("EditData")
	@ApiBody({ type: CreateHazardousEventRequest })
	@ApiCreatedResponse({ type: HazardousEventResponseSchema })
	@ApiUnprocessableEntityResponse({
		description: "Request body failed validation.",
	})
	async create(
		@Req() req: AuthenticatedRequest,
		@Body(new ZodBodyValidationPipe(CreateHazardousEventRequest))
		body: CreateHazardousEventRequest,
	) {
		return this.createHazardousEventUseCase.execute({
			tenantId: req.tenantId,
			actingUserId: req.userId,
			specificHazardId: body.specificHazardId,
			startDate: body.startDate,
			endDate: body.endDate,
			nationalSpecification: body.nationalSpecification,
			description: body.description,
			chainsExplanation: body.chainsExplanation,
			magnitude: body.magnitude,
			recordOriginator: body.recordOriginator,
			dataSource: body.dataSource,
			hazardousEventStatus: body.hazardousEventStatus,
			specificHazardLocalName: body.specificHazardLocalName,
			specificHazardNationalName: body.specificHazardNationalName,
			apiImportId: body.apiImportId,
			hazardDriverIds: [],
			attachments: body.attachments,
			fieldValues: [],
			customFieldValues: [],
			causeId: body.causeId,
			causalityExplanation: body.causalityExplanation,
			auditAction: "API: Create hazardous event",
		});
	}

	@Put(":id")
	@RequirePermission("EditData")
	@ApiHazardousEventIdParam()
	@ApiBody({ type: UpdateHazardousEventRequest })
	@ApiOkResponse({ type: UpdateHazardousEventResponseSchema })
	@ApiBadRequestResponse({ description: "`id` is not a UUID." })
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	@ApiUnprocessableEntityResponse({
		description: "Request body failed validation.",
	})
	async update(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
		@Body(new ZodBodyValidationPipe(UpdateHazardousEventRequest))
		body: UpdateHazardousEventRequest,
	) {
		const {
			workflowStatus: _workflowStatus,
			fileKeysToDelete: _fileKeysToDelete,
			...updated
		} = await this.updateHazardousEventUseCase.execute({
			id: params.id,
			tenantId: req.tenantId,
			actingUserId: req.userId,
			specificHazardId: body.specificHazardId,
			startDate: body.startDate,
			endDate: body.endDate,
			nationalSpecification: body.nationalSpecification,
			description: body.description,
			chainsExplanation: body.chainsExplanation,
			magnitude: body.magnitude,
			recordOriginator: body.recordOriginator,
			dataSource: body.dataSource,
			hazardousEventStatus: body.hazardousEventStatus,
			specificHazardLocalName: body.specificHazardLocalName,
			specificHazardNationalName: body.specificHazardNationalName,
			causeId: body.causeId,
			causalityExplanation: body.causalityExplanation,
			auditAction: "API: Update hazardous event",
		});
		return updated;
	}

	@Delete(":id")
	@HttpCode(204)
	@RequirePermission("EditData")
	@ApiHazardousEventIdParam()
	@ApiBadRequestResponse({ description: "`id` is not a UUID." })
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	@ApiConflictResponse({
		description: "Cannot delete an event that has dependents.",
	})
	async remove(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
	): Promise<void> {
		await this.deleteHazardousEventUseCase.execute({
			id: params.id,
			tenantId: req.tenantId,
			actingUserId: req.userId,
			actingUserRole: req.role ?? null,
			auditAction: "API: Delete hazardous event",
		});
	}

	@Get(":id/spatial-observations")
	@RequirePermission("ViewData")
	@ApiHazardousEventIdParam()
	@ApiOkResponse({
		type: [SpatialObservationListItemResponseSchema],
		description:
			"List all spatial observations for the specified hazardous event, newest first, including resolved division names.",
	})
	@ApiBadRequestResponse({ description: "`id` is not a UUID." })
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	async listSpatialObservations(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
	) {
		return this.listSpatialObservationsUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
		});
	}

	@Post(":id/spatial-observations")
	@RequirePermission("EditData")
	@ApiHazardousEventIdParam()
	@ApiBody({ type: RecordSpatialObservationRequest })
	@ApiCreatedResponse({ type: SpatialObservationResponseSchema })
	@ApiBadRequestResponse({
		description: "`id` is not a UUID.",
	})
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	@ApiUnprocessableEntityResponse({
		description: "Request body failed validation.",
	})
	async recordSpatialObservation(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
		@Body(new ZodBodyValidationPipe(RecordSpatialObservationRequest))
		body: RecordSpatialObservationRequest,
	) {
		return this.recordSpatialObservationUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
			geometries: body.geometries,
			divisionIds: body.divisionIds,
			actingUserId: req.userId,
			auditAction: "API: Record spatial observation",
		});
	}

	@Get(":id/attachments")
	@RequirePermission("ViewData")
	@ApiHazardousEventIdParam()
	@ApiOkResponse({
		type: [HazardousEventAttachmentResponseSchema],
		description: "List all attachments for the specified hazardous event.",
	})
	@ApiBadRequestResponse({ description: "`id` is not a UUID." })
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	async listAttachments(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
	) {
		return this.listHazardousEventAttachmentsUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
		});
	}

	@Post(":id/attachments/files")
	@RequirePermission("EditData")
	@UseInterceptors(
		FileInterceptor("file", {
			limits: { fileSize: MAX_ATTACHMENT_FILE_SIZE },
		}),
	)
	@ApiConsumes("multipart/form-data")
	@ApiHazardousEventIdParam()
	@ApiBody({
		schema: {
			type: "object",
			required: ["file"],
			properties: {
				file: {
					type: "string",
					format: "binary",
					description: "Physical file to upload (max 10MB)",
				},
				title: {
					type: "string",
					example: "",
					description:
						"Attachment title (defaults to original file name if omitted)",
				},
				tagIds: {
					type: "array",
					items: { type: "string", format: "uuid" },
					example: [],
					description:
						"Optional level-2 sector UUIDs from GET /api/v2/hazardous-events/taxonomy (JSON array string, comma-separated string, or repeated fields)",
				},
				id: {
					type: "string",
					format: "uuid",
					example: "",
					description: "Optional caller-supplied attachment UUID",
				},
			},
		},
	})
	@ApiCreatedResponse({
		type: HazardousEventAttachmentResponseSchema,
		description: "File attachment uploaded and saved to hazardous event.",
	})
	@ApiBadRequestResponse({
		description: "`id` is not a UUID.",
	})
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	@ApiConflictResponse({
		description: "An attachment with the specified `id` already exists.",
	})
	@ApiPayloadTooLargeResponse({
		description: "Uploaded file exceeds the 10MB maximum size.",
	})
	@ApiUnprocessableEntityResponse({
		description: "Missing file field, invalid file type, or invalid tagIds/id.",
	})
	async uploadFileAttachment(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
		@UploadedFile()
		file?: {
			fieldname: string;
			originalname: string;
			mimetype: string;
			size: number;
			buffer: Buffer;
		},
		@Body()
		body?: Record<string, unknown>,
	) {
		if (!file) {
			throw new ValidationError("file is required");
		}

		const { title, id, tagIds } = parseFileAttachmentMultipartBody(
			body,
			file.originalname,
		);

		return this.addHazardousEventAttachmentUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
			title,
			id,
			tagIds,
			file: {
				originalName: file.originalname,
				mimeType: file.mimetype || "application/octet-stream",
				buffer: file.buffer,
			},
			actingUserId: req.userId,
			auditAction: "API: Add file attachment",
		});
	}

	@Post(":id/attachments/links")
	@RequirePermission("EditData")
	@ApiHazardousEventIdParam()
	@ApiBody({ type: CreateLinkAttachmentRequest })
	@ApiCreatedResponse({
		type: HazardousEventAttachmentResponseSchema,
		description: "Link attachment saved to hazardous event.",
	})
	@ApiBadRequestResponse({
		description: "`id` is not a UUID.",
	})
	@ApiNotFoundResponse({
		description: "No hazardous event with this id in caller's tenant.",
	})
	@ApiConflictResponse({
		description: "An attachment with the specified `id` already exists.",
	})
	@ApiUnprocessableEntityResponse({
		description:
			"Request body failed validation, unsafe URL, or invalid tagIds.",
	})
	async addLinkAttachment(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventIdParam))
		params: HazardousEventIdParam,
		@Body(new ZodBodyValidationPipe(CreateLinkAttachmentRequest))
		body: CreateLinkAttachmentRequest,
	) {
		return this.addHazardousEventAttachmentUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
			id: body.id,
			type: "Link",
			title: body.title,
			url: body.url,
			tagIds: body.tagIds,
			actingUserId: req.userId,
			auditAction: "API: Add link attachment",
		});
	}

	@Get(":id/attachments/:attachmentId/download")
	@RequirePermission("ViewData")
	@ApiHazardousEventAttachmentIdParam()
	@ApiOkResponse({
		description: "Binary stream of the attachment file.",
	})
	@ApiBadRequestResponse({
		description: "`id` or `attachmentId` is not a UUID.",
	})
	@ApiNotFoundResponse({
		description:
			"No hazardous event with this id in caller's tenant, attachment not found on this event, or file missing from storage.",
	})
	async downloadAttachment(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventAttachmentIdParam))
		params: HazardousEventAttachmentIdParam,
	): Promise<StreamableFile> {
		const result = await this.downloadHazardousEventAttachmentUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
			attachmentId: params.attachmentId,
		});

		const asciiFallback = result.fileName.replace(/[^\x20-\x7E]|["\\]/g, "_");
		const encodedFileName = encodeURIComponent(result.fileName);

		return new StreamableFile(result.stream, {
			type: result.fileType,
			disposition: `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedFileName}`,
			length: result.fileSize,
		});
	}

	@Delete(":id/attachments/:attachmentId")
	@HttpCode(204)
	@RequirePermission("EditData")
	@ApiHazardousEventAttachmentIdParam()
	@ApiNoContentResponse({
		description: "Attachment successfully deleted from hazardous event.",
	})
	@ApiBadRequestResponse({
		description: "`id` or `attachmentId` is not a UUID.",
	})
	@ApiNotFoundResponse({
		description:
			"No hazardous event with this id in caller's tenant, or attachment not found on this event.",
	})
	async deleteAttachment(
		@Req() req: AuthenticatedRequest,
		@Param(new ZodValidationPipe(HazardousEventAttachmentIdParam))
		params: HazardousEventAttachmentIdParam,
	): Promise<void> {
		await this.deleteHazardousEventAttachmentUseCase.execute({
			tenantId: req.tenantId,
			hazardousEventId: params.id,
			attachmentId: params.attachmentId,
			actingUserId: req.userId,
			auditAction: "API: Delete attachment",
		});
	}
}
