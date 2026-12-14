import {
	CreateResult,
	DeleteResult,
	ObjectWithImportId,
	UpdateResult,
} from "~/backend.server/handlers/form/form";
import { Errors, hasErrors } from "~/frontend/form";
import {
	InsertDisasterEvent,
	disasterEventTable,
	disasterEventTableConstrains,
} from "~/drizzle/schema/disasterEventTable";
import { disasterEventGeomTable } from "~/drizzle/schema/disasterEventGeomTable";
import {
	hazardousEventTable,
	InsertHazardousEvent,
	hazardousEventTableConstraits,
} from "~/drizzle/schema/hazardousEventTable";
import { hazardousEventGeomTable } from "~/drizzle/schema/hazardousEventGeomTable";
import { divisionTable } from "~/drizzle/schema/divisionTable";
import { eventRelationshipTable } from "~/drizzle/schema/eventRelationshipTable";
import { eventTable, EventInsert } from "~/drizzle/schema/eventTable";
import { DisasterEventDivisionRepository } from "~/db/queries/disasterEventDivisionRepository";
import { DisasterEventGeomRepository } from "~/db/queries/disasterEventGeomRepository";
import { HazardousEventDivisionRepository } from "~/db/queries/hazardousEventDivisionRepository";
import { HazardousEventGeomRepository } from "~/db/queries/hazardousEventGeomRepository";
import { checkConstraintError } from "./common";

import { dr, Tx } from "~/db.server";

import { eq, sql, and, getTableName, inArray } from "drizzle-orm";

import { ContentRepeaterUploadFile } from "~/components/ContentRepeater/UploadFile";
import { getRequiredAndSetToNullHipFields } from "./hip_hazard_picker";
import { parseFlexibleDate } from "../utils/dateFilters";
import { TEMP_UPLOAD_PATH } from "~/utils/paths";
import { logAudit } from "./auditLogs";
import { approvalStatusIds } from "~/frontend/approval";
import { BackendContext } from "../context";

import {
	getHazardById,
	getClusterById,
	getTypeById,
	queryHipEntity,
} from "~/backend.server/models/hip";
import { entityValidationAssignmentDeleteByEntityId } from "~/backend.server/models/entity_validation_assignment";
import { entityValidationRejectionDeleteByEntityId } from "~/backend.server/models/entity_validation_rejection";

interface TemporalValidationResult {
	isValid: boolean;
	errorMessage?: string;
	parentEventDates?: {
		startDate: string | null;
		endDate: string | null;
	};
	childEventDates?: {
		startDate: string | null;
		endDate: string | null;
	};
}

export interface HazardousEventFields
	extends
		Omit<EventInsert, "id">,
		Omit<InsertHazardousEvent, "id">,
		ObjectWithImportId {
	parent: string;
	createdByUserId: string;
	updatedByUserId: string;
	submittedByUserId: string | null;
	validatedByUserId: string | null;
	publishedByUserId: string | null;
}

type SpatialFootprintItem = {
	id?: string;
	title?: string;
	map_option?: string;
	geojson?: any;
	geographic_level?: string;
	[key: string]: unknown;
};

type GeoJsonLike = {
	type?: unknown;
	geometry?: unknown;
	features?: unknown;
	geometries?: unknown;
	[key: string]: unknown;
};

function parseSpatialFootprintItems(value: unknown): SpatialFootprintItem[] {
	if (Array.isArray(value)) {
		return value.filter((item): item is SpatialFootprintItem => !!item);
	}

	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value);
			return Array.isArray(parsed)
				? parsed.filter((item): item is SpatialFootprintItem => !!item)
				: [];
		} catch {
			return [];
		}
	}

	return [];
}

function isGeoJsonObject(value: unknown): value is GeoJsonLike {
	return !!value && typeof value === "object";
}

function isGeoJsonGeometry(value: unknown): value is GeoJsonLike {
	return isGeoJsonObject(value) && typeof value.type === "string";
}

function extractGeojsonGeometry(item: SpatialFootprintItem) {
	if (!isGeoJsonObject(item?.geojson)) {
		return null;
	}

	const geojson = item.geojson;

	if (geojson.type === "FeatureCollection") {
		const features = Array.isArray(geojson.features) ? geojson.features : [];
		const geometries = features
			.map((feature) => {
				if (!isGeoJsonObject(feature)) {
					return null;
				}

				return isGeoJsonGeometry(feature.geometry) ? feature.geometry : null;
			})
			.filter((geometry): geometry is GeoJsonLike => geometry !== null);

		if (geometries.length === 0) {
			return null;
		}

		if (geometries.length === 1) {
			return geometries[0];
		}

		return {
			type: "GeometryCollection",
			geometries,
		};
	}

	if (geojson.type === "Feature") {
		return isGeoJsonGeometry(geojson.geometry) ? geojson.geometry : null;
	}

	if (isGeoJsonGeometry(geojson.geometry)) {
		return geojson.geometry;
	}

	if (isGeoJsonGeometry(geojson)) {
		return geojson;
	}

	return null;
}

async function syncDisasterEventSpatialFootprint(
	tx: Tx,
	disasterEventId: string,
	spatialFootprintValue: unknown,
) {
	const items = parseSpatialFootprintItems(spatialFootprintValue);
	const mapCoordinateItems = items.filter(
		(item) => item.map_option === "Map coordinates",
	);
	const geographicItems = items.filter(
		(item) => item.map_option === "Geographic level",
	);

	await DisasterEventGeomRepository.deleteByDisasterEventId(
		disasterEventId,
		tx,
	);
	await DisasterEventDivisionRepository.deleteByDisasterEventId(
		disasterEventId,
		tx,
	);

	if (mapCoordinateItems.length > 0) {
		await DisasterEventGeomRepository.createMany(
			mapCoordinateItems
				.map((item) => {
					const geometry = extractGeojsonGeometry(item);
					if (!geometry) {
						return null;
					}

					return {
						disasterEventId,
						title: typeof item.title === "string" ? item.title : null,
						geom: sql`ST_MakeValid(ST_GeomFromGeoJSON(${JSON.stringify(geometry)}))`,
					};
				})
				.filter((item): item is NonNullable<typeof item> => item !== null),
			tx,
		);
	}

	if (geographicItems.length > 0) {
		const divisionIds = Array.from(
			new Set(
				geographicItems
					.map((item) => String(item?.geojson?.properties?.division_id ?? ""))
					.filter((value) => value.length > 0),
			),
		);

		if (divisionIds.length > 0) {
			const validDivisions = await tx
				.select({ id: divisionTable.id })
				.from(divisionTable)
				.where(inArray(divisionTable.id, divisionIds));

			const validDivisionIds = new Set(validDivisions.map((row) => row.id));
			const rows = geographicItems
				.map((item) => String(item?.geojson?.properties?.division_id ?? ""))
				.filter((value) => validDivisionIds.has(value))
				.map((divisionId) => ({
					disasterEventId,
					divisionId,
				}));

			if (rows.length > 0) {
				await DisasterEventDivisionRepository.createMany(rows, tx);
			}
		}
	}
}

