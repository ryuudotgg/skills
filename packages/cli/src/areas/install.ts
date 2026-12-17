import { availableParallelism } from "node:os";
import type { Area } from "../registry.ts";

// A fixed 4 starved the 3 core macOS runner: --parallel already runs a worker per core.
const concurrentCases = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)));

export const testUsage =
  "renga test [--all | --list | <name>...] [--jobs <n>] [--budget <seconds>]";

export const updateUsage = "renga update [--check]";

export const installUsage =
  "renga install [--advanced | --agents <names>] [--with <name>]... [--without <name>]... [--arms <value>] [--auto-update off|notify|on] [--hub-url <url> [--hub-network public|tailscale|local]] [--verbose]";

export const install: Area = {
  verbs: [
    {
      name: ["install"],
      allow: false,
      usage: installUsage,
      grammar: [
        "mode   hands-off|prs",
        "with   <extension>",
        "warn   <path> (<reason>)",
        "config <path>",
        "skill  <name>",
        "agent  <name>",
        "claude add <event> <command>",
        "claude replace <event> <old> with <command>",
        "claude drop <event> <command> (<reason>)",
        "rules  <group> <summary>",
        "left   <group> <summary> (<reason>)",
        "codex  <group> <summary>",
        "codex  <path> (<reason>)",
        "left   codex <group> <summary> (<reason>)",
        "opencode <group> <summary>",
        "opencode <path>",
        "left   opencode <group> <summary> (<reason>)",
        "note   opencode <text>",
        "skip   opencode <group> <reason>",
        "note   <text>",
        "skip   <name> (<reason>)",
        "prune  <name>",
        "off    <name>",
        "unlink <name>",
        "hub    <url> (<mode>)",
        "next   <step>",
        "joining <url>, waiting for the inviting machine to accept",
        "enrolled",
      ],
      async run(args, ctx) {
        const { installVerb } = await import("../install/install.ts");
        return installVerb(args, ctx);
      },
    },
    {
      name: ["update"],
      allow: false,
      usage: updateUsage,
      grammar: [
        "updated v<old> -> v<new> <url>",
        "available v<new> <url>",
        "current v<version>",
        "refused <reason>",
      ],
      async run(args, ctx) {
        const { runUpdate } = await import("../update/update.ts");
        return runUpdate(args, this.usage, ctx.repo);
      },
    },
    {
      name: ["delivery"],
      allow: true,
      usage: "renga delivery",
      grammar: ["hands-off|prs", "<extension>"],
      async run(_args, ctx) {
        const { realpathSync } = await import("node:fs");
        const { readDelivery } = await import("../delivery.ts");
        const result = readDelivery(realpathSync(ctx.root), process.env);
        process.stdout.write(`${[result.mode, ...result.active].join("\n")}\n`);
        for (const note of result.notes) process.stderr.write(`delivery-mode: ${note}\n`);

        return 0;
      },
    },
    {
      name: ["fast-mode"],
      allow: true,
      usage: "renga fast-mode",
      grammar: ["codex=yes|no", "claude=yes|no"],
      async run(_args) {
        const { readFastModes } = await import("../fast-mode.ts");
        const result = readFastModes(process.env);
        process.stdout.write(
          Object.entries(result.modes)
            .map(([provider, on]) => `${provider}=${on ? "yes" : "no"}\n`)
            .join(""),
        );

        for (const note of result.notes) process.stderr.write(`fast-mode: ${note}\n`);

        return 0;
      },
    },
    {
      name: ["arms", "resolve"],
      allow: true,
      usage: "renga arms resolve <role> --facts",
      grammar: ["<decision>"],
      async run(args) {
        const { roles, parseFacts } = await import("../arm-facts.ts");
        const role = roles.find((name) => name === args[0]);
        if (!role || args.length !== 2 || args[1] !== "--facts") {
          process.stderr.write(`usage: ${this.usage}\n`);
          return 2;
        }

        if (process.stdin.isTTY) throw new Error("arms resolve: supply session facts on stdin");

        const facts = parseFacts(await Bun.stdin.text());
        const { resolveArm, readRouting } = await import("../arm-resolution.ts");
        const settings = readRouting(process.env);
        for (const note of settings.notes) process.stderr.write(`arms: ${note}\n`);

        const decision = resolveArm(role, facts, settings);
        const { standaloneLaunch } = await import("../arm-launch.ts");
        const result =
          facts.host === "t3"
            ? decision
            : { ...decision, launch: standaloneLaunch(decision, facts) };

        process.stdout.write(JSON.stringify(result) + "\n");
        return 0;
      },
    },
    {
      name: ["arms", "launch"],
      allow: false,
      usage: "renga arms launch <role>",
      grammar: ["<result>"],
      async run(args) {
        const { roles } = await import("../arm-facts.ts");
        const role = roles.find((name) => name === args[0]);
        if (args.length !== 1 || !role || role === "implement" || process.stdin.isTTY) {
          process.stderr.write(`usage: ${this.usage} (reader brief on stdin)\n`);
          return 2;
        }

        const { launchReader } = await import("../arms-standalone.ts");
        const result = await launchReader(role, await Bun.stdin.text());
        process.stdout.write(JSON.stringify(result) + "\n");
        return result.status === "unavailable" ? 1 : 0;
      },
    },
    {
      name: ["arms"],
      allow: true,
      usage: "renga arms",
      grammar: [
        "<family> cli=yes|no [<tier>=<provider/model>[#variant]]...",
        "grant=<provider>:<families>",
        "implementation=lead|codex|opencode",
      ],
      async run(_args) {
        const { armFamilies, grantTokens, readArms, tierTokens } = await import("../arms.ts");
        const { inactiveGrants } = await import("../arm-profiles.ts");
        const { roster, implementation, notes } = readArms(process.env);
        notes.push(...inactiveGrants(roster));

        for (const family of armFamilies.filter((family) => roster.families.includes(family))) {
          const cli = Bun.which(family, { PATH: process.env.PATH ?? "" }) ? "yes" : "no";
          const tiers = family === "opencode" ? tierTokens(roster) : [];
          process.stdout.write([family, `cli=${cli}`, ...tiers].join(" ") + "\n");
        }

        for (const token of grantTokens(roster)) process.stdout.write(`grant=${token}\n`);
        process.stdout.write(`implementation=${implementation}\n`);

        for (const note of notes) process.stderr.write(`arms: ${note}\n`);

        return 0;
      },
    },
    {
      name: ["test"],
      allow: false,
      usage: testUsage,
      grammar: [
        "ok <name> <seconds>s",
        "FAIL <name> <seconds>s",
        "flaky <file>: <test name>",
        "ok <n> suites",
        "ok <n> suites, <m> flaky",
        "FAIL <k> of <n> suites",
        "FAIL budget <seconds>s, limit <limit>s",
        "slow <seconds>s <file>",
        "<name>",
      ],
      async run(args, ctx) {
        const { runTest } = await import("../test/command.ts");
        return runTest(args, ctx);
      },
    },
  ],
  suites: [
    {
      name: "check",
      argv: ["sh", "skills/playbook/bin/renga", "check"],
      files: [],
      watch: ["**"],
      seconds: 0.2,
    },
    {
      name: "bun",
      argv: [
        "bun",
        "test",
        "--parallel",
        "--timeout=20000",
        `--max-concurrency=${concurrentCases}`,
      ],
      files: ["packages/cli/src/**/*.test.ts"],
      watch: [
        "packages/cli/src/**",
        "packages/core/src/**",
        "scripts/stubs/**",
        "skills/*/reviewer.conf",
        "skills/*/reviewer.ts",
        "skills/playbook/opencode/**",
        "apps/hub/src/**",
        "apps/hub/package.json",
        "apps/hub/compose*.yaml",
        "apps/dashboard/package.json",
        "evals/cases/plans-do-adopted/fixture/**",
        "evals/cases/plans-do-adopted/fixture/**/*.md",
        "evals/cases/plans-do-adopted/fixture/**/*.mdx",
        "evals/cases/plans-do-adopted/plans/pack.tar",
        "evals/cases/opencode-single-seats/arms",
        "evals/cases/opencode-single-seats/fixture/**",
        "evals/cases/opencode-single-seats/opencode/**",
        "install.sh",
        "agents/*.md",
        "README.md",
        "CONTRIBUTING.md",
        "skills/playbook/playbooks/*.md",
        "skills/playbook/references/codex-arms.md",
        "skills/playbook/references/opencode-arms.md",
        "skills/playbook/references/claude.md",
        "skills/playbook/references/roles.md",
        "skills/playbook/references/t3.md",
        "skills/playbook/references/rule-groups.md",
        "apps/docs/content/docs/agents/*.mdx",
        "apps/docs/content/docs/workflow/models.mdx",
      ],
      seconds: 77,
      graph: {
        sources: ["packages/cli/src/**/*.ts", "packages/core/src/**/*.ts"],
        unimported: [
          "packages/cli/src/evals/gh.ts",
          "packages/cli/src/test/preload.ts",
          "skills/*/reviewer.ts",
        ],
      },
    },
    {
      name: "core",
      cwd: "packages/core",
      argv: ["bun", "test"],
      files: ["packages/core/test/*.test.ts"],
      watch: ["packages/core/**"],
      seconds: 1,
    },
    {
      name: "typecheck",
      argv: ["bun", "run", "typecheck"],
      files: [],
      watch: [
        "packages/cli/src/**",
        "packages/core/**",
        "skills/*/reviewer.ts",
        "skills/playbook/opencode/**",
        "apps/dashboard/**",
        "apps/hub/**",
      ],
      seconds: 1,
    },
    {
      name: "lint",
      argv: ["bun", "run", "lint"],
      files: [],
      watch: [
        "packages/cli/src/**",
        "packages/core/**",
        "skills/*/reviewer.ts",
        "skills/playbook/opencode/**",
        "apps/docs/**",
        "apps/dashboard/**",
        "apps/hub/**",
        ".oxlintrc.json",
        ".oxfmtrc.json",
        "package.json",
      ],
      seconds: 1,
    },
    {
      name: "format",
      argv: ["bun", "run", "format"],
      files: [],
      watch: [
        "packages/cli/src/**",
        "packages/core/**",
        "skills/*/reviewer.ts",
        "skills/playbook/opencode/**",
        "apps/docs/**",
        "apps/dashboard/**",
        "apps/hub/**",
        "apps/docs/**/*.md",
        "apps/docs/**/*.mdx",
        ".oxlintrc.json",
        ".oxfmtrc.json",
        "package.json",
      ],
      seconds: 2,
    },
    {
      name: "stanza",
      argv: ["bun", "run", "stanza"],
      files: [],
      watch: [
        "packages/cli/src/**",
        "packages/core/**",
        "skills/*/reviewer.ts",
        "skills/playbook/opencode/**",
        "apps/docs/**",
        "apps/dashboard/**",
        "apps/hub/**",
        ".oxlintrc.json",
        ".oxfmtrc.json",
        "package.json",
      ],
      seconds: 3,
    },
    {
      name: "bootstrap",
      cwd: "apps/docs",
      argv: ["bun", "test", "./scripts/install.test.ts"],
      files: ["apps/docs/scripts/install.test.ts"],
      watch: [
        "apps/docs/app/install/**",
        "apps/docs/scripts/install.test.ts",
        "apps/docs/proxy.ts",
        "install.sh",
        "skills/playbook/bin/renga",
        "packages/cli/src/areas/install.ts",
      ],
      seconds: 2,
    },
    {
      name: "docs",
      cwd: "apps/docs",
      argv: ["bun", "--preload", "./scripts/preload.ts", "scripts/validate.ts"],
      files: [],
      seconds: 3,
      watch: [
        "apps/docs/**",
        "apps/docs/content/**/*.mdx",
        "apps/docs/content/**/*.md",
        "packages/cli/src/hooks/guards.ts",
        "packages/cli/src/deny-set.ts",
        "packages/cli/src/frontmatter.ts",
        "packages/cli/src/io.ts",
        "packages/cli/src/reviewers/declaration.ts",
        "agents/*.md",
        "skills/*/SKILL.md",
        "skills/playbook/playbooks/*.md",
        "skills/playbook/references/codex-arms.md",
        "skills/playbook/references/rule-groups.md",
        "skills/*/reviewer.conf",
      ],
    },
  ],
};
