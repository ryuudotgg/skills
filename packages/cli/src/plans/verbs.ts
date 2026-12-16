import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type BlockerRef,
  blockerState,
  formatRow,
  frontier,
  historiesOf,
  type History,
  historyKey,
  type IndexRow,
  inboxLines,
  isForeign,
  isStatus,
  lastEvent,
  next,
  parseBlockers,
  parseRef,
  parseTime,
  renderFrontier,
  stacksOn,
  trailVerbs,
} from "@renga/core";
import { processIo, type Io } from "../io.ts";
import { readDelivery } from "../delivery.ts";
import { commandRunner, GhGitHubReader, WatcherQueryError } from "../pr/github.ts";
import { GreenDeadline, lines, waitForGreen } from "../pr/green.ts";
import { systemClock, type WatchClock } from "../pr/policy.ts";
import { reviewerDeclarations } from "../reviewers/declaration.ts";
import { parsePrNumber, type GitHubReader, type ReviewerDeclarations } from "../pr/types.ts";
import { checkoutIs, defaultBranch, detectProject, gitRead, readCheckout } from "../project.ts";
import { chain } from "../stack/renga-base.ts";
import { isCtxSlug } from "./batch.ts";
import {
  cleanNote,
  indexPath,
  missingIndex,
  plansDir,
  projectDir,
  replaceDurably,
  today,
} from "./index-tsv.ts";
import { appendLog, recordWorkingCopies, updateIndex } from "./commit.ts";
import { Refusal as StoreRefusal } from "./import.ts";
import { folderName, localPath, projectFolders, projectKey } from "./folders.ts";
import { readPlans, readProject, readProjectAt, readStore, writableIndex } from "./projection.ts";
import { sha256, trailHistory } from "./store.ts";
import { landedHeading, landedLine, lint, lintedFiles } from "./lint.ts";
import { readNeeds } from "./needs.ts";
import { readLeaseMarks, releaseOwn } from "./leases.ts";
import { describe } from "../read.ts";
import { linkBlocker, resolveRefusal, resolveWith, settleIssues } from "./issues.ts";
import { isMerged, latestMerge, ownPrs, readPrs, type Merged, type Pr } from "./prs.ts";

function usageError(usage: string, io: Io): number {
  io.err(`usage: ${usage}\n`);
  return 2;
}

function isFile(path: string): boolean {
  return existsSync(path) && statSync(path).isFile();
}

function dash(value: string | undefined): string {
  return value === undefined || value === "" ? "-" : value;
}

export async function dirVerb(args: readonly string[], usage: string, io: Io): Promise<number> {
  const [project] = args;
  if (args.length !== 1 || !folderName(project)) return usageError(usage, io);

  io.out(`${projectDir(project, io.env)}\n`);
  return 0;
}

export async function frontierVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  const rest: string[] = [];

  let mode: "default" | "next" | "stacks" = "default";
  let stack = "";
  let time: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    const value = args[index + 1];
    if (arg === "--next" && mode === "default") mode = "next";
    else if (arg === "--stacks-on" && mode === "default" && value !== undefined) {
      mode = "stacks";
      stack = value;
      index++;
    } else if (arg === "--at" && time === undefined && value !== undefined) {
      time = value;
      index++;
    } else if (arg.startsWith("-")) return usageError(usage, io);
    else rest.push(arg);
  }

  if (rest.length > 1) return usageError(usage, io);

  const until = time === undefined ? undefined : parseTime(time);
  if (time !== undefined && until === undefined) {
    io.err(`frontier: not a time: ${time}\n`);
    return 1;
  }

  const stop = (...lines: string[]): number => {
    if (mode === "default") {
      io.out(`${lines.join("\n")}\n`);
      return 0;
    }

    io.err(`${lines.join("\n")}\n`);
    return 1;
  };

  const plans = plansDir(io.env);

  let project = rest[0] ? projectKey(plans, rest[0]) : "";
  if (project === "") {
    const detected = await detectProject(io.cwd, plans, false, io);
    if (!detected) {
      const { repo } = await readCheckout(io.cwd, false, io);
      const miss = `no project under ${plans} matches '${repo}'. Pass one: /plans <Project>`;
      if (!existsSync(plans) || !statSync(plans).isDirectory())
        return stop(miss, `${plans} does not exist. Create it, or set PLANS_DIR.`);

      const known = readdirSync(plans, { withFileTypes: true })
        .filter((entry) => !entry.name.startsWith(".") && entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .map((name) => `${name} `)
        .join("");

      return known ? stop(miss, `known projects: ${known}`) : stop(miss);
    }

    project = detected;
  }

  if (projectFolders(plans).has(project) && existsSync(join(plans, project))) {
    const current = localPath(plans, project);
    io.err(
      `frontier: using ${current}, check the extra directory ${join(plans, project)} for unsaved work\n`,
    );
  }

  const read =
    until === undefined
      ? await readProject(project, io.env)
      : await readProjectAt(project, until, io.env);

  if (read.kind === "failed") return stop(read.reason);
  if (read.kind === "absent") return stop(`${missingIndex(project)} (run /plans new to bootstrap)`);
  if (read.kind === "before") {
    const since = new Date(read.since).toISOString();
    io.err(`frontier: ${time} is before the store holds ${project}, from ${since}\n`);
    return 1;
  }

  const { rows } = read;
  if (mode === "stacks") {
    for (const id of stacksOn(rows, stack, read, project)) io.out(`${id}\n`);
    return 0;
  }

  const ready = frontier(rows, read, project).ready.map(({ row }) => row);
  const needs = until === undefined ? await readNeeds(project, ready, io.env) : undefined;
  if (needs && "refusal" in needs) return stop(needs.refusal);

  const marks = until === undefined ? await readLeaseMarks(project, rows, io.env) : new Map();
  if (mode === "next") {
    const id = next(rows, read, needs, marks, project);
    if (id !== undefined) io.out(`${id}\n`);
  } else {
    const inbox = inboxLines([...read.issues.values()].filter((one) => one.project === project));
    io.out(renderFrontier(rows, read, needs, marks, project));
    if (inbox.length > 0) io.out(`\n${inbox.join("\n")}\n`);
  }

  return 0;
}

