---
packages:
  "@renga/cli": patch
---

### 🐛 Paired eval trials read the tree like a full run

In a `renga eval --against` run, `renga check` through a side's CLI now reads that side's skill and agent text and the working tree's copy of every other file, seeds run on the side's text with `seed.log` naming the CLI and root, a rule file swapped for a named pipe is refused at once, and the ref's report line carries its commit, so a ref named `tree` reads apart from the working tree's line.
