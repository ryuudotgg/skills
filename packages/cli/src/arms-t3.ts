import type { Candidate, Facts, Identity } from "./arm-facts.ts";
import type { Choice } from "./arm-resolution.ts";

type Selection = { instanceId: string; model: string | null };
type Thread = {
  modelSelection: Selection | null;
  runtimeMode: string;
  interactionMode: string;
};

type Model = {
  id: string;
  options?: { id: string; values: (string | boolean)[] }[] | null;
};

export type T3Provider = {
  providerInstanceId: string;
  driverKind: string;
  constraints: string[];
  enabled?: boolean;
  canRunChildTask: boolean;
  canRunCrossProviderChildTask: boolean;
  runtimeModes?: string[] | null;
  models: Model[];
};

export type T3Tool = Pick<
  Candidate,
  | "instance"
  | "model"
  | "fresh"
  | "checkout"
  | "access"
  | "enforcement"
  | "runtimeModes"
  | "interactionModes"
> &
  (
    | { transport: "delegate_task" }
    | { transport: "native"; child: boolean; options: Candidate["options"] }
  );

export type T3Assignment = Pick<
  Facts,
  "writers" | "critical" | "difficulty" | "selected" | "unavailable"
>;

function delegateOptions(model: Model | undefined) {
  const options = new Map<string, (string | boolean)[]>();
  for (const { id, values } of model?.options ?? []) {
    if (options.has(id)) return {};
    options.set(id, values);
  }

  return Object.fromEntries(options);
}

export function t3Session({ providers }: { providers: T3Provider[] }) {
  function lookup(instance: string, model: string | null) {
    const matches = providers.filter((p) => p.providerInstanceId === instance);
    const provider = matches.length === 1 ? matches[0] : undefined;
    const models = provider?.models.filter((m) => m.id === model);
    const listed = models?.length === 1 ? models[0] : undefined;
    return { provider, listed };
  }

  function identify(selection: Selection | null): Identity | null {
    if (!selection) return null;

    const { instanceId, model } = selection;
    const { provider, listed } = lookup(instanceId, model);
    if (!provider) return null;

    return { provider: provider.driverKind, instance: instanceId, model: listed?.id ?? null };
  }

  function candidate(tool: T3Tool): Candidate {
    const { provider, listed } = lookup(tool.instance, tool.model);
    const runtimeModes =
      tool.transport === "native"
        ? tool.runtimeModes
        : tool.runtimeModes.filter(
            (mode) => provider?.runtimeModes?.includes(mode) ?? mode === "auto",
          );

    return {
      ...tool,
      provider: provider?.driverKind ?? "unknown",
      model: listed?.id ?? null,
      enabled: provider?.constraints.length === 0 && provider.enabled !== false,
      child: tool.transport === "native" ? tool.child : provider?.canRunChildTask === true,
      crossProvider: provider?.canRunCrossProviderChildTask === true,
      options: tool.transport === "native" ? tool.options : delegateOptions(listed),
      runtimeModes,
    };
  }

  return (
    thread: Thread,
    tools: T3Tool[],
    assignment: T3Assignment,
    active = thread.modelSelection,
  ): Facts => ({
    ...assignment,
    host: "t3",
    lead: identify(active),
    runtime: thread.runtimeMode,
    interaction: thread.interactionMode,
    candidates: tools.map(candidate),
  });
}

export function delegateMode(facts: Facts, candidate: Candidate) {
  return facts.runtime === "full-access" && !candidate.runtimeModes.includes("auto")
    ? "full-access"
    : "auto";
}

export function t3Restriction(facts: Facts, candidate: Candidate) {
  if (facts.interaction !== "default" || !["auto", "full-access"].includes(facts.runtime))
    return "T3 requires unattended execution";

  if (candidate.provider === "opencode") return "T3 cannot apply OpenCode permissions";
  if (candidate.transport !== "native") return undefined;
  if (
    (candidate.options.fastMode?.length ?? 0) > 1 ||
    (candidate.options.serviceTier?.length ?? 0) > 1
  )
    return "unverified native speed setting";

  if (candidate.provider === "codex")
    return candidate.options.serviceTier?.length === 1
      ? undefined
      : "unverified native service tier";

  if (candidate.provider === "claude" || candidate.provider === "claudeAgent")
    return candidate.model === facts.lead?.model &&
      candidate.options.effort?.length === 1 &&
      candidate.options.fastMode?.length === 1
      ? undefined
      : "Claude Agent requires the inherited model and effort";

  return "unsupported native child tool";
}

export function t3Launch({ target, effort, options, mode }: Choice) {
  if (target.transport === "cli") return null;

  if (target.transport === "delegate_task")
    return {
      tool: "delegate_task",
      args: {
        title: "<task-id>",
        clientRequestId: "<task-id>",
        task: "<brief>",
        runtimeMode: mode,
        interactionMode: "default",
        target: { providerInstanceId: target.instance, model: target.model, options },
      },
    } as const;

  if (target.provider === "codex")
    return {
      tool: "spawn_agent",
      args: {
        task_name: "<task-id>",
        message: "<brief>",
        fork_turns: "none",
        model: target.model,
        reasoning_effort: effort,
      },
    } as const;

  return {
    tool: "Agent",
    args: {
      description: "<task-id>",
      prompt: "<brief>",
      subagent_type:
        options.subagent_type === "general-purpose" ? "general-purpose" : "playbook-agent",
      run_in_background: false,
    },
  } as const;
}

export type T3Launch = NonNullable<ReturnType<typeof t3Launch>>;
