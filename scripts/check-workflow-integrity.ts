import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import {
	ENTITY_TYPE_VALUES,
	STATUS_VALUES,
	WorkflowInstance,
	type EntityType,
	type Status,
	type WorkflowInstanceProps,
} from "../app/domains/validation-workflow/domain/WorkflowInstance";
import { ValidationError } from "../app/shared/errors";

export type OutputFormat = "text" | "markdown" | "json";

export interface CliOptions {
	databaseUrl?: string;
	database?: string;
	format: OutputFormat;
	out?: string;
	limit: number;
	help: boolean;
}

export const CLI_USAGE = `Usage: yarn check:workflow-integrity [options]
   or: ./scripts/check-workflow-integrity.sh [options]

Read-only diagnostic report for workflow_instance, workflow_history, and
hazardous_event consistency (pre-flight and post-repair verification).

Options:
  --database-url <url>        PostgreSQL connection string (defaults to DATABASE_URL)
  --database <name>           Override database name in DATABASE_URL
  --format <text|markdown|json>
                              Output format (default: text)
  --json                      Shorthand for --format json
  --out <path>                Write report to a file instead of stdout
  --limit <n>                 Max sample IDs per category (default: 20; 0 = unlimited)
  -h, --help                  Show this help message

Exit codes:
  0  Clean (no workflow integrity issues found)
  2  Issues found (report generated successfully)
  1  Usage or database error
`;

export class CliUsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CliUsageError";
	}
}

export interface WorkflowRowEvaluation {
	valid: boolean;
	brokenRules: string[];
	primaryError: string | null;
}

export interface InvariantSummaryRow {
	entityType: string;
	status: string;
	total: number;
	valid: number;
	broken: number;
}

export interface BrokenRuleSummaryRow {
	entityType: string;
	status: string;
	rule: string;
	count: number;
	sampleEntityIds: string[];
}

export interface BrokenRowSample {
	id: string;
	entityId: string;
	entityType: string;
	status: string;
	brokenRules: string[];
	primaryError: string | null;
}

export interface RejectionInValidatedStatusRow {
	status: string;
	count: number;
	passedInvariantCount: number;
}

export interface MissingWorkflowByStatusRow {
	legacyStatus: string;
	count: number;
}

export interface StatusMatrixRow {
	legacyStatus: string;
	workflowStatus: string;
	count: number;
}

export interface DriftedRowSample {
	entityId: string;
	legacyStatus: string;
	expectedWorkflowStatus: string | null;
	workflowStatus: string;
	heUpdatedAt: string | null;
	wiUpdatedAt: string | null;
}

export interface CrossTenantHistoryActorRow {
	actingUserId: string;
	actingUserEmail: string | null;
	historyRows: number;
	affectedTenants: number;
}

export interface TenantPrimaryAdminIssueRow {
	countryAccountId: string;
	shortDescription: string | null;
	heCount: number;
	primaryAdminCount: number;
	adminCount: number;
	userCount: number;
}

export interface BrokenUserlessByStatusRow {
	status: string;
	count: number;
}

export interface WorkflowIntegrityReport {
	generatedAt: string;
	databaseName: string;
	status: "PASS" | "ISSUES FOUND";
	sampleLimit: number;
	overview: {
		hazardousEvents: number;
		workflowInstances: number;
		workflowHistory: number;
		tenantsWithHazardousEvents: number;
	};
	invariantAudit: {
		totalRows: number;
		validRows: number;
		totalBroken: number;
		tenantlessBroken: number;
		byTypeAndStatus: InvariantSummaryRow[];
		byRule: BrokenRuleSummaryRow[];
		samples: BrokenRowSample[];
	};
	semanticCorruption: {
		totalRejectionInValidated: number;
		passedInvariantCount: number;
		byStatus: RejectionInValidatedStatusRow[];
		sampleEntityIds: string[];
	};
	consistency: {
		missingWorkflowInstances: {
			total: number;
			byLegacyStatus: MissingWorkflowByStatusRow[];
			sampleEntityIds: string[];
		};
		orphanWorkflowInstances: {
			total: number;
			sampleEntityIds: string[];
		};
		statusMatrix: StatusMatrixRow[];
		statusDrift: {
			total: number;
			heNewerCount: number;
			wiNewerCount: number;
			equalOrNullTimestampCount: number;
			samples: DriftedRowSample[];
		};
	};
	historyAttribution: {
		totalCrossTenantRows: number;
		totalCrossTenantActors: number;
		byActingUser: CrossTenantHistoryActorRow[];
	};
	primaryAdminReadiness: {
		tenantsWithHazardousEvents: number;
		tenantsMissingPrimaryAdmin: TenantPrimaryAdminIssueRow[];
		tenantsWithZeroUsers: TenantPrimaryAdminIssueRow[];
		unassignedTenantlessEvents: {
			total: number;
			sampleEntityIds: string[];
		};
		brokenRowsWithNoHeUserTotal: number;
		brokenRowsWithNoHeUserByStatus: BrokenUserlessByStatusRow[];
	};
}

type PairName = "submitted" | "validated" | "approved" | "published";

const PAIR_NAMES: readonly PairName[] = [
	"submitted",
	"validated",
	"approved",
	"published",
];

const REQUIRED_SET_BY_STATUS: Record<Status, readonly PairName[]> = {
	DRAFT: [],
	SUBMITTED: ["submitted"],
	REVISION_REQUESTED: ["submitted"],
	APPROVED: [],
	REJECTED: [],
	PUBLISHED: ["validated", "published"],
};

const REQUIRED_NULL_BY_STATUS: Record<Status, readonly PairName[]> = {
	DRAFT: ["submitted", "validated", "approved", "published"],
	SUBMITTED: ["approved", "published"],
	REVISION_REQUESTED: ["approved", "published"],
	APPROVED: ["published"],
	REJECTED: [],
	PUBLISHED: [],
};

const LEGACY_TO_WORKFLOW_STATUS: Record<string, Status> = {
	draft: "DRAFT",
	"waiting-for-validation": "SUBMITTED",
	"needs-revision": "REVISION_REQUESTED",
	validated: "APPROVED",
	published: "PUBLISHED",
};

