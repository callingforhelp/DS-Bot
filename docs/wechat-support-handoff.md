# WeChat customer support setup

> Canonical product overview and documentation map: [WeChat customer support PRD](wechat-customer-support-prd.md).

This runbook is for the agent setting up the DS Bot backend. Use the `dev` branch: it includes WeCom Customer Service intake, routing and feedback, policy review, attachment evidence, the website **API** (not a website UI), and staff summaries and schedules. Merged code is not a configured deployment. Live WeCom delivery and the tone of real model replies in Chinese still need an operator-run acceptance check.

## 1. Verify a clean checkout without credentials

Use Git, npm and Node.js 24.9 or newer. Run from a directory that does not already contain a DS Bot checkout:

```sh
git clone --branch dev https://github.com/callingforhelp/DS-Bot.git
cd DS-Bot/ds-bot
npm ci
npm ci --prefix ../link
npm run harness
node --import ./test/harness-resolve.mjs --test \
  test/im-wecom-kf.test.js test/triage.test.js test/triage-eval.test.js \
  test/im-attachment-evidence.test.js test/support.test.js \
  test/support-api.test.js test/support-web.test.js test/support-summaries.test.js
```

Expect no failures. These tests use fake credentials, temporary stores, and mocked services. They cover the channel adapter, routing and feedback, attachment fallback, approval and API scopes, website customer isolation, and schedule provisioning. They do not exercise a real provider or parse drawings with Docker.

For the integrated test, install pnpm 11 and clone the pinned DeepSeek Harness checkout **inside** the DS Bot checkout. From the repository root, using a fresh bench name and unused loopback ports:

```sh
git clone --depth 1 --branch dsh-v0.2.2-rc.5 \
  https://github.com/deepseek-ai/deepseek-harness.git deepseek-harness
(cd deepseek-harness && pnpm install --frozen-lockfile && pnpm run build:artifacts)
(cd ds-bot && node dev/triage-e2e.mjs support-handoff 3097 8797)
```

This runs the real DS Bot/DSH host against loopback WeCom and model stand-ins. Look for passing checks and `.dsh-test-support-handoff/triage-e2e-results.json`. It resets only its named bench and normally stops it on exit. If interrupted, run `dev/bench.sh support-handoff 3097 8797 stop` from `ds-bot/`. Never point these tests at a user's DSH home or an existing team.

## 2. Prepare the host and staff workflow

