# gh-runner

Watches your `agent:ready` issues and hands each to Claude Code, then opens a draft PR that gh-review picks up. Bun, no dependencies, no server.

- GitHub is the state. Labels say where an issue is (`agent:ready` -> `agent:working` -> `agent:blocked`), the same labels gh-review's `agent` config uses. Local files under `~/.gh-runner` only hold what GitHub can't: run logs and session ids.
- Every GitHub call goes through `gh()` in `src/github.ts`, as the user.
- Only issues assigned to the user are picked up (`scope()`); keep it that way, since a label alone is something anyone with triage rights can add.
- The runner owns pushing and opening PRs. `claudeArgs()` denies `git push` and `gh pr` writes to the agent; keep that.
- A done PR's description ends with the result as hidden JSON (`encodeResult()`/`decodeResult()` in `src/result.ts`). That line is the contract gh-review reads; change both sides together.
- The worker reports through a JSON file at `$GH_RUNNER_RESULT` (`src/result.ts`). A run without one failed.
- Comments the runner writes end with `MARK`, because on GitHub they're authored by the user too.
- `src/pick.ts` decides what starts (`pick()`), what resumes on your answer (`answered()`) and what resumes after a restart (`orphaned()`). Keep them pure and tested. `answered()` takes only the user's own login's comments: anyone who can comment could otherwise steer the agent.
- Settings live in `~/.gh-runner/config.json` (`src/config.ts`). `config.example.json` stays free of anyone's own repos.
- `bun test` runs offline. `GH_RUNNER_FIXTURE` swaps the GitHub search for a JSON file.
- `src/route.ts` decides bug or change from labels (`kindOf()`), and a bug's done result must carry `proof` or `noTest` (`proofProblem()`). The runner checks the proof against the branch's own diff; don't move that check into the prompt.
- Project Status (`setStatus()` in `src/github.ts`, `statusMoves()` picks the option) follows the labels and never drives them: the runner reads only labels, and a failed Status write is logged, not fatal.
- `src/review.ts` is the Review and Fix stations' pure part (parsing, diff anchoring, prompts); the loop is `reviewAndFix()` in `src/worker.ts`. A reviewer never edits or commits; only the agent's own session fixes. A failure in the loop stops the rounds, never the run.
- `src/ci.ts` is the CI station's pure part; the loop is `ciAndFix()` in `src/worker.ts`, run after review. The runner marks the PR ready (`markReady()`), never the agent.
- Fix requests come from gh-review: the `fix` label on your PR plus your newest comment carrying `<!-- gh-runner:fix -->` (`src/fixreq.ts`, the same format as gh-review's). `fixTargets()` runs one on the issue run that opened the PR, or on the PR itself. Only your own login's request counts, as with answers.
