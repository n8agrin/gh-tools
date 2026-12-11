// Path rules shared by the brief's lane: a red path from your config always puts a question in front
// of you, and Check findings only count when they point at a changed file and a line range.

export interface RedPath {
  /** A regex tested against each changed file's repo-relative path. */
  match: string;
  /** What the path is, for the reason line, e.g. "SQL generation in the query service". */
  why: string;
}

export type Floor = { file: string; why: string }[];

// Tests under a critical path don't change what ships, so they don't set the floor. That includes the e2e page objects.
export const isTest = (f: string) => /(^|\/)(test|tests|__tests__|__mocks__|fixtures?|e2e|playwright-tests)\//.test(f) || /\.(test|spec)\.[^/]+$/.test(f) || /Tests?\.kt$/.test(f);

export function pathFloor(files: string[], red: RedPath[]): Floor {
  const out: Floor = [];
  for (const file of files) {
    if (isTest(file)) continue;
    const hit = red.find((r) => new RegExp(r.match).test(file));
    if (hit) out.push({ file, why: hit.why });
  }
  return out;
}

/** What a diff touches, by how much a mistake there tends to matter: supporting files, app code, sensitive code. */
export type Area = 'supporting' | 'app' | 'sensitive';
export interface Touches {
  areas: Record<Area, { files: number; lines: number }>;
  /** Each sensitive reason with the files it names, in the order they first appear. */
  sensitive: { why: string; files: string[] }[];
}

// Sensitive whatever your config says: a mistake in these tends to be an outage, a lockout or a leak.
// Your red paths come first and name their own reason.
// A keyword as a whole word of a path segment (auth/, embed-login.ts, set_security_headers), so "tokenizer" isn't auth.
const word = (kw: string) => `(^|[/_.-])(${kw})(s|[_.-][^/]*)?(/|$)`;
export const SENSITIVE: RedPath[] = [
  { match: word('auth|authn|authentication|login|logout|session|sso|oauth|saml|password|credential|token|jwt'), why: 'Auth and sessions' },
  { match: word('permission|authz|authorization|role|acl|access-control|tenant|tenancy|isolation'), why: 'Permissions' },
  { match: word('billing|payment|stripe|invoice|subscription|pricing'), why: 'Payments' },
  { match: '(^|/)migrations?/|(^|/)schema\\.prisma$', why: 'Migrations' },
  { match: word('security|csp|cors|secret|crypto|encrypt|encryption|signature|signing'), why: 'Security' },
];

// Supporting: changes here don't ship behavior by themselves.
const isSupporting = (f: string) => isTest(f) || /(^|\/)docs?\//.test(f) || /\.(md|mdx|txt|rst|snap|lock|toml|ya?ml)$/i.test(f) || /(^|\/)(\.github|\.claude|stories)\//.test(f) || /\.stories\.[^/]+$/.test(f);

/** Sorts the changed files into supporting, app and sensitive, sensitive first by your red paths then the built-in list. Tests are always supporting. */
export function touches(files: { path: string; additions?: number; deletions?: number }[], red: RedPath[]): Touches {
  const areas: Touches['areas'] = { supporting: { files: 0, lines: 0 }, app: { files: 0, lines: 0 }, sensitive: { files: 0, lines: 0 } };
  const named = new Map<string, string[]>();
  const rules = [...red, ...SENSITIVE];
  for (const f of files) {
    const hit = isTest(f.path) ? undefined : rules.find((r) => new RegExp(r.match, 'i').test(f.path));
    const area: Area = hit ? 'sensitive' : isSupporting(f.path) ? 'supporting' : 'app';
    areas[area].files += 1;
    areas[area].lines += (f.additions ?? 0) + (f.deletions ?? 0);
    if (hit) named.set(hit.why, [...(named.get(hit.why) ?? []), f.path]);
  }
  return { areas, sensitive: [...named].map(([why, files]) => ({ why, files })) };
}

/** Keep only Check findings that point at a changed file and a line range, so every one can be looked at. */
export function keepFindings(findings: any[], files: string[]): any[] {
  const changed = new Set(files);
  return (findings ?? []).filter((f) => changed.has(f.file) && /^\d+(-\d+)?$/.test(String(f.lines ?? '').trim()) && String(f.note ?? '').trim());
}
