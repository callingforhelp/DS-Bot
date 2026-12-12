# Customer support routing feedback and evaluation

> Canonical product overview and documentation map: [WeChat customer support PRD](../wechat-customer-support-prd.md).

## Specialist feedback

Each automatic customer dispatch records the route and judge votes in the team case bank, even if the intake model never calls `log`. Only the specialist handling the assigned request can call `triage_cases` with `action: "specialist_feedback"`. It chooses `feedback: "accepted"` or `"rejected"`; rejection requires a short `reason`. The host links the response to the live request, not a case ID supplied by the model. Receipt and acceptance are separate: a delivered request may still be rejected or have no feedback.

Dispatch does not wait for the case bank. If the bank cannot write the case, the host warns staff and still delivers the request; feedback cannot be attached to an unrecorded case.

Staff can see the responses in `triage_cases` → `review` and can use `outcome` to verify a case or record a correction, including for manual and external dispatches. Specialist responses are signals for staff to review, not verified labels. They are not shown in customer recall, do not retry or reroute the case and never publish a rule.

## Running a routing evaluation

1. Freeze a private set of de-identified summaries and candidate lists, including requests that should go to a human. Separate calibration and held-out cases. Staff label each case in a separate JSONL file, using a stable opaque ID. Use `null` to mean handoff; do not guess a label from the vote or specialist feedback.
2. In a staff session on the intake Bot, call `triage_cases` with `action: "evaluate"`, the unlabelled `summary` and the frozen `routes` for each case. Save its `routes`, `votes` and `intake_only` ballot with the case ID, opaque customer ID, receipt timestamp and eligible route-to-specialist mapping as of receipt. Include the connection when deriving customer IDs to avoid matching unrelated customers. Record the code version and judge configuration. The models see the same prompt; the intake-only comparison reuses the intake Bot's ballot if it also serves as an ensemble judge. Collection does not read customer history, send messages, dispatch or change the case bank.
3. Prepare a separate history file containing actual specialist events, including acceptance from sent dispatches and staff-verified handling. Use when the outcome became known as `handled_at`, not when the work was dispatched. Only accepted events count; omit failed or unverified dispatches. Do not derive history from the held-out labels. Use integer UTC epoch milliseconds for both timestamps.
4. From `ds-bot/`, score each split offline (no API calls or live configuration). Pass `staff-labeled` only for independently labeled cases; use `fixture` for synthetic tests:

   ```sh
   node dev/triage-eval.mjs staff-labeled labels.jsonl ballots.jsonl history.jsonl 0.6 0.7 0.8 0.9
   ```

Example fixture rows, in file order:

```jsonl
{"id":"case-001","expected_route":"quote"}
```

```jsonl
{"id":"case-001","customer_id":"account-001","received_at":1780000000000,"routes":["quote","drawing_review"],"specialists":{"quote":"spec-a","drawing_review":"spec-b"},"votes":[{"judge":"provider/one","valid":true,"route":"quote","confidence":0.9},{"judge":"provider/two","valid":true,"route":"quote","confidence":0.8}],"intake_only":{"judge":"provider/one","valid":true,"route":"quote","confidence":0.9}}
```

```jsonl
{"customer_id":"account-001","specialist_id":"spec-a","handled_at":1779900000000,"result":"accepted"}
```

The scorer compares three predictors:

- **Ensemble:** replays production's quorum, unanimity and mean-confidence rule.
- **Intake-only:** takes the intake Bot model's valid ballot at the same threshold.
- **Same-agent:** predicts the last eligible specialist who accepted a request for that customer strictly before this case arrived. A specialist is eligible if it maps to one unambiguous candidate route for the case. With no eligible prior event or conflicting latest events at the same time, the predictor abstains. It uses neither confidence thresholds nor label history.

All three report route precision, coverage, overall accuracy, incorrect routes and missed routes. The report also counts cases where the correct route was absent from the candidates. Business-risk gates are not part of this classifier evaluation.

Use the calibration split to select a threshold, then score the held-out split at that threshold. Precision is undefined if nothing routes. Fixture results test the scorer, not routing quality. No staff-labeled data is included here; accuracy against the 97% target is unmeasured. Scoring does not change routing settings.
