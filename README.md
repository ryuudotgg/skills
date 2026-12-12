<h1 align="center">Renga</h1>

<p align="center">
  Plan-driven skills for coding agents.
</p>

<p align="center">
  <a href="https://renga.ryuu.gg">Documentation</a>
  ·
  <a href="https://github.com/ryuudotgg/skills/issues">Issues</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge&labelColor=000000" alt="MIT License"></a>
</p>

## ✨ What Is Renga?

Renga is a set of agent skills built around plans on disk, with nothing committed or pushed for you unless you turn it on, and no slop. The skills are plain markdown backed by a Bun and TypeScript CLI, so they work in any agent that reads a skills directory. Claude Code, Codex and OpenCode have host integrations. See [Agents](https://renga.ryuu.gg/agents) for what runs where.

The foundation comes from [pstack](https://github.com/cursor/plugins/tree/main/pstack) by [Lauren Tan](https://x.com/poteto): the principle skills, the panel skills, the writing and tdd skills (technical-writing, unslop and tdd), the idea of routing work through playbooks, and the PR watcher. Portions also come from [Matt Pocock's skills](https://github.com/mattpocock/skills), and the Greptile extension builds on Greptile's [greploop](https://github.com/greptileai/skills/blob/main/greploop/SKILL.md).

## 🚀 Getting Started

Prerequisites: git, gh and Bun 1.4.0 or newer. Installing needs no Python.

```bash
git clone https://github.com/ryuudotgg/skills && cd skills && ./install.sh
```

At a terminal with no flags and `CI` unset, the installer asks for the delivery mode, whether Renga updates itself, optional reviewers and which providers can run delegated work. By default, Claude can run Claude models and Codex can run GPT models. Choose the model families each provider can use. Clear all providers to turn off delegation. Renga picks a supported model and effort for each task. You can switch the lead without changing these permissions.

When the Claude, Codex or OpenCode directory exists, it also asks for Deny, Ask, Customize or Don't manage and saves the rules level as `AGENT_RULES`. It previews rule changes, with any roster change beside them, and asks you to confirm before writing. Canceling writes nothing. With any flag but `--verbose`, or a non-terminal stdin or stdout, it skips these questions. At a terminal a flagged run still asks the hub question for `--with hub` when no hub is set, and still asks you to confirm weakening rule changes. Every run first installs the CLI's runtime dependencies from the checkout with `bun install --frozen-lockfile --ignore-scripts --production --filter @renga/cli`, which reads Bun's cache and reaches the network only for a package it does not hold.

By default nothing is staged, committed, pushed or posted for you. The installer saves each choice or flag below to `~/.agents/renga.conf` and keeps it on reruns. [Delivery Modes](https://renga.ryuu.gg/delivery) covers what each one lets the agent do.

```bash
./install.sh --with prs                                                                                   # commit, push and open PRs
./install.sh --with greptile                                                                              # Greptile reviews, which switches on prs mode
./install.sh --with coderabbit                                                                            # CodeRabbit reviews, which switches on prs mode
./install.sh --with macroscope                                                                            # Macroscope reviews, which switches on prs mode
./install.sh --with linear                                                                                # Linear issue links and review status, which switches on prs mode
./install.sh --arms "claude codex"                                                                        # restore the default providers
./install.sh --arms "claude codex opencode:gpt antigravity:gemini"                                        # also allow GPT through OpenCode and Gemini through Antigravity in T3
./install.sh --arms "codex:gpt,claude"                                                                    # allow both families through Codex alone
./install.sh --arms "opencode sol=openai/gpt-6.2-sol#high"                                                # use only OpenCode, pinned to this model and variant
./install.sh --auto-update notify                                                                         # say when a release is out; off never checks, on installs it
./install.sh --without greptile --without coderabbit --without macroscope --without linear --without prs  # back to hands-off
./install.sh --verbose                                                                                    # list every change, not just the summary
```

Each `--arms` value replaces the whole roster. Automatic grants apply only to the named provider and require a compatible host and model. To pin OpenCode models instead, choose them from the local catalog. An unavailable pin stays saved. Run `renga arms` to see default provider lines (`cli=`), explicit family lists (`grant=`) and exact pins (`sol=` and other tiers).

The installer writes Claude and Codex hooks when their tool directories exist. It replaces shipped retired hooks and leaves personal entries alone. It prints the Claude hooks block only if it refuses the settings file. When the OpenCode config directory exists, it writes a hash-tracked `plugins/renga.ts` stub that runs the guards, the session brief and the reply guard, translates `agents/` into v2 subagents and writes one slash command per skill flagged `disable-model-invocation`, leaving personal files untouched. With `AGENT_RULES` set in `renga.conf`, it writes strengthening and neutral changes to the Claude permissions, the Codex rules and the OpenCode rule groups. At a terminal it lists changes for you to confirm, all ticked. Unticking a rule group saves its override. Unticking a Claude hook saves `CLAUDE_HOOK_<TARGET>=off`; delete that line to re-enable it. Non-terminal runs leave weakening rule changes for hand edits. The [Claude Code](https://renga.ryuu.gg/agents/claude-code), [Codex](https://renga.ryuu.gg/agents/codex) and [OpenCode](https://renga.ryuu.gg/agents/opencode) pages cover wiring and trust.

To update, run `./skills/playbook/bin/renga update` from the checkout. It moves the checkout to the newest release, refusing when that release is not on main or its commit is not verified by GitHub, then reruns the installer with no flags, so your saved choices stay. It changes nothing when the checkout has local changes or commits or sits on another branch, and if the installer fails it goes back to the old release and reruns that installer, unless the checkout moved during the update, when it stops and leaves the checkout as it is. Before it goes back it saves tracked edits under `refs/skills-update/edits/` and names that ref on the refused line, and when git cannot save them it stops there, leaving the checkout on the new release. `--check` only says whether a release is waiting.

### Commands

| Command              | What it does                                                        |
| -------------------- | ------------------------------------------------------------------- |
| `/plans new [hint]`  | Survey the project, ask where the work lands, write the batch.      |
| `/plans`             | Show the frontier, the open plans nothing blocks.                   |
| `/plans do <id>`     | Branch, probe, route to a playbook, verify, hand back.              |
| `/plans review <id>` | Read the review, fix each finding, reply in bot threads.            |
| `/plans close <id>`  | File the plan with what landed.                                     |
| `/plans close`       | File each finished merged plan and clear the scratch it left.       |

## 📚 Documentation

Read the full docs at [renga.ryuu.gg](https://renga.ryuu.gg).

- [Getting Started](https://renga.ryuu.gg/getting-started)
- [The Loop](https://renga.ryuu.gg/workflow)
- [Plans](https://renga.ryuu.gg/workflow/plans)
- [Running a Batch](https://renga.ryuu.gg/workflow/running-a-batch)
- [Playbook](https://renga.ryuu.gg/workflow/playbook)
- [Delivery Modes](https://renga.ryuu.gg/delivery)
- [Reviewers](https://renga.ryuu.gg/delivery/reviewers)
- [Deny Rules](https://renga.ryuu.gg/delivery/deny-rules)
- [Hooks](https://renga.ryuu.gg/hooks)
- [Skills Catalog](https://renga.ryuu.gg/skills)
- [Configuration](https://renga.ryuu.gg/reference/configuration)

## 🤝 Contributing

To run the checks or work on the docs site, see [CONTRIBUTING.md](CONTRIBUTING.md). Report bugs on [GitHub Issues](https://github.com/ryuudotgg/skills/issues).

## 🔒 Security

If you find a security vulnerability, do not open an issue. Report it privately, as the [Security Policy](SECURITY.md) describes.

## 👥 Authors

- Ryuu ([@ryuudotgg](https://github.com/ryuudotgg))

## 📄 License

MIT, in [LICENSE](LICENSE). Some parts come from other projects, each under its own license; [NOTICE](NOTICE) lists them with their copyright lines and the paths they live in.