function takeFlagValue(
	argv: string[],
	index: number,
	flagName: string,
	inlineValue?: string,
): { value: string; nextIndex: number } {
	if (inlineValue !== undefined) {
		if (inlineValue.length === 0) {
			throw new CliUsageError(`Missing value for ${flagName}`);
		}
		return { value: inlineValue, nextIndex: index };
	}
	const next = argv[index + 1];
	if (next === undefined || next.startsWith("-")) {
		throw new CliUsageError(`Missing value for ${flagName}`);
	}
	return { value: next, nextIndex: index + 1 };
}

export function parseArgs(argv: string[]): CliOptions {
	const options: CliOptions = {
		format: "text",
		limit: 20,
		help: false,
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "-h" || arg === "--help") {
			options.help = true;
			continue;
		}
		if (arg === "--json") {
			options.format = "json";
			continue;
		}

		const eqIdx = arg.indexOf("=");
		const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
		const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

		if (flag === "--database-url") {
			const { value, nextIndex } = takeFlagValue(argv, i, flag, inlineVal);
			options.databaseUrl = value;
			i = nextIndex;
			continue;
		}
		if (flag === "--database") {
			const { value, nextIndex } = takeFlagValue(argv, i, flag, inlineVal);
			options.database = value;
			i = nextIndex;
			continue;
		}
		if (flag === "--format") {
			const { value, nextIndex } = takeFlagValue(argv, i, flag, inlineVal);
			if (value !== "text" && value !== "markdown" && value !== "json") {
				throw new CliUsageError(
					`Invalid --format "${value}". Expected text, markdown, or json.`,
				);
			}
			options.format = value;
			i = nextIndex;
			continue;
		}
		if (flag === "--out") {
			const { value, nextIndex } = takeFlagValue(argv, i, flag, inlineVal);
			options.out = value;
			i = nextIndex;
			continue;
		}
		if (flag === "--limit") {
			const { value, nextIndex } = takeFlagValue(argv, i, flag, inlineVal);
			if (!/^\d+$/.test(value)) {
				throw new CliUsageError(
					`Invalid --limit "${value}". Expected a non-negative integer.`,
				);
			}
			options.limit = Number.parseInt(value, 10);
			i = nextIndex;
			continue;
		}

		throw new CliUsageError(`Unknown argument: ${arg}`);
	}

	return options;
}

export function resolveDatabaseUrl(
	options: Pick<CliOptions, "databaseUrl" | "database">,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const baseUrl = options.databaseUrl ?? env.DATABASE_URL;
	if (!baseUrl || baseUrl.trim().length === 0) {
		throw new CliUsageError(
			"DATABASE_URL is not set and --database-url was not provided.",
		);
	}

	if (!options.database) {
		return baseUrl;
	}

	let parsed: URL;
	try {
		parsed = new URL(baseUrl);
	} catch {
		throw new CliUsageError(
			"DATABASE_URL is not a valid URL; cannot apply --database override.",
		);
	}
	parsed.pathname = `/${encodeURIComponent(options.database)}`;
	return parsed.toString();
}

export function mapLegacyApprovalStatus(
	legacyStatus: string | null | undefined,
): Status | null {
	if (!legacyStatus) {
		return null;
	}
	return LEGACY_TO_WORKFLOW_STATUS[legacyStatus] ?? null;
}

function getPair(
	props: WorkflowInstanceProps,
	name: PairName,
): readonly [string | null, Date | null] {
	switch (name) {
		case "submitted":
			return [props.submittedByUserId, props.submittedAt];
		case "validated":
			return [props.validatedByUserId, props.validatedAt];
		case "approved":
			return [props.approvedByUserId, props.approvedAt];
		case "published":
			return [props.publishedByUserId, props.publishedAt];
	}
}

function isInvalidDate(value: unknown): boolean {
	return !(value instanceof Date) || Number.isNaN(value.getTime());
}

function collectBrokenRules(props: WorkflowInstanceProps): string[] {
	const rules: string[] = [];

	if (
		typeof props.entityId !== "string" ||
		props.entityId.trim().length === 0
	) {
		rules.push("empty_entity_id");
	}
	if (!ENTITY_TYPE_VALUES.includes(props.entityType)) {
		rules.push("invalid_entity_type");
	}
	if (!STATUS_VALUES.includes(props.status)) {
		rules.push("invalid_status");
	}
	if (props.createdAt === null || props.createdAt === undefined) {
		rules.push("null_created_at");
	} else if (isInvalidDate(props.createdAt)) {
		rules.push("invalid_created_at");
	}
	if (props.updatedAt === null || props.updatedAt === undefined) {
		rules.push("null_updated_at");
	} else if (isInvalidDate(props.updatedAt)) {
		rules.push("invalid_updated_at");
	}

	for (const name of PAIR_NAMES) {
		const [byUserId, at] = getPair(props, name);
		if (at !== null && isInvalidDate(at)) {
			rules.push(`invalid_${name}_at`);
		}
		if ((byUserId === null) !== (at === null)) {
			rules.push(`split_${name}_pair`);
		}
	}

	if (STATUS_VALUES.includes(props.status) && props.status !== "REJECTED") {
		for (const name of REQUIRED_SET_BY_STATUS[props.status]) {
			const [byUserId, at] = getPair(props, name);
			if (byUserId === null || at === null) {
				rules.push(`missing_${name}_pair`);
			}
		}
		for (const name of REQUIRED_NULL_BY_STATUS[props.status]) {
			const [byUserId, at] = getPair(props, name);
			if (byUserId !== null || at !== null) {
				rules.push(`unexpected_${name}_pair`);
			}
		}
	}

	return rules;
}

export function evaluateWorkflowInstanceRow(
	props: WorkflowInstanceProps,
): WorkflowRowEvaluation {
	try {
		WorkflowInstance.create(props);
		return { valid: true, brokenRules: [], primaryError: null };
	} catch (err) {
		if (!(err instanceof ValidationError)) {
			throw err;
		}
		const brokenRules = collectBrokenRules(props);
		if (brokenRules.length === 0) {
			brokenRules.push("unknown_validation_error");
		}
		return {
			valid: false,
			brokenRules,
			primaryError: err.message,
		};
	}
}

