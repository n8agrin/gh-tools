# gh-review

A local page that lists every open PR where someone asked for your review, across all repos, so you can go down the list fast. It reads GitHub through your `gh` login. A SQLite file at `~/.gh-review/gh-review.db` keeps a copy of the last fetch, so the page opens instantly and still shows the last good list if GitHub errors. It also holds the PRs you set aside and the Claude run history.

## Setup

You need [Bun](https://bun.sh), the GitHub CLI logged in (`gh auth status`), and the [Claude Code](https://claude.com/claude-code) CLI for review runs, chat and actions. Clone the repo and install from its root:

```bash
git clone https://github.com/n8agrin/gh-tools.git
cd gh-tools
bun install
```

Then copy the example config into your home folder and add your repos under `checkouts` (see Config below):

```bash
mkdir -p ~/.gh-review
cp apps/gh-review/config.example.json ~/.gh-review/config.json
```

In the copy, replace the `"owner/repo": "~/src/repo"` line under `checkouts` with each repo you review and the path to your clone of it, like `"your-org/your-repo": "~/src/your-repo"`. Keep the `checks` list as it is, since Run review only runs the checks your config lists.

## Running it

Run these from the repo root, or the same names from `apps/gh-review`:

```bash
bun start          # http://localhost:4790 opens on Today; the review queue is /queue
bun run dev        # the same, restarting when the code changes
bun run queue      # the same list in the terminal (--json for scripts)
bun run demo       # sample data, no GitHub needed
bun test
```

`PORT` picks another port, like `PORT=4800 bun start`. `GH_REVIEW_HOME` moves the data folder away from `~/.gh-review`, and `GH_REVIEW_CONFIG` points at a config file somewhere else. When the server starts without a config it says so in the terminal and runs on the example.

## Config

Your settings live in `~/.gh-review/config.json`, outside the repo. Without one the app runs on [config.example.json](config.example.json), which has no repos, so Run review and chat won't work until you add yours under `checkouts`. The file is read on every request, so edits apply without a restart.

- `checkouts`: your clone of each repo, like `{"owner/repo": "~/src/repo"}`. Run review and chat need one, and each run gets its own worktree from it, so several PRs from one repo can be checked out at once.
- `checks`: the steps Run review runs. See "Your own bug finder" for adding your own.
- `actions`: commands bound to Shift plus a key in the queue.
- `red`: path patterns that make a PR red whatever the AI says, like `{"match": "^db/migrations/", "why": "migrations"}`.
- `danger`: areas where a change needs a careful read. Check and the brief are told about them.
- `reviewedLabel`: a label that means someone already ran a bug pass. Leave it out if your team doesn't use one.
- `auto`: review each new request as it arrives, so the queue already has a brief when you open it. `{"perDay": 20, "atOnce": 2, "everyMinutes": 10}` are the defaults; `{}` turns it on with them, and leaving `auto` out keeps it off. Every `everyMinutes` the server looks for PRs asking you that have no run on their current head and starts the ones waiting longest, never more than `atOnce` running (counting runs you started) or `perDay` in a day. It skips drafts, PRs you set aside or finished, and repos with no checkout. A PR's first run is a full Run review. After new commits, once the new head has sat unchanged for `quietMinutes` (default 30, so a burst of pushes costs one run), it runs only the `rerun` checks (default `["relay", "files"]`) and carries the other steps over from the last run, marked in the run drawer as read at the older commit; `"rerun": []` turns re-runs off, and ⇧R still redoes everything. A run that failed is not retried. Re-runs count against `perDay`, never pick a check that posts or one you tick to run, and write nothing to GitHub. Each step's cost shows in the run drawer.
- `defaultRepo`: which repo a bare PR number means when you import one. Defaults to the first repo under `checkouts`.
- `sessions`: test boxes per repo, for teams where a PR label boots a preview environment and a bot comments when it's up. `{"owner/repo": {"name": "Depot", "label": "preview", "up": "text in the bot's up comment", "ended": "text in its ended comment", "open": ["bin/connect", "--pr", "{number}", "--sandbox", "{sandbox}"]}}`. Today then offers Test on Depot on that repo's PRs: it adds the label, shows the box booting until the up comment lands, and Open runs `open` in your checkout (left running, logged under `~/.gh-review/tunnels`) and opens the first `https://host:port` address in the comment. Stop box removes the label. The sandbox id comes from `--sandbox <id>` in the comment and the end time from `ends at HH:MM UTC`; `ttl` (minutes) is the fallback.
- `local`: Run locally per repo, `{"owner/repo": {"dir": "~/src/repo-local", "start": ["bin/dev"]}}`. One PR at a time, on purpose: Run locally (`L` on Today) fetches the PR's head into `dir`, checks it out detached (no branch there moves), and starts `start` in its own process group, logging under `~/.gh-review/local`. Moving the slot to another PR asks first and stops the old server; uncommitted changes in `dir` block the move. Use a clone you keep for this, not the one you work in.
- `relay`: puts a Relay button on the board (see "relay on the board"). `{}` runs `relay run --repo {repo} {number}` from your PATH; `{"command": [...]}` runs your own. Off without it, since relay pushes fixes and comments on the PR. `{"watch": true}` asks relay watch with a PR comment instead of running relay here.
- `browser`: the app the server opens a Depot test box or local run in, like `"Google Chrome"`. Defaults to your default browser. GitHub links open from the page itself, all in one shared tab: put that tab in a Chrome split view beside gh-review and every `o` loads there.

## Board

My PRs (`/mine`) has a Board link (`b`). On My PRs, `e` marks the selected PR done (or every PR picked with `space`), which clears it from the list until a new commit lands; `v` shows the done ones and `e` there puts one back. It's local only, nothing goes to GitHub, and the board still shows the PR.

`/board` shows your own open PRs as a kanban with one column per pipeline stage, left to right: Hunt (no bug pass on the current head yet), Waiting (bug pass done but still on you: nobody asked yet, or still a draft), Out for review (bug pass done, reviewers asked, not a draft, relay passed or handed off with `relay:handoff`, CI running or green but not red, so it's on others now), Blocked (red CI, a conflict, changes requested, or relay stuck or security open), and last Ship (approved, CI green, nothing in the way). Right of Ship, Done lists your PRs merged today (your browser's local day, so it clears at midnight); click its header or press `d` to fold it to a strip and back, and the board remembers which. Drafts carry a Draft stamp wherever they sit; Hide drafts (or `s`) takes them out of every lane until you turn it off, and the footer says how many are hidden. A PR with GitHub's auto-merge turned on gets a purple edge and an Auto-merge stamp (filter on `auto-merge` to see just those), and findings from the bug pass show as a count on the card rather than holding it in a column. A bug pass is a finished review run on the PR's current head with a findings check in it, or the `reviewedLabel` on the PR. Nothing on the board is set by hand and cards don't drag: a stage comes from GitHub, so the button on the selected card is how a PR moves. `h`, `j`, `k` and `l` walk the cards, `Enter` opens the PR page, `o` opens GitHub, where merging happens, and `⇧R` runs a review.

### Bug hunt on the board

`boardReview` in your config names the checks Run review runs from the board, instead of the usual review. To run the nate-bug-hunt skill there, with the skill posting its own review the way `/nate-bug-hunt <N> --comment` does, add a command check and point the board at it:

```json
"boardReview": ["bughunt"],
"checks": [
  { "key": "bughunt", "label": "Bug hunt", "command": ["~/src/gh-tools/apps/gh-review/bin/bug-hunt.ts", "{number}"], "posts": true, "findings": true, "optional": true, "minutes": 40, "needs": "~/.claude/skills/nate-bug-hunt/SKILL.md" }
]
```

`bin/bug-hunt.ts` runs in the PR head's worktree. It starts the hunt in a cold headless session with the skill's own flags, then calls the skill's `hunt.py render` and `hunt.py post`, so the inline review on GitHub is the skill's. The step's output on the PR page is the skill's `review.md`, and the findings count shows on the board card. `"posts": true` gives that one check your real `gh` and `git`; such a check only runs when picked by name, never in a plain or `auto` review.

### relay on the board

With `relay` in your config, the selected card offers [relay](https://github.com/n8agrin/relay)'s whole pipeline (review loop, security, e2e, describe, status) as one button: Relay ready on a PR relay hasn't run on, Run relay again once any `relay:*` label but `relay:generated` is on it. A click starts it in the background, logged under `~/.gh-review/runs`, and the card shows it running and how it ended. relay works in its own clone, never your checkouts. It runs with the server's environment, so anything e2e needs, like `DEPOT_TOKEN`, has to be there, or point `command` at a script that sets it:

```json
"relay": { "command": ["~/src/relay/relay", "run", "--repo", "{repo}", "{number}"] }
```

While it runs, the card says which stage it's on (`relay · E2E 3/5`), and the PR page shows a bar with every stage, done, going or to come, and how the run ended. relay writes that to the file in `$RELAY_PROGRESS` (relay's `relay run --progress`); an older relay without it just shows running. Each stage is colored by how it came out (relay's receipt status): green clean, yellow findings or stuck, red when it couldn't run, like an e2e box that never booted. A stage whose result is at a commit the PR has since moved past is dashed grey, and the bar says the head moved: Status reads the other stages' receipts at the head, so it can't go green until they run there again. With no run going, click a stage on the PR page to run just that stage again (`relay run --only`, through `$RELAY_ONLY`). relay runs from your checkout of the PR's repo (`checkouts`) when you have one, so an untracked `.relay.yaml` there applies (relay's per-checkout settings) and commits carry that repo's git identity. gh-review checks `relay run -h` for `--only` first and says on the bar to rebuild relay if it's missing, since an older relay would run every stage.

`relay.auto` starts it without the click: `"auto": {"repos": ["owner/repo"]}` (`{}` for every repo). Every `everyMinutes` (default 5) the server looks at your open PRs, drafts included, and starts relay on the ones opened since you turned auto on that have no relay label and were never run from here, oldest first. It keeps at most `atOnce` (default 5) relay runs going, counting runs you started, and starts at most `perDay` (default 10) a day. Each run gets its own worktree and Depot box; relay serializes the git fetches and worktree adds they share. A run that failed isn't retried; the button is still there. PRs you had open before turning it on keep the button. The card says "relay (auto)" while one of these runs.

#### With relay watch

When relay runs headless as `relay watch` (relay's daemon, on this Mac or a box of its own), set `"relay": {"watch": true}`. A run started here would race the daemon, so the button asks it instead, with a comment on the PR, the way relay's docs/watch.md says the author does: **Ask relay to go on** posts `relay continue` (on from the step relay stopped or failed at), **Ask relay to run** posts `relay rerun` (the whole pipeline from the loop) on a PR relay handed off (`relay:handoff`) or never ran, and a stage on the PR page posts `relay rerun <stage>`. relay watch hears only the PR's author, so the button refuses on anyone else's PR. The daemon starts it at its next look; until then, for up to 15 minutes at the same head, the card shows the ask and holds the button so it isn't posted twice. `relay.auto` is off while `watch` is on. Reviews of other people's PRs (`relay review --dry-run`) still run here either way: they post nothing.

The board also shows what relay watch has going, from its page's `/api/status` (every 10 seconds; `true` reads `http://127.0.0.1:4795`, and a URL such as an ssh tunnel's, `"watch": "http://localhost:4795"`, reads that). A PR it's running says `relay watch · E2E 3/5` on its card and button, and the PR page's relay bar shows its stages. The stage comes from the run's progress file beside its log, so it shows when relay watch runs on this machine; from another box the card just says running. When the daemon is off or unreachable the board shows nothing extra, and asks still go through GitHub.

## Today

Today (`/`, the home page) is one list of everything where you hold the ball. Review requests come first, oldest first, each with what its brief left for you; then your own PRs that can move (ship, blocked), closest to landing first. Each row has one main button on `Enter`: open the brief, approve (only when the brief cleared it on the current commit, and after a confirm), or open the PR on GitHub to merge or unblock. `x` sets a row aside until the PR changes, the same set-aside as the review queue and My PRs. Your PRs waiting on others and ones with no bug pass yet are counts at the bottom, not rows.

Below them come **Mentions and replies**: your unread GitHub notifications for @-mentions of you, new comments on threads you're in, and assignments. Mentions of a team you're on are only counted at the foot, with a link to them on GitHub, since a busy team's would bury the rest. Review requests, CI and subscriptions are left out, and a mention on a PR that already has a row above doesn't get a second one. `Enter` opens the thread and marks it read; `x` marks it read without opening it. Both touch only your notifications. Reading notifications needs the `notifications` scope on your gh login: `gh auth refresh -s notifications`. Without it the band says it couldn't refresh and the rest of the page works.

## Lanes and calibration

The queue shows each PR's lane once a review has run: `agent ok`, the number of questions waiting (`2 q`), `read` or `block`, faded when the PR has new commits since. The panel lists the questions. `l` cycles a filter through the lanes, and `⇧A` approves the selected PRs that are in Agent approves on their current commit, after a confirm that lists them. Each PR is checked again on the server, and your own PRs are never approved.

Every review you submit from the PR page or the queue is logged with its verdict and line comments. `/calibration` (`c` in the queue) puts each brief's lane next to what you did: approved clean, commented, or asked for changes, with approvals and change requests made on GitHub counted too. It shows agreement per lane, whether Agent approves has earned bulk approval (95% over at least 50 PRs, set in `src/server.ts`), and the PRs where the lane was wrong or too careful.

## Keys

`j`/`k` move, `Enter` (or a click) opens the PR's page in the app, `o` opens it on GitHub in your browser, `space`, `J` and `a` pick several PRs so the next action applies to all of them, `⇧R` runs a review, `x` sets it aside until it changes on GitHub, `e` marks it done, `u` undoes either, `s` cycles the sort (waiting longest, smallest, newest), `d` shows only PRs that asked you by name, `h` shows set-aside PRs, `v` shows Done, `/` filters (type a PR number or paste a PR link that isn't in the queue and press Enter to import it, say one that merged before you got to it), `n` turns on a desktop notification for new review requests while the tab is open, `r` refreshes, `t` switches dark and light, `[` and `]` move the side panel, and `?` lists every key.

