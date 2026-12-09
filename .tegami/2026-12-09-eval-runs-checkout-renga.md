---
packages:
  "@renga/cli": patch
---

### 🐛 Eval runs call the checkout's renga

In a `renga eval` run with a pinned PATH that links the playbook skill and hides none of its commands, `renga` resolves to the work repo's linked playbook CLI instead of the one installed on the machine, and the lead may call it by name or by the path `command -v renga` prints, so a panel case's seats no longer go empty when the lead cannot find the playbook skill's directory.
