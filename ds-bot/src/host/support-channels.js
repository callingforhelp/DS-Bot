import { supportError } from './support-knowledge.js'

export function createSupportChannels() {
  const adapters = new Map()
  const resolve = entry => {
    const explicit = entry?.support?.origin?.channel
    if (typeof explicit === 'string' && explicit) return adapters.get(explicit)
    for (const adapter of adapters.values()) {
      if (typeof adapter.matches === 'function' && adapter.matches(entry)) return adapter
    }
    return undefined
  }
  return {
    register(name, adapter) {
      if (typeof name !== 'string' || !name.trim() || typeof adapter?.sendReply !== 'function') {
        throw supportError('Invalid support channel adapter')
      }
      adapters.set(name, adapter)
      return () => { if (adapters.get(name) === adapter) adapters.delete(name) }
    },
    unregister(name) { adapters.delete(name) },
    resolve,
    list() { return [...adapters.keys()] },
    async sendReply(entry, text, question) {
      const adapter = resolve(entry)
      if (!adapter) throw supportError('Customer channel unavailable', 409)
      await adapter.sendReply(entry, text, question)
    },
  }
}
