import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type Facts, withCheckout } from "@renga/core";
import { environment, opencodeConfigDir } from "../install/environment.ts";
import { writeTarget } from "../install/settings-file.ts";
import { foldsCase, type Io, isDirectory, sameEntry } from "../io.ts";
import { LOCK_POLL, LOCK_WAIT, withLock } from "../lock.ts";
import {
  answersFor,
  asciiLower,
  checkoutPinKey,
  gitOutput,
  gitRead,
  gitReader,
  readCheckout,
  writePin,
} from "../project.ts";
import { describe, read } from "../read.ts";
import { shellWord } from "../shell.ts";
import { scanSessions } from "../sessions/scan.ts";
import { hostDirs } from "../sessions/transcripts.ts";
import { carryFolders, carryPlan, type Carrying, leftLines } from "./carry.ts";
import {
  checkHostFiles,
  claudeState,
  codexConfig,
  type HostFile,
  moveHostFiles,
  type Places,
  type Write,
} from "./host-settings.ts";
import { openPlansStore } from "./commit.ts";
import { Refusal } from "./import.ts";
import { machineLock, newestFacts, recordFacts } from "./machine.ts";
import { plansDir } from "./paths.ts";
import { readCwds } from "./release.ts";
import {
  readRelocations,
  type Relocation,
  relocationRecord,
  settleRelocation,
  writePending,
  RELOCATIONS,
} from "./relocations.ts";
import { replaceDurably } from "./index-tsv.ts";
import { metaValue, openReadOnly, write } from "./store.ts";

export type RelocateDeps = {
  lockWait: number;
  rename?: (from: string, to: string) => void;
  writeTarget?: Write;
  terminal?: { stdin: Terminal; stdout: Terminal };
};

const INSTALL_DEADLINE = 600_000;
const RELINKS = ".git/renga-relinks";

type Terminal = { readonly isTTY?: boolean };
type Spot = { readonly given: string; readonly physical: string };
type Link = { readonly path: string; readonly text: string; readonly leads: string };
type Relink = { readonly path: string; readonly text: string; readonly target: string };

type Move = {
  readonly plans: string;
  readonly from: Spot;
  readonly to: Spot;
  readonly spellings: readonly string[];
  readonly formerly: readonly string[];
  readonly names: readonly string[];
  readonly project: string | undefined;
  readonly origin: string | null;
  readonly worktrees: () => readonly string[];
  readonly linked: () => readonly string[];
  readonly relinks: readonly Relink[];
  readonly install: boolean;
  readonly facts: Facts | undefined;
  readonly folds: boolean;
  readonly dryRun: boolean;
  readonly moved: boolean;
  readonly write: Write;
};

type Outcome = {
  readonly lines: readonly string[];
  readonly failure?: string;
  readonly texts?: ReadonlyMap<string, string>;
};

type Step = { readonly name: string; run(move: Move, io: Io): Promise<Outcome> };

type Decision =
  | { readonly kind: "first"; readonly worktrees: readonly string[] }
  | { readonly kind: "again"; readonly rows: readonly Relocation[] };

type Run = {
  readonly paths: readonly [string, string];
  readonly from: Spot;
  readonly to: Spot;
  readonly plans: string;
  readonly dryRun: boolean;
  readonly deps: RelocateDeps;
};

class Refused extends Error {}

function refuse(reason: string): never {
  throw new Refused(reason);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unwritable(path: string): boolean {
  return /[\t\n]/u.test(path);
}

function inside(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory}/`);
}

function physicalOf(path: string): string {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...rest.reverse());
    } catch {
      if (dirname(at) === at) return path;
      rest.push(basename(at));
    }
  }
}

function nearestExisting(path: string): string {
  let at = path;
  while (!present(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    refuse(`cannot inspect ${path}: ${message(error)}`);
  }
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function base(io: Io): string {
  const pwd = io.env.PWD;
  try {
    return pwd && realpathSync(pwd) === realpathSync(io.cwd) ? pwd : io.cwd;
  } catch {
    return io.cwd;
  }
}

function walked(path: string): string {
  let at = "/";
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = dirname(at);
      continue;
    }

    const next = join(at, part);
    try {
      at = realpathSync(next);
    } catch {
      at = next;
    }
  }

  return at;
}

function typed(path: string, io: Io): string {
  const given = resolve(base(io), path);
  const written = path.startsWith("/") ? path : `${base(io)}/${path}`;
  if (walked(written) !== physicalOf(given))
    refuse(`${path} climbs out of a symlink with .., give the folder's own path`);

  return given;
}

function source(path: string, io: Io): Spot {
  const given = typed(path, io);
  return { given, physical: physicalOf(given) };
}

function target(path: string, io: Io): Spot {
  const given = typed(path, io);
  return { given, physical: join(physicalOf(dirname(given)), basename(given)) };
}

function within(path: Spot | string, directory: Spot, below = false): boolean {
  const spellings =
    typeof path === "string" ? [path, physicalOf(path)] : [path.given, path.physical];

  const spelled = foldsCase(directory.physical) ? asciiLower : (each: string) => each;
  const holds = (one: string, folder: string) =>
    below ? one.startsWith(`${folder}/`) : inside(one, folder);

  return spellings.some(
    (spelling) =>
      holds(spelled(spelling), spelled(directory.given)) ||
      holds(spelled(spelling), spelled(directory.physical)),
  );
}

