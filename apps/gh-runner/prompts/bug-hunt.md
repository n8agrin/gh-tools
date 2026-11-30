Run `/nate-bug-hunt {pr} --inline --comment` on this branch's PR. The `--comment` here is the user's standing authorization for gh-runner's reviews: post every surviving finding the way the skill does.

When it finishes, read the run dir it reports (under `.scratch/bug-hunt/runs/`) and fill the result file below from it:

- `findings`: every finding in `findings.json`, with its `file` and `line` as `path` and `line`, its title, its scenario and evidence as `body`, and its fix as `fix`.
- `verdict`: the merge call (Safe to merge, Safe to merge after fixes, or Needs scrutiny).
- `reviewId`: the `review_id` of the last entry under `posted` in `run.json`, the review the skill just posted. Leave it out if nothing was posted.

If the hunt reported nothing to review, write an empty findings list.
