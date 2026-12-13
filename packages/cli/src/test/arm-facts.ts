import type { Candidate, Facts } from "../arm-facts.ts";

export const opus = { provider: "claude", instance: "a", model: "claude-opus-5-5" };
export const sol = { provider: "codex", instance: "b", model: "gpt-6.2-sol" };
export const astra = { ...sol, model: "gpt-6.2-astra" };
export const lead = { ...sol, model: "gpt-6.3-astra" };

export function candidate(identity: typeof sol): Candidate {
  return {
    ...identity,
    transport: "delegate_task" as const,
    enabled: true,
    child: true,
    crossProvider: true,
    fresh: true,
    checkout: true,
    access: "read" as const,
    enforcement: "sandbox" as const,
    options: {
      [identity.provider === "codex" ? "reasoningEffort" : "effort"]: ["low", "medium", "high"],
    },
    runtimeModes: ["auto"],
    interactionModes: ["default"],
  };
}

export const facts: Facts = {
  host: "t3" as const,
  lead,
  writers: [],
  critical: false,
  difficulty: "normal" as const,
  runtime: "auto",
  interaction: "default",
  candidates: [candidate(opus), candidate(sol)],
  selected: [],
  unavailable: [],
};
