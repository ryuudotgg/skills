import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { skillTextVerdict } from "../delivery.ts";
import { isFile } from "../io.ts";
import type { Context } from "../registry.ts";
import { shellQuote } from "../shell.ts";

export type TextFile = { path: string; blob: string; body: Buffer };

type Ran = { skills: string[]; ran: TextFile[]; bytes: number };

export type Side = Ran & { text: TextFile[] } & (
    | { kind: "tree"; label: "tree" }
    | { kind: "ref"; label: string; commit: string }
  );

export type Pairing = { rule: Buffer; sides: readonly [Side, Side] };

export type PairedTrial = { rule: Buffer; side: Side };

export type Linked = { skills: string; agents: string; names: readonly string[]; cli: string[] };

const cliEntry = "playbook/bin/renga";

function repositoryFree(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const selectors = Bun.spawnSync(["git", "rev-parse", "--local-env-vars"], {
    env,
    stderr: "ignore",
  });

  const clean = { ...env };
  for (const name of selectors.stdout.toString().split("\n")) if (name) delete clean[name];
  return clean;
}

function git(repo: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: Buffer) {
  const result = Bun.spawnSync(["git", "--no-replace-objects", "-C", repo, ...args], {
    env,
    stdin: input,
    stderr: "ignore",
  });

  return result.exitCode === 0 ? result.stdout : null;
}

function blobId(format: "sha1" | "sha256", body: Buffer): string {
  return new Bun.CryptoHasher(format).update(`blob ${body.length}\0`).update(body).digest("hex");
}

type Found = { files: { path: string; source: string }[]; symlinks: string[] };

function markdownUnder(directory: string, prefix: string, found: Found): void {
  for (const name of readdirSync(directory).sort()) {
    const source = join(directory, name);
    const path = `${prefix}/${name}`;
    const stat = lstatSync(source);
    if (stat.isSymbolicLink()) found.symlinks.push(path);
    else if (stat.isDirectory()) markdownUnder(source, path, found);
    else if (stat.isFile() && name.endsWith(".md")) found.files.push({ path, source });
  }
}

function symlinked(path: string): string {
  return `a paired run takes no symlink under skills or agents: ${path}`;
}

function treeText(ctx: Context, format: "sha1" | "sha256"): TextFile[] | string {
  const found: Found = { files: [], symlinks: [] };
  markdownUnder(ctx.root, "skills", found);

  const agents = lstatSync(join(ctx.repo, "agents"), { throwIfNoEntry: false });
  if (agents?.isSymbolicLink()) found.symlinks.push("agents");
  else if (agents?.isDirectory()) markdownUnder(join(ctx.repo, "agents"), "agents", found);

  if (found.symlinks.length) return symlinked(found.symlinks[0]!);

  return found.files.map(({ path, source }) => {
    const body = readFileSync(source);
    return { path, blob: blobId(format, body), body };
  });
}

function refText(repo: string, env: NodeJS.ProcessEnv, commit: string): TextFile[] | string {
  const listing = git(repo, env, ["ls-tree", "-r", "-z", commit, "--", "skills", "agents"]);
  if (!listing) throw new Error(`git ls-tree ${commit} failed in ${repo}`);

  const entries: { blob: string; path: string }[] = [];
  for (const entry of listing.toString().split("\0")) {
    const match = /^(\d+) blob (\w+)\t(.+)$/su.exec(entry);
    if (match?.[1] === "120000") return symlinked(match[3]!);
    if ((match?.[1] === "100644" || match?.[1] === "100755") && match[3]!.endsWith(".md"))
      entries.push({ blob: match[2]!, path: match[3]! });
  }

  if (!entries.length) return [];

  const batch = git(
    repo,
    env,
    ["cat-file", "--batch"],
    Buffer.from(entries.map(({ blob }) => `${blob}\n`).join("")),
  );

  if (!batch) throw new Error(`git cat-file ${commit} failed in ${repo}`);

  let offset = 0;
  return entries.map(({ blob, path }) => {
    const header = batch.indexOf(0x0a, offset);
    const match = /^(\w+) blob (\d+)$/u.exec(batch.toString("utf8", offset, header));
    const size = Number(match?.[2]);
    const end = header + 1 + size;
    if (match?.[1] !== blob || batch[end] !== 0x0a)
      throw new Error(`git cat-file ${commit} returned no blob ${blob} for ${path}`);

    offset = end + 1;
    return { path, blob, body: batch.subarray(header + 1, end) };
  });
}

