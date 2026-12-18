import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  runCli,
  type CliDependencies,
} from "../src/cli/cli.ts";

const fixedClock = { now: () => new Date("2024-06-01T00:00:00.000Z") };

const completedGeneration = async (
  input: unknown,
  dependencies: Parameters<NonNullable<CliDependencies["generate"]>>[1],
) => {
  const request = input as { year: number; month: number };
  const resolution = await dependencies.holidayResolver.resolve(
    request.year,
    "argentina-national",
  );

  return {
    ok: true as const,
    artifact: {
      mediaType: "application/pdf" as const,
      bytes: new Uint8Array([1, 2, 3, 4]),
      pageCount: 1,
    },
    holidayVerification: resolution.verification,
    diagnostics: resolution.diagnostics,
  } as Awaited<ReturnType<NonNullable<CliDependencies["generate"]>>>;
};

const localCoverage = {
  year: 2024,
  scope: "argentina-national" as const,
  status: "valid" as const,
  coveredFrom: "2024-01-01",
  coveredThrough: "2024-12-31",
  provenance: {
    source: "fixture",
    retrievedOn: "2024-05-20",
    validThrough: "2024-12-31",
  },
  holidays: [],
};

test("--help prints usage text listing every supported flag and exits 0", async () => {
  const result = await runCli(["--help"]);

  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /usage/i);
  for (const flag of ["--year", "--month", "--output", "--data-root", "--force", "--help", "--version"]) {
    assert.match(result.stdout, new RegExp(flag.replace("-", "\\-"), "i"));
  }
});

test("-h is an alias for --help", async () => {
  const result = await runCli(["-h"]);

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /usage/i);
});

test("--version prints the package.json version and exits 0", async () => {
  const packageJsonText = await readFile(
    new URL("../package.json", import.meta.url),
    "utf8",
  );
  const expectedVersion = JSON.parse(packageJsonText).version as string;

  const result = await runCli(["--version"]);

  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, `${expectedVersion}\n`);
});

test("--help takes precedence over --version when both are given", async () => {
  const result = await runCli(["--help", "--version"]);

  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /usage/i);
});

test("parses month lists, ranges, and mixed tokens into ascending unique months", async () => {
  const cases: Array<{ argv: string[]; months: number[] }> = [
    { argv: ["--year", "2024", "--month", "3"], months: [3] },
    { argv: ["--year", "2024", "--month", "2,3,9"], months: [2, 3, 9] },
    { argv: ["--year", "2024", "--month", "1-5"], months: [1, 2, 3, 4, 5] },
    { argv: ["--year", "2024", "--month", "1-3,7"], months: [1, 2, 3, 7] },
    { argv: ["--year", "2024", "--month", "9,3,2,3"], months: [2, 3, 9] },
  ];
  for (const { argv, months } of cases) {
    const seen: number[][] = [];
    const result = await runCli(argv, {
      generate: async (input, dependencies) => {
        const request = input as { month: number };
        seen.push([request.month]);
        return completedGeneration(input, dependencies);
      },
      // One output path per month: stub the writer to record nothing.
      writeOutput: async () => {},
      outputExists: async () => false,
    });
    assert.equal(result.exitCode, 0, `argv: ${argv.join(" ")}`);
    assert.deepEqual(seen.flat().sort((a, b) => a - b), months, `argv: ${argv.join(" ")}`);
  }
});

