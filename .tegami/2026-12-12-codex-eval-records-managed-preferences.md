---
packages:
  "@renga/cli": patch
---

### 🎨 Codex eval runs record managed Codex preferences

On macOS a Codex eval run lists each `com.openai.codex` preference file under `/Library/Managed Preferences` in `system-config.txt` beside `/etc/codex`, one it cannot read marked unreadable, and sets the system config mark on its event.