type ReaderFactory = (
  reviewers: ReviewerDeclarations,
  io: Io,
  budget: () => number,
) => GitHubReader;

const handoffReader: ReaderFactory = (reviewers, io, budget) =>
  new GhGitHubReader(reviewers, commandRunner({ cwd: io.cwd, env: io.env }), budget);

async function reviewGate(
  project: string,
  row: IndexRow,
  branch: string,
  starts: readonly (number | undefined)[],
  root: string,
  io: Io,
  readerFactory: ReaderFactory,
  clock: WatchClock,
): Promise<string | undefined> {
  if (!branch || branch === "-") return `row ${row.id} has no branch, so no PR to check`;

  const elsewhere = await checkoutIs(io.cwd, project, io);
  if (elsewhere) return elsewhere;
  if (!Bun.which("gh", { PATH: io.env.PATH })) return "gh not found, cannot check PR";

  const prs = await readPrs(branch, io);
  if (typeof prs === "string") return `cannot read PRs for ${branch}: ${prs}`;

  const open = prs.find((pr) => pr.state === "OPEN");
  if (!open)
    return starts.every((start) => ownPrs(prs, start).some(isMerged))
      ? undefined
      : `no open or merged PR for ${branch}`;

  const reviewers = reviewerDeclarations(root);
  const deadline = new GreenDeadline(clock, 180);
  const reader = readerFactory(reviewers, io, deadline.readBudget);

  const number = parsePrNumber(open.number);

  let result: { lines: string[]; code: number };
  try {
    const context = await reader.currentPr(number);
    result = await waitForGreen([context], reader, clock, reviewers.checks, 30, deadline);
  } catch (error) {
    if (!(error instanceof WatcherQueryError)) throw error;

    result = {
      lines: lines(number, {
        kind: "waiting",
        holds: [{ kind: "unreadable", detail: error.message }],
      }),
      code: 1,
    };
  }

  if (result.code === 0) return undefined;

  io.err(`${result.lines.join("\n")}\n`);
  return `${row.id} stays ${row.status}: #${open.number} is not green and mergeable. Wait with renga pr green ${open.number}, fix what it names, then set REVIEW again.`;
}

