// External schedules are limited to an authorized public Bot's own chat. In particular,
// never forward the Settings catalog: it includes other owners, delivery history and Session ids.
const text = maxLength => ({ type: 'string', minLength: 1, maxLength })
const bot = { ...text(256), description: 'Exact public Bot ID, not a group or Session ID' }
const id = { ...text(256), description: 'Schedule ID from dsbot_list_schedules' }
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const daily = { time: { ...text(8), description: 'HH:mm or HH:mm:ss' }, timeZone: { ...text(100), description: 'IANA time zone, e.g. Europe/Paris' } }
const timing = (kind, fields) => object({ kind: { const: kind }, ...fields })
const when = { oneOf: [
  timing('at', { at: { ...text(40), description: 'Future ISO timestamp with Z or an explicit offset' } }),
  timing('every', { minutes: { type: 'integer', minimum: 1, maximum: 10080 } }),
  timing('daily', daily),
  timing('weekly', { ...daily, weekdays: { type: 'array', minItems: 1, maxItems: 7, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: 7 }, description: 'Monday = 1, Sunday = 7' } }),
] }
const fields = { title: text(120), prompt: text(16000), when }
const manage = (action, description, inputSchema = object({ bot, id })) => ({ name: `dsbot_${action}_schedule`, scope: 'schedule:manage', description, inputSchema })
export const scheduleTools = [
  { name: 'dsbot_list_schedules', scope: 'schedule:read', description: 'List schedules and prompts for one authorized public Bot.', inputSchema: object({ bot }) },
  manage('create', 'Schedule a prompt in this Bot’s chat. It will run with the Bot’s permissions.', object({ bot, ...fields })),
  manage('update', 'Change title, prompt or timing in place. Does not change ownership.', object({ bot, id, ...fields }, ['bot', 'id'])),
  manage('pause', 'Pause future deliveries.'),
  manage('resume', 'Resume at the next future occurrence.'),
  manage('delete', 'Permanently delete the schedule and saved deliveries.'),
]

const fail = (code, message) => { throw Object.assign(new Error(message), { code }) }
const invalid = () => fail('api/invalid-schedule', 'Check the schedule fields, time, time zone and date.')
function validate(input, schema) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  if (schema.required.some(k => !Object.hasOwn(input, k))) invalid()
  for (const [key, value] of Object.entries(input)) {
    if (!Object.hasOwn(schema.properties, key)) invalid()
    const rule = schema.properties[key]
    if (rule.type === 'string' && (typeof value !== 'string' || !value.trim() || value.length > rule.maxLength)) invalid()
    if (rule.type === 'integer' && (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum)) invalid()
    if (rule.type === 'array' && (!Array.isArray(value) || !value.length || value.length > 7 || new Set(value).size !== value.length
      || value.some(day => !Number.isInteger(day) || day < 1 || day > 7))) invalid()
  }
}

function validateTiming(value) {
  const schema = when.oneOf.find(item => item.properties.kind.const === value?.kind)
  if (!schema) invalid()
  validate(value, schema)
  if (value.kind === 'at') {
    const stamp = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(value.at)
    if (!stamp || !(Date.parse(value.at) > Date.now()) || new Date(stamp[1]).toISOString().slice(0, 10) !== stamp[1]) invalid()
  }
  if (value.timeZone !== undefined) {
    try { new Intl.DateTimeFormat('en', { timeZone: value.timeZone }) } catch { invalid() }
  }
}

function summary(task) {
  const { id, title, prompt, kind, state, status, scheduledAt, everySeconds, time, timeZone, weekdays, expression } = task
  return { id, title, prompt, kind, state, status, scheduledAt, everySeconds, time, timeZone, weekdays, expression }
}

export async function callSchedule(rt, principal, spec, args, audit) {
  validate(args, spec.inputSchema)
  if (args.when !== undefined) validateTiming(args.when)
  const action = spec.name.split('_')[1]
  if (action === 'update' && !Object.keys(fields).some(k => Object.hasOwn(args, k))) invalid()
  const botId = args.bot
  const owns = owner => owner?.botId === botId && owner.roomId === undefined
  const authorize = () => {
    if (!principal.hasScope(spec.scope) || !principal.isCurrent()) fail('api/token-changed', 'Token authorization changed.')
    const target = rt.botOf(botId)
    if (!target || target.id !== botId || target.private || !principal.canAccessBot(botId)) fail('bot/not-found', 'Bot not found.')
    if (rt.readOnly() !== undefined) fail('bot/read-only', 'Host is read-only.')
  }
  const missing = () => fail('schedule/not-found', 'Schedule not found.')
  const guard = owner => {
    authorize()
    if (!owns(owner)) missing()
  }
  authorize()
  audit.targetKind = 'bot'
  audit.targetId = botId
  const unavailable = () => fail('schedule/unavailable', 'Automation tasks are unavailable.')
  if (!rt.scheduleEndpoint) unavailable()
  const view = await rt.scheduleEndpoint('schedules').catch(unavailable)
  authorize()
  if (!view.available) unavailable()
  const tasks = view.tasks.filter(owns)
  if (action === 'list') return { bot: botId, canEdit: view.canPause, tasks: tasks.map(summary) }
  if (['pause', 'resume', 'update'].includes(action) && !view.canPause) unavailable()
  const body = { target: botId }
  if (action !== 'create') {
    const matches = tasks.filter(task => task.id === args.id)
    if (matches.length !== 1) missing()
    body.id = args.id
    body.sessionId = matches[0].sessionId
  }
  if (args.title !== undefined) body.title = args.title.trim()
  if (args.prompt !== undefined) body.prompt = `[Scheduled via DS Bot API · ${principal.keyId}] ${args.prompt.trim()}`
  if (args.when !== undefined) body.when = args.when
  const toggle = action === 'pause' || action === 'resume'
  if (toggle) body.active = action === 'resume'
  try {
    const result = await rt.scheduleEndpoint(toggle ? 'schedule-pause' : `schedule-${action}`, body, guard)
    authorize()
    return { bot: botId, id: result.id, action }
  } catch (error) {
    if (['api/token-changed', 'bot/read-only', 'bot/not-found', 'schedule/not-found'].includes(error?.code)) throw error
    // DSH errors may include internal paths and Session identifiers.
    fail('schedule/refused', 'Schedule change refused. Check its timing and current state, then list schedules again.')
  }
}
