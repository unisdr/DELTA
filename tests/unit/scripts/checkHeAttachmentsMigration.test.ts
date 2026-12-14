import { describe, expect, it } from "vitest";
import {
	CLI_USAGE,
	CliUsageError,
	classifyLegacyAttachmentItem,
	evaluatePersistedAttachmentRow,
	formatReportMarkdown,
	formatReportText,
	hasAuditIssues,
	parseArgs,
	resolveDatabaseUrl,
	runReadOnlyAudit,
	type AttachmentMigrationReport,
	type PersistedAttachmentRowInput,
	type ReadOnlyQueryClient,
} from "../../../scripts/check-he-attachments-migration";

const TENANT_1 = "11111111-1111-4111-8111-111111111111";
const TENANT_2 = "22222222-2222-4222-8222-222222222222";
const EVENT_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EVENT_OLD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ATT_1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function makePersistedRow(
	overrides: Partial<PersistedAttachmentRowInput> = {},
): PersistedAttachmentRowInput {
	return {
		id: ATT_1,
		hazardousEventId: EVENT_1,
		title: "Flood Report",
		type: "File",
		url: null,
		tag: [{ id: "1", name: "Response" }],
		fileKey: "report.pdf",
		fileName: "report.pdf",
		fileType: "application/pdf",
		fileSize: 1024,
		...overrides,
	};
}

function makeCleanReport(
	overrides: Partial<AttachmentMigrationReport> = {},
): AttachmentMigrationReport {
	return {
		generatedAt: "2026-12-11T09:00:00.000Z",
		databaseName: "db_training_x",
		status: "PASS",
		sampleLimit: 20,
		eventCoverage: {
			totalEvents: 10,
			eventsWithLegacyAttachments: 4,
			eventsAlreadyMigrated: 4,
			unmigratedTenantOwnedEvents: 0,
			tenantlessEventsWithLegacyAttachments: 0,
			stringTypedLegacyEvents: 0,
			nonArrayLegacyEvents: 0,
		},
		legacyClassification: {
			unmigratedTenantOwnedEventsAudited: 0,
			byCategory: [],
		},
		clonedEventPathMismatches: {
			total: 0,
			samples: [],
		},
		persistedAudit: {
			totalRows: 6,
			validRows: 6,
			invalidRows: 0,
			byRule: [],
		},
		...overrides,
	};
}

