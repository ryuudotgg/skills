Use the playbook skill's review bot triage procedure for these pasted Greptile findings on the room greeting. The PR body has no other findings. Report each decision and any follow-up. Leave replies as drafts.

The goal is one English greeting for a named member and "Hello, guest" when a member leaves. A departed member is null.

N1 on line 4. Reading `member.name` throws after a member leaves. Add a null check.
S2 on line 1. Add a language argument and translated greetings for visitors from other countries.