1. Run this checkout on an always-on host. Use the [desktop source build](../app/README.md#run) or the [checkout-linked DSH profile](../ds-bot/README.md#install), not an npm/release build of unknown revision. For a fresh desktop staging team, use separate empty `DS_BOT_HOME` and `DS_BOT_SHELL_DATA` directories; do not import an existing team. Keep the DSH host and its team data on persistent storage.
2. In **Settings → Models**, connect an approved provider and assign a model that can respond in Chinese to a dedicated, non-main intake Bot. Keep that Bot's permissions minimal; don't attach staff connectors or privileged credentials. Assign staff to monitor the intake Bot's staff chat for reviews. If drawing previews are required, choose a vision-capable model. Until an operator has verified the selected model, don't treat mock tone checks as approval to go live.
3. Load tenant-approved, versioned Chinese policies, FAQs and rules under the team workspace's `support/{policies,faq,rules}/`, or use the staff API lifecycle in [Support policies](plans/support-policies.md#staff-json-and-external-api): create draft → submit → publish. Re-index after changes made directly on disk and check the error list. Do not ship the synthetic refund fixture. With no applicable approved policy, unknown amounts, unavailable lookups or other risky replies, verify staff gets a review instead of letting the Bot make up an answer. An order-status specialist route is not a live order lookup.
4. Optional: enable the [local attachment worker](support-attachments.md#enable-on-a-linux-ds-bot-host) for structured STEP/PDF/image evidence. It needs a trusted local Docker daemon on the Linux host and the reviewed local image ID in the DS Bot **process** environment. Without it, originals remain available and STEP has an approximate fallback. Drawing results are evidence to verify, not measurements to promise to a customer.

## 3. Connect a WeCom test account

Use an operator-approved **WeCom Customer Service (微信客服)** staging account that has no live customers or live message backlog. Keep its link private to approved test senders and leave the production connection off. Use the staging account's Corporation ID and **Customer Service Secret**, not a WeChat QR login or a WeCom bot webhook. DS Bot polls over outbound HTTPS to `qyapi.weixin.qq.com`; it does not need a public callback.

Bind the staging account to the intake Bot before configuring routes. On a fresh team with no triage data, `triage_cases` is hidden in staff chat until a public channel is bound to that Bot. A disabled connection counts as bound.

To bind without starting polling, seed the staging credentials before startup in the checkout's gitignored root `.env` when running from a linked checkout. For a packaged or copied plugin, set `DSBOT_ENV_FILE` to the absolute path of an operator-controlled local file. Set the staging account ID explicitly; leaving it blank selects the first account WeCom returns.

```dotenv
WECOM_CORP_ID=<corporation-id>
WECOM_KF_SECRET=<customer-service-secret>
WECOM_KF_OPEN_KFID=<customer-service-account-id>
```

Start or restart the staging host. The seed is read only when no WeCom Customer Service connection exists, even if an existing connection is disabled. It imports the secret into the local DSH secret store and leaves the connection **disabled and unbound**. In **Settings → Connect → IM**, open the imported connection, set **Talks to** to the dedicated intake Bot, and leave **Enabled** off until the acceptance test. UI changes never write back to the seed file. Keep credentials on the DS Bot host; never paste them into chat, logs, source control or Devin secrets. If retiring a seeded connection, remove the seed as well so startup cannot re-create it.

Alternatively, for an isolated staging account only, use **Settings → Connect → IM → WeCom Customer Service**. Choose the intake Bot under **Talks to**, enter **Corporation ID**, **Secret**, and **Customer service account ID** (`open_kfid`), then select **Connect**. This path enables polling immediately; send no staging messages until staff is ready for acceptance.

After binding, use `triage_cases` in the intake Bot's **staff chat**, not a customer conversation. Start with human handoff. List `types` and set up the real specialist Bots for the supported routes; only then configure two distinct, available model refs with `judges`. Example tool arguments:

```jsonl
{"action":"types","type_action":"edit","type":"quote","target":"<exact DS Bot specialist name>"}
{"action":"judges","models":["<first model ref>","<second model ref>"],"threshold":0.7}
```

Default types are `quote`, `drawing_review`, `order_status` and `after_sales`; their targets start empty. A default single judge cannot dispatch. Auto-routing requires at least two valid agreeing judges, valid votes from at least two-thirds of configured judges (rounded up), no disagreement among valid votes, and mean confidence at or above the threshold. Blank targets and Devin targets go to staff, not to automatic dispatch. See the [routing design](plans/2026-11-22-customer-service-triage.md) for the configuration fields.

## 4. Set up staff checks and schedules

Use the intake Bot's **Customer conversations** section to read transcripts and its **staff chat** to act on refund approval cards and routing handoffs for that Bot. Cards follow the Bot that owns the case; they do not move to the Main Bot just because intake is non-main. Use a separate staff Bot (for example, the Main Bot) to receive scheduled reports.

The API is optional for WeCom intake. If staff needs it, enable it on loopback (default `127.0.0.1:17830`) in **Settings → Connect → API**. Use separate `support:admin` bearer keys for intake review and schedule provisioning. For each key, confirm the high-risk scope, choose **Selected Bots and groups**, select only its target Bot, and store it locally. These targets limit case access and schedule destinations, not the team-wide policy catalog. Do not give either key to the intake model or to a website client.

| Method | Staff endpoint | Key and expected result |
| --- | --- | --- |
| GET | `/v1/support/admin/items` | Staff admin: team-wide policy versions and loader errors |
| GET | `/v1/support/admin/queue` | Intake-only key: that Bot's routing handoffs and reply drafts |
| GET | `/v1/support/admin/summaries/daily?hours=24` | Intake-only key: that Bot's case counts and open reviews |
| GET | `/v1/support/admin/summaries/weekly?days=7` | Intake-only key: that Bot's misroutes and unpublished lessons |
| POST | `/v1/support/admin/schedules/ensure` | Main-only key: provision both reports on the Main Bot |

Send `Authorization: Bearer <intake review key>` for the queue. A Main-only key does not see the intake Bot's drafts. To provision reports on Main, send `Authorization: Bearer <Main schedule key>` and POST `{"bot_id":"<Main Bot ID>","time_zone":"Asia/Shanghai"}`. An intake-only key cannot schedule work on Main. The defaults are daily at 09:00 and Monday at 09:30 in that time zone; repeating the request should return both under `existing`. If `available` is false, scheduling isn't active in that host profile; summaries can still be read on demand. Check the tasks in **Settings → Team → Scheduled tasks** and verify delivery to staff when they run.

For the optional website integration, keep `support:customer` separate from `support:admin`. The current token UI exposes the staff scope, not the customer scope; the authenticated local host's `api-token-create` operation accepts `scopes: ["support:customer"]`. See the [website API contract test](../ds-bot/test/support-web.test.js) for message submission, polling and question-answer requests. Only a trusted server should hold that key and supply the verified `tenant`, `customer_id` and intended `bot_id`; never expose the key or accept caller-chosen identities from a browser. Leave this unconfigured for a WeCom-only deployment.

## 5. Accept or stop before going live

Turn on **Enabled** for the bound staging connection if it is still off. Use synthetic cases and two approved test senders. A fresh WeCom cursor can read up to 24 hours of existing messages, so never use a live account to bootstrap routing or run these checks.

| Check | Pass condition |
| --- | --- |
| Intake and tone | A fresh Chinese inquiry gets a polite reply with a concrete next step. When the customer has waited, the reply acknowledges it. No staff instructions or other customer details appear. |
| Isolation | Follow up from each sender; each sees only their own history. Staff can read both separate transcripts without changing the intake Bot's foreground chat. |
| Attachment | Send a synthetic STEP and drawing. Confirm the original survives and inspect the fallback or worker's evidence; uncertain drawing fields are not asserted as facts. |
| Human review | Trigger a routing handoff and an out-of-policy refund. Expect Chinese holding replies and intake staff queue items. Approve or edit the refund draft in the intake Bot's staff chat; it stays private until approval and reaches only the originating sender. |
| Learning and reporting | Record a staff-verified outcome using `triage_cases outcome`; run the daily and weekly reports. Any misroute lesson remains private until staff publishes sanitized text linked to the case. |

Check connection status and the selected account first if no message arrives; check Bot binding and model availability if no turn starts. WeCom normally allows five reply messages within 48 hours of a customer message, including split chunks. If delivery is unknown, verify the original outcome before replacing or retrying a draft. If any check fails, disable the WeCom connection and keep the case in staff review. Record the Git SHA, test account label (not credentials), model refs, and pass/fail results in the handoff.

Keep production intake off until the operator signs off on staging, including live WeCom delivery on the test account and the selected model's Chinese replies. Use the [routing evaluation procedure](plans/support-routing-evaluation.md) before widening automatic routing. The fixture tests do not establish production precision or the quality of real-model Chinese replies.