Stacked PRs are grouped, bottom first. GitHub's own stacks show every layer, with the ones not asking you as quiet lines that say why (merged, you commented, not asking you). Older stacks are found by branch names. Each PR asking you still moves and sets aside on its own. Each row shows the repo and number, title, draft badge, author, whether you were asked directly or through a team, approval state, comment count, labels, lines added and removed, CI, and how long ago you were asked.

## Queue and Done

The queue holds open PRs that ask for your review, plus ones where you were asked by name and only left comments. GitHub clears the request after any review, but a comment isn't a finished review.

Done keeps the PRs you're finished with so you can find them again, newest first. A PR goes there on its own when your latest review approves or requests changes, and stays after it merges or closes. Press `e` to put one there by hand, and `e` again in Done to bring it back. A new review request after that sends it back to the queue. Review runs stay with the PR, so its page still shows them.

## Claude actions

`actions` in your config maps a key to a command that runs on the selected PR. Press Shift plus the key. `{url}`, `{repo}`, `{number}`, `{title}` and `{author}` are filled in. The example config has one, `⇧S`, which asks Claude for a short summary of the PR.

Runs happen in the background with `claude -p`; the row shows running, done or failed, and the output lands in `~/.gh-review/runs/`. Add any skill or shell command the same way.

## Run review

