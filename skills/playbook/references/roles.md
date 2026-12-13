# Role decisions

Run `../bin/renga arms resolve <role> --facts` by absolute path. Send one JSON object on standard input. The command reads the local roster and returns one decision. It starts no child. Repeat the request when the lead, writers, permissions or catalog change.

## Local permission

Only the saved `ARMS_ROSTER` grants access. An absent row allows Claude through Claude and GPT through Codex. An empty row grants no access. A token such as `codex:gpt,claude` allows both families on that provider alone. Use one list per provider. Keep exact OpenCode tier pins separate from automatic grants on that provider.

Plain `renga arms` lists automatic grants as `grant=<provider>:<families>`. A roster entry with `cli=no` still grants access. The executable was missing from PATH. Check native availability separately. Callers without session facts use only the legacy family lines. A grant adds a legacy line only if it permits that family's original models. Change grants in the installer or replace the whole roster with `--arms`. A host without session facts cannot use a grant outside the legacy lines.

## Session facts

Use the active model and provider instance. Resolve aliases and inherited models first. Set an unknown lead or model to `null`. List everyone who wrote the change in `writers`, including the lead if it wrote code. Use empty arrays for missing lists.

```json
{
  "host": "t3",
  "lead": {"provider": "codex", "instance": "main", "model": "gpt-6.3-astra"},
  "writers": [],
  "critical": false,
  "difficulty": "normal",
  "runtime": "auto",
  "interaction": "default",
  "candidates": [{
    "provider": "claude", "instance": "reader", "model": "claude-opus-5-5",
    "transport": "delegate_task", "enabled": true, "child": true,
    "crossProvider": true, "fresh": true, "checkout": true,
    "access": "read", "enforcement": "permissions",
    "options": {"effort": ["high"], "fastMode": [false, true]},
    "runtimeModes": ["auto"], "interactionModes": ["default"]
  }],
  "selected": [],
  "unavailable": []
}
```

Use `t3`, `claude`, `codex` or `opencode` for the host. Set difficulty to `trivial`, `normal` or `hard`. Keep a critical plan critical. Send no credentials, config, prompts, diffs, approval or quality claims.

Each candidate describes one observed launch. Supply the provider driver and actual instance ID, supported options and modes, and access to this checkout. Use `native`, `delegate_task` or `cli` for transport. Report access as `read`, `scoped-write` or `none` and enforcement as `sandbox`, `permissions` or `prompt`. A prompt alone cannot enforce a sandbox. Report a route without a speed control only if it cannot enable fast mode implicitly. Omit routes that cannot deliver the evidence under the host's restrictions.

Restrict candidates to a target the user names. For another seat in the same assignment, include previous targets in `selected`. Each entry there and in `unavailable` has only the four target fields, `provider`, `instance`, `model` and `transport`.

## Brief the chosen child

Use the returned `target`, `effort` and `options` together. Keep the CLI's `family`, `independence`, `reason` and `excluded` report. Never infer a family from a provider or choose another route yourself. Follow the host's launch rules and permission ceiling.

Give each child its own scope, evidence, permitted actions, quality requirement, success criteria, result format and owner. Use an agent alias only if its actual model, effort and tools meet the decision.

