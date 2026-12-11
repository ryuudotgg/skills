import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { sceneAt, type EvalFilter, type FeedEvent, type Host } from "@renga/core";
import { EvalHistory } from "../src/views/evals.tsx";
import { cut, events, now, stored } from "./fixture.ts";
import { renderShell, text } from "./render.ts";

function shell(search: string, feed: readonly FeedEvent[] = events): string {
  return renderShell("/evals", { search, events: feed });
}

function history(filter: EvalFilter, feed: readonly FeedEvent[] = events): string {
  const scene = sceneAt(feed, undefined, now);
  return renderToStaticMarkup(createElement(EvalHistory, { events: scene.events, filter }));
}

function sections(html: string): { name: string; html: string }[] {
  return [...html.matchAll(/<section data-case="([^"]+)"[^>]*>(.*?)<\/section>/gs)].map(
    ([, name = "", body = ""]) => ({ name, html: body }),
  );
}

function rows(html: string): string[][] {
  const body = /<tbody>(.*?)<\/tbody>/s.exec(html)?.[1] ?? "";
  return [...body.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)].map(([, row = ""]) =>
    [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map(([, cell = ""]) => text(cell)),
  );
}

function marks(html: string): string[] {
  return [...html.matchAll(/<li data-result="([a-z]+)"/g)].map(([, result = ""]) => result);
}

test("without a time and no filter the case shows both runs newest first, regressed", () => {
  const found = sections(shell(""));

  expect(found.map((section) => section.name)).toEqual(["plans-new-preflight"]);

  const [only] = found;
  expect(rows(only?.html ?? "")).toEqual([
    [
      "2026-11-05T12:00:00Z",
      "claude",
      "sonnet opus",
      "claude",
      "0",
      "fail regressed",
      "FAIL 2/3",
      "12 min",
      "laptop",
    ],
    [
      "2026-11-03T14:00:00Z",
      "claude",
      "opus",
      "claude codex",
      "0",
      "pass",
      "PASS 3/3",
      "10 min",
      "studio",
    ],
  ]);

  expect(text(/<h2[^>]*>(.*?)<\/h2>/s.exec(only?.html ?? "")?.[1] ?? "")).toBe(
    "plans-new-preflight regressed",
  );

  expect(marks(only?.html ?? "")).toEqual(["pass", "fail"]);
});

test("a roster filter keeps the failing run alone, with nothing before it to regress from", () => {
  const html = history({ kind: "roster", roster: "claude" });
  const [only] = sections(html);

  expect(rows(only?.html ?? "").map((row) => row[0])).toEqual(["2026-11-05T12:00:00Z"]);
  expect(html).not.toContain("regressed");
});

test("a model filter that both runs share keeps both and the regression", () => {
  const html = history({ kind: "model", model: "opus" });
  const [only] = sections(html);

  expect(rows(only?.html ?? "")).toHaveLength(2);
  expect(only?.html).toContain("regressed");
});

test("an exit 0 run with no grade reads ungraded and keeps its grade blank", () => {
  const ungraded = stored(
    "11-06T09:00",
    "-",
    "-",
    "eval",
    {
      case: "plans-new-preflight",
      models: ["opus"],
      roster: "claude",
      exit: 0,
      verdict: null,
      grade: null,
      duration: 30_000,
    },
    { from: "0f9e8d7c-6b5a-4c3d-8e2f-1a0b9c8d7e6f" },
  );

  const [only] = sections(history({ kind: "all" }, [...events, ungraded]));
  expect(rows(only?.html ?? "")[0]).toEqual([
    "2026-11-06T09:00:00Z",
    "claude",
    "opus",
    "claude",
    "0",
    "ungraded",
    "-",
    "30 s",
    "0f9e8d7c",
  ]);

  expect(marks(only?.html ?? "")).toEqual(["pass", "fail", "ungraded"]);
});

test("at the cut the route renders no eval runs", () => {
  const html = shell(`?at=${cut}`);
  expect(html).toContain(">no eval runs</p>");
  expect(sections(html)).toEqual([]);
});

function hostRun(at: string, host?: Exclude<Host, "claude">): FeedEvent {
  const run = {
    case: "host-smoke",
    models: ["opus"],
    roster: "",
    exit: 0,
    verdict: "pass" as const,
    grade: "PASS 1/1",
    duration: 60_000,
  };

  return stored(at, "-", "-", "eval", host === undefined ? run : { ...run, host });
}

const hosted = [
  hostRun("11-04T09:00", "opencode"),
  hostRun("11-05T09:00", "codex"),
  hostRun("11-06T09:00"),
];

function hostOptions(html: string): string[] {
  const group = /<optgroup label="Host">(.*?)<\/optgroup>/s.exec(html)?.[1] ?? "";
  return [...group.matchAll(/<option value="([^"]+)"/g)].map(([, value = ""]) => value);
}

test("the Host column reads claude for a run with no host, then each run's own host", () => {
  const [only] = sections(history({ kind: "all" }, hosted));
  expect(rows(only?.html ?? "").map((row) => row[1])).toEqual(["claude", "codex", "opencode"]);
});

test("the filter offers each stored host and a host keeps only that host's runs", () => {
  const html = history({ kind: "all" }, hosted);
  expect(hostOptions(html)).toEqual(["host:claude", "host:codex", "host:opencode"]);

  for (const host of ["claude", "codex", "opencode"] as const) {
    const [only] = sections(history({ kind: "host", host }, hosted));
    expect(rows(only?.html ?? "").map((row) => row[1])).toEqual([host]);
  }
});

test("a Codex run that read machine configuration says so beside its host, and only that run", () => {
  const marked = stored("11-07T09:00", "-", "-", "eval", {
    case: "host-smoke",
    models: ["gpt"],
    roster: "",
    exit: 0,
    verdict: "pass",
    grade: "PASS 1/1",
    duration: 60_000,
    host: "codex",
    systemConfig: true,
  });

  const html = history({ kind: "host", host: "codex" }, [...hosted, marked]);
  const [only] = sections(html);
  expect(rows(only?.html ?? "").map((row) => row[1])).toEqual(["codex machine config", "codex"]);

  const labelled = [...html.matchAll(/<span role="note" aria-label="([^"]+)"[^>]*>([^<]*)</g)];
  expect(labelled.map(([, name, shown]) => [name, shown])).toEqual([
    ["ran with machine configuration", "machine config"],
  ]);
});