Each PR's page has a Run review button (or `⇧R`). Nothing runs until you press it, unless your config turns on `auto` (below). A run checks out the PR head in a throwaway `git worktree` of your own clone (paths under `checkouts` in your config), runs each check below through `claude -p` there, saves every step to SQLite as it finishes, and removes the worktree at the end.

- Brief: the first thing on the page, and a line in the sidebar. It reads the issues the PR closes as its spec, then gives:
  - A lane: Agent approves (nothing needs you; approve when CI is green), Answer questions (approve once you answer the decisions listed), Read it (a high blast radius it can point at in the diff) or Do not merge (something is broken). Most PRs should land on Agent approves. A Read it with no raise that quotes the diff comes down to Answer questions, and an Answer questions with no decision comes down to Agent approves. A changed file on a `red` path from your config, or a red Check finding, puts it at least at Answer questions. Why this lane lists each raise with the lines it quotes and each piece of evidence that kept it down.
  - The intent in one line, and any behavior change.
  - Your decisions: 0 to 3 questions only someone with context can answer, each with what's at stake and where to look, and buttons to approve, ask the author (fills the review summary with the question) or open the code. Nothing posts until you press Submit.
  - What the agent checked: every claim in the issue and the description, verified, deliberate, the author's data, unverified, not done or contradicted, with its evidence. The test that would fail if the central claim were false is marked Proof test.
  - Shape of the change: the files as a few groups (the core change, each repeated mechanical edit with any file that differs from it, the tests). Files in a pattern with no outliers move to Routine in the file list.
  Configs from before the brief have their `merge`, `signal`, `help` and `description` checks swapped for it automatically.