async function loadDisasterEventSpatialFootprint(
	tx: Tx,
	disasterEventId: string,
) {
	const [geomRows, divisionRows] = await Promise.all([
		tx
			.select({
				id: disasterEventGeomTable.id,
				title: disasterEventGeomTable.title,
				geom: sql<string>`ST_AsGeoJSON(${disasterEventGeomTable.geom})`,
			})
			.from(disasterEventGeomTable)
			.where(eq(disasterEventGeomTable.disasterEventId, disasterEventId)),
		DisasterEventDivisionRepository.getByDisasterEventId(disasterEventId, tx),
	]);

	const divisionIds = divisionRows.map(
		(row: { divisionId: string }) => row.divisionId,
	);
	const divisionDetails = divisionIds.length
		? await tx
				.select({
					id: divisionTable.id,
					name: divisionTable.name,
					geojson: divisionTable.geojson,
					importId: divisionTable.importId,
					nationalId: divisionTable.nationalId,
					level: divisionTable.level,
				})
				.from(divisionTable)
				.where(inArray(divisionTable.id, divisionIds))
		: [];

	const divisionsById = new Map(
		divisionDetails.map((row: (typeof divisionDetails)[number]) => [
			row.id,
			row,
		]),
	);

	const mapCoordinates = geomRows
		.map((row: (typeof geomRows)[number]) => {
			if (!row.geom || typeof row.geom !== "string") {
				return null;
			}

			try {
				const geometry = JSON.parse(row.geom);
				return {
					id: row.id,
					title: row.title,
					map_option: "Map coordinates",
					geojson: {
						type: "Feature",
						geometry,
						properties: {},
					},
				};
			} catch {
				return null;
			}
		})
		.filter((item): item is NonNullable<typeof item> => item !== null);

	const geographic = divisionRows
		.map((row: { divisionId: string }) => divisionsById.get(row.divisionId))
		.filter((division): division is NonNullable<typeof division> => !!division)
		.map((division: NonNullable<(typeof divisionDetails)[number]>) => {
			const geojson = division.geojson as any;
			const nameObject = division.name as Record<string, string> | null;
			const title =
				nameObject?.en || Object.values(nameObject || {})[0] || division.id;
			const divisionProperties = {
				division_id: division.id,
				division_ids: [division.id],
				import_id: division.importId,
				national_id: division.nationalId,
				level: division.level,
				name: division.name,
			};
			const geographicGeojson =
				geojson && typeof geojson === "object"
					? {
							...(geojson.type === "Feature"
								? geojson
								: { type: "Feature", geometry: geojson, properties: {} }),
							properties: {
								...((geojson as any)?.properties || {}),
								...divisionProperties,
							},
						}
					: {
							type: "Feature",
							geometry: null,
							properties: divisionProperties,
						};

			return {
				id: `geographic-${division.id}`,
				title,
				map_option: "Geographic level",
				division_id: division.id,
				geographic_level: title,
				geojson: geographicGeojson,
			};
		});

	return [...mapCoordinates, ...geographic];
}

async function syncHazardousEventSpatialFootprint(
	tx: Tx,
	hazardousEventId: string,
	spatialFootprintValue: unknown,
) {
	const items = parseSpatialFootprintItems(spatialFootprintValue);
	const mapCoordinateItems = items.filter(
		(item) => item.map_option === "Map coordinates",
	);
	const geographicItems = items.filter(
		(item) => item.map_option === "Geographic level",
	);

	await HazardousEventGeomRepository.deleteByHazardousEventId(
		hazardousEventId,
		tx,
	);
	await HazardousEventDivisionRepository.deleteByHazardousEventId(
		hazardousEventId,
		tx,
	);

	if (mapCoordinateItems.length > 0) {
		await HazardousEventGeomRepository.createMany(
			mapCoordinateItems
				.map((item) => {
					const geometry = extractGeojsonGeometry(item);
					if (!geometry) {
						return null;
					}

					return {
						hazardousEventId,
						title: typeof item.title === "string" ? item.title : null,
						geom: sql`ST_MakeValid(ST_GeomFromGeoJSON(${JSON.stringify(geometry)}))`,
					};
				})
				.filter((item): item is NonNullable<typeof item> => item !== null),
			tx,
		);
	}

	if (geographicItems.length > 0) {
		const divisionIds = Array.from(
			new Set(
				geographicItems
					.map((item) => String(item?.geojson?.properties?.division_id ?? ""))
					.filter((value) => value.length > 0),
			),
		);

		if (divisionIds.length > 0) {
			const validDivisions = await tx
				.select({ id: divisionTable.id })
				.from(divisionTable)
				.where(inArray(divisionTable.id, divisionIds));

			const validDivisionIds = new Set(validDivisions.map((row) => row.id));
			const rows = geographicItems
				.map((item) => String(item?.geojson?.properties?.division_id ?? ""))
				.filter((value) => validDivisionIds.has(value))
				.map((divisionId) => ({
					hazardousEventId,
					divisionId,
				}));

			if (rows.length > 0) {
				await HazardousEventDivisionRepository.createMany(rows, tx);
			}
		}
	}
}

async function loadHazardousEventSpatialFootprint(
	tx: Tx,
	hazardousEventId: string,
) {
	const [geomRows, divisionRows] = await Promise.all([
		tx
			.select({
				id: hazardousEventGeomTable.id,
				title: hazardousEventGeomTable.title,
				geom: sql<string>`ST_AsGeoJSON(${hazardousEventGeomTable.geom})`,
			})
			.from(hazardousEventGeomTable)
			.where(eq(hazardousEventGeomTable.hazardousEventId, hazardousEventId)),
		HazardousEventDivisionRepository.getByHazardousEventId(
			hazardousEventId,
			tx,
		),
	]);

	const divisionIds = divisionRows.map(
		(row: { divisionId: string }) => row.divisionId,
	);
	const divisionDetails = divisionIds.length
		? await tx
				.select({
					id: divisionTable.id,
					name: divisionTable.name,
					geojson: divisionTable.geojson,
					importId: divisionTable.importId,
					nationalId: divisionTable.nationalId,
					level: divisionTable.level,
				})
				.from(divisionTable)
				.where(inArray(divisionTable.id, divisionIds))
		: [];

	const divisionsById = new Map(
		divisionDetails.map((row: (typeof divisionDetails)[number]) => [
			row.id,
			row,
		]),
	);

	const mapCoordinates = geomRows
		.map((row: (typeof geomRows)[number]) => {
			if (!row.geom || typeof row.geom !== "string") {
				return null;
			}

			try {
				const geometry = JSON.parse(row.geom);
				return {
					id: row.id,
					title: row.title,
					map_option: "Map coordinates",
					geojson: {
						type: "Feature",
						geometry,
						properties: {},
					},
				};
			} catch {
				return null;
			}
		})
		.filter((item): item is NonNullable<typeof item> => item !== null);

	const geographic = divisionRows
		.map((row: { divisionId: string }) => divisionsById.get(row.divisionId))
		.filter((division): division is NonNullable<typeof division> => !!division)
		.map((division: NonNullable<(typeof divisionDetails)[number]>) => {
			const geojson = division.geojson as any;
			const nameObject = division.name as Record<string, string> | null;
			const title =
				nameObject?.en || Object.values(nameObject || {})[0] || division.id;

			return {
				id: `geographic-${division.id}`,
				title,
				map_option: "Geographic level",
				geographic_level: title,
				geojson:
					geojson && typeof geojson === "object"
						? {
								...(geojson.type === "Feature"
									? geojson
									: { type: "Feature", geometry: geojson, properties: {} }),
								properties: {
									...((geojson as any)?.properties || {}),
									division_id: division.id,
									division_ids: [division.id],
									import_id: division.importId,
									national_id: division.nationalId,
									level: division.level,
									name: division.name,
								},
							}
						: null,
			};
		});

	return [...mapCoordinates, ...geographic];
}

export function validate(
	ctx: BackendContext,
	fields: Partial<HazardousEventFields>,
): Errors<HazardousEventFields> {
	let errors: Errors<HazardousEventFields> = {};
	errors.fields = {};

	let requiredHip = getRequiredAndSetToNullHipFields(fields);
	if (requiredHip) {
		if (requiredHip == "type") {
			errors.fields.hipHazardId = [
				ctx.t({
					code: "hip.hip_type_required",
					msg: "HIP type is required",
				}),
			];
		} else if (requiredHip == "cluster") {
			errors.fields.hipHazardId = [
				ctx.t({
					code: "hip.hip_cluster_required",
					msg: "HIP cluster is required",
				}),
			];
		} else {
			throw new Error("unknown field: " + requiredHip);
		}
	}

	// Validation start/end date: when updating date, all two fields must be available in the partial
	if (fields.startDate || fields.endDate) {
		if (!("startDate" in fields)) {
			errors.fields.startDate = [
				ctx.t({
					code: "common.field_required_null",
					msg: "Field is required. Otherwise set the value to null.",
				}),
			];
		}
		if (!("endDate" in fields)) {
			errors.fields.endDate = [
				ctx.t({
					code: "common.field_required_null",
					msg: "Field is required. Otherwise set the value to null.",
				}),
			];
		}
		if (
			fields.startDate &&
			fields.endDate &&
			fields.startDate > fields.endDate
		) {
			errors.fields.startDate = [
				ctx.t({
					code: "common.field_start_before_end",
					msg: "Field start must be before end.",
				}),
			];
		}
	}

	// validation recordOriginator
	if (!fields.recordOriginator || !("recordOriginator" in fields)) {
		errors.fields.recordOriginator = [
			ctx.t({
				code: "common.field_required",
				msg: "Field is required.",
			}),
		];
	}

	return errors;
}

