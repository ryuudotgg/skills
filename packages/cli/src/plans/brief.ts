import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { armFamilies, grantTokens, tierTokens, withoutSessionFacts, type Family } from "../arms.ts";
import { parseFacts, type Facts, type Role } from "../arm-facts.ts";
import { readRouting, resolveArm } from "../arm-resolution.ts";
import { readDelivery, type DeliveryMode } from "../delivery.ts";
import type { Io } from "../io.ts";
import { recordWorkingCopies } from "./commit.ts";
import { missingIndex, plansDir, projectDir } from "./index-tsv.ts";
import { readProject } from "./projection.ts";
import { readLeaseLine } from "./leases.ts";
import { surfaceValue } from "./lint.ts";
import { probeCommands } from "./wave.ts";

type Finish = "no PR" | "handback";

type RouteShape = { sized: boolean; finish: readonly Finish[] };

export const routes = {
  "bug-fix": { sized: true, finish: ["handback"] },
  feature: { sized: true, finish: ["handback"] },
  refactoring: { sized: true, finish: ["handback"] },
  "perf-issue": { sized: true, finish: ["handback"] },
  investigation: { sized: false, finish: ["no PR"] },
  prototype: { sized: false, finish: ["no PR", "handback"] },
} as const satisfies Record<string, RouteShape>;

export type Route = keyof typeof routes;

export type Line = { kind: "value"; key: string; value: string } | { kind: "copy"; text: string };

export type Plan = {
  id: string;
  slug: string;
  project: string;
  effort: string;
  critical: boolean;
  surface: string;
  probe: string[];
  lease?: string;
};

export type Setup = {
  skills: string;
  bin: string;
  delivery: { mode: DeliveryMode; active: readonly string[] };
  arms: ReturnType<typeof readRouting>;
  cli: ReadonlySet<Family>;
};

const COLUMNS = [
  "`how`",
  "`architect`",
  "design opinion",
  "implementation",
  "review arms",
  "comment sweep",
];

const DROPPED_CELLS = new Set(["skip", "none", "hooks only"]);
const HANDBACK_STEP = /^\d+\. Run `handing-back\.md`\.$/;

function value(key: string, text: string): Line {
  return { kind: "value", key, value: text };
}

function copy(text: string): Line {
  return { kind: "copy", text };
}