async function mainCheckout(path: string, io: Io): Promise<string | undefined> {
  let git;
  try {
    git = lstatSync(join(path, ".git"));
  } catch {
    return "it has no .git directory";
  }

  if (git.isSymbolicLink()) return "its .git is a symlink";
  if (!git.isDirectory()) return "its .git is a file, as in a linked worktree";

  const found = await gitOutput(
    path,
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    { quiet: true },
    io,
  );

  const [top = "", common = ""] = found?.split("\n") ?? [];
  const own = physicalOf(path);
  if (top !== own) return "git does not read it as a checkout's top folder";
  if (common !== join(own, ".git")) return "its git directory lies elsewhere";

  const worktree = await gitOutput(path, ["config", "core.worktree"], { quiet: true }, io);
  return worktree === undefined ? undefined : "its core.worktree is set";
}

async function linkedWorktrees(checkout: string, io: Io): Promise<string[]> {
  const listed = await gitOutput(
    checkout,
    ["worktree", "list", "--porcelain", "-z"],
    { quiet: true },
    io,
  );

  if (listed === undefined) refuse(`cannot list the worktrees of ${checkout}`);

  return listed
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .slice(1)
    .map((field) => field.slice("worktree ".length));
}

type Registration = { readonly places: readonly string[]; readonly admins: readonly string[] };

function registrations(checkout: string, formerly: readonly string[]): Registration[] {
  const admin = join(checkout, ".git/worktrees");

  let ids: string[];
  try {
    ids = readdirSync(admin);
  } catch (error) {
    if (missing(error)) return [];
    refuse(`cannot read ${admin}: ${message(error)}`);
  }

  return ids.flatMap((id) => {
    const registration = join(admin, id, "gitdir");

    let gitdir: string;
    try {
      gitdir = readFileSync(registration, "utf8").trim();
    } catch (error) {
      if (missing(error)) return [];
      refuse(`cannot read ${registration}: ${message(error)}`);
    }

    const roots = [checkout, ...formerly];
    const admins = roots.map((root) => join(root, ".git/worktrees", id));
    const places = gitdir.startsWith("/")
      ? [gitdir]
      : roots.map((root) => resolve(root, ".git/worktrees", id, gitdir));

    return [{ places, admins }];
  });
}

function registeredWorktrees(checkout: string, formerly: readonly string[]): string[] {
  return registrations(checkout, formerly).flatMap(({ places, admins }) => {
    const linked = places.find((place) => linksBack(place, admins));
    return linked === undefined ? [] : [dirname(linked)];
  });
}

function registeredPlaces(checkout: string, formerly: readonly string[]): string[] {
  return registrations(checkout, formerly).flatMap(({ places, admins }) => {
    if (new Set(places).size === 1) return [dirname(places[0]!)];
    const linked = places.find((place) => linksBack(place, admins));
    return (linked === undefined ? places : [linked]).map(dirname);
  });
}

function linksBack(gitfile: string, admins: readonly string[]): boolean {
  let text: string;
  try {
    text = readFileSync(gitfile, "utf8").trim();
  } catch (error) {
    if (missing(error) || (error as NodeJS.ErrnoException).code === "EISDIR") return false;
    refuse(`cannot read ${gitfile}: ${message(error)}`);
  }

  if (!text.startsWith("gitdir: ")) return false;

  const pointed = resolve(dirname(gitfile), text.slice("gitdir: ".length));
  return admins.some((admin) => pointed === admin || physicalOf(pointed) === physicalOf(admin));
}

