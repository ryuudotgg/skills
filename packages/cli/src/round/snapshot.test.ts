import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { facts } from "../../../../skills/greptile/reviewer.ts";
import {
  acceptanceCases,
  failure,
  fixture,
  now,
  response,
  reviewerInput,
  success,
  withNullSuites,
} from "./fixtures.ts";
import { presence } from "./presence.ts";
import { runRound } from "./round.ts";
import { commentsQuery, readPullRequest, readSnapshot, snapshotQuery } from "./snapshot.ts";

test("main snapshot worst case node count stays below GitHub's limit", () => {
  const parents = [1];

  let pageSize = 1;
  let nodes = 0;
  for (const token of snapshotQuery.matchAll(/\b(?:first|last)\s*:\s*(\d+)|[{}]/g))
    if (token[1]) pageSize = Number(token[1]);
    else if (token[0] === "{") {
      const count = parents.at(-1)! * pageSize;
      parents.push(count);
      nodes += count;
      pageSize = 1;
    } else parents.pop();

  expect(parents).toEqual([1]);
  expect(nodes).toBeGreaterThan(20_000);
  expect(nodes).toBeLessThan(500_000);
});

test("earlier comments retain updatedAt", () => {
  expect(commentsQuery).toContain("createdAt updatedAt");
});

for (const [heads, output] of [
  ...[
    failure("head checks failed"),
    success("invalid"),
    success("[1,null,null,null,null]"),
    success('["completed",null,null,null,1]'),
  ].map((output) => [{ checks: ["approval"], statuses: [] }, output] as const),
  ...[
    failure("head checks failed"),
    success('["approval",1,null,"2026-09-28T12:00:00Z"]'),
    success('["approval","success",null,null]'),
  ].map((output) => [{ checks: [], statuses: ["approval"] }, output] as const),
])
  test(`head checks failure leaves the name unread ${output.stdout || output.stderr}`, async () => {
    const pr = structuredClone(acceptanceCases[0]!.pr);
    pr.commits.nodes.at(-1)!.commit.statusCheckRollup!.contexts.pageInfo = { hasNextPage: true };
    let calls = 0;
    let notes = "";

    const snapshot = await readSnapshot(
      "18",
      async () => (++calls === 1 ? success(response(pr)) : output),
      (text) => {
        notes += text;
      },
      heads,
    );

    expect(snapshot.headChecks).toEqual({});
    expect(snapshot.unreadable).toEqual(["approval"]);
    expect(snapshot.pr).toEqual(pr);
    expect(notes).toMatch(/head checks/);
    expect(calls).toBe(2);
  });

const temporary: string[] = [];

afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true });
});

const suites = [
  { createdAt: "2026-09-28T11:59:50Z", app: { slug: "greptile-apps" } },
  { createdAt: "2026-09-28T11:58:50Z", app: null },
];

test("the snapshot omits null check suites on every commit", async () => {
  const pr = structuredClone(acceptanceCases.find((entry) => entry.name === "absent")!.pr);
  const head = pr.commits.nodes[0]!.commit;
  head.checkSuites.nodes = suites;
  pr.commits.nodes.unshift({
    commit: { ...head, oid: "b".repeat(40), checkSuites: { nodes: suites.toReversed() } },
  });

  const clean = JSON.parse(response(pr));
  const expected = clean.data.repository.pullRequest;
  expected.commits.nodes.unshift({ commit: { ...head, oid: "c".repeat(40), checkSuites: null } });

  const read = await readPullRequest("18", async () =>
    success(withNullSuites(JSON.stringify(clean))),
  );

  expect(read.pr).toEqual(expected);
});

