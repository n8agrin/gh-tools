// The board's merged-today count. The server sends two days of your merged PRs; the day is the browser's own.

/** The PRs that merged since local midnight, newest first. */
export function mergedToday(list, now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return list.filter((m) => new Date(m.mergedAt) >= midnight).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
}

/** GitHub's list of the same PRs. The search takes a UTC time, so local midnight goes in as one. */
export function mergedSearch(now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString().replace(/\.\d+Z$/, 'Z');
  return `https://github.com/pulls?q=${encodeURIComponent(`is:pr is:merged author:@me merged:>=${midnight}`)}`;
}
