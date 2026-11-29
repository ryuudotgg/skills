import { accessSync, constants, lstatSync, readdirSync, renameSync, rmdirSync } from "node:fs";
import { basename, join } from "node:path";
import { isDirectory, isFile, sameEntry } from "../io.ts";
import { asciiLower } from "../project.ts";
import { encodedName, recordedCwd } from "../sessions/claude.ts";
import type { Notes } from "../sessions/jsonl.ts";

export type Carrying = {
  readonly projects: string;
  readonly formerly: readonly string[];
  readonly recorded: readonly string[];
  readonly to: string;
  readonly worktrees: readonly string[];
  readonly sourceFolds: boolean;
  readonly targetFolds: boolean;
};

export type Carry = { readonly folder: string; readonly target: string };

export type Left = { readonly folder: string; readonly why: string };

export type CarryPlan = {
  readonly carries: readonly Carry[];
  readonly left: readonly Left[];
  readonly blocked: readonly Left[];
};

export type Carried = { readonly lines: readonly string[]; readonly failure?: string };

type Verdict =
  | { readonly kind: "carry"; readonly target: string }
  | { readonly kind: "left"; readonly why: string }
  | { readonly kind: "pass" };

type Evidence = { readonly cwds: readonly string[] } | { readonly unread: string };

const PASS: Verdict = { kind: "pass" };

const SYMLINK: Verdict = { kind: "left", why: "it is a symlink" };

function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function samePlace(one: string, other: string): boolean {
  return one === other || sameEntry(one, other);
}

function holdsFile(path: string): boolean {
  if (!lstatSync(path).isDirectory()) return true;

  return readdirSync(path, { withFileTypes: true }).some(
    (entry) => !entry.isDirectory() || holdsFile(join(path, entry.name)),
  );
}

function occupied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOTEMPTY" || code === "EEXIST";
}

function cleared(path: string): boolean {
  if (!lstatSync(path).isDirectory()) return false;

  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (!entry.isDirectory() || !cleared(join(path, entry.name))) return false;

  try {
    rmdirSync(path);
    return true;
  } catch (error) {
    if (occupied(error)) return false;
    throw error;
  }
}

function evidenceOf(folder: string): Evidence {
  const cwds = new Set<string>();
  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith(".jsonl")) continue;

    const path = join(folder, name);
    if (!isFile(path)) {
      if (isDirectory(path)) continue;
      return { unread: path };
    }

    const notes: Notes = [];
    const cwd = recordedCwd(path, notes);
    if (notes.length > 0) return { unread: path };
    if (cwd !== null) cwds.add(cwd);
  }

  return { cwds: [...cwds] };
}

function fold(folds: boolean): (path: string) => string {
  return folds ? asciiLower : (path) => path;
}

function placeUnder(carrying: Carrying, cwd: string): string | undefined {
  const spelled = fold(carrying.sourceFolds);
  const spellings = [...carrying.formerly, ...carrying.recorded].sort(
    (a, b) => b.length - a.length,
  );

  const spelling = spellings.find(
    (path) => spelled(cwd) === spelled(path) || spelled(cwd).startsWith(`${spelled(path)}/`),
  );

  return spelling === undefined ? undefined : carrying.to + cwd.slice(spelling.length);
}

function sorted(carrying: Carrying, cwds: readonly string[]) {
  const ours: string[] = [];
  const others: string[] = [];
  for (const cwd of cwds) {
    const place = placeUnder(carrying, cwd);
    if (place === undefined) others.push(cwd);
    else ours.push(place);
  }

  return { ours, others };
}

function judge(carrying: Carrying, name: string): Verdict {
  const spelled = fold(carrying.sourceFolds);
  const own = carrying.formerly.map((path) => spelled(encodedName(path)));
  const named = spelled(name);
  if (!own.some((each) => named === each || named.startsWith(`${each}-`))) return PASS;

  const path = join(carrying.projects, name);
  const link = lstatSync(path).isSymbolicLink();
  if (!isDirectory(path)) return link ? SYMLINK : PASS;

  const evidence = evidenceOf(path);
  if ("unread" in evidence) return { kind: "left", why: `cannot read ${evidence.unread}` };

  const { ours, others } = sorted(carrying, evidence.cwds);
  if (ours.length === 0 && others.length > 0) return PASS;
  if (link) return SYMLINK;
  if (others.length > 0)
    return { kind: "left", why: `it also holds transcripts recorded at ${others[0]}` };

  if (ours.length === 0) {
    const worktree = carrying.worktrees.some((each) => spelled(encodedName(each)) === named);
    if (worktree) return PASS;
    if (!own.includes(named))
      return { kind: "left", why: "no transcript in it records a directory" };
  }

  const targets = [...new Set((ours.length > 0 ? ours : [carrying.to]).map(encodedName))];
  if (targets.length > 1)
    return { kind: "left", why: `its transcripts would go to ${targets.join(" and ")}` };

  return targets[0] === name ? PASS : { kind: "carry", target: targets[0]! };
}