| Role | Brief |
| --- | --- |
| `review`, `second-review`, `panel` | Read the change against the rubric and report each finding with evidence. Keep each seat separate. |
| `validate`, `dismiss` | Check the proposal or disputed finding against the stated constraints. Name a failure case or give the evidence against it. |
| `explain`, `synthesize` | Trace the evidence. Give a synthesis only the reports it must reconcile. |
| `design`, `explore`, `comments`, `implement` | Use the [worker brief](#worker-brief). |

Start each reader fresh. Never fork or resume the author, include conversation history or private reasoning, or pass along sibling conclusions to independent readers. Give a synthesis the reports it must reconcile. Omit intent for a cold read. A later pass gets only the permitted review record and the change. Readers may not edit, run mutating commands, start children or trigger remote actions. The owner handles delivery under [Delivery](delivery.md).

## Panels

1. Read `renga arms` and collect [session facts](#session-facts). Keep the skill's four briefs separate. Label them A through D and give each the same eligible catalog. For a code review include the actual writers.
2. Resolve one `panel` seat at a time with `renga arms resolve panel --facts`. Start with empty `selected`. Save each decision with the facts that produced it. Append its target, including repeats, before resolving the next brief. The resolver prefers a new known family, then a distinct model, then a fresh context on a repeated model. Keep the high effort requirement even with one family. Stop at four seats or a null target.
3. Launch the assigned readers together through [T3](t3.md) or [Standalone readers](#standalone-readers). Use a fresh task or run ID per brief. For standalone launches narrow each decision's original facts to its chosen candidate. For inline readers supply the scoped contents and rubric. Keep the cold brief free of intent on every transport. Keep each report private until synthesis. A reader may explicitly report no findings. An empty reply or model mismatch is a missing report.
4. [Verify each result](#report-the-result). A failure leaves that brief missing. Only if the host permits a replacement, resolve the same brief with the other assignments in `selected` and the failed routes in `unavailable`. Never add a fifth seat or count two reports for one brief.
5. In the verdict list each brief, selected and actual model, family, enforcement and result. Explain exclusions, substitutions and every missing report. Give separate totals for panel launches and verified panel reports. Exclude earlier work such as grounding and explanation. Under **Families** list and count each known lineage among verified reports once, across all providers. Two providers serving GPT still count as one family. Label unknowns separately. Identify any simulated results and keep them separate from live evidence. Say when only one family reported. With no verified report, use the skill's direct fallback and say why no independent reader reported.

## Design opinion

For a single opinion, resolve `design` against the lead. Give a fresh reader the proposal, constraints and relevant code through [T3](t3.md) or [Standalone readers](#standalone-readers). Ask for a concrete failure case or evidence that the proposal holds. [Verify the result](#report-the-result) and report the reader and judgment before any edit. If no reader completes, assess it directly and disclose why. Stop there for a design question. Only the caller can authorize implementation.

## Worker brief

Keep sequential work, a single file and quick lookups with the lead unless the route or operator assigns a worker. For each assignment resolve the role with current facts. In T3 follow [Choose a T3 child](t3.md). Elsewhere use [Standalone readers](#standalone-readers) for read roles. A missing alias never rules out an equivalent fresh child.

Give each worker the owner, one question or change, the allowed paths and evidence, the selected model and effort, permitted actions, success check and expected result below. Keep the worker on its assigned step. It starts no children, changes no branch, creates no checkout and leaves delivery to the owner. Preserve stricter tool limits. Report prompt restrictions as `prompt`.

For `design`, `explore` and `implement`, require a full [playbook](../SKILL.md) read first. When the worker lacks file access, include the complete file in its instructions. For an inline reader, build `rubric` from the file on disk and the assignment. For example, a Node script can read the file with `readFileSync(path, "utf8")` and serialize the request with `JSON.stringify`. If you cannot supply the full text, report the worker unavailable. Never send an abridged copy. A `comments` reader needs only the comment rubric and scoped evidence.

| Role | Access and minimum effort | Assignment and result |
| --- | --- | --- |
| `design` | read, high | Test the proposal against the named constraints before implementation. Recommend a choice with evidence and a failure case. |
| `explore` | read, low | Trace the assigned question through the supplied files. Return the answer, locations, evidence and any gap. A qualifying Explore tool can take this role. |
| `comments` | read, medium | Use the [comment rubric](../../no-comments/references/reader.md) and its report format, including for `comment-sicko`. Only the owner acts on findings. |
| `implement` | scoped-write, low for trivial work, medium normally, high for hard or critical work | Give the data shape, writable files and tests. Return the decision, changed paths, checks and results, remaining work and a suggested commit message. Leave edits unstaged. |

Keep unrelated scopes separate. For each decision record the launch ID, selected and actual model, family, effort, enforcement and verified result or failure. Check the diff against the assigned paths. If a design or exploration reader cannot run, report the gap and do the work directly where allowed. For comments follow [no-comments](../../no-comments/SKILL.md).

### Implementation

Run `../bin/renga arms` by absolute path before any edit. The lead writes unless one of these applies.

1. A configured writer (`implementation=codex` or `implementation=opencode`) owns all implementation edits including tests. Reproduction, instrumentation and design sketches stay with the lead. If the CLI reports that the provider needs session facts, use that provider with facts even when the legacy line says lead.
2. The operator explicitly assigns a worker. Restrict candidates to that assignment within the configured permissions.
3. The M or L checkpoint identifies independent slices. Give each writer disjoint paths, including tests. The lead takes one slice unless a configured provider owns them all.

Resolve `implement` for each delegated slice, even with an empty catalog. Record status, staged and unstaged diffs and untracked contents for its paths before dispatch. End the brief with the verbatim [implementation instructions](codex-arms.md#rules-for-every-arm) for the writer. The owner checks each diff and integrates the results. Keep every actual writer for [Diff review](#diff-review).

In T3 use the returned launch. Outside T3, `arms launch` is for readers only. A successful standalone writer decision has a target and null launch. Use that exact model and options with a fresh native child, [Codex exec](codex-arms.md#through-the-codex-cli) with `-s workspace-write` and edit hooks enabled, or [OpenCode v2](opencode-arms.md) with the write permission set. Offer only routes that can apply those settings in this checkout. Pass model arguments literally.

- **Unavailable before launch.** If no transport can start the configured writer, verify no write occurred. Unless the host or operator forbids direct work, send this message before touching code or tests. `"<writer> is unavailable because <reason>. I'll write the change and tests myself."` On noninteractive hosts also print the decision with the final preflight status check so it is visible before the first edit. Never substitute another provider.
- **Interrupted or incomplete.** Once a writer may have started, inspect its result and compare its paths with the recorded state. Treat a failed check, an out of scope edit or an unverifiable result as incomplete even after a successful exit. Preserve partial work. Report the failure, changed files and unfinished checks. Stop that assignment. Never resume it, retry it with another writer or finish it as the lead.
- **Completed.** Verify the result and tests. A new fix for a subsequent review finding follows the same writer rules.

## Diff review

Use the same steps for a plan and an ad hoc change.

1. After the last implementation edit, collect [current facts](#session-facts). Include every actual author in `writers`, including a delegated writer and the lead only if it contributed edits. Use the lead when no writer is supplied. For an unknown model keep its identity with `model: null`. A plan brief previews seats. Resolve them again at launch.
2. Request `review` with the full catalog of available routes. A plan's brief sets the count (one for XS or S, two for M or L). Otherwise request one unless the route names another seat. For two, resolve `second-review` with the primary target in `selected` if assigned. Give both readers separate fresh contexts and the same evidence. Never count a design opinion, a writer's session or a comment sweep.
3. With `GIT_OPTIONAL_LOCKS=0`, collect `git status --porcelain --untracked-files=all`, `git diff HEAD` for staged and unstaged work together, and every untracked file in full. For paths with both kinds of edits, also include `git diff --cached` and `git diff` separately so one edit cannot hide the other. For inline readers include the unchanged caller or test context needed to judge the change. Leave the index untouched and avoid base branch diffs. For a review explicitly scoped to files or a diff, give only that scope. Exclude secrets and unrelated material. Report any missing essential evidence and stop that launch.
4. Fill [the reviewer template](../../interrogate/references/reviewer-prompt.md) with the intent, change, [rubric](../../interrogate/references/rubric.md) and [quality checks](../../interrogate/references/code-quality-review.md). Omit Earlier Passes on the first read and intent on a cold read. Require severity, confidence, location, evidence and a proposed fix for every finding, or an explicit clean result.
5. Start the returned launches through [T3](t3.md) or [Standalone readers](#standalone-readers). Keep a distinct task or run ID for each. Verify each [result](#report-the-result) against its original decision. Report the writers and each reader's role, selected and actual model, family, enforcement, independence and findings. Distinguish another family, a fresh read by the same family and unknown lineage. If no reader completes, do a direct read and report **no second reader** and why. Never count a missing result or direct read as independent.

## Later passes

Only a behaviour fix forced by a review finding gets another pass. Stop if only nits remain. Count the initial readers together as pass one. Stop at three passes in all, or five on a critical plan or while an open id concerns security, auth, data or concurrency.

Keep the ledger in the owner's thread. Assign stable ids (`S1`, `S2` and so on) in finding order across readers and passes. Keep severity, location, claim and last verdict on each line. Answer each id with `fixed` and the file or test, `disagree` and contrary evidence, or `declined` with the reason and follow-up under [Review triage](review-triage.md).

Before the fix and again after rerunning the standing checks, record both the staged and working trees. Use a temporary index to preserve the operator's staging. From the repo root, pass only the fix's exact file paths, including tests and both sides of renames. Omit a path from a snapshot if absent from both the index and disk then. Exclude secrets and unrelated material as in step 3.

```sh
snapshot() (
  set -eu
  copy=$(mktemp)
  trap 'rm -f "$copy"' EXIT
  cp "$(git rev-parse --git-path index)" "$copy"
  export GIT_INDEX_FILE="$copy" GIT_LITERAL_PATHSPECS=1
  git write-tree
  if [ "$#" -gt 0 ]; then git add -A -- "$@"; fi
  git write-tree
)
```

Compare the first tree from each snapshot for staged fixes and the second for working tree fixes. For each pair run `git --literal-pathspecs diff <before> <after> -- <fix paths>` with the full list of fix paths. Label both patches in `fixDiff`, omitting empty or identical patches. Inspect the evidence for secrets and unrelated changes within those files too. Stop the launch if a fix is missing or cannot be shared safely.

Run only `review`, in a fresh context on the original primary target. Refresh the facts, including the fix's writers, and restrict candidates to that route. Stop if the target or effort changes. Give the reader only the ledger, open ids and filtered fix diff inline, with the same rubric and quality checks. For standalone readers use the evidence names `ledger`, `openIds` and `fixDiff` in Earlier Passes and Code Under Review. Keep fixed ids open until confirmed. Ask it to confirm or reopen fixes, answer disputed ids and report new findings. Never repeat the second seat or resume a reader.

If the primary is unavailable, stop. For a transient failure on a still eligible target, the host may allow one fresh attempt on that same target. Report the failure if it persists. Finish before any babysit fix round. Include the ledger, both sides of each open or disputed id, any unreviewed fix and whether the cap stopped review. The cap grants no approval.

## Standalone readers

In standalone Codex, Claude Code and OpenCode, use the decision's `launch` for reader roles. Read `renga arms` first. Probe native tools and installed CLIs only for providers the roster allows. Antigravity requires T3. On standalone hosts omit it without probing any CLI for that grant. Check that the host permits the CLI to sign in and reach its provider. Omit any route the host forbids. Prefer a fresh native child for the same target. For inline readers set `checkout: true` when the owner can supply all required checkout evidence within scope. The CLI starts in an empty directory by design. If essential evidence is missing, exclude the route and say what was missing.

For CLI candidates use the local default instance named `claude`, `codex` or `opencode`. Omit the candidate if the task requires another account or profile. For the Claude CLI see [Claude readers](claude.md).

Run `../bin/renga arms launch <role>` by absolute path from the checkout. Send a JSON object on stdin with these fields.

- `facts` holds the same session facts with only the chosen candidate in `candidates`. The command checks the local roster again.
- `scope` lists the evidence names, for example `["diff", "src/new.ts", "test/new.test.ts"]`.
- `evidence` maps each name to the actual text. Include untracked files in full. Stop if you cannot supply essential material safely. Leave out secrets, private config and unrelated history.
- `rubric` gives the task, success criteria and reply format.

Invalid input fails on stderr before dispatch. Each valid call has a new `runId`. Count a CLI launch only when `launched` is true, even if its result is unavailable. A failed preflight starts no reader. Count a native launch only when the host starts the child. For `prepared`, call the host's native child tool with the returned model, options and prompt in a fresh context. Apply the reported access limits. Verify the child's ID, actual model and nonempty final reply before counting it. A native child needs no CLI.

For a CLI target the command runs the argument array directly. Each CLI starts in an empty directory. Codex skips the user configuration, disables plugins, apps, child agents, shell and web search, uses its read-only sandbox and verifies the model and effort from the new thread's rollout. OpenCode requires v2 and a private server. Its inline reader denies every tool and checks the final assistant message in that session's export. Count only `completed`. Report `unavailable`, interruption or missing output as a failed attempt. The command never retries or launches a writer.

## Report the result

A malformed request fails with a diagnostic. A successful decision with `target: null` means no eligible child. Report why and use only the calling skill's permitted direct fallback. For a writer follow [Implementation](#implementation), including the preflight message. A direct pass gives no independent review.

Check the actual model, family, enforcement and completion against the assignment. Report substitutions and missing results. An assignment alone proves no work completed. Retry only when the host permits it. Put failed routes in `unavailable` when choosing a replacement. For the one transient retry in [Later passes](#later-passes), leave that route out of `unavailable`. Never retry a partial edit or silently switch targets.
