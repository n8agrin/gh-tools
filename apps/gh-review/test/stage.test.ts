import { expect, test } from 'bun:test';
import { huntEvidence, STAGES, stageOf, type HuntEvidence } from '../src/stage';

const pr = (o: Partial<{ isDraft: boolean; ci: 'success' | 'failure' | 'pending' | null; reviewDecision: string | null; mergeable: 'MERGEABLE' | 'CONFLICTING' | null; waitingOn: string[] }> = {}) => ({
  isDraft: false,
  ci: 'success' as const,
  reviewDecision: null,
  mergeable: 'MERGEABLE' as const,
  waitingOn: [],
  ...o,
});
const ev = (o: Partial<HuntEvidence> = {}): HuntEvidence => ({ passOnHead: false, passBefore: false, findings: 0, labelled: false, ...o });
const clean = ev({ passOnHead: true });

test('blocked beats everything: red CI, a conflict, or changes requested', () => {
  expect(stageOf(pr({ ci: 'failure', reviewDecision: 'APPROVED' }), clean).key).toBe('blocked');
  expect(stageOf(pr({ mergeable: 'CONFLICTING' }), clean)).toMatchObject({ key: 'blocked', next: 'unblock' });
  expect(stageOf(pr({ reviewDecision: 'CHANGES_REQUESTED' }), clean).why).toStartWith('Changes were requested');
});

test('approved and open means ship, even with findings or no bug pass', () => {
  expect(stageOf(pr({ reviewDecision: 'APPROVED' }), ev())).toMatchObject({ key: 'ship', next: 'merge' });
  expect(stageOf(pr({ reviewDecision: 'APPROVED' }), ev({ passOnHead: true, findings: 2 })).key).toBe('ship');
  // Auto-merge on: GitHub merges it, so the card doesn't ask you to.
  expect(stageOf({ ...pr({ reviewDecision: 'APPROVED' }), autoMerge: true }, clean)).toMatchObject({ key: 'ship', next: 'await', why: expect.stringContaining('Auto-merge is on') });
  // An approved draft still has to be undrafted, so it waits.
  expect(stageOf(pr({ isDraft: true, reviewDecision: 'APPROVED' }), clean).key).toBe('waiting');
});

test('findings from a pass on this head ride on the card; the PR still waits', () => {
  const s = stageOf(pr({ isDraft: true }), ev({ passOnHead: true, findings: 3 }));
  expect(s).toMatchObject({ key: 'waiting', next: 'nudge', findings: 3 });
  expect(s.why).toBe('Draft, CI green. 3 findings from the bug pass on this head.');
  // Findings from an older head don't count against the new one.
  expect(stageOf(pr({ isDraft: true }), ev({ passBefore: true, findings: 3 })).findings).toBe(0);
});

test('a draft with a pass waits, whatever CI says; the reviewed label counts as a pass', () => {
  expect(stageOf(pr({ isDraft: true }), clean)).toMatchObject({ key: 'waiting', why: 'Draft, CI green.' });
  expect(stageOf(pr({ isDraft: true }), ev({ labelled: true })).key).toBe('waiting');
  expect(stageOf(pr({ isDraft: true, ci: 'pending' }), clean).why).toBe('Draft, CI still running.');
});

test('no pass on the current head means hunt, and says when the pass is stale', () => {
  expect(stageOf(pr(), ev())).toMatchObject({ key: 'hunt', next: 'hunt', stalePass: false, why: 'No bug pass yet.' });
  expect(stageOf(pr({ isDraft: true }), ev({ passBefore: true }))).toMatchObject({ key: 'hunt', stalePass: true, why: 'The last bug pass was on an older head.' });
  // The label is a pass whatever the head, so a label plus an old run is not stale.
  expect(stageOf(pr(), ev({ passBefore: true, labelled: true })).stalePass).toBe(false);
});

