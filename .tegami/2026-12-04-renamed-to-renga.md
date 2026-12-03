---
packages:
  "@renga/cli": major
  "@renga/hub": major
  "@renga/dashboard": major
---

### 🚨 The CLI is now `renga`

Every `skills <verb>` is now `renga <verb>`, and the next update or `./install.sh` moves your config to `~/.agents/renga.conf` along with your Claude hooks, permission rules, Codex rules, OpenCode plugin and the `~/.local/bin` link. Restart running sessions afterwards.

### 🎨 `SKILLS_*` variables are now `RENGA_*`

`SKILLS_CONF`, `SKILLS_AUTO_UPDATE`, `SKILLS_MACHINE_REFRESH` and `SKILLS_READ_FLOOR_MS` are still read while their `RENGA_` twin is unset, so rename them when it suits you. In OpenCode, a config that turns the guard plugin off now names it `renga-guard`.

### 🚨 The hub image is `ghcr.io/ryuudotgg/renga`

Pull the new image name when you redeploy a hub. Keep `TS_HOSTNAME=skills-hub` in its environment if your machines should keep the URL they joined with, since the default hostname is now `renga`.

### 🎨 Git settings move to `renga` names at your pace

New stack records are written as `renga-base` and `renga-owned`, and reviewer settings are read from `renga.<reviewer>.<setting>`. The `skills` spellings already in a repository keep working.