- Bug pass: whether the PR has your config's `reviewedLabel` or a submitted Copilot review. With a label set and neither there, the page says to send it back to the author. The other checks still run.
- How this works: what changes in one sentence, then the flow in 2 or 3 steps with links to the code.
- Reading guide: minutes to spend, every changed file in reading order with a color and a one-line note, and up to 6 notes on specific lines (spots to check and untested behaviors).
- Bug hunt (the `check` step): a full pass for bugs, performance gotchas, surprising API changes, security issues and changes in the danger areas from your config (`danger`; by default auth, billing, migrations and the public API). It traces each changed path through its callers, and ends on a verdict: safe to merge, merge with care, or dangerous to merge. It is told what people and other AI reviewers already said on the PR and leaves those points out, listing what it skipped. A second, skeptical `claude -p` pass tries to disprove each finding against the code: it drops what can't happen and takes a red finding that's real but less than breaking down to yellow, and a dangerous verdict whose red findings all went comes down to merge with care. Each finding names a file, a line range and a failure scenario, shows under its file and in the brief's Bug hunt section, and a red one puts the lane at least at Answer questions.
- Taste: questions for the author through two lenses. Duplicate finds code already in the repo that does what the PR's new code does, or blocks the PR repeats itself. Simpler shows the same behavior in less code or less surface. Each question sits on the file and lines it's about, links the code it rests on, and skips what's already been said on the PR. A second, skeptical `claude -p` pass reads the cited code on both sides and drops comparisons where the existing code doesn't do the same job, or where the simpler version doesn't behave the same. When a question suggests a code change, it comes with a short example: the code now, the code after, and what it replaces. The skeptic drops an example that doesn't match the code, and Add to review carries it into the comment as fenced code.
- Narration (optional): a spoken walkthrough written from the diff, not the description. It covers what the PR does, then each important file with why it matters and its risks. The brief's Listen section plays it all (press Write one there to run just this check), each file page plays that file's part, and `p` plays or pauses. It uses your browser's voices, so it costs nothing beyond the Claude run. On a Mac, the Premium and Enhanced voices from System Settings, Accessibility, Spoken Content sound best, and the voice menu lists them once they're installed. Turn on Follow along to open each file as the narration reaches it. If your config predates it, copy the `narrate` check from `config.example.json` into yours.
- Optional checks you add yourself, off until you tick them for a run, like your own bug finder (below).

