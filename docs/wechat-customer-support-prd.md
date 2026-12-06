# WeChat customer support PRD

- Date: 2026-12-06
- Status: canonical product overview and documentation map for the WeCom Customer Service support workflow

This is the single entry point for the customer-support feature. It defines the product intent, actors, end-to-end workflow, acceptance boundary and requirement-to-document map. The linked design and operations documents remain the detailed source for their respective areas; update them together with this page when behavior changes.

## Product intent

Let an organization answer ordinary WeChat customers through an enterprise **WeCom Customer Service (微信客服)** account while preserving these properties:

1. Every customer is isolated in a persistent customer-only conversation.
2. The intake Bot uses restricted customer tools and never exposes staff instructions, other customers, team memory or privileged credentials.
3. Chinese inquiries are triaged conservatively. Automatic routing requires multi-judge agreement; uncertain routing goes to staff.
4. Customer-visible answers use approved, versioned support knowledge where applicable. Risky, uncited, uncertain or out-of-policy replies are held for staff review.
5. Staff can approve, edit, replace or reject a held reply, and can close it where the workflow makes that terminal action available. Only approved final text is delivered, and only through the originating customer connection/chat.
6. Attachments contribute bounded evidence without becoming instructions, measurements or manufacturing approval.
7. Misroutes and outcomes become private case evidence first; only staff-reviewed sanitized lessons become reusable rules.
8. Production remains off until a human operator signs off the staging acceptance matrix.

## Documentation map

| Area | Document | Use it for |
| --- | --- | --- |
| Product overview | **This PRD** | Scope, actors, workflow diagrams, requirement index, production gate |
| Customer-service triage | [Customer service triage design](plans/2026-11-22-customer-service-triage.md) | WeCom polling, customer-task isolation, routing votes, handoff queue, case bank, limits |
| General IM boundary | [IM design](plans/2026-11-04-im.md) | How IM channels differ from paired staff/user messaging; WeCom customer-service exception |
| Policies and reply review | [Support policies, FAQs and approved replies](plans/support-policies.md) | Knowledge lifecycle, citations, host reply gate, escalation decisions, staff API |
| Routing quality | [Routing feedback and evaluation](plans/support-routing-evaluation.md) | Specialist feedback, staff-labeled evaluation, threshold selection, baseline comparison |
| Attachment evidence | [Customer support attachment evidence](support-attachments.md) | Local Docker worker, STEP/PDF/image evidence limits, verification commands |
| External API foundation | [External unified API](plans/2026-11-21-external-api.md) | Loopback API, bearer-token model, scope/target isolation, audit boundary |
| Setup and acceptance | [WeChat customer support setup handoff](wechat-support-handoff.md) | Clean-checkout verification, staging account setup, staff keys, schedules, go/no-go matrix |
| Contract evidence | [Website API contract test](../ds-bot/test/support-web.test.js) | Customer API message submission, polling, isolation, attachments, escalation approval and question answers |

## Actors and trust boundaries

| Actor | Trust and capability boundary |
| --- | --- |
| Customer | Untrusted external input. Uses ordinary WeChat to contact the organization's WeCom Customer Service account. No pairing approval is required, but the customer cannot run staff commands, answer approval cards or manage Bots. |
| WeCom Customer Service account | Enterprise customer-service account accessed with Corp ID, Customer Service Secret and explicit `open_kfid`. DS Bot polls outbound HTTPS with `kf/sync_msg`; it does not use personal WeChat login, QR automation or a public callback. |
| Intake Bot | Dedicated restricted support Bot. It receives customer work in separate persistent customer tasks, uses the service prompt and scoped tools, and does not expose staff instructions or Bot memory. |
| Specialist Bot | Receives only dispatched customer-request content through the existing Bot messaging path. Customer text remains untrusted input even after relaying. |
| Staff reviewer | Uses the owning Bot's staff chat or a scoped `support:admin` key to review routing handoffs and held replies. Staff decisions are recorded with actor, version, final text and timestamp. |
| Website integration | Optional API client only. A trusted server may hold `support:customer` and supply verified tenant/customer identities; browser callers must not hold the key or choose identities. There is no website UI in this feature. |

## End-to-end workflow

