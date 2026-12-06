import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateRouting } from '../dev/triage-eval.mjs'

const valid = (judge, route, confidence = 0.8) => ({ judge, route, confidence, valid: true })
const invalid = { judge: 'c', valid: false }
const routes = ['quote', 'drawing_review']
const quote = valid('a', 'quote')
const drawing = valid('a', 'drawing_review')
const labels = [
  { id: 'quote', expected_route: 'quote' },
  { id: 'mismatch', expected_route: 'drawing_review' },
  { id: 'handoff', expected_route: null },
  { id: 'missing', expected_route: 'order_status' },
]
const ballots = [
  { id: 'quote', routes, votes: [quote, valid('b', 'quote'), invalid], baseline: drawing },
  { id: 'mismatch', routes, votes: [quote, valid('b', 'quote')], baseline: drawing },
  { id: 'handoff', routes, votes: [quote, valid('b', 'drawing_review')], baseline: quote },
  { id: 'missing', routes, votes: [quote, invalid], baseline: invalid },
]

test('offline routing scores coverage, precision, handoffs and the same-agent baseline', () => {
  const report = evaluateRouting(labels, [...ballots].reverse(), [0.8, 0.9])
  assert.equal(report.candidate_misses, 1)
  assert.deepEqual(report.thresholds[0].ensemble, {
    routed: 2, wrong_routes: 1, correct_handoffs: 1, missed_routes: 1, coverage: 0.5, route_precision: 0.5, accuracy: 0.5,
  })
  assert.deepEqual(report.thresholds[0].same_agent, {
    routed: 3, wrong_routes: 2, correct_handoffs: 0, missed_routes: 1, coverage: 0.75, route_precision: 1 / 3, accuracy: 0.25,
  })
  assert.deepEqual(report.thresholds[0].predictions.map(row => row.ensemble), ['quote', 'quote', null, null])
  assert.equal(report.thresholds[1].ensemble.route_precision, null)
  assert.equal(report.thresholds[1].same_agent.coverage, 0)
})

test('offline evaluation refuses unpaired, ambiguous or malformed data', () => {
  assert.throws(() => evaluateRouting(labels, ballots.slice(1)), /matching/)
  assert.throws(() => evaluateRouting(labels, [...ballots.slice(1), ballots[1]]), /duplicate/)
  assert.throws(() => evaluateRouting(labels, [{ ...ballots[0], baseline: valid('a', 'not-a-candidate') }, ...ballots.slice(1)]), /Invalid ballots/)
  assert.throws(() => evaluateRouting(labels, [{ ...ballots[0], votes: [quote, quote] }, ...ballots.slice(1)]), /Invalid ballots/)
  assert.throws(() => evaluateRouting([{ id: 'quote' }], [ballots[0]]), /Invalid expected_route/)
  assert.throws(() => evaluateRouting(labels, ballots, [1.2]), /Thresholds/)
})
