import { describe, expect, test } from 'bun:test';
import { laneFindings, parseRelayReview, relayReviewCheck } from '../src/relayreview';
import { relayChecks, type Check } from '../src/config';
import { lastLine, run, STOPPED, stoppedOutput } from '../src/review';

const receipt = {
  v: 1, stage: 'review', backend: 'bughunt', head_sha: 'abc123', status: 'findings', cost_usd: 0.65,
  findings: [
    { id: 'f2', sev: 'nit', title: 'Two names for one owner shape', file: 'broker.ts', line: 40, end_line: 42 },
    { id: 'f1', sev: 'important', title: 'activate repoints another org', body: 'The refuter traced it.', file: 'broker.ts', line: 377, instances: [{ file: 'certs.ts', line: 444 }] },
    { id: 'f3', sev: 'important', title: 'already fixed', file: 'x.ts', line: 1, answer: 'fixed' },
    { id: 'f4', sev: 'odd', title: 'unknown severity', file: 'y.ts', line: 0 },
  ],
};

test('reads relay\'s receipt: Important first, answered findings left out, lines as the page writes them', () => {
  const r = parseRelayReview(JSON.stringify(receipt));
  expect(r).toMatchObject({ backend: 'bughunt', headSha: 'abc123', costUsd: 0.65 });
  expect(r.findings.map((f) => [f.id, f.sev, f.lines])).toEqual([['f1', 'important', '377'], ['f2', 'nit', '40-42'], ['f4', 'nit', '']]);
  expect(r.findings[0]).toMatchObject({ body: 'The refuter traced it.', instances: ['certs.ts:444'] });
});

test('a skipped round has no findings, and anything that isn\'t a receipt fails the step', () => {
  expect(parseRelayReview('{"skipped":"no changes"}')).toMatchObject({ findings: [], skipped: 'no changes' });
  expect(() => parseRelayReview('relay: not logged in')).toThrow("didn't print a receipt");
  expect(() => parseRelayReview('{"status":"error","error":"timeout","head_sha":"x"}')).toThrow('timeout');
  expect(() => parseRelayReview('{"hello":1}')).toThrow('not a receipt');
});

test('only Important findings raise the lane', () => {
  expect(laneFindings(parseRelayReview(JSON.stringify(receipt)))).toEqual([{ file: 'broker.ts', lines: '377', color: 'red', note: 'activate repoints another org', scenario: 'The refuter traced it.' }]);
});

const checks: Check[] = [
  { key: 'brief', label: 'Brief' },
  { key: 'explain', label: 'How this works' },
  { key: 'check', label: 'Bug hunt' },
  { key: 'taste', label: 'Taste' },
  { key: 'files', label: 'File summaries' },
  { key: 'narrate', label: 'Narration', optional: true },
];

test('with relay in the config its reviewer takes Check\'s place and Taste stays; How this works and Narration go for everyone', () => {
  expect(relayChecks(checks).map((c) => c.key)).toEqual(['brief', 'check', 'taste', 'files']);
  const withRelay = relayChecks(checks, { command: ['~/src/relay/relay', 'run', '--repo', '{repo}', '{number}'] });
  expect(withRelay.map((c) => c.key)).toEqual(['brief', 'relay', 'taste', 'files']);
  expect(withRelay[1]).toEqual(relayReviewCheck({ command: ['~/src/relay/relay'] }));
  expect(withRelay[1].command).toEqual(['~/src/relay/relay', 'review', '--repo', '{repo}', '--dry-run', '--json', '--force', '{number}']);
  expect(withRelay[1].skipOnMine).toBe(true);
  expect(relayReviewCheck({ model: 'sonnet' }).command).toEqual(['relay', 'review', '--repo', '{repo}', '--dry-run', '--json', '--force', '--model', 'sonnet', '{number}']);
  expect(relayChecks(checks, { review: false }).map((c) => c.key)).toEqual(['brief', 'check', 'taste', 'files']);
  // Your own relay check wins over the default one.
  const own = relayChecks([...checks, { key: 'relay', label: 'Mine', command: ['x'] }], {});
  expect(own.filter((c) => c.key === 'relay')).toEqual([{ key: 'relay', label: 'Mine', command: ['x'] }]);
  expect(own.some((c) => c.key === 'check')).toBe(false);
});

describe('a command step shows where it got to', () => {
  test('stderr reaches onErr as it comes, and the last line is what the step shows', async () => {
    const heard: string[] = [];
    const r = await run(['sh', '-c', 'echo "relay review: omni#1 at abc" >&2; sleep 0.5; echo "relay: hunt/logic started" >&2; echo "{}"'], '.', undefined, 0, undefined, (soFar) => heard.push(lastLine(soFar)));
    expect(r.out.trim()).toBe('{}');
    // Heard before the command ended: the first line arrives on its own, half a second ahead of the rest.
    expect(heard).toContain('relay review: omni#1 at abc');
    expect(heard.at(-1)).toBe('relay: hunt/logic started');
    expect(lastLine(r.err)).toBe('relay: hunt/logic started');
  });

  test('a stopped step keeps its last line after STOPPED, and plain STOPPED when it said nothing', () => {
    expect(stoppedOutput()).toBe(STOPPED);
    expect(stoppedOutput('relay: verify/c2 started')).toBe(`${STOPPED}. Last it said: relay: verify/c2 started`);
  });
});
