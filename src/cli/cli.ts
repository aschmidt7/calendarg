import { createHash, randomUUID } from "node:crypto";
import { access, constants, link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join, resolve } from "node:path";

import {
  ARGENTINE_NATIONAL_HOLIDAY_SCOPE,
  type Clock,
  type Transport,
} from "../contracts.ts";
import {
  generateMonthlyCalendarPdf,
  type GenerationServiceDependencies,
  type GenerationServiceResult,
} from "../application/generate.ts";
import { JsonHolidayRepository } from "../infrastructure/holiday-repository.ts";
import {
  ArgentinaDatosHolidayGateway,
  DEFAULT_MAX_HOLIDAY_AGE_DAYS,
  HolidayResolver,
  type HolidayCoverageStore,
  type HolidayGateway,
} from "../application/holiday-resolver.ts";
import {
  NodePdfFileSystem,
  NodePdfInspectionSeam,
  NodePdfProcess,
} from "../infrastructure/runtime.ts";
import type {
  PdfFileSystem,
  PdfInspectionSeam,
  PdfProcess,
} from "../infrastructure/pdf.ts";
import { RsvgPdfRenderer } from "../infrastructure/pdf.ts";

const CURL_EXECUTABLE = "/usr/bin/curl";
const DEFAULT_DATA_ROOT = fileURLToPath(new URL("../../data", import.meta.url));

const USAGE = `Calendarg generates local-first printable monthly calendar PDFs.

Usage: npm run generate -- [options]

Options:
  --year YYYY       Required Gregorian year (1-9999).
  --month SPEC      Optional month selection: a single month, a comma-
                    separated list (2,3,9), or an inclusive range (1-5).
                    Omit it to generate the complete year (all 12 months).
  --output PATH     Optional output target: an exact PDF path for a
                    single-month run (default: calendar-<year>-<month>.pdf;
                    if the path exists as a directory, the file is auto-named
                    inside it), or a directory for batch runs, where each file
                    is automatically named <spanish-month>-<year>.pdf
                    (e.g. enero-2027.pdf). Batch generation requires the
                    target to be a directory.
  --data-root PATH  Optional local holiday coverage root.
  --max-holiday-age DAYS
                    Optional; while the requested year is current or future,
                    refresh local holiday coverage older than this many days
                    (default: 30). Historical years keep stored coverage.
  --force           Overwrite an existing output path without failing.
  --help, -h        Show this usage text and exit.
  --version, -V     Print the package version and exit.

Related commands:
  npm run doctor          Check environment prerequisites.
  npm run release-check   Verify release metadata and the environment.
`;

const readPackageVersion = async (): Promise<string> => {
  const packageJsonUrl = new URL("../../package.json", import.meta.url);
  const text = await readFile(packageJsonUrl, "utf8");
  const parsed = JSON.parse(text) as { version?: unknown };
  return typeof parsed.version === "string" ? parsed.version : "";
};

interface NodeTextProcess extends PdfProcess {
  runText(executable: string, args: readonly string[]): Promise<string>;
}

interface ParsedArguments {
  readonly year: number;
  readonly months: readonly number[];
  readonly outputPath: string;
  readonly dataRoot: string;
  readonly force: boolean;
  readonly maxHolidayAgeDays: number;
}

export interface CliRunResult {
  readonly exitCode: 0 | 1 | 2;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliDependencies {
  readonly clock?: Clock;
  readonly createRepository?: (root: string) => HolidayCoverageStore;
  readonly createHolidayGateway?: (process: NodeTextProcess) => HolidayGateway;
  readonly createPdfProcess?: () => NodeTextProcess;
  readonly createPdfFileSystem?: () => PdfFileSystem;
  readonly createPdfInspectionSeam?: (process: NodeTextProcess) => PdfInspectionSeam;
  readonly generate?: (
    input: unknown,
    dependencies: GenerationServiceDependencies,
  ) => Promise<GenerationServiceResult>;
  readonly outputExists?: (path: string) => Promise<boolean>;
  readonly outputIsDirectory?: (path: string) => Promise<boolean>;
  readonly writeOutput?: (path: string, bytes: Uint8Array, force: boolean) => Promise<void>;
}

class NodePdfProcessTransport implements Transport<string, unknown> {
  readonly #process: NodeTextProcess;

