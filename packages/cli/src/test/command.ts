import { semver } from "bun";
import packageInfo from "../../../../package.json";
import { testUsage as usage } from "../areas/install.ts";
import type { Context } from "../registry.ts";
import { checkManifest } from "./manifest.ts";
import { defaultJobs, runSuites } from "./runner.ts";
import { selectSuites } from "./selection.ts";

type Mode = { kind: "diff" | "all" | "list" } | { kind: "named"; names: readonly string[] };

type TestOptions = { mode: Mode; jobs: number; budget?: number };

function positiveInteger(name: string, value: string | undefined): number {
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);

  const count = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(count) || count < 1)
    throw new Error(`${name} needs a positive integer`);

  return count;
}

export function parseTestOptions(args: readonly string[]): TestOptions {
  let kind: "diff" | "all" | "list" = "diff";
  let jobs = defaultJobs();
  let budget: number | undefined;
  const names: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--jobs") jobs = positiveInteger(arg, args[++index]);
    else if (arg === "--budget") budget = positiveInteger(arg, args[++index]);
    else if (arg === "--all" || arg === "--list") {
      if (kind !== "diff") throw new Error("choose one test mode");
      kind = arg === "--all" ? "all" : "list";
    } else if (arg?.startsWith("-")) throw new Error(`unknown test option: ${arg}`);
    else if (arg) names.push(arg);
  }

  if (names.length > 0 && kind !== "diff")
    throw new Error("suite names cannot be combined with a test mode");

  if (budget !== undefined && kind === "list")
    throw new Error("--budget cannot be combined with --list");

  return { mode: names.length > 0 ? { kind: "named", names } : { kind }, jobs, budget };
}

async function executeTest(options: TestOptions, ctx: Context): Promise<number> {
  const { mode, jobs, budget } = options;

  const selected =
    mode.kind === "all"
      ? ctx.suites
      : mode.kind === "named"
        ? mode.names.map((name) => {
            const suite = ctx.suites.find((row) => row.name === name);
            if (!suite) throw new Error(`unknown suite: ${name}`);
            return suite;
          })
        : await selectSuites(ctx.repo, ctx.suites);

  if (mode.kind === "list") {
    for (const suite of selected) process.stdout.write(`${suite.name}\n`);
    return 0;
  }

  const problems = await checkManifest(ctx.repo, ctx.suites);
  if (problems.length > 0) {
    process.stderr.write(`${problems.join("\n")}\n`);
    return 1;
  }

  return runSuites(ctx.repo, [...new Set(selected)], { jobs, budget });
}

export async function runTest(args: readonly string[], ctx: Context): Promise<number> {
  if (!semver.satisfies(Bun.version, packageInfo.engines.bun)) {
    process.stderr.write(`test: Bun ${packageInfo.engines.bun} required, found ${Bun.version}\n`);
    return 1;
  }

  let options: TestOptions;
  try {
    options = parseTestOptions(args);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${usage}\n`);
    return 2;
  }

  return executeTest(options, ctx);
}
