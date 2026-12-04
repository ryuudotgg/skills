import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  confValues,
  extensionVerdict,
  isActiveReviewer,
  lines,
  readDelivery,
  readDeliveryConfig,
  rewriteDelivery,
  setRuleOverrides,
} from "./delivery.ts";
import { writeFixture } from "./test/fixtures.ts";
import { removeTemporary } from "./test/process.ts";

let temporary: string;
let root: string;
let home: string;
let conf: string;

beforeEach(async () => {
  temporary = await mkdtemp(join(tmpdir(), "renga-delivery-"));
  root = join(temporary, "skills");
  home = join(temporary, "home");
  conf = join(temporary, "renga.conf");
  await mkdir(home);

  for (const [name, frontmatter] of Object.entries({
    greptile: "optional: true\nrequires: prs",
    quoted: 'optional: true\nrequires: "prs"',
    plain: "name: plain",
    spaced: "optional: true\nrequires : prs",
    nested: "optional: true\nmetadata:\n  requires: prs",
    loose: "optional: true",
  }))
    await writeFixture(root, `${name}/SKILL.md`, `---\n${frontmatter}\n---\n`);
});

afterEach(async () => {
  await removeTemporary(temporary);
});

async function delivery(content: string) {
  await writeFile(conf, content);
  return readDelivery(root, { HOME: home, RENGA_CONF: conf });
}

describe("rewriting rule levels", () => {
  test("replaces every rules line at the first old position", async () => {
    await writeFile(
      conf,
      "# kept\nAGENT_RULES=ask\nWITH=greptile\nAGENT_RULES_MERGE=off\nGREPTILE_REREVIEWS=3\nAGENT_RULES_UNKNOWN=deny\nAGENT_RULES=off\nDELIVERY=prs\n",
    );

    expect(
      rewriteDelivery(readDeliveryConfig({ RENGA_CONF: conf }), "prs", ["greptile"], {
        global: "ask",
        groups: { merge: "deny", "force-push": "off" },
      }),
    ).toBe(
      "# kept\nAGENT_RULES=ask\nAGENT_RULES_MERGE=deny\nAGENT_RULES_FORCE_PUSH=off\nWITH=greptile\nGREPTILE_REREVIEWS=3\nDELIVERY=prs\n",
    );
  });

  test("appends levels after delivery and skills when no rules line exists", () => {
    expect(
      rewriteDelivery(readDeliveryConfig({}), "hands-off", [], {
        global: "deny",
        groups: {},
      }),
    ).toBe("DELIVERY=hands-off\nWITH=\nAGENT_RULES=deny\n");
  });

  test.each(["deny", "ask", "off"] as const)("%s clears all overrides", async (global) => {
    await writeFile(
      conf,
      "DELIVERY=prs\nAGENT_RULES_MERGE=ask\n# kept\nAGENT_RULES=ask\nAGENT_RULES_UNKNOWN=off\n",
    );

    expect(
      rewriteDelivery(readDeliveryConfig({ RENGA_CONF: conf }), "prs", [], {
        global,
        groups: {},
      }),
    ).toBe(`DELIVERY=prs\nAGENT_RULES=${global}\n# kept\nWITH=\n`);
  });

  test("without a rules choice keeps the saved rule lines", async () => {
    await writeFile(conf, "AGENT_RULES=ask\nAGENT_RULES_MERGE=deny\nDELIVERY=prs\nWITH=\n");

    expect(rewriteDelivery(readDeliveryConfig({ RENGA_CONF: conf }), "hands-off", [])).toBe(
      "AGENT_RULES=ask\nAGENT_RULES_MERGE=deny\nDELIVERY=hands-off\nWITH=\n",
    );
  });
});

