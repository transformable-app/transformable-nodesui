# Mobile Agent Plans v1

This contract defines the nuipayload backend implementation for nodesui-mobile.
Base path: `/api/mobile`. Authentication: Payload JWT. All timestamps use ISO 8601.
IDs are opaque strings. Clients must use record `allowedActions`, after a fresh read, to enable commands.

## Capabilities

`GET /config` adds `agent-plans-v1` to the deployment capabilities.
`GET /me` adds `capabilities.agentPlans`:

```json
{"read":true,"create":true,"control":true,"edit":true,"resolve":true}
```

Administrators receive all five permissions. Other accounts use explicit account grants for writes.
All five permissions require explicit account grants, except for administrators.
Read also requires authentication and collection read access. Write grants require the read grant.
Ownership and agent/site permissions apply in addition to these account permissions.

## Read responses

Lists use `{docs,page,limit,totalDocs,totalPages,hasNextPage}`.
`page` is 1..100000 and `limit` is 1..50 (default 20).
Invalid parameters return 400. Plan list filters: `status` (exact plan status) and `agent` (ID).

`GET /agent-plan-options`:

```json
{
  "objectives":[{"id":"cms-draft","label":"Generate CMS draft"}],
  "agents":[{"id":"agent-id","name":"Writer","slug":"writer","defaultTarget":{"payloadSiteID":"site-id","collection":"pages"}}],
  "sites":[{"id":"site-id","name":"Profiles","slug":"profiles","collections":[{"slug":"pages","label":"pages","allowedFields":["title","layout"],"allowedBlocks":["content"]}]}],
  "limits":{"instructionsMaxLength":20000},
  "permissions":{"read":true,"create":true,"control":true,"edit":true,"resolve":true}
}
```

`defaultTarget` is nullable. Advanced controls support only `allowedFields` and `allowedBlocks` in v1.
Resolver authoring and field mappings are not accepted in mobile v1.

`GET /agent-plans` returns plan summaries. `GET /agent-plans/:id` returns `{plan}`:

```json
{"id":"plan-id","title":"Generate CMS draft","objective":"Generate CMS draft","status":"running","version":"opaque-version","agent":{"id":"agent-id","name":"Writer"},"target":{"payloadSiteID":"site-id","collection":"pages"},"createdAt":"2026-12-11T17:00:00.000Z","updatedAt":"2026-12-11T17:00:00.000Z","allowedActions":["pause","cancel"],"error":null}
```

`target` and `error` are nullable. Agent name is nullable. `version` is an opaque state token.
Plan statuses: draft, validating, queued, running, waiting, paused, succeeded, failed, cancelled, blocked, timed-out.

`GET /agent-plans/:id/tasks` returns a list plus `planStatus` and `planVersion`:

```json
{"id":"task-id","taskID":"draft","planID":"plan-id","title":"Generate CMS draft","status":"needs-approval","attempts":1,"maxAttempts":2,"updatedAt":"2026-12-11T17:00:00.000Z","allowedActions":["review"],"error":null,"pendingApproval":{"id":"approval-id","title":"Publish draft","expiresAt":"2026-12-12T17:00:00.000Z"},"draftAvailable":true}
```

Task statuses: pending, ready, running, waiting, needs-approval, succeeded, failed, cancelled, skipped, blocked.
`pendingApproval` is nullable. Draft availability permits review; only verified review authorizes draft commands.

`GET /agent-plans/:id/tasks/:taskID/draft` verifies the remote Pages document and returns `{draft}`:

```json
{"planID":"plan-id","taskID":"task-id","verified":true,"state":"editable","collection":"pages","documentID":"page-id","site":{"id":"site-id","name":"Profiles"},"title":"Draft title","reviewedRevision":"opaque-revision","adminURL":null,"reviewURL":null,"outputPreview":null,"allowedActions":["edit","publish","reject"]}
```

`state` is editable or published. `reviewedRevision` is nullable for read-only published history.
Remote verification failure returns a coded error, never an assumed saved/published state.
Links permit HTTP(S) only, without credentials or tokens. No target-site JWT forwarding.

`GET /agent-plans/:id/tasks/:taskID/draft-sessions` returns a session list.
Session: `{id,title,status,planID,taskID,agentID,readOnly,lastMessageAt,updatedAt}`.
`lastMessageAt` is nullable. `GET /agent-sessions/:id/messages` returns a message list, oldest first.
Message: `{id,role,content,status,createdAt}`. No structured output, execution metadata, or secrets.
Session status: active, waiting, completed, failed, cancelled.
Only user and assistant messages appear. Message status: pending, streaming, complete, failed.
Session title, plan/task titles, option names, and draft title are non-null strings with at most 200 characters.
Plan objective has at most 2000 characters. Message content and submitted message text have at most 20000 characters.
Draft `outputPreview` is nullable, with at most 8000 characters of readable text from the verified remote document.
Session planID, taskID, agentID, readOnly, and updatedAt are non-null. Only lastMessageAt is nullable.

