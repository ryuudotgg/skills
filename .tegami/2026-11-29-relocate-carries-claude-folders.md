---
packages:
  "@renga/cli": minor
---

### ✨ A relocated checkout keeps its Claude transcripts and memory

`renga relocate` renames the checkout's Claude project folders to the names its new path gives, so `claude -c` and memory work from the new path, and prints a `left` line for each folder it shares with another directory.