function physicalWorktree(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function linkText(path: string): string | undefined {
  try {
    return lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined;
  } catch {
    return undefined;
  }
}

function agentLinks(env: NodeJS.ProcessEnv): Link[] {
  const agents = environment(env).agents;
  const store = physicalOf(resolve(agents));

  let entries: string[];
  try {
    entries = readdirSync(agents);
  } catch (error) {
    if (missing(error)) return [];
    refuse(`cannot read ${agents} to find the skills linked there: ${message(error)}`);
  }

  return entries.flatMap((entry) => {
    const path = join(agents, entry);
    const text = linkText(path);
    if (text === undefined) return [];

    const raw = text.startsWith("/") ? text : `${store}/${text}`;
    try {
      return [{ path, text, leads: existsSync(path) ? realpathSync(path) : walked(raw) }];
    } catch (error) {
      refuse(`cannot read ${path}: ${message(error)}`);
    }
  });
}

function rengaCheckout(root: string): boolean {
  const own = physicalOf(root);
  return ["install.sh", "skills/playbook/bin/renga"].every((file) => {
    const path = join(own, file);
    return lstatSync(path, { throwIfNoEntry: false })?.isFile() && physicalOf(path) === path;
  });
}

function runsFrom(links: readonly Link[], checkout: Spot): boolean {
  const cli = links.find((link) => basename(link.path) === "playbook");
  return (
    cli !== undefined &&
    existsSync(cli.path) &&
    within(cli.leads, checkout) &&
    rengaCheckout(checkout.physical)
  );
}

function writableStore(env: NodeJS.ProcessEnv): void {
  const store = environment(env).agents;
  try {
    accessSync(store, constants.W_OK | constants.X_OK);
  } catch (error) {
    refuse(`cannot write ${store}: ${message(error)}`);
  }
}

function plannedRelinks(checkout: string): Relink[] {
  const record = join(checkout, RELINKS);

  let rows: string;
  try {
    rows = readFileSync(record, "utf8");
  } catch (error) {
    if (missing(error)) return [];
    refuse(`cannot read ${record}: ${message(error)}`);
  }

  return rows.split("\n").flatMap((row) => {
    const [path, text, target, ...more] = row.split("\t");
    return path && text && target && more.length === 0 ? [{ path, text, target }] : [];
  });
}

function planRelinks(checkout: string, relinks: readonly Relink[]): void {
  const record = join(checkout, RELINKS);
  const rows = relinks.map(({ path, text, target }) => `${path}\t${text}\t${target}\n`);
  try {
    if (rows.length === 0) rmSync(record, { force: true });
    else replaceDurably(record, rows.join(""));
  } catch (error) {
    refuse(`cannot record the links to move in ${record}: ${message(error)}`);
  }
}

function needsOperator(run: Run, io: Io): void {
  const { stdin, stdout } = run.deps.terminal ?? process;
  if (run.dryRun || (stdin.isTTY && stdout.isTTY && io.env.CI === undefined)) return;

  refuse(
    `${run.from.given} is the checkout Renga runs from and moving it reruns the installer, so run this at a terminal with CI unset`,
  );
}

function throughCheckout(path: string, checkout: Spot, depth = 0): boolean {
  for (let at = dirname(path); dirname(at) !== at; at = dirname(at)) {
    if (!present(at)) continue;
    if (within(physicalOf(at), checkout)) return true;
    if (depth >= 40 || !lstatSync(at).isSymbolicLink()) continue;

    const text = readlinkSync(at);
    const raw = text.startsWith("/") ? text : `${dirname(at)}/${text}`;
    const steps = raw.split("/").filter(Boolean);

    const visited = steps.map((_, index) => resolve(`/${steps.slice(0, index + 1).join("/")}`));
    if (visited.some((step) => within(step, checkout))) return true;
    if (throughCheckout(join(visited.at(-1) ?? "/", "-"), checkout, depth + 1)) return true;
  }

  return false;
}

function settingsFiles(env: NodeJS.ProcessEnv): { claudeState: string; codexConfig: string } {
  const host = environment(env);
  return { claudeState: host.claudeState, codexConfig: join(host.codex, "config.toml") };
}

async function checkFirstRun(run: Run, io: Io): Promise<string[]> {
  const { from, to, plans } = run;

  const notMain = await mainCheckout(from.physical, io);
  if (notMain !== undefined) refuse(`${from.given} is not a main checkout: ${notMain}`);
  if (to.physical === from.physical || to.given === from.given)
    refuse(`${to.given} is ${from.given}`);

  if (within(to, from, true) || throughCheckout(to.given, from))
    refuse(`${to.given} lies inside ${from.given}`);

  if (present(to.given) && !sameEntry(to.given, from.physical)) refuse(`${to.given} is taken`);

  const parent = nearestExisting(dirname(to.given));
  if (!isDirectory(parent)) refuse(`${parent} is not a directory`);

  if (statSync(parent).dev !== statSync(from.physical).dev)
    refuse(`${to.given} is on another volume than ${from.given}`);

  for (const folder of [dirname(from.physical), parent])
    try {
      accessSync(folder, constants.W_OK | constants.X_OK);
    } catch (error) {
      refuse(`cannot write ${folder}: ${message(error)}`);
    }

  const worktrees = await linkedWorktrees(from.physical, io);
  const names = [basename(from.given), basename(from.physical), basename(to.given)].map(asciiLower);
  for (const worktree of worktrees) {
    if (within(physicalWorktree(worktree), from))
      refuse(`the linked worktree ${worktree} lies inside ${from.given}`);

    if (names.includes(asciiLower(basename(worktree))))
      refuse(`the linked worktree ${worktree} has the folder name of ${from.given} or ${to.given}`);
  }

  const { claudeState, codexConfig } = settingsFiles(io.env);
  const { conf, agents } = environment(io.env);
  const held = [plans, hostDirs(io.env).claude, claudeState, codexConfig, conf, agents].find(
    (path) => throughCheckout(join(path, "-"), from) || within(path, from),
  );

  if (held !== undefined) refuse(`${held} lies inside ${from.given}`);
  if (plannedRelinks(from.physical).length > 0)
    refuse(
      `links from an earlier move are still waiting to be pointed at ${from.given}, run that move's command again first`,
    );

  if (runsFrom(agentLinks(io.env), from)) needsOperator(run, io);

  checkCarry({ from, to, formerly: [from.physical], worktrees }, plans, io.env);

  const { recorded } = await recordedCheckout(from, plans, io);
  const spellings = spellingsOf(from, recorded);
  const unmovable = checkHostFiles(
    hostFiles(io.env),
    placesOf({ from, to, spellings, folds: foldsCase(to.physical) }),
  );

  if (unmovable !== undefined) refuse(unmovable);
  return worktrees;
}

function holding<T>(path: string, wait: number, run: () => Promise<T>): Promise<T> {
  return withLock(path, basename(path), run, wait);
}

async function scan(plans: string, wait: number, env: NodeJS.ProcessEnv): Promise<void> {
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      await scanSessions(plans, hostDirs(env));
      return;
    } catch (error) {
      const busy = error instanceof Refusal && error.message === "another sessions scan is running";
      if (!busy || Date.now() > deadline) refuse(`the session scan failed: ${message(error)}`);
    }

    await Bun.sleep(LOCK_POLL);
  }
}