  constructor(process: NodeTextProcess) {
    this.#process = process;
  }

  async send(url: string): Promise<unknown> {
    const response = await this.#process.runText(CURL_EXECUTABLE, [
      "--fail",
      "--silent",
      "--show-error",
      url,
    ]);
    return JSON.parse(response);
  }
}

const systemClock = (): Clock => {
  const instant = new Date();
  return { now: () => new Date(instant.getTime()) };
};

const outputExistsError = (path: string): Error =>
  new Error(`Output path already exists: ${path}. Use --force to overwrite it.`);

const defaultWriteOutput = async (
  path: string,
  bytes: Uint8Array,
  force: boolean,
): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  await writeFile(temporaryPath, bytes);
  try {
    if (force) {
      await rename(temporaryPath, path);
      return;
    }
    // Atomic create-or-fail: link() rejects with EEXIST when the target
    // already exists, closing the check-then-rename race a bare rename
    // would leave open. The temporary hard link is then removed.
    await link(temporaryPath, path);
    await rm(temporaryPath, { force: true });
  } catch (error) {
    await rm(temporaryPath, { force: true });
    if (!force && (error as { code?: string }).code === "EEXIST") {
      throw outputExistsError(path);
    }
    throw error;
  }
};

const defaultOutputExists = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
};

const defaultOutputIsDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return path === "." || path.endsWith("/") || path.endsWith("\\");
  }
};

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const message = (error: unknown): string =>
  error instanceof Error ? error.message : "Calendar generation failed.";

const failure = (exitCode: 1 | 2, error: string): CliRunResult => ({
  exitCode,
  stdout: "",
  stderr: `${JSON.stringify({ error })}\n`,
});

const parsePositiveInteger = (flag: string, value: string | undefined): number => {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error(`${flag} must be an integer.`);
  }
  return Number(value);
};

const MONTH_NAMES = [
  "enero", "febrero", "marzo", "abril", "mayo", "junio",
  "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre",
];

/** Resolves a --month value ("3", "2,3,9", "1-5", "1-3,7") to ascending unique months. */
const parseMonthSelection = (value: string): number[] => {
  if (!/^[\d,\-]+$/.test(value)) {
    throw new Error("--month must be a month, a comma-separated list, or an inclusive range.");
  }
  const months = new Set<number>();
  for (const token of value.split(",")) {
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      if (from < 1 || from > 12 || to < 1 || to > 12 || from > to) {
        throw new Error(`--month range must be within 1..12 with the lower bound first: ${token}.`);
      }
      for (let month = from; month <= to; month += 1) months.add(month);
      continue;
    }
    const month = Number(token);
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new Error(`--month must be within 1..12: ${token}.`);
    }
    months.add(month);
  }
  return [...months].sort((left, right) => left - right);
};

