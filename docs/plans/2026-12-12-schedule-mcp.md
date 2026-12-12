# Scheduled tasks over the external MCP gateway

This opt-in extension to the [external API](2026-11-21-external-api.md) is separate from the in-chat schedule tools. It uses the existing `/mcp` endpoint and DSH Automation tasks service. There is no new port, REST method, background process, or default grant.

In **Settings → API**, select only the intended public Bots and explicitly grant `schedule:read` to list tasks (including their prompts) or `schedule:manage` to change them. The latter requires high-risk confirmation. Give both only when the client needs both. A management grant can schedule future instructions with the Bot's usual permissions and remove existing tasks and delivery history. It does not grant the right to list prompts. `read`, `message`, `team:manage`, legacy MCP migration and wildcard grants do not include either permission.

Connect your MCP client using the existing gateway credentials. Use exact Bot IDs; get them from `dsbot_list_bots` with `read` or supply them out of band. The six tools accept the following arguments:

| Tool | Example JSON arguments |
| --- | --- |
| `dsbot_list_schedules` | `{"bot":"b1"}` |
| `dsbot_create_schedule` | `{"bot":"b1","title":"Reading list","prompt":"Summarize my reading list","when":{"kind":"daily","time":"09:00","timeZone":"Europe/Paris"}}` |
| `dsbot_update_schedule` | `{"bot":"b1","id":"task-id","when":{"kind":"weekly","weekdays":[1,5],"time":"09:00","timeZone":"Europe/Paris"}}` |
| `dsbot_pause_schedule` | `{"bot":"b1","id":"task-id"}` |
| `dsbot_resume_schedule` | `{"bot":"b1","id":"task-id"}` |
| `dsbot_delete_schedule` | `{"bot":"b1","id":"task-id"}` |

Use the returned `id` instead of `task-id`. Creation is not idempotent: if a connection drops, check the list before retrying. Updates replace one or more of `title` (1–120 characters), `prompt` (1–16,000 characters), and `when`. A supplied prompt receives a visible API origin marker. Timing can also be `{"kind":"every","minutes":60}` (1–10,080) or `{"kind":"at","at":"2099-01-01T10:00:00Z"}` (future, explicit offset or Z). Daily and weekly times use HH:mm or HH:mm:ss and an explicit time zone; weekdays are unique integers from Monday 1 through Sunday 7. No arbitrary cron rules or retargeting. Pause and resume do not interrupt a delivery already underway. Revoking access stops future management calls, not tasks already stored; pause or delete those separately.

The host checks the token, current permissions and task owner again after asynchronous catalog reads. It resolves the delivery Session internally, rejects private Bots (even separately authorized ones), groups, group-member Sessions and foreign tasks, and does not return raw delivery details. Changes use the existing schedule hooks and version-checked edits; conflicts may require another list. Older per-Session schedulers support list, create and delete only. Disabled automation refuses requests. The normal API audit records action and Bot ID, not prompt text.

Offline coverage: run the plugin unit suite with the pinned harness. The gateway tests use a loopback server, temporary team, synthetic grants and an in-memory scheduler only.
