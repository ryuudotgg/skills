import type { Database } from "bun:sqlite";
import { lstatSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { processIo, type Io } from "../io.ts";
import { FOLDER_MAP, folderName, localPath, projectFolders, projectKey } from "./folders.ts";
import { plansDir, replaceDurably, syncDirectory } from "./index-tsv.ts";
import { openReadOnly, openStore } from "./store.ts";

function checkNames(
  db: Database,
  root: string,
  entries: readonly string[],
  project: string,
  target: string,
): void {
  const destination = target.toLowerCase();

  if (
    lstatSync(join(root, target), { throwIfNoEntry: false }) ||
    entries.some((name) => name.toLowerCase() === destination)
  )
    throw new Error(`${join(root, target)} already exists`);

  if (target === project) return;

  const source = project.toLowerCase();
  const checkSource = (name: string) => {
    if (name !== project && name.toLowerCase() === source)
      throw new Error(`renaming ${project} would hide ${name}, which differs only by case`);
  };

  for (const name of entries) checkSource(name);

  const histories = db.query<{ project: string }, []>(
    `SELECT DISTINCT project FROM events
     UNION ALL SELECT substr(path, 1, instr(path, '/') - 1) AS project
     FROM views WHERE path LIKE '%/index.tsv'`,
  );

  for (const { project: name } of histories.all()) {
    checkSource(name);
    if (name.toLowerCase() === destination) throw new Error(`${target} already has a history`);
  }
}

function move(db: Database, root: string, from: string, to: string, dryRun: boolean): string {
  const folders = projectFolders(root);
  const project = projectKey(root, from);
  const current = folders.get(project) ?? project;
  const source = localPath(root, project);
  const entries = readdirSync(root);
  if (!entries.includes(current) || !lstatSync(source).isDirectory())
    throw new Error(`no project directory at ${source}`);

  const view = db.query("SELECT pending FROM views WHERE path = ?").get(`${project}/index.tsv`) as {
    pending: number;
  } | null;

  if (
    !view ||
    view.pending ||
    !lstatSync(join(source, "index.tsv"), { throwIfNoEntry: false })?.isFile()
  )
    throw new Error(`${project} needs a recorded index with no pending writes`);

  if (current !== project && lstatSync(join(root, project), { throwIfNoEntry: false }))
    throw new Error(
      `move the extra ${join(root, project)} aside and reconcile its files with ${source} before renaming`,
    );

  if (to !== project && projectKey(root, to) !== to)
    throw new Error(`${to} is already a project name`);

  if (current.toLowerCase() === to.toLowerCase()) throw new Error("choose a different folder name");

  checkNames(db, root, entries, project, to);
  const target = join(root, to);
  if (dryRun) return `would move ${source} to ${target} (history ${project})`;

  const file = join(root, FOLDER_MAP);
  const save = (value: string | string[]) => {
    const rows = new Map<string, string | string[]>(folders);
    if (value === project) rows.delete(project);
    else rows.set(project, value);

    replaceDurably(file, JSON.stringify(Object.fromEntries(rows), null, 2) + "\n", { mode: 0o600 });
  };

  // The two names let readers recover on either side of the atomic directory rename.
  save([current, to]);

  try {
    renameSync(source, target);
  } catch (error) {
    save(current);
    throw error;
  }

  try {
    syncDirectory(root);
    save(to);
  } catch (error) {
    throw new Error(
      `moved to ${target} but could not finalize ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return `moved ${source} to ${target} (history ${project})`;
}

export async function renameVerb(
  args: readonly string[],
  usage: string,
  io: Io = processIo(),
): Promise<number> {
  const [from, to, flag] = args;
  if (
    !folderName(from) ||
    !folderName(to) ||
    args.length > 3 ||
    (flag !== undefined && flag !== "--dry-run")
  ) {
    io.err(`usage: ${usage}\n`);
    return 2;
  }

  const root = plansDir(io.env);
  const path = join(root, "plans.db");
  const dryRun = flag === "--dry-run";
  try {
    const db = dryRun ? openReadOnly(path) : openStore(path, { drain: false }).db;
    try {
      const run = db.transaction(() => move(db, root, from, to, dryRun));
      io.out(`${dryRun ? run.deferred() : run.immediate()}\n`);
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    io.err(`rename: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
