import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { deliveryFrom, readDeliveryConfig } from "../delivery.ts";
import { processIo } from "../io.ts";
import { checkOutgoing, disclose } from "../review/outgoing.ts";
import { outgoingSetting } from "../review/outgoing-keys.ts";
import { readDeclarations } from "../reviewers/declaration.ts";
import { readSettingsSources } from "../reviewers/settings.ts";
import type { ReadRunner } from "../round/types.ts";
import { marked, owned, projectIndexes } from "../stack/layers.ts";
import { findHolder, OPERATIONS } from "../stack/restack.ts";
import { argumentsFor, git, run, type ProcessResult } from "../run.ts";
import { commitStaged, messageProblem, selectedIndex, stageSelected } from "./commit.ts";
import { defaultBranch, gitOutput, repoKey } from "../project.ts";
import { ownedKey, recordedBase } from "../stack/renga-base.ts";
import {
  agentBodyAction,
  clearGeneratedBody,
  registered,
  stackLayers,
  templateBody,
} from "./stack.ts";

const NETWORK = 60_000;
function ghRead(cwd: string, args: readonly string[]): Promise<ProcessResult> {
  return run(cwd, ["gh", ...args], { capture: true, timeout: NETWORK });
}

function ghWrite(cwd: string, args: readonly string[], capture = false): Promise<ProcessResult> {
  return run(cwd, ["gh", ...args], { capture, write: true });
}

function output(result: ProcessResult, reason: string): string {
  if (result.code !== 0) throw new Error(reason);
  return result.output.replace(/\n+$/, "");
}

async function openPr(cwd: string, branch: string): Promise<string> {
  return output(
    await ghRead(cwd, [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "open",
      "--json",
      "url",
      "--jq",
      ".[0].url // empty",
    ]),
    `gh pr list failed for ${branch}`,
  );
}

async function mergedHead(cwd: string, branch: string): Promise<string> {
  return output(
    await ghRead(cwd, [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "merged",
      "--json",
      "headRefOid,mergedAt",
      "--jq",
      "max_by(.mergedAt) | .headRefOid // empty",
    ]),
    `gh pr list failed for ${branch}`,
  );
}

async function checkAncestors(
  cwd: string,
  chain: readonly string[],
  trunk: string,
  bottomOnTrunk = true,
): Promise<void> {
  let merged: { layer: string; head: string; above: string } | undefined;
  for (const [index, layer] of chain.slice(0, -1).entries()) {
    if (await openPr(cwd, layer)) {
      if (merged) break;
      continue;
    }

    const head = (index === 0 && bottomOnTrunk) || merged ? await mergedHead(cwd, layer) : "";
    if (head) {
      merged = { layer, head, above: chain[index + 1] ?? layer };
      continue;
    }

    if (merged) break;
    throw new Error(`ancestor ${layer} has no open PR`);
  }

  if (!merged) return;

  const inherited = await git(cwd, ["merge-base", merged.head, `refs/heads/${merged.above}`], {
    capture: true,
    stderr: "ignore",
  });

  const cutoff = inherited.code === 0 ? inherited.output.trim() : merged.head;
  throw new Error(
    `ancestor ${merged.layer} merged, run renga restack-layer --onto origin/${trunk} ${cutoff} on ${merged.above} first`,
  );
}

