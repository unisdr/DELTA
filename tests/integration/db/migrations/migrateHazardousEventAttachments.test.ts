import "../setup";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { asc, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { dr } from "~/db.server";
import { countryAccounts } from "../testSchema/countryAccounts";
import { countriesTable } from "../testSchema/countriesTable";
import { eventTable } from "../testSchema/eventTable";
import { hazardousEventAttachmentTable } from "../testSchema/hazardousEventAttachmentTable";
import { hazardousEventTable } from "../testSchema/hazardousEventTable";
import {
	seedCountryAccount,
	seedSpecificHazard,
} from "../models/hazardousEventTestHelpers";
import { DrizzleHazardousEventRepository } from "~/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server";
import { mapAttachmentsToWidgetShape } from "~/domains/hazardous-events/presentation/web/mapAttachmentsToWidgetShape";
import { attachmentLink } from "~/domains/hazardous-events/presentation/web/attachmentLink";
import { exportRowCells } from "~/domains/hazardous-events/application/csv/exportRowCells";

const MIGRATION_PATH = resolve(
	import.meta.dirname,
	"../../../../app/drizzle/migrations/20261211162000_migrate_hazardous_event_attachments.sql",
);

const repository = new DrizzleHazardousEventRepository(dr);

async function runAttachmentsMigration(): Promise<void> {
	const rawSql = readFileSync(MIGRATION_PATH, "utf8");
	const statements = rawSql
		.split("--> statement-breakpoint")
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	for (const statement of statements) {
		await dr.execute(sql.raw(statement));
	}
}

async function seedRawHazardousEvent(params: {
	tenantId: string | null;
	specificHazardId?: string | null;
	attachments?: unknown;
	createdAt?: Date;
	updatedAt?: Date;
}): Promise<string> {
	const [ev] = await dr
		.insert(eventTable)
		.values({})
		.returning({ id: eventTable.id });
	const createdAt = params.createdAt ?? new Date("2025-11-15T10:30:00.000Z");
	const updatedAt = params.updatedAt ?? new Date("2025-11-16T12:45:00.000Z");
	await dr.insert(hazardousEventTable).values({
		id: ev.id,
		countryAccountsId: params.tenantId,
		specificHazardId: params.specificHazardId ?? null,
		startDate: "2025-11-15",
		attachments: params.attachments ?? null,
		createdAt,
		updatedAt,
	});
	return ev.id;
}

describe("20261211162000_migrate_hazardous_event_attachments", () => {
	let tenantId: string;
	let otherTenantId: string;

	beforeEach(async () => {
		await dr.delete(hazardousEventAttachmentTable);
		await dr.delete(hazardousEventTable);
		await dr.delete(eventTable);
		await dr.delete(countryAccounts);
		await dr.delete(countriesTable);
		tenantId = (await seedCountryAccount()) as string;
		otherTenantId = (await seedCountryAccount()) as string;
	});

	it("migrates standard File items with bare file_key, {uuid}__ stripping, MIME fallbacks, and file_size fallback", async () => {
		const createdAt = new Date("2025-09-01T08:00:00.000Z");
		const updatedAt = new Date("2025-09-02T09:15:00.000Z");
		const uuidPrefix = "11111111-2222-4333-8444-555555555555";
		const eventId = await seedRawHazardousEvent({
			tenantId,
			createdAt,
			updatedAt,
			attachments: [
				{
					id: "legacy-1",
					title: "Flood Report",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/placeholder/report.pdf`,
						content_type: "application/pdf",
						size: 4096,
					},
				},
				{
					id: "legacy-2",
					title: "Prefixed Scan",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/placeholder/${uuidPrefix}__scan.docx`,
						content_type: "\t",
					},
				},
				{
					id: "legacy-3",
					title: "Unknown Binary",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/placeholder/rawdata`,
					},
					fileSize: "128",
				},
			],
		});

		await runAttachmentsMigration();

		const rows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, eventId))
			.orderBy(asc(hazardousEventAttachmentTable.title));

		expect(rows).toHaveLength(3);
		const byTitle = new Map(rows.map((r) => [r.title, r]));

		const report = byTitle.get("Flood Report")!;
		expect(report.id).not.toBe("legacy-1");
		expect(report.type).toBe("File");
		expect(report.url).toBeNull();
		expect(report.fileKey).toBe("report.pdf");
		expect(report.fileName).toBe("report.pdf");
		expect(report.fileType).toBe("application/pdf");
		expect(report.fileSize).toBe(4096);
		expect(report.createdAt).toEqual(createdAt);
		expect(report.updatedAt).toEqual(updatedAt);

		const scan = byTitle.get("Prefixed Scan")!;
		expect(scan.fileKey).toBe(`${uuidPrefix}__scan.docx`);
		expect(scan.fileName).toBe("scan.docx");
		expect(scan.fileType).toBe(
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		);
		expect(scan.fileSize).toBe(0);

		const raw = byTitle.get("Unknown Binary")!;
		expect(raw.fileKey).toBe("rawdata");
		expect(raw.fileName).toBe("rawdata");
		expect(raw.fileType).toBe("application/octet-stream");
		expect(raw.fileSize).toBe(128);
	});

	it("infers missing file_option for File and Link items and deduplicates duplicate file_key values", async () => {
		const eventId = await seedRawHazardousEvent({
			tenantId,
			attachments: [
				{
					title: "Inferred File First",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/e1/photo.png`,
					},
				},
				{
					title: "Inferred File Duplicate",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/e2/photo.png`,
					},
				},
				{
					title: "Inferred Link",
					url: "https://example.org/inferred",
				},
			],
		});

		await runAttachmentsMigration();

		const rows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, eventId));

		expect(rows).toHaveLength(2);
		const fileRow = rows.find((r) => r.type === "File")!;
		expect(fileRow.title).toBe("Inferred File First");
		expect(fileRow.fileKey).toBe("photo.png");
		expect(fileRow.fileType).toBe("image/png");

		const linkRow = rows.find((r) => r.type === "Link")!;
		expect(linkRow.title).toBe("Inferred Link");
		expect(linkRow.url).toBe("https://example.org/inferred");
		expect(linkRow.fileKey).toBeNull();
		expect(linkRow.fileName).toBeNull();
		expect(linkRow.fileType).toBeNull();
		expect(linkRow.fileSize).toBeNull();
	});

	it("migrates valid http/https and schemeless Link URLs while skipping empty or unsafe schemes", async () => {
		const eventId = await seedRawHazardousEvent({
			tenantId,
			attachments: [
				{
					title: "HTTPS Link",
					file_option: "Link",
					url: "https://undrr.org/Report?id=1",
				},
				{
					title: "HTTP Link",
					file_option: "Link",
					url: "http://example.org/doc",
				},
				{
					title: "Schemeless Host",
					file_option: "Link",
					url: "  www.example.org/docs/guide.pdf  ",
				},
				{
					title: "Href Fallback",
					file_option: "Link",
					href: "https://example.org/via-href",
				},
				{
					title: "Empty URL",
					file_option: "Link",
					url: "   ",
				},
				{
					title: "Whitespace In URL",
					file_option: "Link",
					url: "https://example.org/bad path",
				},
				{
					title: "Bad Port HTTPS",
					file_option: "Link",
					url: "https://example.org:abc/path",
				},
				{
					title: "Bad Port Schemeless",
					file_option: "Link",
					url: "www.example.org:abc/path",
				},
				{
					title: "Missing Host",
					file_option: "Link",
					url: "https://:8080/path",
				},
				{
					title: "XSS Scheme",
					file_option: "Link",
					url: "javascript:alert(1)",
				},
				{
					title: "Data Scheme",
					file_option: "Link",
					url: "data:text/html,<script>alert(1)</script>",
				},
				{
					title: "File Scheme",
					file_option: "Link",
					url: "file:///etc/passwd",
				},
				{
					title: "FTP Scheme",
					file_option: "Link",
					url: "ftp://example.org/archive.zip",
				},
			],
		});

		await runAttachmentsMigration();

		const rows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, eventId));

		expect(rows).toHaveLength(4);
		expect(rows.map((r) => r.url).sort()).toEqual([
			"http://example.org/doc",
			"https://example.org/via-href",
			"https://undrr.org/Report?id=1",
			"https://www.example.org/docs/guide.pdf",
		]);
		for (const row of rows) {
			expect(row.type).toBe("Link");
			expect(row.fileKey).toBeNull();
			expect(row.fileName).toBeNull();
			expect(row.fileType).toBeNull();
			expect(row.fileSize).toBeNull();
		}
	});

	it("normalizes title and tag metadata (numeric IDs, label fallback, stringified tag array, invalid tags -> null)", async () => {
		const eventId = await seedRawHazardousEvent({
			tenantId,
			attachments: [
				{
					title: 123,
					file_option: "Link",
					url: "https://example.org/numeric-tag",
					tag: [
						{ id: 42, name: "Agriculture" },
						{ id: "sec-2", label: "Housing" },
						{ id: "sec-4", name: { en: "Agri" }, label: "Agri" },
						{ name: "MissingId" },
					],
				},
				{
					title: "Stringified Tag",
					file_option: "Link",
					url: "https://example.org/string-tag",
					tag: JSON.stringify([{ id: "sec-3", name: "Health" }]),
				},
				{
					title: "Malformed Tag",
					file_option: "Link",
					url: "https://example.org/bad-tag",
					tag: "not-json",
				},
			],
		});

		await runAttachmentsMigration();

		const rows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, eventId));

		expect(rows).toHaveLength(3);
		const numericRow = rows.find(
			(r) => r.url === "https://example.org/numeric-tag",
		)!;
		expect(numericRow.title).toBe("");
		expect(numericRow.tag).toEqual([
			{ id: "42", name: "Agriculture" },
			{ id: "sec-2", name: "Housing" },
			{ id: "sec-4", name: "Agri" },
		]);

		const stringTagRow = rows.find(
			(r) => r.url === "https://example.org/string-tag",
		)!;
		expect(stringTagRow.tag).toEqual([{ id: "sec-3", name: "Health" }]);

		const badTagRow = rows.find(
			(r) => r.url === "https://example.org/bad-tag",
		)!;
		expect(badTagRow.tag).toBeNull();
	});

	it("skips string-typed hazardous_event.attachments and sets them to NULL on tenant-owned rows", async () => {
		const emptyStrEventId = await seedRawHazardousEvent({
			tenantId,
			attachments: "",
		});
		const stringifiedArrayEventId = await seedRawHazardousEvent({
			tenantId,
			attachments: JSON.stringify([
				{
					title: "Should Not Migrate",
					file_option: "Link",
					url: "https://example.org/stringified",
				},
			]),
		});
		const tenantlessStrEventId = await seedRawHazardousEvent({
			tenantId: null,
			attachments: "stale-string",
		});

		await runAttachmentsMigration();

		const inserted = await dr.select().from(hazardousEventAttachmentTable);
		expect(inserted).toHaveLength(0);

		const [emptyRow] = await dr
			.select({ attachments: hazardousEventTable.attachments })
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, emptyStrEventId));
		expect(emptyRow.attachments).toBeNull();

		const [stringifiedRow] = await dr
			.select({ attachments: hazardousEventTable.attachments })
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, stringifiedArrayEventId));
		expect(stringifiedRow.attachments).toBeNull();

		const [tenantlessRow] = await dr
			.select({ attachments: hazardousEventTable.attachments })
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, tenantlessStrEventId));
		expect(tenantlessRow.attachments).toBe("stale-string");
	});

	it("skips staged /temp/, backslash temp, literal NUL, traversal, trailing slash, reserved device names, cross-tenant paths, non-object elements, and non-array objects", async () => {
		const eventId = await seedRawHazardousEvent({
			tenantId,
			attachments: [
				null,
				123,
				"raw-string",
				{
					title: "Staged Temp",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/temp/123__staged.pdf`,
					},
				},
				{
					title: "Backslash Temp",
					file_option: "File",
					file: {
						name: `\\uploads\\tenant-${tenantId}\\temp\\123__staged.pdf`,
					},
				},
				{
					title: "Escaped NUL",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/e1/bad\\u0000.pdf`,
					},
				},
				{
					title: "Traversal",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/../secret.pdf`,
					},
				},
				{
					title: "Dot Segment",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/./secret.pdf`,
					},
				},
				{
					title: "Trailing Slash",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/`,
					},
				},
				{
					title: "Reserved Device CON",
					file_option: "File",
					file: { name: "CON" },
				},
				{
					title: "Reserved Device NUL.txt",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/e1/NUL.txt`,
					},
				},
				{
					title: "Reserved Device COM1",
					file_option: "File",
					file: { name: "com1.pdf" },
				},
				{
					title: "Cross Tenant",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${otherTenantId}/hazardous-event/e1/foreign.pdf`,
					},
				},
				{
					title: "Safe Survivor",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/e1/safe.pdf`,
					},
				},
			],
		});

		const objEventId = await seedRawHazardousEvent({
			tenantId,
			attachments: { not: "an-array" },
		});

		await runAttachmentsMigration();

		const rows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, eventId));
		expect(rows).toHaveLength(1);
		expect(rows[0].title).toBe("Safe Survivor");
		expect(rows[0].fileKey).toBe("safe.pdf");

		const objRows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, objEventId));
		expect(objRows).toHaveLength(0);
	});

	it("preserves events with existing CA rows, skips tenantless events, retains array JSONB, and is idempotent", async () => {
		const alreadyMigratedLegacy = [
			{
				title: "Deleted In CA",
				file_option: "Link",
				url: "https://example.org/deleted-in-ca",
			},
		];
		const existingEventId = await seedRawHazardousEvent({
			tenantId,
			attachments: alreadyMigratedLegacy,
		});
		const existingAttachmentId = randomUUID();
		await dr.insert(hazardousEventAttachmentTable).values({
			id: existingAttachmentId,
			hazardousEventId: existingEventId,
			title: "Authoritative CA Link",
			type: "Link",
			url: "https://example.org/authoritative",
		});

		const newLegacyArray = [
			{
				title: "Migrated Link",
				file_option: "Link",
				url: "https://example.org/migrated",
			},
		];
		const newEventId = await seedRawHazardousEvent({
			tenantId,
			attachments: newLegacyArray,
		});

		const tenantlessEventId = await seedRawHazardousEvent({
			tenantId: null,
			attachments: [
				{
					title: "Tenantless Link",
					file_option: "Link",
					url: "https://example.org/tenantless",
				},
			],
		});

		await runAttachmentsMigration();
		await runAttachmentsMigration();

		const existingRows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(
				eq(hazardousEventAttachmentTable.hazardousEventId, existingEventId),
			);
		expect(existingRows).toHaveLength(1);
		expect(existingRows[0].id).toBe(existingAttachmentId);
		expect(existingRows[0].title).toBe("Authoritative CA Link");

		const migratedRows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(eq(hazardousEventAttachmentTable.hazardousEventId, newEventId));
		expect(migratedRows).toHaveLength(1);
		expect(migratedRows[0].title).toBe("Migrated Link");

		const tenantlessRows = await dr
			.select()
			.from(hazardousEventAttachmentTable)
			.where(
				eq(hazardousEventAttachmentTable.hazardousEventId, tenantlessEventId),
			);
		expect(tenantlessRows).toHaveLength(0);

		const [preservedLegacy] = await dr
			.select({ attachments: hazardousEventTable.attachments })
			.from(hazardousEventTable)
			.where(eq(hazardousEventTable.id, newEventId));
		expect(preservedLegacy.attachments).toEqual(newLegacyArray);
	});

	it("hydrates cleanly through DrizzleHazardousEventRepository, widget mapper, link helper, and CSV export", async () => {
		const specificHazardId = await seedSpecificHazard();
		const uuidPrefix = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
		const eventId = await seedRawHazardousEvent({
			tenantId,
			specificHazardId,
			attachments: [
				{
					title: "Situation Report",
					tag: [{ id: "1", name: "Response" }],
					file_option: "File",
					file: {
						name: `/uploads/tenant-${tenantId}/hazardous-event/legacy-id/${uuidPrefix}__sitrep.pdf`,
						content_type: "application/pdf",
					},
				},
				{
					title: "Portal Link",
					tag: null,
					file_option: "Link",
					url: "https://example.org/portal",
				},
			],
		});

		await runAttachmentsMigration();

		const entity = await repository.findById(eventId, tenantId);
		expect(entity.attachments).toHaveLength(2);

		const widgetItems = mapAttachmentsToWidgetShape(entity.attachments, {
			tenantId,
			hazardousEventId: eventId,
		});
		const widgetFile = widgetItems.find((w) => w.file_option === "File")!;
		expect(widgetFile.file?.name).toBe(
			`uploads/tenant-${tenantId}/hazardous-event/${eventId}/${uuidPrefix}__sitrep.pdf`,
		);

		const fileAttachment = entity.attachments.find((a) => a.type === "File")!;
		const linkAttachment = entity.attachments.find((a) => a.type === "Link")!;
		expect(attachmentLink(eventId, fileAttachment, (p) => p)).toEqual({
			href: `/hazardous-event/file-viewer?name=${encodeURIComponent(eventId)}/${encodeURIComponent(`${uuidPrefix}__sitrep.pdf`)}`,
			label: "sitrep.pdf",
		});
		expect(attachmentLink(eventId, linkAttachment, (p) => p)).toEqual({
			href: "https://example.org/portal",
			label: "https://example.org/portal",
		});

		const exportRows = await repository.findExportRows(tenantId);
		expect(exportRows).toHaveLength(1);
		const cells = exportRowCells(exportRows[0]);
		const exportedAttachments = JSON.parse(cells.attachments);
		expect(exportedAttachments).toHaveLength(2);
		expect(exportedAttachments).toContainEqual({
			title: "Situation Report",
			tag: [{ id: "1", name: "Response" }],
			file_option: "File",
			file: {
				name: `/uploads/tenant-${tenantId}/hazardous-event/${eventId}/${uuidPrefix}__sitrep.pdf`,
				content_type: "application/pdf",
			},
		});
		expect(exportedAttachments).toContainEqual({
			title: "Portal Link",
			tag: null,
			file_option: "Link",
			url: "https://example.org/portal",
		});
	});
});
