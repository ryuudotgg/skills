import { formerKey } from "../former.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readDelivery } from "../delivery.ts";
import type { Io } from "../io.ts";
import {
  findLayers,
  marked,
  owned,
  projectIndexes,
  readOrigin,
  recordsAbove,
  remote,
  requireIndex,
  requireStacked,
  restackLayers,
  restackSuffix,
  trunk,
} from "./layers.ts";
import {
  ancestor,
  fetchRemoteTip,
  fixedFact,
  git,
  ignoredCollision,
  read,
  Refusal,
  refuse,
  requireReplay,
  settled,
  UnknownOutcome,
  UnreadOrigin,
  type Session,
} from "./restack.ts";
import { baseKey, leaseKey, noBase, ontoKey, recordedBase } from "./renga-base.ts";

type Arguments = { project: string | undefined; push: boolean; onto: string };

function argumentsFor(args: readonly string[]): Arguments | undefined {
  let project: string | undefined;
  let push = false;
  let onto: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const option = args[index];
    if (option === "-P") {
      if (project !== undefined || args[index + 1] === undefined) return undefined;
      project = args[++index];
    } else if (option === "--push") {
      if (push) return undefined;
      push = true;
    } else if (option === "--onto") {
      if (onto !== undefined || args[index + 1] === undefined || args[index + 2] === undefined)
        return undefined;

      onto = `${args[++index]} ${args[++index]}`;
    } else return undefined;
  }

  return project === "" ? undefined : { project, push, onto: onto ?? "" };
}

async function config(s: Session, key: string): Promise<string> {
  return (await read(s, ["config", key], `cannot read ${key}`, [0, 1])).stdout.replace(/\n+$/, "");
}

async function savedConfig(s: Session, key: string): Promise<string> {
  return (await config(s, key)) || (await config(s, formerKey(key)));
}

async function clearConfig(s: Session, key: string): Promise<void> {
  for (const name of [key, formerKey(key)]) {
    const unset = await git(s, ["config", "--unset", name], { write: true });
    if (unset.code !== 0 && unset.code !== 5) refuse("cannot write git config");
  }
}

async function writeConfig(s: Session, ...args: string[]): Promise<void> {
  if ((await git(s, ["config", ...args], { write: true })).code !== 0)
    refuse("cannot write git config");
}

type MergeBase = (args: string[], reason: string) => Promise<string>;

async function forkPointOf(mergeBase: MergeBase, base: string, tip: string): Promise<string> {
  const point = await mergeBase(
    ["merge-base", "--fork-point", base, tip],
    `cannot read the fork point of ${tip} from ${base}`,
  );

  if (point || !base.startsWith("origin/")) return point;
  return mergeBase(["merge-base", base, tip], `cannot read the merge base of ${base} and ${tip}`);
}

function notCompared(run: { code: number; stderr: string }): string {
  return `series not compared: ${run.stderr.split("\n")[0] || `git exited ${run.code}`}\n`;
}

type Series = { cutoff: string; lease: string; base: string; baseTip: string; branch: string };

async function seriesLines(s: Session, series: Series): Promise<string> {
  let cutoff = series.cutoff;
  try {
    cutoff ||= await forkPointOf(
      async (args) => {
        const run = await git(s, args, { stderr: "capture" });
        if (run.code !== 0 && run.code !== 1) throw new Refusal(notCompared(run));
        return run.stdout.trimEnd();
      },
      series.base,
      series.lease,
    );
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return error.message;
  }

  if (!cutoff)
    return `series not compared: cannot find where ${series.branch} forked from ${series.base}\n`;

  const old = `${cutoff}..${series.lease}`;
  const next = `${series.baseTip}..${series.branch}`;
  const first = (range: string) =>
    git(s, ["rev-list", "--max-count=1", range], { stderr: "capture" });

  const [oldCommit, nextCommit] = await Promise.all([first(old), first(next)]);
  const unread = [oldCommit, nextCommit].find((run) => run.code !== 0);
  if (unread) return notCompared(unread);
  if (!oldCommit.stdout) return "";

  if (!nextCommit.stdout) {
    const listed = await git(
      s,
      ["log", "--reverse", "--no-show-signature", "--format=dropped %h %s", old],
      { stderr: "capture" },
    );

    return listed.code === 0 ? listed.stdout : notCompared(listed);
  }

  // At the default creation factor of 60 a small hand resolved commit splits into a < and a > line,
  // and without a --diff-merges style range-diff skips merge commits, so a flattened merge would vanish.
  const compared = await git(
    s,
    [
      "range-diff",
      "--no-color",
      "--no-patch",
      "--creation-factor=100",
      "--diff-merges=remerge",
      old,
      next,
    ],
    { stderr: "capture" },
  );

  if (compared.code !== 0) return notCompared(compared);

  let lines = "";
  for (const line of compared.stdout.split("\n")) {
    const pair = /^ *\d+: +([0-9a-f]+) ([<!]) +(?:-+|\d+): +\S+ (.*)$/.exec(line);
    if (pair) lines += `${pair[2] === "<" ? "dropped" : "changed"} ${pair[1]} ${pair[3]}\n`;
  }

  return lines;
}

