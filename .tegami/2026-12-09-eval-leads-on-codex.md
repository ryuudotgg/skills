---
packages:
  "@renga/cli": minor
  "@renga/dashboard": patch
---

### ✨ Eval runs a case with Codex as the lead

`renga eval <case> --host codex` runs a case whose `hosts` file lists `codex` with the Codex CLI as the lead, reading the run's linked skills in place of the ones installed on the machine, and each trial line and stored result names the host and the model that ran, while the dashboard counts a failing run as a regression only after a pass on the same host.
