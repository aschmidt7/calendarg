import { createHash, randomUUID } from "node:crypto";
import { access, constants, link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  --month 1..12     Required month.
  --output PATH     Optional PDF output path (default: calendar-<year>-<month>.pdf).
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
  readonly month: number;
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

  const month = parsePositiveInteger("--month", values.get("--month"));
  if (month < 1 || month > 12) throw new Error("--month must be between 1 and 12.");

  if ((year === 9999 && month === 12) || (year === 1 && month === 1)) {
    throw new Error(
      "--year/--month must not generate an adjacent date outside year 1 through 9999.",
    );
  }

  const outputPath = values.get("--output") ?? `calendar-${year}-${String(month).padStart(2, "0")}.pdf`;
  const dataRoot = values.get("--data-root") ?? DEFAULT_DATA_ROOT;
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

  return { year, month, outputPath, dataRoot, force, maxHolidayAgeDays };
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

  if (!parsed.force) {
    const exists = await (dependencies.outputExists ?? defaultOutputExists)(parsed.outputPath);
    if (exists) {
      return failure(1, message(outputExistsError(parsed.outputPath)));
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
    const result = await (dependencies.generate ?? generateMonthlyCalendarPdf)(
      {
        year: parsed.year,
        month: parsed.month,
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

    if (!result.ok) return failure(1, "Calendar generation rejected the request.");

    await (dependencies.writeOutput ?? defaultWriteOutput)(parsed.outputPath, result.artifact.bytes, parsed.force);
    return {
      exitCode: 0,
      stdout: `${report(parsed.outputPath, result)}\n`,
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