async function absentOnOrigin(cwd: string, branch: string): Promise<boolean> {
  const listed = await git(cwd, ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`], {
    capture: true,
    stderr: "ignore",
    timeout: NETWORK,
  });

  if (listed.code === 2) return true;
  if (listed.code !== 0) throw new Error(`cannot read origin/${branch}`);

  const ref = `\trefs/heads/${branch}`;
  return !listed.output.split("\n").some((entry) => entry.endsWith(ref));
}

const UNVERIFIABLE = "cannot verify pull request state";
async function draftRepository(cwd: string): Promise<string> {
  const remote = await gitOutput(cwd, ["remote", "get-url", "origin"]);
  const push = await gitOutput(cwd, ["remote", "get-url", "--push", "--all", "origin"]);
  const repo = remote && repoKey(remote);
  if (
    !repo ||
    !/^[\w.-]+\/[\w.-]+\/[\w.-]+$/u.test(repo) ||
    !push ||
    push.trimEnd().includes("\n") ||
    repoKey(push) !== repo
  )
    throw new Error(UNVERIFIABLE);

  return repo;
}

function pullUrlIn(url: unknown, repo: string): url is string {
  if (typeof url !== "string") return false;
  const match = /^https:\/\/([^/]+\/[^/]+\/[^/]+)\/pull\/[1-9]\d*$/u.exec(url);
  return match?.[1]?.toLowerCase() === repo;
}

function draftUrl(text: string, repo: string, branch: string, trunk: string): string {
  let prs: unknown;
  try {
    prs = JSON.parse(text);
  } catch {
    throw new Error(UNVERIFIABLE);
  }

  if (!Array.isArray(prs) || prs.length > 1) throw new Error(UNVERIFIABLE);
  if (prs.length === 0) return "";

  const pr: Record<string, unknown> | undefined = prs[0];
  if (
    pr?.headRefName !== branch ||
    pr.isCrossRepository !== false ||
    pr.baseRefName !== trunk ||
    typeof pr.isDraft !== "boolean" ||
    !pullUrlIn(pr.url, repo)
  )
    throw new Error(UNVERIFIABLE);

  if (!pr.isDraft) throw new Error("pull request is already ready");
  return pr.url;
}

async function ownsDraftBranch(branch: string): Promise<boolean> {
  const session = { ...processIo(), indexes: [], ownRows: new Set<string>() };
  if (await marked(session, branch)) return true;

  const { owners } = await projectIndexes(undefined, session);
  return owned({ ...session, indexes: owners ?? [] }, branch);
}

async function draftTarget(cwd: string, branch: string, trunk: string) {
  const repo = await draftRepository(cwd);
  const result = await ghRead(cwd, [
    "pr",
    "list",
    "--repo",
    repo,
    "--head",
    branch,
    "--state",
    "open",
    "--json",
    "url,isDraft,baseRefName,headRefName,isCrossRepository",
  ]);

  const url = draftUrl(output(result, UNVERIFIABLE), repo, branch, trunk);
  if (!url) {
    const view = await ghRead(cwd, ["repo", "view", repo, "--json", "url", "--jq", ".url"]);
    if (output(view, UNVERIFIABLE).toLowerCase() !== `https://${repo}`)
      throw new Error(UNVERIFIABLE);
  }

  const absent = await absentOnOrigin(cwd, branch);
  if (absent && url) throw new Error(UNVERIFIABLE);
  if (!absent && !(await ownsDraftBranch(branch)))
    throw new Error("draft requires an owned branch");

  return { repo, absent, url };
}

async function pushBranch(cwd: string, branch: string, create: boolean): Promise<void> {
  const pushed = await git(
    cwd,
    [
      "push",
      "--quiet",
      "-u",
      ...(create ? [`--force-with-lease=refs/heads/${branch}:`] : []),
      "origin",
      `refs/heads/${branch}:refs/heads/${branch}`,
    ],
    { write: true },
  );

  if (pushed.code !== 0) throw new Error("git push failed");
  if (!create) return;

  if ((await git(cwd, ["config", ownedKey(branch), "true"], { write: true })).code !== 0)
    process.stderr.write(`publish: pushed ${branch} but cannot record ${ownedKey(branch)}\n`);
}

async function stackVersion(cwd: string): Promise<string | undefined> {
  const version = await run(cwd, ["gh", "stack", "--version"], {
    capture: true,
    stderr: "ignore",
    timeout: NETWORK,
  });

  if (version.code === 0) return version.output;

  const listed = await ghRead(cwd, ["extension", "list"]);
  if (listed.code !== 0) throw new Error("gh extension list failed");
  if (/^gh stack(\s|$)/mu.test(listed.output)) throw new Error("gh stack --version failed");

  return undefined;
}

function oldStack(version: string): string | undefined {
  const found = /(\d+)\.(\d+)\.\d+/.exec(version);
  if (!found) return undefined;
  return Number(found[1]) === 0 && Number(found[2]) < 2 ? found[0] : undefined;
}

