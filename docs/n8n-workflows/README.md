# n8n Sample Workflows For The Agent Harness

Importable n8n workflow JSON files for testing the Payload agent harness. They match the response shapes documented in [agent-harness-testing.md](../agent-harness-testing.md) and the setup guide in the admin UI.

## Files

| File | Production path | Purpose |
| --- | --- | --- |
| [test-agent-webhook.json](./test-agent-webhook.json) | `/webhook/test-agent` | Canonical Agent Chat smoke test. Webhook → AI Agent (OpenAI Chat Model, memory, Calculator tool, direct Payload API read tool) → harness JSON response. |
| [test-agent-mcp-webhook.json](./test-agent-mcp-webhook.json) | `/webhook/test-agent-mcp` | AI Agent with MCP read tools and the selected Payload site connection. |
| [test-agent-echo-webhook.json](./test-agent-echo-webhook.json) | `/webhook/test-agent-echo` | Returns `Echo: <user text>` from the harness `input.text` field. |
| [test-agent-async-waiting.json](./test-agent-async-waiting.json) | `/webhook/test-agent-async` | Returns `status: "waiting"` only. Use with a manual Payload callback curl. |
| [test-agent-async-callback.json](./test-agent-async-callback.json) | `/webhook/test-agent-async-callback` | Returns `waiting`, then POSTs a completion callback to Payload in the same execution. |
| [structured-plan-echo.json](./structured-plan-echo.json) | `/webhook/structured-plan-echo` | Structured AgentPlanBlock smoke test. Returns a CMS draft envelope for `cms-draft` tasks and can demo Payload-mediated n8n HITL approval when the workflow provides a resume URL. |

Start with **test-agent-webhook.json** when using **Set up test agent** on the dashboard (endpoint path `/webhook/test-agent`).

## Import Into n8n

1. Download a sample from the admin **Setup guide** modal, or fetch:
   - List: `GET /api/n8n/sample-workflows`
   - File: `GET /api/n8n/sample-workflows/<filename>` (for example `/api/n8n/sample-workflows/test-agent-webhook.json`)
2. In n8n, open **Workflows** → **Import from file** (or paste JSON).
3. Select the downloaded JSON (or one of the files from this folder in the repo).
3. Create the credentials below and attach them to the **Webhook** node (and **OpenAI Chat Model** for the main chat sample; **Callback Payload** for the async callback workflow).
4. Set n8n environment variables if required (see below).
5. **Publish / activate** the workflow so the production URL is used (`/webhook/...`, not `/webhook-test/...`).
6. In Payload, run **Sync n8n data now** or **Sync workflows first** in the setup guide.
7. Register or update the matching **Agents** record (`endpointPath`, `secretReference`, server, workflow).

## Credentials (Required After Import)

n8n exports do **not** include secret values. Create these in **Credentials** and reconnect them on the imported nodes.

### Payload Test Agent Bearer

Used by the **Webhook** node on every sample workflow.

| Field | Value |
| --- | --- |
| Type | Header Auth |
| Name | `Authorization` (header name) |
| Value | `Bearer <value saved in Invocation Secret>` |

If you save `replace-me` in **Invocation Secret**, set the n8n credential value to `Bearer replace-me`.

The harness sends `Authorization: Bearer …` on every invocation. The value must match exactly.

### OpenAI account (test-agent-webhook only)

Used by the **OpenAI Chat Model** sub-node on [test-agent-webhook.json](./test-agent-webhook.json).

| Field | Value |
| --- | --- |
| Type | OpenAI API |
| API Key | Your OpenAI key |

After import, reconnect the credential on **OpenAI Chat Model**. Swap the model, system prompt, memory settings, or adjust the included **Calculator** and **Payload_Read** tool sub-nodes as needed.

### Target Payload read API key (optional Payload read tools)

Used by the included **Payload_Read** AI tool node, which reads configured target Payload site collections directly from n8n.

| Field | Value |
| --- | --- |
| Type | Header Auth |
| Name | `Authorization` |
| Value | `<auth collection> API-Key <target site read-only API key>` |

Example: if the target site authenticates API keys through `users`, set the credential value to `users API-Key payload-site-read-key`.

Use a dedicated read-only target-site user/API key for n8n. Do not reuse the write-back API key that NodesUI uses for draft creation, media upload, or publishing.

### Target site MCP connection

Each **Payload Site** supports an optional **MCP API Key** and **MCP Endpoint** (default `/api/mcp`).
NodesUI encrypts the key at rest and restricts the field to administrators.
The connection uses the saved target site, not a site supplied in a chat message.
Site role restrictions also apply to MCP access.