async function locked(given: Run, io: Io): Promise<number> {
  const { plans, deps } = given;
  return holding(join(plans, "hub.lock"), deps.lockWait, async () => {
    const run = spotted(given.paths, plans, false, deps, io);
    const decision = await decide(run, io);
    if (decision.kind === "first") await scan(plans, deps.lockWait, io.env);

    return holding(join(plans, ".sessions.lock"), deps.lockWait, () =>
      holding(machineLock(plans), deps.lockWait, () => relocation(run, decision, io)),
    );
  });
}

async function noLiveProcess(paths: readonly string[], io: Io): Promise<void> {
  const cwds = await readCwds(io);
  if ("reason" in cwds) refuse(cwds.reason);

  const live = cwds.find((cwd) => paths.some((path) => inside(cwd.path, path)));
  if (live !== undefined) refuse(`process ${live.pid} works in ${live.path}`);
}

async function resolvedProject(checkout: string, plans: string, io: Io) {
  const found = await readCheckout(checkout, true, io);
  const [answer] = await answersFor(found, plans, gitReader(checkout, io));
  return answer;
}

async function pinProject(
  checkout: string,
  project: string,
  dryRun: boolean,
  io: Io,
): Promise<void> {
  const keyed = await checkoutPinKey(checkout, io);
  if (!keyed.ok) refuse(`cannot read the remotes of ${checkout} with git remote`);

  const lock = join(checkout, ".git/config.lock");
  if (dryRun && present(lock)) refuse(`cannot pin ${checkout} to ${project}: ${lock} exists`);

  if (dryRun) {
    try {
      accessSync(join(checkout, ".git"), constants.W_OK);
    } catch (error) {
      refuse(`cannot pin ${checkout} to ${project}: ${message(error)}`);
    }

    return;
  }

  const pin = keyed.key ? { name: project, key: keyed.key } : { name: project };
  const failure = await writePin(checkout, pin, io);
  if (failure !== undefined) refuse(`cannot pin ${checkout} to ${project}: ${failure}`);
}

async function origin(checkout: string, io: Io): Promise<string | null> {
  const url = await gitOutput(checkout, ["remote", "get-url", "origin"], { quiet: true }, io);
  return url?.trim() || null;
}

function recordedFacts(plans: string): Facts | undefined {
  const path = join(plans, "plans.db");
  if (!existsSync(path)) return undefined;

  let db;
  try {
    db = openReadOnly(path);
  } catch (error) {
    refuse(`cannot read the machine facts in ${path}: ${message(error)}`);
  }

  try {
    const machine = metaValue(db, "machine");
    return machine === undefined ? undefined : newestFacts({ db, machine });
  } finally {
    db.close();
  }
}

function spellingsOf(from: Spot, recorded: string | undefined): string[] {
  const spelled =
    recorded !== undefined && !unwritable(recorded) && physicalOf(recorded) === from.physical;

  return [...new Set([from.physical, from.given, ...(spelled ? [recorded] : [])])];
}

function matches(move: Move, one: string, other: string): boolean {
  return move.folds ? asciiLower(one) === asciiLower(other) : one === other;
}

function movedFacts(move: Move, project: string, newest: Facts | undefined): Facts | undefined {
  const current = newest?.checkouts[project];
  const ours =
    current === undefined ||
    move.spellings.some((spelling) => matches(move, spelling, current.path));

  if (newest === undefined || !ours) return undefined;
  return withCheckout(newest, project, { path: move.to.given, origin: move.origin });
}

async function recordMove(move: Move, project: string): Promise<boolean> {
  if (move.dryRun) return movedFacts(move, project, move.facts) !== undefined;

  const store = await openPlansStore(move.plans);
  try {
    return write(store, () => {
      const next = movedFacts(move, project, newestFacts(store));
      if (next) recordFacts(store, next, Date.now());
      return next !== undefined;
    });
  } finally {
    store.db.close();
  }
}

const facts: Step = {
  name: "facts",
  async run(move) {
    const { project } = move;
    if (project === undefined || move.facts === undefined) return { lines: [] };

    const recorded = await recordMove(move, project);
    return { lines: recorded ? [`recorded ${project} at ${move.to.given}`] : [] };
  },
};

