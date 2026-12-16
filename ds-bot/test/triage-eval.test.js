import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateRouting } from '../dev/triage-eval.mjs'

const valid = (judge, route, confidence = 0.8) => ({ judge, route, confidence, valid: true })
const invalid = { judge: 'c', valid: false }
const routes = ['quote', 'drawing_review']
const quote = valid('a', 'quote')
const drawing = valid('a', 'drawing_review')
const specialists = { quote: 'quotes', drawing_review: 'drawings' }
const ballot = (id, customer_id, votes, intake_only, options = {}) => ({
  id, customer_id, received_at: 20, routes, specialists, votes, intake_only, ...options,
})
const handled = (customer_id, specialist_id, handled_at, result = 'accepted') => ({
  customer_id, specialist_id, handled_at, result,
})
const labels = [
  { id: 'quote', expected_route: 'quote' },
  { id: 'mismatch', expected_route: 'drawing_review' },
  { id: 'handoff', expected_route: null },
  { id: 'missing', expected_route: 'order_status' },
]
const ballots = [
  ballot('quote', 'repeat', [quote, valid('b', 'quote'), invalid], drawing),
  ballot('mismatch', 'first-contact', [quote, valid('b', 'quote')], drawing),
  ballot('handoff', 'rejected', [quote, valid('b', 'drawing_review')], quote),
  ballot('missing', 'other', [quote, invalid], invalid),
]

test('offline routing scores all three predictors against the same held-out cases', () => {
  const history = [
    handled('repeat', 'quotes', 13),
    handled('repeat', 'drawings', 19, 'rejected'),
    handled('repeat', 'drawings', 20),
    handled('repeat', 'drawings', 30),
    handled('repeat', 'drawings', 12),
    handled('rejected', 'quotes', 10, 'rejected'),
    handled('other', 'orders', 4),
  ]
  const report = evaluateRouting(labels, [...ballots].reverse(), { history, thresholds: [0.8, 0.9] })
  assert.equal(report.dataset_kind, 'fixture')
  assert.equal(report.candidate_misses, 1)
  assert.deepEqual(report.thresholds[0].ensemble, {
    routed: 2, wrong_routes: 1, correct_handoffs: 1, missed_routes: 1, coverage: 0.5, route_precision: 0.5, accuracy: 0.5,
  })
  assert.deepEqual(report.thresholds[0].intake_only, {
    routed: 3, wrong_routes: 2, correct_handoffs: 0, missed_routes: 1, coverage: 0.75, route_precision: 1 / 3, accuracy: 0.25,
  })
  assert.deepEqual(report.same_agent, {
    routed: 1, wrong_routes: 0, correct_handoffs: 1, missed_routes: 2, coverage: 0.25, route_precision: 1, accuracy: 0.5,
  })
  assert.deepEqual(report.thresholds[0].predictions.map(row => row.ensemble), ['quote', 'quote', null, null])
  assert.deepEqual(report.thresholds.map(item => item.predictions.map(row => row.same_agent)), [['quote', null, null, null], ['quote', null, null, null]])
  assert.equal(report.thresholds[1].ensemble.route_precision, null)
  assert.equal(report.thresholds[1].intake_only.coverage, 0)
})

test('same-agent replay uses only actual prior handling, not earlier held-out labels', () => {
  const first = ballot('one', 'repeat', [quote], quote, { received_at: 10 })
  const second = ballot('two', 'repeat', [quote], quote, { received_at: 20 })
  const history = [
    handled('repeat', 'drawings', 11),
    handled('repeat', 'quotes', 21),
    handled('repeat', 'retired', 18),
    handled('another', 'quotes', 5),
  ]
  const rows = [{ id: 'one', expected_route: 'quote' }, { id: 'two', expected_route: 'quote' }]
  const predict = (cases, source = history) => evaluateRouting(cases, [second, first], { history: source, datasetKind: 'staff-labeled' })
  const report = predict(rows)
  assert.equal(report.dataset_kind, 'staff-labeled')
  assert.deepEqual(report.thresholds[0].predictions.map(row => row.same_agent), [null, 'drawing_review'])
  assert.deepEqual(predict([{ ...rows[0], expected_route: 'drawing_review' }, rows[1]]).thresholds[0].predictions.map(row => row.same_agent), [null, 'drawing_review'])
  assert.deepEqual(predict(rows, []).thresholds[0].predictions.map(row => row.same_agent), [null, null])
  assert.deepEqual(predict(rows, [...history, handled('repeat', 'quotes', 11)]).thresholds[0].predictions.map(row => row.same_agent), [null, null])
})

test('offline evaluation refuses unpaired, ambiguous or malformed data', () => {
  assert.throws(() => evaluateRouting(labels, ballots.slice(1)), /matching/)
  assert.throws(() => evaluateRouting(labels, [...ballots.slice(1), ballots[1]]), /duplicate/)
  assert.throws(() => evaluateRouting(labels, [{ ...ballots[0], intake_only: valid('a', 'not-a-candidate') }, ...ballots.slice(1)]), /Invalid ballots/)
  assert.throws(() => evaluateRouting(labels, [{ ...ballots[0], votes: [quote, quote] }, ...ballots.slice(1)]), /Invalid ballots/)
  assert.throws(() => evaluateRouting([{ id: 'quote' }], [ballots[0]]), /Invalid expected_route/)
  assert.throws(() => evaluateRouting(labels, ballots, { thresholds: [1.2] }), /Thresholds/)
  assert.throws(() => evaluateRouting(labels, ballots, { history: [handled('repeat', 'quotes', 'tomorrow')] }), /Invalid specialist history/)
  assert.throws(() => evaluateRouting(labels, [{ ...ballots[0], specialists: { typo: 'quotes' } }, ...ballots.slice(1)]), /Invalid customer or specialist mapping/)
  assert.throws(() => evaluateRouting(labels, ballots, { datasetKind: 'production' }), /Dataset kind/)
})