```mermaid
flowchart TD
    customer[Customer in ordinary WeChat] -->|message or media| wecom[WeCom Customer Service account]
    wecom -->|kf/sync_msg over outbound HTTPS| intake[Dedicated intake Bot]
    intake --> task[Persistent isolated customer task]
    task --> attachments[Optional bounded attachment evidence]
    task --> knowledge[Published policy/FAQ/rule retrieval]
    task --> vote[triage_cases vote when routing is needed]
    task --> draft[Direct intake draft or clarification]
    vote -->|quorum, unanimous valid votes, confidence threshold met| specialist[Registered specialist Bot]
    vote -->|disagreement, low confidence, missing target or unsafe target| routehandoff[Routing handoff for staff]
    specialist --> draft
    routehandoff --> holding[Warm holding response]
    holding --> gate[Host reply gate]
    knowledge --> gate
    draft --> gate
    attachments --> gate
    gate -->|no escalation triggers| send[Send final text]
    gate -->|policy, risk, lookup, citation or uncertainty trigger| held[Held reply and warm holding message]
    held --> card[Staff review card in owning Bot staff chat]
    card -->|approve| send
    card -->|edit or replace| sendstaff[Send staff-approved replacement]
    card -->|reject or close| nosend[No customer-visible draft sent]
    routehandoff --> staffqueue[Staff routing review]
    send --> delivery[kf/send_msg on original connection/chat]
    sendstaff --> delivery
    delivery --> wecom
    wecom --> customer
```

## Reply-review state flow

```mermaid
flowchart LR
    draft[Buffered draft] --> check{Reply gate}
    check -->|no triggers| autosend[Send]
    check -->|one or more triggers| pending[Pending staff review]
    pending -->|approve current draft_version| approved[Send draft]
    pending -->|edit or replace| replaced[Send staff text]
    pending -->|reject| openNoSend[Open, nothing sent]
    pending -->|close when terminal| closed[Closed, nothing sent]
    approved --> outcome{Delivery result}
    replaced --> outcome
    autosend --> outcome
    outcome --> delivered[Delivered]
    outcome --> unknown[Delivery unknown: verify before retry]
    outcome --> failed[Undeliverable after window/quota/permanent failure]
```

