# Customer support routing feedback and evaluation

## Specialist feedback

Each automatic customer dispatch records the route and judge votes in the team case bank, even if the intake model never calls `log`. Only the specialist handling the assigned request can call `triage_cases` with `action: "specialist_feedback"`. It chooses `feedback: "accepted"` or `"rejected"`; rejection requires a short `reason`. The host links the response to the live request, not a case ID supplied by the model. Receipt and acceptance are separate: a delivered request may still be rejected or have no feedback.

Staff can see the responses in `triage_cases` → `review` and can use `outcome` to verify a case or record a correction, including for manual and external dispatches. Specialist responses are signals for staff to review, not verified labels. They are not shown in customer recall, do not retry or reroute the case and never publish a rule.

## Running a routing evaluation

1. Freeze a private set of de-identified summaries and candidate lists, including requests that should go to a human. Staff label each case in a separate JSONL file, using a stable opaque ID. Use `null` to mean handoff; do not guess a label from the vote or specialist feedback.
2. In a staff session on the intake Bot, call `triage_cases` with `action: "evaluate"`, the unlabelled `summary` and the frozen `routes` for each case. Save the result with its ID to a ballots JSONL file. Record the code version and judge configuration used for the run. The models see the same judge prompt; the baseline uses the intake Bot's own model once, reusing its ballot if it is also an ensemble judge. Collection uses model providers, but reads no case history, sends no customer messages, and does not dispatch or modify the case bank.
3. From `ds-bot/`, score the files offline (no API calls or live configuration):

   ```sh
   node dev/triage-eval.mjs labels.jsonl ballots.jsonl 0.6 0.7 0.8 0.9
   ```

For example, these synthetic records are one pair:

```jsonl
{"id":"case-001","expected_route":"quote"}
```

```jsonl
{"id":"case-001","routes":["quote","drawing_review"],"votes":[{"judge":"provider/one","valid":true,"route":"quote","confidence":0.9},{"judge":"provider/two","valid":true,"route":"quote","confidence":0.8}],"baseline":{"judge":"provider/one","valid":true,"route":"quote","confidence":0.9}}
```

The scorer replays production's voting rule (quorum, unanimity and mean confidence); the baseline takes its single valid ballot at the same threshold. The report gives route precision among auto-route predictions, coverage across all cases, overall accuracy including expected handoffs, incorrect routes and missed routes. It also counts cases where the correct route was absent from the candidates. Target availability and business-risk gates are not part of this classifier evaluation.

Use a calibration split to select a threshold and report precision and coverage on a separate held-out split. A threshold that routes nothing has undefined precision; a small number of correct routes does not establish the 97% target. No routing settings are changed by scoring.
