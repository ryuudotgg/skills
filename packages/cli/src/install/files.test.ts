import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitFixture, createRepo, fixtureGit, writeFixture } from "../test/fixtures.ts";
import { adoptFormer, history, settleAdopted } from "./files.ts";

test("a rollback install still recognises the copy the failed release shipped", async () => {
  const repo = await createRepo();
  const installed = mkdtempSync(join(tmpdir(), "renga-installed-"));
  try {
    await writeFixture(repo, "agents/reviewer.md", "old\n");
    await commitFixture(repo);
    const old = (await fixtureGit(repo, ["rev-parse", "HEAD"])).trim();

    await writeFixture(repo, "agents/reviewer.md", "new\n");
    await commitFixture(repo);
    const failed = (await fixtureGit(repo, ["rev-parse", "HEAD"])).trim();

    await fixtureGit(repo, ["reset", "-q", "--hard", old]);
    writeFileSync(join(installed, "reviewer.md"), "new\n");

    const copy = join(installed, "reviewer.md");
    expect(await (await history(repo)).shipped("agents/reviewer.md", copy)).toBeUndefined();
    expect(await (await history(repo, failed)).shipped("agents/reviewer.md", copy)).toEqual({
      target: copy,
      bytes: Buffer.from("new\n"),
    });

    expect(
      await (await history(repo, "not-a-sha")).shipped("agents/reviewer.md", copy),
    ).toBeUndefined();
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(installed, { recursive: true, force: true });
  }
});

test("rollback prunes what only the failed release added", async () => {
  const repo = await createRepo();
  try {
    await writeFixture(repo, "agents/kept.md", "kept\n");
    await commitFixture(repo);
    const restored = (await fixtureGit(repo, ["rev-parse", "HEAD"])).trim();

    await writeFixture(repo, "agents/new.md", "new\n");
    await writeFixture(repo, "hooks/new-hook", "#!/bin/sh\n");
    await commitFixture(repo);
    const failed = (await fixtureGit(repo, ["rev-parse", "HEAD"])).trim();

    await fixtureGit(repo, ["reset", "-q", "--hard", restored]);

    const rollback = await history(repo, failed);
    expect(await rollback.deleted("agents/*.md")).toContain("agents/new.md");
    expect(await rollback.deleted("hooks/*")).toContain("hooks/new-hook");

    for (const plain of [await history(repo), await history(repo, "not-a-sha")]) {
      expect(await plain.deleted("agents/*.md")).not.toContain("agents/new.md");
      expect(await plain.deleted("hooks/*")).not.toContain("hooks/new-hook");
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a full history names an unrecognised copy as matching no committed version", async () => {
  const repo = await createRepo();
  try {
    await writeFixture(repo, "hooks/kept.sh", "kept\n");
    await commitFixture(repo);
    expect((await history(repo)).unmatched).toBe("matches no version this repo committed");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

function adoption() {
  const directory = mkdtempSync(join(tmpdir(), "renga-adopt-"));
  const former = join(directory, "former.conf");
  const path = join(directory, "current.conf");
  writeFileSync(former, "KEY=old\n");

  return { directory, former, path };
}

test("a former file is copied under its new name and dropped once the install succeeds", () => {
  const { directory, former, path } = adoption();
  try {
    const adopted = adoptFormer(former, path, (content) => content.replace("old", "new"));

    expect(readFileSync(path, "utf8")).toBe("KEY=new\n");
    expect(readFileSync(former, "utf8")).toBe("KEY=old\n");

    settleAdopted([adopted!], true);

    expect(existsSync(former)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("KEY=new\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed install removes the copy and leaves the former file", () => {
  const { directory, former, path } = adoption();
  try {
    settleAdopted([adoptFormer(former, path)!], false);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(former, "utf8")).toBe("KEY=old\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an existing destination is never overwritten and its former file is kept", () => {
  const { directory, former, path } = adoption();
  try {
    writeFileSync(path, "KEY=mine\n");

    expect(adoptFormer(former, path)).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("KEY=mine\n");
    expect(existsSync(former)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a file edited after the copy survives either outcome", () => {
  const { directory, former, path } = adoption();
  try {
    const adopted = adoptFormer(former, path)!;
    writeFileSync(former, "KEY=edited\n");
    settleAdopted([adopted], true);

    expect(readFileSync(former, "utf8")).toBe("KEY=edited\n");

    writeFileSync(path, "KEY=chosen\n");
    settleAdopted([adopted], false);

    expect(readFileSync(path, "utf8")).toBe("KEY=chosen\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a rewrite that declines the content adopts nothing", () => {
  const { directory, former, path } = adoption();
  try {
    expect(adoptFormer(former, path, () => undefined)).toBeUndefined();
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a replacement that went missing keeps the former file", () => {
  const { directory, former, path } = adoption();
  try {
    const adopted = adoptFormer(former, path)!;
    rmSync(path);

    expect(settleAdopted([adopted], true)).toEqual([]);
    expect(readFileSync(former, "utf8")).toBe("KEY=old\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("bytes that are not text are copied as they are and compared as bytes", () => {
  const { directory, former, path } = adoption();
  try {
    writeFileSync(former, Buffer.from([0x4b, 0x3d, 0xff, 0x0a]));

    const adopted = adoptFormer(former, path)!;

    expect(readFileSync(path)).toEqual(Buffer.from([0x4b, 0x3d, 0xff, 0x0a]));

    writeFileSync(former, Buffer.from([0x4b, 0x3d, 0xfe, 0x0a]));

    expect(settleAdopted([adopted], true)).toEqual([]);
    expect(existsSync(former)).toBe(true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a linked former file is adopted as the same link, not as a copy", () => {
  const { directory, former, path } = adoption();
  const shared = join(directory, "shared.conf");
  try {
    writeFileSync(shared, "KEY=shared\n");
    rmSync(former);
    symlinkSync("shared.conf", former);

    const adopted = adoptFormer(former, path, (content) => content, true)!;

    expect(readlinkSync(path)).toBe("shared.conf");
    expect(settleAdopted([adopted], true)).toEqual([adopted]);
    expect(lstatSync(former, { throwIfNoEntry: false })).toBeUndefined();
    expect(readFileSync(path, "utf8")).toBe("KEY=shared\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
