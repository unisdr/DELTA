import { Injectable, Inject } from "@nestjs/common";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	ilike,
	inArray,
	isNull,
	notInArray,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Dr, Tx } from "~/db.server";
import { DRIZZLE_CLIENT } from "~/infrastructure/DrizzleProvider.server";
import { getPinoLogger } from "~/infrastructure/logging/PinoLogger.server";
import {
	pgErrorCode,
	pgErrorConstraint,
} from "~/infrastructure/pgErrorCode.server";
import { isWellFormedUuid } from "./isWellFormedUuid";
import {
	ConcurrentModificationError,
	ConflictError,
	NotFoundError,
	ValidationError,
} from "~/shared/errors";
import {
	HazardousEvent,
	type HazardousEventAttachmentProps,
	type HazardousEventFieldValueProps,
	type HazardousEventCustomFieldValueProps,
	type HazardousEventProps,
} from "../domain/HazardousEvent";
import type {
	HazardousEventRepositoryFilters,
	HazardousEventUpdateOptions,
	IHazardousEventRepository,
	SpatialObservationRecord,
} from "../application/ports/IHazardousEventRepository";
import {
	API_IMPORT_ID_CONFLICT,
	OUTGOING_EVENT_RELATIONSHIP_CONFLICT,
} from "../application/ports/IHazardousEventRepository";
import type {
	HazardousEventExportAttachment,
	HazardousEventExportRow,
} from "../application/dto/HazardousEventExportRow";
import type { Pagination } from "~/shared/types";
import { eventTable } from "~/drizzle/schema/eventTable";
import { eventRelationshipTable } from "~/drizzle/schema/eventRelationshipTable";
import { disasterEventTable } from "~/drizzle/schema/disasterEventTable";
import { divisionTable } from "~/drizzle/schema/divisionTable";
import { hazardousEventGeomTable } from "~/drizzle/schema/hazardousEventGeomTable";
import { hazardousEventDivisionTable } from "~/drizzle/schema/hazardousEventDivisionTable";
import { specificHazardTable } from "./specificHazardTable";
import { hazardClusterTable } from "./hazardClusterTable";
import { hazardTypeTable } from "./hazardTypeTable";
import { hazardousEventCausalityTable } from "./hazardousEventCausalityTable";
import { workflowInstanceTable } from "~/domains/validation-workflow/infrastructure/workflowInstanceTable";
import {
	hazardousEventTable,
	type InsertHazardousEvent,
	type SelectHazardousEvent,
} from "~/drizzle/schema/hazardousEventTable";
import { hazardousEventHazardDriverTable } from "./hazardousEventHazardDriverTable";
import { hazardousEventAttachmentTable } from "./hazardousEventAttachmentTable";
import { hazardousEventFieldValueTable } from "./hazardousEventFieldValueTable";
import { hazardousEventCustomFieldValueTable } from "./hazardousEventCustomFieldValueTable";
import {
	hazardousEventSpatialObservationTable,
	type SelectHazardousEventSpatialObservation,
} from "./hazardousEventSpatialObservationTable";
import { hazardousEventSpatialObservationGeomTable } from "./hazardousEventSpatialObservationGeomTable";
import { hazardousEventSpatialObservationDivisionTable } from "./hazardousEventSpatialObservationDivisionTable";

/** Parent-table columns only -- avoids an id collision with the joined hazardous_event table. */
const SPATIAL_OBSERVATION_COLUMNS = {
	id: hazardousEventSpatialObservationTable.id,
	hazardousEventId: hazardousEventSpatialObservationTable.hazardousEventId,
	observationTime: hazardousEventSpatialObservationTable.observationTime,
	note: hazardousEventSpatialObservationTable.note,
	createdAt: hazardousEventSpatialObservationTable.createdAt,
	updatedAt: hazardousEventSpatialObservationTable.updatedAt,
};

interface ChildCollections {
	hazardDriverIds: readonly string[];
	attachments: readonly HazardousEventAttachmentProps[];
	fieldValues: readonly HazardousEventFieldValueProps[];
	customFieldValues: readonly HazardousEventCustomFieldValueProps[];
}

const EMPTY_CHILD_COLLECTIONS: ChildCollections = {
	hazardDriverIds: [],
	attachments: [],
	fieldValues: [],
	customFieldValues: [],
};

/** A malformed id can match no row; rejected before querying so a caller's tx stays usable. */
function throwIfMalformedId(id: string): void {
	if (!isWellFormedUuid(id)) {
		throw new NotFoundError("HazardousEvent", id);
	}
}

/** Escapes a value's own literal `%`/`_` before it's wrapped in ILIKE wildcards, so an organization
 * name containing either matches itself, not a wildcard. */
function escapeLikePattern(value: string): string {
	return value.replace(/[%_\\]/g, "\\$&");
}

const DIVISION_LINK_INSERT_CHUNK = 10_000;

/** Drivers differ on whether a `json` column arrives parsed, so accept text too. */
function decodeJson(value: unknown): unknown {
	return typeof value === "string" ? (JSON.parse(value) as unknown) : value;
}

function jsonArray(value: unknown): unknown[] {
	const decoded = decodeJson(value);
	return Array.isArray(decoded) ? decoded : [];
}

function toExportObservation(
	value: unknown,
): HazardousEventExportRow["currentObservation"] {
	const decoded = decodeJson(value) as {
		observationTime: string;
		geometries: unknown;
		divisionIds: unknown;
	} | null;
	if (decoded === null || decoded === undefined) return null;
	return {
		observationTime: new Date(decoded.observationTime),
		geometries: jsonArray(decoded.geometries),
		divisionIds: jsonArray(decoded.divisionIds) as string[],
	};
}

@Injectable()
export class DrizzleHazardousEventRepository implements IHazardousEventRepository {
	constructor(@Inject(DRIZZLE_CLIENT) private readonly db: Dr) {}

	/** Strict subset of the table's columns -- excludes legacy approval/HIP/attachments-JSONB
	 * (Decision 4). Deliberately still true after design.md Decision 17 (`IHipCrosswalkPort`):
	 * the three HIP columns are now write-populated, but never read back here into the domain
	 * entity -- don't mistake that write-side change for the domain gaining a HIP field. */
	private toProps(
		row: SelectHazardousEvent,
		children: ChildCollections,
	): HazardousEventProps {
		return {
			id: row.id,
			// `?? ""` turns a legacy NULL into ValidationError on rehydration (Decision 5).
			tenantId: row.countryAccountsId ?? "",
			specificHazardId: row.specificHazardId ?? "",
			startDate: row.startDate,
			endDate: row.endDate,
			nationalSpecification: row.nationalSpecification,
			description: row.description,
			chainsExplanation: row.chainsExplanation,
			magnitude: row.magnitude,
			recordOriginator: row.recordOriginator,
			dataSource: row.dataSource,
			hazardousEventStatus: row.hazardousEventStatus,
			specificHazardLocalName: row.specificHazardLocalName,
			specificHazardNationalName: row.specificHazardNationalName,
			apiImportId: row.apiImportId,
			createdByUserId: row.createdByUserId,
			updatedByUserId: row.updatedByUserId,
			submittedByUserId: row.submittedByUserId,
			submittedAt: row.submittedAt,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
			hazardDriverIds: children.hazardDriverIds,
			attachments: children.attachments,
			fieldValues: children.fieldValues,
			customFieldValues: children.customFieldValues,
		};
	}