function ran(text: readonly TextFile[], extensions: readonly string[], agents: boolean): Ran {
  const skills = text
    .map(({ path, body }) => ({ name: /^skills\/([^/.][^/]*)\/SKILL\.md$/u.exec(path)?.[1], body }))
    .filter(
      (entry): entry is { name: string; body: Buffer } =>
        entry.name !== undefined &&
        (skillTextVerdict(entry.body.toString("utf8")) === "not-extension" ||
          extensions.includes(entry.name)),
    )
    .map(({ name }) => name);

  const files = text
    .filter(
      ({ path }) =>
        (agents && /^agents\/[^/.][^/]*\.md$/u.test(path)) ||
        skills.some((name) => path.startsWith(`skills/${name}/`)),
    )
    .toSorted((left, right) => (left.path < right.path ? -1 : 1));

  const bytes = files.reduce((total, { body }) => total + body.length, 0);
  return { skills, ran: files, bytes };
}

function readRegular(path: string): Buffer | null {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }

  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function readPairing(
  ctx: Context,
  extensions: readonly string[],
  against: string,
  path: string,
  agents: boolean,
): Pairing | string {
  const rule = isFile(path) ? readRegular(path) : null;
  if (!rule) return `unreadable rule file: ${path}`;
  if (!rule.toString("utf8").trim()) return `empty rule file: ${path}`;

  const env = repositoryFree(process.env);
  const resolved = git(ctx.repo, env, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${against}^{commit}`,
  ]);

  if (!resolved) return `not a commit: ${against}`;

  const commit = resolved.toString().trim();
  const format = git(ctx.repo, env, ["rev-parse", "--show-object-format"])?.toString().trim();
  if (format !== "sha1" && format !== "sha256")
    throw new Error(`unknown object format in ${ctx.repo}: ${format}`);

  const tree = treeText(ctx, format);
  if (typeof tree === "string") return tree;

  const ref = refText(ctx.repo, env, commit);
  if (typeof ref === "string") return ref;

  return {
    rule,
    sides: [
      { kind: "tree", label: "tree", text: tree, ...ran(tree, extensions, agents) },
      { kind: "ref", label: against, commit, text: ref, ...ran(ref, extensions, agents) },
    ],
  };
}

// Bun resolves a symlinked module from its real path, so a reviewer.ts linked here still finds the repo it imports from.
function listing(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      ["EACCES", "EPERM"].includes(String(error.code))
    )
      return [];

    throw error;
  }
}

function linkTree(
  source: string,
  target: string,
  markdown: boolean,
  skipped: readonly string[] = [],
): void {
  const names = listing(source);
  if (markdown || !names.length) mkdirSync(target, { recursive: true });

  for (const name of names) {
    if (name === ".git" || skipped.includes(name)) continue;

    const from = join(source, name);
    const stat = lstatSync(from, { throwIfNoEntry: false });
    if (!stat) continue;

    if (stat.isDirectory() && (name !== "node_modules" || !markdown)) {
      linkTree(from, join(target, name), markdown);
      continue;
    }

    if (!markdown && name.endsWith(".md")) continue;

    mkdirSync(target, { recursive: true });

    if (!stat.isDirectory()) {
      symlinkSync(stat.isFile() ? realpathSync(from) : from, join(target, name));
      continue;
    }

    mkdirSync(join(target, name));

    for (const entry of listing(from))
      if (entry !== ".git") symlinkSync(join(from, entry), join(target, name, entry));
  }
}

function placeText(text: string, path: string, body: Buffer): void {
  let directory = text;
  for (const part of path.split("/").slice(0, -1)) {
    directory = join(directory, part);
    if (lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) continue;

    rmSync(directory, { force: true });
    mkdirSync(directory);
  }

  const file = join(text, path);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile())
    rmSync(file, { recursive: true, force: true });

  writeFileSync(file, body, { flag: "wx" });
}

export function exportText(ctx: Context, side: Side, out: string): Linked {
  const text = join(out, "text");
  const skills = join(text, "skills");
  const agents = join(text, "agents");
  linkTree(ctx.repo, text, true, ["skills", "agents"]);
  linkTree(ctx.root, skills, false);

  if (lstatSync(join(ctx.repo, "agents"), { throwIfNoEntry: false })?.isDirectory())
    linkTree(join(ctx.repo, "agents"), agents, false);

  for (const { path, body } of side.text) placeText(text, path, body);

  const bin = join(skills, cliEntry);
  if (lstatSync(bin, { throwIfNoEntry: false })) {
    const cli = shellQuote(realpathSync(bin));
    unlinkSync(bin);
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "\${1-}" = --root ]; then exec ${cli} "$@"; fi\nexec ${cli} --root ${shellQuote(skills)} "$@"\n`,
      { mode: 0o755 },
    );
  }

  writeFileSync(
    join(out, "text.txt"),
    side.ran.map(({ blob, path }) => `${blob} ${path}\n`).join(""),
  );

  if (side.kind === "ref") writeFileSync(join(out, "against.txt"), `${side.commit}\n`);

  return { skills, agents, names: side.skills, cli: [ctx.bin, "--root", skills] };
}
