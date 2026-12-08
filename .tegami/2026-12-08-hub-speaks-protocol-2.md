---
packages:
  "@renga/hub": minor
---

### ✨ The hub speaks protocol 2

The hub now answers requests under the `x-renga-` headers and the generation 2 signature names as well as the old `x-skills-` ones, and `/v1/version` reports protocols 1 to 2. Set `HUB_PROTOCOL_MAX=1` to keep a hub on protocol 1 only.
