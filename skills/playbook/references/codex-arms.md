# Codex arms

Read this before firing a Codex arm. The playbook skill's Codex arms section points here from every skill and playbook that names an arm.

`<model>` and `<effort>` come from this table together, never one without the other.

| tier  | `-m`            | effort   | use                                                                                |
| ----- | --------------- | -------- | ---------------------------------------------------------------------------------- |
| luna  | `gpt-6-luna`    | `low`    | mechanical work, renames, boilerplate, lookups                                     |
| terra | `gpt-6.1-terra` | `medium` | everyday implementation from a clear spec, the default                             |
| sol   | `gpt-6.2-sol`   | `high`   | hard implementation, complex reasoning, long-context investigation, GPT review     |
| astra | `gpt-6.2-astra` | `high`   | critical work only, in a seat that names it                                        |

## Fast mode

Run `../bin/renga fast-mode`, relative to this file, by its absolute path once per task, beside the transport pick. Its `codex=` line sets every Codex arm's service tier: `priority` for `yes`, `default` for `no`. Pass the tier either way, since some models default to `priority` and an unset tier is not off. Its `claude=` line belongs to the playbook skill's **Fast mode** section.

Critical work is a plan whose frontmatter says `critical: true`, or work the operator calls critical. Astra runs only on critical work and only in a seat that names it. Everywhere else sol is the top Codex tier, however hard the task, because astra costs at least twice what sol does per token.

## Roster

If the host supplies session facts, use [Role decisions](roles.md) to request a seat and brief the child.

Run `../bin/renga arms`, relative to this file, by its absolute path once per task, beside the transport pick and before any code is written. It prints a line for each allowed legacy entry, `claude`, `codex` or `opencode`, each with `cli=yes|no`, the opencode line followed by its `<tier>=<provider/model#variant>` pairs. Explicit family lists appear as `grant=<provider>:<families>` and require [session facts](roles.md). The output ends with one `implementation=lead|codex|opencode` line that **Implementation** reads. The `claude` and `codex` lines choose those families. The `opencode` line chooses the vendor of each model it maps. `cli=no` says only that the CLI is absent: a harness under **Transport** can still reach the family. Never fire a family the roster does not choose, and never ask the operator to pick one at run time.

For seats outside role decisions, fill a Claude agent or tier by these rules.

1. A tier seat goes to the first of these that is chosen and reachable: Codex, meaning the `codex` line; OpenCode, at the model the roster maps to that tier; the seat's Claude fallback, when Claude is chosen. With none, the owner does the work directly and says so in the reply.
2. A Claude agent seat runs when Claude is chosen and the agent is installed and spawnable, and otherwise drops.
3. A tier with no OpenCode model takes the nearest tier above it that has one, never one below. An astra seat with no astra model takes the sol model, and the reply says the critical seat ran at sol.