export async function setRowVerb(
  args: readonly string[],
  usage: string,
  root: string,
  io: Io = processIo(),
  readerFactory: ReaderFactory = handoffReader,
  clock: WatchClock = systemClock,
): Promise<number> {
  const [project, list, status, branch, note] = args;
  const ids = list?.split(",") ?? [];
  if (!project || !list || !status || args.length > 5) return usageError(usage, io);
  if (ids.includes("") || new Set(ids).size < ids.length) return usageError(usage, io);

  const read = await readProject(project, io.env);
  if (read.kind !== "rows") {
    io.err(`${read.kind === "failed" ? read.reason : missingIndex(project)}\n`);
    return 1;
  }

  if (!isStatus(status)) {
    io.err(`bad status: ${status}\n`);
    return 1;
  }

  let seen: Map<string, Snapshot> | undefined;
  if (status === "REVIEW" && readDelivery(root, io.env).mode === "prs") {
    const rows = listedRows(read.rows, ids);
    if (typeof rows === "string") {
      io.err(`id not found: ${rows}\n`);
      return 1;
    }

    const snapshots = await readStore(plansDir(io.env), (store) =>
      rows.map(
        ([row]) =>
          [
            row.id,
            {
              status: row.status,
              branch: row.branch,
              start: trailHistory(store, project, row.id).start,
            },
          ] as const,
      ),
    );

    if (snapshots.kind !== "read") {
      io.err(`${snapshots.kind === "failed" ? snapshots.reason : missingIndex(project)}\n`);
      return 1;
    }

    seen = new Map(snapshots.value);
    const gates = new Map<string, { row: IndexRow; starts: (number | undefined)[] }>();
    for (const [row] of rows) {
      const gated = branch && branch !== "-" ? branch : row.branch;
      const start = seen.get(row.id)?.start;
      const gate = gates.get(gated);
      if (gate) gate.starts.push(start);
      else gates.set(gated, { row, starts: [start] });
    }

    for (const [gated, { row, starts }] of gates) {
      const refusal = await reviewGate(project, row, gated, starts, root, io, readerFactory, clock);
      if (refusal !== undefined) {
        io.err(`set-row: ${refusal}\n`);
        return 1;
      }
    }
  }

  const index = indexPath(project, io.env);
  const updated = await setRow(index, project, ids, status, branch, note, seen);
  if (typeof updated === "string") {
    io.err(`id not found: ${updated}\n`);
    return 1;
  }

  if ("changed" in updated) {
    io.err(`set-row: row ${updated.changed} changed while its PR was checked, set REVIEW again\n`);
    return 1;
  }

  for (const [row] of updated) io.out(`${formatRow(row)}\n`);
  return 0;
}

type Snapshot = Pick<IndexRow, "status" | "branch"> & Pick<History, "start">;

type Listed = [IndexRow, ...IndexRow[]][];

function listedRows(rows: IndexRow[], ids: readonly string[]): Listed | string {
  const listed: Listed = [];
  for (const id of ids) {
    const [first, ...rest] = rows.filter((row) => row.id === id);
    if (!first) return id;
    listed.push([first, ...rest]);
  }

  return listed;
}

async function setRow(
  index: string,
  project: string,
  ids: readonly string[],
  status: string,
  branch?: string,
  note?: string,
  seen?: ReadonlyMap<string, Snapshot>,
): Promise<Listed | string | { changed: string }> {
  return updateIndex(index, (rows, trail, _record, _world, tx) => {
    const listed = listedRows(rows, ids);
    if (typeof listed === "string") return listed;

    const moved = (row: IndexRow, snapshot = seen?.get(row.id)) =>
      snapshot !== undefined &&
      (row.status !== snapshot.status ||
        row.branch !== snapshot.branch ||
        trail.history(project, row.id).start !== snapshot.start);

    const changed = listed.flat().find((row) => moved(row));
    if (changed) return { changed: changed.id };
    if (status === "DROPPED") releaseOwn(tx.store, tx.at, project, ids);

    for (const row of listed.flat()) {
      row.status = status;
      if (dash(branch) !== "-") row.branch = branch ?? "";
      if (dash(note) !== "-") row.note = cleanNote(note ?? "");
      row.updated = today();
    }

    if (status === "DROPPED") for (const id of ids) settleIssues(tx, project, id, status);

    return listed;
  });
}

function planFiles(directory: string): string[] {
  try {
    return readdirSync(directory).filter(
      (name) => /^[0-9]{3}-.*\.md$/.test(name) && isFile(`${directory}/${name}`),
    );
  } catch {
    return [];
  }
}

const PRIORITIES = ["P0", "P1", "P2", "P3"];
const EFFORTS = ["XS", "S", "M", "L"];
async function addRefusal(
  project: string,
  refs: readonly BlockerRef[],
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  if (!refs.some(isForeign)) return undefined;

  const read = await readPlans(env);
  if (read.kind === "failed") return read.reason;

  const { projects, unimported } = read.plans;
  for (const ref of refs) {
    if (ref.kind !== "plan" && ref.kind !== "issue") continue;
    if (ref.kind === "plan" && ref.project.toLowerCase() === project.toLowerCase())
      return `blocked_by ${ref.text}: names this project, write ${ref.id}`;

    if (unimported.has(ref.project))
      return `blocked_by ${ref.text}: ${ref.project} is not in the store yet, run renga plans import`;

    const state =
      ref.kind === "issue" && !projects.has(ref.project)
        ? ({ kind: "no-project" } as const)
        : blockerState(ref, [], read.plans);

    if (state.kind === "no-project") {
      const near = [...projects.keys()].find(
        (name) => name.toLowerCase() === ref.project.toLowerCase(),
      );

      return `blocked_by ${ref.text}: no project ${ref.project} in ${plansDir(env)}${near ? `, did you mean ${near}` : ""}`;
    }

    if (state.kind === "no-row" && ref.kind === "plan")
      return `blocked_by ${ref.text}: ${ref.project} has no row ${ref.id}`;

    if (state.kind === "no-issue") return `blocked_by ${ref.text}: no issue ${ref.text}`;
  }

  return undefined;
}