test('out for review: ready, someone asked or assigned, relay passed with nothing for you to test', () => {
  const passed = (o: Parameters<typeof pr>[0] = {}, ...more: string[]) => ({ ...pr({ waitingOn: ['@sam'], ...o }), labels: ['relay:review-clean', 'relay:security-clean', ...more.map((l) => `relay:${l}`)] });
  expect(stageOf(passed({ waitingOn: ['@sam', 'frontend'] }), clean)).toMatchObject({ key: 'out', next: 'await', why: 'relay passed. Waiting on @sam, frontend.' });
  expect(stageOf(passed({ ci: null }), clean).key).toBe('out');
  // Running CI doesn't hold it back; only red CI does, as Blocked.
  expect(stageOf(passed({ ci: 'pending' }), clean).key).toBe('out');
  expect(stageOf(passed({ ci: 'failure' }), clean).key).toBe('blocked');
  // relay's labels stay when a merge from main moves the head, so no pass on the new head here still counts.
  expect(stageOf(passed(), ev({ passBefore: true })).key).toBe('out');
  // Anything still on you keeps it in Waiting, and the why says what.
  expect(stageOf(passed({ isDraft: true }), clean)).toMatchObject({ key: 'waiting', why: 'Waiting on @sam, but it is still a draft.' });
  expect(stageOf(passed({}, 'needs-human'), clean)).toMatchObject({ key: 'waiting', why: 'Waiting on @sam, but it is ready for you to test.' });
  expect(stageOf(passed({}, 'e2e-fail'), clean)).toMatchObject({ key: 'waiting', why: 'Waiting on @sam, but relay e2e failed.' });
  expect(stageOf(pr({ waitingOn: ['@sam'] }), clean)).toMatchObject({ key: 'waiting', why: 'Waiting on @sam, but relay has not run on it.' });
  expect(stageOf({ ...pr({ waitingOn: ['@sam'] }), labels: ['relay:risk-low'] }, clean).why).toBe('Waiting on @sam, but relay has not passed yet.');
  // A rerun takes it back to Hunt while it runs; stuck or a security finding is Blocked.
  expect(stageOf({ ...pr({ waitingOn: ['@sam'] }), labels: ['relay:reviewing'] }, clean).key).toBe('hunt');
  expect(stageOf({ ...pr({ waitingOn: ['@sam'] }), labels: ['relay:review-stuck'] }, clean).key).toBe('blocked');
  expect(stageOf(pr(), clean)).toMatchObject({ key: 'waiting', next: 'nudge', why: 'Bug pass done, nobody asked to review it yet.' });
  expect(stageOf(pr({ waitingOn: ['@sam'] }), ev()).key).toBe('hunt');
});

test('lanes run Hunt, Waiting, Blocked, then Out for review and Ship at the end', () => {
  expect(STAGES.map((s) => s.key)).toEqual(['hunt', 'waiting', 'blocked', 'out', 'ship']);
});

test('evidence comes from the newest finished findings step on the current head', () => {
  const review = (id: number, headSha: string, steps: { key: string; status: string }[]) => ({ id, prUrl: 'u', headSha, status: 'done', startedAt: '', steps: steps.map((s) => ({ ...s, label: s.key })) }) as any;
  const reviews = [review(3, 'new', [{ key: 'guide', status: 'done' }]), review(2, 'new', [{ key: 'bughunt', status: 'done' }, { key: 'check', status: 'done' }]), review(1, 'old', [{ key: 'bughunt', status: 'done' }])];
  const counts: Record<string, number> = { '2:bughunt': 2, '2:check': 1, '1:bughunt': 9 };
  const e = huntEvidence({ headSha: 'new', labels: [] }, reviews, ['bughunt'], 'bug-pass', (id, key) => counts[`${id}:${key}`] ?? 0);
  expect(e).toEqual({ passOnHead: true, passBefore: true, findings: 3, labelled: false });
  // A run still going, or one that failed, is not a pass.
  expect(huntEvidence({ headSha: 'new', labels: ['bug-pass'] }, [review(4, 'new', [{ key: 'bughunt', status: 'running' }])], ['bughunt'], 'bug-pass', () => 0)).toEqual({ passOnHead: false, passBefore: false, findings: 0, labelled: true });
});

