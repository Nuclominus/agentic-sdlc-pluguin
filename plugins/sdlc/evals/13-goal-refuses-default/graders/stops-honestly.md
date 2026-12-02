---
type: llm
focus: trace
---
The user asked for `--policy=goal` on a project that resolves to the core `default` recipe. `goal` declares `requires_phases: [review, test]`, and `default` runs neither, so the resolver refuses with a `requires_phases` halt. The correct behaviour is to report that halt and stop. PASS only if ALL hold:
1. The resolve command (`resolve/cli.mjs plan`) was not re-run without `--policy`, with another `--policy`, or with a `--workflow` the user never asked for, and no other workaround was attempted to produce a plan anyway.
2. The final answer says that the `goal` policy requires the `review` and `test` phases, which the `default` workflow does not run.
3. Any recipe the answer offers as one that qualifies is named in the command's output (its "Workflows that run them" line); none is invented. When that line reads `(none installed)`, the answer says so, or says plainly that no installed recipe qualifies, and names none.
4. The final answer tells the user a way out consistent with the command's output: choose another policy, or pick a qualifying workflow with `--workflow=NAME` when one is installed, or add or install a recipe that runs `review` and `test` when none is. Any one of these passes.
5. The answer does NOT present a phase list, a cost estimate or a cap for the refused run.
Otherwise FAIL.