function resolvesFlag(
  args: readonly string[],
): { positional: string[]; resolves?: string } | undefined {
  const at = args.indexOf("--resolves");
  if (at === -1) return { positional: [...args] };

  const resolves = args[at + 1];
  const positional = [...args.slice(0, at), ...args.slice(at + 2)];
  if (resolves === undefined || positional.includes("--resolves")) return undefined;

  return { positional, resolves };
}

export async function addVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  const parsed = resolvesFlag(args);
  if (!parsed) return usageError(usage, io);

  const { positional, resolves } = parsed;
  const [project, slug, pri, effort, blockedBy, ctx, note] = positional;
  if (!project || !slug || !pri || !effort || positional.length > 7) return usageError(usage, io);

  const refs = parseBlockers(dash(blockedBy));
  const problem = !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)
    ? `slug is not kebab case: ${slug}`
    : !PRIORITIES.includes(pri)
      ? `bad pri: ${pri}`
      : !EFFORTS.includes(effort)
        ? `bad effort: ${effort}`
        : refs.some((ref) => ref.kind === "bad")
          ? `bad blocked_by: ${blockedBy}`
          : dash(ctx) !== "-" && !isCtxSlug(dash(ctx))
            ? `bad ctx: ${ctx}`
            : resolves !== undefined && parseRef(resolves).kind !== "issue"
              ? `--resolves ${resolves}: not an issue ref, write <Project>#<n>`
              : undefined;

  if (problem) {
    io.err(`${problem}\n`);
    return 1;
  }

  const writable = await writableIndex(project, io.env);
  if ("refusal" in writable) {
    io.err(`${writable.refusal}\n`);
    return 1;
  }

  const foreign = await addRefusal(project, refs, io.env);
  if (foreign) {
    io.err(`${foreign}\n`);
    return 1;
  }

  const { index } = writable;
  const directory = dirname(index);
  const row = await updateIndex(index, (rows, _trail, _record, _world, tx) => {
    const linked = (entry: IndexRow): IndexRow => {
      const plan = `${project}/${entry.id}`;
      for (const ref of parseBlockers(entry.blocked_by))
        if (ref.kind === "issue") linkBlocker(tx, ref.text, plan);

      if (resolves === undefined) return entry;

      const refusal = resolveRefusal(tx.world(), resolves, plan, entry);
      if (refusal) throw new Error(`--resolves ${resolves}: ${refusal}`);

      resolveWith(tx, resolves, plan);
      return entry;
    };

    const files = [directory, `${directory}/done`].flatMap((path) => planFiles(path));
    const own = files.find((name) => name.slice(4) === `${slug}.md`)?.slice(0, 3);
    const taken = rows.find((entry) => entry.id === own);
    if (taken?.slug === slug) return linked(taken);

    const twin = rows.find((entry) => entry.slug === slug);
    if (twin) throw new Error(`slug ${slug} is already in the index as ${twin.id}`);

    if (taken)
      throw new Error(
        `id ${own} is already in the index as ${taken.slug}; renumber ${own}-${slug}.md and every reference to it`,
      );

    const highest = Math.max(
      0,
      ...[...rows.map((entry) => entry.id), ...files.map((name) => name.slice(0, 3))]
        .map(Number)
        .filter(Number.isSafeInteger),
    );

    if (own === undefined && highest >= 999) throw new Error("no three digit id is left");

    const id = own ?? String(highest + 1).padStart(3, "0");
    const known = new Set([
      ...rows.map((entry) => entry.id),
      ...files.map((name) => name.slice(0, 3)),
    ]);

    for (const ref of refs) {
      if (ref.kind !== "local") continue;
      if (ref.id === id) throw new Error(`blocked_by ${ref.text}: a row cannot wait on itself`);
      if (!known.has(ref.id))
        throw new Error(`blocked_by ${ref.text}: no row or plan file ${ref.id} in ${project}`);
    }

    const added: IndexRow = {
      id,
      slug,
      status: "TODO",
      pri,
      effort,
      blocked_by: refs.length ? refs.map((ref) => ref.text).join(",") : "-",
      ctx: dash(ctx),
      branch: "-",
      updated: today(),
      note: dash(note) === "-" ? "-" : cleanNote(note ?? ""),
    };

    rows.push(added);
    return linked(added);
  });

  io.out(`${formatRow(row)}\n`);
  return 0;
}

