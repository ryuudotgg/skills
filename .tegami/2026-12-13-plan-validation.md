---
packages:
  "@renga/cli": patch
---

### 🎨 Fresh validation for plan drafts

`/plans new` asks a fresh reader to check the batch even when only the lead's model is available. If no reader can complete the check, the lead checks the drafts directly and says why.
