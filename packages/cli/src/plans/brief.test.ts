import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { COLUMNS, LOG_HEADER } from "@renga/core";
import type { Facts } from "../arm-facts.ts";
import { astra, candidate, facts, opus, sol } from "../test/arm-facts.ts";
import { defaultRoster } from "../arms.ts";
import { writeFixture } from "../test/fixtures.ts";
import { settleViews } from "../test/plans-views.ts";
import { removeTemporary, runCommand, startCommand, suiteEnvironment } from "../test/process.ts";
import {
  compileBrief,
  readPlan,
  renderBrief,
  type Line,
  type Plan,
  type Route,
  type Setup,
} from "./brief.ts";
import { probeCommands } from "./wave.ts";

const repo = resolve(import.meta.dir, "../../../..");
const skills = join(repo, "skills");
const bin = join(skills, "playbook/bin/renga");
function setup(mode: "prs" | "hands-off" = "hands-off", active: string[] = []): Setup {
  return {
    skills,
    bin,
    delivery: { mode, active },
    arms: {
      roster: structuredClone(defaultRoster),
      implementation: "lead",
      notes: [],
      fast: { codex: false, claude: false },
    },
    cli: new Set(["codex"]),
  };
}

function plan(effort: string): Plan {
  return {
    id: "003",
    slug: "skip-muted-members",
    project: "Widgets",
    effort,
    critical: false,
    surface: "the room broadcast path, server side only",
    probe: ['rg -n "broadcastToRoom|muted" src/chat test/'],
  };
}

function values(lines: readonly Line[], key: string): string[] {
  return lines.flatMap((line) => (line.kind === "value" && line.key === key ? [line.value] : []));
}

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const skillTexts = files(skills).map((path) => readFileSync(path, "utf8"));

function compile(effort: string, route: Route, mode?: "prs" | "hands-off") {
  return compileBrief(plan(effort), route, setup(mode));
}