`vote_handoff` alone is a routing-review outcome; it does not by itself convert a customer-visible draft into an approved reply. Reply review is required for the policy, monetary, citation, lookup, uncertainty and risk triggers described in [Support policies](plans/support-policies.md#host-reply-gate).

## Requirements

| ID | Requirement | Detailed source |
| --- | --- | --- |
| WCS-01 | Use WeCom Customer Service enterprise APIs only. Do not use personal WeChat login, QR automation, group-bot webhooks or public callbacks. | [Triage design](plans/2026-11-22-customer-service-triage.md), [setup handoff](wechat-support-handoff.md#3-connect-a-wecom-test-account) |
| WCS-02 | Create one stable, persistent, isolated customer task per customer conversation key. Customer history, attachments and replies must not cross senders. | [Triage design](plans/2026-11-22-customer-service-triage.md) |
| WCS-03 | Customer tasks use the service prompt and scoped tools only; staff instructions, team memory, privileged credentials and ordinary staff tools are excluded. | [Triage design](plans/2026-11-22-customer-service-triage.md) |
| WCS-04 | Customers cannot stop Bots, answer approval cards or otherwise control the team. Staff can read customer transcripts without changing the Bot foreground or answering as the customer. | [IM design](plans/2026-11-04-im.md), [triage design](plans/2026-11-22-customer-service-triage.md) |
| WCS-05 | Automatic dispatch requires registered route types, at least two distinct configured judges, sufficient valid-vote quorum, unanimous valid votes and mean confidence at or above threshold. Otherwise the case goes to staff. | [Triage design](plans/2026-11-22-customer-service-triage.md) |
| WCS-06 | Staff routing handoffs show bounded case evidence and never execute a route merely by answering the handoff card. | [Triage design](plans/2026-11-22-customer-service-triage.md) |
| WCS-07 | Policy, FAQ and rule knowledge is versioned, validated and published before use. Customer answers requiring policy support need citations from the current turn. | [Support policies](plans/support-policies.md) |
| WCS-08 | Monetary intent, missing or conflicting limits, missing citations, unavailable or mismatched lookup, explicit uncertainty, configured policy triggers and risk keywords hold replies for staff review. | [Support policies](plans/support-policies.md#host-reply-gate) |
| WCS-09 | Held drafts are never sent as drafts. Approve sends the draft; edit/replace sends staff text; reject/close sends nothing. Decisions require the current draft version and are append-only. | [Support policies](plans/support-policies.md#host-reply-gate) |
| WCS-10 | Delivery uses the original customer connection/chat FIFO and binding, never a staff-chat origin. Unknown delivery must be verified before retry or replacement. | [Support policies](plans/support-policies.md#host-reply-gate), [setup handoff](wechat-support-handoff.md#5-accept-or-stop-before-going-live) |
| WCS-11 | Customer-visible outbound replies through WeCom are text, split within the adapter limit, and subject to the platform reply window/quota. Window or quota failure is not silently retried. | [Triage design](plans/2026-11-22-customer-service-triage.md), [setup handoff](wechat-support-handoff.md#5-accept-or-stop-before-going-live) |
| WCS-12 | STEP/PDF/image parsing produces bounded evidence with explicit uncertainty. It must not be treated as instructions, exact measurement, certified tolerance or manufacturing approval. | [Attachment evidence](support-attachments.md) |
| WCS-13 | Specialist accept/reject feedback and staff outcomes inform review and evaluation; they do not automatically retry, reroute or publish rules. | [Routing evaluation](plans/support-routing-evaluation.md) |
| WCS-14 | Misroute lessons stay private until staff publish sanitized text linked to the case. | [Triage design](plans/2026-11-22-customer-service-triage.md) |
| WCS-15 | `support:admin` and `support:customer` keys are separate, Bot-targeted where applicable, and never given to the intake model or browser client. | [Support policies](plans/support-policies.md#staff-json-and-external-api), [setup handoff](wechat-support-handoff.md#4-set-up-staff-checks-and-schedules) |
| WCS-16 | Daily/weekly summaries and optional schedules are Bot-scoped staff tools; schedule delivery must be verified before sign-off. | [Setup handoff](wechat-support-handoff.md#4-set-up-staff-checks-and-schedules) |
| WCS-17 | Production intake remains disabled until the staging acceptance matrix passes with a real isolated WeCom test account, two approved senders and human review of the selected model's Chinese replies. | [Setup handoff](wechat-support-handoff.md#5-accept-or-stop-before-going-live) |

## Non-goals

- Personal WeChat login, QR session automation or control of a consumer WeChat client.
- Arbitrary proactive outbound customer messaging outside the WeCom customer-service reply window.
- A public callback receiver or ingress tunnel.
- A deployed website UI; the website surface is an API contract for a trusted server integration.
- Treating a configured `order_status` route as a live order lookup without a trusted lookup implementation.
- CAD kernel validation, exact hole recognition, certified measurement or manufacturing approval.
- Automatically proving a lesson correct or rewriting another Bot's prompt.
- Automatic production enablement from test fixtures or mock-model results.

## Production acceptance gate

The operator must keep production intake off until all of these are satisfied and recorded:

1. A dedicated non-main intake Bot runs the approved checkout on the persistent host with minimal permissions.
2. Tenant-approved Chinese policies, FAQs and rules are loaded, published and re-indexed without loader errors.
3. An isolated WeCom Customer Service staging account with explicit `open_kfid`, no live customers and no live backlog is bound to the intake Bot.
4. The approved test senders validate real delivery, sender isolation, holding replies, staff approval/edit delivery and uncertain-delivery handling.
5. A human reviewer approves the selected model's Chinese reply quality and next-step behavior.
6. Staff verify original-file retention and cautious interpretation for representative synthetic STEP/drawing cases; the attachment worker image is reviewed if enabled.
7. Daily/weekly staff summaries and scheduled delivery are verified if used.
8. Staff-labeled held-out routing evaluation is reviewed before widening automatic routing.
9. The operator records the Git SHA, test-account label without credentials, model refs and pass/fail evidence. Any failed check disables the WeCom connection and leaves the case in staff review.

Use the evidence table and stop conditions in the [setup handoff](wechat-support-handoff.md#5-accept-or-stop-before-going-live) as the operational checklist.

## Required inputs before staging sign-off

- Approved staging Corp ID, Customer Service Secret and explicit `open_kfid`, stored only on the host secret path.
- Two approved test senders and the private staging-account link.
- Dedicated intake Bot, specialist Bot targets and two distinct available judge model refs.
- Tenant-approved policy/FAQ/rule corpus and refund/concession/compensation limits.
- Decision on whether the local attachment worker is in scope, including reviewed image ID and service-account Docker access.
- Human reviewer responsible for Chinese reply quality and the final sign-off record.

## Change control

Any behavior change must update this PRD's requirement map plus the detailed design or operations document for that area. If the detailed document and this overview conflict, treat the detailed document as the implementation contract and correct this page in the same pull request.
