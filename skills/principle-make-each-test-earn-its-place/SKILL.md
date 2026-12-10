---
name: principle-make-each-test-earn-its-place
description: "Apply before you add a test, and when a change alters behavior that existing tests pin. A test exists only as the sole guard against a realistic bug, at the lowest cost that still catches it."
disable-model-invocation: true
---

# Make Each Test Earn Its Place

A test earns its place as the **sole guard** against a realistic bug. Every other test is weight that each later run and review carries, so a change that adds none is a normal outcome. Proving the change works is not a reason to keep a test. A check you ran once is evidence for the handover.

Before adding a test, answer these in order. Either of the first two can end it.

1. **Name the bug.** Say the wrong edit someone could plausibly make to this code, and what then breaks for its users. If you cannot, or nobody would fix that break, write no test.
2. **Look for its guard.** Read the tests that already cover this code. If the type checker, a lint rule or one of those tests would fail on that edit, the bug has its guard. Write no test.
3. **Pay the least.** Pick the cheapest level that catches the bug, usually the function called in process. A test that spawns a process or builds a repo needs a bug no function-level test can reach. Name that bug before writing it.
4. **Extend before you add.** At that level, add a row to an existing table or an assertion to an existing case. Write a new case only when no table or case can take it, and a new file only when no file owns that behavior.

When a change alters behavior, the tests that pinned the old behavior go red. Rewrite the fewest that guard the new behavior and delete the rest, both the ones whose behavior is gone and the ones another rewritten test now covers. Those are the change's tests. Add another only for behavior none of them reached, through the four questions.

An existing test you are already editing goes when it fails the first two questions, because it guards no realistic bug or you can name the guard that covers its bug. Unsure, it stays.

These fail the first two questions on sight:

- copy and incidental formatting that no caller or user relies on, such as message wording, whitespace, or an order nobody was promised
- a check the types already make
- a mirror of a mock, asserting that a stub returned what the test told it to
- a second variant that fails on no edit the case beside it misses
- an input the code can never receive

What does not bend:

- The repro a bug fix keeps as its regression test and the pin a refactor is held against skip these questions. The Bug fix and Refactoring playbooks own those two.
- A guard on auth, permissions, secrets, data loss, or anything that posts or pushes is written even when it is costly. When unsure whether it duplicates another guard, keep both.

Everywhere else, doubt means no new test.

Shape a test that passes with the **test-behavior-not-implementation** principle skill.
