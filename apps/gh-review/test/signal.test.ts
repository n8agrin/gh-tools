import { expect, test } from 'bun:test';
import { keepFindings, pathFloor, touches } from '../src/signal';

const red = [
  { match: 'billing', why: 'billing' },
  { match: '/db/migrations/', why: 'migrations or schema' },
  { match: '^services/query/', why: 'query generation' },
];

test('a red path sets the floor, and tests under it do not', () => {
  const floor = pathFloor(['services/query/src/Sql.kt', 'services/query/src/SqlTest.kt', 'e2e/page-objects/settings/billing-settings.ts', 'packages/ui/Button.tsx'], red);
  expect(floor).toEqual([{ file: 'services/query/src/Sql.kt', why: 'query generation' }]);
});

test('Check findings need a changed file and lines', () => {
  const files = ['a/query.ts', 'b/ui.tsx'];
  const found = [
    { file: 'a/query.ts', lines: '40-52', color: 'red', note: 'Org filter dropped from the join.' },
    { file: 'b/ui.tsx', lines: '', color: 'yellow', note: 'no lines' },
    { file: 'c/other.ts', lines: '3', color: 'red', note: 'not in the PR' },
  ];
  expect(keepFindings(found, files).map((f) => f.note)).toEqual(['Org filter dropped from the join.']);
});

test('touches sorts files into supporting, app and sensitive, and names the sensitive ones', () => {
  const f = (path: string, lines = 10) => ({ path, additions: lines, deletions: 0 });
  const t = touches(
    [f('app/utils/express/set-security-headers.server.ts', 12), f('app/db/embed/embed-login-helpers.server.ts'), f('app/routes/resource.custom-vis-host/route.ts', 7), f('app/auth/session.test.ts', 100), f('docs/plan.md'), f('feature-flags.toml'), f('app/utils/tokenizer.ts', 5), f('db/prisma/migrations/1/migration.sql'), f('src/permissions.ts', 2), f('src/AuthService.kt', 3)],
    [{ match: '^app/routes/resource\\.', why: 'Unauthenticated routes' }],
  );
  expect(t.areas).toEqual({ supporting: { files: 2, lines: 110 }, app: { files: 2, lines: 15 }, sensitive: { files: 6, lines: 44 } });
  // Your red paths name their own reason; tests under auth stay supporting; config is app code; "tokenizer" isn't a token; plurals and camelCase still count.
  expect(t.sensitive).toEqual([
    { why: 'Security', files: ['app/utils/express/set-security-headers.server.ts'] },
    { why: 'Auth and sessions', files: ['app/db/embed/embed-login-helpers.server.ts', 'src/AuthService.kt'] },
    { why: 'Unauthenticated routes', files: ['app/routes/resource.custom-vis-host/route.ts'] },
    { why: 'Migrations', files: ['db/prisma/migrations/1/migration.sql'] },
    { why: 'Permissions', files: ['src/permissions.ts'] },
  ]);
});
