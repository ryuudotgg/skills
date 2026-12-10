---
packages:
  "@renga/cli": patch
---

### 🐛 OpenCode eval runs keep your refreshed sign in

When OpenCode refreshes a credential during a `renga eval --host opencode` trial, the run replaces your entry with that id in your OpenCode store and leaves every other entry alone, keeps your entry with one line when its tokens changed during the trial while honouring a rename, and fails naming the run's kept data dir when the replace does not land. Each trial now starts from your store as it is, so it carries whatever an earlier trial handed back.
