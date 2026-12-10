import { HOSTS, isHost, type EvalRecord, type Host, type PlanEvent } from "./events.ts";
import { fields, isText } from "./payload.ts";

export type EvalResult = "pass" | "fail" | "ungraded";

export type EvalFilter =
  | { kind: "all" }
  | { kind: "model"; model: string }
  | { kind: "roster"; roster: string }
  | { kind: "host"; host: Host };

export type EvalRun = {
  record: EvalRecord;
  ts: string;
  machine: string;
  result: EvalResult;
  regressed: boolean;
};

export type EvalCase = { name: string; runs: EvalRun[]; regressed: boolean };

export type EvalChoices = { models: string[]; rosters: string[]; hosts: Host[] };

type Recorded = Omit<EvalRun, "regressed">;

function isVerdict(value: unknown): value is EvalRecord["verdict"] {
  return value === "pass" || value === "fail" || value === null;
}

export function evalFrom(payload: unknown): EvalRecord | undefined {
  const record = fields(payload);
  if (!record) return undefined;

  const { case: name, models, roster, exit, verdict, grade, duration, host, systemConfig } = record;
  if (!isText(name) || !Array.isArray(models) || !models.every(isText)) return undefined;
  if (typeof roster !== "string" || !Number.isInteger(exit) || !isVerdict(verdict))
    return undefined;

  if (grade !== null && typeof grade !== "string") return undefined;
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return undefined;
  if (host !== undefined && (!isHost(host) || host === "claude")) return undefined;
  if (systemConfig !== undefined && (systemConfig !== true || host !== "codex")) return undefined;

  const parsed: EvalRecord = {
    case: name,
    models,
    roster,
    exit: exit as number,
    verdict,
    grade,
    duration,
  };

  if (host === undefined) return parsed;
  return systemConfig ? { ...parsed, host, systemConfig } : { ...parsed, host };
}

export function evalHost(record: EvalRecord): Host {
  return record.host ?? "claude";
}

export function evalResult(record: EvalRecord): EvalResult {
  if (record.exit !== 0) return "fail";
  return record.verdict ?? "ungraded";
}

function recordedRuns(events: Iterable<PlanEvent>): Recorded[] {
  const runs: Recorded[] = [];
  for (const event of events) {
    if (event.kind !== "stored" || event.type !== "eval") continue;

    const record = evalFrom(event.payload);
    if (record)
      runs.push({ record, ts: event.ts, machine: event.machine, result: evalResult(record) });
  }

  return runs;
}

function kept(filter: EvalFilter, record: EvalRecord): boolean {
  if (filter.kind === "model") return record.models.includes(filter.model);
  if (filter.kind === "roster") return record.roster === filter.roster;
  if (filter.kind === "host") return evalHost(record) === filter.host;
  return true;
}

export function evalChoices(events: Iterable<PlanEvent>): EvalChoices {
  const runs = recordedRuns(events);
  const models = new Set(runs.flatMap(({ record }) => record.models));
  const rosters = new Set(runs.map(({ record }) => record.roster));
  const hosts = new Set(runs.map(({ record }) => evalHost(record)));
  return {
    models: [...models].sort(),
    rosters: [...rosters].sort(),
    hosts: HOSTS.filter((host) => hosts.has(host)),
  };
}

export function evalHistory(events: Iterable<PlanEvent>, filter: EvalFilter): EvalCase[] {
  const cases = new Map<string, EvalRun[]>();
  for (const run of recordedRuns(events)) {
    if (!kept(filter, run.record)) continue;

    const runs = cases.get(run.record.case) ?? [];
    const previous = runs.findLast((earlier) => evalHost(earlier.record) === evalHost(run.record));
    const regressed = run.result === "fail" && previous?.result === "pass";

    cases.set(run.record.case, runs);
    runs.push({ ...run, regressed });
  }

  return [...cases]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, runs]) => ({
      name,
      runs: runs.toReversed(),
      regressed: runs.some((run) => run.regressed),
    }));
}