describe("delivery-mode case ledger", () => {
  test("no config and missing RENGA_CONF are quiet hands-off", () => {
    for (const env of [{ HOME: home }, { RENGA_CONF: conf }, { HOME: "", RENGA_CONF: "" }, {}])
      expect(readDelivery(root, env)).toEqual({ mode: "hands-off", active: [], notes: [] });
  });

  test("empty RENGA_CONF uses HOME and empty HOME has no fallback", async () => {
    await writeFixture(home, ".agents/renga.conf", "DELIVERY=prs\n");
    expect(readDelivery(root, { HOME: home, RENGA_CONF: "" }).mode).toBe("prs");
    expect(readDelivery(root, { HOME: "", RENGA_CONF: "" }).mode).toBe("hands-off");
  });

  test("relative RENGA_CONF is noted without reading it", () => {
    expect(readDelivery(root, { RENGA_CONF: "renga.conf" })).toEqual({
      mode: "hands-off",
      active: [],
      notes: ["config path is not absolute: renga.conf"],
    });
  });

  test("directory config and dangling symlink are not readable regular files", async () => {
    await mkdir(conf);
    const dangling = join(temporary, "dangling");
    await symlink(join(temporary, "missing"), dangling);

    for (const path of [conf, dangling])
      expect(readDelivery(root, { RENGA_CONF: path }).notes).toEqual([
        `${path}: not a readable regular file`,
      ]);
  });

  test.skipIf(process.getuid?.() === 0)("unreadable config", async () => {
    await writeFile(conf, "DELIVERY=prs\n");
    await chmod(conf, 0);

    expect(readDelivery(root, { RENGA_CONF: conf }).notes).toEqual([
      `${conf}: not a readable regular file`,
    ]);
  });

  const malformed = [
    ["quoted value", 'DELIVERY="prs"\n', 1],
    ["export prefix", "export DELIVERY=prs\n", 1],
    ["command injection", "DELIVERY=prs; touch marker\n", 1],
    ["unknown key", "DELIVER=prs\n", 1],
    ["leading space", " DELIVERY=prs\n", 1],
    ["duplicate key", "DELIVERY=prs\nDELIVERY=prs\n", 2],
    ["duplicate WITH", "WITH=greptile\nWITH=\n", 2],
    ["bad last line without newline", "DELIVERY=prs\nWITH=greptile\nbad line", 3],
    ["glob in WITH", "DELIVERY=prs\nWITH=*\n", 2],
    ["path escape in WITH", "DELIVERY=prs\nWITH=../playbook\n", 2],
    ["two trailing CR characters", "DELIVERY=prs\r\r\n", 1],
    ["blank line with spaces", "DELIVERY=prs\n \n", 2],
    ["malformed WITH spacing", "DELIVERY=prs\nWITH=greptile  loose\n", 2],
  ] as const;

  for (const [name, content, line] of malformed)
    test(name, async () => {
      expect(await delivery(content)).toEqual({
        mode: "hands-off",
        active: [],
        notes: [`${conf}: line ${line}: malformed`],
      });
    });

  for (const [name, suffix] of [
    ["prs with greptile", ""],
    ["reviewer setting", "GREPTILE_REREVIEWS=3\n"],
    ["reviewer named with a leading digit", "4BOT_ROLE=required\n"],
    ["invalid reviewer setting", "GREPTILE_REREVIEWS=lots\n"],
  ])
    test(name!, async () => {
      expect(await delivery(`DELIVERY=prs\nWITH=greptile\n${suffix}`)).toEqual({
        mode: "prs",
        active: ["greptile"],
        notes: [],
      });
    });

  test("CRLF config and comments and blank lines", async () => {
    expect(
      await delivery("# delivery\r\n\r\nDELIVERY=prs\r\n# extensions\r\nWITH=greptile\r\n"),
    ).toEqual({ mode: "prs", active: ["greptile"], notes: [] });
  });

  test("hands-off with greptile", async () => {
    expect(await delivery("DELIVERY=hands-off\nWITH=greptile\n")).toEqual({
      mode: "hands-off",
      active: [],
      notes: ["greptile dropped: requires DELIVERY=prs"],
    });
  });

  test("mixed extensions dedupe in order with ordered notes", async () => {
    expect(
      await delivery(
        "DELIVERY=prs\nWITH=greptile missing plain quoted prs greptile loose loose missing\n",
      ),
    ).toEqual({
      mode: "prs",
      active: ["greptile", "quoted", "loose"],
      notes: [
        "missing dropped: not installed",
        "plain dropped: not an extension",
        "prs dropped: prs is a mode, set DELIVERY=prs",
      ],
    });
  });

  test("hands-off reads spaced requires and ignores nested requires", async () => {
    expect(await delivery("DELIVERY=hands-off\nWITH=spaced nested\n")).toEqual({
      mode: "hands-off",
      active: ["nested"],
      notes: ["spaced dropped: requires DELIVERY=prs"],
    });
  });

  test("no DELIVERY defaults to hands-off and optional without requires stays active", async () => {
    expect(await delivery("WITH=loose\n")).toEqual({
      mode: "hands-off",
      active: ["loose"],
      notes: [],
    });
  });

  test("WITH before DELIVERY and final line without newline", async () => {
    expect(await delivery("WITH=greptile\nDELIVERY=prs")).toEqual({
      mode: "prs",
      active: ["greptile"],
      notes: [],
    });
  });

  test("symlinked playbook resolves the real skills root", async () => {
    const linked = join(temporary, "linked");
    await symlink(root, linked);
    await writeFile(conf, "DELIVERY=prs\nWITH=greptile\n");

    expect(readDelivery(linked, { RENGA_CONF: conf })).toEqual({
      mode: "prs",
      active: ["greptile"],
      notes: [],
    });
  });

  const verdicts = [
    ["first line must be ---", "\n---\noptional: true\n---\n", "not an extension"],
    ["unclosed frontmatter", "---\noptional: true\n", "not an extension"],
    ["trailing space on optional", "---\noptional: true \n---\n", "none"],
    ["optional outside frontmatter", "---\nname: plain\n---\noptional: true\n", "not an extension"],
    [
      "requires merely contained",
      "---\noptional: true\ndescription: requires a token\n---\n",
      "none",
    ],
    [
      "unknown requires stays unknown",
      "---\noptional: true\nrequires: other\nrequires: prs\n---\n",
      "unknown requires",
    ],
    [
      "indented duplicate requires stays unknown",
      "---\n  optional: true\n  requires: other\n  requires: prs\n---\n",
      "unknown requires",
    ],
    ["array requires", "---\noptional: true\nrequires: [prs, other]\n---\n", "unknown requires"],
    ["invalid YAML", "---\noptional: true\nrequires: [\n---\n", "unknown requires"],
    ["false optional", "---\noptional: false\n---\n", "unknown requires"],
    ["string optional", '---\noptional: "true"\n---\n', "unknown requires"],
    ["null requires", "---\noptional: true\nrequires: null\n---\n", "unknown requires"],
    ["other requires", "---\noptional: true\nrequires: other\n---\n", "unknown requires"],
    ["quoted requires", '---\noptional: true\nrequires: "prs"\n---\n', "prs"],
    ["spaced requires", "---\noptional: true\nrequires : prs\n---\n", "prs"],
    ["nested requires", "---\noptional: true\nmetadata:\n  requires: prs\n---\n", "none"],
    ["scalar metadata", "---\nplain\n---\n", "not an extension"],
    ["null metadata", "---\nnull\n---\n", "not an extension"],
    ["array metadata", "---\n- plain\n---\n", "not an extension"],
  ] as const;

  for (const [name, content, note] of verdicts)
    test(name, async () => {
      await writeFixture(root, "custom/SKILL.md", content);

      const verdict =
        note === "not an extension"
          ? "not-extension"
          : note === "unknown requires"
            ? "unknown"
            : note;

      expect(extensionVerdict(join(root, "custom/SKILL.md"))).toBe(verdict);

      for (const mode of ["prs", "hands-off"] as const) {
        const active = note === "none" || (note === "prs" && mode === "prs");
        const reason = note === "prs" ? "requires DELIVERY=prs" : note;
        expect(await delivery(`DELIVERY=${mode}\nWITH=custom\n`)).toEqual({
          mode,
          active: active ? ["custom"] : [],
          notes: active ? [] : [`custom dropped: ${reason}`],
        });
      }
    });

  test("unreadable skill is not an extension", () => {
    expect(extensionVerdict(join(root, "missing/SKILL.md"))).toBe("not-extension");
  });

  test("SKILL.md must be a file", async () => {
    await mkdir(join(root, "directory/SKILL.md"), { recursive: true });

    expect((await delivery("WITH=directory\n")).notes).toEqual([
      "directory dropped: not installed",
    ]);
  });
});