## Commands and recovery

All POSTs require `Idempotency-Key` (8..128 printable characters).
JSON request bodies have a 128 KiB limit, in addition to each field's character limit.
The same key belongs to one account, deployment, route, and canonical payload.
Reuse with different input returns 409 `idempotency-conflict`.
Each command returns HTTP 202 `{operation}` after durable acceptance, before remote execution.

```json
{"id":"operation-id","idempotencyKey":"client-generated-key","kind":"create","status":"queued","planID":"plan-id","taskID":null,"sessionID":null,"createdAt":"2026-12-11T17:00:00.000Z","updatedAt":"2026-12-11T17:00:00.000Z","error":null,"result":null}
```

Operation statuses: queued, running, succeeded, failed, unknown.
Kinds: create, pause, resume, cancel, approve, publish, reject, draft-session, message.
`planID`, `taskID`, `sessionID`, `error`, and `result` are nullable.
Creation reserves its plan identity at acceptance. Other result IDs appear after processing.
`result` is null or `{planID?,taskID?,sessionID?,runID?}`.
`GET /agent-operations/:id` returns `{operation}`.
`GET /agent-operations/by-key?key=...` returns `{operation}` for the original account-scoped key.
A missing operation returns 404. An interrupted remote command can remain unknown; never automatically submit a new command.
Accepted work uses persisted commands and the Payload jobs worker, with reconciliation after process restart.

| POST path | Body |
| --- | --- |
| `/agent-plans` | `{agentID,payloadSiteID,collection,instructions,allowedFields?,allowedBlocks?}` |
| `/agent-plans/:id/actions` | `{action:"pause"\|"resume"\|"cancel",version}` |
| `/agent-plans/:id/tasks/:taskID/actions` | `{action:"approve"\|"publish"\|"reject",reviewedRevision?}` |
| `/agent-plans/:id/tasks/:taskID/draft-sessions` | `{}` |
| `/agent-sessions/:id/messages` | `{text}` |

Plan creation supports one create CMS draft task, dependency mode, with no initial creation approval.
Publish and reject require the reviewed revision from the latest draft review.
Publish prepares and resolves approval as one command, preserving the reviewed revision through conditional publication.
Stale reviews fail with 409 and never retry publication. Rejection leaves the remote draft intact.
Pause stops new dispatch after the dispatch claim boundary; it does not interrupt a claimed remote operation.
Cancellation prevents new dispatch and suppresses later completion writes. An upstream request already sent can still finish remotely.

## Errors

Every route uses `{error:{code,message}}`, with safe fixed messages.
Codes: validation, unauthorized, forbidden, not-found, target-unavailable, stale-state,
revision-conflict, idempotency-conflict, operation-conflict, upstream-failure, internal.
HTTP status: 400, 401, 403, 404, 409, 502, or 500 as applicable.
Operation failures use the same error object, with `status` added for the original HTTP error status.
No raw remote bodies, credentials, workflow output, or stack traces appear in projections.

## Deployment and recovery

Run the Payload jobs worker for the `n8n` queue, through `PAYLOAD_JOBS_AUTORUN=true` or an external jobs runner.
The worker must schedule and execute jobs, including `mobile-agent-operation-recovery` once per minute.
The private operation outbox survives queue-insertion failures and process restarts.
After 15 minutes, recovery reclaims interrupted creation commands only when no task attempt began.
Other interrupted external operations become `unknown`, rather than repeating a possible remote write.
Operation lookups can confirm persisted message/session results or verified publication without resending commands.
An unresolved external outcome retains its plan mutation lock. An administrator must investigate before clearing that lock.

Grant non-admin accounts the required `Users.mobileAgentPlans` permissions.
The API re-reads grants and roles on requests and worker execution.
Existing agent and target-site role rules still apply.

For isolated MongoDB validation:

```sh
MOBILE_AGENT_PLAN_TEST_DATABASE_URL=mongodb://127.0.0.1:27139/mobile_agent_plans_test pnpm exec vitest run tests/int/mobileAgentPlans.int.spec.ts
```

The test rejects non-local URLs and database names without the `mobile_agent_plans_test` prefix.
It clears only that explicitly selected test database. Remote n8n and target-site HTTP responses use deterministic mocks.
