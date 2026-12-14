import { describe, expect, it } from "vitest";
import {
	CLI_USAGE,
	CliUsageError,
	evaluateWorkflowInstanceRow,
	formatReportMarkdown,
	formatReportText,
	hasIntegrityIssues,
	mapLegacyApprovalStatus,
	parseArgs,
	resolveDatabaseUrl,
	type WorkflowIntegrityReport,
} from "../../../scripts/check-workflow-integrity";
import type { WorkflowInstanceProps } from "../../../app/domains/validation-workflow/domain/WorkflowInstance";

const USER_1 = "11111111-1111-4111-8111-111111111111";
const USER_2 = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-10T00:00:00.000Z");

function makeProps(
	overrides: Partial<WorkflowInstanceProps> = {},
): WorkflowInstanceProps {
	return {
		id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		entityId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		entityType: "HE",
		status: "DRAFT",
		submittedByUserId: null,
		submittedAt: null,
		validatedByUserId: null,
		validatedAt: null,
		approvedByUserId: null,
		approvedAt: null,
		publishedByUserId: null,
		publishedAt: null,
		createdAt: NOW,
		updatedAt: NOW,
		...overrides,
	};
}

function makeCleanReport(
	overrides: Partial<WorkflowIntegrityReport> = {},
): WorkflowIntegrityReport {
	return {
		generatedAt: "2026-12-10T07:00:00.000Z",
		databaseName: "db_training_x",
		status: "PASS",
		sampleLimit: 20,
		overview: {
			hazardousEvents: 10,
			workflowInstances: 10,
			workflowHistory: 25,
			tenantsWithHazardousEvents: 2,
		},
		invariantAudit: {
			totalRows: 10,
			validRows: 10,
			totalBroken: 0,
			tenantlessBroken: 0,
			byTypeAndStatus: [],
			byRule: [],
			samples: [],
		},
		semanticCorruption: {
			totalRejectionInValidated: 0,
			passedInvariantCount: 0,
			byStatus: [],
			sampleEntityIds: [],
		},
		consistency: {
			missingWorkflowInstances: {
				total: 0,
				byLegacyStatus: [],
				sampleEntityIds: [],
			},
			orphanWorkflowInstances: {
				total: 0,
				sampleEntityIds: [],
			},
			statusMatrix: [],
			statusDrift: {
				total: 0,
				heNewerCount: 0,
				wiNewerCount: 0,
				equalOrNullTimestampCount: 0,
				samples: [],
			},
		},
		historyAttribution: {
			totalCrossTenantRows: 0,
			totalCrossTenantActors: 0,
			byActingUser: [],
		},
		primaryAdminReadiness: {
			tenantsWithHazardousEvents: 2,
			tenantsMissingPrimaryAdmin: [],
			tenantsWithZeroUsers: [],
			unassignedTenantlessEvents: {
				total: 0,
				sampleEntityIds: [],
			},
			brokenRowsWithNoHeUserTotal: 0,
			brokenRowsWithNoHeUserByStatus: [],
		},
		...overrides,
	};
}

