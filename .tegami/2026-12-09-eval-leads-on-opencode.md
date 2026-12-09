---
packages:
  "@renga/cli": minor
---

### ✨ Eval runs a case with OpenCode as the lead

`renga eval <case> --host opencode` runs a case whose `hosts` file lists `opencode` with OpenCode as the lead, reading the run's linked skills and translated subagents in place of the ones installed on the machine, with the Renga plugin's hooks on, and each trial line and stored result names the host and the model that ran.