function fileLines(path: string): string[] {
  const lines = readFileSync(path, "utf8").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function cells(line: string): string[] {
  return line
    .trim()
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
}

function ticked(text: string): string[] {
  return [...text.matchAll(/`([a-z][a-z-]*)`/g)].map((match) => match[1]!);
}

type FastPath = {
  header: string;
  row: string;
  design: boolean;
  reviews: 1 | 2;
  comments: boolean;
  dropped: string[];
  tokens: Set<string>;
};

function fastPath(skills: string, effort: string): FastPath {
  const path = join(skills, "playbook/playbooks/backlog-item.md");
  const lines = fileLines(path);
  const start = lines.findIndex((line) => cells(line)[0] === "effort");
  if (start < 0) throw new Error(`${path}: no fast path table`);

  const columns = cells(lines[start]!).slice(1);
  const missing = COLUMNS.filter(
    (name) => columns.filter((column) => column === name).length !== 1,
  );

  if (missing.length)
    throw new Error(`${path}: fast path table needs one ${missing.join(", ")} column`);

  const rows: string[] = [];
  for (let index = start + 2; lines[index]?.trim().startsWith("|"); index++)
    rows.push(lines[index]!);

  const row = rows.find((line) => cells(line)[0] === effort);
  if (!row) throw new Error(`${path}: no fast path row for effort ${effort}`);

  const own = cells(row).slice(1);
  if (own.length !== columns.length) throw new Error(`${path}: fast path row ${effort} is ragged`);

  const cell = (column: string) => own[columns.indexOf(column)]!;
  const reviews = cell("review arms");
  const interrogate = columns.filter((name) => name === "`interrogate`").length;
  const reviewIndex = columns.indexOf("review arms") + 1;
  const legacy =
    interrogate === 0 &&
    rows.every((line) => cells(line)[reviewIndex]?.startsWith("the review arm"));

  if (!legacy) {
    if (interrogate !== 1)
      throw new Error(`${path}: fast path table needs one \`interrogate\` column`);

    const check = (column: string, allowed: string[]) => {
      if (!allowed.includes(cell(column)))
        throw new Error(`${path}: fast path ${column} cell needs ${allowed.join(" or ")}`);
    };

    check("review arms", ["1", "2"]);
    check("implementation", ["1"]);
    check("design opinion", ["1", "none"]);
    check("comment sweep", ["1", "hooks only"]);
    check("`interrogate`", ["skip", "if contested"]);
  }

  const dropped = columns.filter((column) => DROPPED_CELLS.has(cell(column)));
  const tokens = new Set(dropped.flatMap(ticked));
  if (legacy && !ticked(reviews).includes("interrogate")) tokens.add("interrogate");

  return {
    header: lines[start]!,
    row,
    design: !dropped.includes("design opinion"),
    reviews: reviews === "2" || (legacy && reviews.includes(" and ")) ? 2 : 1,
    comments: !dropped.includes("comment sweep"),
    dropped,
    tokens,
  };
}

function seats(path: FastPath | undefined, reviewed: boolean, setup: Setup, facts?: Facts): Line[] {
  const selected = [...(facts?.selected ?? [])];
  function request(role: Role): Line {
    const label = `${role}, fresh context`;
    if (!facts) return value("seat", `${label}, resolve at launch`);

    const session = role === "second-review" ? { ...facts, selected } : facts;
    const decision = resolveArm(role, session, setup.arms);
    const { target, family, effort, options, independence, reason } = decision;
    if (!target) return value("seat", `${label}, unfilled, ${reason}`);
    if (role === "review") selected.push(target);

    return value(
      "seat",
      [
        label,
        JSON.stringify(target),
        family,
        effort,
        JSON.stringify(options),
        independence,
        reason,
      ].join(", "),
    );
  }

  const writer = setup.arms.implementation ?? "lead";
  return [
    ...(path?.design ? [request("design")] : []),
    writer === "lead" ? value("seat", "implement, the lead") : request("implement"),
    ...(reviewed ? [request("review")] : []),
    ...(reviewed && path?.reviews === 2 ? [request("second-review")] : []),
    ...(path?.comments ? [request("comments")] : []),
  ];
}

function steps(path: string): string[][] {
  const groups: string[][] = [[]];
  for (const line of fileLines(path)) {
    if (/^\d+\. /.test(line)) groups.push([]);
    groups.at(-1)!.push(line);
  }

  return groups;
}

function mentions(group: readonly string[], token: string): boolean {
  return group.some((line) => line.includes(`\`${token}\``) || line.includes(`**${token}**`));
}

function routed(setup: Setup, route: Route, plan: Plan, path: FastPath | undefined): Line[] {
  const result: Line[] = [];
  for (const group of steps(join(setup.skills, `playbook/playbooks/${route}.md`))) {
    const body = HANDBACK_STEP.test(group[0] ?? "") ? group.slice(1) : group;
    const drops = path ? [...path.tokens].filter((token) => mentions(body, token)) : [];
    if (drops.length)
      result.push(
        value(
          "fast path",
          `effort ${plan.effort} (${drops.map((token) => `\`${token}\``).join(", ")})`,
        ),
      );

    result.push(...body.map(copy));
  }

  return result;
}

function handback(skills: string, mode: DeliveryMode): Line[] {
  const path = join(skills, "playbook/playbooks/handing-back.md");
  const result: Line[] = [];

  let skipping = false;
  let kept = 0;
  for (const line of fileLines(path)) {
    const label = /^ {3}- \*\*([^*]+)\*\*/.exec(line)?.[1];
    if (label !== undefined) {
      skipping = label !== mode;
      if (!skipping) kept++;
    } else if (!line.startsWith("     ")) skipping = false;

    if (!skipping) result.push(copy(line));
  }

  if (kept !== 1) throw new Error(`${path}: ${kept} **${mode}** bullets, expected one`);

  return result;
}

function noPrFinish(skills: string): Line[] {
  const path = join(skills, "playbook/playbooks/backlog-item.md");
  const found = fileLines(path).filter((line) => line.startsWith("   **No PR finish.** "));
  if (found.length !== 1)
    throw new Error(`${path}: ${found.length} No PR finish lines, expected one`);

  return found.map(copy);
}

export function compileBrief(plan: Plan, route: Route, setup: Setup, facts?: Facts): Line[] {
  const shape: RouteShape = routes[route];
  const path = shape.sized ? fastPath(setup.skills, plan.effort) : undefined;
  const handsBack = shape.finish.includes("handback");

  const critical = plan.critical || facts?.critical === true;
  const { roster, implementation } = setup.arms;
  const families = armFamilies.filter((family) => roster.families.includes(family));
  return [
    value("id", plan.id),
    value("slug", plan.slug),
    value("project", plan.project),
    value("effort", plan.effort),
    value("critical", String(critical)),
    value("route", route),
    value("playbooks", join(setup.skills, "playbook/playbooks")),
    value("delivery", setup.delivery.mode),
    value("reviewers", setup.delivery.active.join(" ") || "none"),
    ...families.map((family) =>
      value(
        "arms",
        [
          family,
          `cli=${setup.cli.has(family) ? "yes" : "no"}`,
          ...(family === "opencode" ? tierTokens(roster) : []),
        ].join(" "),
      ),
    ),
    ...grantTokens(roster).map((token) => value("arms", `grant=${token}`)),
    value("arms", `implementation=${implementation ?? "lead"}`),
    value("lint", `${setup.bin} plans lint ${plan.project} ${plan.id}`),
    value("surface", plan.surface),
    ...(plan.lease === undefined ? [] : [value("lease", plan.lease)]),
    ...plan.probe.map((command) => value("probe", command)),
    ...(path ? [copy(""), copy(path.header), copy(path.row)] : []),
    ...(path?.dropped ?? []).map((column) =>
      value(column.replace(/`/g, ""), `fast path: effort ${plan.effort}`),
    ),
    ...seats(path, handsBack, setup, facts && { ...facts, critical }),
    copy(""),
    ...routed(setup, route, plan, path),
    ...(shape.finish.includes("no PR") ? [copy(""), ...noPrFinish(setup.skills)] : []),
    ...(handsBack ? [copy(""), ...handback(setup.skills, setup.delivery.mode)] : []),
  ];
}

