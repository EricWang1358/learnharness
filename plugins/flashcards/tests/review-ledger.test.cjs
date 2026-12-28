'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { activate } = require('../src/backend.cjs');
const { createSchedule } = require('../src/scheduler.cjs');
const { openStore } = require('../src/store.cjs');

function library(t, size = 0) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lh-history-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'flashcards.json');
  const id = 'manual:' + randomUUID(), cueId = randomUUID(), deck = randomUUID();
  const store = openStore(directory);
  store.change(s => {
    s.decks.push({ id: deck, name: '复习', newLimit: 2, propositionIds: [id] });
    s.propositions[id] = { id, origin: 'manual', name: '手工', statement: '', version: 1,
      cues: [{ id: cueId, question: 'Q', answer: 'A', latestRating: null }],
      schedule: createSchedule(), firstReviewedAt: null, learningCueId: null };
    for (let i = 0; i < size; i++) s.reviews.push({
      requestId: 'old-' + i, ticketId: 'ticket-' + i, rating: 3, at: i + 1,
      propositionId: 'removed-' + i, introduced: true, deckIds: [deck],
    });
  });
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  function launch() {
    const actions = {}, controller = new AbortController();
    activate({ dataDirectory: directory, signal: controller.signal, workers: { register: () => () => {}, list: () => [] },
      learning: { graph: () => ({ propositions: [], chains: [] }) }, events: { emit() {} },
      handle: (name, fn) => { actions[name] = fn; }, cleanup: fn => t.after(fn) });
    return actions;
  }
  return { directory, file, disk, id, deck, store, launch };
}

test('10,000 legacy receipts remain idempotent across a failed replace, retry and restart', t => {
  const { launch, id, disk, directory, file } = library(t, 10000);
  const api = launch(), before = disk();
  const { ticket } = api['next-review']({});
  api['reveal-review']({ ticketId: ticket.id });
  const args = { requestId: 'new', ticketId: ticket.id, rating: 4 };
  const submit = () => api['rate-review'](args);
  for (const method of ['fsyncSync', 'renameSync']) {
    const fault = t.mock.method(fs, method, () => { throw Error('Interrupted ' + method); });
    try { assert.throws(submit, /Interrupted/); }
    finally { fault.mock.restore(); }
    assert.deepEqual(disk(), before);
    assert.deepEqual(fs.readdirSync(directory), ['flashcards.json']);
  }
  assert.equal(submit().ok, true);
  const after = disk();
  assert.equal(after.revision, before.revision + 1);
  assert.equal(after.propositions[id].version, before.propositions[id].version + 1);
  assert.equal(after.reviews.length, 10001);
  assert.deepEqual(after.reviews.slice(0, -1), before.reviews);
  assert.equal(after.reviews.at(-1).requestId, args.requestId);
  assert.equal(submit().ok, true);
  fs.writeFileSync(file + '.orphan.tmp', '{"version":1,"reviews":[');
  const resume = launch();
  assert.equal(resume['rate-review'](args).ok, true);
  assert.equal(resume['rate-review']({ requestId: 'old-9999', ticketId: 'ticket-9999', rating: 3 }).ok, true);
  assert.throws(() => resume['rate-review']({ ...args, rating: 3 }), /different work/);
  assert.deepEqual(disk(), after);
  assert.deepEqual(openStore(directory).get(), after);
});

test('encoded history survives segment boundaries, day changes, general edits and old duplicate IDs', t => {
  const { directory, id, deck, disk, store } = library(t);
  function append(i) {
    store.rate(id, p => {
      p.version++;
      return { requestId: 'r' + i, ticketId: '票' + i, rating: 3, introduced: true, at: 100 + i, deckIds: [deck] };
    });
  }
  const counts = (start, end) => store.introductions(start, end).get(deck) ?? 0;
  assert.equal(counts(100, 125), 0);
  const initial = store.get();
  for (let i = 0; i < 130; i++) append(i);
  assert.equal(initial.reviews.length, 0);
  assert.equal(initial.propositions[id].version, 1);
  assert.equal(counts(100, 125), 25);
  assert.equal(counts(125, 230), 105);
  assert.deepEqual(disk(), store.get());
  store.change(s => {
    s.reviews[0].rating = 2;
    s.reviews.push({ ...s.reviews[0], rating: 1 });
    s.decks[0].name = '引号 " 和换行\n';
  });
  assert.equal(store.receipt('r0').rating, 2);
  assert.equal(counts(100, 101), 2);
  append(130);
  assert.deepEqual(disk(), store.get());
  const restored = openStore(directory);
  assert.deepEqual(restored.get(), store.get());
  assert.equal(restored.receipt('r0').rating, 2);
  assert.equal(restored.receipt('r130').ticketId, '票130');
});

test('a committed rename never cleans up a reused path and late success is reconciled before the next edit', t => {
  const { store, id, deck, disk } = library(t, 5);
  const rename = fs.renameSync;
  const unlink = t.mock.method(fs, 'unlinkSync', () => { throw Error('Unexpected cleanup'); });
  const add = requestId => store.rate(id, p => {
    p.version++;
    return { requestId, rating: 2, introduced: true, deckIds: [deck], at: 200 };
  });
  const today = store.introductions(100, 300);
  try {
    add('ok');
    const fault = t.mock.method(fs, 'renameSync', (from, to) => { rename(from, to); throw Error('Late I/O failure'); });
    try { add('late'); }
    finally { fault.mock.restore(); }
    assert.equal(unlink.mock.callCount(), 0);
  } finally { unlink.mock.restore(); }
  assert.equal(today.get(deck), 2);
  assert.equal(store.receipt('late').rating, 2);
  store.change(s => { s.settings.retention = 0.88; });
  assert.equal(disk().reviews.length, 7);
  assert.deepEqual(disk(), store.get());
});

test('an unconfirmed replacement blocks stale edits until reopening recovers the actual file', t => {
  const { store, id, directory, disk } = library(t);
  const rename = fs.renameSync;
  const fault = t.mock.method(fs, 'renameSync', (from, to) => { rename(from, to); throw Error('Unconfirmed'); });
  const read = t.mock.method(fs, 'readFileSync', () => { throw Error('Unavailable'); });
  try {
    assert.throws(() => store.rate(id, () => ({ requestId: 'pending', rating: 4 })), /Unconfirmed/);
  } finally { read.mock.restore(); fault.mock.restore(); }
  assert.throws(() => store.change(s => { s.decks = []; }), /Reopen/);
  assert.equal(disk().decks.length, 1);
  assert.equal(openStore(directory).receipt('pending').rating, 4);
});