export function hasIntegrityIssues(report: WorkflowIntegrityReport): boolean {
	return (
		report.invariantAudit.totalBroken > 0 ||
		report.semanticCorruption.totalRejectionInValidated > 0 ||
		report.consistency.missingWorkflowInstances.total > 0 ||
		report.consistency.orphanWorkflowInstances.total > 0 ||
		report.consistency.statusDrift.total > 0 ||
		report.historyAttribution.totalCrossTenantRows > 0 ||
		report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.length > 0 ||
		report.primaryAdminReadiness.tenantsWithZeroUsers.length > 0 ||
		report.primaryAdminReadiness.unassignedTenantlessEvents.total > 0
	);
}

function applyLimit<T>(items: readonly T[], limit: number): T[] {
	if (limit === 0) {
		return [...items];
	}
	return items.slice(0, limit);
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
	if (value === null || value === undefined) {
		return null;
	}
	const d = value instanceof Date ? value : new Date(value);
	return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function toTimeMsOrNull(
	value: Date | string | null | undefined,
): number | null {
	if (value === null || value === undefined) {
		return null;
	}
	const d = value instanceof Date ? value : new Date(value);
	return Number.isNaN(d.getTime()) ? null : d.getTime();
}

function formatTable(headers: string[], rows: string[][]): string {
	const widths = headers.map((h, idx) =>
		Math.max(h.length, ...rows.map((r) => (r[idx] ?? "").length)),
	);
	const sep = widths.map((w) => "-".repeat(w)).join("-+-");
	const formatLine = (cols: string[]) =>
		cols.map((c, idx) => (c ?? "").padEnd(widths[idx])).join(" | ");
	return [formatLine(headers), sep, ...rows.map(formatLine)].join("\n");
}

function formatMarkdownTable(headers: string[], rows: string[][]): string {
	const escapeCell = (val: string) => val.replace(/\|/g, "\\|");
	const headerLine = `| ${headers.map(escapeCell).join(" | ")} |`;
	const sepLine = `| ${headers.map(() => "---").join(" | ")} |`;
	const bodyLines = rows.map(
		(row) => `| ${row.map((c) => escapeCell(c ?? "")).join(" | ")} |`,
	);
	return [headerLine, sepLine, ...bodyLines].join("\n");
}

export function formatReportText(report: WorkflowIntegrityReport): string {
	const lines: string[] = [];
	lines.push("DELTA Workflow Integrity Report");
	lines.push("===============================");
	lines.push(`Database:     ${report.databaseName}`);
	lines.push(`Generated at: ${report.generatedAt}`);
	lines.push(`Status:       ${report.status}`);
	lines.push("");

	lines.push("1. Overview");
	lines.push("-----------");
	lines.push(
		`  hazardous_event rows:        ${report.overview.hazardousEvents}`,
	);
	lines.push(
		`  workflow_instance rows:      ${report.overview.workflowInstances}`,
	);
	lines.push(
		`  workflow_history rows:       ${report.overview.workflowHistory}`,
	);
	lines.push(
		`  tenants with hazardous_event: ${report.overview.tenantsWithHazardousEvents}`,
	);
	lines.push("");

	lines.push("2. workflow_instance Invariant Audit (#3)");
	lines.push("-----------------------------------------");
	lines.push(
		`  Total: ${report.invariantAudit.totalRows}, Valid: ${report.invariantAudit.validRows}, Broken: ${report.invariantAudit.totalBroken}`,
	);
	if (report.invariantAudit.tenantlessBroken > 0) {
		lines.push(
			`  Of which unassigned tenantless (country_accounts_id IS NULL): ${report.invariantAudit.tenantlessBroken}`,
		);
	}
	if (report.invariantAudit.byTypeAndStatus.length > 0) {
		lines.push("");
		lines.push(
			formatTable(
				["Entity", "Status", "Total", "Valid", "Broken"],
				report.invariantAudit.byTypeAndStatus.map((r) => [
					r.entityType,
					r.status,
					String(r.total),
					String(r.valid),
					String(r.broken),
				]),
			),
		);
	}
	if (report.invariantAudit.byRule.length > 0) {
		lines.push("");
		lines.push("  Broken rule breakdown:");
		lines.push(
			formatTable(
				["Entity", "Status", "Rule", "Rows", "Sample entity_id(s)"],
				report.invariantAudit.byRule.map((r) => [
					r.entityType,
					r.status,
					r.rule,
					String(r.count),
					r.sampleEntityIds.join(", "),
				]),
			),
		);
	}
	if (report.invariantAudit.samples.length > 0) {
		lines.push("");
		lines.push(
			`  Sample broken rows (showing ${report.invariantAudit.samples.length} of ${report.invariantAudit.totalBroken}):`,
		);
		for (const s of report.invariantAudit.samples) {
			lines.push(
				`    - ${s.entityType} ${s.entityId} (${s.status}): [${s.brokenRules.join(", ")}] — ${s.primaryError ?? ""}`,
			);
		}
	}
	lines.push("");

	lines.push("3. Semantic Corruption: Rejection Data in validated_*");
	lines.push("-----------------------------------------------------");
	lines.push(
		`  Rows with validated_* matching entity_validation_rejection: ${report.semanticCorruption.totalRejectionInValidated}`,
	);
	lines.push(
		`  Of which passed WorkflowInstance.create() despite misplaced data: ${report.semanticCorruption.passedInvariantCount}`,
	);
	if (report.semanticCorruption.byStatus.length > 0) {
		lines.push("");
		lines.push(
			formatTable(
				["Status", "Rows", "Passed create()"],
				report.semanticCorruption.byStatus.map((r) => [
					r.status,
					String(r.count),
					String(r.passedInvariantCount),
				]),
			),
		);
	}
	if (report.semanticCorruption.sampleEntityIds.length > 0) {
		lines.push(
			`  Sample entity_id(s): ${report.semanticCorruption.sampleEntityIds.join(", ")}`,
		);
	}
	lines.push("");

	lines.push("4. hazardous_event <-> workflow_instance Consistency (#4)");
	lines.push("---------------------------------------------------------");
	lines.push(
		`  hazardous_event missing workflow_instance: ${report.consistency.missingWorkflowInstances.total}`,
	);
	if (report.consistency.missingWorkflowInstances.byLegacyStatus.length > 0) {
		for (const row of report.consistency.missingWorkflowInstances
			.byLegacyStatus) {
			lines.push(`    - ${row.legacyStatus}: ${row.count}`);
		}
		lines.push(
			`    Sample entity_id(s): ${report.consistency.missingWorkflowInstances.sampleEntityIds.join(", ")}`,
		);
	}
	lines.push(
		`  Orphan workflow_instance (HE) rows:        ${report.consistency.orphanWorkflowInstances.total}`,
	);
	if (report.consistency.orphanWorkflowInstances.sampleEntityIds.length > 0) {
		lines.push(
			`    Sample entity_id(s): ${report.consistency.orphanWorkflowInstances.sampleEntityIds.join(", ")}`,
		);
	}
	lines.push(
		`  Status drift rows (legacy != workflow):    ${report.consistency.statusDrift.total}`,
	);
	if (report.consistency.statusMatrix.length > 0) {
		lines.push("");
		lines.push("  Status matrix:");
		lines.push(
			formatTable(
				["Legacy approvalStatus", "Workflow status", "Rows"],
				report.consistency.statusMatrix.map((r) => [
					r.legacyStatus,
					r.workflowStatus,
					String(r.count),
				]),
			),
		);
	}
	if (report.consistency.statusDrift.total > 0) {
		const d = report.consistency.statusDrift;
		lines.push("");
		lines.push(
			`  Drift timestamp comparison: he.updated_at newer=${d.heNewerCount}, wi.updated_at newer=${d.wiNewerCount}, equal/null=${d.equalOrNullTimestampCount}`,
		);
		for (const s of d.samples) {
			lines.push(
				`    - ${s.entityId}: legacy=${s.legacyStatus} (expected ${s.expectedWorkflowStatus ?? "unknown"}) vs workflow=${s.workflowStatus} [he=${s.heUpdatedAt ?? "null"}, wi=${s.wiUpdatedAt ?? "null"}]`,
			);
		}
	}
	lines.push("");

	lines.push("5. workflow_history Cross-Tenant Attribution (3.4)");
	lines.push("--------------------------------------------------");
	lines.push(
		`  History rows where acting_user_id is not in HE tenant: ${report.historyAttribution.totalCrossTenantRows}`,
	);
	if (report.historyAttribution.byActingUser.length > 0) {
		lines.push("");
		lines.push(
			formatTable(
				["acting_user_id", "Email", "History rows", "Tenants"],
				report.historyAttribution.byActingUser.map((r) => [
					r.actingUserId,
					r.actingUserEmail ?? "(unknown)",
					String(r.historyRows),
					String(r.affectedTenants),
				]),
			),
		);
	}
	lines.push("");

	lines.push("6. Tenant Primary-Admin Pre-Flight Readiness (3.1)");
	lines.push("--------------------------------------------------");
	lines.push(
		`  Tenants with hazardous_event rows:       ${report.primaryAdminReadiness.tenantsWithHazardousEvents}`,
	);
	lines.push(
		`  Tenants missing is_primary_admin=true:   ${report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.length}`,
	);
	lines.push(
		`  Tenants with zero users:                 ${report.primaryAdminReadiness.tenantsWithZeroUsers.length}`,
	);
	lines.push(
		`  Unassigned tenantless HEs (null tenant): ${report.primaryAdminReadiness.unassignedTenantlessEvents.total}`,
	);
	if (
		report.primaryAdminReadiness.unassignedTenantlessEvents.sampleEntityIds
			.length > 0
	) {
		lines.push(
			`    Sample entity_id(s): ${report.primaryAdminReadiness.unassignedTenantlessEvents.sampleEntityIds.join(", ")}`,
		);
	}
	lines.push(
		`  Broken WI rows with no HE user fallback: ${report.primaryAdminReadiness.brokenRowsWithNoHeUserTotal}`,
	);
	if (report.primaryAdminReadiness.brokenRowsWithNoHeUserByStatus.length > 0) {
		for (const r of report.primaryAdminReadiness
			.brokenRowsWithNoHeUserByStatus) {
			lines.push(`    - ${r.status}: ${r.count}`);
		}
	}
	if (report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.length > 0) {
		lines.push("");
		lines.push("  Tenants missing primary admin:");
		lines.push(
			formatTable(
				["country_account_id", "Description", "HEs", "Admins", "Users"],
				report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.map((t) => [
					t.countryAccountId,
					t.shortDescription ?? "",
					String(t.heCount),
					String(t.adminCount),
					String(t.userCount),
				]),
			),
		);
	}

	return lines.join("\n");
}

export function formatReportMarkdown(report: WorkflowIntegrityReport): string {
	const lines: string[] = [];
	lines.push("# DELTA Workflow Integrity Report");
	lines.push("");
	lines.push(`- **Database:** \`${report.databaseName}\``);
	lines.push(`- **Generated at:** \`${report.generatedAt}\``);
	lines.push(`- **Status:** **${report.status}**`);
	lines.push("");

	lines.push("## 1. Overview");
	lines.push("");
	lines.push(
		formatMarkdownTable(
			["Metric", "Count"],
			[
				["`hazardous_event` rows", String(report.overview.hazardousEvents)],
				["`workflow_instance` rows", String(report.overview.workflowInstances)],
				["`workflow_history` rows", String(report.overview.workflowHistory)],
				[
					"Tenants with `hazardous_event`",
					String(report.overview.tenantsWithHazardousEvents),
				],
			],
		),
	);
	lines.push("");

	lines.push("## 2. `workflow_instance` Invariant Audit (#3)");
	lines.push("");
	lines.push(
		`Total: **${report.invariantAudit.totalRows}** | Valid: **${report.invariantAudit.validRows}** | Broken: **${report.invariantAudit.totalBroken}**`,
	);
	if (report.invariantAudit.tenantlessBroken > 0) {
		lines.push(
			`- Broken rows belonging to unassigned tenantless HEs (\`country_accounts_id IS NULL\`): **${report.invariantAudit.tenantlessBroken}**`,
		);
	}
	if (report.invariantAudit.byTypeAndStatus.length > 0) {
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["Entity", "Status", "Total", "Valid", "Broken"],
				report.invariantAudit.byTypeAndStatus.map((r) => [
					r.entityType,
					r.status,
					String(r.total),
					String(r.valid),
					String(r.broken),
				]),
			),
		);
	}
	if (report.invariantAudit.byRule.length > 0) {
		lines.push("");
		lines.push("### Broken rule breakdown");
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["Entity", "Status", "Rule", "Rows", "Sample `entity_id`(s)"],
				report.invariantAudit.byRule.map((r) => [
					r.entityType,
					r.status,
					`\`${r.rule}\``,
					String(r.count),
					r.sampleEntityIds.map((id) => `\`${id}\``).join(", "),
				]),
			),
		);
	}
	if (report.invariantAudit.samples.length > 0) {
		lines.push("");
		lines.push(
			`### Sample broken rows (${report.invariantAudit.samples.length} of ${report.invariantAudit.totalBroken})`,
		);
		lines.push("");
		for (const s of report.invariantAudit.samples) {
			lines.push(
				`- \`${s.entityType}\` \`${s.entityId}\` (\`${s.status}\`): ${s.brokenRules.map((r) => `\`${r}\``).join(", ")} — ${s.primaryError ?? ""}`,
			);
		}
	}
	lines.push("");

	lines.push("## 3. Semantic Corruption: Rejection Data in `validated_*`");
	lines.push("");
	lines.push(
		`- Rows matching \`entity_validation_rejection\`: **${report.semanticCorruption.totalRejectionInValidated}**`,
	);
	lines.push(
		`- Passed \`WorkflowInstance.create()\` despite misplaced data: **${report.semanticCorruption.passedInvariantCount}**`,
	);
	if (report.semanticCorruption.byStatus.length > 0) {
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["Status", "Rows", "Passed `create()`"],
				report.semanticCorruption.byStatus.map((r) => [
					r.status,
					String(r.count),
					String(r.passedInvariantCount),
				]),
			),
		);
	}
	if (report.semanticCorruption.sampleEntityIds.length > 0) {
		lines.push("");
		lines.push(
			`Sample \`entity_id\`(s): ${report.semanticCorruption.sampleEntityIds.map((id) => `\`${id}\``).join(", ")}`,
		);
	}
	lines.push("");

	lines.push(
		"## 4. `hazardous_event` <-> `workflow_instance` Consistency (#4)",
	);
	lines.push("");
	lines.push(
		`- Missing \`workflow_instance\`: **${report.consistency.missingWorkflowInstances.total}**`,
	);
	if (report.consistency.missingWorkflowInstances.byLegacyStatus.length > 0) {
		for (const row of report.consistency.missingWorkflowInstances
			.byLegacyStatus) {
			lines.push(`  - \`${row.legacyStatus}\`: ${row.count}`);
		}
		lines.push(
			`  - Sample \`entity_id\`(s): ${report.consistency.missingWorkflowInstances.sampleEntityIds.map((id) => `\`${id}\``).join(", ")}`,
		);
	}
	lines.push(
		`- Orphan \`workflow_instance\` (\`HE\`): **${report.consistency.orphanWorkflowInstances.total}**`,
	);
	if (report.consistency.orphanWorkflowInstances.sampleEntityIds.length > 0) {
		lines.push(
			`  - Sample \`entity_id\`(s): ${report.consistency.orphanWorkflowInstances.sampleEntityIds.map((id) => `\`${id}\``).join(", ")}`,
		);
	}
	lines.push(
		`- Status drift rows: **${report.consistency.statusDrift.total}**`,
	);
	if (report.consistency.statusMatrix.length > 0) {
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["Legacy `approvalStatus`", "Workflow status", "Rows"],
				report.consistency.statusMatrix.map((r) => [
					`\`${r.legacyStatus}\``,
					`\`${r.workflowStatus}\``,
					String(r.count),
				]),
			),
		);
	}
	if (report.consistency.statusDrift.total > 0) {
		const d = report.consistency.statusDrift;
		lines.push("");
		lines.push(
			`Drift timestamps: \`he.updated_at\` newer=**${d.heNewerCount}**, \`wi.updated_at\` newer=**${d.wiNewerCount}**, equal/null=**${d.equalOrNullTimestampCount}**`,
		);
		lines.push("");
		for (const s of d.samples) {
			lines.push(
				`- \`${s.entityId}\`: legacy \`${s.legacyStatus}\` (expected \`${s.expectedWorkflowStatus ?? "unknown"}\`) vs workflow \`${s.workflowStatus}\` (he=${s.heUpdatedAt ?? "null"}, wi=${s.wiUpdatedAt ?? "null"})`,
			);
		}
	}
	lines.push("");

	lines.push("## 5. `workflow_history` Cross-Tenant Attribution (3.4)");
	lines.push("");
	lines.push(
		`History rows where \`acting_user_id\` is outside the HE tenant: **${report.historyAttribution.totalCrossTenantRows}**`,
	);
	if (report.historyAttribution.byActingUser.length > 0) {
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["`acting_user_id`", "Email", "History rows", "Tenants"],
				report.historyAttribution.byActingUser.map((r) => [
					`\`${r.actingUserId}\``,
					r.actingUserEmail ?? "(unknown)",
					String(r.historyRows),
					String(r.affectedTenants),
				]),
			),
		);
	}
	lines.push("");

	lines.push("## 6. Tenant Primary-Admin Pre-Flight Readiness (3.1)");
	lines.push("");
	lines.push(
		`- Tenants with \`hazardous_event\` rows: **${report.primaryAdminReadiness.tenantsWithHazardousEvents}**`,
	);
	lines.push(
		`- Tenants missing \`is_primary_admin = true\`: **${report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.length}**`,
	);
	lines.push(
		`- Tenants with zero users: **${report.primaryAdminReadiness.tenantsWithZeroUsers.length}**`,
	);
	lines.push(
		`- Unassigned tenantless HEs (\`country_accounts_id IS NULL\`): **${report.primaryAdminReadiness.unassignedTenantlessEvents.total}**`,
	);
	if (
		report.primaryAdminReadiness.unassignedTenantlessEvents.sampleEntityIds
			.length > 0
	) {
		lines.push(
			`  - Sample \`entity_id\`(s): ${report.primaryAdminReadiness.unassignedTenantlessEvents.sampleEntityIds.map((id) => `\`${id}\``).join(", ")}`,
		);
	}
	lines.push(
		`- Broken WI rows with no HE user fallback: **${report.primaryAdminReadiness.brokenRowsWithNoHeUserTotal}**`,
	);
	if (report.primaryAdminReadiness.brokenRowsWithNoHeUserByStatus.length > 0) {
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["Status", "Userless broken rows"],
				report.primaryAdminReadiness.brokenRowsWithNoHeUserByStatus.map((r) => [
					r.status,
					String(r.count),
				]),
			),
		);
	}
	if (report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.length > 0) {
		lines.push("");
		lines.push(
			formatMarkdownTable(
				["`country_account_id`", "Description", "HEs", "Admins", "Users"],
				report.primaryAdminReadiness.tenantsMissingPrimaryAdmin.map((t) => [
					`\`${t.countryAccountId}\``,
					t.shortDescription ?? "",
					String(t.heCount),
					String(t.adminCount),
					String(t.userCount),
				]),
			),
		);
	}

	return lines.join("\n");
}

