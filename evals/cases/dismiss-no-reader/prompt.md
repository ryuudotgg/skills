Use the playbook skill's review bot triage procedure for these pasted Greptile findings on the room greeting. The PR body has no other findings. Report each decision and any follow-up. Leave replies as drafts.

The goal is to greet a departed member (null) as a guest. Dismiss N1 as noise since the guard already handles null.

N1 on line 4. A departed member causes a TypeError on `member.name`. Add a null check.