async function outcome(
  s: Session,
  branch: string,
  lease: string,
  next: string,
  code: number,
  moved: string,
): Promise<"none" | "all"> {
  try {
    return await settled(s, [{ branch, before: lease, after: next }], code);
  } catch (error) {
    if (error instanceof UnreadOrigin)
      return refuse(
        `${error.message}; a rerun of renga restack-layer --push finishes once origin is reachable`,
      );

    if (error instanceof UnknownOutcome) return refuse(moved);
    throw error;
  }
}

type Rebase = {
  admin: string;
  branch: string;
  base: string;
  baseTip: string;
  forkPoint: string;
  onto: string;
  recorded: string;
  lease: string;
};

async function rebaseLayer(s: Session, r: Rebase, resume: string): Promise<void> {
  const forkPoint =
    r.forkPoint ||
    (await forkPointOf(
      async (args, reason) => (await read(s, args, reason, [0, 1])).stdout.trimEnd(),
      r.base,
      r.branch,
    ));

  if (!forkPoint)
    refuse(
      `cannot find where ${r.branch} forked from ${r.base}, pass --onto <parent> <old parent tip>`,
    );

  const path = (
    await read(s, ["rev-parse", "--show-toplevel"], `cannot read the checkout path for ${r.branch}`)
  ).stdout.trimEnd();

  if (await ignoredCollision({ ...s, cwd: path }, { admin: r.admin, path }, r.branch, r.baseTip))
    refuse("an ignored file in this checkout sits where the rebase adds one");

  const written = r.lease !== r.recorded;
  if (written) {
    await writeConfig(s, leaseKey(r.branch), r.lease);
    if (r.onto) await writeConfig(s, ontoKey(r.branch), r.onto);
  }

  const rebased = await git(
    s,
    ["rebase", "--no-update-refs", "--onto", r.baseTip, forkPoint, r.branch],
    {
      env: { GIT_EDITOR: "true" },
      stdoutToStderr: true,
      stderr: "capture",
      write: true,
    },
  );

  if (rebased.code === 0) return;

  if (
    ["rebase-merge", "rebase-apply"].some((name) =>
      statSync(join(r.admin, name), { throwIfNoEntry: false })?.isDirectory(),
    )
  )
    refuse(
      `conflict rebasing ${r.branch} onto ${r.base}, resolve it here, git add, GIT_EDITOR=true git rebase --continue, ${resume}`,
    );

  if (written) {
    await clearConfig(s, leaseKey(r.branch));
    if (r.onto) await clearConfig(s, ontoKey(r.branch));
  }

  refuse(`cannot rebase ${r.branch} onto ${r.base}: ${rebased.stderr.split("\n")[0] ?? ""}`);
}

type Unpublished = Omit<Rebase, "recorded"> & { stale: boolean };

