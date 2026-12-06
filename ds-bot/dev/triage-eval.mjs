#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { triageDecision } from '../src/host/triage-decision.js'

const probability = value => Number.isFinite(value) && value >= 0 && value <= 1
const nonempty = value => typeof value === 'string' && value.trim() !== ''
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

export function evaluateRouting(labels, ballots, thresholds = [0.7]) {
  const expected = index(labels, 'labels')
  const observed = index(ballots, 'ballots')
  if (!expected.size || expected.size !== observed.size) throw new Error('Expected matching nonempty label and ballot IDs')
  if (!thresholds.length || !thresholds.every(probability)) throw new Error('Thresholds must be numbers from 0 to 1')
  let candidateMisses = 0
  const cases = [...expected].map(([id, label]) => {
    const row = observed.get(id)
    if (!row) throw new Error(`Missing ballots for ${id}`)
    if (label.expected_route !== null && !nonempty(label.expected_route)) throw new Error(`Invalid expected_route for ${id}`)
    if (!Array.isArray(row.routes) || row.routes.length < 2 || !row.routes.every(nonempty) || new Set(row.routes).size !== row.routes.length) throw new Error(`Invalid routes for ${id}`)
    if (!Array.isArray(row.votes) || row.votes.length < 1 || row.votes.length > 3
      || new Set(row.votes.map(vote => vote?.judge)).size !== row.votes.length || !row.votes.every(vote => ballotOk(vote, row.routes))
      || !ballotOk(row.baseline, row.routes)) throw new Error(`Invalid ballots for ${id}`)
    if (label.expected_route !== null && !row.routes.includes(label.expected_route)) candidateMisses++
    return { ...row, expected_route: label.expected_route }
  })
  return {
    cases: cases.length,
    candidate_misses: candidateMisses,
    thresholds: [...new Set(thresholds)].map(threshold => {
      const predictions = cases.map(({ id, expected_route, votes, baseline }) => ({
        id, expected_route,
        ensemble: triageDecision(votes, threshold).route ?? null,
        same_agent: triageDecision([baseline], threshold, 1).route ?? null,
      }))
      return { threshold, ensemble: metrics(predictions, 'ensemble'), same_agent: metrics(predictions, 'same_agent'), predictions }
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
    const [labels, ballots, ...thresholds] = process.argv.slice(2)
    if (!labels || !ballots) throw new Error('Usage: node dev/triage-eval.mjs labels.jsonl ballots.jsonl [threshold ...]')
    const result = evaluateRouting(await jsonl(labels), await jsonl(ballots), thresholds.length ? thresholds.map(value => value.trim() ? Number(value) : NaN) : undefined)
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
