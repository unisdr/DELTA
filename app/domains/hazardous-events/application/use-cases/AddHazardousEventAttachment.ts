import type { IHazardousEventRepository } from "../ports/IHazardousEventRepository";
import type {
	HazardousEventAttachmentRecord,
	HazardousEventAttachmentTag,
	HazardousEventAttachmentType,
	IHazardousEventAttachmentRepository,
} from "../ports/IHazardousEventAttachmentRepository";
import type { IHazardousEventAttachmentStorageService } from "../ports/IHazardousEventAttachmentStorageService";
import type { ISpecificHazardTaxonomyRepository } from "../ports/ISpecificHazardTaxonomyRepository";
import type { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import type { IAuditLogPort } from "~/domains/shared/audit-log/application/ports/IAuditLogPort";
import type { ILogger } from "~/shared/logging/ILogger";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import { HAZARDOUS_EVENT_AUDIT_TABLE_NAME } from "../dto/HazardousEventDto";
import { assertNonEmptyString } from "../assertNonEmptyString";
import { assertNotEditLocked } from "../assertNotEditLocked";
import { ValidationError } from "~/shared/errors";

export interface AddHazardousEventAttachmentCommand {
	tenantId: string;
	hazardousEventId: string;
	type?: HazardousEventAttachmentType;
	title?: string;
	url?: string;
	tagIds?: readonly string[];
	fileKey?: string;
	fileName?: string;
	fileType?: string;
	fileSize?: number;
	id?: string;
	file?: {
		originalName: string;
		mimeType: string;
		buffer: Buffer;
	};
	actingUserId?: string;
	auditAction?: string;
}

export interface HazardousEventAttachmentDto {
	id: string;
	hazardousEventId: string;
	type: HazardousEventAttachmentType;
	title: string;
	url: string | null;
	tag: readonly HazardousEventAttachmentTag[] | null;
	fileKey: string | null;
	fileName: string | null;
	fileType: string | null;
	fileSize: number | null;
	createdAt: string;
	updatedAt: string;
}

function requireNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new ValidationError(`${field} must be a non-empty string`);
	}
	return value;
}

function assertSafeClientFileKey(fileKey: string, tenantId: string): void {
	const normalized = fileKey.replace(/\\/g, "/");
	if (normalized.split("/").includes("..")) {
		throw new ValidationError(
			"fileKey must not contain path traversal segments",
		);
	}
	const tenantSegmentMatch = /(?:^|\/)tenant-([^/]+)(?:\/|$)/.exec(normalized);
	if (tenantSegmentMatch && tenantSegmentMatch[1] !== tenantId) {
		throw new ValidationError("fileKey cannot reference another tenant");
	}
}

function assertHttpOrHttpsUrl(value: unknown): string {
	const url = requireNonEmptyString(value, "url").trim();
	try {
		const protocol = new URL(url).protocol.toLowerCase();
		if (protocol !== "http:" && protocol !== "https:") {
			throw new ValidationError("url must use http:// or https://");
		}
		return url;
	} catch (err) {
		if (err instanceof ValidationError) throw err;
		throw new ValidationError("url must be a valid http(s) URL");
	}
}

export class AddHazardousEventAttachmentUseCase {
	constructor(
		private readonly logger: Pick<ILogger, "warn">,
		private readonly hazardousEventRepository: Pick<
			IHazardousEventRepository,
			"findById" | "touchUpdatedAt"
		>,
		private readonly attachmentRepository: IHazardousEventAttachmentRepository,
		private readonly getWorkflowInstanceByEntityUseCase: Pick<
			GetWorkflowInstanceByEntityUseCase,
			"execute"
		>,
		private readonly transactionRunner: ITransactionRunner,
		private readonly storageService?: Pick<
			IHazardousEventAttachmentStorageService,
			"storeAttachmentFile" | "deleteAttachmentFile"
		>,
		private readonly taxonomyRepository?: Pick<
			ISpecificHazardTaxonomyRepository,
			"findSectorsByIds"
		>,
		private readonly auditLogPort?: Pick<IAuditLogPort, "record">,
	) {}

	private async resolveTags(
		tagIds?: readonly string[],
	): Promise<readonly HazardousEventAttachmentTag[] | null> {
		if (!tagIds || tagIds.length === 0) {
			return null;
		}
		const uniqueIds = [...new Set(tagIds)];
		if (!this.taxonomyRepository?.findSectorsByIds) {
			throw new ValidationError("Sector taxonomy lookup is not configured");
		}
		const sectorMap = await this.taxonomyRepository.findSectorsByIds(uniqueIds);
		const missing = uniqueIds.filter((id) => !sectorMap.has(id));
		if (missing.length > 0) {
			throw new ValidationError(
				"One or more tagIds do not match a valid level-2 sector",
				{ invalidTagIds: missing },
			);
		}
		return uniqueIds.map((id) => sectorMap.get(id)!);
	}

