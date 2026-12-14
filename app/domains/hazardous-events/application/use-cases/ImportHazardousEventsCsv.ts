import type { Tx } from "~/db.server";
import type { ILogger } from "~/shared/logging/ILogger";
import type { ITransactionRunner } from "~/shared/persistence/ITransactionRunner";
import { DomainError } from "~/shared/errors";
import type { IAttachmentStoragePort } from "~/domains/shared/attachments/application/ports/IAttachmentStoragePort";
import { WorkflowInstanceCorruptedError } from "~/domains/validation-workflow/application/errors/WorkflowInstanceErrors";
import type { WorkflowInstance } from "~/domains/validation-workflow/domain/WorkflowInstance";
import type { ApplyImportedWorkflowStatusUseCase } from "~/domains/validation-workflow/application/use-cases/ApplyImportedWorkflowStatus";
import type { GetWorkflowInstanceByEntityUseCase } from "~/domains/validation-workflow/application/use-cases/GetWorkflowInstanceByEntity";
import type { IHazardousEventRepository } from "../ports/IHazardousEventRepository";
import type { ISpecificHazardTaxonomyRepository } from "../ports/ISpecificHazardTaxonomyRepository";
import type { IDivisionRepository } from "../ports/IDivisionRepository";
import type { HazardousEventExportRow } from "../dto/HazardousEventExportRow";
import {
	MAX_REPORTED_CSV_ERRORS,
	type HazardousEventCsvFileError,
	type HazardousEventCsvImportMode,
	type HazardousEventCsvImportResult,
	type HazardousEventCsvRowError,
	type HazardousEventCsvSkippedRow,
} from "../dto/HazardousEventCsvImportResult";
import { checkHeader, isCsvImportMode } from "../csv/hazardousEventCsvColumns";
import {
	collectDivisionIds,
	collectSourceRefs,
	mapCsvRows,
	type MappedCsvRow,
} from "../csv/mapCsvRowToCommand";
import {
	changedColumns,
	checkUpdateRow,
	planCreatePathRow,
	heldFileKeys,
	planUpdateRow,
	rowAttachmentInputs,
	rowErrorForDomainError,
	toCreateCommand,
	toUpdateCommand,
	type CsvCommandContext,
} from "../csv/importRowPolicy";
import type { CreateHazardousEventUseCase } from "./CreateHazardousEvent";
import type { UpdateHazardousEventUseCase } from "./UpdateHazardousEvent";
import { deleteAttachmentFiles } from "./deleteAttachmentFiles";

export interface ImportHazardousEventsCsvCommand {
	tenantId: string;
	actingUserId: string;
	role: string | null;
	/** Raw posted mode; anything but create/update/upsert gives `invalid_mode`. */
	mode: string;
	header: readonly string[];
	rows: readonly (readonly string[])[];
	/** Physical line of `rows[0]` (D1). */
	firstDataLine: number;
	/** Physical start line of each row, when the parser knows it. */
	lineNumbers?: readonly number[];
}

/** Stops the row loop so `transactionRunner.run` rolls the whole file back (D4 step 3). */
class CsvRowRejected extends Error {
	constructor(
		readonly rowError: HazardousEventCsvRowError,
		options?: ErrorOptions,
	) {
		super("CSV row rejected", options);
	}
}

type Counts = { created: number; updated: number; unchanged: number };

/** Files an update row removed, deleted only once the import has committed (D7). */
type FileDeletion = { ownerId: string; fileKeys: readonly string[] };

type WrittenRows = {
	counts: Counts;
	skippedRows: HazardousEventCsvSkippedRow[];
	fileDeletions: FileDeletion[];
};

type RejectedResult = Extract<HazardousEventCsvImportResult, { ok: false }>;

const MAX_ECHOED_COLUMN_LENGTH = 100;

/** A header cell is echoed as `column`; a huge one must not travel back in full. */
function truncateColumn<T extends { column?: string }>(error: T): T {
	return error.column === undefined ||
		error.column.length <= MAX_ECHOED_COLUMN_LENGTH
		? error
		: { ...error, column: error.column.slice(0, MAX_ECHOED_COLUMN_LENGTH) };
}

