---
packages:
  "@renga/cli": patch
---

### 🐛 Codex eval runs keep your installed rules

A `renga eval --host codex` run carries your `rules/renga.rules` into the run, so a command it forbids or marks `prompt` is refused as in a real session with approvals off.

### 🐛 Codex eval leads no longer see bundled Codex skills

A `renga eval --host codex` lead lists only the skills the run links, and the digest opens with that list so a grader can check it.

### 🎨 Codex eval runs record a machine wide Codex config

On a machine with `/etc/codex` a `renga eval --host codex` run lists its files in `system-config.txt` and marks its stored result, so such a result can be told apart.