for (const [label, nodes, committedDate, expected] of [
  [
    "mixed",
    suites,
    "2026-09-28T11:57:00Z",
    "coderabbit absent\ngreptile unavailable no-start\nhandback greptile unavailable no-start\n",
  ],
  [
    "all null",
    [],
    "2026-09-28T11:59:30Z",
    "coderabbit wait check-appear\ngreptile wait check-appear\nwait\n",
  ],
] as const)
  test(`both reviewers ignore null check suites (${label})`, async () => {
    const value = fixture(["greptile", "coderabbit"]);
    temporary.push(value.temporary);

    const pr = structuredClone(acceptanceCases.find((entry) => entry.name === "absent")!.pr);
    const head = pr.commits.nodes[0]!.commit;
    head.committedDate = committedDate;
    head.checkSuites.nodes = [...nodes];

    const gate = async (stdout: string) => {
      value.deps.gh = async () => success(stdout);
      return runRound(["gate", "18"], value.deps);
    };

    const clean = await gate(response(pr));
    expect(clean.stdout).toBe(expected);
    expect(await gate(withNullSuites(response(pr)))).toEqual(clean);
  });

test("all pages feed paid and since, newest page only feeds presence and scores", async () => {
  const pr = structuredClone(acceptanceCases.find((entry) => entry.name === "absent")!.pr);
  pr.comments.pageInfo = { hasPreviousPage: true, startCursor: "123" };
  const old = {
    author: { login: "greptile-apps" },
    body: "Confidence Score: 5/5",
    createdAt: now,
    updatedAt: now,
  };

  const earlier = {
    comments: {
      pageInfo: { hasPreviousPage: false, startCursor: "0" },
      nodes: [old, { author: null, body: " @greptileai ", createdAt: now }],
    },
  };

  const calls: { args: readonly string[]; deadline: number }[] = [];
  const snapshot = await readSnapshot("18", async (args, deadline) => {
    calls.push({ args, deadline });

    return success(
      JSON.stringify({ data: { repository: { pullRequest: calls.length === 1 ? pr : earlier } } }),
    );
  });

  const input = reviewerInput(pr, { now, snapshot });

  expect(facts(input)).toMatchObject({ paid: 1, score: null });
  expect(presence(snapshot, input.declaration, now).seen).toBe(false);
  expect(snapshot.pr.comments.nodes).toHaveLength(0);
  expect(snapshot.comments).toHaveLength(2);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.args).toEqual([
    "api",
    "graphql",
    "-F",
    "owner={owner}",
    "-F",
    "repo={repo}",
    "-F",
    "number=18",
    "-f",
    "cursor=123",
    "-f",
    `query=${commentsQuery}`,
  ]);

  expect(calls.map((entry) => entry.deadline)).toEqual([60_000, 60_000]);
});

test("score reader queried again; no pagination when newest comments are complete", async () => {
  let calls = 0;
  await readSnapshot("18", async () => {
    calls += 1;
    return success(response(acceptanceCases[0]!.pr));
  });

  expect(calls).toBe(1);
});

for (const broken of [
  failure("partial triggers"),
  success("invalid earlier page"),
  success('{"data":null}'),
])
  test(`earlier comment page failure waits ${broken.stdout || broken.stderr}`, async () => {
    const value = fixture(["greptile", "thirdbot"], ["greptile", "thirdbot"]);
    temporary.push(value.temporary);
    const pr = structuredClone(acceptanceCases[0]!.pr);
    pr.comments.pageInfo = { hasPreviousPage: true, startCursor: "old" };

    let calls = 0;
    value.deps.gh = async () => (++calls === 1 ? success(response(pr)) : broken);
    const result = await runRound(["gate", "18"], value.deps);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("greptile wait unreadable\nthirdbot wait unreadable\nwait\n");

    expect(result.stderr).toStartWith("round: ");
    expect(calls).toBe(2);
  });

for (const cursor of [null, "same"])
  test(`malformed or repeated pagination cursor ${cursor}`, async () => {
    const pr = structuredClone(acceptanceCases[0]!.pr);
    pr.comments.pageInfo = { hasPreviousPage: true, startCursor: cursor };

    await expect(readSnapshot("18", async () => success(response(pr)))).rejects.toThrow(
      "cannot parse earlier PR comments",
    );
  });

test("earlier triggers invalidate a newer-page score", async () => {
  const pr = structuredClone(acceptanceCases.find((entry) => entry.name === "seen-push")!.pr);
  const input = reviewerInput(pr, { now });
  input.snapshot.comments = [
    { author: null, body: "@greptileai", createdAt: now },
    ...pr.comments.nodes,
  ];

  expect(facts(input)).toMatchObject({ paid: 1, score: null });
});
