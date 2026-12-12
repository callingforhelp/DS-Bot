export const CODEX_PROVIDER = 'local-codex-cli'
export const ASTRA_MODEL = 'gpt-6.3-astra'
export const ASTRA_REF = `${CODEX_PROVIDER}/${ASTRA_MODEL}`

export const persistentWorker = route => route?.ref === ASTRA_REF && route.effort === 'persistent'

export function codexOwner(bot) {
  return !bot?.pendingModelChange && bot?.model?.startsWith(`${CODEX_PROVIDER}/`) === true
    && (bot.appliedModel === undefined || bot.appliedModel.startsWith(`${CODEX_PROVIDER}/`))
}
