import { lstatSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const FOLDER_MAP = ".project-folders.json";

export function folderName(name: unknown): name is string {
  if (typeof name !== "string" || !name || name.startsWith(".") || name.startsWith("-"))
    return false;

  const lower = name.toLowerCase();
  return (
    !lower.startsWith("plans.db") &&
    !lower.startsWith("sessions-scan.db") &&
    !lower.endsWith(".lock") &&
    !["log.tsv", "index.tsv", "done", "relocations.tsv"].includes(lower) &&
    !/[/\\\p{Cc}]/u.test(name) &&
    name.trim() === name
  );
}

function currentFolder(root: string, value: unknown): string | undefined {
  if (folderName(value)) return value;

  if (Array.isArray(value) && value.length === 2 && value.every(folderName)) {
    const present = value.filter((name) => lstatSync(join(root, name), { throwIfNoEntry: false }));
    return present.length === 1 ? present[0] : undefined;
  }

  throw new Error(`cannot determine the current project folder in ${join(root, FOLDER_MAP)}`);
}

type Folders = ReadonlyMap<string, string>;
const empty: Folders = new Map();
let cached:
  | { path: string; ino: number; ctime: number; size: number; folders: Folders }
  | undefined;

export function projectFolders(root: string): Folders {
  return readFolders(root, true);
}

function readFolders(root: string, retry: boolean): Folders {
  const path = join(root, FOLDER_MAP);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return empty;
  if (!stat.isFile()) throw new Error(`${path} must be a regular file`);

  if (
    cached?.path === path &&
    cached.ino === stat.ino &&
    cached.ctime === stat.ctimeMs &&
    cached.size === stat.size
  )
    return cached.folders;

  const data: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`invalid ${path}`);

  const result = new Map<string, string>();
  const names = new Set<string>();

  let moving = false;
  for (const [project, value] of Object.entries(data)) {
    if (Array.isArray(value)) moving = true;
    const folder = currentFolder(root, value);
    if (folder === undefined) {
      if (retry) return readFolders(root, false);
      throw new Error(`cannot determine the current project folder in ${path}`);
    }

    if (!folderName(project)) throw new Error(`invalid project in ${path}`);
    if (folder === project) continue;

    for (const name of [project, folder]) {
      const folded = name.toLowerCase();
      if (names.has(folded)) throw new Error(`ambiguous project folder ${name} in ${path}`);
      names.add(folded);
    }

    result.set(project, folder);
  }

  if (!moving)
    cached = { path, ino: stat.ino, ctime: stat.ctimeMs, size: stat.size, folders: result };

  return result;
}

function keyFor(folders: Folders, name: string): string {
  for (const [key, folder] of folders)
    if (folder.toLowerCase() === name.toLowerCase() || key.toLowerCase() === name.toLowerCase())
      return key;

  return name;
}

export function projectKey(root: string, name: string): string {
  return keyFor(projectFolders(root), name);
}

export function listedProject(root: string, name: string): string[] {
  const folders = projectFolders(root);
  const key = keyFor(folders, name);
  return (folders.get(key) ?? key) === name ? [key] : [];
}

export function localPath(root: string, stored: string, ...parts: string[]): string {
  const [project = "", ...tail] = stored.split(sep);
  const folders = projectFolders(root);
  const key = keyFor(folders, project);
  const folder = folders.get(key);
  if (key !== project)
    throw new Error(
      `project ${project} conflicts with local folder ${folder} for ${key}, run renga plans rename ${key} <unused-folder>`,
    );

  if (folder) {
    const target = lstatSync(join(root, folder), { throwIfNoEntry: false });
    if (!target && lstatSync(join(root, project), { throwIfNoEntry: false }))
      throw new Error(
        `${folder} is missing but ${project} exists under ${root}, restore ${folder} before continuing`,
      );

    if (target && !target.isDirectory())
      throw new Error(`${join(root, folder)} must be a project directory`);
  }

  return join(root, folder ?? project, ...tail, ...parts);
}

export function storedPath(root: string, absolute: string): string {
  const path = relative(root, absolute);
  const [first = "", ...tail] = path.split(sep);
  const [project] = listedProject(root, first);
  if (project === undefined)
    throw new Error(
      `${absolute} is outside the mapped folder ${localPath(root, projectKey(root, first))}`,
    );

  return [project, ...tail].join(sep);
}