export function renderBrief(lines: readonly Line[]): string {
  return `${lines.map((line) => (line.kind === "value" ? `${line.key}: ${line.value}` : line.text)).join("\n")}\n`;
}

export async function readPlan(project: string, id: string, env: NodeJS.ProcessEnv): Promise<Plan> {
  const directory = projectDir(project, env);
  const read = await readProject(project, env);
  if (read.kind === "failed") throw new Error(read.reason);
  if (read.kind === "absent") throw new Error(missingIndex(project));

  const row = read.rows.find((entry) => entry.id === id);
  if (!row) throw new Error(`no row ${id} in ${project}`);

  const file = join(directory, `${row.id}-${row.slug}.md`);
  if (!existsSync(file)) throw new Error(`no open plan file ${row.id}-${row.slug}.md`);

  const bytes = (await recordWorkingCopies(plansDir(env), [file])).get(file);
  if (!bytes) throw new Error(`cannot read ${file}`);

  const text = Buffer.from(bytes).toString("utf8");
  const lines = text.split(/\r?\n/);
  const closing = lines.indexOf("---", 1);
  const front = lines[0] === "---" && closing > 0 ? lines.slice(1, closing) : [];
  const field = (key: string) => front.find((line) => line.startsWith(`${key}:`)) ?? `${key}:`;
  return {
    id: row.id,
    slug: row.slug,
    project,
    effort: row.effort,
    critical: /^critical:[ \t]*true[ \t]*$/.test(field("critical")),
    surface: surfaceValue(field("surface")),
    probe: probeCommands(text),
    lease: await readLeaseLine(project, row.id, env),
  };
}

export function readSetup(root: string, bin: string, env: NodeJS.ProcessEnv): Setup {
  const delivery = readDelivery(realpathSync(root), env);
  const cli = new Set(armFamilies.filter((family) => Bun.which(family, { PATH: env.PATH ?? "" })));
  return {
    skills: root,
    bin,
    delivery: { mode: delivery.mode, active: delivery.active },
    arms: readRouting(env),
    cli,
  };
}

function isRoute(name: string): name is Route {
  return Object.hasOwn(routes, name);
}

export async function briefVerb(
  args: readonly string[],
  usage: string,
  setup: () => Setup,
  io: Io,
): Promise<number> {
  const [project, id, route, flag] = args;
  if (!project || !id || !route || args.length > 4 || (flag !== undefined && flag !== "--facts")) {
    io.err(`usage: ${usage}\n`);
    return 2;
  }

  if (!isRoute(route)) {
    io.err(`unknown route ${route}: name one of ${Object.keys(routes).join(", ")}\n`);
    return 2;
  }

  if (flag && process.stdin.isTTY) throw new Error("brief: supply session facts on stdin");

  const facts = flag ? parseFacts(await Bun.stdin.text(), "brief") : undefined;
  const config = setup();
  const arms = facts ? config.arms : { ...config.arms, ...withoutSessionFacts(config.arms) };
  for (const note of arms.notes) io.err(`arms: ${note}\n`);

  const plan = await readPlan(project, id, io.env);
  io.out(renderBrief(compileBrief(plan, route, { ...config, arms }, facts)));
  return 0;
}
