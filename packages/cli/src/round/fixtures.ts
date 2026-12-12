import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { readDeclarations } from "../reviewers/declaration.ts";
import { dependencies } from "./round.ts";
import { limits } from "./presence.ts";
import legacy from "./legacy-fixtures.json";
import type { Dependencies, PullRequest, ReadResult, ReviewerInput, Snapshot } from "./types.ts";

export const repo = resolve(import.meta.dir, "../../../..");
export const now = "2026-09-28T12:00:00Z";
export const success = (stdout = ""): ReadResult => ({ code: 0, stdout, stderr: "" });
export const failure = (stderr = ""): ReadResult => ({ code: 1, stdout: "", stderr });

function repeated(value: unknown): unknown[] | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;

  const record = value as Record<string, unknown>;
  if (typeof record.repeat !== "number") return null;

  return Array.from({ length: record.repeat }, () => expand(record.node));
}

export function expand(value: unknown): unknown {
  if (Array.isArray(value)) return value.flatMap((entry) => repeated(entry) ?? [expand(entry)]);
  if (value === null || typeof value !== "object") return value;

  return (
    repeated(value) ??
    Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, expand(entry)]))
  );
}

export const scoreCases = legacy.scores.map((entry, index) => ({
  ...entry,
  name: `score_case ${entry.name} ${index + 1}`,
  pr: expand({ ...legacy.scoreBase, ...entry.patch }) as PullRequest,
}));

export const acceptanceCases = legacy.acceptance.map((entry) => ({
  ...entry,
  pr: expand({ ...legacy.acceptanceBase, ...entry.patch }) as PullRequest,
}));

export const decisionCases = legacy.decisions as [string, string][];

const greptileDeclaration = readDeclarations(join(repo, "skills")).find(
  (entry) => entry.name === "greptile",
)!;

export function declarationText(name: string): string {
  if (["greptile", "coderabbit", "macroscope"].includes(name))
    return readFileSync(join(repo, "skills", name, "reviewer.conf"), "utf8");

  return `NAME=${name === "testbot" ? "TestBot" : name === "thirdbot" ? "ThirdBot" : name}\nLOGINS=${name} ${name}[bot]\nHANDLES=@${name}\nTRIGGER=@${name} ${name === "thirdbot" ? "go" : "review"}\nCHECK=${name === "testbot" ? "TestBot" : name === "thirdbot" ? "ThirdBot" : name}\n${name === "thirdbot" ? "SETTING_BUDGET=1 [0-9]\n" : ""}${["r", "s", "t"].includes(name) ? "SETTING_ROLE=required required|advisory\n" : ""}`;
}

export function fixture(
  names: readonly string[] = ["greptile"],
  ported: readonly string[] = names,
) {
  const temporary = mkdtempSync(join(tmpdir(), "renga-round-"));
  const root = join(temporary, "skills");
  const conf = join(temporary, "renga.conf");

  for (const name of names) {
    const directory = join(root, name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "reviewer.conf"), declarationText(name));
    writeFileSync(
      join(directory, "SKILL.md"),
      `---\nname: ${name}\ndescription: Fixture reviewer.\noptional: true\nrequires: prs\n---\n`,
    );

    if (ported.includes(name))
      if (["greptile", "coderabbit", "macroscope"].includes(name))
        symlinkSync(join(repo, "skills", name, "reviewer.ts"), join(directory, "reviewer.ts"));
      else
        writeFileSync(
          join(directory, "reviewer.ts"),
          `export const inputs = [];\nexport const facts = (input) => { inputs.push({ phase: input.phase, critical: input.critical, outcome: input.outcome }); return { fixesFrom: null }; };\nexport const decide = (facts, fixes, input) => { try { return JSON.parse(input.snapshot.pr.body)[${JSON.stringify(name)}] ?? "done"; } catch { return "done"; } };\n`,
        );
  }

  const configure = (active: string, settings = "") =>
    writeFileSync(conf, `DELIVERY=prs\nWITH=${active}\n${settings}`);

  configure(names.join(" "));

  const deps: Dependencies = dependencies(root, temporary, { RENGA_CONF: conf, REVIEW_NOW: now });
  const calls: { command: string; args: readonly string[]; deadline?: number }[] = [];
  const verdicts = new Map<string, string>();
  let clock = 10_000;
  deps.clock = () => clock;
  deps.sleep = async (seconds) => {
    clock += seconds;
  };

  deps.git = async (args, deadline) => {
    calls.push({ command: "git", args, deadline });
    return failure();
  };

  deps.gh = async (args, deadline) => {
    calls.push({ command: "gh", args, deadline });
    const pr = structuredClone(acceptanceCases.find((entry) => entry.name === "absent")!.pr);
    pr.body = JSON.stringify(Object.fromEntries(verdicts));

    return success(response(pr));
  };

  return {
    temporary,
    root,
    conf,
    deps,
    calls,
    verdicts,
    inputs: async (
      name: string,
    ): Promise<Pick<ReviewerInput, "phase" | "critical" | "outcome">[]> =>
      (await import(pathToFileURL(join(root, name, "reviewer.ts")).href)).inputs,
    configure,
    advance: (seconds: number) => {
      clock += seconds;
    },
  };
}

export function reviewerInput(
  pr: PullRequest,
  changes: Partial<ReviewerInput> = {},
): ReviewerInput {
  const declaration = structuredClone(greptileDeclaration);
  return {
    phase: "gate",
    outcome: null,
    critical: false,
    snapshot: { pr, comments: pr.comments.nodes, headChecks: {} },
    presence: {
      check: "completed",
      seen: true,
      event: "push",
      elapsed: 90,
      age: 90,
      gate: "decide",
    },
    declaration,
    settings: { rereviews: "2", threshold: "4", "critical-threshold": "5", auto: "yes" },
    limits,
    now: "2026-09-26T00:09:59Z",
    ...changes,
  };
}

export function response(snapshot: Snapshot | PullRequest): string {
  return JSON.stringify({
    data: { repository: { pullRequest: "pr" in snapshot ? snapshot.pr : snapshot } },
  });
}

export function withNullSuites(stdout: string): string {
  const data = JSON.parse(stdout);
  for (const { commit } of data.data.repository.pullRequest.commits.nodes) {
    const suites = commit.checkSuites;
    if (suites === null) continue;
    suites.nodes = [null, ...suites.nodes.flatMap((suite: unknown) => [suite, null])];
  }

  return JSON.stringify(data);
}
