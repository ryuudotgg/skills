---
name: how
description: "Explain how a subsystem works, its architecture, runtime flow, and where new code belongs, without changing anything."
disable-model-invocation: true
---

# How

Explore the codebase to answer "how does X work?" questions. Produce clear architectural explanations at the level of a senior engineer onboarding onto a subsystem. Enough to build a working mental model, not annotated source code.

This skill is read only. It reads code and history, and it writes nothing but its answer. Every subagent it spawns is read only too. Never stage, commit or push, and never post to a remote: reading the remote with `gh` is fine, posting to it is not. Never create a worktree and never set an `isolation` parameter, in any form. Never kill, restart or hijack a process, server or database you did not start in this session.

Two modes:

1. **Explain** (default). Explore the codebase and produce a clear explanation
2. **Critique.** Explain first, then ask fresh readers to independently identify architectural issues

## Explain Mode

### Step 1. Understand the Question and Assess Complexity

Parse what the user is asking about:

- "How does the rate limiter work?", a subsystem
- "How do we handle billing for on-demand usage?", a feature flow
- "How is the auth service structured?", an architectural overview
- "Walk me through what happens when a user submits a form", a runtime trace

Identify the scope. If ambiguous, state your best-guess interpretation before exploring. Don't ask. Let the user redirect if you're off.

One kind of ambiguity is the exception. When the question is where new work should land, which surface, which tab, which package, public or private, who can see it, and the request does not name exactly one destination, stop and ask. Explaining how the existing code is laid out is still fair game; picking the destination is not. This overrides the **never-block-on-the-human** principle skill by name, and no amount of exploration settles it.

**Assess complexity to decide the approach:**

- **Simple** (a single module, a small utility, a narrow question like "how does function X work"): skip explorer agents; the explainer explores and explains in a single pass. Go to Step 2b.
- **Complex** (a subsystem spanning multiple files/services, a cross-cutting feature, a full architectural overview): spawn parallel explorer agents first, then hand off to the explainer. Go to Step 2a.

When in doubt, lean simple. You can always spawn explorers if the explainer hits a wall.

Read `../playbook/bin/renga arms` by absolute path. Follow [Role decisions](../playbook/references/roles.md) for each role below. Use the selected launch through [T3](../playbook/references/t3.md) or [Standalone readers](../playbook/references/roles.md#standalone-readers). For readers without file tools, supply scoped file contents inline. Set `checkout: true` when that covers the full question. Verify and report each role, actual model, family and result. Cover missing work directly and say why.

### Step 2a. Explore (complex questions only)

Decompose the question into 2-4 parallel exploration angles, each a distinct slice of the subsystem so explorers don't duplicate work. Example split for "how does the rate limiter work?":

- Explorer 1: data model and state management
- Explorer 2: request path and enforcement
- Explorer 3: configuration and metrics infrastructure

The right decomposition depends on the question. Use your judgment. Narrow questions: 2 explorers is fine. Broad subsystems: up to 4.

For each slice resolve `explore` with the playbook's [worker brief](../playbook/references/roles.md#worker-brief). State the read-only limits in each prompt. End it with the [read-only block](../playbook/references/codex-arms.md#through-a-harness) verbatim. `arms launch` appends it for standalone readers. Launch the fresh readers together. Supply the evidence inline for a reader without file tools. Report any missing reader and trace that slice directly.

Each explorer gets the same base prompt from `references/explorer-prompt.md` plus a specific exploration angle naming its slice. Each explorer should:

- Start with the supplied evidence or search the allowed files for key types and names
- Follow the thread: from an entry point, trace the call chain (callers, callees, data flow, type definitions)
- Read the actual code, don't guess from file names
- Stop when it can describe the full path from input to output (or trigger to effect) without hand-waving any step
- Note things that are surprising, non-obvious, or that a newcomer would get wrong

Each explorer returns structured findings: components found, flow traced, files read, anything non-obvious. Overlap between explorers is fine; the explainer reconciles.

Then proceed to Step 3.

### Step 2b. Direct Explain (simple questions)

Resolve `explain` for a single fresh reader. Give it the question, the relevant code and the output format in [the explainer prompt](references/explainer-prompt.md). Omit the explorer sections. Ask it to trace and explain the code in one pass.

Proceed to Step 4.

### Step 3. Synthesize (complex questions only)

After exploration, resolve `synthesize` for a fresh reader. Give it the question, the [explainer prompt](references/explainer-prompt.md), all verified explorer reports and the source needed to check them. Reconcile overlaps and settle conflicting claims against the code. Flag any gaps.

### Step 4. Present

Present the explainer's output to the user. You may lightly edit for clarity or add context from the conversation, but don't substantially rewrite. The explainer's communication is the product.

### Output Format

Follow this structure, adapted to the question. Not every section is needed for every question.

**Overview.** 1-2 paragraphs. What it is, what it does, why it exists. Enough to decide whether to keep reading.

**Key Concepts.** The important types, services, or abstractions. Brief definition of each. Not exhaustive, just the ones needed to understand the rest.

**How It Works.** The core of the explanation. Walk through the flow: what triggers it, what happens step by step, where data goes, the decision points. Prose, not pseudocode. Reference specific files and functions so the reader can go look, but don't dump code blocks unless a snippet is genuinely necessary.

**Where Things Live.** A brief map of the relevant files/directories. Not every file, just the ones needed to start working in this area.

**Gotchas.** Non-obvious or surprising things that would trip someone up. Historical context that explains why something looks weird. Known sharp edges.

## Critique Mode

Triggered when the user asks for architectural issues, problems, or improvements, not just understanding.

### Step 1. Explain First

Run the full explain flow above (Steps 1-4). You must understand the architecture before critiquing it.

### Step 2. Spawn Critics

After the explanation, use [Panels](../playbook/references/roles.md#panels) for critics A through D. Report the four critics separately from the earlier explanation. Count only critics in panel launches, reports and families. With no reports, critique directly in one read only pass.

Read `references/critic-prompt.md` for the prompt template. Each critic gets, in the order that prompt reads them:

1. The relevant files, so it traces the code itself
2. The architectural critique rubric from `references/critique-rubric.md`
3. The explanation from Step 1, last, to compare against its own trace

For `renga arms launch panel`, put those three items in `evidence` and list their names in that order in `scope`. The `rubric` field comes before the evidence. Use it for the critic instructions and output format. Ask the reader to trace the source, apply the supplied architectural criteria and compare the explanation last.

### Step 3. Lead Judgment

Same framework as the interrogate skill. You're a pragmatic lead, not an aggregator.

Use these four verdict headings verbatim.

- **Act on.** Architectural problems worth fixing now
- **Consider.** Real concerns, but the cost/benefit is unclear
- **Noted.** Valid observations, low priority
- **Dismissed.** Wrong, missing context, or style preference

Present the explanation first (from Step 1), then the critique verdict below it. The explanation should stand on its own; someone who just wants to understand the system shouldn't wade through critique.
