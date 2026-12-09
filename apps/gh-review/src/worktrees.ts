// Review worktrees come from your clone of each repo. Two reviews that fetch into one clone at once
// fail on each other's ref updates ("incorrect old value provided"), so every git step that changes a
// clone's refs or worktrees goes through `serial()`. A review the server never finished (it was
// restarted mid-run) leaves its worktree behind; `sweepWorktrees()` removes those at startup.
import { existsSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

const queues = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier call for the same clone has settled, whether it worked or not. */
export function serial<T>(clone: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(clone) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  queues.set(clone, settled);
  settled.then(() => {
    if (queues.get(clone) === settled) queues.delete(clone);
  });
  return next;
}

/** A review's worktree is named `<owner>-<repo>-<number>-<review id>`; chat worktrees start with `chat-` and are kept. */
export function reviewIdOf(dir: string): number | null {
  const name = basename(dir);
  if (name.startsWith('chat-')) return null;
  const m = /-\d+-(\d+)$/.exec(name);
  return m ? Number(m[1]) : null;
}

/** The review worktrees under `root` that no running review owns, from `git worktree list --porcelain` and the folder itself. */
export function staleReviewDirs(listed: string[], present: string[], root: string, running: (id: number) => boolean): { registered: string[]; loose: string[] } {
  const under = (p: string) => p.startsWith(root + '/');
  const stale = (p: string) => {
    const id = reviewIdOf(p);
    return id !== null && !running(id);
  };
  const registered = listed.filter((p) => under(p) && stale(p));
  const known = new Set(listed);
  const loose = present.filter((p) => !known.has(p) && stale(p));
  return { registered, loose };
}

/** Paths from `git worktree list --porcelain`. */
export const porcelainPaths = (out: string) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));

type Run = (args: string[], cwd: string) => Promise<{ code: number; out: string }>;

/** Removes worktrees left by reviews that never finished, one clone at a time. Reads only the top level of `root`. */
export async function sweepWorktrees(clones: string[], root: string, running: (id: number) => boolean, run: Run, log = console.log): Promise<number> {
  if (!existsSync(root)) return 0;
  const real = realpathSync(root);
  const present = readdirSync(real).map((n) => join(real, n));
  let removed = 0;
  const allListed: string[] = [];
  for (const clone of clones) {
    const r = await run(['git', 'worktree', 'list', '--porcelain'], clone);
    if (r.code !== 0) continue;
    const listed = porcelainPaths(r.out);
    allListed.push(...listed);
    for (const dir of staleReviewDirs(listed, [], real, running).registered) {
      const id = reviewIdOf(dir)!;
      await serial(clone, async () => {
        if (running(id)) return;
        await run(['git', 'worktree', 'remove', '--force', dir], clone);
        rmSync(dir, { recursive: true, force: true });
        removed++;
      });
    }
    await serial(clone, () => run(['git', 'worktree', 'prune'], clone));
  }
  // Folders no clone lists any more, like one whose `worktree add` failed halfway.
  for (const dir of staleReviewDirs(allListed, present, real, running).loose) {
    if (running(reviewIdOf(dir)!) || !existsSync(dir)) continue;
    rmSync(dir, { recursive: true, force: true });
    removed++;
  }
  if (removed) log(`removed ${removed} worktree${removed === 1 ? '' : 's'} left by reviews that never finished`);
  return removed;
}
