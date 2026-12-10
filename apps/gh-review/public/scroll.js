// Lists and the board redraw on every refresh, live update and run poll. Two things kept yanking
// the scroll while you read: each redraw scrolled to the selected row, and replacing the rows left
// the browser's own scroll anchoring nothing to hold, so anything that grew above the fold pushed
// what you were reading down.

// Replace box's content and keep the first row on screen where it was. At the very top it stays at
// the top, as the browser's own anchoring does, so new rows there show up.
export function redraw(box, html, rows = '[data-url]') {
  const top = box.getBoundingClientRect().top;
  const anchor = box.scrollTop > 0 ? [...box.querySelectorAll(rows)].find((el) => el.getBoundingClientRect().bottom > top) : null;
  const was = anchor && { url: anchor.dataset.url, y: anchor.getBoundingClientRect().top };
  box.innerHTML = html;
  if (!was) return;
  const now = [...box.querySelectorAll(rows)].find((el) => el.dataset.url === was.url);
  if (now) box.scrollTop += now.getBoundingClientRect().top - was.y;
}

// Scroll the selected row into view only while handling something you did (a key, the filter),
// never because data arrived, plus once for the first drawn list so the row you came back to shows.
// Wrap the handler in by(); handlers redraw synchronously, so the flag is off again before any poll.
export function revealer(box) {
  let wanted = true;
  return {
    by(fn) {
      wanted = true;
      try {
        return fn();
      } finally {
        wanted = false;
      }
    },
    show() {
      const el = wanted && box().querySelector('[aria-selected="true"]');
      if (!el) return;
      wanted = false;
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
  };
}