CMS draft tasks, correction attempts, and draft chat edits receive the selected site connection.
Regular and streaming agent chats use the site in the saved agent **Output Binding**.
Without an MCP key, these workflows keep their existing behavior.

The model receives `input.data.targetSiteMCP` and instructions about the available connection.
The key stays outside the prompt and saved run previews.
The trusted n8n workflow receives these connection fields:

| Transport | Connection location |
| --- | --- |
| Webhook | `body.runtime.targetSiteMCP` |
| Chat Trigger | `metadata.runtime.targetSiteMCP` |

The connection contains `endpoint`, `authorization`, `payloadSite`, `siteName`, `available`, and `transport`.
The `authorization` value contains the complete `Bearer …` header.
Only the runtime connection contains this secret.

To use the supplied MCP sample:

1. Import **Target Site MCP Agent (Webhook)** from the setup guide.
2. Attach the Webhook and OpenAI credentials.
3. Create a **Header Auth** credential named **Target Site MCP Runtime**.
4. Set the header name to `Authorization`.
5. Set the header value to this expression:

   ```javascript
   {{ $('Webhook').first().json.body.runtime.targetSiteMCP.authorization }}
   ```

6. Attach this credential to **Target Site MCP**.
7. Configure the selected Payload Site with its MCP key.
8. Set the agent **Output Binding** to that site.
9. Set the agent endpoint to `/webhook/test-agent-mcp`.
10. Select the read tools that the target server exposes.
11. Publish the workflow.

The sample selects `findPages`, `findPosts`, and `findMedia` for the current Payload MCP plugin.
For another server version, select its corresponding read tools.
The sample requires an MCP key and an n8n MCP Client Tool node with Streamable HTTP support.

For an existing workflow, connect an MCP Client Tool to the AI Agent.
Set its endpoint expression to the runtime connection's `endpoint` field.
Use Streamable HTTP and a Header Auth credential with the runtime `authorization` expression.
For Chat Trigger workflows, replace the Webhook expression with the corresponding `metadata.runtime` path.

