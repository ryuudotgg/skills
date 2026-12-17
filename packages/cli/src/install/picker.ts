import { join } from "node:path";
import type { DeliveryMode } from "../delivery.ts";
import { tilde, colorEnabled, painter } from "../terminal.ts";
import { agentIds, type Environment, type InstallAgent } from "./environment.ts";
import { prompts } from "./interactive.ts";
import { installationTargets, type AgentTargets } from "./targets.ts";

export async function promptAgents(
  targets: AgentTargets,
  initial: InstallAgent[],
  env: Environment,
  mode: DeliveryMode,
  firstInstall: boolean,
  verbose: boolean,
): Promise<InstallAgent[] | undefined> {
  const clack = await prompts();
  const paint = painter(colorEnabled());
  const short = tilde(env.home);
  const empty = "Select at least one agent to install Renga.";
  let details = false;

  const changes = (selected: InstallAgent[]) => {
    if (!selected.length) return [];

    const effects = {
      codex: "In Codex, you decide which Renga checks to trust.",
      claude: "Claude Code will load Renga's helpers and checks in new chats.",
      opencode: "OpenCode will load Renga's commands and checks when you reopen it.",
    };

    return [
      "",
      "  Add planning tools and remember your selection.",
      ...selected.map((id) => `  ${effects[id]}`),
      firstInstall
        ? "  Renga won't update itself, delegate tasks or manage permissions."
        : "  Keep your other settings. Unchecked agents stay as they are.",
      ...(verbose
        ? [
            short(
              `  Share skills in ${env.agents} and link ${join(env.home, ".local/bin/renga")}.`,
            ),
            ...selected.map((id) => short(`  ${targets[id].changes}.`)),
            ...installationTargets(env, targets, selected).skills.map((path) =>
              short(`  Link skills in ${path}.`),
            ),
            short(`  Save this selection in ${env.conf}.`),
          ]
        : []),
    ];
  };

  const prompt = new clack.MultiSelectPrompt({
    options: agentIds.map((value) => ({ value, label: targets[value].name })),
    initialValues: initial,
    validate: (value) => (value?.length ? undefined : empty),
    render() {
      const selected = this.value ?? [];
      if (this.state === "cancel") return "Setup canceled. Your settings are unchanged.";
      if (this.state === "submit") return "Setting up Renga...";

      const rows = this.options.map(({ value, label }, index) => {
        const checked = selected.includes(value) ? "[x]" : "[ ]";
        const row = `${checked} ${label}`;
        return index === this.cursor ? paint.cyan(`> ${row}`) : `  ${row}`;
      });

      return [
        paint.bold("Which agents should get Renga?"),
        "Add planning skills and checks that can stop risky commands.",
        mode === "prs"
          ? "Your settings still allow commits and pull requests."
          : "Renga leaves commits and publishing to you.",
        "",
        ...rows,
        ...(details ? changes(selected) : []),
        "",
        selected.length
          ? "Arrows to move · Space to toggle · Enter to install"
          : paint.yellow(empty),
        paint.dim(`D to ${details ? "hide" : "show"} changes · Esc to cancel`),
      ].join("\n");
    },
  });

  prompt.on("key", (_, key) => {
    if (key.name === "d" && !key.ctrl) details = !details;
  });

  const answer = await prompt.prompt();
  if (!answer || clack.isCancel(answer)) return undefined;

  return agentIds.filter((agent) => answer.includes(agent));
}