	/** Inverse of toProps (Decision 4); updatedAt set explicitly even when null, or Drizzle would
	 * apply the column's own default instead. Still never sets the three HIP columns (Decision
	 * 17) -- `IHipCrosswalkPort.stamp()` writes them separately, in its own UPDATE, right after
	 * this repository's own insert()/update() call. */
	private toRow(entity: HazardousEvent): InsertHazardousEvent & { id: string } {
		return {
			id: entity.id,
			countryAccountsId: entity.tenantId,
			specificHazardId: entity.specificHazardId,
			startDate: entity.startDate,
			endDate: entity.endDate,
			nationalSpecification: entity.nationalSpecification,
			description: entity.description,
			chainsExplanation: entity.chainsExplanation,
			magnitude: entity.magnitude,
			recordOriginator: entity.recordOriginator,
			dataSource: entity.dataSource,
			hazardousEventStatus: entity.hazardousEventStatus,
			specificHazardLocalName: entity.specificHazardLocalName,
			specificHazardNationalName: entity.specificHazardNationalName,
			apiImportId: entity.apiImportId,
			createdByUserId: entity.createdByUserId,
			updatedByUserId: entity.updatedByUserId,
			submittedByUserId: entity.submittedByUserId,
			submittedAt: entity.submittedAt,
			createdAt: entity.createdAt,
			updatedAt: entity.updatedAt,
		};
	}

	private toAttachmentFields(attachment: HazardousEventAttachmentProps) {
		return {
			title: attachment.title,
			type: attachment.type,
			url: attachment.url,
			tag: attachment.tag ? [...attachment.tag] : null,
			fileKey: attachment.fileKey,
			fileName: attachment.fileName,
			fileType: attachment.fileType,
			fileSize: attachment.fileSize,
		};
	}

	/** Shared by insert()/update() -- skips empty collections: `.values([])` is malformed here. */
	private async insertNonAttachmentChildren(
		tx: Tx,
		hazardousEventId: string,
		entity: HazardousEvent,
	): Promise<void> {
		if (entity.hazardDriverIds.length > 0) {
			await tx.insert(hazardousEventHazardDriverTable).values(
				entity.hazardDriverIds.map((hazardDriverId) => ({
					hazardousEventId,
					hazardDriverId,
				})),
			);
		}
		if (entity.fieldValues.length > 0) {
			await tx.insert(hazardousEventFieldValueTable).values(
				entity.fieldValues.map((fieldValue) => ({
					hazardousEventId,
					hazardTypeFieldDefinitionId: fieldValue.hazardTypeFieldDefinitionId,
					value: fieldValue.value,
				})),
			);
		}
		if (entity.customFieldValues.length > 0) {
			await tx.insert(hazardousEventCustomFieldValueTable).values(
				entity.customFieldValues.map((customFieldValue) => ({
					hazardousEventId,
					hazardTypeCustomFieldDefinitionId:
						customFieldValue.hazardTypeCustomFieldDefinitionId,
					value: customFieldValue.value,
				})),
			);
		}
	}

	private async insertAttachments(
		tx: Tx,
		hazardousEventId: string,
		attachments: readonly HazardousEventAttachmentProps[],
	): Promise<void> {
		if (attachments.length === 0) {
			return;
		}
		await tx.insert(hazardousEventAttachmentTable).values(
			attachments.map((attachment) => ({
				// Fresh UUID on insert: client/widget temp ids and reminted ids are not server UUIDs.
				id: crypto.randomUUID(),
				hazardousEventId,
				...this.toAttachmentFields(attachment),
			})),
		);
	}

	/** Partition desired attachments into owned IDs updated in place vs non-owned/duplicate IDs inserted fresh. */
	private planAttachmentSync(
		existingIds: ReadonlySet<string>,
		attachments: readonly HazardousEventAttachmentProps[],
	): {
		claimedIds: Set<string>;
		toUpdate: HazardousEventAttachmentProps[];
		toInsert: HazardousEventAttachmentProps[];
	} {
		const claimedIds = new Set<string>();
		const toUpdate: HazardousEventAttachmentProps[] = [];
		const toInsert: HazardousEventAttachmentProps[] = [];

		for (const attachment of attachments) {
			if (existingIds.has(attachment.id) && !claimedIds.has(attachment.id)) {
				claimedIds.add(attachment.id);
				toUpdate.push(attachment);
			} else {
				toInsert.push(attachment);
			}
		}

		return { claimedIds, toUpdate, toInsert };
	}

	/** Preserves existing owned attachment UUIDs and createdAt in place while reminting non-owned/new/duplicate IDs. */
	private async syncAttachments(
		tx: Tx,
		hazardousEventId: string,
		attachments: readonly HazardousEventAttachmentProps[],
		now: Date,
	): Promise<void> {
		const existingRows = await tx
			.select({ id: hazardousEventAttachmentTable.id })
			.from(hazardousEventAttachmentTable)
			.where(
				eq(hazardousEventAttachmentTable.hazardousEventId, hazardousEventId),
			);
		const existingIds = new Set(existingRows.map((row) => row.id));
		const { claimedIds, toUpdate, toInsert } = this.planAttachmentSync(
			existingIds,
			attachments,
		);

		await tx
			.delete(hazardousEventAttachmentTable)
			.where(
				claimedIds.size === 0
					? eq(hazardousEventAttachmentTable.hazardousEventId, hazardousEventId)
					: and(
							eq(
								hazardousEventAttachmentTable.hazardousEventId,
								hazardousEventId,
							),
							notInArray(hazardousEventAttachmentTable.id, [...claimedIds]),
						),
			);

		await Promise.all(
			toUpdate.map((attachment) =>
				tx
					.update(hazardousEventAttachmentTable)
					.set({
						...this.toAttachmentFields(attachment),
						updatedAt: now,
					})
					.where(
						and(
							eq(hazardousEventAttachmentTable.id, attachment.id),
							eq(
								hazardousEventAttachmentTable.hazardousEventId,
								hazardousEventId,
							),
						),
					),
			),
		);

		await this.insertAttachments(tx, hazardousEventId, toInsert);
	}

