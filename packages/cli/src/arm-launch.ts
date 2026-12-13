import type { Candidate, Facts } from "./arm-facts.ts";
import type { resolveArm } from "./arm-resolution.ts";

type Decision = ReturnType<typeof resolveArm>;

export function claudeArgv(model: string, effort: string, session: string) {
  return [
    "claude",
    "-p",
    "--model",
    model,
    "--effort",
    effort,
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
    "--no-session-persistence",
    "--session-id",
    session,
    "--safe-mode",
    "--settings",
    '{"disableAllHooks":true,"fastMode":false}',
    "--output-format",
    "stream-json",
    "--verbose",
  ];
}

export function unsupportedCli(candidate: Candidate) {
  const { provider, model, enforcement } = candidate;
  if (!model) return "unverified model";
  if (candidate.instance !== (provider === "claudeAgent" ? "claude" : provider))
    return "CLI cannot select that provider instance";

  if (provider === "opencode")
    return /^[a-zA-Z0-9_.][\w.-]*\/[^\s#]+$/.test(model) ? undefined : "expected provider/model";

  if (provider === "claude" || provider === "claudeAgent") {
    if (candidate.access === "scoped-write") return "Claude CLI supports readers only";
    if (enforcement !== "permissions") return "Claude CLI requires tool restrictions";
    if (!/^claude-[\w.-]+$/.test(model)) return "unsupported Claude CLI model";
    return undefined;
  }

  if (provider === "codex" && /^[\w.-]+$/.test(model)) return undefined;
  return "unsupported CLI provider or model";
}

export function standaloneLaunch(decision: Decision, facts: Facts, runId = "<run-id>") {
  const { target, effort, options } = decision;
  if (!target || facts.host === "t3" || decision.role === "implement") return null;

  if (target.transport === "native") {
    const candidate = facts.candidates.find(
      (c) =>
        c.transport === "native" &&
        c.provider === target.provider &&
        c.model === target.model &&
        c.instance === target.instance,
    );

    return {
      transport: "native" as const,
      host: facts.host,
      model: target.model,
      options,
      fresh: true,
      access: "read",
      enforcement: candidate?.enforcement,
      input: ["scope", "rubric", "evidence"],
    };
  }

  const { provider, model } = target;
  const common = { transport: "cli" as const, stdin: ["scope", "rubric", "evidence"] };
  if (provider === "codex")
    return {
      ...common,
      enforcement: "sandbox",
      argv: [
        "codex",
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--disable",
        "plugins",
        "--disable",
        "apps",
        "--disable",
        "multi_agent",
        "--disable",
        "shell_tool",
        "-c",
        'web_search="disabled"',
        "-m",
        model,
        "-c",
        "model_reasoning_effort=" + effort,
        "-c",
        "service_tier=" + (options.serviceTier ?? "default"),
        "-s",
        "read-only",
        "-",
      ],
    };

  if (provider === "opencode")
    return {
      ...common,
      enforcement: "permissions",
      argv: [
        "opencode",
        "run",
        "--standalone",
        "--archived",
        "--auto",
        "--format",
        "json",
        "-m",
        model + "#" + effort,
      ],
    };

  return { ...common, enforcement: "permissions", argv: claudeArgv(model, effort, runId) };
}
