# Role decisions

Run `../bin/renga arms resolve <role> --facts` by absolute path. Send one JSON object on standard input. The command reads the local roster and returns one decision. It starts no child. Repeat the request when the lead, writers, permissions or catalog change.

## Local permission

Only the saved `ARMS_ROSTER` grants access. An absent row allows Claude through Claude and GPT through Codex. An empty row grants no access. A token such as `codex:gpt,claude` allows both families on that provider alone. Use one list per provider. Keep exact OpenCode tier pins separate from automatic grants on that provider.

Plain `renga arms` lists automatic grants as `grant=<provider>:<families>`. Callers without session facts use only the legacy family lines. A grant adds a legacy line only if it permits that family's original models. Change grants in the installer or replace the whole roster with `--arms`. A host without session facts cannot use a grant outside the legacy lines.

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
| `validate`, `design`, `dismiss` | Check the proposal or disputed finding against the stated constraints. Name a failure case or give the evidence against it. |
| `explain`, `synthesize` | Trace the evidence. Give a synthesis only the reports it must reconcile. |
| `explore`, `comments` | Read the named scope and return locations and evidence. Limit a comment pass to comments and suppressions. |
| `implement` | The lead writes by default. Request a worker only for a configured writer, an explicit assignment or a disjoint slice. Name its writable paths and tests. |

Start each reader fresh. Never fork or resume the author, include conversation history or private reasoning, or pass along sibling conclusions. Omit intent for a cold read. A later pass gets only the permitted review record and the change. Readers may not edit, run mutating commands, start children or trigger remote actions. The owner handles delivery under [Delivery](delivery.md).

## Standalone readers

In standalone Codex, Claude Code and OpenCode, use the decision's `launch` for reader roles. Check the available native tools and installed CLIs before reporting candidates. Check that the host permits the CLI to sign in and reach its provider. Omit any route the host forbids. Prefer a fresh native child for the same target. For CLI candidates use the local default instance named `claude`, `codex` or `opencode`. Omit the candidate if the task requires another account or profile. For the Claude CLI see [Claude readers](claude.md).

Run `../bin/renga arms launch <role>` by absolute path from the checkout. Send a JSON object on stdin with these fields.

- `facts` holds the same session facts with only the chosen candidate in `candidates`. The command checks the local roster again.
- `scope` lists the evidence names, for example `["diff", "src/new.ts", "test/new.test.ts"]`.
- `evidence` maps each name to the actual text. Include untracked files in full. Stop if you cannot supply essential material safely. Leave out secrets, private config and unrelated history.
- `rubric` gives the task, success criteria and reply format.

Invalid input fails on stderr before dispatch. Each valid call has a new `runId`. For `prepared`, call the host's native child tool with the returned model, options and prompt in a fresh context. Apply the reported access limits. Verify the child's ID, actual model and nonempty final reply before counting it. A native child needs no CLI.

For a CLI target the command runs the argument array directly. Each CLI starts in an empty directory. Codex skips the user configuration, disables plugins, apps, child agents, shell and web search, uses its read-only sandbox and verifies the model and effort from the new thread's rollout. OpenCode requires v2 and a private server. Its inline reader denies every tool and checks the final assistant message in that session's export. Count only `completed`. Report `unavailable`, interruption or missing output as a failed attempt. The command never retries or launches a writer.

## Report the result

A malformed request fails with a diagnostic. A successful decision with `target: null` means no eligible child. Report why and use only the calling skill's permitted direct fallback. Report an unavailable implementation worker before the lead writes. A direct pass gives no independent review.

Check the actual model, family, enforcement and completion against the assignment. Report substitutions and missing results. An assignment alone proves no work completed. Retry only when the host permits it, with failed routes in `unavailable`. Never retry a partial edit or silently switch targets.