describe("brief", () => {
  test("an XS bug fix marks every dropped step", () => {
    const lines = compile("XS", "bug-fix");
    const text = renderBrief(lines);

    for (const step of ["how", "architect", "design opinion", "comment sweep"])
      expect(values(lines, step)).toEqual(["fast path: effort XS"]);

    expect(text).toContain("fast path: effort XS (`how`)\n3. Binary-search the cause.");
    expect(text).toContain("fast path: effort XS (`architect`)\n4. Plan the fix.");
  });

  test.each(["XS", "S", "M", "L"])("%s defers each reader until launch without facts", (effort) => {
    const lines = compile(effort, "feature");
    const small = effort === "XS" || effort === "S";
    const roles = small ? ["review"] : ["design", "review", "second-review", "comments"];
    const readers = values(lines, "seat").filter((seat) => !seat.startsWith("implement,"));
    expect(readers).toEqual(roles.map((role) => `${role}, fresh context, resolve at launch`));
    expect(renderBrief(lines)).not.toMatch(
      /## Transport|opus-review|fable-judgment|arm tier|a Codex arm is a different model/,
    );
  });

  test("an M feature runs how, one design opinion and the sweep, architect with its skip rule", () => {
    const lines = compile("M", "feature");
    const text = renderBrief(lines);

    expect(text).toMatch(/\n {3}\| M +\| run +\| run unless the shape is settled +\| 1 /);

    for (const step of ["how", "architect", "design opinion", "comment sweep"])
      expect(values(lines, step)).toEqual([]);

    expect(text).toContain("\n1. `how` over the affected subsystem.");
    expect(text).toContain("\n2. `architect` for parallel design exploration.");
    expect(text).toContain("fast path: effort M (`interrogate`)\n7. If the design is contested");
    expect(values(lines, "seat")).toContain("implement, the lead");
  });

  test("an XS feature marks its dropped how and architect steps in place", () => {
    const text = renderBrief(compile("XS", "feature"));

    expect(text).toContain("fast path: effort XS (`how`)\n1. `how` over the affected subsystem.");
    expect(text).toContain("fast path: effort XS (`architect`)\n2. `architect` for parallel");
    expect(text).toContain(
      "fast path: effort XS (`architect`)\n4. Follow [Implementation](../references/roles.md#implementation)",
    );

    expect(text).not.toContain("8. Run `handing-back.md`.");
  });

  test("an L feature keeps interrogate", () => {
    expect(values(compile("L", "feature"), "fast path")).toEqual([]);
  });

  test("an investigation runs as written, with no fast path row", () => {
    const lines = compile("XS", "investigation");
    expect(values(lines, "how")).toEqual([]);
    expect(values(lines, "fast path")).toEqual([]);
  });

  describe("no PR finish", () => {
    const finish = "No PR, nothing changed in the repository.";
    const prsBullet = "   - **prs**, you own the task";
    const reviewSeat = (lines: readonly Line[]) =>
      values(lines, "seat").some((seat) => /^(review|second-review),/.test(seat));

    test("an investigation ends on it alone, with no handback and no review arm", () => {
      const lines = compile("S", "investigation", "prs");
      const text = renderBrief(lines);

      expect(text).toContain(finish);
      expect(text).not.toContain("### Handing back");
      expect(text).not.toContain(prsBullet);
      expect(reviewSeat(lines)).toBe(false);
    });

    test("a prototype keeps the handback beside it for edits in the repository", () => {
      const lines = compile("S", "prototype", "prs");
      const text = renderBrief(lines);

      expect(text).toContain(finish);
      expect(text).toContain(prsBullet);
      expect(reviewSeat(lines)).toBe(true);
    });

    test("a feature never names it", () => {
      expect(renderBrief(compile("S", "feature", "prs"))).not.toContain(finish);
    });

    test("a sized route refuses a blank count or a duplicate step column", async () => {
      const root = await mkdtemp(join(tmpdir(), "brief-blank-review-"));
      try {
        const source = readFileSync(join(skills, "playbook/playbooks/backlog-item.md"), "utf8");
        const blank = source.replace(/(\n {3}\| S .*\| )1( +\| hooks only)/, "$1 $2");

        expect(blank).not.toBe(source);

        cpSync(join(skills, "playbook"), join(root, "playbook"), { recursive: true });
        writeFileSync(join(root, "playbook/playbooks/backlog-item.md"), blank);

        expect(() => compileBrief(plan("S"), "feature", { ...setup("prs"), skills: root })).toThrow(
          "fast path review arms cell needs 1 or 2",
        );

        const duplicate = source
          .replace("| `how` |", "| `how` | `interrogate` |")
          .replace("| S |", "| S | skip |");

        writeFileSync(join(root, "playbook/playbooks/backlog-item.md"), duplicate);
        expect(() => compileBrief(plan("S"), "feature", { ...setup(), skills: root })).toThrow(
          "fast path table needs one `interrogate` column",
        );
      } finally {
        await removeTemporary(root);
      }
    });
  });

  test("paired evals can read the previous effort table from the comparison ref", async () => {
    const root = await mkdtemp(join(tmpdir(), "brief-paired-"));
    try {
      cpSync(join(skills, "playbook"), join(root, "playbook"), { recursive: true });
      writeFileSync(
        join(root, "playbook/playbooks/backlog-item.md"),
        [
          "| effort | `how` | `architect` | design opinion | implementation | review arms | comment sweep |",
          "| --- | --- | --- | --- | --- | --- | --- |",
          "| S | skip | skip | none | the lead | the review arm | hooks only |",
          "| M | run | run | `opus-review` on the design | the lead | the review arm and `opus-review` | `comment-sicko` |",
        ].join("\n"),
      );

      const config = { ...setup(), skills: root };
      for (const effort of ["S", "M"]) {
        const lines = compileBrief(plan(effort), "feature", config);
        expect(values(lines, "seat")).toEqual(values(compile(effort, "feature"), "seat"));
        expect(values(lines, "fast path")).toContain(`effort ${effort} (\`interrogate\`)`);
      }
    } finally {
      await removeTemporary(root);
    }
  });

  test("the playbooks line names the skills root the brief read, not the CLI's own", async () => {
    const root = await mkdtemp(join(tmpdir(), "brief-playbooks-root-"));
    try {
      cpSync(join(skills, "playbook"), join(root, "playbook"), { recursive: true });
      const lines = compileBrief(plan("S"), "feature", { ...setup("prs"), skills: root });
      expect(values(lines, "playbooks")).toEqual([join(root, "playbook/playbooks")]);
    } finally {
      await removeTemporary(root);
    }
  });

  test.each(["hands-off", "prs"] as const)("the %s handback keeps only its own bullet", (mode) => {
    const text = renderBrief(compile("S", "feature", mode));
    const other = mode === "prs" ? "   - **hands-off**" : "   - **prs**, you own the task";

    expect(text).toContain(`   - **${mode}**`);
    expect(text).not.toContain(other);
    expect(text).not.toContain("**prs, under a babysit");
    expect(text).toContain("   In both modes: do not comment on a PR");
  });

  test.each([
    ["XS", "bug-fix"],
    ["M", "feature"],
    ["L", "refactoring"],
    ["S", "perf-issue"],
    ["M", "investigation"],
    ["M", "prototype"],
  ] as const)(
    "every copied line of an %s %s brief is in exactly one skill file",
    (effort, route) => {
      for (const line of compile(effort, route, "prs")) {
        if (line.kind !== "copy" || !line.text.trim()) continue;
        const holders = skillTexts.filter((text) => text.includes(line.text));
        expect(holders.length, line.text).toBe(1);
      }
    },
  );

  test.each([
    "bug-fix",
    "feature",
    "refactoring",
    "perf-issue",
    "investigation",
    "prototype",
  ] as const)("an L %s brief in prs mode stays under 13 KiB", (route) => {
    for (const session of [undefined, facts]) {
      const lines = compileBrief(plan("L"), route, setup("prs"), session).map((line) =>
        line.kind === "value" && line.value.startsWith(`${repo}/`)
          ? { ...line, value: `/home/user/renga${line.value.slice(repo.length)}` }
          : line,
      );

      expect(Buffer.byteLength(renderBrief(lines))).toBeLessThan(13 * 1024);
    }
  });

  test("intro prose above a fenced probe is never read as the probe", async () => {
    const root = await mkdtemp(join(tmpdir(), "brief-probe-"));
    try {
      mkdirSync(join(root, "Skills", "done"), { recursive: true });
      const row = ["007", "seven", "TODO", "P1", "S", "-", "-", "-", "2026-11-14", "-"];
      writeFileSync(
        join(root, "Skills", "index.tsv"),
        `${COLUMNS.join("\t")}\n${row.join("\t")}\n`,
      );

      writeFileSync(join(root, "log.tsv"), LOG_HEADER);
      writeFileSync(
        join(root, "Skills", "007-seven.md"),
        "# 007 seven\n\n## Probe\n\nRun this first.\n\n```\nrg -n foo src\n```\n\na. done\n",
      );

      await settleViews({ PLANS_DIR: root });

      expect((await readPlan("Skills", "007", { PLANS_DIR: root })).probe).toEqual([
        "rg -n foo src",
      ]);
    } finally {
      await removeTemporary(root);
    }

    expect(probeCommands("## Probe\n\n\trg -n tab src\n~~~\nrg -n tilde src\n~~~\n")).toEqual([
      "rg -n tab src",
      "rg -n tilde src",
    ]);

    expect(probeCommands("## Probe\n\nrg -n foo src\na. done\nb. go\n")).toEqual([]);
  });

  test("an investigation requests no diff review even with session facts", () => {
    const lines = compileBrief(plan("L"), "investigation", setup(), facts);
    expect(values(lines, "seat").some((seat) => seat.includes("review,"))).toBe(false);
  });

  test("an unavailable catalog keeps both review requests visible", () => {
    const lines = compileBrief(plan("M"), "feature", setup(), { ...facts, candidates: [] });
    for (const role of ["review", "second-review"])
      expect(values(lines, "seat")).toContain(
        `${role}, fresh context, unfilled, no eligible child: empty catalog`,
      );
  });
});

