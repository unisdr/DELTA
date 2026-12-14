import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import dotenv from "dotenv";
import pg from "pg";
import {
	isAllowedAttachmentTag,
	isAllowedAttachmentUrl,
} from "../app/domains/hazardous-events/application/attachmentInputPolicy";
import { sanitizeBasename } from "../app/domains/shared/attachments/application/sanitizeBasename";

export type OutputFormat = "text" | "markdown" | "json";

export interface CliOptions {
	databaseUrl?: string;
	database?: string;
	format: OutputFormat;
	out?: string;
	limit: number;
	help: boolean;
}

export const CLI_USAGE = `Usage: yarn check:he-attachments-migration [options]
   or: ./scripts/check-he-attachments-migration.sh [options]

Read-only diagnostic report for hazardous_event.attachments (pre-flight) and
hazardous_event_attachment (post-migration invariant audit).
All queries execute strictly inside BEGIN TRANSACTION READ ONLY.

Options:
  --database-url <url>          PostgreSQL connection string (defaults to DATABASE_URL)
  --database <name>             Override database name in DATABASE_URL
  --format <text|markdown|json> Output format (default: text)
  --json                        Shorthand for --format json
  --out <path>                  Write report to a file instead of stdout
  --limit <n>                   Max sample IDs per category (default: 20; 0 = unlimited)
  -h, --help                    Show this help message

Exit codes:
  0  Clean (zero pending tenant-owned migrations and zero persisted row issues)
  2  Pending migration or persisted invariant issues found
  1  Usage or database error
`;

export class CliUsageError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CliUsageError";
	}
}

export type LegacyItemCategory =
	| "validFile"
	| "validLink"
	| "validLinkNormalizedHttps"
	| "duplicateFileSkipped"
	| "stagedTempSkipped"
	| "crossTenantSkipped"
	| "unsafePathSkipped"
	| "invalidUrlSkipped"
	| "malformedItemSkipped"
	| "stringAttachmentsClearedToNull"
	| "nonArraySkipped";

export interface ClonedEventPathMismatchSample {
	eventId: string;
	pathEventId: string;
	fileKey: string;
}

export interface LegacyItemClassification {
	category: Exclude<
		LegacyItemCategory,
		| "duplicateFileSkipped"
		| "stringAttachmentsClearedToNull"
		| "nonArraySkipped"
	>;
	fileKey?: string;
	clonedPathMismatch?: {
		pathEventId: string;
		fileKey: string;
	};
}

export interface LegacyItemAuditSummary {
	category: LegacyItemCategory;
	count: number;
	sampleEventIds: string[];
}

export interface PersistedAttachmentRowInput {
	id: string;
	hazardousEventId: string;
	title: unknown;
	type: unknown;
	url: unknown;
	tag: unknown;
	fileKey: unknown;
	fileName: unknown;
	fileType: unknown;
	fileSize: unknown;
}

export interface PersistedAttachmentEvaluation {
	valid: boolean;
	brokenRules: string[];
	primaryError: string | null;
}

export interface PersistedIssueSummaryRow {
	rule: string;
	count: number;
	sampleIds: Array<{ attachmentId: string; hazardousEventId: string }>;
}

export interface EventMigrationStatusSummary {
	totalEvents: number;
	eventsWithLegacyAttachments: number;
	eventsAlreadyMigrated: number;
	unmigratedTenantOwnedEvents: number;
	tenantlessEventsWithLegacyAttachments: number;
	stringTypedLegacyEvents: number;
	nonArrayLegacyEvents: number;
}

export interface AttachmentMigrationReport {
	generatedAt: string;
	databaseName: string;
	status: "PASS" | "ISSUES FOUND";
	sampleLimit: number;
	eventCoverage: EventMigrationStatusSummary;
	legacyClassification: {
		unmigratedTenantOwnedEventsAudited: number;
		byCategory: LegacyItemAuditSummary[];
	};
	clonedEventPathMismatches: {
		total: number;
		samples: ClonedEventPathMismatchSample[];
	};
	persistedAudit: {
		totalRows: number;
		validRows: number;
		invalidRows: number;
		byRule: PersistedIssueSummaryRow[];
	};
}

export interface ReadOnlyQueryClient {
	query<T extends pg.QueryResultRow = pg.QueryResultRow>(
		text: string,
	): Promise<{ rows: T[] }>;
}

