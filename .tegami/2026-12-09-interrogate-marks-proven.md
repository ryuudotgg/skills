---
packages:
  "@renga/cli": patch
---

### 🎨 Interrogate verdicts mark each finding proven or unproven

`/interrogate` reviewers now name a command that would show a failure where one exists, and the lead runs the ones that are safe to run before judging. Every finding in the verdict is marked `proven`, quoting the command and its output, or `unproven` with the reason, and an unproven finding keeps its place in the verdict.

### 🐛 Interrogate finds the roster command

`/interrogate` now names `renga arms` and the arms reference by their path next to the skill, so the lead no longer searches for them and leaves the Codex seats empty when it cannot.