	/** Batches each child table with one `inArray` query across all ids, not per-row. `executor` must be the caller's own resolved `tx ?? this.db`, never a hard-coded `this.db` (design.md Decision 2). */
	private async loadChildCollections(
		executor: Tx,
		ids: readonly string[],
	): Promise<ReadonlyMap<string, ChildCollections>> {
		const byId = new Map<string, ChildCollections>();
		if (ids.length === 0) {
			return byId;
		}

		const [driverRows, attachmentRows, fieldValueRows, customFieldValueRows] =
			await Promise.all([
				executor
					.select({
						hazardousEventId: hazardousEventHazardDriverTable.hazardousEventId,
						hazardDriverId: hazardousEventHazardDriverTable.hazardDriverId,
					})
					.from(hazardousEventHazardDriverTable)
					.where(
						inArray(hazardousEventHazardDriverTable.hazardousEventId, [...ids]),
					),
				executor
					.select()
					.from(hazardousEventAttachmentTable)
					.where(
						inArray(hazardousEventAttachmentTable.hazardousEventId, [...ids]),
					),
				executor
					.select({
						hazardousEventId: hazardousEventFieldValueTable.hazardousEventId,
						hazardTypeFieldDefinitionId:
							hazardousEventFieldValueTable.hazardTypeFieldDefinitionId,
						value: hazardousEventFieldValueTable.value,
					})
					.from(hazardousEventFieldValueTable)
					.where(
						inArray(hazardousEventFieldValueTable.hazardousEventId, [...ids]),
					),
				executor
					.select({
						hazardousEventId:
							hazardousEventCustomFieldValueTable.hazardousEventId,
						hazardTypeCustomFieldDefinitionId:
							hazardousEventCustomFieldValueTable.hazardTypeCustomFieldDefinitionId,
						value: hazardousEventCustomFieldValueTable.value,
					})
					.from(hazardousEventCustomFieldValueTable)
					.where(
						inArray(hazardousEventCustomFieldValueTable.hazardousEventId, [
							...ids,
						]),
					),
			]);

		const forId = (id: string): ChildCollections => {
			let entry = byId.get(id);
			if (!entry) {
				entry = {
					hazardDriverIds: [],
					attachments: [],
					fieldValues: [],
					customFieldValues: [],
				};
				byId.set(id, entry);
			}
			return entry;
		};

		for (const row of driverRows) {
			const entry = forId(row.hazardousEventId);
			(entry.hazardDriverIds as string[]).push(row.hazardDriverId);
		}
		for (const row of attachmentRows) {
			const entry = forId(row.hazardousEventId);
			(entry.attachments as HazardousEventAttachmentProps[]).push({
				id: row.id,
				title: row.title,
				type: row.type,
				url: row.url,
				tag: row.tag,
				fileKey: row.fileKey,
				fileName: row.fileName,
				fileType: row.fileType,
				fileSize: row.fileSize,
			});
		}
		for (const row of fieldValueRows) {
			const entry = forId(row.hazardousEventId);
			(entry.fieldValues as HazardousEventFieldValueProps[]).push({
				hazardTypeFieldDefinitionId: row.hazardTypeFieldDefinitionId,
				value: row.value,
			});
		}
		for (const row of customFieldValueRows) {
			const entry = forId(row.hazardousEventId);
			(entry.customFieldValues as HazardousEventCustomFieldValueProps[]).push({
				hazardTypeCustomFieldDefinitionId:
					row.hazardTypeCustomFieldDefinitionId,
				value: row.value,
			});
		}

		return byId;
	}

	/** Membership built from the row's own child ids, not a fresh taxonomy lookup (Decision 5). */
	private rehydrate(
		row: SelectHazardousEvent,
		children: ChildCollections,
	): HazardousEvent {
		const validHazardDriverIds = new Set(children.hazardDriverIds);
		const validCustomFieldDefinitionIds = new Set(
			children.customFieldValues.map(
				(cfv) => cfv.hazardTypeCustomFieldDefinitionId,
			),
		);
		return HazardousEvent.create(
			this.toProps(row, children),
			validHazardDriverIds,
			validCustomFieldDefinitionIds,
		);
	}

