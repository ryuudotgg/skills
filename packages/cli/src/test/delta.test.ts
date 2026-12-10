import { afterEach, expect, test } from "bun:test";
import { deltaLine, measure } from "./delta.ts";
import { commitFixture, createRepo, fixtureGit, writeFixture } from "./fixtures.ts";
import { removeTemporary } from "./process.ts";

const repositories: string[] = [];
afterEach(async () => {
  await Promise.all(repositories.splice(0).map(removeTemporary));
});

const sumTests = (cases: readonly string[]) =>
  ['import { expect, test } from "bun:test";', ...cases, ""].join("\n");

const helper = (last: number) =>
  `export const one = 1;\nexport const two = 2;\nexport const three = 3;\nexport const last = ${last};\n`;

test("a diff counts test cases, test lines and source lines apart", async () => {
  const repo = await createRepo();
  repositories.push(repo);

  await writeFixture(repo, "src/sum.ts", "export const sum = (a: number, b: number) => a + b;\n");
  await writeFixture(repo, "src/old.test.ts", 'test("moves untouched", () => {});\n');
  await writeFixture(repo, "src/gone.test.ts", sumTests(['test("goes", () => {});']));
  await writeFixture(repo, "src/helper.ts", helper(4));
  await writeFixture(repo, "docs/guide.md", "one\n");
  await writeFixture(
    repo,
    "src/sum.test.ts",
    sumTests(['test("adds", () => {});', 'it("drops this one", () => {});']),
  );

  await commitFixture(repo);

  await writeFixture(repo, "src/sum.ts", "export const sum = (a: number, b: number) => b + a;\n");
  await writeFixture(repo, "scripts/run it.sh", "echo run\necho done\n");
  await writeFixture(repo, "docs/guide.md", "one\ntwo\nthree\n");

  await writeFixture(repo, "src/test/logo.png", new Uint8Array([0, 1, 2, 0]));
  await fixtureGit(repo, ["mv", "src/old.test.ts", "src/new.test.ts"]);
  await fixtureGit(repo, ["rm", "-q", "src/gone.test.ts"]);

  await fixtureGit(repo, ["mv", "src/helper.ts", "src/helper.test.fixture.ts"]);
  await writeFixture(repo, "src/helper.test.fixture.ts", helper(5));
  await writeFixture(repo, "src/fixtures/sample.txt", "data\n");
  await writeFixture(
    repo,
    "src/sum.test.ts",
    sumTests([
      'test("adds", () => {});',
      "test.each([1, 2])(",
      '  "adds %d",',
      "  () => {},",
      ");",
      '  test<number>("adds typed", () => {});',
    ]),
  );

  await commitFixture(repo);

  const delta = measure(repo, "HEAD^", "HEAD");

  expect(delta).toEqual({
    cases: { added: 2, removed: 2 },
    testLines: { added: 7, removed: 3 },
    sourceLines: { added: 3, removed: 2 },
  });

  expect(deltaLine(delta)).toBe("+2 -2 test cases, +7 -3 test lines, +3 -2 source lines");
});