async function commonDir(path: string, io: Io): Promise<string | undefined> {
  const common = await gitOutput(
    path,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { quiet: true },
    io,
  );

  return common?.trim();
}

const repair: Step = {
  name: "repair",
  async run(move, io) {
    const existing = move.worktrees().filter((path) => present(join(path, ".git")));
    if (move.dryRun) return { lines: [`repaired ${existing.length} worktrees`] };

    if ((await mainCheckout(move.to.physical, io)) !== undefined)
      return { lines: [], failure: `git does not open ${move.to.given} as a main checkout` };

    const own = join(move.to.physical, ".git");

    if (existing.length === 0) return { lines: ["repaired 0 worktrees"] };

    const repaired = await gitRead(
      move.to.physical,
      ["worktree", "repair", ...existing],
      { timeout: 30_000 },
      io,
    );

    const broken = [];
    for (const path of existing) if ((await commonDir(path, io)) !== own) broken.push(path);

    if (broken.length === 0) return { lines: [`repaired ${existing.length} worktrees`] };

    const said = repaired.ok
      ? repaired.stderr.trim().split("\n").at(-1)
      : describe(repaired.failure);

    return {
      lines: [],
      failure: `${broken.join(", ")} still points elsewhere${said ? `, ${said}` : ""}`,
    };
  },
};

type CarryInput = Pick<Move, "from" | "to" | "formerly"> & {
  readonly worktrees: readonly string[];
};

function carrying(move: CarryInput, plans: string, env: NodeJS.ProcessEnv): Carrying {
  const projects = hostDirs(env).claude;
  const record = relocationRecord(plans);
  return {
    projects,
    formerly: move.formerly,
    recorded: [move.from.physical, move.to.physical].flatMap((path) => record.formerPathsOf(path)),
    to: move.to.physical,
    worktrees: move.worktrees.map(physicalWorktree),
    sourceFolds: move.formerly.some(foldsCase),
    targetFolds: foldsCase(projects),
  };
}

function unwritableProjects(env: NodeJS.ProcessEnv): string | undefined {
  const projects = hostDirs(env).claude;
  try {
    accessSync(projects, constants.W_OK | constants.X_OK);
    return undefined;
  } catch (error) {
    return `cannot write ${projects}: ${message(error)}`;
  }
}

function checkCarry(move: CarryInput, plans: string, env: NodeJS.ProcessEnv): void {
  const plan = carryPlan(carrying(move, plans, env));
  const [blocked] = plan.blocked;
  if (blocked !== undefined) refuse(`cannot carry ${blocked.folder}: ${blocked.why}`);

  const failure = plan.carries.length > 0 ? unwritableProjects(env) : undefined;
  if (failure !== undefined) refuse(failure);
}

const carry: Step = {
  name: "carry",
  async run(move, io) {
    const plan = carryPlan(carrying({ ...move, worktrees: move.linked() }, move.plans, io.env));
    const failure = move.dryRun && plan.carries.length > 0 ? unwritableProjects(io.env) : undefined;
    return failure === undefined
      ? carryFolders(plan, move.dryRun)
      : { lines: leftLines(plan), failure };
  },
};

const audit: Step = {
  name: "audit",
  async run(move) {
    const folder = join(move.plans, "audit");
    const wanted = basename(move.to.given);
    const old = move.names.find((name) => name !== wanted && existsSync(join(folder, name)));
    if (old === undefined) return { lines: [] };

    const from = join(folder, old);
    const to = join(folder, wanted);

    const respelled = asciiLower(old) === asciiLower(wanted) && sameEntry(from, to);
    if (present(to) && !respelled) return { lines: [`left ${from}: ${to} is taken`] };
    if (!move.dryRun) renameSync(from, to);
    return { lines: [] };
  },
};

function placesOf(move: Pick<Move, "from" | "to" | "spellings" | "folds">): Places {
  const key = move.folds ? asciiLower : (path: string) => path;
  const others = move.spellings
    .filter((spelling) => spelling !== move.from.given)
    .sort((one, other) => other.length - one.length)
    .map((spelling) => ({ from: spelling, to: move.to.physical }));

  const bases = [{ from: move.from.given, to: move.to.given }, ...others];
  const under = (path: string, from: string, spelled: (path: string) => string) =>
    spelled(path) === spelled(from) || spelled(path).startsWith(`${spelled(from)}/`);

  const exactly = (path: string) => path;
  const arrived = (path: string) =>
    [move.to.given, move.to.physical].some((to) => under(path, to, exactly));

  return {
    key,
    placeOf(path) {
      if (arrived(path)) return undefined;

      const base =
        bases.find(({ from }) => under(path, from, exactly)) ??
        bases.find(({ from }) => under(path, from, key));

      const place = base && base.to + path.slice(base.from.length);
      return place === path ? undefined : place;
    },
  };
}

function hostFiles(env: NodeJS.ProcessEnv): HostFile[] {
  const files = settingsFiles(env);
  return [
    { path: files.claudeState, format: claudeState },
    { path: files.codexConfig, format: codexConfig },
  ];
}

