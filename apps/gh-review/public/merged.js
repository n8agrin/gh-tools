// The board's Done lane. The server sends two days of your merged PRs; the day is the browser's own, so the lane empties at your midnight.

/** The PRs that merged since local midnight, newest first. */
export function mergedToday(list, now = new Date()) {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return list.filter((m) => new Date(m.mergedAt) >= midnight).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
}
