---
packages:
  "@renga/cli": patch
---

### 🎨 `renga relocate` keeps Codex's trust level

`renga relocate` moves the checkout's `[projects."<directory>"]` tables in `~/.codex/config.toml` along with it, so Codex keeps the checkout's trust level at its new path, and every other byte of the file stays. A Codex entry it cannot reach, such as one written as a dotted key, is refused before the move.
