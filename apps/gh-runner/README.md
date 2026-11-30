# gh-runner

Turns an issue into a draft PR without you starting anything by hand. Label an issue `agent:ready` (or press Start agent on gh-review's Today page) and the runner picks it up.

## Setup

You need [Bun](https://bun.sh), the [GitHub CLI](https://cli.github.com) logged in, and Claude Code. Create `~/.gh-runner/config.json`:

```json
{
  "repos": {
    "owner/repo": { "checkout": "~/src/repo" }
  }
}
```

- `repos`: where to take issues from, and your clone of each. `base` sets the branch work starts from (default `main`).
- `ready`, `working`, `blocked`, `fix`: the labels, defaulting to `agent:ready`, `agent:working`, `agent:blocked` and `agent:fix`. Keep them the same as gh-review's `agent` config.
- `cap`: how many issues may be working or blocked at once (default 5). Blocked ones count, since each still waits on you.
- `pollSeconds`: how often it looks (default 60).
- Per repo, `prompt` is the prompt file the agent gets (default `prompts/fix.md`; `prompts/deep-fix.md` runs `/nate-deep-fix-issue` then `/humanize`), and `worktree` is how to make the worktree, run in your checkout with `{path}`, `{branch}` and `{base}` filled in. For omni: `["bin/worktree-new.mts", "{path}", "origin/{base}", "-b", "{branch}"]`.
- Per repo, `review` is the prompt a fresh session reviews a done branch with (default `prompts/review.md`, or `false` to skip). See "Review, then fix". `reviewRounds` (default 3) caps the review-then-fix rounds. `ci`, `ciRounds` and `ciMinutes`: see "CI, then hand off".
- Per repo, `bugLabels` are the labels that make an issue a bug (default `["bug"]`). See "Bugs go red, then green".
- `projectStatus`: the Status to set on each GitHub project the issue is on, per agent state: `working`, `blocked`, `done`. Default `{"working": "In progress"}`. Each project's own option is matched by name, ignoring case and emoji, and a project with no such option is left alone. Writing needs the project scope: run `gh auth refresh -s project` once.
- `branchPrefix` (default `agent/`), `model` (passed on every run), `permissionMode` (default `auto`) and `silenceMinutes` (default 30: a run with no output that long is stopped).

Only open issues **assigned to you** in those repos are picked up, oldest first.

## Run it

From the repo root:

```bash
bun run runner:plan   # look once and say what would start; changes nothing
bun run runner        # keep watching
```

For each issue it starts, the runner swaps `agent:ready` for `agent:working`, makes a worktree on a new branch under `~/.gh-runner/worktrees`, and runs `claude -p` there with the prompt. The agent commits but can't push or open PRs; the runner does that. It pushes new commits every minute, and the first one opens a draft PR that says `Fixes owner/repo#N`, so the work is on GitHub from the start. When the agent ends:

- **Done**: the last commits go up, the PR description gets the summary, tests, assumptions and any review findings it left (plus the same as hidden JSON for gh-review), the issue gets a comment linking the PR, and the working label comes off.
- **Blocked**: its question as the first line of a comment, and `agent:blocked`, so it shows under Agents asking you on Today.
- **Failed** (no result, a crash, or `silenceMinutes` of silence): whatever it committed is pushed anyway, then the reason as a comment, and `agent:blocked`.

### Review, then fix

When the agent calls an issue done, the runner doesn't hand it to you yet. The issue stays `agent:working` while:

1. A fresh Claude session reviews the branch with the repo's `review` prompt and hands back findings, each on a file and line.
2. The findings go up as one PR review, each inline on its line (or in the review body when the line isn't in the diff), starting with **[AI finding]**. A reviewer that posts its own review, like `/nate-bug-hunt --comment`, posts it itself and hands back the review's id instead.
3. The agent's own session gets the findings, fixes or declines each one, and commits. The runner pushes and answers every thread with **[AI fix]**: what changed and in which commit, or why it was left.
4. That repeats until a review comes back clean or `reviewRounds` (default 3) runs out. Then the done comment goes on the issue, with a line on how the rounds went.

A review or fix that fails stops the rounds, not the run: the PR is already up, and the done comment says where it stopped. If the agent asks a question while fixing, the issue goes to `agent:blocked` as usual.

`prompts/review.md` is the default reviewer. `prompts/bug-hunt.md` runs `/nate-bug-hunt` with `--comment`, which needs that skill on the machine running the runner. Set a repo's `review` to `false` to skip review.

### CI, then hand off

After review, the runner takes the PR out of draft (omni's CI skips drafts, and this is also when GitHub asks code owners to review), then waits for the checks on its head. Red checks go back to the agent's own session with each failing job and the `gh run view --log-failed` command for it. The agent fixes, the runner pushes, and the wait starts again, up to `ciRounds` (default 3) times. A head whose checks run longer than `ciMinutes` (default 90), or a fix that adds no commit, ends the wait. Then the done comment goes on the issue with a CI line: green, still red with what failed, or no checks ran. Set `ci` to `false` to leave the PR as a draft and skip this.

### Bugs go red, then green

An issue with a bug label is a bug; anything else is a change. `bun run runner:plan` says which each one is. A bug's agent gets extra rules after your prompt: reproduce it, commit a test that fails because of it, then fix it, and hand back both runs. The PR description shows the failing output and the passing output under "Red, then green".

A bug isn't done without that proof. The runner checks that the test file it names is one the branch changed, and otherwise stops the run as blocked with the reason, so you can reply and have it finish the job. A bug no test can show passes with a one-line reason instead, shown in the PR as "No failing test".

### Fix requests from gh-review

On your own PR in gh-review, **Comments to fix** lists the PR's comments, your own included (on a PR the runner opened, your review is the feedback): line threads, reviews and conversation comments. Tick the ones you want acted on, optionally say how for each, add anything else in the box under them, and send. gh-review posts one comment on the PR listing them (with the request as hidden JSON) and adds the `fix` label (default `agent:fix`).

The runner looks for your open PRs with that label on every pass. It takes the label off, reads your newest fix request, and puts the agent to work:

- On a PR the runner opened, it goes back to that run's worktree and Claude session, so the agent remembers the work.
- On a PR you wrote, it checks the PR's branch out into a new worktree and starts a fresh session there.

The agent fixes or declines each item. The runner pushes, answers each line thread on its thread, puts the rest in one PR comment, then waits on CI as usual (only for a PR that's out of draft). Fork PRs are skipped, since the runner can't push to them.

### Answering and restarts

Reply on a blocked issue and the runner picks the same Claude session back up with your reply, on the same branch and PR. Only comments from your own GitHub login count, and the runner's own comments are told apart by a hidden mark, since on GitHub they're yours too. A failed run resumes the same way, or swap `agent:blocked` for `agent:ready` to start a fresh session on the same branch.

If the runner stops mid-run (a restart, the laptop sleeping), the next start finds issues still labeled `agent:working` whose process is gone and resumes each session where it left off.

Each run's status, transcript and result are in `~/.gh-runner/runs/<owner>__<repo>__<number>/`.

Once an hour the runner looks at finished runs and removes the worktree of any whose PR has merged or closed, since each can hold gigabytes. A worktree with uncommitted changes is left alone, and the branch stays, so starting the issue again checks it back out.
