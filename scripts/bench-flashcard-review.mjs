// Run from the repository root, including an older checkout when comparing versions.
// node scripts/bench-flashcard-review.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'

const sizes = [0, 1_000, 10_000]
const trials = 4
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]

function trial(history) {
  const plugin = createRequire(path.resolve('plugins/flashcards/src/backend.cjs'))
  const { activate } = plugin('./backend.cjs')
  const { openStore } = plugin('./store.cjs')
  const { createSchedule, rate } = plugin('./scheduler.cjs')
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'lh-review-'))
  const file = path.join(directory, 'flashcards.json')
  const controller = new AbortController()
  const handlers = new Map()
  const cleanup = []
  try {
    openStore(directory).change(state => {
      const deck = { id: randomUUID(), name: 'fixture', newLimit: 20, propositionIds: [] }
      state.decks.push(deck)
      for (let n = 0; n < 10; n++) {
        const id = 'manual:' + randomUUID()
        const cue = { id: randomUUID(), question: 'Q' + n, answer: 'A' + n, latestRating: null }
        state.propositions[id] = {
          id, origin: 'manual', name: 'fixture' + n, statement: '', cues: [cue],
          schedule: createSchedule(), firstReviewedAt: null, learningCueId: null, version: 1,
        }
        deck.propositionIds.push(id)
      }
      // Historical receipts deliberately reference cards which no longer exist.
      const now = Date.now()
      for (let n = 0; n < history; n++) {
        const at = now - 604_800_000 - n * 1_200_000
        const before = createSchedule(at)
        state.reviews.push({
          id: randomUUID(), requestId: randomUUID(), ticketId: randomUUID(),
          propositionId: 'manual:' + randomUUID(), cueId: randomUUID(), rating: 3, at,
          before, after: rate(before, 3, at, state.settings), introduced: true,
          deckIds: [deck.id], settings: structuredClone(state.settings),
        })
      }
    })
    activate({
      dataDirectory: directory, signal: controller.signal,
      workers: { register: () => () => {}, list: () => [] },
      learning: { graph: () => ({ propositions: [], chains: [] }) },
      events: { emit() {} },
      handle: (name, handler) => handlers.set(name, handler),
      cleanup: fn => cleanup.push(fn),
    })

    const samples = []
    const requests = []
    const rateReview = handlers.get('rate-review')
    for (let n = 0; n < 8; n++) {
      const { ticket } = handlers.get('next-review')({})
      handlers.get('reveal-review')({ ticketId: ticket.id })
      const args = { ticketId: ticket.id, rating: 4, requestId: randomUUID() }
      requests.push(args.requestId)
      const start = performance.now()
      const result = rateReview(args)
      const elapsed = performance.now() - start
      assert.equal(result.ok, true)
      if (n > 0) samples.push({ ms: +elapsed.toFixed(3), snapshotBytes: fs.statSync(file).size })
    }
    const peakKiB = process.resourceUsage().maxRSS
    const records = JSON.parse(fs.readFileSync(file, 'utf8')).reviews
    assert.equal(records.length, history + 8)
    assert.deepEqual(records.slice(history).map(r => r.requestId), requests)
    return { samples, peakKiB }
  } finally {
    controller.abort()
    for (const fn of cleanup.reverse()) fn()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--trial') {
  const history = Number(process.argv[3])
  assert.ok(sizes.includes(history))
  console.log(JSON.stringify(trial(history)))
} else {
  const results = sizes.map(history => {
    const runs = Array.from({ length: trials }, () => JSON.parse(execFileSync(process.execPath,
      [process.argv[1], '--trial', String(history)], { encoding: 'utf8', windowsHide: true })))
    const samples = runs.flatMap(r => r.samples)
    const times = samples.map(s => s.ms)
    return {
      history, count: times.length, p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95),
      peakKiB: Math.max(...runs.map(r => r.peakKiB)),
      medianSnapshotBytes: percentile(samples.map(s => s.snapshotBytes), 0.5), runs,
    }
  })
  console.log(JSON.stringify({
    node: process.version, platform: process.platform, trials,
    method: '10 cards, one warm-up + seven ratings per process, nearest ranks. Fail fast on bad receipts. ' +
      'Peak RSS includes fixtures. Snapshot sizes are logical bytes, not physical disk traffic.',
    results,
  }, null, 2))
}
