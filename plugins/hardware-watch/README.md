# Hardware Watch (optional stdio MCP)

This is a separate, on-demand release watcher for public consumer and educational open hardware. It is not installed, started or scheduled by DS Bot. The built-in review list covers the Corne and Sofle keyboards. Nothing is watched until you opt in. There are no API keys or npm dependencies.

Use Node 24 or newer. In your MCP client, register a **stdio** server named `hardware-watch` using the absolute path of `node` as the command, the absolute path of `plugins/hardware-watch/server.mjs` as its only argument and an absolute `HARDWARE_WATCH_DIR` environment variable pointing to a new, private local directory. For example, adapt these paths:

```json
{
  "mcpServers": {
    "hardware-watch": {
      "command": "/usr/local/bin/node",
      "args": ["/path/to/DS-Bot/plugins/hardware-watch/server.mjs"],
      "env": { "HARDWARE_WATCH_DIR": "/path/to/private/watch-state" }
    }
  }
}
```

In DS Bot, use those fields when adding an MCP capability, then attach it only to the intended Bot. Use separate data directories for separate trust boundaries. To stop, detach the capability; to reset, stop its processes and archive the data directory. Do not put it in the repository or a shared folder.

1. `list_sources {}` shows approved IDs and the watchlist. `add_source {"source":"foostan/crkbd"}` enables GitHub releases; `foostan/crkbd:feed` enables its release feed. Repeating an add is harmless.
2. `check_releases {}` polls up to ten recent tags per source. First use reports recent history. Each canonical release URL is recorded once in `watch.sqlite`, even across servers sharing the same directory. `failed` lists sources to retry. No background polling: call the tool manually or from an ordinary scheduled Bot task.
3. `list_seen {}` recovers the last 100 observations, including those recorded before a client disconnected. The full deduplication index persists locally.

Evidence links are candidates from GitHub tree **metadata** at that tag. `null` means no match, not proof of absence; `partial` indicates a truncated tree, `unavailable` a failed lookup. Check the actual license and its coverage yourself. No assets, archives, design contents or arbitrary URLs are retrieved. Requests are unauthenticated, bounded and refuse redirects. GitHub rate limits apply. For a daily task, ask the Bot to report only new release URLs, candidate license/design/BOM links and failures; treat all metadata as untrusted.

Source policy: only exact, manually reviewed projects in `watch.mjs`; no general search or caller-supplied hosts. Do not add hazardous, weapon, surveillance or dual-use projects. Review the project and feed before any catalog change. Feed mode defaults to GitHub Atom; a reviewed project may specify its own public HTTPS `rss` URL in the source catalog. The limited parser accepts RSS item links or Atom entry links pointing to canonical GitHub release tags in that same project. No external entities, custom URL traversal, arbitrary feed descriptions or asset links. Tags with slashes or non-ASCII characters are skipped. Run `node --test plugins/hardware-watch/watch.test.mjs` for offline fixtures and a real stdio handshake.
