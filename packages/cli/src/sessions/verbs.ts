import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  AD_HOC_ID,
  DAY_MS,
  isSessionPolicy,
  parseTime,
  POLICY_EVENT,
  policyAllows,
  SESSION_POLICIES,
  type SessionPolicy,
} from "@renga/core";
import type { Io } from "../io.ts";
import { withLock } from "../lock.ts";
import { openPlansStore } from "../plans/commit.ts";
import { listedProject } from "../plans/folders.ts";
import { Refusal } from "../plans/import.ts";
import { plansDir } from "../plans/index-tsv.ts";
import { readStore } from "../plans/projection.ts";
import { appendEvent, write, type Store } from "../plans/store.ts";
import { passOver } from "./chunks.ts";
import { lineText, sessionLines } from "./ledger.ts";
import { localLinks, projectPolicies } from "./policy.ts";
import { restoreAll, type Filter as RestoreFilter } from "./restore.ts";
import { scanSessions } from "./scan.ts";
import { showSession } from "./show.ts";
import { hostDirs } from "./transcripts.ts";

const POLICY_WAIT = 45_000;

function usageError(io: Io, usage: string): number {
  io.err(`usage: ${usage}\n`);
  return 2;
}

export async function scanVerb(args: readonly string[], usage: string, io: Io): Promise<number> {
  if (args.length) return usageError(io, usage);

  try {
    const { scanned, changed } = await scanSessions(plansDir(io.env), hostDirs(io.env));
    io.out(`scanned ${scanned} transcripts, ${changed} changed\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    io.err(`sessions scan: ${error.message}\n`);
    return 1;
  }
}

type Filter = { project?: string; plan?: { project: string; id: string } };

function filterFrom(args: readonly string[]): Filter | undefined {
  const filter: Filter = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--plan") {
      const match = /^([^/\s]+)\/(\d{3})$/.exec(args[++index] ?? "");
      if (!match || filter.plan) return undefined;

      filter.plan = { project: match[1]!, id: match[2]! };
      continue;
    }

    if (arg.startsWith("--") || filter.project !== undefined) return undefined;

    filter.project = arg;
  }

  return filter;
}

export async function listVerb(args: readonly string[], usage: string, io: Io): Promise<number> {
  const filter = filterFrom(args);
  if (!filter) return usageError(io, usage);

  const root = plansDir(io.env);
  const read = await readStore(root, (store) => sessionLines(store, localLinks(root)));
  if (read.kind === "failed") {
    io.err(`sessions list: ${read.reason}\n`);
    return 1;
  }

  const lines = read.kind === "read" ? read.value : [];
  const { project, plan } = filter;
  for (const line of lines) {
    if (line.silenced) continue;
    if (project !== undefined && line.project !== project) continue;
    if (plan && !line.links.includes(`${plan.project}/${plan.id}`)) continue;

    io.out(`${lineText(line)}\n`);
  }

  return 0;
}

export async function showVerb(args: readonly string[], usage: string, io: Io): Promise<number> {
  const digest = args.includes("--digest");
  const rest = args.filter((arg) => arg !== "--digest");
  const [session, ...extra] = rest;
  if (!session || session.startsWith("--") || extra.length || args.length - rest.length > 1)
    return usageError(io, usage);

  const root = plansDir(io.env);
  const read = await readStore(root, (store) => {
    const found = sessionLines(store, localLinks(root)).find((line) => line.session === session);
    return showSession(store.db, root, io.env, found, digest);
  });

  if (read.kind === "failed") {
    io.err(`sessions show: ${read.reason}\n`);
    return 1;
  }

  const shown = read.kind === "read" ? read.value : ({ kind: "missing" } as const);
  if (shown.kind === "missing") {
    io.err(`show: no session ${session}\n`);
    return 1;
  }

  if (shown.kind === "refused") {
    io.err(`show: ${session} is under policy ${shown.policy}\n`);
    return 1;
  }

  io.out(shown.text);
  return 0;
}

function projectRefusal(root: string, name: string): string | undefined {
  let entries: string[];
  try {
    entries = readdirSync(root)
      .filter((entry) => {
        if (entry.startsWith(".")) return false;

        try {
          return statSync(join(root, entry)).isDirectory();
        } catch {
          return false;
        }
      })
      .flatMap((name) => listedProject(root, name));
  } catch {
    entries = [];
  }

  if (name !== AD_HOC_ID && entries.includes(name)) return undefined;

  const near = entries.find((entry) => entry.toLowerCase() === name.toLowerCase());
  return `no project ${name} in ${root}${near ? `, did you mean ${near}` : ""}`;
}

async function setPolicy(
  root: string,
  project: string,
  policy: SessionPolicy,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  await withLock(
    join(root, "hub.lock"),
    "hub sync",
    () => writePolicy(root, project, policy, env),
    POLICY_WAIT,
  );
}

function unreadable(error: unknown): unknown {
  if (!(error instanceof Error) || !("code" in error)) return error;
  return new Refusal(`cannot pass over the transcripts of a stats window: ${error.message}`);
}

function passing(store: Store, root: string, project: string, apart: boolean): void {
  try {
    passOver(store, root, project, (save) => (apart ? write(store, save) : save()));
  } catch (error) {
    throw unreadable(error);
  }
}

async function writePolicy(
  root: string,
  project: string,
  policy: SessionPolicy,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const store = await openPlansStore(root);
  try {
    const loosening =
      projectPolicies(store).get(project) === "stats" && policyAllows(policy, "redacted");

    if (loosening) {
      await scanSessions(root, { ...hostDirs(env), strict: true }).catch((error: unknown) => {
        throw unreadable(error);
      });

      passing(store, root, project, true);
    }

    write(store, () => {
      if (projectPolicies(store).get(project) === policy) return;

      appendEvent(store, {
        kind: "stored",
        type: POLICY_EVENT,
        at: Date.now(),
        project,
        plan: AD_HOC_ID,
        payload: { policy },
      });

      if (loosening) passing(store, root, project, false);
    });
  } finally {
    store.db.close();
  }
}

export async function policyVerb(args: readonly string[], usage: string, io: Io): Promise<number> {
  const [project, wanted, ...rest] = args;
  if (!project || project.startsWith("--") || rest.length) return usageError(io, usage);

  if (wanted !== undefined && !isSessionPolicy(wanted)) {
    io.err(`sessions policy: ${wanted} is not a policy, pass ${SESSION_POLICIES.join(", ")}\n`);
    return 2;
  }

  const root = plansDir(io.env);
  const refusal = projectRefusal(root, project);
  if (refusal) {
    io.err(`sessions policy: ${refusal}\n`);
    return 1;
  }

  try {
    if (wanted) {
      await setPolicy(root, project, wanted, io.env);
      io.out(`${project} ${wanted}\n`);
      return 0;
    }

    const read = await readStore(root, (store) => projectPolicies(store).get(project));
    if (read.kind === "failed") throw new Refusal(read.reason);

    const policy = read.kind === "read" ? read.value : undefined;
    io.out(policy ? `${project} ${policy}\n` : `${project} redacted (default)\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    io.err(`sessions policy: ${error.message}\n`);
    return 1;
  }
}

function sinceOf(text: string): number | undefined {
  const at = parseTime(text);
  if (at === undefined) return undefined;
  return /^\d{4}-\d{2}-\d{2}$/u.test(text) ? at - DAY_MS + 1 : at;
}

function restoreFilter(args: readonly string[]): RestoreFilter | string | undefined {
  const filter: RestoreFilter = {};
  for (let index = 0; index < args.length; index += 2) {
    const [flag, value] = [args[index], args[index + 1]];
    if (value === undefined || value.startsWith("--")) return undefined;

    if (flag === "--project" && filter.project === undefined) {
      filter.project = value;
      continue;
    }

    if (flag !== "--since" || filter.since !== undefined) return undefined;

    filter.since = sinceOf(value);
    if (filter.since === undefined) return `not a time: ${value}`;
  }

  return filter;
}

export async function restoreVerb(args: readonly string[], usage: string, io: Io): Promise<number> {
  const filter = restoreFilter(args);
  if (filter === undefined) return usageError(io, usage);

  if (typeof filter === "string") {
    io.err(`sessions restore: ${filter}\n`);
    return 2;
  }

  const read = await readStore(plansDir(io.env), (store) => restoreAll(store, io.env, filter));
  if (read.kind === "failed") {
    io.err(`sessions restore: ${read.reason}\n`);
    return 1;
  }

  const lines = read.kind === "read" ? read.value : ["restored 0, skipped 0"];
  for (const line of lines) io.out(`${line}\n`);

  return 0;
}
