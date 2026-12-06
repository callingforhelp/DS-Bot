# Support policies, FAQs and approved replies

> Canonical product overview and documentation map: [WeChat customer support PRD](../wechat-customer-support-prd.md).

## Boundary

Customer tasks remain private, persistent and non-foreground. Policy retrieval and
the reply gate apply only to customer tasks; ordinary staff tool definitions are
unchanged from PR16. The website frontend, embeddings and receiver accept/reject
are not part of this change. The dashboard can use the JSON contracts below.

## Knowledge and versions

`triage/config.json` accepts `knowledge_dir`, resolved relative to the team
workspace; the default is `<workspace>/support`. Source files are Markdown under
`policies/*.md`, `faq/*.md` and `rules/*.md`. Each file is one independent item.
Required YAML front matter:

```yaml
id: refund-example
version: '1'
status: draft # draft | review | published | retired
effective_from: '2026-01-01' # null means unbounded; start inclusive
effective_to: null # end exclusive
locale: zh-CN
kind: policy # policy | faq | rule
limits:
  refund:
    max_auto_cny: 20
escalate_when: []
approved_by: '' # required, nonempty for published items
```

The body is the item text; its first heading supplies the title if omitted.
Limits have **no defaults**. `refund.max_auto_cny` and
`concession.max_auto_cny` are nonnegative CNY amounts; `compensation` is accepted
as an alias. Unknown amounts and unset limits require review. The included tenant
fixture is synthetic, not a policy.

Only validated, published, currently effective revisions enter team data at
`support/index.json`, beside `triage/`. Draft/review/retired, duplicate identities,
malformed sources, symlinks and oversized files are excluded. While staff edit
or review a draft, its last published revision remains active if still effective.
Chunks are at most
1200 characters, with overlap. The index records the Git HEAD SHA when available
(null otherwise); SHA identifies the checkout, not uncommitted edits. Staff edits
write source files but **never auto-commit**. The loader runs at startup and on
staff re-index, and refreshes at effective-date boundaries. Git revert/checkout
followed by re-index restores source-controlled knowledge.

Staff saves edit exactly one policy, FAQ or rule. Saves increment an integer
revision; existing source versions are preserved before the first edit. History
is append-only JSONL under team data `support/history/<kind>-<id>.jsonl` and
records actor, timestamp and the full item. Editing produces a draft; submit
requires draft, publish requires review and records the staff actor. Retire
removes customer visibility. Rollback copies a prior snapshot into a **new**
revision, preserving its lifecycle state and history. Publishing, editing,
retirement and rollback re-index. `expected_version` provides optimistic locking.

## Retrieval and provenance

Customer-only `support_policy` has `search` and `escalate` actions. Search accepts
`query` and returns up to three `{id, version, title, text}` snippets. The shared
lexical scorer uses character bigrams and Latin words; a scorer can be injected
without changing the contract. There are no embeddings. Customer prompts require
cited snippets for policy answers and escalation when none apply. The host checks
`[id@version]` markers against snippets returned in that turn and removes the
markers before delivery. The case bank records retrieved and cited
`{id, version, sha}` separately. Published routing-rule items augment the
existing triage recall rules; legacy triage routing configuration is unchanged.

## Host reply gate

The host checks customer input and outgoing text, independently of judge confidence.
`risk_keywords` in triage config can set lists for `anger_abuse`,
`legal_regulatory`, `safety_compliance`, `lookup_unavailable`, `data_mismatch` and
`policy_conflict`; bilingual defaults are exported as `SUPPORT_KEYWORDS`.
Monetary intent enforces applicable retrieved policy limits conservatively (the
smallest limit; conflicting values also escalate). Missing or unrecognized
amounts escalate.
`escalate_when` names can add policy-specific keyword triggers; `always` always
escalates. Missing citations and explicit uncertainty require reply review;
a routing vote handoff alone stays in the routing review queue. Lookup requests
use an optional `supportLookup` function scoped by trusted customer identity;
absent or failed lookup escalates,
as does an identity mismatch. `mockSupportLookup` supplies a synthetic connector.
This checks lookup availability and identity, not payment authorization, and does
not pass provider records to the model.

Customer output is buffered until turn end. Flagged output and question cards
are held, never sent as drafts. The customer gets a warm holding message. Staff
receive an in-app main-chat review card with channel/customer reference, summary,
triggers, policy versions/SHA, votes and draft. Cards queue behind existing staff
questions; the admin API also lists rejected and failed deliveries.

Approve sends the draft, preserving numbered options for an open question.
Edit and Replace send supplied staff text. Reject sends nothing and leaves the
case open in the admin API; Close marks a rejected, undeliverable, or
delivery-unknown case terminal so it can be pruned. Interrupted sends are marked `delivery_unknown`;
check delivery before supplying a replacement. Every decision records actor, draft, version,
final text and timestamp in the case bank. Decisions require the current
`draft_version`, and customer sessions cannot decide. Delivery uses the original
connection/chat FIFO queue and binding, never a staff origin. WeCom's adapter
enforces quota/window; expiration or permanent failure marks the case/card
undeliverable. Pending cases survive restarts and staff cards are reconstructed.

## Staff JSON and external API

The host exposes `rt.support.admin(operation, args, staffContext)` through the
JSON API below. Standard bearer authentication, rate limits,
metadata-only audit and server-side Origin rejection remain in force.

`support:admin` is a high-risk API-key scope requiring explicit confirmation.
It grants only support administration, not chat, tasks, memory or customer API
access. Ordinary read/message keys cannot administer support. `support:customer`
grants access to the [website customer API](../wechat-support-handoff.md#4-set-up-staff-checks-and-schedules),
not to staff operations. Pending-escalation listing/decisions also honor the
key's Bot target authorization.

| Method | `/v1/support/admin` suffix | Operation / JSON |
|---|---|---|
| GET | `/items` | `{items: [item], errors: [{file,error}]}` |
| GET | `/items/:kind/:id` | `{item, history: [{at,actor,item}]}` |
| POST | `/items/:kind/:id` | Create draft; `{text,title?,locale?,limits?,escalate_when?,effective_from?,effective_to?}` |
| PATCH | `/items/:kind/:id` | Update one draft, same fields plus `expected_version?` |
| POST | `/items/:kind/:id/submit` | `{expected_version?}` |
| POST | `/items/:kind/:id/publish` | `{expected_version?}` |
| DELETE / POST | `/items/:kind/:id` / `/items/:kind/:id/retire` | Soft delete/retire, `{expected_version?}` |
| POST | `/items/:kind/:id/rollback` | `{version, expected_version?}` |
| POST | `/reindex` | `{}`; returns index and loader errors |
| GET | `/escalations` | `{items: [case]}` including draft, provenance, triggers and decisions |
| POST | `/escalations/:id/approve` | `{expected_version: draft_version}` |
| POST | `/escalations/:id/edit` | `{expected_version, text}` |
| POST | `/escalations/:id/reject` | `{expected_version}` |
| POST | `/escalations/:id/replace` | `{expected_version, text}` |

Item mutations return `{item, history}`; draft decisions return the case, including
`support.status`, `support.final_text`, `support.delivery_error` when applicable,
and append-only `support.decisions`. Item versions are strings, draft versions
are integers. Stale versions return 409; missing items/cases 404; invalid input
400; missing scope/forbidden customer context 403. No hard-delete endpoint removes
history. These shapes are intended for the later internal website dashboard.
