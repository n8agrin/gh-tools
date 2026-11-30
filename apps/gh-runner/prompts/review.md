Review the changes this branch makes against `origin/{base}` for {pr}: `git diff origin/{base}...HEAD`. Read the surrounding code and the tests, not just the diff, and run the tests that cover the change if that settles a doubt.

Look for bugs first: wrong behavior, broken edge cases, races, data loss, security holes, and changed behavior with no test. Check each finding against the code before you report it, and drop the ones that don't hold.