async function addLayer(
  cwd: string,
  common: string,
  branch: string,
  parent: string,
): Promise<void> {
  const holder = await findHolder(
    { ...processIo(), cwd, indexes: [], ownRows: new Set<string>() },
    parent,
  );

  if (holder) {
    const shared = await git(
      holder.path,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { capture: true },
    );

    if (
      shared.code !== 0 ||
      realpathSync(shared.output.replace(/\n+$/, "")) !== realpathSync(common)
    )
      throw new Error(`cannot find the checkout holding ${parent}`);

    const head = await git(holder.path, ["symbolic-ref", "--quiet", "HEAD"], { capture: true });
    const busy = OPERATIONS.some((operation) => existsSync(join(holder.admin, operation)));
    if (busy || head.code !== 0 || head.output.replace(/\n+$/, "") !== `refs/heads/${parent}`)
      throw new Error(`${holder.path} holds ${parent} mid operation, finish it first`);

    if ((await ghWrite(holder.path, ["stack", "add", branch])).code !== 0)
      throw new Error("gh stack add failed");

    if (!registered(common, branch)) throw new Error(`gh stack add did not register ${branch}`);
    return;
  }

  if ((await git(cwd, ["checkout", "--quiet", parent], { write: true })).code !== 0)
    throw new Error("git checkout failed");

  if ((await ghWrite(cwd, ["stack", "add", branch])).code !== 0) {
    if ((await git(cwd, ["checkout", "--quiet", branch], { write: true })).code !== 0)
      throw new Error("git checkout failed");

    throw new Error("gh stack add failed");
  }

  const current = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], {
    capture: true,
  });

  if (current.code !== 0 || current.output.replace(/\n+$/, "") !== branch)
    throw new Error(`gh stack add did not check out ${branch}`);
}

async function publishStack(
  cwd: string,
  branch: string,
  trunk: string,
  prbase: string,
  title: string,
  existing: string,
  absent: boolean,
  agent: string | undefined,
): Promise<string> {
  const chain = [branch];

  let parent = prbase;
  while (parent !== trunk) {
    if (chain.includes(parent)) throw new Error(`cycle in recorded bases at ${parent}`);

    chain.unshift(parent);

    const recorded = await recordedBase(cwd, parent);
    if (!recorded.ok) throw new Error(recorded.reason);
    if (!recorded.base) throw new Error(`ancestor ${parent} has no recorded base`);

    parent = recorded.base.replace(/^origin\//, "");
  }

  await checkAncestors(cwd, chain, trunk);

  const common = output(
    await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      capture: true,
    }),
    "cannot read the common git directory",
  );

  if (!registered(common, branch))
    if (registered(common, prbase)) await addLayer(cwd, common, branch, prbase);
    else {
      const stray = chain.find((layer) => layer !== branch && registered(common, layer));
      if (stray) throw new Error(`${stray} is in a stack without ${prbase}`);

      if ((await ghWrite(cwd, ["stack", "init", "--base", trunk, ...chain])).code !== 0)
        throw new Error("gh stack init failed");
    }

  const view = output(await ghRead(cwd, ["stack", "view", "--json"]), "gh stack view failed");
  const layers = stackLayers(view);
  if (!layers) throw new Error("gh stack view failed");

  for (const { name, merged } of layers) {
    if (merged || chain.includes(name)) continue;
    if (!(await openPr(cwd, name))) throw new Error(`${name} has no open PR, publish it first`);
  }

  for (const { name: layer, merged } of layers) {
    if (merged) continue;

    const remote = await git(cwd, ["ls-remote", "--exit-code", "origin", `refs/heads/${layer}`], {
      capture: true,
      timeout: NETWORK,
    });

    if (remote.code === 2) continue;
    if (remote.code !== 0) throw new Error(`cannot read origin/${layer}`);

    if (
      (
        await git(
          cwd,
          ["fetch", "--quiet", "origin", `+refs/heads/${layer}:refs/remotes/origin/${layer}`],
          { write: true },
        )
      ).code !== 0
    )
      throw new Error(`cannot fetch origin/${layer}`);

    const ancestor = await git(cwd, [
      "merge-base",
      "--is-ancestor",
      `refs/remotes/origin/${layer}`,
      `refs/heads/${layer}`,
    ]);

    if (ancestor.code === 1)
      throw new Error(`origin/${layer} has commits ${layer} lacks, rebase before publishing`);

    if (ancestor.code !== 0) throw new Error(`cannot compare origin/${layer} with ${layer}`);
  }

  if (absent) await pushBranch(cwd, branch, true);

  if ((await ghWrite(cwd, ["stack", "submit", "--auto", "--open"])).code !== 0)
    throw new Error("gh stack submit failed");

  const url = await openPr(cwd, branch);
  if (!url) throw new Error(`gh stack submit opened no PR for ${branch}`);

  let body: string | undefined;
  if (agent !== undefined) body = existing ? await agentBody(cwd, url, agent) : agent;
  else if (!existing) body = "";
  else {
    const current = await prBody(cwd, url);
    if (
      clearGeneratedBody(current, undefined) ||
      clearGeneratedBody(current, await repoTemplate(cwd))
    )
      body = "";
  }

  if (
    (await ghWrite(cwd, ["pr", "edit", url, "--title", title, ...bodyArguments(body)])).code !== 0
  )
    throw new Error("gh pr edit failed");

  return url;
}

