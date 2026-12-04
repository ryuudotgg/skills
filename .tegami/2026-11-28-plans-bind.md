---
packages:
  "@renga/cli": minor
---

### ✨ Pin a checkout to its project with `renga plans bind`

`renga plans bind <Project>` saves the project in the checkout's git config, and detection uses it when the checkout's folder names no project, as in a fresh clone or each repository of a project that spans several. `renga plans bind --clear` removes it.
