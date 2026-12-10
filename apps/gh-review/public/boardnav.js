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

/** The lane id for PRs in no stack, when the board is grouped by stack. */
export const LOOSE = 'unstacked';

/**
 * The board grouped by stack: one lane per stack with a card in `cards`, the stack with the newest
 * activity first, then one lane (`LOOSE`) for PRs in no stack. A lane's `cells` maps a stage key to
 * its cards: a stack's bottom layer first, loose PRs newest first. `cards` come newest first.
 */
export function swimlanes(cards, stacks, stageKey) {
  const lanes = new Map();
  for (const p of cards) {
    const s = stacks.get(p.url);
    const id = s ? s.id : LOOSE;
    if (!lanes.has(id)) lanes.set(id, { id, stack: s ?? null, cards: [] });
    lanes.get(id).cards.push(p);
  }
  const out = [...lanes.values()].filter((l) => l.id !== LOOSE);
  if (lanes.has(LOOSE)) out.push(lanes.get(LOOSE));
  for (const l of out) {
    if (l.stack) l.cards.sort((a, b) => stacks.get(a.url).index - stacks.get(b.url).index);
    l.cells = {};
    for (const p of l.cards) (l.cells[stageKey(p)] ??= []).push(p);
  }
  return out;
}