describe("parseArgs", () => {
	it("returns defaults with empty argv", () => {
		expect(parseArgs([])).toEqual({
			format: "text",
			limit: 20,
			help: false,
		});
	});

	it("parses all supported options", () => {
		expect(
			parseArgs([
				"--database-url",
				"postgresql://u:p@localhost:5432/db1",
				"--database",
				"db_training_x",
				"--format",
				"markdown",
				"--out",
				"reports/out.md",
				"--limit",
				"0",
			]),
		).toEqual({
			databaseUrl: "postgresql://u:p@localhost:5432/db1",
			database: "db_training_x",
			format: "markdown",
			out: "reports/out.md",
			limit: 0,
			help: false,
		});
	});

	it("supports --json shorthand, --flag=value syntax, and --help", () => {
		expect(parseArgs(["--json", "--limit=5", "--help"])).toEqual({
			format: "json",
			limit: 5,
			help: true,
		});
		expect(parseArgs(["-h"]).help).toBe(true);
		expect(CLI_USAGE).toContain("--database");
	});

	it("throws CliUsageError on invalid or unknown arguments", () => {
		expect(() => parseArgs(["--format", "yaml"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--limit", "-1"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--limit", "abc"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--database"])).toThrow(CliUsageError);
		expect(() => parseArgs(["--unknown"])).toThrow(CliUsageError);
	});
});

describe("resolveDatabaseUrl", () => {
	it("prefers --database-url over env.DATABASE_URL", () => {
		const url = resolveDatabaseUrl(
			{ databaseUrl: "postgresql://cli:pass@host:5432/cli_db" },
			{ DATABASE_URL: "postgresql://env:pass@host:5432/env_db" },
		);
		expect(url).toBe("postgresql://cli:pass@host:5432/cli_db");
	});

	it("overrides only the database name while preserving credentials, host, port, and query params", () => {
		const url = resolveDatabaseUrl(
			{ database: "db_training_x" },
			{
				DATABASE_URL:
					"postgresql://postgres:s3cr3t@db.internal:5433/delta_dev?sslmode=disable",
			},
		);
		expect(url).toBe(
			"postgresql://postgres:s3cr3t@db.internal:5433/db_training_x?sslmode=disable",
		);
	});

	it("throws when neither --database-url nor DATABASE_URL is set", () => {
		expect(() => resolveDatabaseUrl({}, {})).toThrow(CliUsageError);
	});
});

describe("evaluateWorkflowInstanceRow", () => {
	it("accepts valid rows across every WorkflowInstance status and shortcut", () => {
		const validCases: WorkflowInstanceProps[] = [
			makeProps({ status: "DRAFT" }),
			makeProps({
				status: "SUBMITTED",
				submittedByUserId: USER_1,
				submittedAt: NOW,
			}),
			makeProps({
				status: "REVISION_REQUESTED",
				submittedByUserId: USER_1,
				submittedAt: NOW,
			}),
			// approve() path
			makeProps({
				status: "APPROVED",
				submittedByUserId: USER_1,
				submittedAt: NOW,
				approvedByUserId: USER_2,
				approvedAt: NOW,
			}),
			// directValidate() shortcut path
			makeProps({
				status: "APPROVED",
				validatedByUserId: USER_2,
				validatedAt: NOW,
			}),
			// publish() path
			makeProps({
				status: "PUBLISHED",
				submittedByUserId: USER_1,
				submittedAt: NOW,
				validatedByUserId: USER_2,
				validatedAt: NOW,
				approvedByUserId: USER_2,
				approvedAt: NOW,
				publishedByUserId: USER_2,
				publishedAt: NOW,
			}),
			// directPublish() shortcut path
			makeProps({
				status: "PUBLISHED",
				validatedByUserId: USER_2,
				validatedAt: NOW,
				publishedByUserId: USER_2,
				publishedAt: NOW,
			}),
			makeProps({ status: "REJECTED" }),
		];

		for (const row of validCases) {
			expect(evaluateWorkflowInstanceRow(row)).toEqual({
				valid: true,
				brokenRules: [],
				primaryError: null,
			});
		}
	});

	it("flags PUBLISHED missing validated and published pairs", () => {
		const res = evaluateWorkflowInstanceRow(makeProps({ status: "PUBLISHED" }));
		expect(res.valid).toBe(false);
		expect(res.brokenRules).toEqual([
			"missing_validated_pair",
			"missing_published_pair",
		]);
		expect(res.primaryError).toContain("PUBLISHED");
	});

	it("flags DRAFT with leftover validated pair", () => {
		const res = evaluateWorkflowInstanceRow(
			makeProps({
				status: "DRAFT",
				validatedByUserId: USER_1,
				validatedAt: NOW,
			}),
		);
		expect(res.valid).toBe(false);
		expect(res.brokenRules).toEqual(["unexpected_validated_pair"]);
	});

	it("flags SUBMITTED and REVISION_REQUESTED missing submitted pair", () => {
		for (const status of ["SUBMITTED", "REVISION_REQUESTED"] as const) {
			const res = evaluateWorkflowInstanceRow(makeProps({ status }));
			expect(res.valid).toBe(false);
			expect(res.brokenRules).toEqual(["missing_submitted_pair"]);
		}
	});

	it("flags split attribution pairs", () => {
		const res = evaluateWorkflowInstanceRow(
			makeProps({
				status: "APPROVED",
				approvedByUserId: USER_1,
				approvedAt: null,
			}),
		);
		expect(res.valid).toBe(false);
		expect(res.brokenRules).toEqual(["split_approved_pair"]);
	});
});

describe("mapLegacyApprovalStatus", () => {
	it("maps all 5 legacy approvalStatus values and returns null for unknown/null", () => {
		expect(mapLegacyApprovalStatus("draft")).toBe("DRAFT");
		expect(mapLegacyApprovalStatus("waiting-for-validation")).toBe("SUBMITTED");
		expect(mapLegacyApprovalStatus("needs-revision")).toBe(
			"REVISION_REQUESTED",
		);
		expect(mapLegacyApprovalStatus("validated")).toBe("APPROVED");
		expect(mapLegacyApprovalStatus("published")).toBe("PUBLISHED");
		expect(mapLegacyApprovalStatus("archived")).toBeNull();
		expect(mapLegacyApprovalStatus(null)).toBeNull();
		expect(mapLegacyApprovalStatus(undefined)).toBeNull();
	});
});

describe("hasIntegrityIssues", () => {
	it("returns false for a clean report", () => {
		expect(hasIntegrityIssues(makeCleanReport())).toBe(false);
	});

	it("returns true when any issue section is non-empty", () => {
		expect(
			hasIntegrityIssues(
				makeCleanReport({
					invariantAudit: {
						...makeCleanReport().invariantAudit,
						totalBroken: 1,
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					semanticCorruption: {
						totalRejectionInValidated: 1,
						passedInvariantCount: 1,
						byStatus: [],
						sampleEntityIds: ["id-1"],
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					consistency: {
						...makeCleanReport().consistency,
						missingWorkflowInstances: {
							total: 1,
							byLegacyStatus: [{ legacyStatus: "draft", count: 1 }],
							sampleEntityIds: ["id-1"],
						},
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					consistency: {
						...makeCleanReport().consistency,
						orphanWorkflowInstances: {
							total: 1,
							sampleEntityIds: ["id-1"],
						},
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					consistency: {
						...makeCleanReport().consistency,
						statusDrift: {
							total: 1,
							heNewerCount: 1,
							wiNewerCount: 0,
							equalOrNullTimestampCount: 0,
							samples: [],
						},
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					historyAttribution: {
						totalCrossTenantRows: 1,
						totalCrossTenantActors: 1,
						byActingUser: [],
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					primaryAdminReadiness: {
						...makeCleanReport().primaryAdminReadiness,
						tenantsMissingPrimaryAdmin: [
							{
								countryAccountId: "t-1",
								shortDescription: "Test",
								heCount: 2,
								primaryAdminCount: 0,
								adminCount: 1,
								userCount: 1,
							},
						],
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					primaryAdminReadiness: {
						...makeCleanReport().primaryAdminReadiness,
						tenantsWithZeroUsers: [
							{
								countryAccountId: "t-2",
								shortDescription: "Empty",
								heCount: 1,
								primaryAdminCount: 0,
								adminCount: 0,
								userCount: 0,
							},
						],
					},
				}),
			),
		).toBe(true);

		expect(
			hasIntegrityIssues(
				makeCleanReport({
					primaryAdminReadiness: {
						...makeCleanReport().primaryAdminReadiness,
						unassignedTenantlessEvents: {
							total: 2,
							sampleEntityIds: ["he-null-1", "he-null-2"],
						},
					},
				}),
			),
		).toBe(true);
	});
});

describe("formatReportText and formatReportMarkdown", () => {
	it("formats a clean PASS report with all 6 sections", () => {
		const report = makeCleanReport();
		const text = formatReportText(report);
		const md = formatReportMarkdown(report);

		expect(text).toContain("Status:       PASS");
		expect(text).toContain("1. Overview");
		expect(text).toContain("2. workflow_instance Invariant Audit (#3)");
		expect(text).toContain(
			"6. Tenant Primary-Admin Pre-Flight Readiness (3.1)",
		);

		expect(md).toContain("- **Status:** **PASS**");
		expect(md).toContain("## 1. Overview");
		expect(md).toContain("## 4. `hazardous_event` <-> `workflow_instance`");
	});

	it("formats an ISSUES FOUND report showing broken sample counts", () => {
		const report = makeCleanReport({
			status: "ISSUES FOUND",
			sampleLimit: 1,
			invariantAudit: {
				totalRows: 10,
				validRows: 7,
				totalBroken: 3,
				tenantlessBroken: 1,
				byTypeAndStatus: [
					{
						entityType: "HE",
						status: "PUBLISHED",
						total: 10,
						valid: 7,
						broken: 3,
					},
				],
				byRule: [
					{
						entityType: "HE",
						status: "PUBLISHED",
						rule: "missing_validated_pair",
						count: 3,
						sampleEntityIds: ["he-1"],
					},
				],
				samples: [
					{
						id: "wi-1",
						entityId: "he-1",
						entityType: "HE",
						status: "PUBLISHED",
						brokenRules: ["missing_validated_pair"],
						primaryError:
							"status PUBLISHED requires validatedByUserId/validatedAt to be set",
					},
				],
			},
			primaryAdminReadiness: {
				tenantsWithHazardousEvents: 2,
				tenantsMissingPrimaryAdmin: [],
				tenantsWithZeroUsers: [],
				unassignedTenantlessEvents: {
					total: 1,
					sampleEntityIds: ["he-null-1"],
				},
				brokenRowsWithNoHeUserTotal: 0,
				brokenRowsWithNoHeUserByStatus: [],
			},
		});

		const text = formatReportText(report);
		const md = formatReportMarkdown(report);

		expect(text).toContain("Status:       ISSUES FOUND");
		expect(text).toContain("Sample broken rows (showing 1 of 3):");
		expect(text).toContain("missing_validated_pair");
		expect(text).toContain(
			"Of which unassigned tenantless (country_accounts_id IS NULL): 1",
		);
		expect(text).toContain("Unassigned tenantless HEs (null tenant): 1");

		expect(md).toContain("- **Status:** **ISSUES FOUND**");
		expect(md).toContain("### Sample broken rows (1 of 3)");
		expect(md).toContain("`he-1`");
		expect(md).toContain(
			"Unassigned tenantless HEs (`country_accounts_id IS NULL`): **1**",
		);
	});
});