	async findById(
		id: string,
		tenantId: string,
		tx?: Tx,
	): Promise<HazardousEvent> {
		throwIfMalformedId(id);
		const executor = tx ?? this.db;
		const rows = await executor
			.select()
			.from(hazardousEventTable)
			.where(
				and(
					eq(hazardousEventTable.id, id),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			);

		if (rows.length === 0) {
			throw new NotFoundError("HazardousEvent", id);
		}

		const children = await this.loadChildCollections(executor, [id]);
		// Unlike findAll's skip-and-log, a requested id should error, not disappear (Decision 5).
		return this.rehydrate(rows[0], children.get(id) ?? EMPTY_CHILD_COLLECTIONS);
	}

	/** Legacy's own hazardevent.ts:116-151 partial-date CASE ladder, ported verbatim per filter
	 * dimension (design.md Decision 6) -- both sides parsed at the row's own detected precision, so
	 * a year-only stored value compares at year precision against any fromDate/toDate given. */
	private dateCondition(
		column: AnyPgColumn,
		operator: ">=" | "<=",
		value: string,
	): SQL {
		const cmp = operator === ">=" ? sql`>=` : sql`<=`;
		// Safe cast: and() with 2 fixed args is never undefined, just typed loosely.
		return and(
			sql`${column} != ''`,
			sql`
				CASE
					WHEN ${column} ~ '^[0-9]{4}$' THEN TO_DATE(${column}, 'YYYY') ${cmp} TO_DATE(${value}, 'YYYY')
					WHEN ${column} ~ '^[0-9]{4}-[0-9]{1}$' THEN TO_DATE(${column}, 'YYYY-MM') ${cmp} TO_DATE(${value}, 'YYYY-MM')
					WHEN ${column} ~ '^[0-9]{4}-[0-9]{2}$' THEN TO_DATE(${column}, 'YYYY-MM') ${cmp} TO_DATE(${value}, 'YYYY-MM')
					WHEN ${column} ~ '^[0-9]{4}-[0-9]{1}-[0-9]{1}$' THEN TO_DATE(${column}, 'YYYY-MM-DD') ${cmp} TO_DATE(${value}, 'YYYY-MM-DD')
					WHEN ${column} ~ '^[0-9]{4}-[0-9]{1}-[0-9]{2}$' THEN TO_DATE(${column}, 'YYYY-MM-DD') ${cmp} TO_DATE(${value}, 'YYYY-MM-DD')
					WHEN ${column} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{1}$' THEN TO_DATE(${column}, 'YYYY-MM-DD') ${cmp} TO_DATE(${value}, 'YYYY-MM-DD')
					WHEN ${column} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN TO_DATE(${column}, 'YYYY-MM-DD') ${cmp} TO_DATE(${value}, 'YYYY-MM-DD')
				ELSE
					${column} ${cmp} ${value}
				END
			`,
		) as SQL;
	}

	/** EXISTS against this event's own workflow_instance row, ANDed with `extra` -- shared by every
	 * workflow_instance-backed filter dimension below so the `(entityId, entityType)` correlation
	 * has exactly one place to change. */
	private workflowInstanceExists(extra: SQL): SQL {
		return exists(
			this.db
				.select({ one: sql`1` })
				.from(workflowInstanceTable)
				.where(
					and(
						eq(workflowInstanceTable.entityId, hazardousEventTable.id),
						eq(workflowInstanceTable.entityType, "HE"),
						extra,
					),
				),
		);
	}

	/** One EXISTS per workflow_instance-backed dimension, not a JOIN, which would drop rows with
	 * none (design.md Decision 2). Shared by findAll/countAll so filter logic can't diverge (Risks). */
	private buildListConditions(
		tenantId: string,
		filters: HazardousEventRepositoryFilters,
	): SQL | undefined {
		const conditions = [eq(hazardousEventTable.countryAccountsId, tenantId)];

		if (filters.specificHazardId) {
			conditions.push(
				eq(hazardousEventTable.specificHazardId, filters.specificHazardId),
			);
		}

		if (filters.hazardClusterId) {
			conditions.push(
				inArray(
					hazardousEventTable.specificHazardId,
					this.db
						.select({ id: specificHazardTable.id })
						.from(specificHazardTable)
						.where(
							eq(specificHazardTable.hazardClusterId, filters.hazardClusterId),
						),
				),
			);
		}

		if (filters.hazardTypeId) {
			conditions.push(
				inArray(
					hazardousEventTable.specificHazardId,
					this.db
						.select({ id: specificHazardTable.id })
						.from(specificHazardTable)
						.innerJoin(
							hazardClusterTable,
							eq(hazardClusterTable.id, specificHazardTable.hazardClusterId),
						)
						.where(eq(hazardClusterTable.hazardTypeId, filters.hazardTypeId)),
				),
			);
		}

		if (filters.recordStatus) {
			conditions.push(
				this.workflowInstanceExists(
					eq(workflowInstanceTable.status, filters.recordStatus),
				),
			);
		}

		if (filters.allowedStatuses && filters.allowedStatuses.length > 0) {
			conditions.push(
				this.workflowInstanceExists(
					inArray(workflowInstanceTable.status, [...filters.allowedStatuses]),
				),
			);
		}

		if (filters.viewMyRecords && filters.userId) {
			// Safe cast: or() with 2 fixed args is never undefined, just typed loosely.
			conditions.push(
				or(
					eq(hazardousEventTable.createdByUserId, filters.userId),
					this.workflowInstanceExists(
						// Safe cast: or() with 3 fixed args is never undefined, just typed loosely.
						or(
							eq(workflowInstanceTable.validatedByUserId, filters.userId),
							eq(workflowInstanceTable.approvedByUserId, filters.userId),
							eq(workflowInstanceTable.publishedByUserId, filters.userId),
						) as SQL,
					),
				) as SQL,
			);
		}

		if (filters.pendingMyAction && filters.userId) {
			conditions.push(
				this.workflowInstanceExists(
					// Safe cast: and() with 2 fixed args is never undefined, just typed loosely.
					and(
						eq(workflowInstanceTable.status, "REVISION_REQUESTED"),
						eq(workflowInstanceTable.submittedByUserId, filters.userId),
					) as SQL,
				),
			);
		}

		if (filters.fromDate) {
			conditions.push(
				this.dateCondition(
					hazardousEventTable.startDate,
					">=",
					filters.fromDate,
				),
			);
		}

		if (filters.toDate) {
			conditions.push(
				this.dateCondition(hazardousEventTable.endDate, "<=", filters.toDate),
			);
		}

		if (filters.recordingOrganization) {
			conditions.push(
				ilike(
					hazardousEventTable.recordOriginator,
					`%${escapeLikePattern(filters.recordingOrganization)}%`,
				),
			);
		}

		if (filters.hazardousEventStatus) {
			conditions.push(
				eq(
					hazardousEventTable.hazardousEventStatus,
					filters.hazardousEventStatus,
				),
			);
		}

		return and(...conditions);
	}

	/** `updated_at desc, id` ordering -- matches legacy's own hazardevent.ts:244 orderBy
	 * (most-recently-updated first); `id` is a tiebreaker for deterministic pagination. */
	async findAll(
		tenantId: string,
		pagination: Pagination,
		filters: HazardousEventRepositoryFilters = {},
	): Promise<HazardousEvent[]> {
		const rows = await this.db
			.select()
			.from(hazardousEventTable)
			.where(this.buildListConditions(tenantId, filters))
			.orderBy(desc(hazardousEventTable.updatedAt), asc(hazardousEventTable.id))
			.limit(pagination.pageSize)
			.offset((pagination.page - 1) * pagination.pageSize);

		const children = await this.loadChildCollections(
			this.db,
			rows.map((row) => row.id),
		);

		const entities: HazardousEvent[] = [];
		for (const row of rows) {
			try {
				entities.push(
					this.rehydrate(row, children.get(row.id) ?? EMPTY_CHILD_COLLECTIONS),
				);
			} catch (err) {
				// Skip only invariant violations (Decision 5); anything else propagates (ADR-003).
				if (!(err instanceof ValidationError)) {
					throw err;
				}
				getPinoLogger().warn({
					msg: "hazardous_event.invariant_violation_skipped",
					id: row.id,
					err,
				});
			}
		}
		return entities;
	}

	async countAll(
		tenantId: string,
		filters: HazardousEventRepositoryFilters = {},
		tx?: Tx,
	): Promise<number> {
		// ::int required: bare count(*) is Postgres bigint, returned as a string by
		// node-postgres at runtime -- PGlite doesn't reproduce this, so don't rely on
		// these tests to catch its removal.
		const [row] = await (tx ?? this.db)
			.select({ count: sql<number>`count(*)::int` })
			.from(hazardousEventTable)
			.where(this.buildListConditions(tenantId, filters));
		// Safe: an unqualified aggregate with no GROUP BY always returns exactly one row.
		return row.count;
	}

	/** One transaction spans the `event` row, `hazardous_event` row, and all child collections (Decision 4). `(tx ?? this.db).transaction()` nests as a SAVEPOINT when `tx` is already inside an open outer transaction (design.md Decision 2). */
	async insert(entity: HazardousEvent, tx?: Tx): Promise<HazardousEvent> {
		const row = this.toRow(entity);
		const executor = tx ?? this.db;

		let inserted: SelectHazardousEvent;
		try {
			inserted = await executor.transaction(async (innerTx) => {
				// name/description left unset -- fall back to their zeroText DB default ("").
				await innerTx.insert(eventTable).values({ id: entity.id });
				const [hazardousEventRow] = await innerTx
					.insert(hazardousEventTable)
					.values(row)
					.returning();
				await this.insertNonAttachmentChildren(innerTx, entity.id, entity);
				await this.insertAttachments(innerTx, entity.id, entity.attachments);
				return hazardousEventRow;
			});
		} catch (err) {
			this.mapWriteError(err, { id: entity.id });
		}

		const children = await this.loadChildCollections(executor, [entity.id]);
		return this.rehydrate(
			inserted,
			children.get(entity.id) ?? EMPTY_CHILD_COLLECTIONS,
		);
	}

	/** Conditional UPDATE, never an upsert; child collections update only on a matched row (Decisions 2-3). */
	async update(
		entity: HazardousEvent,
		expectedUpdatedAt: Date | null,
		tx?: Tx,
		options?: HazardousEventUpdateOptions,
	): Promise<HazardousEvent> {
		const row = this.toRow(entity);
		const id = entity.id;
		const tenantId = entity.tenantId;
		const executor = tx ?? this.db;
		// id/tenantId/createdAt excluded from SET (immutable); id/tenantId below use entity directly, not row, since row's insert type allows null there.
		const {
			id: _id,
			countryAccountsId: _countryAccountsId,
			createdAt: _createdAt,
			...setFields
		} = row;
		// isNull, not eq(updatedAt, null) -- "= NULL" never matches in SQL (Decision 2).
		// No ::timestamptz cast like 5j's -- this column has no time zone (Decision 3).
		const updatedAtCondition =
			expectedUpdatedAt === null
				? isNull(hazardousEventTable.updatedAt)
				: sql`date_trunc('milliseconds', ${hazardousEventTable.updatedAt}) = date_trunc('milliseconds', ${expectedUpdatedAt.toISOString()}::timestamp)`;

		let result: SelectHazardousEvent | null;
		try {
			result = await executor.transaction(async (innerTx) => {
				const rows = await innerTx
					.update(hazardousEventTable)
					.set(setFields)
					.where(
						and(
							eq(hazardousEventTable.id, id),
							eq(hazardousEventTable.countryAccountsId, tenantId),
							updatedAtCondition,
						),
					)
					.returning();

				if (rows.length === 0) {
					return null;
				}
				await innerTx
					.delete(hazardousEventHazardDriverTable)
					.where(eq(hazardousEventHazardDriverTable.hazardousEventId, id));
				await innerTx
					.delete(hazardousEventFieldValueTable)
					.where(eq(hazardousEventFieldValueTable.hazardousEventId, id));
				await innerTx
					.delete(hazardousEventCustomFieldValueTable)
					.where(eq(hazardousEventCustomFieldValueTable.hazardousEventId, id));
				await this.insertNonAttachmentChildren(innerTx, id, entity);
				if (options?.replaceAttachments !== false) {
					await this.syncAttachments(
						innerTx,
						id,
						entity.attachments,
						entity.updatedAt ?? new Date(),
					);
				}
				return rows[0];
			});
		} catch (err) {
			this.mapWriteError(err, { id });
		}

		if (result === null) {
			return this.diagnoseUpdateConflict(id, tenantId, executor);
		}

		const children = await this.loadChildCollections(executor, [id]);
		return this.rehydrate(result, children.get(id) ?? EMPTY_CHILD_COLLECTIONS);
	}

	async touchUpdatedAt(
		id: string,
		tenantId: string,
		now: Date,
		tx: Tx,
	): Promise<void> {
		throwIfMalformedId(id);
		const nowIso = now.toISOString();
		const rows = await tx
			.update(hazardousEventTable)
			.set({
				// Truncate to ms to match JS Date precision and cast as naive ::timestamp (column type);
				// adding 1ms when current >= now prevents same-ms attachment mutations from keeping an equal updatedAt.
				updatedAt: sql`CASE
					WHEN ${hazardousEventTable.updatedAt} IS NOT NULL
						AND date_trunc('milliseconds', ${hazardousEventTable.updatedAt}) >= date_trunc('milliseconds', ${nowIso}::timestamp)
					THEN date_trunc('milliseconds', ${hazardousEventTable.updatedAt}) + interval '1 millisecond'
					ELSE date_trunc('milliseconds', ${nowIso}::timestamp)
				END`,
			})
			.where(
				and(
					eq(hazardousEventTable.id, id),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			)
			.returning({ id: hazardousEventTable.id });

		if (rows.length === 0) {
			throw new NotFoundError("HazardousEvent", id);
		}
	}

	/** Shared insert()/update() write-error mapping; always throws. */
	private mapWriteError(err: unknown, context: { id: string }): never {
		const code = pgErrorCode(err);
		if (code === "23505") {
			const constraint = pgErrorConstraint(err);
			if (constraint === "hazardous_event_api_import_id_tenant_unique") {
				throw new ConflictError(
					"HazardousEvent apiImportId already exists for this tenant",
					{ ...context, reason: API_IMPORT_ID_CONFLICT },
				);
			}
			throw new ConflictError(
				"HazardousEvent already exists for this id",
				context,
			);
		}
		if (code === "23503") {
			throw new ValidationError(
				"HazardousEvent references a nonexistent id",
				context,
			);
		}
		if (code === "22P02") {
			throw new ValidationError(
				"HazardousEvent has malformed input data",
				context,
			);
		}
		throw err;
	}

	/** Zero-row diagnostic re-read: classifies the cause, always throws, never retries. Reads via the caller's own resolved executor, not a separate connection (design.md Decision 2). */
	private async diagnoseUpdateConflict(
		id: string,
		tenantId: string,
		executor: Tx,
	): Promise<never> {
		const rows = await executor
			.select()
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, id));

		if (rows.length === 0) {
			throw new ConcurrentModificationError(
				"HazardousEvent no longer exists for this id",
				{ id },
			);
		}
		if (rows[0].countryAccountsId !== tenantId) {
			throw new ConflictError(
				"HazardousEvent id already belongs to a different tenant",
				{ id },
			);
		}
		throw new ConcurrentModificationError(
			"HazardousEvent has been modified since it was read",
			{ id },
		);
	}