function folderNames(projects: string): string[] {
  try {
    return readdirSync(projects).sort();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

function clashes(carrying: Carrying, carries: readonly Carry[]): Left[] {
  const spelled = fold(carrying.targetFolds);
  return carries.flatMap((carry) => {
    const other = carries.find(
      (each) =>
        each !== carry && spelled(basename(each.target)) === spelled(basename(carry.target)),
    );

    return other === undefined
      ? []
      : [{ folder: carry.folder, why: `${other.folder} goes to ${carry.target} too` }];
  });
}

function taken(carry: Carry, standing: readonly Carry[]): boolean {
  const { folder, target } = carry;
  if (standing.some((each) => samePlace(each.folder, target))) return false;
  return present(target) && !sameEntry(target, folder) && holdsFile(target);
}

function ordered(standing: readonly Carry[]): { carries: Carry[]; stuck: Carry[] } {
  const carries: Carry[] = [];

  let waiting = [...standing];
  for (;;) {
    const ready = waiting.filter(
      (carry) => !waiting.some((each) => each !== carry && samePlace(each.folder, carry.target)),
    );

    if (ready.length === 0) return { carries, stuck: waiting };

    carries.push(...ready);
    waiting = waiting.filter((carry) => !ready.includes(carry));
  }
}

export function carryPlan(carrying: Carrying): CarryPlan {
  const carries: Carry[] = [];
  const left: Left[] = [];
  for (const name of folderNames(carrying.projects)) {
    const verdict = judge(carrying, name);
    const path = join(carrying.projects, name);
    if (verdict.kind === "carry")
      carries.push({ folder: path, target: join(carrying.projects, verdict.target) });

    if (verdict.kind === "left") left.push({ folder: path, why: verdict.why });
  }

  const blocked = clashes(carrying, carries);

  let standing = carries.filter((carry) => !blocked.some((each) => each.folder === carry.folder));
  for (;;) {
    const kept = standing.filter((carry) => !taken(carry, standing));
    for (const carry of standing)
      if (!kept.includes(carry))
        blocked.push({ folder: carry.folder, why: `${carry.target} is taken` });

    if (kept.length === standing.length) break;

    standing = kept;
  }

  const { carries: order, stuck } = ordered(standing);
  for (const carry of stuck)
    blocked.push({ folder: carry.folder, why: `no order frees ${carry.target}` });

  const targeted = ({ folder }: Left) => order.some(({ target }) => samePlace(target, folder));
  return { carries: order, left: left.filter((each) => !targeted(each)), blocked };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkClearable(path: string): void {
  const entries = readdirSync(path, { withFileTypes: true });
  if (entries.length > 0) accessSync(path, constants.W_OK | constants.X_OK);
  for (const entry of entries) checkClearable(join(path, entry.name));
}

function clearable(path: string): boolean {
  if (holdsFile(path)) return false;
  checkClearable(path);
  return true;
}

function moved(folder: string, target: string, free: boolean, dryRun: boolean): boolean {
  try {
    if (!free && !(dryRun ? clearable(target) : cleared(target))) return false;
    if (!dryRun) renameSync(folder, target);
    return true;
  } catch (error) {
    if (occupied(error)) return false;
    throw error;
  }
}

export function leftLines(plan: CarryPlan): string[] {
  return [...plan.blocked, ...plan.left].map(({ folder, why }) => `left ${folder}: ${why}`);
}

export function carryFolders(plan: CarryPlan, dryRun: boolean): Carried {
  const lines: string[] = [];
  const left = leftLines(plan);

  const kept = plan.blocked.map(({ folder }) => folder);
  const vacated: string[] = [];
  for (const { folder, target } of plan.carries) {
    if (kept.some((each) => samePlace(each, target))) {
      kept.push(folder);
      left.unshift(`left ${folder}: ${target} is taken`);
      continue;
    }

    const free =
      vacated.some((each) => samePlace(each, target)) ||
      !present(target) ||
      sameEntry(target, folder);

    let carried: boolean;
    try {
      carried = moved(folder, target, free, dryRun);
    } catch (error) {
      return { lines: [...lines, ...left], failure: `cannot carry ${folder}: ${message(error)}` };
    }

    if (!carried) {
      kept.push(folder);
      left.unshift(`left ${folder}: ${target} is taken`);
      continue;
    }

    vacated.push(folder);
    lines.push(`carried ${folder} to ${target}`);
  }

  return { lines: [...lines, ...left] };
}