export async function hazardousEventCreate(
	ctx: BackendContext,
	tx: Tx,
	fields: HazardousEventFields,
): Promise<CreateResult<HazardousEventFields>> {
	let errors = validate(ctx, fields);
	if (hasErrors(errors)) {
		return { ok: false, errors: errors };
	}

	let eventId = "";

	const res = await tx
		.insert(eventTable)
		.values({})
		.returning({ id: eventTable.id });
	eventId = res[0].id;

	// Ensure parent belongs to same tenant if specified
	if (fields.parent) {
		const parentEvent = await tx
			.select({ countryAccountsId: hazardousEventTable.countryAccountsId })
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, fields.parent));

		if (parentEvent.length === 0) {
			return {
				ok: false,
				errors: {
					fields: {
						parent: [
							ctx.t({
								code: "events.parent_event_not_found",
								msg: "Parent event not found",
							}),
						],
					},
					form: [],
				},
			};
		}

		if (parentEvent[0].countryAccountsId !== fields.countryAccountsId) {
			return {
				ok: false,
				errors: {
					fields: {
						parent: [
							ctx.t({
								code: "events.cannot_reference_other_country",
								msg: "Cannot reference events from other countries",
							}),
						],
					},
					form: [],
				},
			};
		}
	}

	let values = {
		...fields,
	};
	const spatialFootprintValue = (fields as any).spatialFootprint;
	const { spatialFootprint: _ignoredSpatialFootprint, ...insertValues } =
		values as any;
	try {
		const [insertedHazardousEvent] = await tx
			.insert(hazardousEventTable)
			.values({
				...insertValues,
				id: eventId,
				createdAt: sql`CURRENT_TIMESTAMP`,
			})
			.returning();

		await syncHazardousEventSpatialFootprint(
			tx,
			insertedHazardousEvent.id,
			spatialFootprintValue,
		);

		const createByUserId = fields.createdByUserId;
		if (createByUserId) {
			logAudit({
				tableName: getTableName(hazardousEventTable),
				recordId: insertedHazardousEvent.id,
				action: "Create hazardous event",
				newValues: JSON.stringify(insertedHazardousEvent),
				oldValues: null,
				userId: createByUserId,
			});
		}

		if (res.length > 0) {
			await processAndSaveAttachments(
				hazardousEventTable,
				tx,
				eventId,
				Array.isArray(fields?.attachments) ? fields.attachments : [],
				"hazardous-event",
				fields.countryAccountsId,
			);
		}
	} catch (error: any) {
		let res = checkConstraintError(error, hazardousEventTableConstraits);
		if (res) {
			return res;
		}
		throw error;
	}

	if (fields.parent) {
		await tx.insert(eventRelationshipTable).values({
			parentId: fields.parent,
			childId: eventId,
			type: "caused_by",
		});
	}

	return { ok: true, id: eventId };
}

/**
 * Creates a user-friendly error message for cycle detection
 */
function createCycleErrorMessage(
	childId: string,
	potentialParentId: string,
	childDescription?: string | null,
	parentDescription?: string | null,
	hasExistingChain?: boolean,
): string {
	// Create user-friendly names from descriptions or fallback to IDs
	const childName = childDescription
		? childDescription.length > 50
			? childDescription.substring(0, 50) + "..."
			: childDescription
		: `Event ${childId.substring(0, 8)}`;

	const parentName = parentDescription
		? parentDescription.length > 50
			? parentDescription.substring(0, 50) + "..."
			: parentDescription
		: `Event ${potentialParentId.substring(0, 8)}`;

	const baseMessage = `Cannot set '${parentName}' as the cause of '${childName}' because it would create a circular relationship.`;

	if (hasExistingChain) {
		// TODO: TRANSLATE: uses base mesasge needs review on how to translate better
		// Indirect cycle - there's already a chain from parent to child
		return `${baseMessage} This would create a loop because '${childName}' already leads back to '${parentName}' through existing relationships. Please select a different parent event.`;
	} else {
		// Direct cycle - direct relationship exists
		return `${baseMessage} This would create a loop because '${childName}' already leads back to '${parentName}'. Please select a different parent event.`;
	}
}

// TODO: TRANSLATE: translate this by converting err to func that accepts ctx
export const RelationCycleError = {
	code: "ErrRelationCycle",
	message:
		"Event relation cycle not allowed. This event or one of it's children, is set as the parent.",
};

/**
 * Updates a hazardous event with full validation pipeline.
 *
 * Steps:
 * 1. Validate form fields
 * 2. Check country account exists
 * 3. Fetch old record (for comparison and audit)
 * 4. If parent changed:
 *    a. Self-reference check (parent !== id)
 *    b. Tenant ownership check (parent belongs to same country)
 *    c. Cycle detection via recursive CTE (`checkForCycle`)
 *    d. Temporal causality validation (parent must start before child)
 * 5. Delete old parent relationship, insert new one
 * 6. Update the event record
 * 7. Log audit trail
 * 8. Process attachments
 *
 * Uses `tx.transaction(async (tx) => {...})` to create a sub-transaction within
 * the passed transaction, allowing the parent caller to roll back on error.
 */