The n8n credential resolves its expression for each execution. See [n8n credential expressions](https://docs.n8n.io/build/understand-workflows/create-and-edit-credentials/).
The sample disables execution-data retention because the webhook contains a credential.
Existing workflows must also keep runtime credentials out of prompts, memory, responses, and retained execution data.

Use a target MCP key with read-only capabilities for these tools.
Agents use MCP to find content and existing relationship IDs.
NodesUI still validates draft changes and handles draft saves and publication approvals.
The connection does not install an MCP tool into an existing remote workflow automatically.

### Payload Callback Secret (async callback workflow only)

Used by the **Callback Payload** HTTP Request node in [test-agent-async-callback.json](./test-agent-async-callback.json).

| Field | Value |
| --- | --- |
| Type | Header Auth |
| Name | `Authorization` |
| Value | `Bearer <same value as N8N_CALLBACK_SECRET on Payload>` |

## n8n Environment Variables

| Variable | Required for | Example |
| --- | --- | --- |
| `PAYLOAD_PUBLIC_URL` | Async callback workflow | `http://localhost:3000` |

Set this on the n8n host (Docker `environment`, systemd, etc.) so the **Callback Payload** node can reach Payload. Use a URL n8n can resolve (for Docker, `http://host.docker.internal:3000` on macOS/Windows).

Payload-side vars (not in these JSON files):

- `N8N_CALLBACK_SECRET` — callback route auth

## Expected Response Shapes

### Synchronous success (test-agent-webhook)

```json
{
  "content": "<assistant text from AI Agent>",
  "status": "succeeded",
  "n8nExecutionID": "<execution id>"
}
```

### Waiting (async samples)

```json
{
  "status": "waiting",
  "content": "...",
  "n8nExecutionID": "<execution id>"
}
```

### Structured plan task (structured-plan-echo)

The workflow can participate in Payload-mediated HITL approval. If the task input includes `demoApproval: true` and the n8n workflow has a HITL/wait node that exposes a resume URL, the response can include:

```json
{
  "requestID": "<from harness invocation>",
  "status": "waiting",
  "content": "Waiting for approval in Payload.",
  "approval": {
    "title": "Review structured plan task",
    "prompt": "Approve draft before continuing?",
    "resumeURL": "<n8n resume URL>"
  },
  "n8nExecutionID": "<execution id>"
}
```

Payload stores the resume URL on an `agent-approvals` record. The browser approves through `POST /api/agent-approvals/:id/resolve`; Payload then posts to n8n server-side, so the n8n resume URL is never exposed to the user.

For the generated page flow, approval happens after the target-site draft is created. AgentPlanBlock submits the task without pre-write approval, n8n returns a `cms-draft` envelope, NodesUI creates the draft in the target Payload site, then NodesUI creates a pending Payload approval with `approvalType: "remote-draft-publish"`. Resolving that approval publishes the remote draft in the target Payload site, records a `remote-draft-audits` publish entry, marks the run's `remoteDraft.status` as `published`, and completes the task without rerunning n8n or creating a duplicate draft.

NodesUI makes up to three total remote draft write attempts. If local draft validation fails or the target explicitly rejects a write with a validation response, NodesUI invokes the configured n8n agent again and includes the previous draft and target error in `input.data.cmsDraftRetry` and in `input.text`. The retry also receives the synced remote schema and the same output binding. Configure the AI node to use `input.text` as its instruction and `input.data.cmsDraftRetry.previousDraft` / `previousError` to repair the output. The n8n workflow returns a new complete `cms-draft` envelope; NodesUI performs each remote write and keeps the final validation and audit. Ambiguous network failures and failures after a confirmed remote write are not retried, to avoid duplicate drafts.

For `cms-draft` tasks, the workflow returns:

```json
{
  "requestID": "<from harness invocation>",
  "status": "succeeded",
  "output": {
    "target": {
      "payloadSite": "<input.data.outputBinding.payloadSite>",
      "collection": "<input.data.outputBinding.collection>",
      "operation": "create"
    },
    "document": {
      "title": "<input.data.title>"
    },
    "mediaRequests": []
  },
  "summary": "Completed <taskID> for plan <planID>",
  "n8nExecutionID": "<execution id>"
}
```

For non-CMS tasks, it still returns an echo-style output:

```json
{
  "requestID": "<from harness invocation>",
  "status": "succeeded",
  "output": {
    "taskID": "<input.data.taskID>",
    "receivedInput": {}
  },
  "summary": "Completed <taskID> for plan <planID>",
  "n8nExecutionID": "<execution id>"
}
```

### Callback body (Payload `POST /api/agent-runs/:requestID/events`)

```json
{
  "requestID": "<from harness invocation>",
  "status": "succeeded",
  "content": "Async result is ready",
  "n8nExecutionID": "<execution id>"
}
```

## Matching Payload Agent Fields

| Workflow file | Suggested `slug` | `endpointPath` | `transport` |
| --- | --- | --- | --- |
| test-agent-webhook.json | `test-agent` | `/webhook/test-agent` | `webhook` |
| test-agent-echo-webhook.json | `test-agent-echo` | `/webhook/test-agent-echo` | `webhook` |
| test-agent-async-waiting.json | `test-agent-async` | `/webhook/test-agent-async` | `webhook` |
| test-agent-async-callback.json | `test-agent-async-callback` | `/webhook/test-agent-async-callback` | `webhook` |
| structured-plan-echo.json | `structured-plan-echo` | `/webhook/structured-plan-echo` | `webhook` |

Use **Set up test agent** for the first row only. For the others, create an **Agents** record manually and open **Setup guide** in the sidebar.

## Troubleshooting

- **403 from n8n** — Header Auth credential missing, wrong bearer value, or workflow not published.
- **Payload rejects invocation** — `endpointPath` must be a relative production path; `/webhook-test/` URLs are blocked.
- **Workflow not found after sync** — Workflow inactive in n8n, wrong server API key, or sync not run.
- **Callback workflow fails** — Check `PAYLOAD_PUBLIC_URL`, `N8N_CALLBACK_SECRET`, and that Payload is reachable from n8n.
- **Unused Respond to Webhook** — On the Webhook node, set **Respond** to **Using 'Respond to Webhook' Node**.

## Notes

- [test-agent-webhook.json](./test-agent-webhook.json) ships the key Agent Chat nodes (Webhook, input mapping, AI Agent, chat model, memory, Calculator tool, Payload_Read tool, response shaping). Configure `Payload_Read` with a scoped read-only target-site credential when an agent needs to inspect configured Payload site collections. Other samples stay minimal on purpose.
- Node `typeVersion` values target recent n8n releases; n8n may prompt to upgrade nodes after import.
- Chat Trigger samples are not included yet; the harness also supports `chat-trigger` transport with a published Chat Trigger workflow (see [agent-harness-user-guide.md](../agent-harness-user-guide.md)).
