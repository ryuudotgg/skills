import { expect, test } from "bun:test";
import {
  evalChoices,
  evalFrom,
  evalHistory,
  evalResult,
  type EvalRecord,
  type PlanEvent,
} from "../src/index.ts";
import { placed, sequence } from "./plan-events.ts";

const record: EvalRecord = {
  case: "plans-new-preflight",
  models: ["opus"],
  roster: "claude codex",
  exit: 0,
  verdict: "pass",
  grade: "PASS 3/3",
  duration: 600000,
};

test("an eval payload parses only with every field in its recorded shape", () => {
  expect(evalFrom(record)).toEqual(record);
  expect(evalFrom({ ...record, verdict: null, grade: null })).toEqual({
    ...record,
    verdict: null,
    grade: null,
  });

  expect(evalFrom({ ...record, host: "codex" })).toEqual({ ...record, host: "codex" });
  expect(evalFrom({ ...record, host: "codex", systemConfig: true })).toEqual({
    ...record,
    host: "codex",
    systemConfig: true,
  });

  for (const broken of [
    null,
    [],
    { ...record, case: "" },
    { ...record, models: "opus" },
    { ...record, roster: ["claude"] },
    { ...record, exit: 0.5 },
    { ...record, verdict: "ungraded" },
    { ...record, grade: 3 },
    { ...record, duration: -1 },
    { ...record, duration: undefined, durationMs: 600000 },
    { ...record, host: "claude" },
    { ...record, host: "cursor" },
    { ...record, systemConfig: true },
    { ...record, host: "codex", systemConfig: false },
    { ...record, host: "opencode", systemConfig: true },
  ])
    expect(evalFrom(broken)).toBeUndefined();
});

test("a run passes on exit 0 with a pass or no verdict, and fails otherwise", () => {
  expect(evalResult(record)).toBe("pass");
  expect(evalResult({ ...record, verdict: null, grade: null })).toBe("ungraded");
  expect(evalResult({ ...record, verdict: "fail" })).toBe("fail");
  expect(evalResult({ ...record, exit: 1, verdict: null })).toBe("fail");
  expect(evalResult({ ...record, exit: 1, verdict: "pass" })).toBe("fail");
});

test("a failing run regresses only after a passing run on the same host", () => {
  const count = sequence();
  const stored = (at: string, payload: EvalRecord): PlanEvent =>
    placed(
      { kind: "stored", type: "eval", payload },
      { machine: "m1", wall: Date.parse(at), counter: count(), ts: at, project: "-", plan: "-" },
    );

  const failing = { ...record, exit: 1, verdict: "fail" as const, grade: "FAIL 2/3" };
  const across = evalHistory(
    [
      stored("2026-12-01T00:00:00Z", record),
      stored("2026-12-02T00:00:00Z", { ...failing, host: "codex" }),
    ],
    { kind: "all" },
  );

  expect(across[0]!.runs.map((run) => run.regressed)).toEqual([false, false]);
  expect(across[0]!.regressed).toBe(false);

  const within = evalHistory(
    [
      stored("2026-12-01T00:00:00Z", { ...record, host: "codex" }),
      stored("2026-12-02T00:00:00Z", record),
      stored("2026-12-03T00:00:00Z", { ...failing, host: "codex" }),
    ],
    { kind: "all" },
  );

  expect(within[0]!.runs.map((run) => run.regressed)).toEqual([true, false, false]);
});

test("the choices offer each host with a stored run, an event with no host as claude", () => {
  const count = sequence();
  const stored = (payload: EvalRecord): PlanEvent =>
    placed(
      { kind: "stored", type: "eval", payload },
      {
        machine: "m1",
        wall: count(),
        counter: 0,
        ts: "2026-12-01T00:00:00Z",
        project: "-",
        plan: "-",
      },
    );

  expect(evalChoices([stored({ ...record, host: "codex" })]).hosts).toEqual(["codex"]);

  const choices = evalChoices([
    stored({ ...record, host: "opencode" }),
    stored(record),
    stored({ ...record, host: "codex" }),
  ]);

  expect(choices.hosts).toEqual(["claude", "codex", "opencode"]);
});
