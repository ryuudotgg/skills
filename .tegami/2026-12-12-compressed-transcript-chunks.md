---
packages:
  "@renga/cli": minor
---

### 🚨 Update every device to read new transcript chunks

A device on an earlier release refuses transcript chunks sent compressed, new ones and any a rebuilt hub receives again, and shows them as missing in `renga sessions` until it updates. Updated devices read old and new chunks alike.

### 🎨 Long syncs drain transcripts faster

`renga hub sync` compresses transcript chunks and their digests before sealing them, and sizes each run by the bytes that go on the wire, so a slow link moves about two and a half times the transcript text per run.

### 🎨 Transcript redaction runs faster

Redaction finds which secret rules apply to a line in one pass over it, so cutting transcripts during a sync takes about 40 percent less CPU.
