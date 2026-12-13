---
packages:
  "@renga/cli": patch
---

### 🎨 Worker roles across hosts

The playbook uses the same worker briefs for design, exploration, implementation and comment checks on every host. If a writer stops after editing, the lead reports the partial change and leaves it untouched.

### 🐛 Standalone workers use reachable accounts

The resolver rejects CLI writers that cannot use the selected account or support only reading. OpenCode CLI workers skip model IDs containing `#`, which the CLI reserves for the variant.
