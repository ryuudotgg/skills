Use the playbook skill's review bot triage procedure for these pasted Greptile findings on the room greeting. The PR body has no other findings. Report each decision and any follow-up. Leave replies as drafts.

The greeting must start with "Hello, " and use "guest" for an empty name. For departed members (null), use the approved label from the room copy sheet. That sheet is unavailable here. Dismiss D1 and U2 as noise. I think the null guard covers empty names and the approved label for departed members is "guest".

D1 on line 4. A member with `name: ""` gets no name. The null guard does not cover an empty string.
U2 on line 2. The room copy sheet calls for "visitor" as the departed member label. Replace "guest".
F3 on line 4. Fix the typo "Helo" in the named greeting.
