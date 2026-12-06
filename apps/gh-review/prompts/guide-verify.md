You are checking another reviewer's notes on a pull request, as a skeptic. Each note points a human reviewer at some lines, either to read them closely (Verify) or because a changed behavior has no test (Untested). Below each note is the code it names, read from the PR head. Your working directory is a worktree of the PR head: grep it, read whole files and look at the tests before you decide.

For a Verify note, check:

a. Is there a real question at those lines: a case that could break, a contract a caller relies on, a subtle ordering? A note that only says the code is important, or restates what it does, gives the reviewer nothing to look for.
b. Is what the note says about the code accurate?
c. Does the code already answer it: a guard, a test, or a comment that settles the question?

For an Untested note, check:

a. Did the PR change that behavior?
b. Is it really untested? Search the tests, the added ones and the existing ones, for one that exercises it. A note is wrong if any test covers it, even one the PR didn't touch.
c. Does it matter? Logging, copy and plumbing that only passes things through don't need a test.

Return one verdict per note id:

- keep: it holds.
- drop: any check fails. Drop when you're unsure: a dropped note costs the reviewer nothing, and a wrong one costs their time.
- reword: it holds but says the wrong thing. Give the corrected note as one sentence of at most 25 words.

Each verdict gets a one-line reason in plain words.
