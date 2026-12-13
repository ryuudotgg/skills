---
name: no-comments
description: "Request a fresh comment review, fix accepted findings and offer checks for constraints."
disable-model-invocation: true
---

# No comments

Only the owner removes comments. The reader never edits. On XS and S plans use the PostToolUse and Stop comment hooks alone.

## Scope

Use the caller's files or diff. Otherwise use the current diff against the repo's base branch, read from `git symbolic-ref refs/remotes/origin/HEAD` rather than assumed, including staged, unstaged, and untracked work in the tree.

## Steps

1. Run `../playbook/bin/renga arms` by absolute path and check availability only for allowed providers. Resolve one fresh `comments` reader under the playbook's [worker brief](../playbook/references/roles.md#worker-brief). Send the [rubric](references/reader.md) as instructions and only the scoped evidence. Keep the Read and Grep limits of `comment-sicko` when that alias qualifies. If the reader asks for scope, supply the missing files or diff to a fresh reader. A scope question does not count as a review. If no reader completes, rely on the PostToolUse and Stop hooks alone. Skip steps 2 through 5, report the hook evidence and say why no fresh reader ran. Report that hooks scan added comments only. Existing comments outside that scan remain unreviewed, including those on unchanged lines in modified files. Give no comment verdict of your own.
2. Inspect its report. It edits nothing; every deletion below is yours to make. Verify uncertain build markers and client directives against their consumers before deleting them. Reject scope escapes, exception-protected flags, misstated `MUST KILL` reasons, and flags that treat kept intentional code as guilty. Reshape flags on our-code surprises stay actionable. Verify each keep against the [reader rubric](references/reader.md#what-survives), including the reason for a non-obvious local design choice. Audit missed scoped lint and TypeScript suppressions. Keep `@ts-expect-error` when a negative type test asserts that the next line must fail type checking, even without a reason string. Verify that intent before removing a possible assertion. Other correctness or safety suppressions stay actionable `MUST KILL`s. Before accepting thin `IMPORTANT` or `do not remove` kills or keeps, run `/how` on their symbol and read its git history. Keep unresolved build markers and client directives and report the missing evidence. For other comments, delete ambiguous kills and refuted or ambiguous keeps. Rerun one rejected report with the failure named. Reject a second, report it open, and fail `/no-comments`.
3. Apply accepted deletions yourself. Verify that the diff removes only the accepted comments and suppressions. For any implementation or test edits in this sweep, follow [Implementation](../playbook/references/roles.md#implementation). If a fix needs a shape, run `/architect` once for the accepted set and surrounding code. Stop at the sketch. Architect shapes. Step 4 implements.
4. Implement the smallest root-cause fix in scope. Remove every named workaround. If the root cause is out of scope, land the smallest in-scope fix and report the rest open. The **fix-root-causes** and **redesign-from-first-principles** principle skills guide intent only: fix real causes, redesign as if requirements always existed, never bolt on symptom guards. Neither authorizes widening the fence nor fixing instances outside it.
5. Constraint comments say `do not remove`, `do not change wording`, or `talk to X before changing`. Leave keeps about things we cannot change. Offer the cheapest in-scope type, runtime, test, or CI lint. Wait for interactive approval. Unattended and eval require caller pre-approval. If approved, encode then delete. Otherwise delete, report the constraint open, and sketch out-of-scope work.
6. Report the deletion count, rejected flags, reruns, architect sketch, fixes, encoding offers, encodings, unenforced constraints, and other open work. Leave every edit unstaged for the handback, the playbook skill's `playbooks/handing-back.md`: inside a playbook it is that playbook's last step, and run on its own this skill ends with it too. Who stages, commits, pushes and posts is stated once, in the playbook skill's `references/delivery.md`.
