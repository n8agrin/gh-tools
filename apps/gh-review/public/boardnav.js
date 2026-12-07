// How the board's keys walk its cards. Pure, so the order the keys take is the order on screen.

/**
 * A column's cards in the order they're drawn: newest first, except that three or more layers of
 * one stack sit together, bottom first, under a ladder row at the place of their newest layer.
 * `cards` come newest first; returns ladder rows ({ ladder, rows }) and cards, in draw order.
 */
export function columnOrder(cards, stacks) {
  const groups = new Map();
  for (const p of cards) {
    const s = stacks.get(p.url);
    if (s) groups.set(s.id, [...(groups.get(s.id) ?? []), p]);
  }
  const ordered = [];
  const placed = new Set();
  for (const p of cards) {
    if (placed.has(p.url)) continue;
    const s = stacks.get(p.url);
    const group = s && groups.get(s.id).length >= 3 ? [...groups.get(s.id)].sort((a, b) => stacks.get(a.url).index - stacks.get(b.url).index) : [p];
    if (group.length > 1) ordered.push({ ladder: s, rows: group });
    for (const q of group) ordered.push(q), placed.add(q.url);
  }
  return ordered;
}

/**
 * Which card to select after a redraw. The same PR wherever it went; if it left the board,
 * the card now at its old place in its old column, so the selection doesn't leap to the top left.
 * `cols` are [{ key, rows }] with rows in draw order; `last` is { col, i } from the previous redraw.
 */
export function keepSelection(cols, selected, last) {
  if (cols.some((c) => c.rows.some((p) => p.url === selected))) return selected;
  const col = last && cols.find((c) => c.key === last.col && c.rows.length);
  if (col) return col.rows[Math.min(last.i, col.rows.length - 1)].url;
  return cols.find((c) => c.rows.length)?.rows[0].url ?? null;
}

/** Index of the card whose middle is nearest `y`, given each card's [top, bottom]; -1 for none. */
export function nearestTo(y, boxes) {
  let best = -1;
  let gap = Infinity;
  boxes.forEach(([top, bottom], i) => {
    const d = Math.abs((top + bottom) / 2 - y);
    if (d < gap) (gap = d), (best = i);
  });
  return best;
}