	async execute(
		command: AddHazardousEventAttachmentCommand,
	): Promise<HazardousEventAttachmentDto> {
		assertNonEmptyString(command.tenantId, "tenantId");
		assertNonEmptyString(command.hazardousEventId, "hazardousEventId");

		// Verifies the event exists and belongs to the caller's tenant; throws NotFoundError if not.
		await this.hazardousEventRepository.findById(
			command.hazardousEventId,
			command.tenantId,
		);

		const workflow = await this.getWorkflowInstanceByEntityUseCase.execute({
			entityId: command.hazardousEventId,
			entityType: "HE",
		});
		// Before the file is stored: a refused upload must leave nothing to clean up (6n D20).
		assertNotEditLocked(workflow, command.hazardousEventId);

		const resolvedTags = await this.resolveTags(command.tagIds);

		let storedFileKey: string | undefined;
		let attachmentToInsert: Omit<
			HazardousEventAttachmentRecord,
			"createdAt" | "updatedAt"
		>;

		if (command.file) {
			if (!this.storageService) {
				throw new Error("Attachment storage service is not configured");
			}

			const stored = await this.storageService.storeAttachmentFile({
				tenantId: command.tenantId,
				hazardousEventId: command.hazardousEventId,
				originalName: command.file.originalName,
				mimeType: command.file.mimeType,
				buffer: command.file.buffer,
			});

			storedFileKey = stored.fileKey;
			attachmentToInsert = {
				id: command.id ?? crypto.randomUUID(),
				hazardousEventId: command.hazardousEventId,
				type: "File",
				title: command.title?.trim() ? command.title.trim() : stored.fileName,
				url: null,
				tag: resolvedTags,
				fileKey: stored.fileKey,
				fileName: stored.fileName,
				fileType: stored.fileType,
				fileSize: stored.fileSize,
			};
		} else if (command.type === "Link") {
			const title = requireNonEmptyString(command.title, "title").trim();
			const url = assertHttpOrHttpsUrl(command.url);

			attachmentToInsert = {
				id: command.id ?? crypto.randomUUID(),
				hazardousEventId: command.hazardousEventId,
				type: "Link",
				title,
				url,
				tag: resolvedTags,
				fileKey: null,
				fileName: null,
				fileType: null,
				fileSize: null,
			};
		} else {
			const title = requireNonEmptyString(command.title, "title");
			const fileKey = requireNonEmptyString(command.fileKey, "fileKey");
			const fileName = requireNonEmptyString(command.fileName, "fileName");
			const fileType = requireNonEmptyString(command.fileType, "fileType");

			if (
				typeof command.fileSize !== "number" ||
				!Number.isInteger(command.fileSize) ||
				command.fileSize < 0
			) {
				throw new ValidationError("fileSize must be a non-negative integer");
			}

			assertSafeClientFileKey(fileKey, command.tenantId);

			attachmentToInsert = {
				id: command.id ?? crypto.randomUUID(),
				hazardousEventId: command.hazardousEventId,
				type: "File",
				title,
				url: null,
				tag: resolvedTags,
				fileKey,
				fileName,
				fileType,
				fileSize: command.fileSize,
			};
		}

		let dto: HazardousEventAttachmentDto;
		try {
			dto = await this.transactionRunner.run(async (tx) => {
				// Lock parent and bump updatedAt before inserting so overlapping updates see a conflict (#885).
				await this.hazardousEventRepository.touchUpdatedAt(
					command.hazardousEventId,
					command.tenantId,
					new Date(),
					tx,
				);
				const record = await this.attachmentRepository.insert(
					attachmentToInsert,
					tx,
				);
				const createdDto: HazardousEventAttachmentDto = {
					id: record.id,
					hazardousEventId: record.hazardousEventId,
					type: record.type,
					title: record.title,
					url: record.url,
					tag: record.tag,
					fileKey: record.fileKey,
					fileName: record.fileName,
					fileType: record.fileType,
					fileSize: record.fileSize,
					createdAt: record.createdAt.toISOString(),
					updatedAt: record.updatedAt.toISOString(),
				};

				if (command.auditAction && command.actingUserId && this.auditLogPort) {
					await this.auditLogPort.record(
						{
							tableName: HAZARDOUS_EVENT_AUDIT_TABLE_NAME,
							recordId: command.hazardousEventId,
							userId: command.actingUserId,
							action: command.auditAction,
							oldValues: null,
							newValues: createdDto,
							countryAccountsId: command.tenantId,
						},
						tx,
					);
				}

				return createdDto;
			});
		} catch (err) {
			if (storedFileKey && this.storageService) {
				try {
					await this.storageService.deleteAttachmentFile(
						storedFileKey,
						command.tenantId,
						command.hazardousEventId,
					);
				} catch (cleanupErr) {
					// Preserve the original repository/audit error; log cleanup failure per ADR-004 (#888).
					this.logger.warn({
						msg: "hazardous_event_attachment.cleanup_failed",
						tenantId: command.tenantId,
						hazardousEventId: command.hazardousEventId,
						fileKey: storedFileKey,
						err: cleanupErr,
					});
				}
			}
			throw err;
		}

		return dto;
	}
}