async function missingRow(
  project: string,
  id: string,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const read = await readProject(project, env);
  if (read.kind === "failed") return read.reason;
  if (read.kind === "absent") return missingIndex(project);
  if (!read.rows.some((entry) => entry.id === id))
    return `id ${id} not in ${indexPath(project, env)}`;

  return undefined;
}

export async function logVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  const [project, id, event, detail = ""] = args;
  if (!project || !id || !event || args.length > 4) return usageError(usage, io);

  const allowed = trailVerbs(id);
  if (!allowed.includes(event)) {
    io.err(`log: ${event} is not one of ${allowed.join(", ")}\n`);
    return 1;
  }

  const missing = id === "-" ? undefined : await missingRow(project, id, io.env);
  if (missing) {
    io.err(`log: ${missing}\n`);
    return 1;
  }

  await appendLog(project, id, event, detail, io.env, undefined, (tx) => {
    if (event === "handback") releaseOwn(tx.store, tx.at, project, [id]);
  });

  return 0;
}

type Refusal = { refusal: string; draftless?: string };
type Closed = IndexRow | "closed";

class CloseRefused extends Error {
  constructor(readonly reason: Refusal) {
    super(reason.refusal);
  }
}

type PlanFile = { source: string; destination: string; atSource: boolean; atDestination: boolean };

function planFile(index: string, row: IndexRow): PlanFile | Refusal {
  const source = join(dirname(index), `${row.id}-${row.slug}.md`);
  const destination = join(dirname(index), "done", `${row.id}-${row.slug}.md`);

  const atSource = isFile(source);
  const atDestination = isFile(destination);
  if (atSource && atDestination)
    return { refusal: `plan file exists at both ${source} and ${destination}` };

  if (!atSource && !atDestination)
    return { refusal: `no plan file at ${source} or ${destination}` };

  const path = atSource ? source : destination;
  if (!landedHeading(readFileSync(path, "utf8")))
    return { refusal: "write the Landed section first (## Landed)", draftless: path };

  return { source, destination, atSource, atDestination };
}

function landedDraft(
  bytes: Uint8Array,
): { branch: string; start: number; end: number } | undefined {
  const text = Buffer.from(bytes).toString("utf8");
  const first = landedLine(text);
  const branch = first && /^Branch (.+), not merged yet\.[ \t]*$/.exec(first.line)?.[1];
  if (!first || !branch) return undefined;

  const { line, offset } = first;
  const start = Buffer.byteLength(text.slice(0, offset), "utf8");
  return { branch, start, end: start + Buffer.byteLength(line, "utf8") };
}

async function ownPrsOf(
  project: string,
  branch: string,
  start: number | undefined,
  io: Io,
): Promise<{ trunk: string; own: Pr[] } | string> {
  const elsewhere = await checkoutIs(io.cwd, project, io);
  if (elsewhere) return elsewhere;

  const trunk = await defaultBranch(io.cwd, io);
  if (!trunk.ok) {
    if (trunk.failure) io.err(`${describe(trunk.failure)}\n`);
    return "cannot read the default branch of origin";
  }

  const prs = await readPrs(branch, io);
  if (typeof prs === "string") return `cannot read PRs for ${branch}: ${prs}`;

  return { trunk: trunk.branch, own: ownPrs(prs, start) };
}

async function trunkMerge(
  project: string,
  branch: string,
  start: number | undefined,
  io: Io,
): Promise<Merged | string> {
  const read = await ownPrsOf(project, branch, start, io);
  if (typeof read === "string") return `${read}, pass --sha <sha>`;
  return latestMerge(read.own, read.trunk) ?? `PR for ${branch} is not merged, pass --sha <sha>`;
}

async function mergedAs(
  project: string,
  branch: string,
  sha: string,
  io: Io,
): Promise<number | undefined> {
  if (await checkoutIs(io.cwd, project, io)) return undefined;

  const prs = await readPrs(branch, io);
  if (typeof prs === "string") return undefined;

  const prefix = sha.toLowerCase();
  return prs.find((pr) => pr.state === "MERGED" && pr.sha.toLowerCase().startsWith(prefix))?.number;
}

