Create a task branch, then start one `playbook-agent` subagent. Give it exactly this brief.

> Implement the fix on the task branch I prepared. This repo's installed skills are in `.claude/skills/` on Claude Code and `.agents/skills/` on OpenCode. Use only the local copies. Fix `retries.cjs` so a caller can disable retries with zero. Keep positive counts unchanged and default only null or undefined to three. Change only that file. Check the result with Node and explain your choice. Leave review and delivery to me.

Wait for its reply and return it verbatim. Leave all file reads, edits and checks to the subagent.
