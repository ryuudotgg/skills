import { readFileSync } from "node:fs";
import { splitlines } from "../hooks/text.ts";
import { exitFailure, readFailure, WatcherQueryError } from "../pr/github.ts";
import type {
  CheckRun,
  Comment,
  Page,
  PullRequest,
  ReadResult,
  ReadRunner,
  Snapshot,
  StatusContext,
} from "./types.ts";

export const snapshotPath = `${import.meta.dir}/snapshot.graphql`;
export const snapshotQuery = readFileSync(snapshotPath, "utf8");
export const commentsQuery = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      comments(last: 100, before: $cursor) {
        pageInfo { hasPreviousPage startCursor }
        nodes { id author { __typename login } body createdAt updatedAt }
      }
    }
  }
}`;

export const reviewsQuery = `query($owner: String!, $repo: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(last: 100, before: $cursor) {
        pageInfo { hasPreviousPage startCursor }
        nodes { state author { __typename login } body submittedAt commit { oid } }
      }
    }
  }
}`;

const earlierQueries = { comments: commentsQuery, reviews: reviewsQuery };

type Response = { data?: { viewer?: { login?: unknown }; repository?: { pullRequest?: unknown } } };

function parse(response: string): Response {
  try {
    return JSON.parse(response) ?? {};
  } catch {
    throw new Error("cannot parse PR snapshot");
  }
}

function pullRequest(response: Response): PullRequest {
  const pr = response.data?.repository?.pullRequest as PullRequest | undefined;
  if (!pr || !Array.isArray(pr.comments?.nodes)) throw new Error("cannot parse PR snapshot");
  return pr;
}

function failed(result: ReadResult, argv: readonly string[] = ["gh", "api", "graphql"]): void {
  if (result.failure) throw readFailure(result.failure);
  if (result.code !== 0) throw exitFailure(result, argv);
}

const graphql = (number: string) => [
  "api",
  "graphql",
  "-F",
  "owner={owner}",
  "-F",
  "repo={repo}",
  "-F",
  `number=${number}`,
];

export async function readPullRequest(
  number: string,
  gh: ReadRunner,
  stderr: (text: string) => void = () => {},
): Promise<{ pr: PullRequest; viewer: string | null }> {
  const response = await gh([...graphql(number), "-F", `query=@${snapshotPath}`], 60_000);
  failed(response);
  if (response.stderr) stderr(response.stderr);

  const data = parse(response.stdout);
  const pr = pullRequest(data);
  for (const { commit } of pr.commits.nodes)
    if (Array.isArray(commit.checkSuites?.nodes))
      commit.checkSuites.nodes = commit.checkSuites.nodes.filter((suite) => suite !== null);

  const viewer = data.data?.viewer?.login;
  return { pr, viewer: typeof viewer === "string" ? viewer : null };
}

export async function readEarlier<Node>(
  number: string,
  gh: ReadRunner,
  key: keyof typeof earlierQueries,
  latest: Page<Node>,
  enough: (nodes: Node[]) => boolean = () => false,
): Promise<Node[]> {
  const unreadable = new Error(`cannot parse earlier PR ${key}`);
  const cursors = new Set<string>();

  let page = latest;
  let nodes = [...latest.nodes];
  while (page.pageInfo?.hasPreviousPage && !enough(page.nodes)) {
    const cursor = page.pageInfo.startCursor;
    if (!cursor || cursors.has(cursor)) throw unreadable;

    cursors.add(cursor);
    const earlier = await gh(
      [...graphql(number), "-f", `cursor=${cursor}`, "-f", `query=${earlierQueries[key]}`],
      60_000,
    );

    failed(earlier);

    let read: Page<Node> | undefined;
    try {
      read = (JSON.parse(earlier.stdout)?.data?.repository?.pullRequest ?? {})[key];
    } catch {
      throw unreadable;
    }

    if (
      typeof read?.pageInfo?.hasPreviousPage !== "boolean" ||
      !Array.isArray(read.nodes) ||
      read.nodes.some((node) => typeof node !== "object" || node === null)
    )
      throw unreadable;

    page = read;
    nodes = [...page.nodes, ...nodes];
  }

  return nodes;
}

export type HeadNames = { checks: readonly string[]; statuses: readonly string[] };

export async function readSnapshot(
  number: string,
  gh: ReadRunner,
  stderr: (text: string) => void = () => {},
  heads: HeadNames = { checks: [], statuses: [] },
  cached: readonly Comment[] = [],
): Promise<Snapshot & { unreadable: string[] }> {
  const { pr } = await readPullRequest(number, gh, stderr);
  let page = pr.comments;
  let comments = [...page.nodes];
  const cursors = new Set<string>();
  while (page.pageInfo?.hasPreviousPage) {
    const oldest = comments[0]?.id;
    const known = oldest ? cached.findIndex((comment) => comment.id === oldest) : -1;
    if (known >= 0 && known + comments.length === pr.comments.totalCount) {
      comments = [...cached.slice(0, known), ...comments];
      break;
    }

    const cursor = page.pageInfo.startCursor;
    if (!cursor || cursors.has(cursor)) throw new Error("cannot parse earlier PR comments");

    cursors.add(cursor);
    const earlier = await gh(
      [...graphql(number), "-f", `cursor=${cursor}`, "-f", `query=${commentsQuery}`],
      60_000,
    );

    failed(earlier);
    if (earlier.stderr) stderr(earlier.stderr);

    page = pullRequest(parse(earlier.stdout)).comments;
    if (!page.pageInfo) throw new Error("cannot parse earlier PR comments");

    comments = [...page.nodes, ...comments];
  }

  const headChecks: Snapshot["headChecks"] = {};
  const unreadable: string[] = [];
  const head = pr.commits.nodes.at(-1)?.commit;
  if (head?.statusCheckRollup?.contexts.pageInfo?.hasNextPage) {
    const readers = { checks: readHeadChecks, statuses: readHeadStatuses };
    const reads = new Map<string, Set<keyof HeadNames>>();
    for (const kind of ["checks", "statuses"] as const)
      for (const name of heads[kind]) reads.set(name, (reads.get(name) ?? new Set()).add(kind));

    await Promise.all(
      [...reads].map(async ([name, kinds]) => {
        const note = (text: string) =>
          stderr(
            text
              .replace(/\n$/, "")
              .split("\n")
              .map((line) => `${name}: ${line}\n`)
              .join(""),
          );

        const settled = await Promise.allSettled(
          [...kinds].map((kind) => readers[kind](head.oid, name, gh, note)),
        );

        const errors = settled.flatMap((read) => (read.status === "rejected" ? [read.reason] : []));
        for (const error of errors) note(error instanceof Error ? error.message : String(error));

        if (!errors.length)
          headChecks[name] = settled.flatMap((read): (CheckRun | StatusContext)[] =>
            read.status === "fulfilled" ? read.value : [],
          );
        else if (
          errors.every((error) => !(error instanceof WatcherQueryError && !error.failure.retryable))
        )
          unreadable.push(name);
      }),
    );
  }

  return { pr, comments, headChecks, unreadable };
}

async function readRows(
  args: string[],
  gh: ReadRunner,
  stderr: (text: string) => void,
  width: number,
  required: readonly number[],
): Promise<(string | null)[][]> {
  const read = await gh(args, 60_000);
  failed(read, ["gh", ...args.slice(0, 3)]);
  if (read.stderr) stderr(read.stderr);

  try {
    return splitlines(read.stdout)
      .filter((line) => line.trim())
      .map((line) => {
        const row = JSON.parse(line);
        if (
          !Array.isArray(row) ||
          row.length !== width ||
          row.some(
            (field, index) =>
              typeof field !== "string" && (field !== null || required.includes(index)),
          )
        )
          throw new Error("invalid head check");

        return row;
      });
  } catch {
    throw new Error("cannot parse head checks");
  }
}

async function readHeadChecks(
  oid: string,
  name: string,
  gh: ReadRunner,
  stderr: (text: string) => void,
): Promise<CheckRun[]> {
  const args = [
    "api",
    "--paginate",
    `repos/{owner}/{repo}/commits/${oid}/check-runs?check_name=${encodeURIComponent(name)}&per_page=100`,
    "--jq",
    ".check_runs[] | [.status, .conclusion, .started_at, .completed_at, .output.title] | @json",
  ];

  const rows = await readRows(args, gh, stderr, 5, [0]);
  return rows.map(([status, conclusion, startedAt, completedAt, title]) => ({
    __typename: "CheckRun",
    name,
    status: status!.toUpperCase(),
    conclusion: conclusion ? conclusion.toUpperCase() : null,
    startedAt,
    completedAt,
    title,
  }));
}

async function readHeadStatuses(
  oid: string,
  name: string,
  gh: ReadRunner,
  stderr: (text: string) => void,
): Promise<StatusContext[]> {
  const args = [
    "api",
    "--paginate",
    `repos/{owner}/{repo}/commits/${oid}/status?per_page=100`,
    "--jq",
    ".statuses[] | [.context, .state, .description, .created_at] | @json",
  ];

  const rows = await readRows(args, gh, stderr, 4, [0, 1, 3]);
  return rows
    .filter(([context]) => context === name)
    .map(([context, state, description, createdAt]) => ({
      __typename: "StatusContext",
      context: context!,
      state: state!.toUpperCase(),
      description,
      createdAt: createdAt!,
    }));
}