	/** Replicates the legacy cleanup order (event.ts:1728), tenant-gated delete first (Decision 6); outgoing event_relationship gap is inherited, mapped to ConflictError (Decision 8). */
	async delete(id: string, tenantId: string, tx?: Tx): Promise<void> {
		// A malformed id matches no row: same no-op as no match.
		if (!isWellFormedUuid(id)) {
			return;
		}
		try {
			await (tx ?? this.db).transaction(async (innerTx) => {
				const deleted = await innerTx
					.delete(hazardousEventTable)
					.where(
						and(
							eq(hazardousEventTable.id, id),
							eq(hazardousEventTable.countryAccountsId, tenantId),
						),
					)
					.returning({ id: hazardousEventTable.id });
				if (deleted.length === 0) {
					return;
				}
				await innerTx
					.delete(eventRelationshipTable)
					.where(eq(eventRelationshipTable.childId, id));
				await innerTx.delete(eventTable).where(eq(eventTable.id, id));
			});
		} catch (err) {
			if (
				pgErrorCode(err) === "23503" &&
				pgErrorConstraint(err) === "event_relationship_parent_id_event_id_fk"
			) {
				throw new ConflictError(
					"Delete events that are caused by this event first",
					{ id, tenantId, reason: OUTGOING_EVENT_RELATIONSHIP_CONFLICT },
				);
			}
			// Other 23503 targets are pre-checked upstream; the residual race is DEF-033, not this.
			throw err;
		}
	}

	async countReferencingDisasterEvents(
		hazardousEventId: string,
		// Intentionally unused: scopes the HE side only, never filters the counted disaster_event rows.
		_tenantId: string,
		tx?: Tx,
	): Promise<number> {
		// ::int required: bare count(*) is Postgres bigint, returned as a string by
		// node-postgres at runtime -- PGlite doesn't reproduce this, so don't rely on
		// these tests to catch its removal.
		const [row] = await (tx ?? this.db)
			.select({ count: sql<number>`count(*)::int` })
			.from(disasterEventTable)
			.where(eq(disasterEventTable.hazardousEventId, hazardousEventId));
		// Safe: an unqualified aggregate with no GROUP BY always returns exactly one row.
		return row.count;
	}