/** All or nothing except skipped rows (6d-1 D4, 6n D17); row and file problems are returned as data (OD-6). */
export class ImportHazardousEventsCsvUseCase {
	constructor(
		private readonly logger: ILogger,
		private readonly hazardousEventRepository: Pick<
			IHazardousEventRepository,
			"findIdByApiImportId" | "findExportRows"
		>,
		private readonly taxonomyRepository: Pick<
			ISpecificHazardTaxonomyRepository,
			"findBySourceRefIds"
		>,
		private readonly createHazardousEventUseCase: Pick<
			CreateHazardousEventUseCase,
			"execute"
		>,
		private readonly updateHazardousEventUseCase: Pick<
			UpdateHazardousEventUseCase,
			"execute"
		>,
		private readonly applyImportedWorkflowStatusUseCase: Pick<
			ApplyImportedWorkflowStatusUseCase,
			"execute"
		>,
		private readonly getWorkflowInstanceByEntityUseCase: Pick<
			GetWorkflowInstanceByEntityUseCase,
			"execute"
		>,
		private readonly transactionRunner: ITransactionRunner,
		private readonly divisionRepository: Pick<
			IDivisionRepository,
			"findValidDivisionIds"
		>,
		private readonly attachmentStoragePort: Pick<
			IAttachmentStoragePort,
			"delete"
		>,
	) {}

	async execute(
		command: ImportHazardousEventsCsvCommand,
	): Promise<HazardousEventCsvImportResult> {
		if (!isCsvImportMode(command.mode)) {
			return this.rejected(command.tenantId, null, {
				fileErrors: [{ code: "invalid_mode" }],
			});
		}
		const mode = command.mode;
		if (command.rows.length === 0) {
			return this.rejected(command.tenantId, mode, {
				fileErrors: [{ code: "no_data" }],
			});
		}
		const header = checkHeader(command.header, mode);
		if (!header.ok) {
			return this.rejected(command.tenantId, mode, header);
		}

		// The only pre-transaction reads: one taxonomy lookup (D13) and one tenant-scoped
		// division check (D4) for every row.
		const lookup = await this.taxonomyRepository.findBySourceRefIds(
			collectSourceRefs(header.columns, command.rows),
		);
		const validDivisionIds = await this.divisionRepository.findValidDivisionIds(
			collectDivisionIds(header.columns, command.rows),
			command.tenantId,
		);
		const mapped = mapCsvRows({
			mode,
			columns: header.columns,
			rows: command.rows,
			firstDataLine: command.firstDataLine,
			lineNumbers: command.lineNumbers,
			role: command.role,
			lookup,
			validDivisionIds,
		});
		if (mapped.errors.length > 0) {
			return this.rejected(command.tenantId, mode, {
				rowErrors: mapped.errors,
				ignoredColumns: header.ignoredColumns,
			});
		}

		const importTime = new Date();
		let written: WrittenRows;
		try {
			written = await this.transactionRunner.run((tx) =>
				this.writeRows(command, mode, mapped.rows, tx, importTime),
			);
		} catch (err) {
			if (!(err instanceof CsvRowRejected)) {
				throw err;
			}
			return this.rejected(
				command.tenantId,
				mode,
				{
					rowErrors: [err.rowError],
					ignoredColumns: header.ignoredColumns,
				},
				err.cause instanceof WorkflowInstanceCorruptedError
					? { line: err.rowError.line, err: err.cause }
					: undefined,
			);
		}

		// Committed: a failure here can only orphan a file, never leave a dangling row.
		for (const { ownerId, fileKeys } of written.fileDeletions) {
			await deleteAttachmentFiles(
				this.attachmentStoragePort,
				this.logger,
				command.tenantId,
				ownerId,
				fileKeys,
			);
		}
		const { counts, skippedRows } = written;
		this.logger.info({
			msg: "hazardous_events.csv_imported",
			tenantId: command.tenantId,
			mode,
			...counts,
			skipped: skippedRows.length,
		});
		return {
			ok: true,
			mode,
			...counts,
			skippedCount: skippedRows.length,
			skippedRows: skippedRows.slice(0, MAX_REPORTED_CSV_ERRORS),
			ignoredColumns: header.ignoredColumns,
		};
	}

