export function triageDecision(votes, threshold, requiredJudges = 2) {
  const valid = votes.filter(vote => vote.valid)
  const confidence = valid.reduce((mean, vote, index) => mean + (vote.confidence - mean) / (index + 1), 0)
  const enoughJudges = new Set(votes.map(vote => vote.judge)).size >= requiredJudges
  const quorum = Math.max(requiredJudges, Math.ceil(votes.length * 2 / 3))
  const agreed = enoughJudges && valid.length >= quorum && new Set(valid.map(vote => vote.route)).size === 1 && confidence >= threshold
  return {
    decision: agreed ? 'route' : 'handoff',
    ...(agreed ? { route: valid[0].route } : {}),
    ...(!enoughJudges ? { required_judges: requiredJudges } : {}),
    confidence, threshold,
  }
}