const settings: Step = {
  name: "settings",
  async run(move, io) {
    return moveHostFiles(hostFiles(io.env), placesOf(move), move.dryRun, move.write);
  },
};

function repoint(link: Relink, staged: string): boolean {
  const now = linkText(link.path);
  if (now === link.target) return true;
  if (now !== link.text) return false;

  symlinkSync(link.target, staged);

  try {
    renameSync(staged, link.path);
  } catch (error) {
    rmSync(staged, { force: true });
    throw error;
  }

  return true;
}

const relink: Step = {
  name: "relink",
  async run(move) {
    const [first] = move.relinks;
    if (first === undefined) return { lines: [] };

    const store = dirname(first.path);
    if (move.dryRun) return { lines: [`relinked ${move.relinks.length} skills in ${store}`] };

    try {
      const changed = move.relinks.filter(
        (link, index) => !repoint(link, join(store, `.relocating-${process.pid}-${index}`)),
      );

      planRelinks(move.to.physical, []);

      const count = move.relinks.length - changed.length;
      return {
        lines: [
          ...(count > 0 ? [`relinked ${count} skills in ${store}`] : []),
          ...changed.map(({ path }) => `left ${path}: it changed while the checkout moved`),
        ],
      };
    } catch (error) {
      const launcher = join(move.to.given, "skills/playbook/bin/renga");
      const words = [launcher, "relocate", move.from.given, move.to.given].map(shellWord);
      const finish = move.install ? `, finish with ${words.join(" ")}` : "";
      return { lines: [], failure: `${message(error)}${finish}` };
    }
  },
};

const install: Step = {
  name: "install",
  async run(move, io) {
    if (!move.install) return { lines: [] };

    const lines = [`installed Renga from ${move.to.given}`];
    if (move.dryRun) return { lines };

    const script = join(move.to.physical, "install.sh");
    if (!runsFrom(agentLinks(io.env), move.to))
      return {
        lines: [],
        failure: `the skills store no longer runs Renga from ${move.to.given}, run ${script} yourself if it should`,
      };

    const ran = await read([script], { cwd: io.cwd, env: io.env, deadline: INSTALL_DEADLINE });

    io.err(ran.ok ? `${ran.stdout}${ran.stderr}` : ran.stderr);
    if (!ran.ok) return { lines: [], failure: describe(ran.failure) };

    return ran.code === 0 ? { lines } : { lines: [], failure: `${script} exited ${ran.code}` };
  },
};

const STEPS: readonly Step[] = [relink, facts, repair, carry, audit, settings, install];

function leftoverFiles(move: Move, env: NodeJS.ProcessEnv): { read: string; shown: string }[] {
  const host = environment(env);
  const { claudeState, codexConfig } = settingsFiles(env);
  const outside = [
    claudeState,
    codexConfig,
    ...[host.claude, host.claudeConfig].flatMap((folder) => [
      join(folder, "settings.json"),
      join(folder, "settings.local.json"),
    ]),
    join(host.codex, "hooks.json"),
    join(host.codex, "rules/renga.rules"),
    ...["opencode.json", "opencode.jsonc"].map((name) =>
      join(opencodeConfigDir(env, host.home), name),
    ),
  ];

  const own = [".claude/settings.json", ".claude/settings.local.json", ".git/config"];
  const at = move.moved ? move.to.given : move.from.physical;
  const files = [
    ...outside.map((path) => ({ read: path, shown: path })),
    ...own.map((path) => ({ read: join(at, path), shown: join(move.to.given, path) })),
  ];

  return [...new Map(files.map((file) => [file.shown, file])).values()];
}

function spellingForms(move: Move, home: string | undefined): string[] {
  return move.spellings.flatMap((spelling) =>
    home && inside(spelling, home) && spelling !== home
      ? [spelling, `~/${spelling.slice(home.length + 1)}`]
      : [spelling],
  );
}

function mentions(text: string, form: string, folds: boolean, kept: readonly string[]): boolean {
  const haystack = folds ? asciiLower(text) : text;
  const needle = folds ? asciiLower(form) : form;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const ends = !/[\w.-]/u.test(haystack[at + needle.length] ?? "");
    const ours = kept.some((spelling) => spelling.length > 0 && text.startsWith(spelling, at));
    if (ends && !ours) return true;
  }

  return false;
}

function escapedForms(forms: readonly string[]): { needle: string; form: string }[] {
  return forms.flatMap((form) => {
    const escaped = JSON.stringify(form).slice(1, -1);
    return escaped === form
      ? [{ needle: form, form }]
      : [
          { needle: form, form },
          { needle: escaped, form },
        ];
  });
}

function leftovers(
  move: Move,
  env: NodeJS.ProcessEnv,
  texts: ReadonlyMap<string, string>,
): string[] {
  const forms = spellingForms(move, env.HOME);
  const kept = spellingForms({ ...move, spellings: [move.to.given, move.to.physical] }, env.HOME);
  return leftoverFiles(move, env).flatMap(({ read, shown }) => {
    let text: string;
    try {
      text = texts.get(physicalOf(read)) ?? readFileSync(read, "utf8");
    } catch {
      return [];
    }

    const json = /\.jsonc?$/u.test(read);
    const plain = (each: string) => ({ needle: each, form: each });
    const searched = json ? escapedForms(forms) : forms.map(plain);
    const ours = (json ? escapedForms(kept) : kept.map(plain)).map(({ needle }) => needle);

    const found = searched.find(({ needle }) => mentions(text, needle, move.folds, ours));
    return found === undefined ? [] : [`left ${shown}: names ${found.form}`];
  });
}