export async function hazardousEventUpdate(
	ctx: BackendContext,
	tx: Tx,
	id: string,
	fields: Partial<HazardousEventFields>,
): Promise<UpdateResult<HazardousEventFields>> {
	const validationErrors = validate(ctx, fields);
	const errors: Errors<HazardousEventFields> = {
		...validationErrors,
		form: [...(validationErrors.form || [])],
	};

	if (!fields.countryAccountsId) {
		if (!errors.form) errors.form = [];
		errors.form.push(
			ctx.t({
				code: "common.user_no_country_accounts",
				msg: "User has no country accounts.",
			}),
		);
		return { ok: false, errors };
	}

	// 1. Get old record for validation and audit logging
	const [oldRecord] = await tx
		.select()
		.from(hazardousEventTable)
		.where(
			and(
				eq(hazardousEventTable.id, id),
				eq(hazardousEventTable.countryAccountsId, fields.countryAccountsId),
			),
		);

	if (!oldRecord) {
		if (!errors.form) errors.form = [];
		errors.form.push(
			ctx.t(
				{
					code: "common.record_not_found",
					msg: "Record with id {id} does not exist",
				},
				{ id },
			),
		);
		return { ok: false, errors };
	}

	// 2. Pre-transaction validation
	if (fields.parent !== undefined) {
		// 2.1 Self-reference check
		if (fields.parent === id) {
			errors.fields = errors.fields || {};
			errors.fields.parent = [
				{
					code: "ErrSelfReference",
					message: ctx.t({
						code: "events.cannot_set_self_as_parent",
						msg: "Cannot set an event as its own parent",
					}),
				},
			];
			return { ok: false, errors };
		}

		// 2.2 Tenant ownership check for parent assignment
		if (fields.parent) {
			const [parentEvent] = await tx
				.select({ countryAccountsId: hazardousEventTable.countryAccountsId })
				.from(hazardousEventTable)
				.where(eq(hazardousEventTable.id, fields.parent));

			if (!parentEvent) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrParentNotFound",
						message: ctx.t({
							code: "events.parent_event_not_found",
							msg: "Parent event not found",
						}),
					},
				];
				return { ok: false, errors };
			}

			if (parentEvent.countryAccountsId !== oldRecord.countryAccountsId) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrCrossTenantReference",
						message: ctx.t({
							code: "events.cannot_reference_other_country",
							msg: "Cannot reference events from other countries",
						}),
					},
				];
				return { ok: false, errors };
			}

			// 2.3 Cycle detection check
			const cycleCheck = await checkForCycle(tx, id, fields.parent);
			if (cycleCheck.has_cycle) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrRelationCycle",
						message: createCycleErrorMessage(
							id,
							fields.parent,
							cycleCheck.child_description,
							cycleCheck.parent_description,
							cycleCheck.has_existing_chain,
						),
					},
				];
				return { ok: false, errors };
			}

			// 2.4 Temporal validation - ensure parent starts before or at same time as child
			const temporalCheck = await validateTemporalCausality(
				ctx,
				tx,
				id,
				fields.parent,
			);
			if (!temporalCheck.isValid) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrTemporalCausality",
						message:
							temporalCheck.errorMessage ||
							ctx.t({
								code: "events.invalid_temporal_relationship",
								msg: "Invalid temporal relationship between events",
							}),
					},
				];
				return { ok: false, errors };
			}
		}
	}

	// All validations passed, proceed with transaction
	return await tx.transaction(async (tx) => {
		try {
			const spatialFootprintValue = (fields as any).spatialFootprint;
			const {
				spatialFootprint: _ignoredSpatialFootprint,
				countryAccountsId: _ignoredCountryAccountsId,
				...updateValues
			} = fields as any;

			// 3. Handle parent relationship updates if needed
			if (fields.parent !== undefined) {
				// Delete existing parent relationship if any
				await tx
					.delete(eventRelationshipTable)
					.where(
						and(
							eq(eventRelationshipTable.childId, id),
							eq(eventRelationshipTable.type, "caused_by"),
						),
					);

				// Only insert if parent is not null
				if (fields.parent) {
					await tx.insert(eventRelationshipTable).values({
						parentId: fields.parent,
						childId: id,
						type: "caused_by",
					});
				}
			}

			// 3. Update the hazardous event
			const [updatedHazardousEvent] = await tx
				.update(hazardousEventTable)
				.set({
					...updateValues,
					updatedAt: sql`CURRENT_TIMESTAMP`,
				})
				.where(
					and(
						eq(hazardousEventTable.id, id),
						eq(hazardousEventTable.countryAccountsId, fields.countryAccountsId!),
					),
				)
				.returning();

			await syncHazardousEventSpatialFootprint(
				tx,
				updatedHazardousEvent.id,
				spatialFootprintValue,
			);

			const updatedByUserId = fields.updatedByUserId;
			if (updatedByUserId) {
				logAudit({
					tableName: getTableName(hazardousEventTable),
					recordId: updatedHazardousEvent.id,
					action: "Update hazardous event",
					newValues: updatedHazardousEvent,
					oldValues: oldRecord,
					userId: updatedByUserId,
				});
			}

			// 5. Process attachments
			if (Array.isArray(fields?.attachments)) {
				await processAndSaveAttachments(
					hazardousEventTable,
					tx,
					id,
					fields.attachments,
					"hazardous-event",
					oldRecord.countryAccountsId,
				);
			}

			return { ok: true };
		} catch (error: any) {
			const constraintError = checkConstraintError(
				error,
				hazardousEventTableConstraits,
			);
			if (constraintError) {
				return constraintError;
			}
			throw error;
		}
	});
}

