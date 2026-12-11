---
packages:
  "@renga/cli": patch
---

### 🐛 OpenCode eval runs wait for the reply guard

A `renga eval --host opencode` trial now keeps its private OpenCode server up until the reply guard has checked the lead's last reply, so a reply the guard blocks gets its rewrite before the transcript is saved, and a guard that has not settled 120 seconds after the session went idle fails the trial with one line.
