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

On macOS or Linux, run this in a terminal with Git and curl installed. Setup needs `unzip` if it downloads Bun.

```sh
curl -fsSL https://renga.ryuu.gg/install | sh
```

Codex, Claude Code and OpenCode start checked. Press **Enter** to install for all three. Use the arrow keys and **Space** to change the selection, **D** to see what changes and **Esc** to cancel.

Start a new session in each agent you chose. In Codex, run `/hooks` and review the Renga entries before trusting them. Restart OpenCode to load its plugin.

Setup adds planning skills and checks that can stop risky commands. On a new install, you handle commits and publishing. Delegation, automatic updates and permission rule management start off. Run `renga install` to change your selection or `renga install --advanced` to change those settings.

If setup says the latest release predates this command, install from source with Bun 1.4.0 or newer. Keep the checkout in place.

```sh
git clone https://github.com/ryuudotgg/skills && cd skills && ./install.sh
```

### Set up with an agent

Paste this into your agent.

> Help me set up Renga using the [setup instructions](https://github.com/ryuudotgg/skills#agent-setup-instructions). Show me what will change and give me the command to run.

#### Agent setup instructions

1. Offer Codex, Claude Code and OpenCode together. Start with all three selected, or the saved `INSTALL_AGENTS` list on a rerun. For older installs with no list, start with the agents already present. Let the person choose any combination.
2. Show only the selected changes. Codex gets skill links in `~/.codex/skills` and four hooks in `~/.codex/hooks.json`. Claude Code gets skill links in `~/.claude/skills`, agents in `~/.claude/agents` and four hooks in `~/.claude/settings.json`. OpenCode gets a plugin, agents and commands under `~/.config/opencode`. Account for [custom paths](https://renga.ryuu.gg/reference/configuration#installer). Mention the shared skills in `~/.agents/skills`, the CLI link in `~/.local/bin` and the saved selection in `~/.agents/renga.conf`. Existing settings and personal hooks stay in place.
3. Give the person one command to run in their own terminal. Replace the list below with their choices. If Renga is already installed, use `renga install --agents` followed by the list. Never run setup, edit the settings or grant trust on their behalf.
4. After setup, walk them through the restart and trust steps above for just their agents. Check the install output for skipped files before reporting success.

```sh
curl -fsSL https://renga.ryuu.gg/install | sh -s -- --agents codex,claude,opencode
```

### Advanced setup

The [installer](https://renga.ryuu.gg/getting-started) downloads a release under `~/.local/share/renga` and supplies a private Bun runtime if needed. If you already have a checkout, run `./install.sh` there with Bun 1.4.0 or newer. Keep the checkout in place. GitHub features and updates use the GitHub CLI (`gh`).

The commands below run from the checkout. Once installed, you can also use `renga install` with the same flags. [Delivery Modes](https://renga.ryuu.gg/delivery) covers what each mode lets the agent do.

```bash
./install.sh --with prs                                                                                   # commit, push and open PRs
./install.sh --with greptile                                                                              # Greptile reviews, which switches on prs mode
./install.sh --with coderabbit                                                                            # CodeRabbit reviews, which switches on prs mode
./install.sh --with macroscope                                                                            # Macroscope reviews, which switches on prs mode
./install.sh --with linear                                                                                # Linear issue links and review status, which switches on prs mode
./install.sh --arms "claude codex"                                                                        # allow delegation to Claude and Codex
./install.sh --arms "claude codex opencode:gpt antigravity:gemini"                                        # also allow GPT through OpenCode and Gemini through Antigravity in T3
./install.sh --arms "codex:gpt,claude"                                                                    # allow both families through Codex alone
./install.sh --arms "opencode sol=openai/gpt-6.2-sol#high"                                                # use only OpenCode, pinned to this model and variant
./install.sh --auto-update notify                                                                         # say when a release is out; off never checks, on installs it
./install.sh --without greptile --without coderabbit --without macroscope --without linear --without prs  # back to hands-off
./install.sh --verbose                                                                                    # list every change, not just the summary
```

Each `--arms` value replaces the whole roster. Automatic grants apply only to the named provider and require a compatible host and model. To pin OpenCode models instead, choose them from the local catalog. An unavailable pin stays saved. Run `renga arms` to see default provider lines (`cli=`), explicit family lists (`grant=`) and exact pins (`sol=` and other tiers).

To update, run `renga update`. See [Getting Started](https://renga.ryuu.gg/getting-started#update) for release checks and rollback.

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