test("omitting --month generates the complete year", async () => {
  const seen: number[] = [];
  const result = await runCli(["--year", "2024"], {
    generate: async (input, dependencies) => {
      const request = input as { month: number };
      seen.push(request.month);
      return completedGeneration(input, dependencies);
    },
    writeOutput: async () => {},
    outputExists: async () => false,
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
});

test("rejects invalid month tokens with exit 2", async () => {
  for (const token of ["0", "13", "abc", "5-2", "1-,2", ",", "1..3"]) {
    const result = await runCli(["--year", "2024", "--month", token]);

    assert.equal(result.exitCode, 2, `token: ${token}`);
    assert.match(result.stderr, /--month/i, `token: ${token}`);
  }
});

test("requires explicit valid year and rejects invalid month arguments", async () => {
  for (const argv of [
    ["--month", "6"],
    ["--year", "2024", "--month", "13"],
    ["--year", "2024.5", "--month", "6"],
    ["--year", "9999", "--month", "12"],
    ["--year", "1", "--month", "1"],
  ]) {
    const result = await runCli(argv);
    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /--year|--month/i);
  }
});

test("uses valid local coverage without invoking the holiday gateway", async () => {
  let gatewayCalls = 0;
  const writes: Array<{ path: string; bytes: Uint8Array }> = [];
  const dataRoots: string[] = [];
  const dependencies: CliDependencies = {
    clock: fixedClock,
    createRepository: (root) => {
      dataRoots.push(root);
      return {
        load: async () => localCoverage,
        commit: async () => assert.fail("local coverage must not be replaced"),
      };
    },
    createHolidayGateway: () => ({
      fetch: async () => {
        gatewayCalls += 1;
        throw new Error("network must not be called");
      },
    }),
    generate: completedGeneration,
    writeOutput: async (path, bytes) => {
      writes.push({ path, bytes });
    },
  };

  const result = await runCli([
    "--year", "2024", "--month", "6", "--data-root", "fixtures/data", "--output", "out/june.pdf",
  ], dependencies);

  assert.equal(result.exitCode, 0);
  assert.equal(gatewayCalls, 0);
  assert.deepEqual(dataRoots, ["fixtures/data"]);
  assert.deepEqual(writes, [{ path: "out/june.pdf", bytes: new Uint8Array([1, 2, 3, 4]) }]);
  assert.deepEqual(JSON.parse(result.stdout), {
    outputPath: "out/june.pdf",
    holidayVerification: "verified",
    diagnostics: [],
    sha256: "9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a",
    pdf: {
      mediaType: "application/pdf",
      pageCount: 1,
      byteLength: 4,
    },
  });
});

test("keeps an offline holiday fallback successful and explicitly unverified", async () => {
  const outputPaths: string[] = [];
  const dependencies: CliDependencies = {
    clock: fixedClock,
    createRepository: () => ({
      load: async () => undefined,
      commit: async () => assert.fail("offline coverage must not be committed"),
    }),
    createHolidayGateway: () => ({
      fetch: async () => {
        throw new Error("offline");
      },
    }),
    generate: completedGeneration,
    writeOutput: async (path) => {
      outputPaths.push(path);
    },
  };

  const result = await runCli(["--year", "2024", "--month", "6"], dependencies);

  assert.equal(result.exitCode, 0);
  assert.deepEqual(outputPaths, ["calendar-2024-06.pdf"]);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.holidayVerification, "unverified");
  assert.deepEqual(payload.diagnostics.map((diagnostic: { code: string }) => diagnostic.code), [
    "HOLIDAY_TRANSPORT_FAILED",
  ]);
});

test("rejects invalid --max-holiday-age values", async () => {
  for (const value of ["abc", "0", "-3"]) {
    const result = await runCli(["--year", "2024", "--month", "6", "--max-holiday-age", value]);

    assert.equal(result.exitCode, 2);
    assert.match(result.stderr, /--max-holiday-age/);
  }
});

const writeCoverage = async (root: string, retrievedOn: string): Promise<string> => {
  const coverageDirectory = join(root, "holiday-coverage");
  await mkdir(coverageDirectory, { recursive: true });
  const path = join(coverageDirectory, "2024.json");
  await writeFile(path, JSON.stringify({
    coveredFrom: "2024-01-01",
    coveredThrough: "2024-12-31",
    holidays: [
      { classification: "inamovible", date: "2024-05-01", label: "Workers Day" },
    ],
    provenance: { retrievedOn, source: "fixture", validThrough: "2024-12-31" },
    scope: "argentina-national",
    status: "valid",
    year: 2024,
  }));
  return path;
};

test("rejects an explicit empty --output value like the baseline", async () => {
  const result = await runCli(["--year", "2024", "--month", "6", "--output", ""]);

  assert.equal(result.exitCode, 2);
  assert.match(result.stderr, /must not be empty/i);
});