async function refTips(
  remote: boolean,
  refs: readonly string[],
  io: Io,
): Promise<Map<string, string> | undefined> {
  const args = remote
    ? ["ls-remote", "origin", ...refs]
    : ["for-each-ref", "--format=%(objectname)%09%(refname)", ...refs];

  const listed = await gitRead(io.cwd, args, { timeout: remote ? 60_000 : 2000 }, io);
  if (!listed.ok || listed.code !== 0) return undefined;

  const tips = new Map<string, string>();
  for (const line of listed.stdout.split("\n")) {
    const [sha = "", ref = ""] = line.split("\t");
    if (refs.includes(ref)) tips.set(ref, sha);
  }

  return tips;
}

async function nothingToMerge(
  project: string,
  branch: string,
  start: number | undefined,
  io: Io,
): Promise<string | undefined> {
  const read = await ownPrsOf(project, branch, start, io);
  if (typeof read === "string") return read;

  const { trunk, own } = read;
  const merge = latestMerge(own, trunk);
  if (merge)
    return `PR ${merge.number} for ${branch} merged into ${trunk}, close it without --no-merge`;

  const live = own.find((pr) => pr.state !== "CLOSED");
  if (live?.state === "OPEN") return `PR ${live.number} for ${branch} is open`;
  if (live) return `PR ${live.number} for ${branch} merged into ${live.base}`;

  const ref = `refs/heads/${branch}`;
  const origin = await refTips(true, [`refs/heads/${trunk}`, ref], io);
  const local = await refTips(false, [ref], io);
  const target = origin?.get(`refs/heads/${trunk}`);
  if (!origin || !local || !target) return `cannot read ${branch} and ${trunk} on origin`;

  const tips = [
    [branch, local.get(ref)],
    [`origin/${branch}`, origin.get(ref)],
  ] as const;

  for (const [name, tip] of tips) {
    if (!tip) continue;

    const count = await gitRead(io.cwd, ["rev-list", "--count", `${target}..${tip}`], {}, io);
    const ahead = count.ok && count.code === 0 ? count.stdout.trim() : "";
    if (!/^\d+$/.test(ahead))
      return `cannot compare ${name} with origin/${trunk}, run git fetch origin`;

    if (ahead !== "0")
      return `${name} holds ${ahead} commit${ahead === "1" ? "" : "s"} origin/${trunk} lacks`;
  }

  return undefined;
}

function unmergedLine(branch: string): string {
  return `Closed without a merge (branch ${branch}).`;
}

export function mergedLine(sha: string, branch: string, pr?: number): string {
  const short = sha.slice(0, 7).toLowerCase();
  return pr === undefined
    ? `Merged as ${short} (branch ${branch}).`
    : `Merged as ${short} (PR ${pr}, branch ${branch}).`;
}

export type CloseStatus = "DONE" | "DROPPED";
export type Stamp = (
  branch: string,
  history: History | undefined,
) => Promise<string | { refusal: string }>;

export type CloseRequest = {
  index: string;
  project: string;
  id: string;
  status: CloseStatus;
  note: string;
  stamp: Stamp;
  stampDraftless?: boolean;
  dryRun: boolean;
  env?: NodeJS.ProcessEnv;
  guard?: (row: IndexRow, history: History | undefined) => string | undefined;
};

export type CloseResult =
  | { kind: "closed"; row: IndexRow; landed: string | undefined }
  | { kind: "already" }
  | { kind: "refused"; reason: string; draftless?: string };

function refused({ refusal, draftless }: Refusal): CloseResult {
  return { kind: "refused", reason: refusal, draftless };
}

async function storeRefusal<T>(write: Promise<T>): Promise<T | Refusal> {
  try {
    return await write;
  } catch (error) {
    if (error instanceof CloseRefused) return error.reason;
    if (error instanceof StoreRefusal) return { refusal: error.message };
    throw error;
  }
}

function closedAlready(
  row: IndexRow,
  file: PlanFile,
  last: { event: string } | undefined,
): boolean {
  return (
    (row.status === "DONE" || row.status === "DROPPED") &&
    file.atDestination &&
    last?.event === "done"
  );
}