export async function hazardousEventUpdateApprovalStatus(
	id: string,
	status: approvalStatusIds,
): Promise<UpdateResult<HazardousEventFields>> {
	await dr
		.update(hazardousEventTable)
		.set({ approvalStatus: status, updatedAt: sql`CURRENT_TIMESTAMP` })
		.where(eq(hazardousEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function hazardousEventUpdateApprovalStatusOnGoing(
	id: string,
	status: "draft" | "waiting-for-validation" | "needs-revision",
): Promise<UpdateResult<HazardousEventFields>> {
	await dr
		.update(hazardousEventTable)
		.set({
			approvalStatus: status,
			submittedByUserId: null,
			submittedAt: null,
			validatedByUserId: null,
			validatedAt: null,
			publishedByUserId: null,
			publishedAt: null,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(hazardousEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function hazardousEventUpdateApprovalStatusNeedRevision(
	id: string,
): Promise<UpdateResult<HazardousEventFields>> {
	await dr
		.update(hazardousEventTable)
		.set({
			approvalStatus: "needs-revision",
			validatedByUserId: null,
			validatedAt: null,
			publishedByUserId: null,
			publishedAt: null,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(hazardousEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function hazardousEventUpdateApprovalStatusValidate(
	id: string,
	validatedByUserId: string,
): Promise<UpdateResult<HazardousEventFields>> {
	await dr
		.update(hazardousEventTable)
		.set({
			approvalStatus: "validated",
			validatedByUserId: validatedByUserId,
			validatedAt: sql`CURRENT_TIMESTAMP`,
			publishedByUserId: null,
			publishedAt: null,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(hazardousEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function hazardousEventUpdateApprovalStatusPublish(
	id: string,
	publishedByUserId: string,
): Promise<UpdateResult<HazardousEventFields>> {
	await dr
		.update(hazardousEventTable)
		.set({
			approvalStatus: "published",
			validatedByUserId: publishedByUserId,
			validatedAt: sql`CURRENT_TIMESTAMP`,
			publishedByUserId: publishedByUserId,
			publishedAt: sql`CURRENT_TIMESTAMP`,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(hazardousEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function hazardousEventUpdateByIdAndCountryAccountsId(
	ctx: BackendContext,
	tx: Tx,
	id: string,
	countryAccountsId: string,
	fields: Partial<HazardousEventFields>,
): Promise<UpdateResult<HazardousEventFields>> {
	const validationErrors = validate(ctx, fields);
	const errors: Errors<HazardousEventFields> = {
		...validationErrors,
		form: [...(validationErrors.form || [])],
	};

	// 1. Get old record for validation and audit logging
	const [oldRecord] = await tx
		.select()
		.from(hazardousEventTable)
		.where(
			and(
				eq(hazardousEventTable.id, id),
				eq(hazardousEventTable.countryAccountsId, countryAccountsId),
			),
		);

	if (!oldRecord) {
		if (!errors.form) errors.form = [];
		errors.form.push(
			ctx.t(
				{
					code: "common.record_not_found_or_no_access",
					msg: "Record with id {id} does not exist or you don't have access.",
				},
				{ id },
			),
		);
		return { ok: false, errors };
	}

	// 2. Pre-transaction validation
	if (fields.parent !== undefined) {
		// 2.1 Self-reference check
		if (fields.parent === id) {
			errors.fields = errors.fields || {};
			errors.fields.parent = [
				{
					code: "ErrSelfReference",
					message: ctx.t({
						code: "events.cannot_set_self_as_parent",
						msg: "Cannot set an event as its own parent",
					}),
				},
			];
			return { ok: false, errors };
		}

		// 2.2 Tenant ownership check for parent assignment
		if (fields.parent) {
			const [parentEvent] = await tx
				.select({ countryAccountsId: hazardousEventTable.countryAccountsId })
				.from(hazardousEventTable)
				.where(eq(hazardousEventTable.id, fields.parent));

			if (!parentEvent) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrParentNotFound",
						message: ctx.t({
							code: "events.parent_event_not_found",
							msg: "Parent event not found",
						}),
					},
				];
				return { ok: false, errors };
			}

			if (parentEvent.countryAccountsId !== oldRecord.countryAccountsId) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrCrossTenantReference",
						message: ctx.t({
							code: "events.cannot_reference_other_country",
							msg: "Cannot reference events from other countries",
						}),
					},
				];
				return { ok: false, errors };
			}

			// 2.3 Cycle detection check
			const cycleCheck = await checkForCycle(tx, id, fields.parent);
			if (cycleCheck.has_cycle) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrRelationCycle",
						message: createCycleErrorMessage(
							id,
							fields.parent,
							cycleCheck.child_description,
							cycleCheck.parent_description,
							cycleCheck.has_existing_chain,
						),
					},
				];
				return { ok: false, errors };
			}

			// 2.4 Temporal validation - ensure parent starts before or at same time as child
			const temporalCheck = await validateTemporalCausality(
				ctx,
				tx,
				id,
				fields.parent,
			);
			if (!temporalCheck.isValid) {
				errors.fields = errors.fields || {};
				errors.fields.parent = [
					{
						code: "ErrTemporalCausality",
						message:
							temporalCheck.errorMessage ||
							ctx.t({
								code: "events.invalid_temporal_relationship",
								msg: "Invalid temporal relationship between events",
							}),
					},
				];
				return { ok: false, errors };
			}
		}
	}

	// All validations passed, proceed with transaction
	return await tx.transaction(async (tx) => {
		try {
			const spatialFootprintValue = (fields as any).spatialFootprint;
			const {
				spatialFootprint: _ignoredSpatialFootprint,
				countryAccountsId: _ignoredCountryAccountsId,
				...updateValues
			} = fields as any;

			// 3. Handle parent relationship updates if needed
			if (fields.parent !== undefined) {
				// Delete existing parent relationship if any
				await tx
					.delete(eventRelationshipTable)
					.where(
						and(
							eq(eventRelationshipTable.childId, id),
							eq(eventRelationshipTable.type, "caused_by"),
						),
					);

				// Only insert if parent is not null
				if (fields.parent) {
					await tx.insert(eventRelationshipTable).values({
						parentId: fields.parent,
						childId: id,
						type: "caused_by",
					});
				}
			}

			// 3. Update the hazardous event
			const [updatedHazardousEvent] = await tx
				.update(hazardousEventTable)
				.set({
					...updateValues,
					updatedAt: sql`CURRENT_TIMESTAMP`,
				})
				.where(
					and(
						eq(hazardousEventTable.id, id),
						eq(hazardousEventTable.countryAccountsId, countryAccountsId),
					),
				)
				.returning();

			await syncHazardousEventSpatialFootprint(
				tx,
				updatedHazardousEvent.id,
				spatialFootprintValue,
			);

			// 5. Process attachments
			if (Array.isArray(fields?.attachments)) {
				await processAndSaveAttachments(
					hazardousEventTable,
					tx,
					id,
					fields.attachments,
					"hazardous-event",
					oldRecord.countryAccountsId,
				);
			}

			return { ok: true };
		} catch (error: any) {
			const constraintError = checkConstraintError(
				error,
				hazardousEventTableConstraits,
			);
			if (constraintError) {
				return constraintError;
			}
			throw error;
		}
	});
}

interface CycleCheckResult {
	has_cycle: boolean;
	cycle_path?: string[];
	event_names?: Record<string, string>;
	child_description?: string | null;
	parent_description?: string | null;
	has_existing_chain?: boolean;
}

/**
 * Detects whether setting a parent-child relationship would create a cycle.
 *
 * Uses a recursive CTE that traverses the `event_relationship` table starting from
 * the potential parent, building up a path array. Two termination conditions:
 * 1. The child ID is found in the path (cycle detected)
 * 2. The path exceeds 10 elements (safety limit to prevent infinite recursion)
 *
 * The `NOT er.parent_id = ANY(cc.path)` condition prevents revisiting nodes already
 * in the path — this is a non-standard cycle prevention pattern that works because
 * the path array tracks all visited parent IDs.
 *
 * Also fetches event descriptions to produce user-friendly error messages showing
 * which events are involved in the cycle.
 */
async function checkForCycle(
	tx: Tx,
	childId: string,
	potentialParentId: string,
): Promise<CycleCheckResult> {
	// Get event descriptions for better error messages
	const eventDescriptions = await tx
		.select({
			id: hazardousEventTable.id,
			description: hazardousEventTable.description,
		})
		.from(hazardousEventTable)
		.where(
			sql`${hazardousEventTable.id} = ${childId} OR ${hazardousEventTable.id} = ${potentialParentId}`,
		);

	const descriptionMap = eventDescriptions.reduce(
		(acc, event) => {
			acc[event.id] = event.description;
			return acc;
		},
		{} as Record<string, string | null>,
	);

	// Check for cycles using recursive query
	const result = await tx.execute(sql`
        WITH RECURSIVE cycle_check AS (
            -- Start from the potential parent
            SELECT child_id, parent_id, ARRAY[child_id] as path
            FROM event_relationship
            WHERE child_id = ${potentialParentId}
            
            UNION ALL
            
            -- Recursively find all parents
            SELECT er.child_id, er.parent_id, cc.path || er.parent_id
            FROM event_relationship er
            JOIN cycle_check cc ON er.child_id = cc.parent_id
            WHERE 
                -- Stop if we find the original child (cycle) or if the path gets too long
                NOT er.parent_id = ANY(cc.path) AND 
                array_length(cc.path, 1) < 10
        )
        -- Check if the child appears in any parent's ancestry
        SELECT EXISTS (
            SELECT 1 FROM cycle_check 
            WHERE ${childId} = ANY(path) OR parent_id = ${childId}
            LIMIT 1
        ) as has_cycle;
    `);

	// Return better error information
	if (result.rows[0]?.has_cycle) {
		return {
			has_cycle: true,
			cycle_path: [childId, potentialParentId],
			event_names: {
				[childId]:
					descriptionMap[childId] || `Event ${childId.substring(0, 8)}`,
				[potentialParentId]:
					descriptionMap[potentialParentId] ||
					`Event ${potentialParentId.substring(0, 8)}`,
			},
			child_description: descriptionMap[childId],
			parent_description: descriptionMap[potentialParentId],
			has_existing_chain: true, // Assume existing chain since cycle was detected
		};
	}

	return { has_cycle: false };
}

interface TemporalValidationResult {
	isValid: boolean;
	errorMessage?: string;
	parentEventDates?: {
		startDate: string | null;
		endDate: string | null;
	};
	childEventDates?: {
		startDate: string | null;
		endDate: string | null;
	};
}

/**
 * Validates that a parent event's start date is not after the child's start date
 * @param tx Database transaction
 * @param childId ID of the child event
 * @param parentId ID of the potential parent event
 * @returns Validation result with status and error message if invalid
 */
async function validateTemporalCausality(
	ctx: BackendContext,
	tx: Tx,
	childId: string,
	parentId: string,
): Promise<TemporalValidationResult> {
	// Get event dates and descriptions for both events
	const events = await tx
		.select({
			id: hazardousEventTable.id,
			startDate: hazardousEventTable.startDate,
			endDate: hazardousEventTable.endDate,
			description: hazardousEventTable.description,
		})
		.from(hazardousEventTable)
		.where(
			sql`${hazardousEventTable.id} = ${childId} OR ${hazardousEventTable.id} = ${parentId}`,
		);

	const parentEvent = events.find((e) => e.id === parentId);
	const childEvent = events.find((e) => e.id === childId);

	if (!parentEvent || !childEvent) {
		return {
			isValid: false,
			errorMessage: ctx.t({
				code: "events.events_not_found",
				msg: "One or both events could not be found",
			}),
		};
	}

	// Parse dates using the existing flexible date parser
	const parentStartDate = parentEvent.startDate
		? parseFlexibleDate(parentEvent.startDate.toString())
		: null;
	const childStartDate = childEvent.startDate
		? parseFlexibleDate(childEvent.startDate.toString())
		: null;

	// If either date is missing, we can't validate temporally
	if (!parentStartDate || !childStartDate) {
		return {
			isValid: true, // Don't block if dates aren't set
			parentEventDates: {
				startDate: parentStartDate,
				endDate: parentEvent.endDate?.toString() || null,
			},
			childEventDates: {
				startDate: childStartDate,
				endDate: childEvent.endDate?.toString() || null,
			},
		};
	}

	// Normalize dates for comparison
	const normalizedParent = normalizeDateForComparison(parentStartDate);
	const normalizedChild = normalizeDateForComparison(childStartDate);

	// Parent must start before or at the same time as child
	const isValid = normalizedParent <= normalizedChild;

	return {
		isValid,
		errorMessage: !isValid
			? createTemporalErrorMessage(
					parentEvent.description || `Event ${parentId.substring(0, 8)}`,
					childEvent.description || `Event ${childId.substring(0, 8)}`,
					parentStartDate,
					childStartDate,
				)
			: undefined,
		parentEventDates: {
			startDate: parentStartDate,
			endDate: parentEvent.endDate?.toString() || null,
		},
		childEventDates: {
			startDate: childStartDate,
			endDate: childEvent.endDate?.toString() || null,
		},
	};
}

/**
 * Normalizes dates to a consistent format for comparison
 * @param dateStr Date string in YYYY, YYYY-MM, or YYYY-MM-DD format
 * @returns Date string in YYYY-MM-DD format for comparison
 */
function normalizeDateForComparison(dateStr: string): string {
	// If already in YYYY-MM-DD format, return as-is
	if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
		return dateStr;
	}

	// For YYYY-MM format, add day as 01
	if (/^\d{4}-\d{2}$/.test(dateStr)) {
		return `${dateStr}-01`;
	}

	// For YYYY format, add month and day as 01-01
	if (/^\d{4}$/.test(dateStr)) {
		return `${dateStr}-01-01`;
	}

	// For any other format, try to parse it as a date
	const date = new Date(dateStr);
	if (!isNaN(date.getTime())) {
		return date.toISOString().split("T")[0];
	}

	// If we can't parse it, return as-is (will likely fail comparison)
	return dateStr;
}

/**
 * Creates a user-friendly error message for temporal validation failures
 */
function createTemporalErrorMessage(
	parentName: string,
	childName: string,
	parentStartDate: string,
	childStartDate: string,
): string {
	const formatDateForDisplay = (dateStr: string): string => {
		if (/^\d{4}$/.test(dateStr)) return `the year ${dateStr}`;
		if (/^\d{4}-\d{2}$/.test(dateStr)) return `${dateStr}`;
		return new Date(dateStr).toLocaleDateString();
	};

	const parentDisplay = formatDateForDisplay(parentStartDate);
	const childDisplay = formatDateForDisplay(childStartDate);

	return `Timeline conflict: '${parentName}' started in ${parentDisplay}, but '${childName}' started in ${childDisplay}. A parent event must occur before or at the same time as the event it causes. Please select a parent event that starts earlier or on the same date.`;
}

export async function hazardousEventIdByImportId(tx: Tx, importId: string) {
	const res = await tx
		.select({
			id: hazardousEventTable.id,
		})
		.from(hazardousEventTable)
		.where(eq(hazardousEventTable.apiImportId, importId));
	if (res.length == 0) {
		return null;
	}
	return res[0].id;
}
export async function hazardousEventIdByImportIdAndCountryAccountsId(
	tx: Tx,
	importId: string,
	countryAccountsId: string,
) {
	const res = await tx
		.select({
			id: hazardousEventTable.id,
		})
		.from(hazardousEventTable)
		.where(
			and(
				eq(hazardousEventTable.apiImportId, importId),
				eq(hazardousEventTable.countryAccountsId, countryAccountsId),
			),
		);
	if (res.length == 0) {
		return null;
	}
	return res[0].id;
}

export type HazardousEventBasicInfoViewModel = Exclude<
	Awaited<ReturnType<typeof hazardousEventBasicInfoById>>,
	undefined
>;

export async function hazardousEventBasicInfoById(
	ctx: BackendContext,
	id: string,
	countryAccountsId?: string,
) {
	const whereClause = countryAccountsId
		? and(
				eq(hazardousEventTable.id, id),
				eq(hazardousEventTable.countryAccountsId, countryAccountsId),
			)
		: eq(hazardousEventTable.id, id);
	const event = await dr.query.hazardousEventTable.findFirst({
		where: whereClause,
		with: {
			countryAccount: {
				with: {
					country: true,
				},
			},
		},
	});

	if (!event) return null;

	const hazard = event.hipHazardId
		? await getHazardById(ctx, event.hipHazardId)
		: null;

	const cluster = event.hipClusterId
		? await getClusterById(ctx, event.hipClusterId)
		: null;

	// hip_type_id is now nullable -- same guard as hipHazardId/hipClusterId above.
	const type = event.hipTypeId ? await getTypeById(ctx, event.hipTypeId) : null;

	return {
		...event,
		hipHazard: hazard ?? undefined,
		hipCluster: cluster ?? undefined,
		hipType: type ?? undefined,
	};
}

export type HazardousEventViewModel = Exclude<
	Awaited<ReturnType<typeof hazardousEventById>>,
	undefined
>;

export async function hazardousEventById(
	ctx: BackendContext,
	id: string,
	countryAccountsId?: string,
) {
	const whereClause = countryAccountsId
		? and(
				eq(hazardousEventTable.id, id),
				eq(hazardousEventTable.countryAccountsId, countryAccountsId),
			)
		: eq(hazardousEventTable.id, id); // For public/system access

	const hazardousEvent = await dr.query.hazardousEventTable.findFirst({
		where: whereClause,
		with: {
			event: {
				with: {
					// ps (event table parents) -> p (parent)-> he (hazardous events) (
					ps: {
						with: {
							p: {
								columns: { id: true },
							},
						},
					},
					// cs (event table children) -> c (child)-> he (hazardous events) (
					cs: {
						with: {
							c: {
								columns: { id: true },
							},
						},
					},
				},
			},
		},
	});

	const basicInfo = (id: string) =>
		hazardousEventBasicInfoById(ctx, id, countryAccountsId);

	if (!hazardousEvent) {
		throw new Error("hazardous event not found");
	}
	const spatialFootprint = await loadHazardousEventSpatialFootprint(dr, id);
	const event = hazardousEvent.event;
	if (!event) {
		const selfInfo = await basicInfo(id);
		if (!selfInfo) {
			throw new Error("hazardous event not found");
		}
		return {
			...selfInfo,
			spatialFootprint,
			parent: null,
			children: [],
		};
	}

	const parentHazardId: string | null =
		event.ps && event.ps.length > 0 ? (event.ps[0].p.id ?? null) : null;

	const childHazardIds: string[] = event.cs ? event.cs.map((c) => c.c.id) : [];

	const [selfInfo, parentInfo, ...childrenInfo] = await Promise.all([
		basicInfo(id),
		parentHazardId ? basicInfo(parentHazardId) : null,
		...childHazardIds.map((id) => basicInfo(id)).filter((info) => info != null),
	]);
	if (!selfInfo) {
		throw new Error("hazardous event not found");
	}

	return {
		...selfInfo,
		spatialFootprint,
		parent: parentInfo,
		children: childrenInfo.filter((info) => info !== null),
	};
}

export async function hazardousEventDelete(
	ctx: BackendContext,
	id: string,
	countryAccountsId: string,
): Promise<DeleteResult> {
	try {
		// First check if there are any disaster events linked to this hazard event
		const linkedDisasterEvents = await dr
			.select()
			.from(disasterEventTable)
			.where(and(eq(disasterEventTable.hazardousEventId, id)));

		if (linkedDisasterEvents.length > 0) {
			return {
				ok: false,
				error: ctx.t({
					code: "hazardous_event.cannot_delete_linked_to_disaster",
					msg: "Cannot delete hazard event because it is linked to one or more disaster events. Please delete the associated disaster events first.",
				}),
			};
		}

		const whereClause = and(
			eq(hazardousEventTable.id, id),
			eq(hazardousEventTable.countryAccountsId, countryAccountsId),
		);

		// Check if the record exists before deleting
		const [existingRecord] = await dr
			.select()
			.from(hazardousEventTable)
			.where(whereClause);

		if (!existingRecord && countryAccountsId) {
			return {
				ok: false,
				error: "Record not found or access denied",
			};
		}

		await dr.transaction(async (tx) => {
			await entityValidationAssignmentDeleteByEntityId(
				id,
				"hazardous_event",
				tx,
			);
			await entityValidationRejectionDeleteByEntityId(
				id,
				"hazardous_event",
				tx,
			);

			await tx
				.delete(hazardousEventTable)
				.where(and(eq(hazardousEventTable.id, id)));

			await tx
				.delete(eventRelationshipTable)
				.where(eq(eventRelationshipTable.childId, String(id)));

			await tx.delete(eventTable).where(eq(eventTable.id, String(id)));
		});
	} catch (error: any) {
		if (
			error?.code === "23503" &&
			error?.message.includes("event_relationship_parent_id_event_id_fk")
		) {
			return {
				ok: false,
				error: ctx.t({
					code: "hazardous_event.delete_cause_events_first",
					msg: "Delete events that are caused by this event first",
				}),
			};
		} else {
			throw error;
		}
	}
	return { ok: true };
}

export interface DisasterEventFields
	extends Omit<EventInsert, "id">, Omit<InsertDisasterEvent, "id"> {
	createdByUserId?: string;
	updatedByUserId?: string;
}

export async function disasterEventCreate(
	ctx: BackendContext,
	tx: Tx,
	fields: DisasterEventFields,
): Promise<CreateResult<DisasterEventFields>> {
	let errors: Errors<DisasterEventFields> = {};
	errors.fields = {};
	errors.form = [];

	// Ensure hazardous event belongs to the same tenant if specified
	if (fields.hazardousEventId) {
		const hazardousEvent = await tx
			.select({ countryAccountsId: hazardousEventTable.countryAccountsId })
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, fields.hazardousEventId));

		if (hazardousEvent.length === 0) {
			return {
				ok: false,
				errors: {
					fields: {
						hazardousEventId: [
							ctx.t({
								code: "hazardous_event.not_found",
								msg: "Hazardous event not found",
							}),
						],
					},
					form: [],
				},
			};
		}

		if (hazardousEvent[0].countryAccountsId !== fields.countryAccountsId) {
			return {
				ok: false,
				errors: {
					fields: {
						hazardousEventId: [
							ctx.t({
								code: "hazardous_event.cannot_reference_other_tenant",
								msg: "Cannot reference hazardous events from other country instances of DELTA",
							}),
						],
					},
					form: [],
				},
			};
		}
	}

	let eventId = "";

	const res = await tx
		.insert(eventTable)
		.values({})
		.returning({ id: eventTable.id });
	eventId = res[0].id;

	const spatialFootprintValue = (fields as any).spatialFootprint;
	const { spatialFootprint: _ignoredSpatialFootprint, ...values } =
		fields as any;
	try {
		const [insertedDisasterEvent] = await tx
			.insert(disasterEventTable)
			.values({
				...values,
				id: eventId,
			})
			.returning();

		await syncDisasterEventSpatialFootprint(
			tx,
			insertedDisasterEvent.id,
			spatialFootprintValue,
		);

		const createdByUserId = fields.createdByUserId;
		if (createdByUserId) {
			logAudit({
				tableName: getTableName(disasterEventTable),
				recordId: insertedDisasterEvent.id,
				action: "Create disaster event",
				newValues: JSON.stringify(insertedDisasterEvent),
				oldValues: null,
				userId: createdByUserId,
			});
		}
	} catch (error: any) {
		let res = checkConstraintError(error, disasterEventTableConstrains);
		if (res) {
			return res;
		}
		throw error;
	}

	if (res.length > 0) {
		// no-op: disaster event attachments are no longer stored in disaster_event.attachments
	}

	return { ok: true, id: eventId };
}

export async function disasterEventUpdate(
	ctx: BackendContext,
	tx: Tx,
	id: string,
	fields: Partial<DisasterEventFields>,
): Promise<UpdateResult<DisasterEventFields>> {
	let errors: Errors<DisasterEventFields> = {};
	errors.fields = {};
	errors.form = [];
	if (hasErrors(errors)) {
		return { ok: false, errors: errors };
	}
	fields.countryAccountsId;
	if (!fields.countryAccountsId) {
		return {
			ok: false,
			errors: {
				fields: {},
				form: [
					ctx.t({
						code: "common.user_no_instance_assigned",
						msg: "User has no instance assigned to.",
					}),
				],
			},
		};
	}

	const [oldRecord] = await tx
		.select({ id: disasterEventTable.id })
		.from(disasterEventTable)
		.where(
			and(
				eq(disasterEventTable.id, id),
				eq(disasterEventTable.countryAccountsId, fields.countryAccountsId),
			),
		);

	if (!oldRecord) {
		return {
			ok: false,
			errors: {
				fields: {},
				form: [
					ctx.t({
						code: "disaster_event.no_permission_update",
						msg: "You don't have permission to update this disaster event",
					}),
				],
			},
		};
	}

	if (fields.hazardousEventId) {
		const linkedHazardousEvent = await tx
			.select({ id: hazardousEventTable.id })
			.from(hazardousEventTable)
			.where(
				and(
					eq(hazardousEventTable.id, fields.hazardousEventId),
					eq(hazardousEventTable.countryAccountsId, fields.countryAccountsId),
				),
			)
			.limit(1);

		if (linkedHazardousEvent.length === 0) {
			return {
				ok: false,
				errors: {
					fields: {},
					form: [
						ctx.t({
							code: "disaster_event.invalid_hazardous_event_reference",
							msg: "Invalid hazardous event reference for this instance",
						}),
					],
				},
			};
		}
	}

	try {
		const spatialFootprintValue = (fields as any).spatialFootprint;
		const { spatialFootprint: _ignoredSpatialFootprint, ...updateValues } =
			fields as any;
		const [updatedDisasterEvent] = await tx
			.update(disasterEventTable)
			.set({
				...updateValues,
				updatedAt: sql`CURRENT_TIMESTAMP`,
			})
			.where(
				and(
					eq(disasterEventTable.id, id),
					eq(disasterEventTable.countryAccountsId, fields.countryAccountsId),
				),
			)
			.returning();

		await syncDisasterEventSpatialFootprint(
			tx,
			updatedDisasterEvent.id,
			spatialFootprintValue,
		);

		const updatedByUserId = fields.updatedByUserId;
		if (updatedByUserId) {
			logAudit({
				tableName: getTableName(disasterEventTable),
				recordId: updatedDisasterEvent.id,
				action: "Update disaster event",
				newValues: updatedDisasterEvent,
				oldValues: oldRecord,
				userId: updatedByUserId,
			});
		}

		// no-op: disaster event attachments are no longer stored in disaster_event.attachments
	} catch (error: any) {
		let res = checkConstraintError(error, disasterEventTableConstrains);
		if (res) {
			return res;
		}
		throw error;
	}

	return { ok: true };
}

export async function disasterEventUpdateByIdAndCountryAccountsId(
	ctx: BackendContext,
	tx: Tx,
	id: string,
	countryAccountsId: string,
	fields: Partial<DisasterEventFields>,
): Promise<UpdateResult<DisasterEventFields>> {
	let errors: Errors<DisasterEventFields> = {};
	errors.fields = {};
	errors.form = [];
	if (hasErrors(errors)) {
		return { ok: false, errors: errors };
	}

	const event = await tx
		.select({ id: disasterEventTable.id })
		.from(disasterEventTable)
		.where(
			and(
				eq(disasterEventTable.id, id),
				eq(disasterEventTable.countryAccountsId, countryAccountsId),
			),
		);

	if (event.length === 0) {
		return {
			ok: false,
			errors: {
				fields: {},
				form: [
					ctx.t({
						code: "disaster_event.no_permission_update",
						msg: "You don't have permission to update this disaster event",
					}),
				],
			},
		};
	}

	if (fields.hazardousEventId) {
		const linkedHazardousEvent = await tx
			.select({ id: hazardousEventTable.id })
			.from(hazardousEventTable)
			.where(
				and(
					eq(hazardousEventTable.id, fields.hazardousEventId),
					eq(hazardousEventTable.countryAccountsId, countryAccountsId),
				),
			)
			.limit(1);

		if (linkedHazardousEvent.length === 0) {
			return {
				ok: false,
				errors: {
					fields: {},
					form: [
						ctx.t({
							code: "disaster_event.invalid_hazardous_event_reference",
							msg: "Invalid hazardous event reference for this instance",
						}),
					],
				},
			};
		}
	}

	try {
		const spatialFootprintValue = (fields as any).spatialFootprint;
		const {
			spatialFootprint: _ignoredSpatialFootprint,
			countryAccountsId: _ignoredCountryAccountsId,
			...updateValues
		} = fields as any;
		const [updatedDisasterEvent] = await tx
			.update(disasterEventTable)
			.set({
				...updateValues,
				updatedAt: sql`CURRENT_TIMESTAMP`,
			})
			.where(
				and(
					eq(disasterEventTable.id, id),
					eq(disasterEventTable.countryAccountsId, countryAccountsId),
				),
			)
			.returning();

		await syncDisasterEventSpatialFootprint(
			tx,
			updatedDisasterEvent.id,
			spatialFootprintValue,
		);

		// no-op: disaster event attachments are no longer stored in disaster_event.attachments
	} catch (error: any) {
		let res = checkConstraintError(error, disasterEventTableConstrains);
		if (res) {
			return res;
		}
		throw error;
	}

	return { ok: true };
}

export async function disasterEventUpdateApprovalStatus(
	id: string,
	status: approvalStatusIds,
): Promise<UpdateResult<DisasterEventFields>> {
	await dr
		.update(disasterEventTable)
		.set({ approvalStatus: status, updatedAt: sql`CURRENT_TIMESTAMP` })
		.where(eq(disasterEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function disasterEventUpdateApprovalStatusOnGoing(
	id: string,
	status: "draft" | "waiting-for-validation" | "needs-revision",
): Promise<UpdateResult<DisasterEventFields>> {
	await dr
		.update(disasterEventTable)
		.set({
			approvalStatus: status,
			submittedByUserId: null,
			submittedAt: null,
			validatedByUserId: null,
			validatedAt: null,
			publishedByUserId: null,
			publishedAt: null,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(disasterEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function disasterEventUpdateApprovalStatusNeedRevision(
	id: string,
): Promise<UpdateResult<DisasterEventFields>> {
	await dr
		.update(disasterEventTable)
		.set({
			approvalStatus: "needs-revision",
			validatedByUserId: null,
			validatedAt: null,
			publishedByUserId: null,
			publishedAt: null,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(disasterEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function disasterEventUpdateApprovalStatusValidate(
	id: string,
	validatedByUserId: string,
): Promise<UpdateResult<DisasterEventFields>> {
	await dr
		.update(disasterEventTable)
		.set({
			approvalStatus: "validated",
			validatedByUserId: validatedByUserId,
			validatedAt: sql`CURRENT_TIMESTAMP`,
			publishedByUserId: null,
			publishedAt: null,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(disasterEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function disasterEventUpdateApprovalStatusPublish(
	id: string,
	publishedByUserId: string,
): Promise<UpdateResult<DisasterEventFields>> {
	await dr
		.update(disasterEventTable)
		.set({
			approvalStatus: "published",
			validatedByUserId: publishedByUserId,
			validatedAt: sql`CURRENT_TIMESTAMP`,
			publishedByUserId: publishedByUserId,
			publishedAt: sql`CURRENT_TIMESTAMP`,
			updatedAt: sql`CURRENT_TIMESTAMP`,
		})
		.where(eq(disasterEventTable.id, id))
		.returning();

	return { ok: true };
}

export async function disasterEventIdByImportId(tx: Tx, importId: string) {
	const res = await tx
		.select({
			id: disasterEventTable.id,
		})
		.from(disasterEventTable)
		.where(and(eq(disasterEventTable.apiImportId, importId)));
	if (res.length == 0) {
		return null;
	}
	return res[0].id;
}
export async function disasterEventIdByImportIdAndCountryAccountsId(
	tx: Tx,
	importId: string,
	countryAccountsId: string,
) {
	const res = await tx
		.select({
			id: disasterEventTable.id,
		})
		.from(disasterEventTable)
		.where(
			and(
				eq(disasterEventTable.apiImportId, importId),
				eq(disasterEventTable.countryAccountsId, countryAccountsId),
			),
		);
	if (res.length == 0) {
		return null;
	}
	return res[0].id;
}

export type DisasterEventViewModel = Exclude<
	Awaited<ReturnType<typeof disasterEventById>>,
	undefined
>;

export async function disasterEventById(ctx: BackendContext, id: any) {
	if (typeof id !== "string") {
		throw new Error("Invalid ID: must be a string");
	}

	const disasterEvent = await dr.query.disasterEventTable.findFirst({
		where: and(eq(disasterEventTable.id, id)),
	});

	if (!disasterEvent) {
		throw new Error("Id is invalid");
	}

	// Then load related data in separate queries to avoid argument limit
	const [hazardousEvent, hipEntity, event] = await Promise.all([
		disasterEvent.hazardousEventId
			? dr.query.hazardousEventTable.findFirst({
					where: eq(hazardousEventTable.id, disasterEvent.hazardousEventId),
				})
			: Promise.resolve(null),
		queryHipEntity(
			ctx,
			disasterEvent.hipHazardId,
			disasterEvent.hipClusterId,
			disasterEvent.hipTypeId,
		),
		dr.query.eventTable.findFirst({
			where: eq(eventTable.id, id),
		}),
	]);

	const hipHazard =
		disasterEvent.hipHazardId && hipEntity ? hipEntity : undefined;
	const hipCluster =
		!disasterEvent.hipHazardId && disasterEvent.hipClusterId && hipEntity
			? hipEntity
			: undefined;
	const hipType =
		!disasterEvent.hipHazardId &&
		!disasterEvent.hipClusterId &&
		disasterEvent.hipTypeId &&
		hipEntity
			? hipEntity
			: undefined;

	const spatialFootprint = await loadDisasterEventSpatialFootprint(dr, id);

	return {
		...disasterEvent,
		spatialFootprint,
		hazardousEvent: hazardousEvent || undefined,
		hipHazard: hipHazard || undefined,
		hipCluster: hipCluster || undefined,
		hipType: hipType || undefined,
		event: event || undefined,
		disasterEvent: {
			...disasterEvent,
			spatialFootprint,
		}, // Self-reference for backward compatibility
	};
}

export type DisasterEventBasicInfoViewModel = Exclude<
	Awaited<ReturnType<typeof disasterEventBasicInfoById>>,
	undefined
>;

export async function disasterEventBasicInfoById(
	id: any,
	countryAccountsId?: string,
) {
	if (typeof id !== "string") {
		throw new Error("Invalid ID: must be a string");
	}
	const res = await dr.query.disasterEventTable.findFirst({
		where: countryAccountsId
			? and(
					eq(disasterEventTable.id, id),
					eq(disasterEventTable.countryAccountsId, countryAccountsId),
				)
			: eq(disasterEventTable.id, id),
	});
	return res;
}

export async function disasterEventDelete(
	ctx: BackendContext,
	id: string,
	countryAccountsId: string,
): Promise<DeleteResult> {
	// Verify the event belongs to the tenant before deleting
	const event = await dr
		.select({ id: disasterEventTable.id })
		.from(disasterEventTable)
		.where(
			and(
				eq(disasterEventTable.id, id),
				eq(disasterEventTable.countryAccountsId, countryAccountsId),
			),
		);

	if (event.length === 0) {
		return {
			ok: false,
			error: ctx.t({
				code: "disaster_event.no_permission_delete",
				msg: "You don't have permission to delete this disaster event",
			}),
		};
	}

	await dr.transaction(async (tx) => {
		await entityValidationAssignmentDeleteByEntityId(id, "disaster_event", tx);
		await entityValidationRejectionDeleteByEntityId(id, "disaster_event", tx);

		await DisasterEventDivisionRepository.deleteByDisasterEventId(id, tx);
		await DisasterEventGeomRepository.deleteByDisasterEventId(id, tx);

		await tx
			.delete(disasterEventTable)
			.where(
				and(
					eq(disasterEventTable.id, id),
					eq(disasterEventTable.countryAccountsId, countryAccountsId),
				),
			);

		await tx.delete(eventTable).where(eq(eventTable.id, id));
	});
	return { ok: true };
}

async function processAndSaveAttachments(
	tableObj: any,
	tx: Tx,
	resourceId: string,
	attachmentsData: any[],
	directory: string,
	countryAccountsId?: string | null,
) {
	if (!attachmentsData) return;
	if (!countryAccountsId && attachmentsData.length === 0) return;

	const save_path = `/uploads/${directory}/${resourceId}`;
	const save_path_temp = TEMP_UPLOAD_PATH;

	// Process the attachments data
	const processedAttachments = ContentRepeaterUploadFile.save(
		attachmentsData,
		save_path_temp,
		save_path,
		undefined,
		countryAccountsId ?? undefined,
	);

	// Update the `attachments` field in the database
	await tx
		.update(tableObj)
		.set({
			attachments: processedAttachments || [], // Ensure it defaults to an empty array if undefined
		})
		.where(eq(tableObj.id, resourceId));
}
