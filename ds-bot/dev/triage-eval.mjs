#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { triageDecision } from '../src/host/triage-decision.js'

const probability = value => Number.isFinite(value) && value >= 0 && value <= 1
const nonempty = value => typeof value === 'string' && value.trim() !== ''
const timestamp = value => Number.isSafeInteger(value) && value >= 0
const ballotOk = (ballot, routes) => nonempty(ballot?.judge) && (ballot.valid === false
  || (ballot.valid === true && routes.includes(ballot.route) && probability(ballot.confidence)))

function index(rows, kind) {
  const result = new Map()
  for (const row of rows) {
    if (!nonempty(row?.id) || result.has(row.id)) throw new Error(`Missing or duplicate ID in ${kind}`)
    result.set(row.id, row)
  }
  return result
}

function metrics(predictions, key) {
  const routed = predictions.filter(row => row[key] !== null)
  const correctRoutes = routed.filter(row => row[key] === row.expected_route).length
  const correct = predictions.filter(row => row[key] === row.expected_route).length
  return {
    routed: routed.length,
    wrong_routes: routed.length - correctRoutes,
    correct_handoffs: correct - correctRoutes,
    missed_routes: predictions.length - routed.length - (correct - correctRoutes),
    coverage: routed.length / predictions.length,
    route_precision: routed.length ? correctRoutes / routed.length : null,
    accuracy: correct / predictions.length,
  }
}

function indexHistory(history) {
  const customers = new Map()
  for (const event of history) {
    if (!nonempty(event?.customer_id) || !nonempty(event?.specialist_id) || !timestamp(event?.handled_at)
      || !['accepted', 'rejected'].includes(event?.result)) throw new Error('Invalid specialist history event')
    if (event.result !== 'accepted') continue
    if (!customers.has(event.customer_id)) customers.set(event.customer_id, [])
    customers.get(event.customer_id).push(event)
  }
  for (const events of customers.values()) events.sort((a, b) => b.handled_at - a.handled_at)
  return customers
}

function predictSameAgent(row, history) {
  const routesBySpecialist = new Map()
  for (const [route, id] of Object.entries(row.specialists)) {
    routesBySpecialist.set(id, routesBySpecialist.has(id) ? null : route)
  }
  let latest
  let prediction = null
  for (const event of history.get(row.customer_id) ?? []) {
    if (event.handled_at >= row.received_at) continue
    if (latest !== undefined && event.handled_at < latest) break
    const route = routesBySpecialist.get(event.specialist_id)
    if (!route) continue
    if (prediction !== null && prediction !== route) return null
    latest = event.handled_at
    prediction = route
  }
  return prediction
}

export function evaluateRouting(labels, ballots, { history = [], thresholds = [0.7], datasetKind = 'fixture' } = {}) {
  const expected = index(labels, 'labels')
  const observed = index(ballots, 'ballots')
  if (!expected.size || expected.size !== observed.size) throw new Error('Expected matching nonempty label and ballot IDs')
  if (!thresholds.length || !thresholds.every(probability)) throw new Error('Thresholds must be numbers from 0 to 1')
  if (!['fixture', 'staff-labeled'].includes(datasetKind)) throw new Error('Dataset kind must be fixture or staff-labeled')
  const priorSpecialists = indexHistory(history)
  let candidateMisses = 0
  const cases = [...expected].map(([id, label]) => {
    const row = observed.get(id)
    if (!row) throw new Error(`Missing ballots for ${id}`)
    if (label.expected_route !== null && !nonempty(label.expected_route)) throw new Error(`Invalid expected_route for ${id}`)
    if (!Array.isArray(row.routes) || row.routes.length < 2 || !row.routes.every(nonempty) || new Set(row.routes).size !== row.routes.length) throw new Error(`Invalid routes for ${id}`)
    if (!nonempty(row.customer_id) || !timestamp(row.received_at) || !row.specialists || typeof row.specialists !== 'object' || Array.isArray(row.specialists)
      || Object.entries(row.specialists).some(([route, id]) => !row.routes.includes(route) || !nonempty(id))) throw new Error(`Invalid customer or specialist mapping for ${id}`)
    if (!Array.isArray(row.votes) || row.votes.length < 1 || row.votes.length > 3
      || new Set(row.votes.map(vote => vote?.judge)).size !== row.votes.length || !row.votes.every(vote => ballotOk(vote, row.routes))
      || !ballotOk(row.intake_only, row.routes)) throw new Error(`Invalid ballots for ${id}`)
    if (label.expected_route !== null && !row.routes.includes(label.expected_route)) candidateMisses++
    return { ...row, expected_route: label.expected_route, same_agent: predictSameAgent(row, priorSpecialists) }
  })
  const sameAgentPredictions = cases.map(({ id, expected_route, same_agent }) => ({ id, expected_route, same_agent }))
  return {
    dataset_kind: datasetKind,
    cases: cases.length,
    candidate_misses: candidateMisses,
    same_agent: metrics(sameAgentPredictions, 'same_agent'),
    thresholds: [...new Set(thresholds)].map(threshold => {
      const predictions = cases.map(({ id, expected_route, votes, intake_only, same_agent }) => ({
        id, expected_route, same_agent,
        ensemble: triageDecision(votes, threshold).route ?? null,
        intake_only: triageDecision([intake_only], threshold, 1).route ?? null,
      }))
      return { threshold, ensemble: metrics(predictions, 'ensemble'), intake_only: metrics(predictions, 'intake_only'), predictions }
    }),
  }
}

async function jsonl(path) {
  return (await readFile(path, 'utf8')).split(/\r?\n/).flatMap((line, i) => {
    if (!line.trim()) return []
    try { return [JSON.parse(line)] }
    catch { throw new Error(`Invalid JSON on line ${i + 1} of ${path}`) }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [datasetKind, labels, ballots, history, ...thresholds] = process.argv.slice(2)
    if (!datasetKind || !labels || !ballots || !history) throw new Error('Usage: node dev/triage-eval.mjs <fixture|staff-labeled> labels.jsonl ballots.jsonl history.jsonl [threshold ...]')
    const result = evaluateRouting(await jsonl(labels), await jsonl(ballots), {
      datasetKind, history: await jsonl(history), ...(thresholds.length ? { thresholds: thresholds.map(value => value.trim() ? Number(value) : NaN) } : {}),
    })
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