	/** An upload the presentation layer could not read as CSV; logged like every rejection. */
	rejectUpload(args: {
		tenantId: string;
		mode: string;
		fileError: HazardousEventCsvFileError;
	}): HazardousEventCsvImportResult {
		return this.rejected(
			args.tenantId,
			isCsvImportMode(args.mode) ? args.mode : null,
			{ fileErrors: [args.fileError] },
		);
	}

	private rejected(
		tenantId: string,
		mode: HazardousEventCsvImportMode | null,
		errors: Partial<
			Pick<RejectedResult, "fileErrors" | "rowErrors" | "ignoredColumns">
		>,
		corruption?: { line: number; err: WorkflowInstanceCorruptedError },
	): RejectedResult {
		const fileErrors = errors.fileErrors ?? [];
		const rowErrors = errors.rowErrors ?? [];
		const outcome = {
			msg: "hazardous_events.csv_import_rejected",
			tenantId,
			mode,
			fileErrorCount: fileErrors.length,
			rowErrorCount: rowErrors.length,
		};
		// One line is both the outcome and the failure's only log (ADR-004, 6n D17).
		if (corruption !== undefined) {
			this.logger.error({ ...outcome, ...corruption });
		} else {
			this.logger.info(outcome);
		}
		const reportedFileErrors = fileErrors
			.slice(0, MAX_REPORTED_CSV_ERRORS)
			.map(truncateColumn);
		return {
			ok: false,
			mode,
			fileErrors: reportedFileErrors,
			rowErrors: rowErrors
				.slice(0, MAX_REPORTED_CSV_ERRORS - reportedFileErrors.length)
				.map(truncateColumn),
			errorCount: fileErrors.length + rowErrors.length,
			ignoredColumns: errors.ignoredColumns ?? [],
		};
	}

	/** Rows run one after another: one transaction cannot run statements in parallel. */
	private async writeRows(
		command: ImportHazardousEventsCsvCommand,
		mode: HazardousEventCsvImportMode,
		rows: readonly MappedCsvRow[],
		tx: Tx,
		importTime: Date,
	): Promise<WrittenRows> {
		const counts: Counts = { created: 0, updated: 0, unchanged: 0 };
		const skippedRows: HazardousEventCsvSkippedRow[] = [];
		const fileDeletions: FileDeletion[] = [];
		const context: CsvCommandContext = {
			tenantId: command.tenantId,
			actingUserId: command.actingUserId,
			tx,
			importTime,
		};
		// Read once in the import's transaction; a matched row always pre-exists the file (D14).
		const existingById =
			mode === "create"
				? new Map<string, HazardousEventExportRow>()
				: new Map(
						(
							await this.hazardousEventRepository.findExportRows(
								command.tenantId,
								tx,
							)
						).map((row) => [row.id, row]),
					);

		for (const row of rows) {
			try {
				const outcome = await this.writeRow(
					command,
					mode,
					row,
					existingById,
					context,
					fileDeletions,
				);
				if (outcome === "skipped") {
					skippedRows.push({ line: row.line, code: "workflow_corrupted" });
				} else {
					counts[outcome] += 1;
				}
			} catch (err) {
				if (err instanceof DomainError) {
					throw new CsvRowRejected(
						{ line: row.line, ...rowErrorForDomainError(err, row) },
						{ cause: err },
					);
				}
				throw err;
			}
		}
		return { counts, skippedRows, fileDeletions };
	}

	private async writeRow(
		command: ImportHazardousEventsCsvCommand,
		mode: HazardousEventCsvImportMode,
		row: MappedCsvRow,
		existingById: ReadonlyMap<string, HazardousEventExportRow>,
		context: CsvCommandContext,
		fileDeletions: FileDeletion[],
	): Promise<keyof Counts | "skipped"> {
		if (mode === "create") {
			return this.createPathRow(command, row, context);
		}
		if (mode === "update") {
			const existing = existingById.get(row.id ?? "");
			if (existing === undefined) {
				throw new CsvRowRejected({
					line: row.line,
					code: "not_found",
					column: "id",
				});
			}
			return this.updateRow(command, row, existing, context, fileDeletions);
		}
		const existingId = await this.hazardousEventRepository.findIdByApiImportId(
			row.apiImportId ?? "",
			command.tenantId,
			context.tx,
		);
		if (existingId === null) {
			return this.createPathRow(command, row, context);
		}
		const existing = existingById.get(existingId);
		if (existing === undefined) {
			// Committed by another import after this file's snapshot: the loser reports conflict.
			throw new CsvRowRejected({
				line: row.line,
				code: "conflict",
				column: "apiImportId",
			});
		}
		return this.updateRow(command, row, existing, context, fileDeletions);
	}