const parseArguments = (argv: readonly string[]): ParsedArguments => {
  const force = argv.includes("--force");
  const positional = argv.filter((token) => token !== "--force");

  const values = new Map<string, string>();
  const supported = new Set(["--year", "--month", "--output", "--data-root", "--max-holiday-age"]);

  for (let index = 0; index < positional.length; index += 2) {
    const flag = positional[index];
    const value = positional[index + 1];
    if (!supported.has(flag)) throw new Error(`Unsupported argument: ${flag}.`);
    if (values.has(flag)) throw new Error(`Argument may only be supplied once: ${flag}.`);
    if (value === undefined || value.startsWith("--")) {
      throw new Error(`${flag} requires a value.`);
    }
    values.set(flag, value);
  }

  const year = parsePositiveInteger("--year", values.get("--year"));
  if (year < 1 || year > 9999) throw new Error("--year must be a Gregorian year.");

  const monthValue = values.get("--month");
  // Omitted --month selects the complete year (S3).
  const months = monthValue === undefined
    ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]
    : parseMonthSelection(monthValue);

  if ((year === 9999 && months.includes(12)) || (year === 1 && months.includes(1))) {
    throw new Error(
      "--year/--month must not generate an adjacent date outside year 1 through 9999.",
    );
  }

  const outputProvided = values.has("--output");
  let outputPath = values.get("--output") ?? "";
  if (!outputProvided) {
    // Omitted --output: the single-month default filename, or the current
    // directory for batch runs.
    if (months.length === 1) {
      outputPath = `calendar-${year}-${String(months[0]).padStart(2, "0")}.pdf`;
    } else {
      outputPath = ".";
    }
  }
  const dataRoot = values.get("--data-root") ?? DEFAULT_DATA_ROOT;
  // An explicitly provided empty --output is rejected like the baseline;
  // the defaulting branch above only covers the omitted flag.
  if (outputPath === "" || dataRoot === "") throw new Error("Output and data-root paths must not be empty.");

  let maxHolidayAgeDays = DEFAULT_MAX_HOLIDAY_AGE_DAYS;
  const maxHolidayAgeValue = values.get("--max-holiday-age");
  if (maxHolidayAgeValue !== undefined) {
    maxHolidayAgeDays = parsePositiveInteger("--max-holiday-age", maxHolidayAgeValue);
    // parsePositiveInteger accepts 0 (digit regex); this check owns the
    // user-facing positivity rule. The resolver re-validates for library
    // callers, which is a separate contract, not duplicate CLI logic.
    if (maxHolidayAgeDays < 1) throw new Error("--max-holiday-age must be a positive integer.");
  }

  return { year, months, outputPath, dataRoot, force, maxHolidayAgeDays };
};

const report = (
  outputPath: string,
  result: Extract<GenerationServiceResult, { readonly ok: true }>,
): string => JSON.stringify({
  outputPath,
  holidayVerification: result.holidayVerification,
  diagnostics: result.diagnostics,
  sha256: sha256(result.artifact.bytes),
  pdf: {
    mediaType: result.artifact.mediaType,
    pageCount: result.artifact.pageCount,
    byteLength: result.artifact.bytes.byteLength,
  },
});

/**
 * Resolves the target for one month: an exact file path in single-month
 * runs (compatibility), otherwise the directory with an auto Spanish name
 * like `enero-2027.pdf` (S4). A single-month output path that exists as
 * a directory on disk also takes the auto-name branch.
 */
const batchOutputPath = async (
  outputPath: string,
  year: number,
  month: number,
  singleMonth: boolean,
  isDirectory: (path: string) => Promise<boolean>,
): Promise<string> => {
  if (singleMonth && !(await isDirectory(outputPath))) return outputPath;
  return join(outputPath, `${MONTH_NAMES[month - 1]}-${year}.pdf`);
};

