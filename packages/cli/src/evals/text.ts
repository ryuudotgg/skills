import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { skillTextVerdict } from "../delivery.ts";
import { isFile } from "../io.ts";
import type { Context } from "../registry.ts";
import { shellQuote } from "../shell.ts";

export type TextFile = { path: string; blob: string; body: Buffer };

type Ran = { skills: string[]; ran: TextFile[]; bytes: number };

export type Side = Ran &
  ({ kind: "tree"; label: "tree" } | { kind: "ref"; label: string; commit: string });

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

export function readPairing(
  ctx: Context,
  extensions: readonly string[],
  against: string,
  path: string,
  agents: boolean,
): Pairing | string {
  if (!isFile(path)) return `unreadable rule file: ${path}`;

  let rule: Buffer;
  try {
    rule = readFileSync(path);
  } catch {
    return `unreadable rule file: ${path}`;
  }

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
      { kind: "tree", label: "tree", ...ran(tree, extensions, agents) },
      { kind: "ref", label: against, commit, ...ran(ref, extensions, agents) },
    ],
  };
}

// Bun resolves a symlinked module from its real path, so a reviewer.ts linked here still finds the repo it imports from.
function linkOther(source: string, target: string): void {
  mkdirSync(target, { recursive: true });

  for (const name of readdirSync(source)) {
    const from = join(source, name);
    if (lstatSync(from).isDirectory()) linkOther(from, join(target, name));
    else if (!name.endsWith(".md") && isFile(from))
      symlinkSync(realpathSync(from), join(target, name));
  }
}

export function exportText(ctx: Context, side: Side, out: string): Linked {
  const text = join(out, "text");
  const skills = join(text, "skills");
  const agents = join(text, "agents");
  mkdirSync(agents, { recursive: true });

  for (const name of side.skills)
    if (lstatSync(join(ctx.root, name), { throwIfNoEntry: false })?.isDirectory())
      linkOther(join(ctx.root, name), join(skills, name));

  for (const { path, body } of side.ran) {
    mkdirSync(dirname(join(text, path)), { recursive: true });
    writeFileSync(join(text, path), body, { flag: "wx" });
  }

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