async function runSteps(move: Move, io: Io, settled: boolean): Promise<number> {
  const left: string[] = [];
  const texts = new Map<string, string>();
  const failed = new Set<Step>();
  for (const step of STEPS) {
    if (step === install && (!settled || failed.has(relink))) continue;

    let outcome: Outcome;
    try {
      outcome = await step.run(move, io);
    } catch (error) {
      outcome = { lines: [], failure: message(error) };
    }

    for (const line of outcome.lines)
      if (line.startsWith("left ")) left.push(line);
      else io.out(`${line}\n`);

    for (const [path, text] of outcome.texts ?? []) texts.set(physicalOf(path), text);

    if (outcome.failure !== undefined) {
      io.err(`relocate: ${step.name}: ${outcome.failure}\n`);
      failed.add(step);
    }
  }

  for (const line of [...left, ...leftovers(move, io.env, texts)]) io.out(`${line}\n`);
  return failed.size > 0 ? 1 : 0;
}

function missingParents(path: string): string[] {
  const absent: string[] = [];
  for (let at = path; !present(at) && dirname(at) !== at; at = dirname(at)) absent.push(at);
  return absent;
}

function rename(move: Move, renameFolder: (from: string, to: string) => void): void {
  const record = join(move.plans, RELOCATIONS);
  const before = present(record) ? readFileSync(record) : undefined;
  writePending(move.plans, move.spellings, move.to.physical);

  const parent = dirname(move.to.given);
  const made = missingParents(parent);
  try {
    planRelinks(move.from.physical, move.relinks);
    mkdirSync(parent, { recursive: true });
    renameFolder(move.from.physical, move.to.physical);
  } catch (error) {
    rmSync(join(move.from.physical, RELINKS), { force: true });

    if (before === undefined) rmSync(record, { force: true });
    else replaceDurably(record, before);

    for (const folder of made)
      try {
        rmdirSync(folder);
      } catch {}

    refuse(`cannot move ${move.from.given}: ${message(error)}`);
  }
}

function settle(move: Move, io: Io): number {
  try {
    settleRelocation(move.plans, move.to.physical, Date.now());
    return 0;
  } catch (error) {
    io.err(`relocate: settle: ${message(error)}\n`);
    return 1;
  }
}

function secondRun(from: Spot, to: Spot, plans: string): Relocation[] | undefined {
  const rows = readRelocations(plans).filter((row) => row.target === to.physical);
  if (!rows.some((row) => row.source === from.given)) return undefined;

  const moved = !existsSync(from.given) || physicalOf(from.given) === to.physical;
  return moved ? rows : undefined;
}

function thisMove(rows: readonly Relocation[]): string[] {
  const pending = rows.filter((row) => row.at === null);
  if (pending.length > 0) return pending.map((row) => row.source);

  const newest = Math.max(...rows.map((row) => row.at ?? 0));
  return rows.filter((row) => row.at === newest).map((row) => row.source);
}

async function decide(run: Run, io: Io): Promise<Decision> {
  const { from, to, plans } = run;
  const rows = secondRun(from, to, plans);
  if (rows !== undefined && (await mainCheckout(to.physical, io)) === undefined)
    return { kind: "again", rows };

  if (!present(from.given)) refuse(`${from.given} does not exist`);

  const unfinished = readRelocations(plans).find(
    (row) => row.at === null && (row.target === from.physical || row.target === from.given),
  );

  if (unfinished !== undefined)
    refuse(
      `a move into ${from.given} is unfinished, run renga relocate ${unfinished.source} ${from.given} first`,
    );

  return { kind: "first", worktrees: await checkFirstRun(run, io) };
}

async function recordedCheckout(from: Spot, plans: string, io: Io) {
  const known = recordedFacts(plans);
  const answer = await resolvedProject(from.physical, plans, io);
  const project = answer?.project;
  const recorded = project === undefined ? undefined : known?.checkouts[project]?.path;
  return { known, answer, project, recorded };
}