The PR page follows the PR Page v3 design. A checklist on the left holds the brief, then the files to read in full, then the ones to skim, with the routine files hidden until you ask. The brief has the lane with your decisions, the risk numbers and a map of the diff, what the agent checked, the shape of the change, the description, how the change works and the taste questions. Each file opens on its own with the run's notes and its diff, notes sitting under the line they're about. `j`/`k` move through the list, `space` ticks off what you're on and opens the next unread item, `n` jumps to the next unread one, `b` goes back to the brief, `[`/`]` move between PRs, `s` shows a file's diff side by side and `t` switches dark and light. Under each file name is a plain link to that file in the PR on GitHub. In the run's Options you can tick any steps and press Run selected to redo just those, keeping the rest of the run; each brief section also has its own Rerun. What you've ticked is saved in the browser per PR. When everything is ticked, a finish screen offers GitHub, done and Claude.

Feedback for the author, right under the brief, lists every note the agents wrote in one place: bugs from the bug hunt (with its verdict), the brief's fixes, spots to verify, untested behaviors and taste questions. They're grouped by kind, with chips to show one kind and a box to hide what's already in your review. Notes about the same issue as a bug (they name the same identifier, or sit within 15 lines of it) say so, and Add all adds the lot. A row whose line isn't in the diff says which changed line its comment will go on. Add to review puts one straight into your pending review on its line (the nearest changed line when the note's own isn't in the diff). Each comment opens with **[AI finding, triaged by @you]** (your GitHub login), then Verify:, Untested:, Taste: or Fix: (a bug is just the bug), and you can edit it before you submit. Each note also sits under its line in the diff with two buttons: Add puts it in your pending review as written, and Comment opens a comment on that line with the note's text (and its prior-art link) for you to edit first; once added it sits with your other pending comments and goes to GitHub only when you submit your review. Each one also has Useful and Noise. They stay on this machine, and adding a note to your review counts as Useful. /calibration shows the hit rate for each kind of note (bugs, security, duplicate code, simpler code), so a lens that stays noisy can be cut from the prompt.

