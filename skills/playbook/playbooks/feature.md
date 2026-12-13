### Feature

**You own the design and the code. Plan, write, review, verify.** Request a fresh review of the diff before it ships.

**Where it lands is a blocking question, never a default.** Which surface, which tab, public or private, who can see it. If the request does not name exactly one destination, stop and ask before writing code. Do not infer it from the nearest plausible directory, and do not settle it with a prototype. This overrides the **never-block-on-the-human** principle skill by name; that principle covers reversible work, and a feature landing on the wrong surface is a disclosure, not a revert.

1. `how` over the affected subsystem. For a browser-rendered surface, also read `../references/ui-design.md` and record the surface's mode, the incumbent visual system, and what must survive the change.
2. `architect` for parallel design exploration. Skipping stays as `architect skipped: <reason>`; do not fold the design decision silently into implementation. When a backlog item routes here, the fast path table in `backlog-item.md` decides whether this step runs.
3. Write the throughput checkpoint as four todo items. A dimension that genuinely does not apply (single file, no fan-out) keeps its item with `n/a: <reason>` rather than being dropped:
   - **Blocking first steps.** Gates run before fan-out.
   - **Independent workstreams.** Disjoint files, services, or layers parallelize. Shared writes serialize.
   - **Shared mutable state.** Default to splitting the target (the **separate-before-serializing-shared-state** principle skill). Serialize only for real invariants.
   - **Smallest safe decomposition.** If one worker is best, name why.
4. Follow [Implementation](../references/roles.md#implementation) before the first edit. Name the data shape and its organizing structure first, per the **model-the-domain** principle skill (a state machine over scattered booleans, a table or registry over branching, a typed model over repeated shape assumptions). When the implementation admits multiple valid shapes (error handling, abstraction layer, test structure), run the **architect** skill first so its candidate arms surface the alternatives and the synthesis guards the pick, unless a fast path row already skipped it. Keep the model identity of each writer for [Diff review](../references/roles.md#diff-review) at handback.

   Comments per **Comments**. A new test first passes the **make-each-test-earn-its-place** principle skill. Surgical edits, re-ground against the source for upstream-derived files. Port shared-primitive improvements to all consumers and verify each.
5. Verify on the matching surface. When the backlog item's ctx file names a harness under `## Verify`, run that harness instead of rebuilding the serve and drive loop by hand; when the script it names does not exist yet, building it is the first unit of step 6 and every later unit runs it. "Inconclusive" or wrong-surface is not a pass; flag it. For UI, run the Verify list in `../references/ui-design.md` through the live browser MCP in one batched round, desktop and mobile together, fix in one batch, confirm once. Record the route, viewports, and states tested. iOS and Android verification runs on the device `../bin/renga device ios|android [--type <type>]` prints, run by its absolute path from the task's checkout with a command timeout of at least six minutes, since it waits for the boot, before any harness device tool: a booted simulator UDID or emulator serial named for the task, made on first use and returned again after. Hand that id to the harness's device tools (in T3 Code, `device_open` with it as `deviceId`), and never create, copy or boot a device by hand. The handback reaps it.
6. Sequence the work into small verifiable units, building and verifying each before starting the next (**sequence-verifiable-units**). The whole change sits on one `feat/*` branch in the main tree. Leave it unstaged for the handback; who stages, commits, pushes and posts is stated once, in `../references/delivery.md`.
7. If the design is contested, `interrogate` before shipping.
8. Run `handing-back.md`.

Keep coupled changes with one writer. Recheck the decomposition at phase boundaries.

**Reply:** what you built, what you chose and why, open decisions. Tables for design alternatives.