test("batch without --force skips existing month files and reports them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-batch-skip-"));
  try {
    await writeFile(join(directory, "mayo-2027.pdf"), new Uint8Array([9]));

    const result = await runCli(
      ["--year", "2027", "--month", "1-5", "--output", directory],
      {
        clock: fixedClock,
        createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
        createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
        generate: completedGeneration,
      },
    );

    // A skipped month counts as failed (S6): it did not generate.
    assert.equal(result.exitCode, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.length, 5);
    const skipped = report.find((entry: { month: number }) => entry.month === 5);
    assert.equal(skipped.status, "failed");
    assert.match(skipped.error, /--force/);
    assert.equal(skipped.outputPath, null);
    const generated = report.filter((entry: { month: number }) => entry.month !== 5);
    assert.equal(generated.length, 4);
    assert.ok(generated.every((entry: { status?: string }) => entry.status === undefined));
    assert.deepEqual((await readdir(directory)).sort(), [
      "abril-2027.pdf", "enero-2027.pdf", "febrero-2027.pdf", "marzo-2027.pdf", "mayo-2027.pdf",
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("batch requires a directory --output with or without --force", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-batch-nondir-"));
  try {
    const filePath = join(directory, "out.pdf");
    await writeFile(filePath, new Uint8Array([9]));

    for (const extraArgs of [[], ["--force"]]) {
      const result = await runCli(
        ["--year", "2027", "--month", "1-3", "--output", filePath, ...extraArgs],
        {
          clock: fixedClock,
          createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
          createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
          generate: completedGeneration,
        },
      );

      assert.equal(result.exitCode, 2, `args: ${extraArgs.join(" ")}`);
      assert.match(result.stderr, /directory/i, `args: ${extraArgs.join(" ")}`);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("single-month --output that is an existing directory documents the auto-name fallback", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-single-dir-"));
  try {
    const result = await runCli(
      ["--year", "2027", "--month", "6", "--output", directory],
      {
        clock: fixedClock,
        createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
        createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
        generate: completedGeneration,
      },
    );

    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(result.stdout).outputPath, join(directory, "junio-2027.pdf"));
    assert.deepEqual(await readdir(directory), ["junio-2027.pdf"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("batch creates a missing output directory with or without a trailing slash", async () => {
  const parent = await mkdtemp(join(tmpdir(), "calendarg-batch-create-"));
  try {
    for (const suffix of ["nuevo", "nuevo/"]) {
      const target = join(parent, suffix.replace("/", "")) + (suffix.endsWith("/") ? "/" : "");
      const result = await runCli(
        ["--year", "2027", "--month", "2-3", "--output", target, "--force"],
        {
          clock: fixedClock,
          createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
          createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
          generate: completedGeneration,
        },
      );

      assert.equal(result.exitCode, 0, `suffix: ${JSON.stringify(suffix)}`);
      const report = JSON.parse(result.stdout);
      assert.deepEqual(report.map((entry: { month: number }) => entry.month), [2, 3]);
      assert.ok(report.every((entry: { status?: string }) => entry.status === undefined));
      assert.deepEqual((await readdir(target)).sort(), ["febrero-2027.pdf", "marzo-2027.pdf"]);
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("batch run names files after Spanish months in the output directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-batch-"));
  try {
    const result = await runCli(
      ["--year", "2027", "--month", "1-3", "--output", directory],
      {
        clock: fixedClock,
        createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
        createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
        generate: completedGeneration,
        outputExists: async () => false,
      },
    );

    assert.equal(result.exitCode, 0);
    const entries = (await readdir(directory)).sort();
    assert.deepEqual(entries, ["enero-2027.pdf", "febrero-2027.pdf", "marzo-2027.pdf"]);
    const report = JSON.parse(result.stdout);
    assert.deepEqual(report.map((entry: { month: number }) => entry.month), [1, 2, 3]);
    assert.match(report[0].outputPath, /enero-2027\.pdf$/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("batch run refuses existing month files without --force and replaces them with it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-batch-overwrite-"));
  try {
    await writeFile(join(directory, "enero-2027.pdf"), new Uint8Array([9]));

    const refused = await runCli(
      ["--year", "2027", "--month", "1", "--output", directory],
      {
        clock: fixedClock,
        createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
        createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
        generate: completedGeneration,
      },
    );
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /--force/);

    const forced = await runCli(
      ["--year", "2027", "--month", "1", "--output", directory, "--force"],
      {
        clock: fixedClock,
        createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
        createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
        generate: completedGeneration,
      },
    );
    assert.equal(forced.exitCode, 0);
    assert.deepEqual([...await readFile(join(directory, "enero-2027.pdf"))], [1, 2, 3, 4]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("batch run continues after a failing month and reports each one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-batch-fail-"));
  try {
    const result = await runCli(
      ["--year", "2027", "--month", "1,2,3", "--output", directory],
      {
        clock: fixedClock,
        createRepository: () => ({ load: async () => undefined, commit: async () => {} }),
        createHolidayGateway: () => ({ fetch: async () => { throw new Error("offline"); } }),
        generate: async (input, dependencies) => {
          if ((input as { month: number }).month === 2) throw new Error("render broke");
          return completedGeneration(input, dependencies);
        },
        outputExists: async () => false,
      },
    );

    assert.equal(result.exitCode, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.length, 3);
    assert.equal(report[0].status, undefined);
    assert.equal(report[1].status, "failed");
    assert.equal(report[1].error, "render broke");
    assert.equal(report[2].status, undefined);
    assert.deepEqual((await readdir(directory)).sort(), ["enero-2027.pdf", "marzo-2027.pdf"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const refreshDependencies = (): CliDependencies => ({
  clock: fixedClock,
  createHolidayGateway: () => ({
    fetch: async (year, scope, provenance) => ({
      year,
      scope,
      coveredFrom: "2024-01-01",
      coveredThrough: "2024-12-31",
      provenance,
      holidays: [
        { date: "2024-07-09", label: "Independence Day", classification: "inamovible", scope },
      ],
    }),
  }),
  generate: completedGeneration,
});

test("refreshes stale local holiday coverage with the default maximum age", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-refresh-"));
  try {
    const coveragePath = await writeCoverage(directory, "2024-01-01");

    const result = await runCli(
      ["--year", "2024", "--month", "6", "--output", join(directory, "out.pdf"), "--data-root", directory],
      refreshDependencies(),
    );

    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout).holidayVerification, "verified");
    const stored = JSON.parse(await readFile(coveragePath, "utf8"));
    assert.equal(stored.provenance.retrievedOn, "2024-06-01");
    assert.deepEqual(stored.holidays, [
      { classification: "inamovible", date: "2024-07-09", label: "Independence Day" },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("--max-holiday-age refreshes coverage younger than the default", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-refresh-"));
  try {
    const coveragePath = await writeCoverage(directory, "2024-05-20");

    const result = await runCli(
      ["--year", "2024", "--month", "6", "--output", join(directory, "out.pdf"), "--data-root", directory, "--max-holiday-age", "7"],
      refreshDependencies(),
    );

    assert.equal(result.exitCode, 0);
    const stored = JSON.parse(await readFile(coveragePath, "utf8"));
    assert.equal(stored.provenance.retrievedOn, "2024-06-01");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("reports a failing month and keeps the run nonzero when rendering fails", async () => {
  const result = await runCli(["--year", "2024", "--month", "6"], {
    generate: async () => {
      throw new Error("renderer unavailable");
    },
    outputExists: async () => false,
  });

  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /renderer unavailable/i);
  assert.equal(result.stdout, "");
});

test("refuses to overwrite an existing output path without --force", async () => {
  let writeCalls = 0;
  const dependencies: CliDependencies = {
    clock: fixedClock,
    createRepository: () => ({
      load: async () => localCoverage,
      commit: async () => assert.fail("local coverage must not be replaced"),
    }),
    createHolidayGateway: () => ({
      fetch: async () => assert.fail("gateway must not be called"),
    }),
    generate: completedGeneration,
    outputExists: async () => true,
    writeOutput: async () => {
      writeCalls += 1;
    },
  };

  const result = await runCli(
    ["--year", "2024", "--month", "6", "--output", "out/june.pdf"],
    dependencies,
  );

  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /out\/june\.pdf.*--force/i);
  assert.equal(writeCalls, 0);
});

test("overwrites an existing output path when --force is given", async () => {
  const writes: string[] = [];
  const dependencies: CliDependencies = {
    clock: fixedClock,
    createRepository: () => ({
      load: async () => localCoverage,
      commit: async () => assert.fail("local coverage must not be replaced"),
    }),
    createHolidayGateway: () => ({
      fetch: async () => assert.fail("gateway must not be called"),
    }),
    generate: completedGeneration,
    outputExists: async () => true,
    writeOutput: async (path) => {
      writes.push(path);
    },
  };

  const result = await runCli(
    ["--year", "2024", "--month", "6", "--output", "out/june.pdf", "--force"],
    dependencies,
  );

  assert.equal(result.exitCode, 0);
  assert.deepEqual(writes, ["out/june.pdf"]);
});

test("proceeds without a check when the output path does not exist", async () => {
  const dependencies: CliDependencies = {
    clock: fixedClock,
    createRepository: () => ({
      load: async () => localCoverage,
      commit: async () => assert.fail("local coverage must not be replaced"),
    }),
    createHolidayGateway: () => ({
      fetch: async () => assert.fail("gateway must not be called"),
    }),
    generate: completedGeneration,
    outputExists: async () => false,
    writeOutput: async () => {},
  };

  const result = await runCli(
    ["--year", "2024", "--month", "6", "--output", "out/june.pdf"],
    dependencies,
  );

  assert.equal(result.exitCode, 0);
});

test("writes real output atomically, refuses an existing file, and replaces it with --force", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-cli-output-"));
  try {
    const outputPath = join(directory, "calendar.pdf");
    await writeFile(outputPath, new Uint8Array([9, 9, 9]));

    const dependencies: CliDependencies = {
      clock: fixedClock,
      createRepository: () => ({
        load: async () => localCoverage,
        commit: async () => assert.fail("local coverage must not be replaced"),
      }),
      createHolidayGateway: () => ({
        fetch: async () => assert.fail("gateway must not be called"),
      }),
      generate: completedGeneration,
    };

    const refused = await runCli(
      ["--year", "2024", "--month", "6", "--output", outputPath],
      dependencies,
    );
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /--force/);
    assert.deepEqual([...await readFile(outputPath)], [9, 9, 9]);

    const forced = await runCli(
      ["--year", "2024", "--month", "6", "--output", outputPath, "--force"],
      dependencies,
    );
    assert.equal(forced.exitCode, 0);
    assert.deepEqual([...await readFile(outputPath)], [1, 2, 3, 4]);

    const entries = await readdir(directory);
    assert.deepEqual(entries, ["calendar.pdf"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refuses atomically when the output appears after the existence check (no --force TOCTOU)", async () => {
  const directory = await mkdtemp(join(tmpdir(), "calendarg-cli-toctou-"));
  try {
    const outputPath = join(directory, "calendar.pdf");

    const dependencies: CliDependencies = {
      clock: fixedClock,
      createRepository: () => ({
        load: async () => localCoverage,
        commit: async () => assert.fail("local coverage must not be replaced"),
      }),
      createHolidayGateway: () => ({
        fetch: async () => assert.fail("gateway must not be called"),
      }),
      generate: completedGeneration,
      // Simulate the race: the existence check sees no file, but another
      // writer creates it before the atomic write runs.
      outputExists: async () => {
        await writeFile(outputPath, new Uint8Array([9, 9, 9]));
        return false;
      },
    };

    const result = await runCli(
      ["--year", "2024", "--month", "6", "--output", outputPath],
      dependencies,
    );

    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--force/);
    assert.deepEqual([...await readFile(outputPath)], [9, 9, 9]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