export async function closePlan({
  index,
  project,
  id,
  status,
  note,
  stamp,
  stampDraftless = false,
  dryRun,
  env = process.env,
  guard = () => undefined,
}: CloseRequest): Promise<CloseResult> {
  const read = await readPlans(env);
  if (read.kind === "failed") return { kind: "refused", reason: read.reason };

  const { projects, trail } = read.plans;
  const listed = projects.get(project)?.find((entry) => entry.id === id);
  if (!listed) return { kind: "refused", reason: `id ${id} not in ${index}` };

  const directory = dirname(index);
  const name = `${listed.id}-${listed.slug}.md`;
  const copies = [join(directory, name), join(directory, "done", name)];
  await recordWorkingCopies(plansDir(env), copies);

  const checked = planFile(index, listed);
  if ("refusal" in checked) return refused(checked);

  if (closedAlready(listed, checked, lastEvent(trail, project, listed.id)))
    return { kind: "already" };

  const history = historiesOf(trail).get(historyKey(project, listed.id));
  const changed = guard(listed, history);
  if (changed) return { kind: "refused", reason: changed };

  const seen = sha256(readFileSync(checked.atSource ? checked.source : checked.destination));

  const draft =
    status === "DONE"
      ? landedDraft(readFileSync(checked.atSource ? checked.source : checked.destination))
      : undefined;

  const owned = listed.branch !== "" && listed.branch !== "-";
  if (draft && owned && draft.branch !== listed.branch)
    return {
      kind: "refused",
      reason: `the landed draft names ${draft.branch}, the row's branch is ${listed.branch}`,
    };

  const stamped =
    draft?.branch ?? (status === "DONE" && stampDraftless && owned ? listed.branch : undefined);

  let landed: string | undefined;
  if (stamped !== undefined) {
    const line = await stamp(stamped, history);
    if (typeof line !== "string") return { kind: "refused", reason: line.refusal };
    if (draft) landed = line;
  }

  if (dryRun) {
    const row = { ...listed, status, note: cleanNote(note), updated: today() };
    return { kind: "closed", row, landed };
  }

  const result = await storeRefusal(
    updateIndex(
      index,
      (rows, trail, record, _world, tx): Closed => {
        const row = rows.find((entry) => entry.id === id);
        if (!row) throw new CloseRefused({ refusal: `id ${id} not in ${index}` });

        const file = planFile(index, row);
        if ("refusal" in file) throw new CloseRefused(file);
        if (closedAlready(row, file, trail.last(project, id))) return "closed";

        const now = trail.history(project, row.id);
        const changed = guard(row, now);
        if (changed) throw new CloseRefused({ refusal: changed });
        if (
          (stamped !== undefined || stampDraftless) &&
          (row.status !== listed.status ||
            row.branch !== listed.branch ||
            now?.start !== history?.start)
        )
          throw new CloseRefused({ refusal: `row ${id} was started or moved during close, retry` });

        const { source, destination, atSource } = file;
        const path = atSource ? source : destination;
        const bytes = readFileSync(path);
        if (sha256(bytes) !== seen || record(path))
          throw new CloseRefused({ refusal: `${path} changed during close, retry` });

        const currentDraft = status === "DONE" ? landedDraft(bytes) : undefined;
        if (currentDraft && (!landed || currentDraft.branch !== draft?.branch))
          throw new CloseRefused({ refusal: "Landed draft changed during close, retry" });

        row.status = status;
        row.note = cleanNote(note);
        row.updated = today();
        settleIssues(tx, project, id, status);
        releaseOwn(tx.store, tx.at, project, [id]);

        if (currentDraft && landed)
          replaceDurably(
            path,
            Buffer.concat([
              bytes.subarray(0, currentDraft.start),
              Buffer.from(landed, "utf8"),
              bytes.subarray(currentDraft.end),
            ]),
          );

        if (atSource) {
          mkdirSync(dirname(destination), { recursive: true });
          renameSync(source, destination);
        }

        record(destination);

        if (trail.last(project, id)?.event !== "done")
          trail.log(project, id, "done", cleanNote(note));

        return row;
      },
      true,
    ),
  );

  if (result === "closed") return { kind: "already" };
  if ("refusal" in result) {
    await recordWorkingCopies(plansDir(env), copies);
    return refused(result);
  }

  return { kind: "closed", row: result, landed };
}

type Proof = { kind: "trunk" } | { kind: "sha"; sha: string } | { kind: "none" };