async function firstMove(run: Run, worktrees: readonly string[], io: Io): Promise<Move> {
  const { from, to, plans, dryRun } = run;
  if (within(physicalOf(io.cwd), from)) refuse(`run renga relocate from outside ${from.given}`);

  const current = await linkedWorktrees(from.physical, io);
  if (current.join("\0") !== worktrees.join("\0"))
    refuse(`the linked worktrees of ${from.given} changed while it waited, run it again`);

  await noLiveProcess([from.physical, ...worktrees.map(physicalWorktree)], io);

  const { known, answer, project, recorded } = await recordedCheckout(from, plans, io);
  if (recorded !== undefined && unwritable(recorded) && physicalOf(recorded) === from.physical)
    refuse(`machine facts record ${from.given} at a path with a tab or a newline`);

  const repairable = worktrees.filter((path) => present(join(path, ".git")));
  const links = agentLinks(io.env).filter((link) => within(link.leads, from));
  const install = runsFrom(links, from);
  if (install) needsOperator(run, io);

  const spellings = spellingsOf(from, recorded);
  const folds = foldsCase(to.physical);
  const { placeOf } = placesOf({ from, to, spellings, folds });
  const relinks = links.flatMap(({ path, text, leads }) => {
    const target = placeOf(leads);
    return target === undefined || target === text ? [] : [{ path, text, target }];
  });

  if (relinks.some((link) => [link.path, link.text, link.target].some(unwritable)))
    refuse(`a link in ${environment(io.env).agents} holds a tab or a newline`);

  if (relinks.length > 0) writableStore(io.env);

  const move: Move = {
    plans,
    from,
    to,
    spellings,
    formerly: [from.physical],
    names: [basename(from.physical)],
    project,
    origin: await origin(from.physical, io),
    worktrees: () => repairable,
    linked: () => worktrees,
    relinks,
    install,
    facts: known,
    folds,
    dryRun,
    moved: false,
    write: run.deps.writeTarget ?? writeTarget,
  };

  const unmovable = checkHostFiles(hostFiles(io.env), placesOf(move));
  if (unmovable !== undefined) refuse(unmovable);

  if (answer !== undefined && answer.step !== "pin")
    await pinProject(from.physical, answer.project, dryRun, io);

  return move;
}

async function secondMove(run: Run, rows: readonly Relocation[], io: Io): Promise<Move> {
  const { from, to, plans, dryRun } = run;
  const sources = thisMove(rows);
  const answer = await resolvedProject(to.physical, plans, io);
  const spellings = [...new Set([...sources, from.given])];
  const folds = foldsCase(to.physical);

  const relinks = plannedRelinks(to.physical);
  const planned = relinks.some(
    (link) => basename(link.path) === "playbook" && existsSync(link.target),
  );

  const install = planned ? rengaCheckout(to.physical) : runsFrom(agentLinks(io.env), to);
  if (install) needsOperator(run, io);

  return {
    plans,
    from,
    to,
    spellings,
    formerly: sources
      .slice(0, 1)
      .filter((source) => !present(source) || physicalOf(source) === to.physical),
    names: sources.slice(0, 1).map((path) => basename(path)),
    project: answer?.step === "pin" ? answer.project : undefined,
    origin: await origin(to.physical, io),
    worktrees: () => registeredWorktrees(to.physical, sources),
    linked: () => registeredPlaces(to.physical, sources),
    relinks,
    install,
    facts: recordedFacts(plans),
    folds,
    dryRun,
    moved: true,
    write: run.deps.writeTarget ?? writeTarget,
  };
}

async function relocation(run: Run, decision: Decision, io: Io): Promise<number> {
  const prepared =
    decision.kind === "first"
      ? await firstMove(run, decision.worktrees, io)
      : await secondMove(run, decision.rows, io);

  const renaming = decision.kind === "first" && !run.dryRun;
  if (renaming) rename(prepared, run.deps.rename ?? renameSync);

  const move = renaming ? { ...prepared, moved: true } : prepared;
  const settled = run.dryRun ? 0 : settle(move, io);

  io.out(`moved ${move.from.given} to ${move.to.given}\n`);
  return Math.max(settled, await runSteps(move, io, settled === 0));
}

function parsed(
  args: readonly string[],
): { paths: readonly [string, string]; dryRun: boolean } | undefined {
  const paths = args.filter((arg) => arg !== "--dry-run");
  const dryRun = paths.length < args.length;
  if (paths.length !== 2 || args.length - paths.length > 1) return undefined;
  if (paths.some((path) => path === "" || path.startsWith("-"))) return undefined;

  return { paths: [paths[0]!, paths[1]!], dryRun };
}

function spotted(
  paths: readonly [string, string],
  plans: string,
  dryRun: boolean,
  deps: RelocateDeps,
  io: Io,
): Run {
  const from = source(paths[0], io);
  const to = target(paths[1], io);
  const spelled = [from.given, from.physical, to.given, to.physical];
  if (spelled.some(unwritable)) refuse("a path holds a tab or a newline");

  return { paths, from, to, plans, dryRun, deps };
}

export async function relocateVerb(
  args: readonly string[],
  usage: string,
  io: Io,
  deps: RelocateDeps = { lockWait: LOCK_WAIT },
): Promise<number> {
  const given = parsed(args);
  if (given === undefined) {
    io.err(`usage: ${usage}\n`);
    return 2;
  }

  try {
    const plans = plansDir(io.env);
    if (!existsSync(plans)) refuse(`no plans directory at ${plans}`);

    const run = spotted(given.paths, plans, given.dryRun, deps, io);
    const decision = await decide(run, io);
    if (run.dryRun) return await relocation(run, decision, io);

    return await locked(run, io);
  } catch (error) {
    io.err(`relocate: ${message(error)}\n`);
    return 1;
  }
}