async function prBody(cwd: string, url: string): Promise<string> {
  return output(
    await ghRead(cwd, ["pr", "view", url, "--json", "body", "--jq", ".body"]),
    "gh pr view failed",
  );
}

async function repoTemplate(cwd: string): Promise<string | undefined> {
  const root = output(
    await git(cwd, ["rev-parse", "--show-toplevel"], { capture: true }),
    "cannot read work tree root",
  );

  return templateBody(root);
}

async function agentBody(cwd: string, url: string, agent: string): Promise<string | undefined> {
  const action = agentBodyAction(await prBody(cwd, url), agent, await repoTemplate(cwd));
  if (action === "keep") process.stderr.write(`publish: kept the existing body of ${url}\n`);
  return action === "set" ? agent : undefined;
}

function bodyArguments(body: string | undefined): string[] {
  return body === undefined ? [] : ["--body", body];
}

function gitReader(cwd: string): ReadRunner {
  return async (args, deadline) => {
    const result = await git(cwd, args, { capture: true, stderr: "ignore", timeout: deadline });
    return { code: result.code ?? 1, stdout: result.output, stderr: "" };
  };
}

function readBody(file: string): string {
  let body: string;
  try {
    body = readFileSync(file, "utf8");
  } catch {
    throw new Error(`cannot read the PR body file ${file}`);
  }

  if (!/\S/u.test(body)) throw new Error("the PR body is empty");
  return body.replace(/\s+$/u, "");
}