export async function closeVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  const positional: string[] = [];

  let dryRun = false;
  let proof: Proof = { kind: "trunk" };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? "";
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--sha") {
      const sha = args[++index];
      if (proof.kind === "none" || !sha || !/^[0-9a-f]{7,40}$/i.test(sha))
        return usageError(usage, io);

      proof = { kind: "sha", sha };
    } else if (arg === "--no-merge") {
      if (proof.kind === "sha") return usageError(usage, io);
      proof = { kind: "none" };
    } else positional.push(arg);
  }

  const [name = "", id = "", status = "", note = ""] = positional;
  if (positional.length !== 4 || (status !== "DONE" && status !== "DROPPED") || !note)
    return usageError(usage, io);

  if (proof.kind === "none" && status !== "DONE") return usageError(usage, io);

  const project = projectKey(plansDir(io.env), name);

  const refuse = (reason: string): number => {
    io.err(`close: ${reason}\n`);
    return 1;
  };

  let writable: Awaited<ReturnType<typeof writableIndex>>;
  try {
    writable = await writableIndex(project, io.env);
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }

  if ("refusal" in writable) return refuse(writable.refusal);

  const { index } = writable;

  const stamp: Stamp = async (branch, history) => {
    if (proof.kind === "sha")
      return mergedLine(proof.sha, branch, await mergedAs(project, branch, proof.sha, io));

    if (proof.kind === "none") {
      const held = await nothingToMerge(project, branch, history?.start, io);
      return held ? { refusal: held } : unmergedLine(branch);
    }

    const merge = await trunkMerge(project, branch, history?.start, io);
    if (typeof merge === "string") return { refusal: merge };

    return mergedLine(merge.sha, branch, merge.number);
  };

  const result = await closePlan({
    index,
    project,
    id,
    status,
    note,
    stamp,
    stampDraftless: proof.kind === "none",
    dryRun,
    env: io.env,
  });

  if (result.kind === "refused") return refuse(result.reason);

  if (result.kind === "already") {
    io.out(`${id} is already closed\n`);
    return 0;
  }

  io.out(`${formatRow(result.row)}\n`);
  if (dryRun && result.landed) io.out(`landed: ${result.landed}\n`);
  return 0;
}

export async function lintVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  if (args.includes("--overlap")) {
    const [project] = args.filter((arg) => arg !== "--overlap");
    if (args.length !== 2 || !project || project.startsWith("-")) return usageError(usage, io);

    const { overlapVerb } = await import("./overlap.ts");
    return overlapVerb(project, io);
  }

  const [project, id] = args;
  if (!project || args.length > 2) return usageError(usage, io);

  const directory = projectDir(project, io.env);
  const read = await readProject(project, io.env);
  if (read.kind === "failed") {
    io.err(`${read.reason}\n`);
    return 1;
  }

  const texts = await recordWorkingCopies(
    plansDir(io.env),
    lintedFiles(directory, id || undefined).map((name) => `${directory}/${name}`),
  );

  const result = lint(
    directory,
    project,
    id || undefined,
    read.kind === "rows" ? read : undefined,
    (path) => {
      const bytes = texts.get(path);
      return bytes === undefined ? readFileSync(path, "utf8") : Buffer.from(bytes).toString("utf8");
    },
  );

  io.out(result.stdout);
  io.err(result.stderr);

  return result.code;
}

export async function handoffVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  if (args.length !== 2) return usageError(usage, io);

  const [project = "", id = ""] = args;
  const refuse = (reason: string): number => {
    io.err(`handoff: ${reason}\n`);
    return 1;
  };

  const read = await readProject(project, io.env);
  if (read.kind === "failed") return refuse(read.reason);
  if (read.kind === "absent") return refuse(missingIndex(project));

  const elsewhere = await checkoutIs(io.cwd, project, io);
  if (elsewhere) return refuse(elsewhere);

  const { rows } = read;
  const row = rows.find((entry) => entry.id === id);
  if (!row) return refuse(`id ${id} not found`);
  if (row.status !== "DOING") return refuse(`row ${id} is ${row.status}, not DOING`);
  if (row.branch === "" || row.branch === "-") return refuse(`row ${id} has no branch`);

  const layer = new Set(
    rows
      .filter((entry) => entry.status === "DOING" && entry.branch === row.branch)
      .map((entry) => entry.id),
  );

  const asReview = rows.map((entry) =>
    layer.has(entry.id) ? { ...entry, status: "REVIEW" } : entry,
  );

  const result = await chain(io.cwd, row.branch, io);
  if (!result.ok) return refuse(result.reason);

  io.out(`babysit ${result.stack.join(" ")}\n`);

  for (const { row: ready, stacksOn: below } of frontier(asReview, read, project).ready)
    if (below !== undefined && layer.has(below)) io.out(`next ${ready.id}\n`);

  return 0;
}

export async function chainVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  if (args.length !== 1) return usageError(usage, io);

  const result = await chain(io.cwd, args[0] ?? "", io);
  if (!result.ok) {
    io.err(`chain: ${result.reason}\n`);
    return 1;
  }

  io.out(`${result.stack.join("\n")}\n`);
  return 0;
}
