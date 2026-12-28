'use strict';

// A rating appends exactly one receipt. Preserve the v1 single-file atomic
// snapshot for existing readers and backups. Encode old receipts only once
// and keep a small writable tail so appending never re-encodes a prior row.
function reviewLedger(reviews) {
  const byRequest = new Map();
  const segments = [];
  let tail = [], day;
  function index(row) {
    // Preserve Array.find's first match even for old duplicate receipts.
    if (row.requestId && !byRequest.has(row.requestId)) byRequest.set(row.requestId, row);
  }
  for (const row of reviews) index(row);

  function count(row) {
    if (row.introduced && row.at >= day.start && row.at < day.end) {
      for (const id of row.deckIds) day.used.set(id, (day.used.get(id) ?? 0) + 1);
    }
  }

  return {
    lookup: id => byRequest.get(id),
    introductions(rows, start, end) {
      if (!day || day.start !== start || day.end !== end) {
        day = { start, end, used: new Map() };
        try { for (const row of rows) count(row); }
        catch (error) { day = undefined; throw error; }
      }
      return day.used;
    },
    prepare(snapshot, row) {
      const { reviews: all, ...current } = snapshot;
      // Build lazily so read-only sessions do not retain another copy.
      if (!segments.length && reviews.length) {
        segments.push(Buffer.from(JSON.stringify(reviews).slice(1, -1)));
      }
      const entry = Buffer.from((all.length > 1 ? ',' : '') + JSON.stringify(row));
      const pending = [...tail, entry];
      const flush = pending.length >= 128 ? Buffer.concat(pending) : null;
      const prefix = Buffer.from(JSON.stringify(current).slice(0, -1) + ',"reviews":[');
      return {
        parts: [prefix, ...segments, ...pending, Buffer.from(']}')],
        commit() {
          if (flush) { segments.push(flush); tail = []; }
          else tail = pending;
          index(row);
          if (day) count(row);
        },
      };
    },
  };
}

module.exports = { reviewLedger };
