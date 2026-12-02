// Voice interruption intent: deliberately narrow, deterministic classification.
// A false queue only delays a message; a false steer cuts into running work, so
// only leading conversational control or correction phrases count as high-confidence.
const PUNCT = '[,.;:!?…—–-]'

const DEFERRAL_RULES = [
  /^when\s+(?:you're|you’re|you are|you've|you’ve|you have|you)\s+(?:done|finished|complete|ready)\b/i,
  /^when\s+(?:this|that)\s+(?:is\s+)?(?:done|finished|complete)\b/i,
  /^after\s+(?:this|that|you\s+finish|you're\s+done|you’re\s+done|you\s+are\s+done|you've\s+finished|you’ve\s+finished|you\s+have\s+finished)\b/i,
  /^once\s+(?:you\s+finish|you're\s+done|you’re\s+done|you\s+are\s+done|you've\s+finished|you’ve\s+finished|you\s+have\s+finished|this\s+is\s+done)\b/i,
  /^later\b/i,
  /^next(?:\s+up)?\b/i,
  /^(?:等你(?:做完|完成|忙完)|当你(?:做完|完成)|做完这个(?:之后|以后|后)?|完成这个(?:之后|以后|后)?|完成后|之后|接下来|待会儿|稍后)/,
]

const HIGH_CONFIDENCE_RULES = [
  ['wait a second', new RegExp(`^wait\\s+a\\s+(?:sec|second|minute|moment)(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ['one sec', new RegExp(`^(?:one|just\\s+a)\\s+(?:sec|second|moment)(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ['hold on', new RegExp(`^hold\\s+on(?!\\s+to\\b)(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ['hang on', new RegExp(`^hang\\s+on(?!\\s+to\\b)(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ['wait', new RegExp(`^wait(?:(?:\\s*${PUNCT}+)?\\s+(?=use\\b|change\\b|ignore\\b|forget\\b|keep\\b|switch\\b|replace\\b|cancel\\b|stop\\b|check\\b|read\\b|open\\b|fix\\b|update\\b|edit\\b|go\\s+back\\b|don't\\b|do\\s+not\\b)|\\s*${PUNCT}+(?=\\s*\\S)|$)`, 'i')],
  ['stop that', new RegExp(`^stop\\s+that(?:\\s*${PUNCT}+(?=\\s*\\S)|$)`, 'i')],
  ['stop', new RegExp(`^stop(?:\\s*${PUNCT}+\\s*(?=that's\\b|that\\s+is\\b|not\\b|don't\\b|do\\s+not\\b|wrong\\b|cancel\\b|wait\\b)|$)`, 'i')],
  ['actually', new RegExp(`^actually\\s*${PUNCT}+\\s+(?=use\\b|change\\b|ignore\\b|forget\\b|keep\\b|switch\\b|replace\\b|make\\b|cancel\\b|stop\\b|check\\b|read\\b|open\\b|fix\\b|update\\b|edit\\b|go\\s+back\\b|don't\\b|do\\s+not\\b)`, 'i')],
  ['actually no', new RegExp(`^actually(?:\\s*${PUNCT}+)?\\s+no\\b`, 'i')],
  ['no wait', new RegExp(`^no(?:\\s*${PUNCT}+)?\\s+wait\\b`, 'i')],
  ['no', new RegExp(`^no\\s*${PUNCT}+\\s+(?=use\\b|change\\b|ignore\\b|forget\\b|not\\b|that's\\b|thats\\b|that\\s+is\\b|don't\\b|do\\s+not\\b|wrong\\b|cancel\\b|stop\\b)`, 'i')],
  ['interrupt', new RegExp(`^interrupt(?:\\s*${PUNCT}+(?=\\s*\\S)|$)`, 'i')],
  ['scratch that', new RegExp(`^scratch\\s+that(?:\\s*${PUNCT}+(?=\\s*\\S)|$)`, 'i')],
  ['cancel that', new RegExp(`^cancel\\s+that(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ['quick correction', new RegExp(`^quick\\s+correction(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ["that's wrong", new RegExp(`^that's\\s+wrong(?:\\s*${PUNCT}+)?(?=\\s+\\S|$)`, 'i')],
  ['instead', /^instead\b/i],
  ['暂停一下', /^暂停一下/],
  ['停一下', /^停一下/],
  ['打断一下', /^打断一下/],
  ['等一下', /^等一下/],
  ['等下', /^等下/],
  ['等等', /^等等/],
  ['稍等', /^稍等/],
  ['先别', /^先别/],
  ['不是这样', /^不是这样/],
  ['不对', /^不对/],
]

const OBVIOUS_TASK_RULES = [
  /^wait\s+(?:for|until)\b/i,
  /^stop\s+(?:the|a|an|your|my|our|their)\s+(?:[\w-]+\s+){0,3}(?:server|service|job|jobs|process|processes|task|tasks|test|tests|build|builds|command|commands|container|containers|worker|workers|script|scripts)\b/i,
  /^actually\s+(?:implement|add|create|build|write|refactor|fix|update|change)\b/i,
  /^hold\s+on\s+to\b/i,
  /^hang\s+on\s+to\b/i,
  /^hold\s+(?!on\b)/i,
  /^hang\s+(?!on\b)/i,
  /^停止/,
  /^等待/,
]

const UNCERTAIN_RULES = [
  /^wait\b/i,
  /^stop\b/i,
  /^actually\b/i,
  /^no\b/i,
  /^hold\s+on\b/i,
  /^hang\s+on\b/i,
  /^interrupt\b/i,
  /^use\b.{0,160}\binstead\b/i,
  /^change\s+that\b/i,
  /^stop\s+(?:using|editing|changing|modifying|deleting)\b/i,
  /^改成/,
  /^换成/,
  /^其实/,
  /^实际上/,
]

const normalize = transcript => String(transcript ?? '').replace(/’/g, "'").replace(/\s+/g, ' ').trim()

export function classifyVoiceInterruption(input = {}) {
  const transcript = normalize(input?.transcript ?? input?.text)
  const botState = input?.botState === true || input?.running === true
    ? 'running'
    : input?.botState !== undefined
      ? String(input.botState).toLowerCase()
      : 'idle'
  const queuedCount = Number.isFinite(input?.queuedCount) && input.queuedCount > 0 ? Math.floor(input.queuedCount) : 0
  const base = { sendMode: 'queue', botState, queuedCount }
  if (transcript === '') {
    return { ...base, decision: 'queue', intent: 'empty', confidence: 'none', reason: 'empty transcript' }
  }

  if (DEFERRAL_RULES.some(rule => rule.test(transcript))) {
    return { ...base, decision: 'queue', intent: 'deferral', confidence: 'high', reason: 'explicit deferral' }
  }

  for (const [match, rule] of HIGH_CONFIDENCE_RULES) {
    if (!rule.test(transcript)) continue
    const running = botState === 'running'
    return {
      ...base,
      decision: running ? 'steer' : 'queue',
      sendMode: running ? 'steer' : 'queue',
      intent: 'interruption',
      confidence: 'high',
      reason: running ? 'high-confidence interruption' : 'interruption without a running turn',
      match,
    }
  }

  if (OBVIOUS_TASK_RULES.some(rule => rule.test(transcript))) {
    return { ...base, decision: 'queue', intent: 'ordinary', confidence: 'low', reason: 'ordinary instruction' }
  }

  if (UNCERTAIN_RULES.some(rule => rule.test(transcript))) {
    return { ...base, decision: 'uncertain', intent: 'uncertain', confidence: 'low', reason: 'ambiguous leading control phrase' }
  }

  return { ...base, decision: 'queue', intent: 'ordinary', confidence: 'low', reason: 'ordinary instruction' }
}