For panels follow [Panels](roles.md#panels).

### Single seats

Outside role decisions, a tier seat outside a panel has no Claude fallback.

### Implementation

Follow [Implementation](roles.md#implementation) for every writer, including unavailable and interrupted assignments. The Codex CLI invocation and the required closing instructions for its prompt are below.

## Transport

For role decisions use [T3](t3.md) or the [worker](roles.md#implementation) and [reader](roles.md#standalone-readers) instructions. Otherwise pick once per task. The first two transports run Codex.

1. Harness delegation. Some harnesses run a Codex model as a child task of this thread through their own tool, and that comes first. It qualifies when it can run the tier's model at the tier's effort, starts the child in this checkout on its branch, runs it without sending approvals to the operator, and reports when the child finishes. Fire each exec arm through it, per **Through a harness**. An arm whose model it cannot run takes the CLI.
2. The Codex CLI. Otherwise run `command -v codex` and fire arms per **Through the Codex CLI**.
3. Neither. Outside role decisions follow **Roster** rule 1.

For a legacy OpenCode seat use the model from **Roster** or **Implementation** and follow [OpenCode arms](opencode-arms.md).

## The review arm

For handback on every host, use [Diff review](roles.md#diff-review) and [Later passes](roles.md#later-passes). Those roles use the selected launch. The tier fallback order and retry rules here apply only outside role decisions.

## Through a harness

These hold for any harness. Each subsection below maps them onto one harness's fields.

- One delegation call per arm. The slug is its title and, when the tool takes one, its idempotency key. A call that errors without returning a task is retried once with the same key. A fresh slug is a deliberate new attempt, once the old task has ended or been cancelled.
- Pick the mode that runs unattended, even when the harness's read only sandbox is a different one. An arm waiting on an operator approval has stalled.
- The owner keeps working on what does not need the result, then ends the turn, and polls nothing. When a completion notice would wake the owner's thread, a Claude Task subagent firing an arm blocks on the result in the call instead.
- The child starts in this thread's checkout, on its branch. A seat's `-C` becomes an absolute path stated in the prompt. `-o`, the `.log` and `/tmp/codex` drop out. The arm's output is the child's final message as the harness reports it, and the child's transcript is the record. A running task with no result yet is not missing output.
- The child runs the operator's hooks, since `AGENT_HOOKS=0` cannot reach it. The reply guard can make it rewrite its last message, so when the output reads like a fragment of a longer reply, read the child's transcript.
- A seat's `-s read-only` means the prompt ends with the read only block below, verbatim. Only the prompt enforces it when the child's sandbox can write. `-s workspace-write` means the implementation block at the end of this file, unchanged.

```
Read only. Create, edit, move and delete no file. Run no install, build, test, formatter, or git command that writes.
A hook may list comment lines in this tree or ask for a fix. Those lines are the owner's work in progress, so leave every file untouched and restate your reply.
Run no gh or stacking tool command. Start no subagent, child task or other model run. Never kill or restart a process this run did not start.
```

The block ends every read only prompt on every transport: a harness child, a Codex CLI exec arm and an OpenCode arm.

### T3 Code

Follow [Choose a T3 child](t3.md) for discovery, launch arguments and completion. Keep the read only block above in each reader brief.

## Through the Codex CLI

```
mkdir -p /tmp/codex
AGENT_HOOKS=0 codex exec -m <model> -c model_reasoning_effort=<effort> -c service_tier=<tier> -s read-only -C <abs working directory> \
  -o /tmp/codex/<slug>.md - > /dev/null 2> /tmp/codex/<slug>.log <<'PROMPT'
<self contained prompt>
PROMPT
```

- Never `--json`.
- Always pass `-o` to an exec arm. Stdout carries only the final message, stderr the whole session. Keep the redirects separate.
- Use `-s read-only` unless edits require `-s workspace-write`. A read only arm keeps `AGENT_HOOKS=0`, otherwise the reply guard rewrites its final message and `-o` keeps only the rewrite. A `workspace-write` arm drops the prefix so the edit hooks still see its changes.
- Codex never truncates stale exec output. Before rerunning, delete both output files or take a fresh slug.

## Rules for every arm

- Pin effort per tier, `high` for review. A brief may name a higher value for one run. Never default to `xhigh`.
- Use a single-use kebab-case `<task>-<role>` slug with a plan id or short task name. Give parallel arms separate slugs.
- For an incomplete writer follow [Implementation](roles.md#implementation). For a failed reader report the error and follow the calling skill's retry limits. Outside role decisions retry a failed read once with a fresh slug. For an inadequate read outside role decisions, try one fresh reader a tier up within the allowed tiers, then report any remaining gap.
- A seat whose family is not chosen or not reachable follows **Single seats** outside role decisions. Report the substitution.
- Give sol or astra the filled reviewer template and a read only seat for a review with instructions.
- Make the prompt stand alone. Codex sees none of this conversation. Restate every constraint, file path and acceptance criterion. Use absolute paths. For mechanical work, specify the exact transformation and file set.
- Tell the writer to start no children. End every implementation prompt with the block below, verbatim. Audit identifies writers by this exact suffix.

```
The branch is already the right one: work on it as checked out and create none.
Leave every change unstaged. Run no git add, git commit, git push, gh, gt or any other stacking tool command. Create no worktree.
Use the package manager the lockfile names and add no competing lockfile.
Never kill, restart or hijack a process, server or database this run did not start.
Change only what this brief names. Where the brief is ambiguous against the file on disk, stop and report instead of guessing.
Intent lives in names, types and assertions, never in comments. The one comment that survives names an external constraint, a landmine, or why the obvious approach lost.
No em dash, en dash or hyphen used as a dash, in code, strings or copy.
Where it is unclear where something lands (which surface, which tab, public or private, who can see it), stop and say so.
Never write to production data.
```

Read each result, review the diff and write your own summary.