export async function publishVerb(
  args: readonly string[],
  usage: string,
  root: string,
): Promise<number> {
  const options = argumentsFor(args, "mt", ["body"], ["draft"]);
  const message = options?.options.get("m");
  if (!options || message === undefined || options.files.length === 0) {
    process.stderr.write(`usage: ${usage}\n`);
    return 2;
  }

  const parsed = { message, title: options.options.get("t"), files: options.files };
  const file = options.options.get("body");
  const cwd = process.cwd();
  try {
    for (const value of [parsed.message, ...(parsed.title === undefined ? [] : [parsed.title])]) {
      const problem = messageProblem(value);
      if (problem) throw new Error(problem);
    }

    const config = readDeliveryConfig(process.env);
    if (deliveryFrom(root, config).mode !== "prs") throw new Error("delivery mode is not prs");

    const sources = await readSettingsSources([], config, gitReader(cwd));
    const { value: key, notes } = outgoingSetting("body", sources);
    for (const note of notes) process.stderr.write(`settings: ${note}\n`);

    if (file !== undefined && key === "off") {
      process.stderr.write(`usage: ${usage}\n`);
      return 2;
    }

    if (file === undefined && key === "agent")
      throw new Error("the PR body setting is agent, pass --body <file>");

    const written = file === undefined ? undefined : readBody(file);
    if (written !== undefined)
      checkOutgoing({
        kind: "PR",
        body: written,
        env: process.env,
        directory: cwd,
        reviewers: readDeclarations(root),
      });

    let agent = written;
    if (written !== undefined) {
      const disclosure = outgoingSetting("disclosure", sources);
      for (const note of disclosure.notes) process.stderr.write(`settings: ${note}\n`);
      if (disclosure.value === "on") agent = disclose(written);
    }

    const inside = await git(cwd, ["rev-parse", "--is-inside-work-tree"], {
      capture: true,
      stderr: "ignore",
    });

    if (inside.code !== 0 || inside.output.replace(/\n+$/, "") !== "true")
      throw new Error("not inside a work tree");

    const branch = output(
      await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], { capture: true }),
      "detached HEAD",
    );

    const remote = await defaultBranch(cwd);
    if (!remote.ok) throw new Error("cannot read the default branch of origin");

    const trunk = remote.branch;
    if (branch === trunk) throw new Error(`cannot publish the default branch ${trunk}`);

    const index = await selectedIndex(cwd, parsed.files);
    if ("reason" in index) throw new Error(index.reason);

    const recorded = await recordedBase(cwd, branch);
    if (!recorded.ok) throw new Error(recorded.reason);

    const prbase = (recorded.base ?? `origin/${trunk}`).replace(/^origin\//, "");
    const draft = options.options.has("draft");
    if (draft && prbase !== trunk) throw new Error("draft requires a standalone branch");

    const target = draft ? await draftTarget(cwd, branch, trunk) : undefined;

    const baseref = prbase === trunk ? `origin/${trunk}` : prbase;
    const staging = await stageSelected(
      cwd,
      parsed.files,
      async (path) => {
        const touched = output(
          await git(
            cwd,
            ["log", "--format=", "--name-only", "-z", `${baseref}..HEAD`, "--", path],
            { capture: true },
          ),
          `cannot read changes since ${baseref}`,
        );

        return touched.length > 0;
      },
      index,
    );

    if (staging) throw new Error(staging);

    const committed = await commitStaged(cwd, parsed.message);
    if (typeof committed === "string") throw new Error(committed);

    const count = Number(
      output(
        await git(cwd, ["rev-list", "--count", `${baseref}..HEAD`], { capture: true }),
        `cannot read commits since ${baseref}`,
      ),
    );

    if (!Number.isSafeInteger(count) || count < 0)
      throw new Error(`cannot read commits since ${baseref}`);

    if (count === 0) throw new Error(`nothing to publish since ${baseref}`);
    if (count !== 1 && parsed.title === undefined)
      throw new Error(
        `branch has ${count} commits since ${baseref}, pass -t with a title covering it`,
      );

    const title =
      count === 1
        ? output(
            await git(cwd, ["log", "-1", "--no-show-signature", "--format=%s"], { capture: true }),
            "cannot read commit title",
          )
        : (parsed.title ?? "");

    const problem = count === 1 ? messageProblem(title) : undefined;
    if (problem) throw new Error(`commit title "${title}": ${problem}, amend the commit`);

    const stack = prbase === trunk ? undefined : await stackVersion(cwd);
    let url = target?.url ?? (await openPr(cwd, branch));
    const absent = target?.absent ?? (await absentOnOrigin(cwd, branch));
    if (stack !== undefined) {
      const old = oldStack(stack);
      if (old)
        throw new Error(`gh stack ${old} is older than 0.2.0, run gh extension upgrade stack`);

      url = await publishStack(cwd, branch, trunk, prbase, title, url, absent, agent);
    } else {
      if (prbase !== trunk) {
        const parent = await recordedBase(cwd, prbase);
        if (!parent.ok) throw new Error(parent.reason);

        const onTrunk = parent.base?.replace(/^origin\//, "") === trunk;
        await checkAncestors(cwd, [prbase, branch], trunk, onTrunk);
      }

      if (target) {
        const current = await draftTarget(cwd, branch, trunk);
        if (current.repo !== target.repo || current.url !== url || current.absent !== absent)
          throw new Error(UNVERIFIABLE);
      }

      await pushBranch(cwd, branch, absent);

      if (!url) {
        const created = output(
          await ghWrite(
            cwd,
            [
              "pr",
              "create",
              "--base",
              prbase,
              "--head",
              branch,
              "--title",
              title,
              "--body",
              agent ?? "",
              ...(target ? ["--draft", "--repo", target.repo] : []),
            ],
            true,
          ),
          "gh pr create failed",
        );

        url = created.split("\n").at(-1) ?? "";
        if (!url) throw new Error("gh pr create returned no URL");
        if (target && !pullUrlIn(url, target.repo)) throw new Error(UNVERIFIABLE);
      } else {
        const body = agent === undefined ? undefined : await agentBody(cwd, url, agent);
        if (
          (await ghWrite(cwd, ["pr", "edit", url, "--title", title, ...bodyArguments(body)]))
            .code !== 0
        )
          throw new Error("gh pr edit failed");
      }
    }

    process.stdout.write(`${url}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`publish: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
