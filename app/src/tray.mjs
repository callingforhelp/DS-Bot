// The system tray: the way back to a hidden window and the one ordinary way out.

/**
 * @param {{
 *   Tray: new (image: object) => object,
 *   Menu: { buildFromTemplate: (template: object[]) => object },
 *   platform: string,
 *   image: object,
 *   tooltip: string,
 *   open: { label: string, run: () => void },
 *   quit: { label: string, run: () => void },
 *   computer?: { onAction: (kind: string, botId: string | null) => void, stopAll?: () => string },
 *   cliShim?: { label: string, run: () => void },
 *   log?: Pick<Console, 'warn'>,
 * }} options the mark, the tooltip and the entries of the menu
 * @returns {{ tray: object, relabel: () => void, setComputer: (entries: object[]) => void, setCliShim: (shim?: { label: string, run: () => void }) => void, setSwarmBadge: (alert?: { count?: number, label?: string }) => void, dispose: () => void }}
 */
export function createTray({ Tray, Menu, platform, image, tooltip, open, quit, computer, cliShim: initialCliShim, log = console }) {
  const tray = new Tray(image)
  let disposed = false
  let entries = []
  let computerKey = '[]'
  let cliShim = initialCliShim
  let cliShimKey = JSON.stringify(initialCliShim?.label ?? null)
  let swarmAlert = null
  let swarmKey = 'null'
  const relabel = () => {
    const tip = swarmAlert?.label ? `${tooltip} (${swarmAlert.label})` : tooltip
    tray.setToolTip(tip)
    if (platform === 'darwin' && typeof tray.setTitle === 'function') {
      tray.setTitle(swarmAlert?.count > 0 ? ` ${swarmAlert.count}` : '')
    }
    const rows = entries.map(entry => ({
      label: entry.label,
      click: () => { computer?.onAction('stop', entry.botId ?? null) },
    }))
    if (entries.length > 1) rows.push({
      label: computer?.stopAll?.() ?? 'Stop all', click: () => { computer?.onAction('stopall', null) },
    })
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: open.label, click: () => { open.run() } },
      ...(swarmAlert?.label ? [{ label: `Swarm: ${swarmAlert.label}`, enabled: false }] : []),
      ...(cliShim ? [{ label: cliShim.label || 'Install dsbot-mem CLI', click: () => { cliShim.run() } }] : []),
      ...(rows.length > 0 ? [{ type: 'separator' }, ...rows] : []),
      { type: 'separator' },
      { label: quit.label, click: () => { quit.run() } },
    ]))
  }
  // macOS opens the menu of the icon instead of a click of its own; there the menu is the
  // way back to the window.
  if (platform !== 'darwin') tray.on('click', () => { open.run() })
  relabel()
  return {
    tray,
    relabel,
    /** The same entries the floating indicator shows, while any Bot is on the computer. */
    setComputer(next) {
      const filtered = Array.isArray(next) ? next.filter(entry => entry && typeof entry.label === 'string') : []
      const nextKey = JSON.stringify(filtered.map(entry => [entry.label, entry.botId ?? null]))
      if (nextKey === computerKey) return
      computerKey = nextKey
      entries = filtered
      if (!disposed) relabel()
    },
    setCliShim(shim) {
      const nextKey = JSON.stringify(shim?.label ?? null)
      if (nextKey === cliShimKey) return
      cliShimKey = nextKey
      cliShim = shim
      if (!disposed) relabel()
    },
    setSwarmBadge(alert) {
      const next = alert && (alert.count || alert.label) ? alert : null
      const nextKey = JSON.stringify(next ? [next.count ?? 0, next.label ?? ''] : null)
      if (nextKey === swarmKey) return
      swarmKey = nextKey
      swarmAlert = next
      if (!disposed) relabel()
    },
    /** Take the icon away; the app leaves no dead icon behind. */
    dispose() {
      if (disposed) return
      disposed = true
      try { tray.destroy() } catch (error) { log.warn(`DS Bot: the tray icon did not go away: ${error instanceof Error ? error.message : String(error)}`) }
    },
  }
}