Comment threads that put work off for later ("fine for now, but ideally…", "the right follow-up", "in a separate PR", TODO) get a Create follow-up issue button, and the brief lists them. Every other line thread has a quieter Make a follow-up issue link. Either opens a draft you can edit: a title taken from the sentence that names the work, and a body that links back to the PR and the thread and quotes the discussion. Nothing goes to GitHub until you press File issue and confirm; it's filed in the PR's repo with your `gh` login, and the thread then links to it.

Runs never write to GitHub. The claude runs are denied GitHub write tools, and `bin/readonly/gh` and `bin/readonly/git` sit first on their PATH, so `gh` can only read and `git` can't push or touch anything outside the worktree. Prompts live in `prompts/`; add a check by adding it to `checks` in your config.

## Your own bug finder

Any tool can be a check. Give it a `prompt` (a slash command like `/my-review {url}`, run through `claude -p`) or a `command` (any program, run in the PR's worktree, whose output becomes the step's result). Add `"optional": true` to keep it off until you tick it, and `"needs"` with a path, like the skill's file, to skip it on machines that don't have it.

Add `"findings": true` and the PR page lists what it found so you can pick findings and post them as one review on your own PRs. The tool writes them to the file named in `$GH_REVIEW_FINDINGS` (a Claude check is told the path and format for you):

```json
{"findings": [{"file": "src/a.ts", "line": 42, "title": "one line", "body": "what goes wrong and when", "severity": "important"}]}
```

```json
{"key": "bugs", "label": "Bug finder", "optional": true, "findings": true, "command": ["my-reviewer", "--pr", "{url}"]}
```

## Layout

- `src/github.ts` is the only code that talks to GitHub. Everything else goes through `fetchQueue()`.
- `src/config.ts` reads `~/.gh-review/config.json`, or `config.example.json` when you don't have one.
- `src/actions.ts` runs the per-PR actions from your config.
- `src/review.ts` runs Run review from your config's `checks` and `prompts/`.
- `src/db.ts` is the SQLite storage: cached PRs, set-aside PRs, Claude runs and reviews.
- `src/server.ts` serves `public/` and a small JSON API.
- `.claude/commands/` has slash commands that read the queue from Claude.