	/** `SELECT ... FOR UPDATE`, scoped like findById; tx is required — a lock outside the caller's
	 * own open transaction releases the instant this statement finishes (design.md Decision 4). */
	async findByIdForUpdate(
		id: string,
		tenantId: string,
		tx: Tx,
	): Promise<HazardousEvent> {
		throwIfMalformedId(id);
		const rows = await tx
			.select()
			.from(hazardousEventTable)
			.where(
				and(
					eq(hazardousEventTable.id, id),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			)
			.for("update");

		if (rows.length === 0) {
			throw new NotFoundError("HazardousEvent", id);
		}

		const children = await this.loadChildCollections(tx, [id]);
		return this.rehydrate(rows[0], children.get(id) ?? EMPTY_CHILD_COLLECTIONS);
	}

	/** Loads geom/division rows for one observation id, geom parsed back from GeoJSON -- shared by every read path, including the post-write re-read. */
	private async loadSpatialChildren(
		executor: Tx,
		observationId: string,
	): Promise<{
		geometries: readonly unknown[];
		divisionIds: readonly string[];
	}> {
		const [geomRows, divisionRows] = await Promise.all([
			executor
				.select({
					geom: sql<string>`ST_AsGeoJSON(${hazardousEventSpatialObservationGeomTable.geom})`,
				})
				.from(hazardousEventSpatialObservationGeomTable)
				.where(
					eq(
						hazardousEventSpatialObservationGeomTable.hazardousEventSpatialObservationId,
						observationId,
					),
				),
			executor
				.select({
					divisionId: hazardousEventSpatialObservationDivisionTable.divisionId,
				})
				.from(hazardousEventSpatialObservationDivisionTable)
				.where(
					eq(
						hazardousEventSpatialObservationDivisionTable.hazardousEventSpatialObservationId,
						observationId,
					),
				),
		]);
		return {
			geometries: geomRows.map((row) => JSON.parse(row.geom) as unknown),
			divisionIds: divisionRows.map((row) => row.divisionId),
		};
	}

	private async toSpatialObservationRecord(
		executor: Tx,
		row: SelectHazardousEventSpatialObservation,
	): Promise<SpatialObservationRecord> {
		const { geometries, divisionIds } = await this.loadSpatialChildren(
			executor,
			row.id,
		);
		return {
			id: row.id,
			hazardousEventId: row.hazardousEventId,
			observationTime: row.observationTime,
			note: row.note,
			geometries,
			divisionIds,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	}

	/** Re-reads by id alone, no tenant filter -- safe because ownership was already verified earlier in the same transaction. */
	private async loadSpatialObservationById(
		executor: Tx,
		observationId: string,
	): Promise<SpatialObservationRecord> {
		const [row] = await executor
			.select(SPATIAL_OBSERVATION_COLUMNS)
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.id, observationId));
		return this.toSpatialObservationRecord(executor, row);
	}