describe("check-he-attachments-migration CLI", () => {
	describe("parseArgs", () => {
		it("returns defaults when no flags are provided", () => {
			expect(parseArgs([])).toEqual({
				format: "text",
				limit: 20,
				help: false,
			});
			expect(CLI_USAGE).toContain("BEGIN TRANSACTION READ ONLY");
		});

		it("parses --database, --database-url, --format, --json, --out, --limit, and --help", () => {
			expect(
				parseArgs([
					"--database",
					"db_training_x",
					"--format=markdown",
					"--out",
					"/tmp/report.md",
					"--limit",
					"0",
				]),
			).toEqual({
				database: "db_training_x",
				format: "markdown",
				out: "/tmp/report.md",
				limit: 0,
				help: false,
			});

			expect(
				parseArgs(["--database-url=postgres://u:p@h:5432/db", "--json", "-h"]),
			).toEqual({
				databaseUrl: "postgres://u:p@h:5432/db",
				format: "json",
				limit: 20,
				help: true,
			});
		});

		it("throws CliUsageError on invalid flags or invalid values", () => {
			expect(() => parseArgs(["--unknown"])).toThrow(CliUsageError);
			expect(() => parseArgs(["--format", "xml"])).toThrow(CliUsageError);
			expect(() => parseArgs(["--limit", "-1"])).toThrow(CliUsageError);
			expect(() => parseArgs(["--database"])).toThrow(CliUsageError);
			expect(() => parseArgs(["--database", ""])).toThrow(CliUsageError);
			expect(() => parseArgs(["--out", ""])).toThrow(CliUsageError);
		});
	});

	describe("resolveDatabaseUrl", () => {
		it("overrides only the database path segment while preserving credentials and query params", () => {
			const resolved = resolveDatabaseUrl(
				{ database: "db_testing_x" },
				{
					DATABASE_URL:
						"postgresql://postgres:secret@localhost:5432/delta?sslmode=disable",
				},
			);
			expect(resolved).toBe(
				"postgresql://postgres:secret@localhost:5432/db_testing_x?sslmode=disable",
			);
		});

		it("throws CliUsageError when DATABASE_URL and --database-url are both absent", () => {
			expect(() => resolveDatabaseUrl({}, {})).toThrow(CliUsageError);
		});
	});

	describe("classifyLegacyAttachmentItem", () => {
		it("classifies valid File items and flags cloned-account pathEventId mismatches", () => {
			const clean = classifyLegacyAttachmentItem(
				{
					title: "Report",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${TENANT_1}/hazardous-event/${EVENT_1}/report.pdf`,
					},
				},
				{ eventId: EVENT_1, tenantId: TENANT_1 },
			);
			expect(clean).toEqual({
				category: "validFile",
				fileKey: "report.pdf",
			});

			const cloned = classifyLegacyAttachmentItem(
				{
					title: "Cloned Report",
					file_option: "File",
					file: {
						name: `/uploads/tenant-${TENANT_1}/hazardous-event/${EVENT_OLD}/cloned.pdf`,
					},
				},
				{ eventId: EVENT_1, tenantId: TENANT_1 },
			);
			expect(cloned).toEqual({
				category: "validFile",
				fileKey: "cloned.pdf",
				clonedPathMismatch: {
					pathEventId: EVENT_OLD,
					fileKey: "cloned.pdf",
				},
			});
		});

		it("classifies Link items including schemeless https normalization and unsafe schemes", () => {
			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "Link",
						url: "https://example.org/doc",
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "validLink" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "Link",
						url: "www.example.org/doc",
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "validLinkNormalizedHttps" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "Link",
						url: "javascript:alert(1)",
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "invalidUrlSkipped" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "Link",
						url: "www.example.org:abc/path",
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "invalidUrlSkipped" });
		});

		it("classifies staged /temp/, cross-tenant, unsafe traversal/reserved paths, and malformed items", () => {
			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "File",
						file: { name: `/uploads/tenant-${TENANT_1}/temp/1__a.pdf` },
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "stagedTempSkipped" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "File",
						file: {
							name: `/uploads/tenant-${TENANT_2}/hazardous-event/${EVENT_1}/a.pdf`,
						},
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "crossTenantSkipped" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "File",
						file: { name: `/uploads/tenant-${TENANT_1}/../secret.pdf` },
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "unsafePathSkipped" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "File",
						file: { name: "NUL.txt" },
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "unsafePathSkipped" });

			expect(
				classifyLegacyAttachmentItem(
					{
						file_option: "File",
						file: {
							name: `/uploads/tenant-${TENANT_1}/hazardous-event/${EVENT_1}/bad\\u0000.pdf`,
						},
					},
					{ eventId: EVENT_1, tenantId: TENANT_1 },
				),
			).toEqual({ category: "unsafePathSkipped" });

			expect(
				classifyLegacyAttachmentItem("not-an-object", {
					eventId: EVENT_1,
					tenantId: TENANT_1,
				}),
			).toEqual({ category: "malformedItemSkipped" });
		});
	});

	describe("evaluatePersistedAttachmentRow", () => {
		it("accepts valid File and Link rows", () => {
			expect(evaluatePersistedAttachmentRow(makePersistedRow())).toEqual({
				valid: true,
				brokenRules: [],
				primaryError: null,
			});

			expect(
				evaluatePersistedAttachmentRow(
					makePersistedRow({
						type: "Link",
						url: "https://example.org/doc",
						fileKey: null,
						fileName: null,
						fileType: null,
						fileSize: null,
					}),
				),
			).toEqual({
				valid: true,
				brokenRules: [],
				primaryError: null,
			});
		});

		it("flags non-bare fileKey, invalid fileSize, unsafe Link URL, invalid tag, and type mismatches", () => {
			const badFile = evaluatePersistedAttachmentRow(
				makePersistedRow({
					fileKey: `/uploads/tenant-${TENANT_1}/report.pdf`,
					fileSize: -5,
					url: "https://unexpected.example",
				}),
			);
			expect(badFile.valid).toBe(false);
			expect(badFile.brokenRules).toContain("non_bare_file_key");
			expect(badFile.brokenRules).toContain("invalid_file_size");
			expect(badFile.brokenRules).toContain("unexpected_url_on_file");

			const badLink = evaluatePersistedAttachmentRow(
				makePersistedRow({
					type: "Link",
					url: "javascript:alert(1)",
					tag: [{ id: 1, name: "Bad" }],
					fileKey: null,
					fileName: null,
					fileType: null,
					fileSize: null,
				}),
			);
			expect(badLink.valid).toBe(false);
			expect(badLink.brokenRules).toContain("invalid_attachment_url");
			expect(badLink.brokenRules).toContain("invalid_attachment_tag");
		});
	});

	describe("hasAuditIssues and report formatting", () => {
		it("keeps cloned-account path-mismatch warnings non-blocking for exit code 0", () => {
			const reportWithClonedWarning = makeCleanReport({
				clonedEventPathMismatches: {
					total: 2,
					samples: [
						{
							eventId: EVENT_1,
							pathEventId: EVENT_OLD,
							fileKey: "cloned.pdf",
						},
					],
				},
			});
			expect(hasAuditIssues(reportWithClonedWarning)).toBe(false);

			expect(
				hasAuditIssues(
					makeCleanReport({
						eventCoverage: {
							...makeCleanReport().eventCoverage,
							unmigratedTenantOwnedEvents: 1,
						},
					}),
				),
			).toBe(true);

			expect(
				hasAuditIssues(
					makeCleanReport({
						persistedAudit: {
							...makeCleanReport().persistedAudit,
							invalidRows: 1,
						},
					}),
				),
			).toBe(true);
		});

		it("formats text and markdown reports including cloned-path mismatch warnings", () => {
			const report = makeCleanReport({
				clonedEventPathMismatches: {
					total: 1,
					samples: [
						{
							eventId: EVENT_1,
							pathEventId: EVENT_OLD,
							fileKey: "cloned.pdf",
						},
					],
				},
			});
			const text = formatReportText(report);
			const markdown = formatReportMarkdown(report);

			expect(text).toContain("Status: PASS");
			expect(text).toContain("Cloned-Account Path Mismatch Warnings");
			expect(text).toContain(EVENT_OLD);
			expect(markdown).toContain("## Cloned-Account Path Mismatch Warnings");
			expect(markdown).toContain("`cloned.pdf`");
		});
	});

	describe("runReadOnlyAudit", () => {
		it("aggregates duplicate files, string-typed attachments even with ca_count > 0, cloned warnings, limit capping, and persisted rule violations", async () => {
			const stubClient: ReadOnlyQueryClient = {
				async query(sqlText: string) {
					if (sqlText.includes("FROM public.hazardous_event he")) {
						return {
							rows: [
								{
									id: EVENT_1,
									country_accounts_id: TENANT_1,
									attachments_type: "array",
									attachments: [
										{
											file_option: "File",
											file: {
												name: `/uploads/tenant-${TENANT_1}/hazardous-event/${EVENT_OLD}/dup.pdf`,
											},
										},
										{
											file_option: "File",
											file: {
												name: `/uploads/tenant-${TENANT_1}/hazardous-event/${EVENT_OLD}/dup.pdf`,
											},
										},
									],
									ca_count: 0,
								},
								{
									id: EVENT_OLD,
									country_accounts_id: TENANT_1,
									attachments_type: "string",
									attachments: "",
									ca_count: 1,
								},
							],
						} as never;
					}
					return {
						rows: [
							{
								id: ATT_1,
								hazardous_event_id: EVENT_1,
								title: "Bad Link",
								type: "Link",
								url: "javascript:alert(1)",
								tag: null,
								file_key: null,
								file_name: null,
								file_type: null,
								file_size: null,
							},
						],
					} as never;
				},
			};

			const report = await runReadOnlyAudit(stubClient, 1, "db_testing_x");

			expect(report.status).toBe("ISSUES FOUND");
			expect(report.eventCoverage).toEqual({
				totalEvents: 2,
				eventsWithLegacyAttachments: 2,
				eventsAlreadyMigrated: 1,
				unmigratedTenantOwnedEvents: 2,
				tenantlessEventsWithLegacyAttachments: 0,
				stringTypedLegacyEvents: 1,
				nonArrayLegacyEvents: 0,
			});
			expect(report.legacyClassification.byCategory).toEqual([
				{
					category: "duplicateFileSkipped",
					count: 1,
					sampleEventIds: [EVENT_1],
				},
				{
					category: "stringAttachmentsClearedToNull",
					count: 1,
					sampleEventIds: [EVENT_OLD],
				},
				{
					category: "validFile",
					count: 1,
					sampleEventIds: [EVENT_1],
				},
			]);
			expect(report.clonedEventPathMismatches).toEqual({
				total: 2,
				samples: [
					{
						eventId: EVENT_1,
						pathEventId: EVENT_OLD,
						fileKey: "dup.pdf",
					},
				],
			});
			expect(report.persistedAudit).toEqual({
				totalRows: 1,
				validRows: 0,
				invalidRows: 1,
				byRule: [
					{
						rule: "invalid_attachment_url",
						count: 1,
						sampleIds: [{ attachmentId: ATT_1, hazardousEventId: EVENT_1 }],
					},
				],
			});
		});
	});
});