test("conf values come back in file order with the key prefix removed", () => {
  const rows = lines(
    "HUB_URL=https://first.example\r\nHUB_URL_X=other\r\nHUB_URL=\r\n# HUB_URL=commented\r\nHUB_URL=a=b\r\n",
  );

  expect(confValues(rows, "HUB_URL")).toEqual(["https://first.example", "", "a=b"]);
  expect(confValues(rows, "HUB_URL_X")).toEqual(["other"]);
  expect(confValues(rows, "HUB_NETWORK")).toEqual([]);
});

test("setRuleOverrides replaces or appends only the named keys", () => {
  const content =
    "# mine\nDELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_MERGE=ask\nAGENT_RULES_UNKNOWN=off\nAGENT_RULES_MERGE=deny\nWITH=\n";

  expect(setRuleOverrides(content, { merge: "off", "pr-review": "off" })).toBe(
    "# mine\nDELIVERY=prs\nAGENT_RULES=deny\nAGENT_RULES_MERGE=off\nAGENT_RULES_UNKNOWN=off\nAGENT_RULES_MERGE=deny\nAGENT_RULES_PR_REVIEW=off\nWITH=\n",
  );

  expect(setRuleOverrides("DELIVERY=prs", { publishing: "off" })).toBe(
    "DELIVERY=prs\nAGENT_RULES_PUBLISHING=off\n",
  );

  expect(setRuleOverrides(content, {})).toBe(content);
});

test("isActiveReviewer needs prs mode and the name in active", () => {
  const active = ["greptile", "coderabbit"];

  expect(isActiveReviewer("greptile", { mode: "prs", active, notes: [] })).toBe(true);
  expect(isActiveReviewer("macroscope", { mode: "prs", active, notes: [] })).toBe(false);
  expect(isActiveReviewer("greptile", { mode: "hands-off", active, notes: [] })).toBe(false);
});

test("the former config file is read until the installer moves it", async () => {
  const home = await mkdtemp(join(tmpdir(), "renga-delivery-former-"));
  try {
    await mkdir(join(home, ".agents"));
    await writeFile(join(home, ".agents/skills.conf"), "DELIVERY=prs\n");

    expect(readDeliveryConfig({ HOME: home })).toMatchObject({
      mode: "prs",
      path: join(home, ".agents/skills.conf"),
    });

    await writeFile(join(home, ".agents/renga.conf"), "");

    expect(readDeliveryConfig({ HOME: home })).toMatchObject({
      mode: "hands-off",
      path: join(home, ".agents/renga.conf"),
    });
  } finally {
    await removeTemporary(home);
  }
});
