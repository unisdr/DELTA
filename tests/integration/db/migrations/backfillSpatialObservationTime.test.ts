import "../setup";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dr } from "~/db.server";
import { countriesTable } from "../testSchema/countriesTable";
import { countryAccounts } from "../testSchema/countryAccounts";
import { eventTable } from "../testSchema/eventTable";
import { hazardousEventSpatialObservationTable } from "../testSchema/hazardousEventSpatialObservationTable";
import { hazardousEventTable } from "../testSchema/hazardousEventTable";
import { toSpatialObservationDto } from "~/domains/hazardous-events/application/dto/SpatialObservationDto";
import { DrizzleHazardousEventRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server";

const MIGRATION_PATH = resolve(
	import.meta.dirname,
	"../../../../app/drizzle/migrations/20261210164500_backfill_spatial_observation_time.sql",
);

const repository = new DrizzleHazardousEventRepository(dr);

async function runBackfillMigration(): Promise<void> {
	const rawSql = readFileSync(MIGRATION_PATH, "utf8");
	const statements = rawSql
		.split("--> statement-breakpoint")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	for (const statement of statements) {
		await dr.execute(sql.raw(statement));
	}
}

async function seedTenant(): Promise<string> {
	const [country] = await dr
		.insert(countriesTable)
		.values({ name: `Country ${randomUUID()}` })
		.returning({ id: countriesTable.id });
	const [account] = await dr
		.insert(countryAccounts)
		.values({ shortDescription: "Spatial Test Tenant", countryId: country.id })
		.returning({ id: countryAccounts.id });
	return account.id;
}

async function seedHazardousEvent(
	tenantId: string,
	createdAt: Date,
): Promise<string> {
	const [ev] = await dr
		.insert(eventTable)
		.values({})
		.returning({ id: eventTable.id });
	await dr.insert(hazardousEventTable).values({
		id: ev.id,
		countryAccountsId: tenantId,
		createdAt,
		updatedAt: createdAt,
	});
	return ev.id;
}

async function insertRawObservation(params: {
	id?: string;
	hazardousEventId: string;
	observationTime: Date | null;
	note?: string | null;
	createdAt?: Date;
}): Promise<string> {
	const id = params.id ?? randomUUID();
	const createdAt = params.createdAt ?? new Date("2026-10-15T10:00:18.000Z");
	await dr.execute(sql`
		INSERT INTO public.hazardous_event_spatial_observation (
			id,
			hazardous_event_id,
			observation_time,
			note,
			created_at,
			updated_at
		) VALUES (
			${id}::uuid,
			${params.hazardousEventId}::uuid,
			${params.observationTime ? params.observationTime.toISOString() : null}::timestamptz,
			${params.note ?? null}::text,
			${createdAt.toISOString()}::timestamptz,
			${createdAt.toISOString()}::timestamptz
		)
	`);
	return id;
}

describe("20261210164500_backfill_spatial_observation_time", () => {
	let tenantId: string;

	beforeEach(async () => {
		await dr.delete(hazardousEventSpatialObservationTable);
		await dr.delete(hazardousEventTable);
		await dr.delete(eventTable);
		await dr.delete(countryAccounts);
		await dr.delete(countriesTable);
		await dr.execute(
			sql.raw(
				"ALTER TABLE public.hazardous_event_spatial_observation ALTER COLUMN observation_time DROP NOT NULL;",
			),
		);
		tenantId = await seedTenant();
	});

	afterEach(async () => {
		await dr.delete(hazardousEventSpatialObservationTable);
		await dr.execute(
			sql.raw(
				"ALTER TABLE public.hazardous_event_spatial_observation ALTER COLUMN observation_time SET NOT NULL;",
			),
		);
	});

	it("backfills NULL observation_time from hazardous_event.created_at (UTC) and keeps NULL note as NULL", async () => {
		const heCreatedAt = new Date("2025-10-16T08:30:00.000Z");
		const heId = await seedHazardousEvent(tenantId, heCreatedAt);
		const obsId = await insertRawObservation({
			hazardousEventId: heId,
			observationTime: null,
			note: null,
		});

		await runBackfillMigration();

		const [row] = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.id, obsId));

		expect(row.observationTime).toEqual(heCreatedAt);
		expect(row.note).toBeNull();

		const current = await repository.findCurrentSpatialObservation(
			heId,
			tenantId,
		);
		expect(current).not.toBeNull();
		const dto = toSpatialObservationDto(current!);
		expect(dto.observationTime).toBe(heCreatedAt.toISOString());
		expect(dto.note).toBeNull();
	});

	it("preserves existing non-null note and leaves non-null observation_time rows untouched", async () => {
		const heId = await seedHazardousEvent(
			tenantId,
			new Date("2025-11-01T00:00:00.000Z"),
		);
		const nullObsWithNoteId = await insertRawObservation({
			hazardousEventId: heId,
			observationTime: null,
			note: "Existing provenance note",
		});

		const otherHeId = await seedHazardousEvent(
			tenantId,
			new Date("2025-11-02T00:00:00.000Z"),
		);
		const existingTime = new Date("2026-01-20T12:00:00.000Z");
		const nonNullObsId = await insertRawObservation({
			hazardousEventId: otherHeId,
			observationTime: existingTime,
			note: null,
		});

		await runBackfillMigration();

		const [backfilled] = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.id, nullObsWithNoteId));
		expect(backfilled.observationTime).toEqual(
			new Date("2025-11-01T00:00:00.000Z"),
		);
		expect(backfilled.note).toBe("Existing provenance note");

		const [untouched] = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.id, nonNullObsId));
		expect(untouched.observationTime).toEqual(existingTime);
		expect(untouched.note).toBeNull();
	});

	it("avoids unique constraint collisions when another observation already exists at or before he.created_at", async () => {
		const heCreatedAt = new Date("2025-12-01T10:00:00.000Z");
		const heId = await seedHazardousEvent(tenantId, heCreatedAt);
		const existingEarlierTime = new Date("2025-11-30T10:00:00.000Z");
		const newerTime = new Date("2026-02-01T10:00:00.000Z");

		const existingAtHeCreatedId = await insertRawObservation({
			hazardousEventId: heId,
			observationTime: existingEarlierTime,
			note: "Earlier existing observation",
		});
		await insertRawObservation({
			hazardousEventId: heId,
			observationTime: newerTime,
			note: "Newer observation",
		});
		const collidedNullObsId = await insertRawObservation({
			hazardousEventId: heId,
			observationTime: null,
			note: null,
		});

		// Also verify exact collision at heCreatedAt without an earlier row.
		const heExactId = await seedHazardousEvent(tenantId, heCreatedAt);
		await insertRawObservation({
			hazardousEventId: heExactId,
			observationTime: heCreatedAt,
			note: "Exact match observation",
		});
		const exactNullObsId = await insertRawObservation({
			hazardousEventId: heExactId,
			observationTime: null,
			note: null,
		});

		await runBackfillMigration();

		const [collidedBackfilled] = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.id, collidedNullObsId));
		expect(collidedBackfilled.observationTime.getTime()).toBeLessThanOrEqual(
			heCreatedAt.getTime(),
		);
		expect(collidedBackfilled.observationTime.getTime()).not.toBe(
			existingEarlierTime.getTime(),
		);

		const [exactBackfilled] = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.id, exactNullObsId));
		expect(exactBackfilled.observationTime.getTime()).toBeLessThan(
			heCreatedAt.getTime(),
		);

		// Existing observation untouched; newest observation wins current selection.
		const [untouchedExisting] = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(
				eq(hazardousEventSpatialObservationTable.id, existingAtHeCreatedId),
			);
		expect(untouchedExisting.observationTime).toEqual(existingEarlierTime);

		const current = await repository.findCurrentSpatialObservation(
			heId,
			tenantId,
		);
		expect(current?.observationTime).toEqual(newerTime);
	});

	it("restores NOT NULL on observation_time and is idempotent when run twice", async () => {
		const heCreatedAt = new Date("2025-10-16T08:30:00.000Z");
		const heId = await seedHazardousEvent(tenantId, heCreatedAt);
		await insertRawObservation({
			hazardousEventId: heId,
			observationTime: null,
			note: null,
		});

		await runBackfillMigration();
		await runBackfillMigration();

		const rowsAfter = await dr
			.select()
			.from(hazardousEventSpatialObservationTable)
			.where(eq(hazardousEventSpatialObservationTable.hazardousEventId, heId));
		expect(rowsAfter).toHaveLength(1);
		expect(rowsAfter[0].observationTime).toEqual(heCreatedAt);

		await expect(
			insertRawObservation({
				hazardousEventId: heId,
				observationTime: null,
			}),
		).rejects.toThrow();
	});
});