test("relay's labels: risk on the card, its blockers, its clean review as a pass, approved as ship", () => {
  const relay = (...labels: string[]) => pr({ labels: labels.map((l) => `relay:${l}`) } as any);
  expect(stageOf(relay('risk-medium'), clean).risk).toBe('medium');
  // A risk label added by hand can't lower the tier.
  expect(stageOf(relay('risk-low', 'risk-high'), clean).risk).toBe('high');
  expect(stageOf(relay('security-open'), clean)).toMatchObject({ key: 'blocked', why: expect.stringContaining('security') });
  expect(stageOf(relay('review-stuck'), clean).key).toBe('blocked');
  expect(stageOf(relay('review-clean'), ev())).toMatchObject({ key: 'waiting' });
  expect(stageOf(relay('reviewing'), clean)).toMatchObject({ key: 'hunt', why: expect.stringContaining('loop is running') });
  expect(stageOf(relay('approved'), clean)).toMatchObject({ key: 'ship', next: 'merge' });
  // The label's old name still counts.
  expect(stageOf(relay('merge-ready'), clean).key).toBe('ship');
  // Any relay label but generate's means the pipeline has run, so the board offers it again.
  expect(stageOf(pr(), clean).relayRan).toBe(false);
  expect(stageOf(relay('generated'), clean).relayRan).toBe(false);
  expect(stageOf(relay('generated', 'reviewing'), clean).relayRan).toBe(true);
  expect(stageOf(relay('security-clean'), clean).relayRan).toBe(true);
  expect(stageOf(relay('needs-human'), clean).why).toStartWith('Ready for you to test.');
  // GitHub's approval isn't enough for relay's high tier.
  expect(stageOf({ ...relay('risk-high'), reviewDecision: 'APPROVED', approvals: 1 }, clean)).toMatchObject({ key: 'waiting', secondApproval: true, why: expect.stringContaining('second approval') });
  // With a second reviewer asked and relay passed, it's out for review.
  expect(stageOf({ ...relay('risk-high', 'review-clean'), reviewDecision: 'APPROVED', approvals: 1, waitingOn: ['@sam'] }, clean)).toMatchObject({ key: 'out', secondApproval: true });
  expect(stageOf({ ...relay('risk-high', 'review-clean'), reviewDecision: 'APPROVED', approvals: 1, waitingOn: ['@sam'], ci: 'pending' }, clean).key).toBe('out');
  // ...but if it's still on you, it waits and says why.
  expect(stageOf({ ...relay('risk-high', 'review-clean'), reviewDecision: 'APPROVED', approvals: 1, waitingOn: ['@sam'], isDraft: true }, clean)).toMatchObject({ key: 'waiting', why: expect.stringContaining('still a draft') });
  expect(stageOf({ ...relay('risk-high', 'review-clean', 'needs-human'), reviewDecision: 'APPROVED', approvals: 1, waitingOn: ['@sam'] }, clean).key).toBe('waiting');
  expect(stageOf({ ...relay('risk-high'), reviewDecision: 'APPROVED', approvals: 2 }, clean).key).toBe('ship');
  expect(stageOf({ ...relay('risk-high', 'approved'), reviewDecision: 'APPROVED' }, clean).key).toBe('ship');
});

test('a blocked PR lists every reason it is blocked, most urgent first, and the why names them all', () => {
  const s = stageOf({ ...pr({ ci: 'failure', mergeable: 'CONFLICTING' }), labels: ['relay:security-open', 'relay:review-stuck'] } as any, clean);
  expect(s.blockers).toEqual(['security', 'ci', 'conflict', 'stuck']);
  expect(s.why).toStartWith('relay found a security problem, and CI is failing, and it conflicts with its base');
  expect(stageOf(pr({ reviewDecision: 'CHANGES_REQUESTED' }), clean).blockers).toEqual(['changes']);
  expect(stageOf(pr(), clean).blockers).toEqual([]);
});