const SCHEMELESS_HOST_PATTERN =
	/^([A-Za-z0-9-]+\.)+[A-Za-z]{2,}(:[0-9]{1,5})?([/?#].*)?$/;
const SCHEME_PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WHITESPACE_OR_CTRL_PATTERN = /[\s\x00-\x1f\x7f]/;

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
	if (next === undefined || next.length === 0 || next.startsWith("-")) {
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLegacyItemType(
	item: Record<string, unknown>,
): "File" | "Link" | null {
	if (item.file_option === "Link") return "Link";
	if (item.file_option === "File") return "File";
	const rawOption =
		typeof item.file_option === "string" ? item.file_option.trim() : "";
	if (rawOption !== "") return null;

	const hasFile =
		(isPlainObject(item.file) &&
			typeof item.file.name === "string" &&
			item.file.name.trim() !== "") ||
		(typeof item.file === "string" && item.file.trim() !== "");
	if (hasFile) return "File";

	if (typeof item.url === "string" && item.url.trim() !== "") {
		return "Link";
	}
	return null;
}

function extractRawFilePath(item: Record<string, unknown>): string | null {
	if (isPlainObject(item.file) && typeof item.file.name === "string") {
		const trimmed = item.file.name.trim();
		return trimmed.length > 0 ? trimmed : null;
	}
	if (typeof item.file === "string") {
		const trimmed = item.file.trim();
		return trimmed.length > 0 ? trimmed : null;
	}
	if (typeof item.fileName === "string") {
		const trimmed = item.fileName.trim();
		return trimmed.length > 0 ? trimmed : null;
	}
	return null;
}

function classifyLegacyFileItem(
	item: Record<string, unknown>,
	context: { eventId: string; tenantId: string },
): LegacyItemClassification {
	const rawPath = extractRawFilePath(item);
	if (!rawPath) {
		return { category: "malformedItemSkipped" };
	}

	// Check escaped "\u0000" before normalizing backslashes to forward slashes.
	if (rawPath.includes("\0") || rawPath.includes("\\u0000")) {
		return { category: "unsafePathSkipped" };
	}

	const normPath = rawPath.replace(/\\/g, "/");
	if (normPath.endsWith("/")) {
		return { category: "unsafePathSkipped" };
	}

	const segments = normPath.split("/").filter((s) => s.length > 0);
	if (segments.includes("temp")) {
		return { category: "stagedTempSkipped" };
	}
	if (segments.includes(".") || segments.includes("..")) {
		return { category: "unsafePathSkipped" };
	}

	for (const seg of segments) {
		if (
			seg.startsWith("tenant-") &&
			seg.slice("tenant-".length) !== context.tenantId
		) {
			return { category: "crossTenantSkipped" };
		}
	}

	let fileKey: string;
	try {
		fileKey = sanitizeBasename(normPath);
	} catch {
		return { category: "unsafePathSkipped" };
	}

	const heIdx = segments.indexOf("hazardous-event");
	const clonedPathMismatch =
		heIdx >= 0 &&
		heIdx + 2 < segments.length &&
		segments[heIdx + 1] !== context.eventId
			? { pathEventId: segments[heIdx + 1], fileKey }
			: undefined;

	return {
		category: "validFile",
		fileKey,
		...(clonedPathMismatch ? { clonedPathMismatch } : {}),
	};
}

function classifyLegacyLinkItem(
	item: Record<string, unknown>,
): LegacyItemClassification {
	const rawUrl =
		typeof item.url === "string"
			? item.url.trim()
			: typeof item.href === "string"
				? item.href.trim()
				: "";

	if (rawUrl.length === 0 || WHITESPACE_OR_CTRL_PATTERN.test(rawUrl)) {
		return { category: "invalidUrlSkipped" };
	}

	if (isAllowedAttachmentUrl(rawUrl)) {
		return { category: "validLink" };
	}

	if (
		!SCHEME_PREFIX_PATTERN.test(rawUrl) &&
		SCHEMELESS_HOST_PATTERN.test(rawUrl) &&
		isAllowedAttachmentUrl(`https://${rawUrl}`)
	) {
		return { category: "validLinkNormalizedHttps" };
	}

	return { category: "invalidUrlSkipped" };
}

export function classifyLegacyAttachmentItem(
	item: unknown,
	context: { eventId: string; tenantId: string },
): LegacyItemClassification {
	if (!isPlainObject(item)) {
		return { category: "malformedItemSkipped" };
	}

	const itemType = resolveLegacyItemType(item);
	if (itemType === "File") {
		return classifyLegacyFileItem(item, context);
	}
	if (itemType === "Link") {
		return classifyLegacyLinkItem(item);
	}
	return { category: "malformedItemSkipped" };
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function evaluatePersistedAttachmentRow(
	row: PersistedAttachmentRowInput,
): PersistedAttachmentEvaluation {
	const brokenRules: string[] = [];

	if (typeof row.title !== "string") {
		brokenRules.push("invalid_title");
	}
	if (!isAllowedAttachmentTag(row.tag)) {
		brokenRules.push("invalid_attachment_tag");
	}

	if (row.type === "File") {
		if (!isNonEmptyString(row.fileKey)) {
			brokenRules.push("empty_file_key");
		} else {
			const hasPathSep =
				row.fileKey.includes("/") || row.fileKey.includes("\\");
			let validBase = false;
			try {
				validBase = sanitizeBasename(row.fileKey) === row.fileKey;
			} catch {
				validBase = false;
			}
			if (hasPathSep || !validBase) {
				brokenRules.push("non_bare_file_key");
			}
		}

		if (!isNonEmptyString(row.fileName)) {
			brokenRules.push("empty_file_name");
		}
		if (!isNonEmptyString(row.fileType)) {
			brokenRules.push("empty_file_type");
		}

		const numericSize =
			typeof row.fileSize === "string" && /^\d+$/.test(row.fileSize)
				? Number(row.fileSize)
				: row.fileSize;
		if (
			typeof numericSize !== "number" ||
			!Number.isSafeInteger(numericSize) ||
			numericSize < 0
		) {
			brokenRules.push("invalid_file_size");
		}

		if (row.url !== null) {
			brokenRules.push("unexpected_url_on_file");
		}
	} else if (row.type === "Link") {
		if (typeof row.url !== "string" || !isAllowedAttachmentUrl(row.url)) {
			brokenRules.push("invalid_attachment_url");
		}
		if (
			row.fileKey !== null ||
			row.fileName !== null ||
			row.fileType !== null ||
			row.fileSize !== null
		) {
			brokenRules.push("unexpected_file_fields_on_link");
		}
	} else {
		brokenRules.push("invalid_attachment_type");
	}

	return {
		valid: brokenRules.length === 0,
		brokenRules,
		primaryError: brokenRules[0] ?? null,
	};
}

export function hasAuditIssues(report: AttachmentMigrationReport): boolean {
	return (
		report.eventCoverage.unmigratedTenantOwnedEvents > 0 ||
		report.persistedAudit.invalidRows > 0
	);
}

function extractDatabaseName(connectionString: string): string {
	try {
		const parsed = new URL(connectionString);
		return decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "unknown";
	} catch {
		return "unknown";
	}
}

interface LegacyEventAuditRow {
	id: string;
	country_accounts_id: string | null;
	attachments_type: string | null;
	attachments: unknown;
	ca_count: number;
}

interface PersistedDbAttachmentRow {
	id: string;
	hazardous_event_id: string;
	title: unknown;
	type: unknown;
	url: unknown;
	tag: unknown;
	file_key: unknown;
	file_name: unknown;
	file_type: unknown;
	file_size: unknown;
}

function auditLegacyEvents(
	rows: readonly LegacyEventAuditRow[],
	limit: number,
): {
	eventCoverage: EventMigrationStatusSummary;
	legacyClassification: AttachmentMigrationReport["legacyClassification"];
	clonedEventPathMismatches: AttachmentMigrationReport["clonedEventPathMismatches"];
} {
	const categoryMap = new Map<LegacyItemCategory, Set<string>>();
	const categoryCounts = new Map<LegacyItemCategory, number>();
	const recordCategory = (category: LegacyItemCategory, eventId: string) => {
		categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
		let ids = categoryMap.get(category);
		if (!ids) {
			ids = new Set<string>();
			categoryMap.set(category, ids);
		}
		if (limit === 0 || ids.size < limit) {
			ids.add(eventId);
		}
	};

	const clonedMismatches: ClonedEventPathMismatchSample[] = [];
	let totalClonedMismatches = 0;

	let eventsWithLegacyAttachments = 0;
	let eventsAlreadyMigrated = 0;
	let unmigratedTenantOwnedEvents = 0;
	let tenantlessEventsWithLegacyAttachments = 0;
	let stringTypedLegacyEvents = 0;
	let nonArrayLegacyEvents = 0;
	let unmigratedAuditedCount = 0;

	for (const row of rows) {
		if (row.ca_count > 0) {
			eventsAlreadyMigrated += 1;
		}
		if (row.attachments_type !== null) {
			eventsWithLegacyAttachments += 1;
		}

		// Inspect all tenant-owned array rows for cloned-account path mismatches
		// both before and after migration so admins retain visibility.
		if (
			row.country_accounts_id !== null &&
			row.attachments_type === "array" &&
			Array.isArray(row.attachments)
		) {
			for (const item of row.attachments) {
				const classified = classifyLegacyAttachmentItem(item, {
					eventId: row.id,
					tenantId: row.country_accounts_id,
				});
				if (classified.clonedPathMismatch) {
					totalClonedMismatches += 1;
					if (limit === 0 || clonedMismatches.length < limit) {
						clonedMismatches.push({
							eventId: row.id,
							pathEventId: classified.clonedPathMismatch.pathEventId,
							fileKey: classified.clonedPathMismatch.fileKey,
						});
					}
				}
			}
		}

		if (row.attachments_type === null) {
			continue;
		}

		if (row.country_accounts_id === null) {
			tenantlessEventsWithLegacyAttachments += 1;
			continue;
		}

		// SQL Statement 2 clears string-typed attachments on all tenant-owned rows
		// regardless of whether CA attachments already exist.
		if (row.attachments_type === "string") {
			stringTypedLegacyEvents += 1;
			unmigratedTenantOwnedEvents += 1;
			unmigratedAuditedCount += 1;
			recordCategory("stringAttachmentsClearedToNull", row.id);
			continue;
		}

		if (row.ca_count > 0) {
			continue;
		}

		unmigratedAuditedCount += 1;

		if (row.attachments_type !== "array" || !Array.isArray(row.attachments)) {
			nonArrayLegacyEvents += 1;
			recordCategory("nonArraySkipped", row.id);
			continue;
		}

		const seenFileKeys = new Set<string>();
		let hasMigratableItem = false;

		for (const item of row.attachments) {
			const classified = classifyLegacyAttachmentItem(item, {
				eventId: row.id,
				tenantId: row.country_accounts_id,
			});
			if (classified.category === "validFile" && classified.fileKey) {
				if (seenFileKeys.has(classified.fileKey)) {
					recordCategory("duplicateFileSkipped", row.id);
					continue;
				}
				seenFileKeys.add(classified.fileKey);
				hasMigratableItem = true;
			} else if (
				classified.category === "validLink" ||
				classified.category === "validLinkNormalizedHttps"
			) {
				hasMigratableItem = true;
			}
			recordCategory(classified.category, row.id);
		}

		if (hasMigratableItem) {
			unmigratedTenantOwnedEvents += 1;
		}
	}

	const byCategory: LegacyItemAuditSummary[] = [...categoryCounts.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([category, count]) => ({
			category,
			count,
			sampleEventIds: [...(categoryMap.get(category) ?? [])],
		}));

	return {
		eventCoverage: {
			totalEvents: rows.length,
			eventsWithLegacyAttachments,
			eventsAlreadyMigrated,
			unmigratedTenantOwnedEvents,
			tenantlessEventsWithLegacyAttachments,
			stringTypedLegacyEvents,
			nonArrayLegacyEvents,
		},
		legacyClassification: {
			unmigratedTenantOwnedEventsAudited: unmigratedAuditedCount,
			byCategory,
		},
		clonedEventPathMismatches: {
			total: totalClonedMismatches,
			samples: clonedMismatches,
		},
	};
}

function auditPersistedAttachments(
	rows: readonly PersistedDbAttachmentRow[],
	limit: number,
): AttachmentMigrationReport["persistedAudit"] {
	let validRows = 0;
	let invalidRows = 0;
	const ruleMap = new Map<string, PersistedIssueSummaryRow>();

	for (const row of rows) {
		const evalResult = evaluatePersistedAttachmentRow({
			id: row.id,
			hazardousEventId: row.hazardous_event_id,
			title: row.title,
			type: row.type,
			url: row.url,
			tag: row.tag,
			fileKey: row.file_key,
			fileName: row.file_name,
			fileType: row.file_type,
			fileSize: row.file_size,
		});
		if (evalResult.valid) {
			validRows += 1;
			continue;
		}
		invalidRows += 1;
		for (const rule of evalResult.brokenRules) {
			const entry = ruleMap.get(rule) ?? {
				rule,
				count: 0,
				sampleIds: [],
			};
			entry.count += 1;
			if (limit === 0 || entry.sampleIds.length < limit) {
				entry.sampleIds.push({
					attachmentId: row.id,
					hazardousEventId: row.hazardous_event_id,
				});
			}
			ruleMap.set(rule, entry);
		}
	}

	return {
		totalRows: rows.length,
		validRows,
		invalidRows,
		byRule: [...ruleMap.values()].sort((a, b) => a.rule.localeCompare(b.rule)),
	};
}

export async function runReadOnlyAudit(
	client: ReadOnlyQueryClient,
	limit: number,
	databaseName: string,
): Promise<AttachmentMigrationReport> {
	const eventsRes = await client.query<LegacyEventAuditRow>(`
		SELECT
			he.id,
			he.country_accounts_id,
			jsonb_typeof(he.attachments) AS attachments_type,
			he.attachments,
			(
				SELECT count(*)::int
				FROM public.hazardous_event_attachment a
				WHERE a.hazardous_event_id = he.id
			) AS ca_count
		FROM public.hazardous_event he
		ORDER BY he.id
	`);

	const persistedRes = await client.query<PersistedDbAttachmentRow>(`
		SELECT
			id,
			hazardous_event_id,
			title,
			type,
			url,
			tag,
			file_key,
			file_name,
			file_type,
			file_size
		FROM public.hazardous_event_attachment
		ORDER BY hazardous_event_id, id
	`);

	const legacySummary = auditLegacyEvents(eventsRes.rows, limit);
	const persistedAudit = auditPersistedAttachments(persistedRes.rows, limit);

	const report: AttachmentMigrationReport = {
		generatedAt: new Date().toISOString(),
		databaseName,
		status: "PASS",
		sampleLimit: limit,
		...legacySummary,
		persistedAudit,
	};

	report.status = hasAuditIssues(report) ? "ISSUES FOUND" : "PASS";
	return report;
}

export function formatReportText(report: AttachmentMigrationReport): string {
	const lines: string[] = [
		"Hazardous Event Attachments Migration Audit Report",
		`Generated: ${report.generatedAt}`,
		`Database: ${report.databaseName}`,
		`Status: ${report.status}`,
		"",
		"1. Event Migration Coverage",
		`  Total hazardous_event rows: ${report.eventCoverage.totalEvents}`,
		`  Events with legacy attachments JSONB: ${report.eventCoverage.eventsWithLegacyAttachments}`,
		`  Events with hazardous_event_attachment rows: ${report.eventCoverage.eventsAlreadyMigrated}`,
		`  Pending tenant-owned events to migrate: ${report.eventCoverage.unmigratedTenantOwnedEvents}`,
		`  String-typed legacy events (cleared to NULL): ${report.eventCoverage.stringTypedLegacyEvents}`,
		`  Non-array legacy events (skipped): ${report.eventCoverage.nonArrayLegacyEvents}`,
		`  Tenantless events with legacy attachments (skipped): ${report.eventCoverage.tenantlessEventsWithLegacyAttachments}`,
		"",
		"2. Unmigrated Legacy Item Classification",
		`  Tenant-owned events audited: ${report.legacyClassification.unmigratedTenantOwnedEventsAudited}`,
	];

	if (report.legacyClassification.byCategory.length === 0) {
		lines.push("  None");
	} else {
		for (const item of report.legacyClassification.byCategory) {
			lines.push(
				`  - ${item.category}: ${item.count} (samples: ${item.sampleEventIds.join(", ") || "none"})`,
			);
		}
	}

	lines.push("", "3. Cloned-Account Path Mismatch Warnings (non-blocking)");
	lines.push(
		`  Total mismatched file paths (<pathEventId> !== hazardous_event.id): ${report.clonedEventPathMismatches.total}`,
	);
	for (const sample of report.clonedEventPathMismatches.samples) {
		lines.push(
			`  - eventId=${sample.eventId} pathEventId=${sample.pathEventId} fileKey=${sample.fileKey}`,
		);
	}

	lines.push("", "4. Persisted hazardous_event_attachment Invariant Audit");
	lines.push(`  Total rows: ${report.persistedAudit.totalRows}`);
	lines.push(`  Valid rows: ${report.persistedAudit.validRows}`);
	lines.push(`  Invalid rows: ${report.persistedAudit.invalidRows}`);
	for (const rule of report.persistedAudit.byRule) {
		const sampleText = rule.sampleIds
			.map((s) => `${s.attachmentId} (event ${s.hazardousEventId})`)
			.join(", ");
		lines.push(`  - ${rule.rule}: ${rule.count} (samples: ${sampleText})`);
	}

	return lines.join("\n");
}

export function formatReportMarkdown(
	report: AttachmentMigrationReport,
): string {
	const lines: string[] = [
		"# Hazardous Event Attachments Migration Audit Report",
		"",
		`- **Generated:** ${report.generatedAt}`,
		`- **Database:** \`${report.databaseName}\``,
		`- **Status:** **${report.status}**`,
		"",
		"## Event Migration Coverage",
		"",
		`- Total \`hazardous_event\` rows: ${report.eventCoverage.totalEvents}`,
		`- Events with legacy \`attachments\`: ${report.eventCoverage.eventsWithLegacyAttachments}`,
		`- Events with \`hazardous_event_attachment\` rows: ${report.eventCoverage.eventsAlreadyMigrated}`,
		`- Pending tenant-owned events to migrate: ${report.eventCoverage.unmigratedTenantOwnedEvents}`,
		`- String-typed legacy events (cleared to \`NULL\`): ${report.eventCoverage.stringTypedLegacyEvents}`,
		`- Non-array legacy events (skipped): ${report.eventCoverage.nonArrayLegacyEvents}`,
		`- Tenantless events with legacy attachments (skipped): ${report.eventCoverage.tenantlessEventsWithLegacyAttachments}`,
		"",
		"## Unmigrated Legacy Item Classification",
		"",
	];

	if (report.legacyClassification.byCategory.length === 0) {
		lines.push("None.");
	} else {
		lines.push("| Category | Count | Sample Event IDs |");
		lines.push("| --- | ---: | --- |");
		for (const item of report.legacyClassification.byCategory) {
			lines.push(
				`| \`${item.category}\` | ${item.count} | ${item.sampleEventIds.map((id) => `\`${id}\``).join(", ") || "-"} |`,
			);
		}
	}

	lines.push("", "## Cloned-Account Path Mismatch Warnings", "");
	lines.push(
		`Total mismatched paths (\`<pathEventId> !== hazardous_event.id\`): **${report.clonedEventPathMismatches.total}**`,
	);
	if (report.clonedEventPathMismatches.samples.length > 0) {
		lines.push("", "| Event ID | Path Event ID | File Key |");
		lines.push("| --- | --- | --- |");
		for (const s of report.clonedEventPathMismatches.samples) {
			lines.push(
				`| \`${s.eventId}\` | \`${s.pathEventId}\` | \`${s.fileKey}\` |`,
			);
		}
	}

	lines.push("", "## Persisted Row Invariant Audit", "");
	lines.push(
		`- Total rows: ${report.persistedAudit.totalRows}`,
		`- Valid rows: ${report.persistedAudit.validRows}`,
		`- Invalid rows: ${report.persistedAudit.invalidRows}`,
	);
	if (report.persistedAudit.byRule.length > 0) {
		lines.push("", "| Rule | Count | Sample Attachment / Event IDs |");
		lines.push("| --- | ---: | --- |");
		for (const rule of report.persistedAudit.byRule) {
			const samples = rule.sampleIds
				.map((s) => `\`${s.attachmentId}\` (\`${s.hazardousEventId}\`)`)
				.join(", ");
			lines.push(`| \`${rule.rule}\` | ${rule.count} | ${samples} |`);
		}
	}

	return lines.join("\n");
}

const REPORT_FORMATTERS: Record<
	OutputFormat,
	(report: AttachmentMigrationReport) => string
> = {
	json: (report) => JSON.stringify(report, null, 2),
	markdown: formatReportMarkdown,
	text: formatReportText,
};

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
	let report: AttachmentMigrationReport;

	try {
		await client.connect();
		await client.query("BEGIN TRANSACTION READ ONLY");
		try {
			report = await runReadOnlyAudit(
				client,
				options.limit,
				extractDatabaseName(connectionString),
			);
		} finally {
			await client.query("ROLLBACK").catch(() => {});
		}
	} catch (err) {
		console.error(`Database audit failed: ${(err as Error).message}`);
		return 1;
	} finally {
		await client.end().catch(() => {});
	}

	const output = REPORT_FORMATTERS[options.format](report);

	if (options.out) {
		mkdirSync(dirname(options.out), { recursive: true });
		writeFileSync(options.out, `${output}\n`, "utf8");
		console.error(`Wrote ${options.format} report to ${options.out}`);
	} else {
		console.log(output);
	}

	return hasAuditIssues(report) ? 2 : 0;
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