describe("brief verb", () => {
  test("the command uses the same session facts and review targets as arms resolve", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "brief-facts-"));
    const env = {
      ...suiteEnvironment(),
      PLANS_DIR: join(cwd, "plans"),
      RENGA_CONF: join(cwd, "renga.conf"),
    };

    const request = (args: string[], input: unknown) => {
      const { child, result } = startCommand([bin, ...args], { cwd, env, input: true });
      child.stdin!.end(JSON.stringify(input));
      return result;
    };

    const brief = ["brief", "Widgets", "003", "feature"];
    const check = async (session: Facts, first: string, second: string, critical = false) => {
      const response = await request([...brief, "--facts"], session);
      expect(response.code, response.stderr).toBe(0);
      const seats = response.stdout.split("\n").filter((line) => line.startsWith("seat: "));
      expect(seats.filter((line) => /^seat: (review|second-review),/.test(line))).toHaveLength(2);

      const selected = [...session.selected];
      for (const [role, model] of [
        ["review", first],
        ["second-review", second],
      ] as const) {
        const resolved = await request(["arms", "resolve", role, "--facts"], {
          ...session,
          critical: critical || session.critical,
          selected,
        });

        expect(resolved.code, resolved.stderr).toBe(0);
        const { target, independence } = JSON.parse(resolved.stdout);
        expect(target.model).toBe(model);

        const line = seats.find((seat) => seat.startsWith(`seat: ${role}, fresh context,`));
        expect(line).toContain(JSON.stringify(target));
        expect(line).toContain(independence);
        selected.push(target);
      }

      return seats;
    };

    try {
      const row = ["003", "widget", "DOING", "P1", "M", "-", "-", "feat/widget", "2026-10-24", "-"];
      await writeFixture(
        cwd,
        "plans/Widgets/index.tsv",
        `${COLUMNS.join("\t")}\n${row.join("\t")}\n`,
        "deleted",
      );

      const file = join(env.PLANS_DIR, "Widgets/003-widget.md");
      writeFileSync(file, "---\ncritical: false\n---\n");

      const plain = await request(brief, { invalid: true });
      expect(plain.code).toBe(0);
      expect(plain.stdout).toContain("seat: review, fresh context, resolve at launch");
      expect((await request([...brief, "--unknown"], facts)).code).toBe(2);
      expect((await request([...brief, "--facts", "--facts"], facts)).code).toBe(2);

      const invalid = await request([...brief, "--facts"], { invalid: true });
      expect(invalid.code).not.toBe(0);
      expect(invalid.stderr).toContain("brief: invalid session facts");
      expect(invalid.stdout).toBe("");

      const seats = await check(facts, opus.model, sol.model);
      expect(seats.find((line) => line.startsWith("seat: design,"))).toContain(opus.model);
      await check({ ...facts, lead: opus }, sol.model, opus.model);
      await check({ ...facts, writers: [opus] }, sol.model, opus.model);
      await check({ ...facts, candidates: [candidate(sol)] }, sol.model, sol.model);

      const catalog = { ...facts, lead: opus, candidates: [...facts.candidates, candidate(astra)] };
      await check({ ...catalog, critical: true }, astra.model, opus.model);
      writeFileSync(file, "---\ncritical: true\n---\n");
      await check(catalog, astra.model, opus.model, true);

      writeFileSync(env.RENGA_CONF, "ARMS_ROSTER=codex:claude\nARMS_IMPLEMENTATION=codex\n");
      const legacy = await request(brief, facts);
      expect(legacy.stdout).toContain("arms: implementation=lead");
      expect(legacy.stdout).toContain("seat: implement, the lead");

      const preview = await request([...brief, "--facts"], facts);
      expect(preview.stdout).toContain("arms: implementation=codex");
      expect(preview.stdout).toContain("seat: implement, fresh context, unfilled");

      writeFileSync(env.RENGA_CONF, "ARMS_ROSTER=\n");
      const empty = await request([...brief, "--facts"], facts);
      expect(empty.code).toBe(0);
      expect(empty.stdout).toContain("unfilled, no eligible child: no roster grant");
    } finally {
      await removeTemporary(cwd);
    }
  });

  test("reads the plan and its probe, and needs a route from the plans directory", async () => {
    const temporary = await mkdtemp(join(tmpdir(), "brief-"));
    try {
      const header = "id\tslug\tstatus\tpri\teffort\tblocked_by\tctx\tbranch\tupdated\tnote";
      const row =
        "003\tskip-muted-members\tDOING\tP1\tXS\t-\t-\tfeat/skip-muted-members\t2026-10-24\t-";

      await writeFixture(temporary, "plans/Widgets/index.tsv", `${header}\n${row}\n`, "deleted");
      await writeFixture(
        temporary,
        "plans/Widgets/003-skip-muted-members.md",
        [
          "---",
          "id: 003",
          "slug: skip-muted-members",
          "effort: XS",
          "blocked_by: -",
          "critical: true",
          "surface: the room broadcast path, server side only",
          "---",
          "",
          "## Probe",
          "",
          '    rg -n "broadcastToRoom|muted" src/chat test/',
          "",
          "a. Already skipped: close as DROPPED.",
          "",
        ].join("\n"),
      );

      const env = {
        ...suiteEnvironment(),
        PLANS_DIR: join(temporary, "plans"),
        RENGA_CONF: join(temporary, "renga.conf"),
      };

      const bare = await runCommand([bin, "brief", "Widgets", "003"], { cwd: temporary, env });
      expect(bare.code).toBe(2);
      expect(bare.stderr).toBe("usage: renga brief <Project> <id> <route> [--facts]\n");

      const routed = await runCommand([bin, "brief", "Widgets", "003", "bug-fix"], {
        cwd: temporary,
        env,
      });

      expect(routed.stderr).toBe("");
      expect(routed.stdout).toContain("route: bug-fix\n");
      expect(routed.stdout).toContain('probe: rg -n "broadcastToRoom|muted" src/chat test/\n');
      expect(routed.stdout).toContain("### Bug fix\n");

      expect(routed.stdout).toContain("critical: true\n");
      expect(routed.stdout).toContain("surface: the room broadcast path, server side only\n");

      const named = await runCommand([bin, "brief", "Widgets", "003", "feature"], {
        cwd: temporary,
        env,
      });

      expect(named.stdout).toContain("### Feature\n");

      const unknown = await runCommand([bin, "brief", "Widgets", "003", "chore"], {
        cwd: temporary,
        env,
      });

      expect(unknown.code).toBe(2);
      expect(unknown.stderr).toStartWith("unknown route chore: name one of bug-fix, feature");
    } finally {
      await removeTemporary(temporary);
    }
  });
});