/** Runs the local-first calendar command without writing to process streams. */
export const runCli = async (
  argv: readonly string[],
  dependencies: CliDependencies = {},
): Promise<CliRunResult> => {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { exitCode: 0, stdout: USAGE, stderr: "" };
  }
  if (argv.includes("--version") || argv.includes("-V")) {
    const version = await readPackageVersion();
    return { exitCode: 0, stdout: `${version}\n`, stderr: "" };
  }

  let parsed: ParsedArguments;
  try {
    parsed = parseArguments(argv);
  } catch (error) {
    return failure(2, message(error));
  }

  const isDirectory = dependencies.outputIsDirectory ?? defaultOutputIsDirectory;
  if (parsed.months.length > 1) {
    // Batch mode requires a directory target (S4), with or without --force:
    // an existing non-directory --output would fail at write time after
    // wasting every month's generation work.
    if (await (dependencies.outputExists ?? defaultOutputExists)(parsed.outputPath) &&
      !(await isDirectory(parsed.outputPath))) {
      return failure(2, "Batch generation requires --output to be a directory.");
    }
  } else if (!parsed.force) {
    // Single-month exact-path protection stays before any work.
    const target = await batchOutputPath(parsed.outputPath, parsed.year, parsed.months[0], true, isDirectory);
    if (await (dependencies.outputExists ?? defaultOutputExists)(target)) {
      return failure(1, message(outputExistsError(target)));
    }
  }

  try {
    const process = dependencies.createPdfProcess?.() ?? new NodePdfProcess();
    const repository = dependencies.createRepository?.(parsed.dataRoot) ??
      new JsonHolidayRepository(parsed.dataRoot);
    const gateway = dependencies.createHolidayGateway?.(process) ??
      new ArgentinaDatosHolidayGateway(new NodePdfProcessTransport(process));
    const holidayResolver = new HolidayResolver(
      repository,
      gateway,
      dependencies.clock ?? systemClock(),
      { maxHolidayAgeDays: parsed.maxHolidayAgeDays },
    );
    const reports: Array<Record<string, unknown>> = [];
    let anyFailed = false;
    const singleMonth = parsed.months.length === 1;
    for (const month of parsed.months) {
      const outputPath = await batchOutputPath(
        parsed.outputPath,
        parsed.year,
        month,
        singleMonth,
        dependencies.outputIsDirectory ?? defaultOutputIsDirectory,
      );
      try {
        const result = await (dependencies.generate ?? generateMonthlyCalendarPdf)(
          {
            year: parsed.year,
            month,
            template: "vertical-monthly-v1",
            holidayScope: ARGENTINE_NATIONAL_HOLIDAY_SCOPE,
          },
          {
            holidayResolver,
            pdfRenderer: new RsvgPdfRenderer({
              fileSystem: dependencies.createPdfFileSystem?.() ?? new NodePdfFileSystem(),
              process,
              inspector: dependencies.createPdfInspectionSeam?.(process) ??
                new NodePdfInspectionSeam(process as NodePdfProcess),
            }),
          },
        );

        if (!result.ok) {
          // Single-month runs keep the baseline failure contract: stderr
          // message and exit 1, no JSON report (S7).
          if (singleMonth) return failure(1, "Calendar generation rejected the request.");
          anyFailed = true;
          reports.push({ month, status: "failed", error: "Calendar generation rejected the request.", outputPath: null });
          continue;
        }

        if (singleMonth) {
          await (dependencies.writeOutput ?? defaultWriteOutput)(outputPath, result.artifact.bytes, parsed.force);
          return {
            exitCode: 0,
            stdout: `${report(outputPath, result)}\n`,
            stderr: "",
          };
        }

        // Batch overwrite protection is per month (S5): an existing month
        // file is reported as a failed entry, and the other months still
        // generate.
        if (!parsed.force && await (dependencies.outputExists ?? defaultOutputExists)(outputPath)) {
          anyFailed = true;
          reports.push({
            month,
            status: "failed",
            error: outputExistsError(outputPath).message,
            outputPath: null,
          });
          continue;
        }
        await (dependencies.writeOutput ?? defaultWriteOutput)(outputPath, result.artifact.bytes, parsed.force);
        reports.push({ month, ...JSON.parse(report(outputPath, result)) });
      } catch (error) {
        if (singleMonth) return failure(1, message(error));
        anyFailed = true;
        reports.push({ month, status: "failed", error: message(error), outputPath: null });
      }
    }

    return {
      exitCode: anyFailed ? 1 : 0,
      stdout: `${JSON.stringify(reports)}\n`,
      stderr: "",
    };
  } catch (error) {
    return failure(1, message(error));
  }
};

const isEntrypoint = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const result = await runCli(process.argv.slice(2));
  if (result.stdout !== "") process.stdout.write(result.stdout);
  if (result.stderr !== "") process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