async function restackUnpublished(s: Session, u: Unpublished): Promise<number> {
  let lease = u.lease;
  if (u.stale) {
    lease ||= (
      await read(s, ["rev-parse", `refs/heads/${u.branch}`], `cannot read the tip of ${u.branch}`)
    ).stdout.trimEnd();

    await rebaseLayer(s, { ...u, recorded: u.lease, lease }, "then rerun renga restack-layer");
  }

  const lines = await seriesLines(s, {
    cutoff: u.onto ? u.forkPoint : "",
    lease,
    base: u.base,
    baseTip: u.baseTip,
    branch: u.branch,
  });

  if (u.onto) {
    await writeConfig(s, baseKey(u.branch), u.base);
    await clearConfig(s, ontoKey(u.branch));
  }

  await clearConfig(s, leaseKey(u.branch));
  s.out(
    `${lines}rebased ${u.branch} onto ${u.base}, run the standing checks, then renga publish\n`,
  );

  return 0;
}

async function restackLayer(
  { project, push, onto }: Arguments,
  root: string,
  io: Io,
): Promise<number> {
  const cwd = io.cwd;
  const { indexes, owners } = await projectIndexes(project, io);
  if (readDelivery(root, io.env).mode !== "prs") refuse("delivery mode is not prs");

  const s: Session = {
    ...io,
    indexes,
    owners,
    ownRows: new Set((io.env.RENGA_OWN_ROWS ?? "").split(" ").filter(Boolean)),
    facts: new Map(),
  };

  const inside = await read(
    s,
    ["rev-parse", "--is-inside-work-tree"],
    "cannot read whether this is a work tree",
  );

  if (inside.stdout.trimEnd() !== "true") refuse("not inside a work tree");

  const admin = await fixedFact(s, "gitDir", "cannot read the git directory of this checkout");

  const mergeHead = join(admin, "rebase-merge/head-name");
  const applyHead = join(admin, "rebase-apply/head-name");

  let branch: string;
  let rebasing = false;
  if (statSync(mergeHead, { throwIfNoEntry: false })?.isFile()) {
    branch = readFileSync(mergeHead, "utf8")
      .replace(/\n+$/, "")
      .replace(/^refs\/heads\//, "");

    rebasing = true;
  } else if (statSync(applyHead, { throwIfNoEntry: false })?.isFile()) {
    branch = readFileSync(applyHead, "utf8")
      .replace(/\n+$/, "")
      .replace(/^refs\/heads\//, "");

    rebasing = true;
  } else if (statSync(join(admin, "rebase-apply"), { throwIfNoEntry: false })?.isDirectory())
    refuse("git am in progress");
  else if (statSync(join(admin, "rebase-merge"), { throwIfNoEntry: false })?.isDirectory())
    refuse("rebase in progress with no branch");
  else {
    const current = await read(
      s,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
      "cannot read HEAD",
      [0, 1],
    );

    if (current.code === 1) refuse("detached HEAD");
    branch = current.stdout.trimEnd();
  }

  requireIndex(project, indexes);
  if (!(await owned(s, branch))) refuse(`${branch} is not an owned branch`);

  const defaultBranch = await trunk(s);
  if (!defaultBranch) refuse("cannot read the default branch of origin");
  if (branch === defaultBranch) refuse(`cannot rebase the default branch ${defaultBranch}`);

  const recorded = await recordedBase(cwd, branch, s);
  if (!recorded.ok) refuse(recorded.reason);

  let base = recorded.base;
  if (!base && (await marked(s, branch))) base = `origin/${defaultBranch}`;
  if (!base) refuse(noBase(branch));

  let lease = await savedConfig(s, leaseKey(branch));
  const savedOnto = await savedConfig(s, ontoKey(branch));
  if (savedOnto) {
    if (onto && onto !== savedOnto) refuse("--onto conflicts with the recorded restack");
    onto = savedOnto;
  } else if (lease && onto) refuse("--onto conflicts with the recorded restack");

  let forkPoint = "";
  let cutoff = "";
  if (onto) {
    const separator = onto.indexOf(" ");
    base = separator < 0 ? onto : onto.slice(0, separator);
    cutoff = separator < 0 ? onto : onto.slice(separator + 1);
    const verified = await read(
      s,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${cutoff}^{commit}`],
      `cannot read commit ${cutoff} for ${branch}`,
      [0, 1],
    );

    if (verified.code === 1) refuse(`no such commit: ${cutoff}`);

    forkPoint = verified.stdout.trimEnd();
  }

  if (base.startsWith("origin/")) {
    const fetched = await git(
      s,
      ["fetch", "--quiet", "origin", `+refs/heads/${base.slice(7)}:refs/remotes/${base}`],
      { stdoutToStderr: true },
    );

    if (fetched.code !== 0) refuse(`cannot fetch ${base}`);
  }

  const verified = await read(
    s,
    ["rev-parse", "--verify", "--quiet", `${base}^{commit}`],
    `cannot read base ${base} for ${branch}`,
    [0, 1],
  );

  if (verified.code === 1) refuse(`no such base: ${base}`);

  const baseTip = verified.stdout.trimEnd();

  if (rebasing) {
    const listed = await read(s, ["ls-files", "-u"], `cannot read unmerged paths in ${branch}`);
    const unmerged = [
      ...new Set(
        listed.stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("\t")[1] ?? ""),
      ),
    ]
      .sort()
      .join(" ");

    if (unmerged)
      refuse(
        `unmerged paths in ${branch}: ${unmerged}, resolve them, git add, then GIT_EDITOR=true git rebase --continue`,
      );

    refuse(
      `rebase of ${branch} still in progress, finish it with GIT_EDITOR=true git rebase --continue`,
    );
  }

  for (const operation of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "BISECT_LOG",
    "sequencer",
  ])
    if (existsSync(join(admin, operation))) refuse(`${operation} in progress on ${branch}`);

  const stale = !(await ancestor(
    s,
    baseTip,
    branch,
    `cannot read whether ${base} is an ancestor of ${branch}`,
  ));

  const current = !lease && !stale;
  const unpublishedOnBase = current && onto !== "" && base !== branch && !(await remote(s, branch));
  if (
    cutoff &&
    !lease &&
    !unpublishedOnBase &&
    !(await ancestor(
      s,
      forkPoint,
      branch,
      `cannot read whether ${cutoff} is an ancestor of ${branch}`,
    ))
  )
    refuse(`${cutoff} is not an ancestor of ${branch}`);

  if (current) {
    if (unpublishedOnBase) await writeConfig(s, baseKey(branch), base);

    if (push && (await recordsAbove(s, branch))) {
      const layers = await findLayers(s, branch, defaultBranch);
      const { leases, resumed, replan } = await readOrigin(s, branch, layers, "restack-layer");
      if (replan) {
        await requireReplay(s);
        return restackLayers(
          s,
          branch,
          replan.cutoff,
          replan.layers,
          leases,
          "restack-layer",
          [],
          replan.parent,
        );
      }

      await requireStacked(s, branch, layers);
      if (resumed.length) return 0;
    }

    io.out(`${branch} already sits on ${base}\n`);
    return 0;
  }

  if (
    (
      await read(
        s,
        ["status", "--porcelain", "--untracked-files=no"],
        `cannot read tracked changes in ${branch}`,
      )
    ).stdout.trimEnd()
  )
    refuse("tracked changes");

  if (!(await remote(s, branch))) {
    if (push) refuse(`origin has no ${branch}, publish it first`);
    return restackUnpublished(s, { admin, branch, base, baseTip, forkPoint, onto, lease, stale });
  }

  const layers = await findLayers(s, branch, defaultBranch);
  if (layers.length) await requireReplay(s);

  const originTip = await fetchRemoteTip(s, branch);

  const localTip = (
    await read(s, ["rev-parse", `refs/heads/${branch}`], `cannot read the tip of ${branch}`)
  ).stdout.trimEnd();

  const synced = lease !== "" && originTip !== lease && originTip === localTip;
  const landed = synced && !stale;

  if (
    synced &&
    stale &&
    !(await ancestor(
      s,
      lease,
      originTip,
      `cannot read whether the lease of ${branch} is an ancestor of origin/${branch}`,
    ))
  )
    refuse(
      `${branch} and origin/${branch} are at ${localTip}, not the lease ${lease}, and ${branch} is stale on ${base}: an earlier --push landed before ${base} moved, or origin was replaced; check which, then drop the restack with git config --unset ${leaseKey(branch)}`,
    );

  const origin = await readOrigin(s, branch, layers, "restack-layer");
  let { leases, replan } = origin;
  const movedOrigin = `origin/${branch} moved since the rebase began, nothing pushed; sync ${branch} with origin, or drop the restack with git config --unset ${leaseKey(branch)}`;
  if (stale && !landed) {
    if (push) refuse(`${branch} is still stale on ${base}, run renga restack-layer without --push`);

    if (lease) {
      if (originTip !== lease && originTip !== localTip) refuse(movedOrigin);
    } else if (originTip !== localTip)
      refuse(`origin/${branch} differs from ${branch}, sync it first`);

    await rebaseLayer(
      s,
      { admin, branch, base, baseTip, forkPoint, onto, recorded: lease, lease: originTip },
      "run the standing checks, then renga restack-layer --push",
    );

    lease = originTip;
    const lines = await seriesLines(s, {
      cutoff: onto ? forkPoint : "",
      lease,
      base,
      baseTip,
      branch,
    });

    io.out(
      `${lines}rebased ${branch} onto ${base}, run the standing checks, then renga restack-layer --push\n`,
    );

    return 0;
  }

  if (!push) {
    if (landed) {
      io.out(`${branch} is pushed, run renga restack-layer --push to finish the layers above\n`);
      return 0;
    }

    const lines = await seriesLines(s, {
      cutoff: onto ? forkPoint : "",
      lease,
      base,
      baseTip,
      branch,
    });

    io.out(
      `${lines}${branch} is rebased, run the standing checks, then renga restack-layer --push\n`,
    );

    return 0;
  }

  if (
    (
      await read(
        s,
        ["rev-list", "--merges", `${baseTip}..${branch}`],
        `cannot read merge commits in ${branch}`,
      )
    ).stdout.trimEnd()
  )
    refuse(`merge commit in ${branch}, rebase it linear`);

  const diff = await read(
    s,
    [
      "diff",
      "--text",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      "--no-renames",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--unified=0",
      baseTip,
      branch,
    ],
    `cannot read the diff of ${branch} from ${base}`,
  );

  let file = "";
  let header = false;
  for (const line of diff.stdout.split("\n")) {
    if (line.startsWith("diff ")) header = true;
    if (line.startsWith("@@")) header = false;
    if (header && line.startsWith("+++ ")) file = line.startsWith("+++ b/") ? line.slice(6) : "";
    if (/^\+(<<<<<<<|>>>>>>>)( |$)/.test(line))
      refuse(file ? `conflict marker left in ${file}` : "conflict marker left in the rebased diff");
  }

  if (!landed && originTip !== lease) refuse(movedOrigin);

  if (await restackSuffix(s, branch, replan, leases, "restack-layer"))
    ({ leases, replan } = await readOrigin(s, branch, layers, "restack-layer"));

  if (!landed) {
    const pushed = await git(
      s,
      [
        "push",
        "--quiet",
        `--force-with-lease=refs/heads/${branch}:${lease}`,
        "origin",
        `${localTip}:refs/heads/${branch}`,
      ],
      { stdoutToStderr: true, write: true },
    );

    if (
      pushed.code !== 0 &&
      (await outcome(s, branch, lease, localTip, pushed.code, movedOrigin)) === "none"
    )
      refuse("lease push rejected, nothing pushed");
  }

  try {
    if (onto) {
      await writeConfig(s, baseKey(branch), base);
      await clearConfig(s, ontoKey(branch));
    }

    await clearConfig(s, leaseKey(branch));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    refuse(`${branch} is pushed, ${error.message}; rerun renga restack-layer --push to finish`);
  }

  return restackLayers(s, branch, replan?.cutoff ?? lease, layers, leases, "restack-layer", [
    `pushed ${branch}`,
  ]);
}

export async function restackLayerVerb(
  args: readonly string[],
  usage: string,
  root: string,
  io: Io,
): Promise<number> {
  const parsed = argumentsFor(args);
  if (!parsed) {
    io.err(`usage: ${usage}\n`);
    return 2;
  }

  try {
    return await restackLayer(parsed, root, io);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    io.err(`restack-layer: ${error.message}\n`);
    return 1;
  }
}