	/** Create mode re-checks what phase 1 already reported; upsert rows are checked here first. */
	private async createPathRow(
		command: ImportHazardousEventsCsvCommand,
		row: MappedCsvRow,
		context: CsvCommandContext,
	): Promise<"created"> {
		const plan = planCreatePathRow(row, command.role);
		if (!plan.ok) {
			throw new CsvRowRejected(plan.error);
		}
		const created = await this.createHazardousEventUseCase.execute(
			toCreateCommand(row, context, plan.attachments),
		);
		if (row.targetStatus !== undefined && row.targetStatus !== "DRAFT") {
			await this.applyStatus(command, created.id, row, context.tx);
		}
		return "created";
	}

	private async updateRow(
		command: ImportHazardousEventsCsvCommand,
		row: MappedCsvRow,
		existing: HazardousEventExportRow,
		context: CsvCommandContext,
		fileDeletions: FileDeletion[],
	): Promise<"updated" | "unchanged" | "skipped"> {
		const changed = changedColumns(row, existing);
		if (changed.length === 0) {
			return "unchanged";
		}
		const plan = planUpdateRow(changed);
		// Re-read in this transaction: the snapshot may predate a publish made during the import.
		let workflow: WorkflowInstance | null;
		try {
			workflow = await this.getWorkflowInstanceByEntityUseCase.execute({
				entityId: existing.id,
				entityType: "HE",
				tx: context.tx,
			});
		} catch (err) {
			if (!(err instanceof WorkflowInstanceCorruptedError)) {
				throw err;
			}
			// Safe to skip only here: nothing has been written for this row yet (6n D17).
			this.logger.warn({
				msg: "hazardous_events.csv_row_skipped",
				tenantId: command.tenantId,
				mode: command.mode,
				line: row.line,
				hazardousEventId: existing.id,
				err,
			});
			return "skipped";
		}
		const ruleError = checkUpdateRow({
			row,
			existing,
			plan,
			role: command.role,
			workflowStatus: workflow?.status ?? null,
			importTime: context.importTime,
		});
		if (ruleError !== null) {
			throw new CsvRowRejected(ruleError);
		}
		// File references resolve against the files this transaction's read shows (D5).
		const attachments = rowAttachmentInputs(row, heldFileKeys(existing));
		if (!attachments.ok) {
			throw new CsvRowRejected(attachments.error);
		}
		if (plan.fieldsChanged) {
			const result = await this.updateHazardousEventUseCase.execute(
				toUpdateCommand(row, existing.id, changed, context, {
					attachments: attachments.inputs,
					// Locks against this transaction's snapshot, so two overlapping imports
					// cannot both commit a change to one event.
					expectedUpdatedAt: existing.updatedAt,
				}),
			);
			if (result.fileKeysToDelete.length > 0) {
				fileDeletions.push({
					ownerId: existing.id,
					fileKeys: result.fileKeysToDelete,
				});
			}
		}
		if (plan.statusChanged) {
			await this.applyStatus(command, existing.id, row, context.tx);
		}
		return "updated";
	}

	private async applyStatus(
		command: ImportHazardousEventsCsvCommand,
		entityId: string,
		row: MappedCsvRow,
		tx: Tx,
	): Promise<void> {
		if (row.targetStatus === undefined) {
			return;
		}
		await this.applyImportedWorkflowStatusUseCase.execute({
			entityId,
			entityType: "HE",
			tenantId: command.tenantId,
			targetStatus: row.targetStatus,
			actingUserId: command.actingUserId,
			actingUserRole: command.role,
			tx,
		});
	}
}