	/** Neither spatial table carries its own tenant column, so filter via a join to hazardous_event. */
	async findCurrentSpatialObservation(
		hazardousEventId: string,
		tenantId: string,
		tx?: Tx,
	): Promise<SpatialObservationRecord | null> {
		const executor = tx ?? this.db;
		const rows = await executor
			.select(SPATIAL_OBSERVATION_COLUMNS)
			.from(hazardousEventSpatialObservationTable)
			.innerJoin(
				hazardousEventTable,
				eq(
					hazardousEventSpatialObservationTable.hazardousEventId,
					hazardousEventTable.id,
				),
			)
			.where(
				and(
					eq(
						hazardousEventSpatialObservationTable.hazardousEventId,
						hazardousEventId,
					),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			)
			.orderBy(desc(hazardousEventSpatialObservationTable.observationTime))
			.limit(1);

		if (rows.length === 0) {
			return null;
		}
		return this.toSpatialObservationRecord(executor, rows[0]);
	}

	async findSpatialObservations(
		hazardousEventId: string,
		tenantId: string,
		tx?: Tx,
	): Promise<SpatialObservationRecord[]> {
		const executor = tx ?? this.db;
		const rows = await executor
			.select(SPATIAL_OBSERVATION_COLUMNS)
			.from(hazardousEventSpatialObservationTable)
			.innerJoin(
				hazardousEventTable,
				eq(
					hazardousEventSpatialObservationTable.hazardousEventId,
					hazardousEventTable.id,
				),
			)
			.where(
				and(
					eq(
						hazardousEventSpatialObservationTable.hazardousEventId,
						hazardousEventId,
					),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			)
			.orderBy(desc(hazardousEventSpatialObservationTable.observationTime));

		return Promise.all(
			rows.map((row) => this.toSpatialObservationRecord(executor, row)),
		);
	}

	async findSpatialObservationByTime(
		hazardousEventId: string,
		observationTime: Date,
		tenantId: string,
		tx?: Tx,
	): Promise<SpatialObservationRecord | null> {
		const executor = tx ?? this.db;
		const rows = await executor
			.select(SPATIAL_OBSERVATION_COLUMNS)
			.from(hazardousEventSpatialObservationTable)
			.innerJoin(
				hazardousEventTable,
				eq(
					hazardousEventSpatialObservationTable.hazardousEventId,
					hazardousEventTable.id,
				),
			)
			.where(
				and(
					eq(
						hazardousEventSpatialObservationTable.hazardousEventId,
						hazardousEventId,
					),
					eq(
						hazardousEventSpatialObservationTable.observationTime,
						observationTime,
					),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			);

		if (rows.length === 0) {
			return null;
		}
		return this.toSpatialObservationRecord(executor, rows[0]);
	}

	/** Shared error mapping for saveSpatialObservation; a domain error thrown earlier in the same transaction has no matching PG code, so it falls through to the terminal rethrow unchanged -- one mapping call site, like insert()/update()'s own mapWriteError. */
	private mapSpatialWriteError(
		err: unknown,
		context: { hazardousEventId: string; observationTime: Date },
	): never {
		const code = pgErrorCode(err);
		if (code === "23505") {
			const constraint = pgErrorConstraint(err);
			if (
				constraint ===
				"hazardous_event_spatial_observation_event_id_time_unique"
			) {
				throw new ConflictError(
					"An observation already exists for this hazardousEventId at this observationTime",
					context,
				);
			}
			if (
				constraint ===
				"hazardous_event_spatial_observation_division_obs_div_unique"
			) {
				throw new ValidationError(
					"divisionIds must not contain duplicate values",
					context,
				);
			}
		}
		if (code === "23503") {
			// Parent-row FK: the hazardous_event row vanished between assertEventOwnedByTenant's
			// check and this insert (concurrent delete) -- same error as the ownership gate itself.
			if (
				pgErrorConstraint(err) ===
				"hazardous_event_spatial_observation_hazardous_event_id_fk"
			) {
				throw new NotFoundError("HazardousEvent", context.hazardousEventId);
			}
			throw new ValidationError(
				"SpatialObservation references a nonexistent division id",
				context,
			);
		}
		if (code === "22P02") {
			throw new ValidationError(
				"SpatialObservation has malformed input data",
				context,
			);
		}
		throw err;
	}

	/** Decision 6 step 2. @throws {NotFoundError} when hazardousEventId doesn't belong to tenantId. */
	private async assertEventOwnedByTenant(
		executor: Tx,
		hazardousEventId: string,
		tenantId: string,
	): Promise<void> {
		const ownerRows = await executor
			.select({ id: hazardousEventTable.id })
			.from(hazardousEventTable)
			.where(
				and(
					eq(hazardousEventTable.id, hazardousEventId),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			);
		if (ownerRows.length === 0) {
			throw new NotFoundError("HazardousEvent", hazardousEventId);
		}
	}

	/** DB-layer defense-in-depth, deliberately independent of DrizzleDivisionRepository's own
	 * read-path check (two separate gates, not one shared). @throws {ValidationError} naming any invalid id. */
	private async assertDivisionIdsInTenant(
		executor: Tx,
		divisionIds: readonly string[],
		tenantId: string,
		context: { hazardousEventId: string },
	): Promise<void> {
		// Distinct count, not raw length -- a duplicate divisionId is caught by the DB's own unique constraint on insert, not this tenant gate.
		const distinctDivisionIds = [...new Set(divisionIds)];
		if (distinctDivisionIds.length === 0) {
			return;
		}
		const validDivisionRows = await executor
			.select({ id: divisionTable.id })
			.from(divisionTable)
			.where(
				and(
					eq(divisionTable.countryAccountsId, tenantId),
					// One array parameter, so no id count hits the bind-parameter limit.
					sql`${divisionTable.id} = ANY(${sql.param(distinctDivisionIds)}::uuid[])`,
				),
			);
		if (validDivisionRows.length < distinctDivisionIds.length) {
			const validIds = new Set(validDivisionRows.map((row) => row.id));
			const invalid = distinctDivisionIds.filter((id) => !validIds.has(id));
			throw new ValidationError(
				`divisionIds not valid for tenant: ${invalid.join(", ")}`,
				{ ...context, tenantId, invalidDivisionIds: invalid },
			);
		}
	}

	/** Upsert-by-id, mirroring DrizzleNoticeRepository.server.ts's save(). @throws {ConflictError} on an empty RETURNING (id used by a different hazardousEventId). */
	private async upsertSpatialObservationRow(
		executor: Tx,
		hazardousEventId: string,
		observation: SpatialObservationRecord,
	): Promise<string> {
		const upserted = await executor
			.insert(hazardousEventSpatialObservationTable)
			.values({
				id: observation.id,
				hazardousEventId,
				observationTime: observation.observationTime,
				note: observation.note,
				createdAt: observation.createdAt,
				updatedAt: observation.updatedAt,
			})
			.onConflictDoUpdate({
				target: hazardousEventSpatialObservationTable.id,
				set: {
					observationTime: observation.observationTime,
					note: observation.note,
					updatedAt: observation.updatedAt,
				},
				where: eq(
					hazardousEventSpatialObservationTable.hazardousEventId,
					hazardousEventId,
				),
			})
			.returning();

		if (upserted.length === 0) {
			throw new ConflictError(
				"SpatialObservation id already used by a different hazardousEventId",
				{ id: observation.id, hazardousEventId },
			);
		}
		return upserted[0].id;
	}

	/** Delete-then-reinsert, skipping insert for an empty collection (matches insertChildCollections' own convention). */
	private async replaceSpatialChildren(
		executor: Tx,
		observationId: string,
		observation: SpatialObservationRecord,
		context: { hazardousEventId: string; observationTime: Date },
	): Promise<void> {
		await executor
			.delete(hazardousEventSpatialObservationGeomTable)
			.where(
				eq(
					hazardousEventSpatialObservationGeomTable.hazardousEventSpatialObservationId,
					observationId,
				),
			);
		await executor
			.delete(hazardousEventSpatialObservationDivisionTable)
			.where(
				eq(
					hazardousEventSpatialObservationDivisionTable.hazardousEventSpatialObservationId,
					observationId,
				),
			);

		if (observation.geometries.length > 0) {
			// Scoped here, not in mapSpatialWriteError: malformed GeoJSON raises XX000, Postgres's
			// generic internal_error -- too broad to map globally, but this insert has no other failure mode of its own.
			try {
				await executor.insert(hazardousEventSpatialObservationGeomTable).values(
					observation.geometries.map((geometry) => ({
						hazardousEventSpatialObservationId: observationId,
						geom: sql`ST_GeomFromGeoJSON(${JSON.stringify(geometry)})`,
					})),
				);
			} catch (err) {
				throw new ValidationError(
					"SpatialObservation has a malformed geometries element",
					context,
				);
			}
		}
		// Full array, not deduped -- a duplicate divisionId must reach the DB's unique constraint and be rejected, not silently collapsed.
		// Chunked: one insert is limited to 65,535 bind parameters (two per link).
		for (
			let start = 0;
			start < observation.divisionIds.length;
			start += DIVISION_LINK_INSERT_CHUNK
		) {
			await executor
				.insert(hazardousEventSpatialObservationDivisionTable)
				.values(
					observation.divisionIds
						.slice(start, start + DIVISION_LINK_INSERT_CHUNK)
						.map((divisionId) => ({
							hazardousEventSpatialObservationId: observationId,
							divisionId,
						})),
				);
		}
	}

	/** Orchestrates the ownership check, division tenant re-check, upsert-by-id, and child-collection replacement -- one resolved executor throughout (Decision 6). */
	async saveSpatialObservation(
		hazardousEventId: string,
		observation: SpatialObservationRecord,
		tenantId: string,
		tx?: Tx,
	): Promise<SpatialObservationRecord> {
		if (observation.hazardousEventId !== hazardousEventId) {
			throw new ValidationError(
				"observation.hazardousEventId must match the hazardousEventId parameter",
				{
					hazardousEventId,
					observationHazardousEventId: observation.hazardousEventId,
				},
			);
		}

		try {
			return await (tx ?? this.db).transaction(async (innerTx) => {
				await this.assertEventOwnedByTenant(
					innerTx,
					hazardousEventId,
					tenantId,
				);
				await this.assertDivisionIdsInTenant(
					innerTx,
					observation.divisionIds,
					tenantId,
					{ hazardousEventId },
				);
				const observationId = await this.upsertSpatialObservationRow(
					innerTx,
					hazardousEventId,
					observation,
				);
				await this.replaceSpatialChildren(innerTx, observationId, observation, {
					hazardousEventId,
					observationTime: observation.observationTime,
				});
				return this.loadSpatialObservationById(innerTx, observationId);
			});
		} catch (err) {
			this.mapSpatialWriteError(err, {
				hazardousEventId,
				observationTime: observation.observationTime,
			});
		}
	}

	async findIdByApiImportId(
		apiImportId: string,
		tenantId: string,
		tx?: Tx,
	): Promise<string | null> {
		if (apiImportId === "") {
			return null;
		}
		const [row] = await (tx ?? this.db)
			.select({ id: hazardousEventTable.id })
			.from(hazardousEventTable)
			.where(
				and(
					eq(hazardousEventTable.apiImportId, apiImportId),
					eq(hazardousEventTable.countryAccountsId, tenantId),
				),
			);
		return row?.id ?? null;
	}

	/** One statement, so the export is a consistent snapshot (D9); legacy columns ride along as
	 * NOD-9 fallbacks for rows Phase M has not migrated yet. */
	async findExportRows(
		tenantId: string,
		tx?: Tx,
	): Promise<HazardousEventExportRow[]> {
		const rows = await (tx ?? this.db)
			.select({
				event: hazardousEventTable,
				workflow: workflowInstanceTable,
				hazardSourceRefId: specificHazardTable.sourceRefId,
				clusterSourceRefId: hazardClusterTable.sourceRefId,
				typeSourceRefId: hazardTypeTable.sourceRefId,
				// Migrated data can hold several causes per effect; one row per event, lowest id.
				causeId: sql<string | null>`(
					SELECT min(${hazardousEventCausalityTable.causeHazardousEventId}::text)
					FROM ${hazardousEventCausalityTable}
					WHERE ${hazardousEventCausalityTable.effectHazardousEventId} = ${hazardousEventTable.id}
				)`,
				causeCount: sql<number>`(
					SELECT count(*)::int
					FROM ${hazardousEventCausalityTable}
					WHERE ${hazardousEventCausalityTable.effectHazardousEventId} = ${hazardousEventTable.id}
				)`,
				// Legacy allows several parents; the lowest id keeps the export deterministic.
				legacyParentId: sql<string | null>`(
					SELECT min(${eventRelationshipTable.parentId}::text)
					FROM ${eventRelationshipTable}
					WHERE ${eventRelationshipTable.childId} = ${hazardousEventTable.id}
				)`,
				// Latest by observation time (D9); child order is unspecified, so comparison and export sort.
				currentObservation: sql<unknown>`(
					SELECT json_build_object(
						'observationTime', ${hazardousEventSpatialObservationTable.observationTime},
						'geometries', COALESCE((
							SELECT json_agg(ST_AsGeoJSON(${hazardousEventSpatialObservationGeomTable.geom})::json)
							FROM ${hazardousEventSpatialObservationGeomTable}
							WHERE ${hazardousEventSpatialObservationGeomTable.hazardousEventSpatialObservationId} = ${hazardousEventSpatialObservationTable.id}
						), '[]'::json),
						'divisionIds', COALESCE((
							SELECT json_agg(${hazardousEventSpatialObservationDivisionTable.divisionId})
							FROM ${hazardousEventSpatialObservationDivisionTable}
							WHERE ${hazardousEventSpatialObservationDivisionTable.hazardousEventSpatialObservationId} = ${hazardousEventSpatialObservationTable.id}
						), '[]'::json)
					)
					FROM ${hazardousEventSpatialObservationTable}
					WHERE ${hazardousEventSpatialObservationTable.hazardousEventId} = ${hazardousEventTable.id}
					ORDER BY ${hazardousEventSpatialObservationTable.observationTime} DESC
					LIMIT 1
				)`,
				legacyGeometries: sql<unknown>`COALESCE((
					SELECT json_agg(ST_AsGeoJSON(${hazardousEventGeomTable.geom})::json)
					FROM ${hazardousEventGeomTable}
					WHERE ${hazardousEventGeomTable.hazardousEventId} = ${hazardousEventTable.id}
				), '[]'::json)`,
				legacyDivisionIds: sql<unknown>`COALESCE((
					SELECT json_agg(${hazardousEventDivisionTable.divisionId})
					FROM ${hazardousEventDivisionTable}
					WHERE ${hazardousEventDivisionTable.hazardousEventId} = ${hazardousEventTable.id}
				), '[]'::json)`,
				attachments: sql<unknown>`COALESCE((
					SELECT json_agg(json_build_object(
						'type', ${hazardousEventAttachmentTable.type},
						'title', ${hazardousEventAttachmentTable.title},
						'url', ${hazardousEventAttachmentTable.url},
						'tag', ${hazardousEventAttachmentTable.tag},
						'fileKey', ${hazardousEventAttachmentTable.fileKey},
						'fileType', ${hazardousEventAttachmentTable.fileType}
					))
					FROM ${hazardousEventAttachmentTable}
					WHERE ${hazardousEventAttachmentTable.hazardousEventId} = ${hazardousEventTable.id}
				), '[]'::json)`,
			})
			.from(hazardousEventTable)
			.leftJoin(
				workflowInstanceTable,
				and(
					eq(workflowInstanceTable.entityId, hazardousEventTable.id),
					eq(workflowInstanceTable.entityType, "HE"),
				),
			)
			.leftJoin(
				specificHazardTable,
				eq(specificHazardTable.id, hazardousEventTable.specificHazardId),
			)
			.leftJoin(
				hazardClusterTable,
				eq(hazardClusterTable.id, specificHazardTable.hazardClusterId),
			)
			.leftJoin(
				hazardTypeTable,
				eq(hazardTypeTable.id, hazardClusterTable.hazardTypeId),
			)
			.where(eq(hazardousEventTable.countryAccountsId, tenantId))
			.orderBy(asc(hazardousEventTable.id));

		return rows.map(({ event, workflow, ...joined }) => ({
			id: event.id,
			tenantId,
			specificHazardId: event.specificHazardId,
			apiImportId: event.apiImportId,
			status: event.status,
			nationalSpecification: event.nationalSpecification,
			startDate: event.startDate,
			endDate: event.endDate,
			description: event.description,
			chainsExplanation: event.chainsExplanation,
			magnitude: event.magnitude,
			recordOriginator: event.recordOriginator,
			hazardousEventStatus: event.hazardousEventStatus,
			dataSource: event.dataSource,
			specificHazardLocalName: event.specificHazardLocalName,
			specificHazardNationalName: event.specificHazardNationalName,
			createdByUserId: event.createdByUserId,
			updatedByUserId: event.updatedByUserId,
			createdAt: event.createdAt,
			updatedAt: event.updatedAt,
			workflowStatus: workflow?.status ?? null,
			workflowSubmittedByUserId: workflow?.submittedByUserId ?? null,
			workflowSubmittedAt: workflow?.submittedAt ?? null,
			workflowValidatedByUserId: workflow?.validatedByUserId ?? null,
			workflowValidatedAt: workflow?.validatedAt ?? null,
			workflowPublishedByUserId: workflow?.publishedByUserId ?? null,
			workflowPublishedAt: workflow?.publishedAt ?? null,
			hazardSourceRefId: joined.hazardSourceRefId,
			clusterSourceRefId: joined.clusterSourceRefId,
			typeSourceRefId: joined.typeSourceRefId,
			causeId: joined.causeId,
			causeCount: Number(joined.causeCount),
			legacyApprovalStatus: event.approvalStatus,
			legacySubmittedByUserId: event.submittedByUserId,
			legacySubmittedAt: event.submittedAt,
			legacyValidatedByUserId: event.validatedByUserId,
			legacyValidatedAt: event.validatedAt,
			legacyPublishedByUserId: event.publishedByUserId,
			legacyPublishedAt: event.publishedAt,
			legacyHipHazardId: event.hipHazardId,
			legacyHipClusterId: event.hipClusterId,
			legacyHipTypeId: event.hipTypeId,
			legacyParentId: joined.legacyParentId,
			currentObservation: toExportObservation(joined.currentObservation),
			legacyGeometries: jsonArray(joined.legacyGeometries),
			legacyDivisionIds: jsonArray(joined.legacyDivisionIds) as string[],
			attachments: jsonArray(
				joined.attachments,
			) as HazardousEventExportAttachment[],
			legacyAttachments: event.attachments,
		}));
	}
}