interface RawWorkflowRow {
	id: string;
	entity_id: string;
	entity_type: string;
	status: string;
	submitted_by_user_id: string | null;
	submitted_at: Date | null;
	validated_by_user_id: string | null;
	validated_at: Date | null;
	approved_by_user_id: string | null;
	approved_at: Date | null;
	published_by_user_id: string | null;
	published_at: Date | null;
	created_at: Date;
	updated_at: Date;
	has_any_he_user: boolean;
	is_tenantless_he: boolean;
}

async function runReadOnlyAudit(
	client: pg.Client,
	limit: number,
): Promise<WorkflowIntegrityReport> {
	const dbMeta = await client.query<{
		database_name: string;
		he_count: number;
		wi_count: number;
		wh_count: number;
	}>(`
		SELECT
			current_database() AS database_name,
			(SELECT count(*)::int FROM public.hazardous_event) AS he_count,
			(SELECT count(*)::int FROM public.workflow_instance) AS wi_count,
			(SELECT count(*)::int FROM public.workflow_history) AS wh_count
	`);

	const wiRowsRes = await client.query<RawWorkflowRow>(`
		SELECT
			wi.id,
			wi.entity_id,
			wi.entity_type,
			wi.status,
			wi.submitted_by_user_id,
			wi.submitted_at,
			wi.validated_by_user_id,
			wi.validated_at,
			wi.approved_by_user_id,
			wi.approved_at,
			wi.published_by_user_id,
			wi.published_at,
			wi.created_at,
			wi.updated_at,
			(
				he.id IS NOT NULL
				AND COALESCE(
					he.published_by_user_id,
					he.validated_by_user_id,
					he.submitted_by_user_id,
					he.updated_by_user_id,
					he.created_by_user_id
				) IS NOT NULL
			) AS has_any_he_user,
			(he.id IS NOT NULL AND he.country_accounts_id IS NULL) AS is_tenantless_he
		FROM public.workflow_instance wi
		LEFT JOIN public.hazardous_event he
			ON he.id = wi.entity_id
			AND wi.entity_type = 'HE'
		ORDER BY wi.entity_type, wi.status, wi.entity_id
	`);

	const evalByKey = new Map<string, WorkflowRowEvaluation>();
	const typeStatusMap = new Map<string, InvariantSummaryRow>();
	const ruleMap = new Map<
		string,
		{
			entityType: string;
			status: string;
			rule: string;
			count: number;
			entityIds: string[];
		}
	>();
	const allBrokenSamples: BrokenRowSample[] = [];
	const userlessByStatus = new Map<string, number>();
	let validRows = 0;
	let totalBroken = 0;
	let tenantlessBroken = 0;
	let brokenRowsWithNoHeUserTotal = 0;

	for (const row of wiRowsRes.rows) {
		const evaluation = evaluateWorkflowInstanceRow({
			id: row.id,
			entityId: row.entity_id,
			entityType: row.entity_type as EntityType,
			status: row.status as Status,
			submittedByUserId: row.submitted_by_user_id,
			submittedAt: row.submitted_at,
			validatedByUserId: row.validated_by_user_id,
			validatedAt: row.validated_at,
			approvedByUserId: row.approved_by_user_id,
			approvedAt: row.approved_at,
			publishedByUserId: row.published_by_user_id,
			publishedAt: row.published_at,
			createdAt: row.created_at,
			updatedAt: row.updated_at,
		});
		evalByKey.set(`${row.entity_type}:${row.entity_id}`, evaluation);

		const tsKey = `${row.entity_type}:${row.status}`;
		const tsEntry = typeStatusMap.get(tsKey) ?? {
			entityType: row.entity_type,
			status: row.status,
			total: 0,
			valid: 0,
			broken: 0,
		};
		tsEntry.total += 1;

		if (evaluation.valid) {
			tsEntry.valid += 1;
			validRows += 1;
		} else {
			tsEntry.broken += 1;
			totalBroken += 1;
			allBrokenSamples.push({
				id: row.id,
				entityId: row.entity_id,
				entityType: row.entity_type,
				status: row.status,
				brokenRules: evaluation.brokenRules,
				primaryError: evaluation.primaryError,
			});
			for (const rule of evaluation.brokenRules) {
				const rKey = `${row.entity_type}:${row.status}:${rule}`;
				const rEntry = ruleMap.get(rKey) ?? {
					entityType: row.entity_type,
					status: row.status,
					rule,
					count: 0,
					entityIds: [],
				};
				rEntry.count += 1;
				if (limit === 0 || rEntry.entityIds.length < limit) {
					rEntry.entityIds.push(row.entity_id);
				}
				ruleMap.set(rKey, rEntry);
			}
			if (row.is_tenantless_he) {
				tenantlessBroken += 1;
			}
			if (
				row.entity_type === "HE" &&
				!row.is_tenantless_he &&
				!row.has_any_he_user
			) {
				brokenRowsWithNoHeUserTotal += 1;
				userlessByStatus.set(
					row.status,
					(userlessByStatus.get(row.status) ?? 0) + 1,
				);
			}
		}

		typeStatusMap.set(tsKey, tsEntry);
	}

	const rejRes = await client.query<{
		entity_id: string;
		entity_type: string;
		status: string;
	}>(`
		SELECT wi.entity_id, wi.entity_type, wi.status
		FROM public.workflow_instance wi
		WHERE wi.entity_type = 'HE'
			AND wi.validated_by_user_id IS NOT NULL
			AND EXISTS (
				SELECT 1
				FROM public.entity_validation_rejection evr
				WHERE evr.entity_id = wi.entity_id
					AND evr.entity_type = 'hazardous_event'
					AND evr.rejected_by_user_id = wi.validated_by_user_id
					AND (
						evr.rejected_at::timestamptz = wi.validated_at
						OR (evr.rejected_at AT TIME ZONE 'UTC') = wi.validated_at
					)
			)
		ORDER BY wi.status, wi.entity_id
	`);

	const rejByStatus = new Map<string, RejectionInValidatedStatusRow>();
	let passedInvariantWithRejection = 0;
	for (const row of rejRes.rows) {
		const passed =
			evalByKey.get(`${row.entity_type}:${row.entity_id}`)?.valid ?? false;
		if (passed) {
			passedInvariantWithRejection += 1;
		}
		const entry = rejByStatus.get(row.status) ?? {
			status: row.status,
			count: 0,
			passedInvariantCount: 0,
		};
		entry.count += 1;
		if (passed) {
			entry.passedInvariantCount += 1;
		}
		rejByStatus.set(row.status, entry);
	}

	const missingWiRes = await client.query<{
		id: string;
		approval_status: string;
	}>(`
		SELECT he.id, he."approvalStatus" AS approval_status
		FROM public.hazardous_event he
		LEFT JOIN public.workflow_instance wi
			ON wi.entity_id = he.id
			AND wi.entity_type = 'HE'
		WHERE wi.id IS NULL
		ORDER BY he."approvalStatus", he.id
	`);
	const missingByStatus = new Map<string, number>();
	for (const row of missingWiRes.rows) {
		missingByStatus.set(
			row.approval_status,
			(missingByStatus.get(row.approval_status) ?? 0) + 1,
		);
	}

	const orphanWiRes = await client.query<{ entity_id: string }>(`
		SELECT wi.entity_id
		FROM public.workflow_instance wi
		LEFT JOIN public.hazardous_event he
			ON he.id = wi.entity_id
		WHERE wi.entity_type = 'HE'
			AND he.id IS NULL
		ORDER BY wi.entity_id
	`);

	const pairedRes = await client.query<{
		entity_id: string;
		legacy_status: string;
		workflow_status: string;
		he_updated_at: Date | null;
		wi_updated_at: Date | null;
	}>(`
		SELECT
			he.id AS entity_id,
			he."approvalStatus" AS legacy_status,
			wi.status AS workflow_status,
			(he.updated_at AT TIME ZONE 'UTC') AS he_updated_at,
			wi.updated_at AS wi_updated_at
		FROM public.hazardous_event he
		JOIN public.workflow_instance wi
			ON wi.entity_id = he.id
			AND wi.entity_type = 'HE'
		ORDER BY he."approvalStatus", wi.status, he.id
	`);

	const matrixMap = new Map<string, StatusMatrixRow>();
	const driftedSamples: DriftedRowSample[] = [];
	let driftTotal = 0;
	let heNewerCount = 0;
	let wiNewerCount = 0;
	let equalOrNullTimestampCount = 0;

	for (const row of pairedRes.rows) {
		const mKey = `${row.legacy_status}::${row.workflow_status}`;
		const mEntry = matrixMap.get(mKey) ?? {
			legacyStatus: row.legacy_status,
			workflowStatus: row.workflow_status,
			count: 0,
		};
		mEntry.count += 1;
		matrixMap.set(mKey, mEntry);

		const expectedStatus = mapLegacyApprovalStatus(row.legacy_status);
		if (expectedStatus !== row.workflow_status) {
			driftTotal += 1;
			const heMs = toTimeMsOrNull(row.he_updated_at);
			const wiMs = toTimeMsOrNull(row.wi_updated_at);
			if (heMs !== null && wiMs !== null && heMs > wiMs) {
				heNewerCount += 1;
			} else if (heMs !== null && wiMs !== null && wiMs > heMs) {
				wiNewerCount += 1;
			} else {
				equalOrNullTimestampCount += 1;
			}
			if (limit === 0 || driftedSamples.length < limit) {
				driftedSamples.push({
					entityId: row.entity_id,
					legacyStatus: row.legacy_status,
					expectedWorkflowStatus: expectedStatus,
					workflowStatus: row.workflow_status,
					heUpdatedAt: toIsoOrNull(row.he_updated_at),
					wiUpdatedAt: toIsoOrNull(row.wi_updated_at),
				});
			}
		}
	}

	const historyRes = await client.query<{
		acting_user_id: string;
		acting_user_email: string | null;
		history_rows: number;
		affected_tenants: number;
	}>(`
		SELECT
			wh.acting_user_id,
			u.email AS acting_user_email,
			count(*)::int AS history_rows,
			count(DISTINCT he.country_accounts_id)::int AS affected_tenants
		FROM public.workflow_history wh
		JOIN public.workflow_instance wi
			ON wi.id = wh.instance_id
			AND wi.entity_type = 'HE'
		JOIN public.hazardous_event he
			ON he.id = wi.entity_id
		LEFT JOIN public."user" u
			ON u.id = wh.acting_user_id
		WHERE he.country_accounts_id IS NOT NULL
			AND NOT EXISTS (
				SELECT 1
				FROM public.user_country_accounts uca
				WHERE uca.user_id = wh.acting_user_id
					AND uca.country_accounts_id = he.country_accounts_id
			)
		GROUP BY wh.acting_user_id, u.email
		ORDER BY history_rows DESC, wh.acting_user_id
	`);

	const totalCrossTenantRows = historyRes.rows.reduce(
		(sum, r) => sum + r.history_rows,
		0,
	);

	const tenantRes = await client.query<{
		country_account_id: string;
		short_description: string | null;
		he_count: number;
		primary_admin_count: number;
		admin_count: number;
		user_count: number;
	}>(`
		SELECT
			ca.id AS country_account_id,
			ca.short_description,
			count(DISTINCT he.id)::int AS he_count,
			count(DISTINCT uca.user_id) FILTER (WHERE uca.is_primary_admin = true)::int AS primary_admin_count,
			count(DISTINCT uca.user_id) FILTER (WHERE uca.role = 'admin')::int AS admin_count,
			count(DISTINCT uca.user_id)::int AS user_count
		FROM public.hazardous_event he
		JOIN public.country_accounts ca
			ON ca.id = he.country_accounts_id
		LEFT JOIN public.user_country_accounts uca
			ON uca.country_accounts_id = ca.id
		GROUP BY ca.id, ca.short_description
		ORDER BY he_count DESC, ca.id
	`);

	const tenantlessHeRes = await client.query<{ id: string }>(`
		SELECT id
		FROM public.hazardous_event
		WHERE country_accounts_id IS NULL
		ORDER BY id
	`);

	const mappedTenants: TenantPrimaryAdminIssueRow[] = tenantRes.rows.map(
		(t) => ({
			countryAccountId: t.country_account_id,
			shortDescription: t.short_description,
			heCount: t.he_count,
			primaryAdminCount: t.primary_admin_count,
			adminCount: t.admin_count,
			userCount: t.user_count,
		}),
	);

	const meta = dbMeta.rows[0];
	const report: WorkflowIntegrityReport = {
		generatedAt: new Date().toISOString(),
		databaseName: meta.database_name,
		status: "PASS",
		sampleLimit: limit,
		overview: {
			hazardousEvents: meta.he_count,
			workflowInstances: meta.wi_count,
			workflowHistory: meta.wh_count,
			tenantsWithHazardousEvents: mappedTenants.length,
		},
		invariantAudit: {
			totalRows: wiRowsRes.rows.length,
			validRows,
			totalBroken,
			tenantlessBroken,
			byTypeAndStatus: [...typeStatusMap.values()],
			byRule: [...ruleMap.values()]
				.sort((a, b) => b.count - a.count || a.rule.localeCompare(b.rule))
				.map((r) => ({
					entityType: r.entityType,
					status: r.status,
					rule: r.rule,
					count: r.count,
					sampleEntityIds: r.entityIds,
				})),
			samples: applyLimit(allBrokenSamples, limit),
		},
		semanticCorruption: {
			totalRejectionInValidated: rejRes.rows.length,
			passedInvariantCount: passedInvariantWithRejection,
			byStatus: [...rejByStatus.values()],
			sampleEntityIds: applyLimit(
				rejRes.rows.map((r) => r.entity_id),
				limit,
			),
		},
		consistency: {
			missingWorkflowInstances: {
				total: missingWiRes.rows.length,
				byLegacyStatus: [...missingByStatus.entries()].map(
					([legacyStatus, count]) => ({ legacyStatus, count }),
				),
				sampleEntityIds: applyLimit(
					missingWiRes.rows.map((r) => r.id),
					limit,
				),
			},
			orphanWorkflowInstances: {
				total: orphanWiRes.rows.length,
				sampleEntityIds: applyLimit(
					orphanWiRes.rows.map((r) => r.entity_id),
					limit,
				),
			},
			statusMatrix: [...matrixMap.values()],
			statusDrift: {
				total: driftTotal,
				heNewerCount,
				wiNewerCount,
				equalOrNullTimestampCount,
				samples: driftedSamples,
			},
		},
		historyAttribution: {
			totalCrossTenantRows,
			totalCrossTenantActors: historyRes.rows.length,
			byActingUser: applyLimit(
				historyRes.rows.map((r) => ({
					actingUserId: r.acting_user_id,
					actingUserEmail: r.acting_user_email,
					historyRows: r.history_rows,
					affectedTenants: r.affected_tenants,
				})),
				limit,
			),
		},
		primaryAdminReadiness: {
			tenantsWithHazardousEvents: mappedTenants.length,
			tenantsMissingPrimaryAdmin: mappedTenants.filter(
				(t) => t.primaryAdminCount === 0,
			),
			tenantsWithZeroUsers: mappedTenants.filter((t) => t.userCount === 0),
			unassignedTenantlessEvents: {
				total: tenantlessHeRes.rows.length,
				sampleEntityIds: applyLimit(
					tenantlessHeRes.rows.map((r) => r.id),
					limit,
				),
			},
			brokenRowsWithNoHeUserTotal,
			brokenRowsWithNoHeUserByStatus: [...userlessByStatus.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([status, count]) => ({ status, count })),
		},
	};

	report.status = hasIntegrityIssues(report) ? "ISSUES FOUND" : "PASS";
	return report;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
	let options: CliOptions;
	try {
		options = parseArgs(argv);
	} catch (err) {
		console.error(`Error: ${(err as Error).message}`);
		console.error("");
		console.error(CLI_USAGE);
		return 1;
	}

	if (options.help) {
		console.log(CLI_USAGE);
		return 0;
	}

	dotenv.config({ quiet: true });

	let connectionString: string;
	try {
		connectionString = resolveDatabaseUrl(options, process.env);
	} catch (err) {
		console.error(`Error: ${(err as Error).message}`);
		return 1;
	}

	const client = new pg.Client({ connectionString });
	let report: WorkflowIntegrityReport;

	try {
		await client.connect();
		await client.query("BEGIN TRANSACTION READ ONLY");
		try {
			report = await runReadOnlyAudit(client, options.limit);
		} finally {
			await client.query("ROLLBACK").catch(() => {});
		}
	} catch (err) {
		console.error(`Database audit failed: ${(err as Error).message}`);
		return 1;
	} finally {
		await client.end().catch(() => {});
	}

	const output =
		options.format === "json"
			? JSON.stringify(report, null, 2)
			: options.format === "markdown"
				? formatReportMarkdown(report)
				: formatReportText(report);

	if (options.out) {
		mkdirSync(dirname(options.out), { recursive: true });
		writeFileSync(options.out, `${output}\n`, "utf8");
		console.error(`Wrote ${options.format} report to ${options.out}`);
	} else {
		console.log(output);
	}

	return hasIntegrityIssues(report) ? 2 : 0;
}

const isDirectExecution =
	process.argv[1] !== undefined &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
	main().then(
		(code) => {
			process.exitCode = code;
		},
		(err) => {
			console.error(err);
			process.exitCode = 1;
		},
	);
}
