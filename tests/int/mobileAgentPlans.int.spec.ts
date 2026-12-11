import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLocalReq, getPayload, type Payload } from 'payload'

import { mobileAgentPlanEndpoints } from '@/endpoints/mobileAgentPlans'
import { processAgentOperation, reconcileAgentOperations } from '@/mobile/agentPlanOperations'
import { runPlanLoop } from '@/n8n/agents/plans/runPlanLoop'
import { getPlanPermissions, stateVersion } from '@/mobile/agentPlans'
import { reviewDraft } from '@/mobile/agentPlanDrafts'
import { findDraftChatReceipts, getDraftChatState } from '@/n8n/agents/plans/draftChat'
import type { AgentRequest } from '@/n8n/agents/types'
import type { User } from '@/payload-types'

const databaseURL = process.env.MOBILE_AGENT_PLAN_TEST_DATABASE_URL
const endpoint = (path: string, method: string) => {
  const found = mobileAgentPlanEndpoints.find(
    (route) => route.path === `/mobile/${path}` && route.method === method,
  )
  if (!found) throw new Error(`Missing route ${path}`)
  return found
}

describe.skipIf(!databaseURL)('mobile Agent Plans with isolated MongoDB', () => {
  let payload: Payload
  let owner: User
  let other: User
  let agentID: string
  let siteID: string
  const fetchMock = vi.fn()
  let counter = 0
  const request = async (
    user = owner,
    data?: unknown,
    routeParams: Record<string, string> = {},
    key = `mobile-test-${++counter}`,
  ) => {
    const req = (await createLocalReq({ user }, payload)) as AgentRequest
    req.headers = new Headers({ 'idempotency-key': key })
    req.routeParams = routeParams
    Object.defineProperty(req, 'url', {
      value: 'http://localhost/api/mobile/agent-plans',
      writable: true,
      configurable: true,
    })
    req.json = async () => data ?? {}
    return req
  }
  const create = async (key: string) => {
    const req = await request(
      owner,
      {
        agentID,
        payloadSiteID: siteID,
        collection: 'pages',
        instructions: 'Create a useful draft.',
      },
      {},
      key,
    )
    const response = await endpoint('agent-plans', 'post').handler(req)
    return { response, data: await response.json(), req }
  }
  const makeDraft = async () => {
    const { data } = await create(`review-fixture-${++counter}`)
    const planID = data.operation.planID as string
    const tasks = await payload.find({
      collection: 'agent-plan-tasks',
      overrideAccess: true,
      where: { plan: { equals: planID } },
    })
    const taskID = tasks.docs[0].id
    const session = await payload.create({
      collection: 'agent-sessions',
      overrideAccess: true,
      data: {
        agent: agentID,
        user: owner.id,
        externalSessionID: `draft-fixture-${++counter}`,
        status: 'active',
      },
    })
    const run = await payload.create({
      collection: 'agent-runs',
      overrideAccess: true,
      data: {
        requestID: `draft-fixture-run-${++counter}`,
        agent: agentID,
        user: owner.id,
        session: session.id,
        plan: planID,
        planTask: taskID,
        status: 'succeeded',
        remoteDraft: {
          collection: 'pages',
          operation: 'create',
          status: 'created',
          documentID: 'page-1',
          payloadSite: siteID,
          adminURL: 'https://profiles.test/admin/collections/pages/page-1',
          previewURL: 'https://profiles.test/review/page-1',
        },
      },
    })
    await payload.update({
      collection: 'agent-plan-tasks',
      id: taskID,
      overrideAccess: true,
      data: { latestRun: run.id, status: 'needs-approval' },
    })
    await payload.update({
      collection: 'agent-plans',
      id: planID,
      overrideAccess: true,
      data: { status: 'waiting' },
    })
    await payload.create({
      collection: 'remote-draft-audits',
      overrideAccess: true,
      data: {
        collection: 'pages',
        operation: 'create',
        status: 'succeeded',
        payloadSite: siteID,
        remoteDocumentID: 'page-1',
        run: run.id,
        attemptedAt: new Date().toISOString(),
      },
    })
    let revision = 'a'
    let remoteStatus = 'draft'
    let title = 'Reviewed title'
    fetchMock.mockImplementation(async (_url: string, init: RequestInit = {}) => {
      if (init.method === 'PATCH') {
        expect(new Headers(init.headers).get('if-match')).toBe(
          `"profile-draft-${revision.repeat(64)}"`,
        )
        const patch = JSON.parse(String(init.body))
        if (patch._status === 'published') remoteStatus = 'published'
        if (typeof patch.title === 'string') {
          title = patch.title
          revision = 'c'
        }
      }
      return Response.json(
        {
          id: 'page-1',
          title,
          _status: remoteStatus,
          layout: [{ content: { root: { children: [{ text: 'Readable review content' }] } } }],
          apiKey: 'private-remote-value',
        },
        { headers: { etag: `"profile-draft-${revision.repeat(64)}"` } },
      )
    })
    return {
      planID,
      taskID,
      runID: run.id,
      setRevision: (next: string) => {
        revision = next
      },
    }
  }
  beforeAll(async () => {
    const url = new URL(databaseURL!)
    if (
      !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      !url.pathname.startsWith('/mobile_agent_plans_test')
    )
      throw new Error('Use an isolated local mobile_agent_plans_test database')
    process.env.DATABASE_URL = databaseURL!
    process.env.PAYLOAD_SECRET = 'mobile-agent-plan-integration-test-secret'
    process.env.SMTP_URL = 'smtp://127.0.0.1:1025'
    const { default: original } = await import('@/payload.config')
    const config = await original
    const { mongooseAdapter } = await import('@payloadcms/db-mongodb')
    config.db = mongooseAdapter({
      url: databaseURL!,
      transactionOptions: false,
    }) as typeof config.db
    config.onInit = async () => {}
    config.jobs.autoRun = undefined
    payload = await getPayload({ config, disableOnInit: true })
    await (
      payload.db as unknown as { connection: { dropDatabase: () => Promise<void> } }
    ).connection.dropDatabase()
    // Build indexes explicitly so duplicate races exercise the production unique constraints.
    await Promise.all(
      Object.values(
        (
          payload.db as unknown as {
            collections: Record<string, { syncIndexes: () => Promise<unknown> }>
          }
        ).collections,
      ).map((model) => model.syncIndexes()),
    )
    const adminRole = await payload.create({
      collection: 'roles',
      data: { name: 'Admin' },
      overrideAccess: true,
    })
    const userRole = await payload.create({
      collection: 'roles',
      data: { name: 'User' },
      overrideAccess: true,
    })
    await payload.create({
      collection: 'users',
      data: { email: 'admin@mobile.test', password: 'test-password-long', roles: [adminRole.id] },
      overrideAccess: true,
    })
    const grants = { read: true, create: true, control: true, edit: true, resolve: true }
    owner = await payload.create({
      collection: 'users',
      data: {
        email: 'owner@mobile.test',
        password: 'test-password-long',
        roles: [userRole.id],
        mobileAgentPlans: grants,
      },
      overrideAccess: true,
    })
    other = await payload.create({
      collection: 'users',
      data: {
        email: 'other@mobile.test',
        password: 'test-password-long',
        roles: [userRole.id],
        mobileAgentPlans: grants,
      },
      overrideAccess: true,
    })
    const server = await payload.create({
      collection: 'servers',
      data: {
        name: 'Test n8n',
        environment: 'sandbox',
        status: 'unknown',
        apiPath: '/api/v1',
        lastSyncStatus: 'idle',
        baseURL: 'https://n8n.test',
        apiKey: 'private-server-key',
      },
      overrideAccess: true,
    })
    const workflow = await payload.create({
      collection: 'workflows',
      data: {
        name: 'Test writer',
        status: 'active',
        workflowID: 'test-workflow',
        sourceKey: 'mobile-test',
        server: server.id,
      },
      overrideAccess: true,
    })
    const agent = await payload.create({
      collection: 'agents',
      data: {
        name: 'Writer',
        authStrategy: 'server-secret',
        maxRunsPerMinute: 120,
        maxConcurrentRuns: 1,
        maxRunsPerDay: 100,
        timeoutMS: 30000,
        maxInputBytes: 20000,
        slug: 'mobile-test',
        server: server.id,
        workflow: workflow.id,
        enabled: true,
        transport: 'webhook',
        endpointPath: '/webhook/mobile-test',
        inputMode: 'structured',
        allowedRoles: [userRole.id],
      },
      overrideAccess: true,
    })
    agentID = agent.id
    const site = await payload.create({
      collection: 'payload-sites',
      data: {
        name: 'Profiles',
        apiKeyAuthCollection: 'users',
        schemaProfileEndpoint: '/api/nodesui/schema-profile',
        mediaPolicy: { maxFileSizeBytes: 10485760 },
        slug: 'profiles',
        baseURL: 'https://profiles.test',
        apiKey: 'private-target-key',
        mcpAPIKey: 'private-mcp-key',
        enabled: true,
        writeBackEnabled: true,
        companionPluginStatus: 'connected',
        schemaProfileStatus: 'synced',
        allowedCollections: ['pages'],
        schemaProfile: {
          plugin: { version: '1' },
          collections: [
            {
              slug: 'pages',
              draftSupport: true,
              fields: [{ name: 'title', type: 'text' }],
              blocks: [],
            },
          ],
        },
      },
      overrideAccess: true,
    })
    siteID = site.id
    vi.spyOn(payload.jobs, 'queue').mockResolvedValue({ id: 'test-job' } as never)
  }, 30000)
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterAll(async () => {
    vi.unstubAllGlobals()
    if (payload) await payload.destroy()
  })

  it('accepts one plan for concurrent identical submissions and recovers the acknowledgement by original key', async () => {
    const [a, b] = await Promise.all([create('duplicate-test-key'), create('duplicate-test-key')])
    expect(a.response.status).toBe(202)
    expect(b.response.status).toBe(202)
    expect(a.data.operation.id).toBe(b.data.operation.id)
    expect(a.data.operation.planID).toBe(b.data.operation.planID)
    expect(fetchMock).not.toHaveBeenCalled()
    const count = await payload.count({
      collection: 'agent-plans',
      overrideAccess: true,
      where: { creationKey: { equals: a.data.operation.id } },
    })
    expect(count.totalDocs).toBe(1)
    const tasks = await payload.count({
      collection: 'agent-plan-tasks',
      overrideAccess: true,
      where: { plan: { equals: a.data.operation.planID } },
    })
    expect(tasks.totalDocs).toBe(1)
    const req = await request()
    Object.defineProperty(req, 'url', {
      value: 'http://localhost/api/mobile/agent-operations/by-key?key=duplicate-test-key',
    })
    const lookup = await endpoint('agent-operations/by-key', 'get').handler(req)
    expect((await lookup.json()).operation.id).toBe(a.data.operation.id)
    req.user = other
    expect((await endpoint('agent-operations/by-key', 'get').handler(req)).status).toBe(404)
  })

  it('rejects key reuse with different input, validates filters, and never projects credentials or raw inputs', async () => {
    const created = await create('reuse-test-key')
    created.req.json = async () => ({
      agentID,
      payloadSiteID: siteID,
      collection: 'pages',
      instructions: 'Different request',
    })
    const conflict = await endpoint('agent-plans', 'post').handler(created.req)
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: { code: 'idempotency-conflict' } })
    const req = await request()
    const options = await endpoint('agent-plan-options', 'get').handler(req)
    expect(JSON.stringify(await options.json())).not.toMatch(
      /private-|apiKey|mcpAPIKey|submittedInput/,
    )
    req.routeParams = { id: created.data.operation.planID }
    expect(
      JSON.stringify(await (await endpoint('agent-plans/:id', 'get').handler(req)).json()),
    ).not.toContain('submittedInput')
    Object.defineProperty(req, 'url', { value: 'http://localhost/api/mobile/agent-plans?page=-1' })
    expect((await endpoint('agent-plans', 'get').handler(req)).status).toBe(400)
    Object.defineProperty(req, 'url', {
      value: 'http://localhost/api/mobile/agent-plans?status=made-up',
    })
    expect((await endpoint('agent-plans', 'get').handler(req)).status).toBe(400)
  })

  it('enforces fresh account grants and parent ownership', async () => {
    const created = await create('ownership-test-key')
    const req = await request(other, {}, { id: created.data.operation.planID })
    expect((await endpoint('agent-plans/:id', 'get').handler(req)).status).toBe(404)
    const fresh = await payload.update({
      collection: 'users',
      id: other.id,
      overrideAccess: true,
      data: { mobileAgentPlans: { create: false } },
    })
    const grants = await getPlanPermissions(req)
    expect(grants.permissions.create).toBe(false)
    const adminRole = (
      await payload.find({
        collection: 'roles',
        overrideAccess: true,
        where: { name: { equals: 'Admin' } },
      })
    ).docs[0]
    await payload.update({
      collection: 'users',
      id: other.id,
      user: other,
      overrideAccess: false,
      data: { mobileAgentPlans: { create: true }, roles: [adminRole.id], roleNames: ['Admin'] },
    })
    const protectedAccount = await payload.findByID({
      collection: 'users',
      id: other.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(protectedAccount.mobileAgentPlans?.create).toBe(false)
    expect(protectedAccount.roles).not.toContain(adminRole.id)
    expect(protectedAccount.roleNames).not.toContain('Admin')
    req.json = async () => ({
      agentID,
      payloadSiteID: siteID,
      collection: 'pages',
      instructions: 'No longer permitted',
    })
    expect((await endpoint('agent-plans', 'post').handler(req)).status).toBe(403)
    await payload.update({
      collection: 'users',
      id: fresh.id,
      overrideAccess: true,
      data: { mobileAgentPlans: { create: true } },
    })
  })

  it('accepts full Unicode instructions and establishes a pause boundary before any workflow execution', async () => {
    const created = await create('pause-test-key')
    const plan = await payload.findByID({
      collection: 'agent-plans',
      id: created.data.operation.planID,
      overrideAccess: true,
    })
    const req = await request(
      owner,
      { action: 'pause', version: stateVersion(plan) },
      { id: plan.id },
      'pause-command-key',
    )
    const response = await endpoint('agent-plans/:id/actions', 'post').handler(req)
    expect(response.status).toBe(202)
    expect(
      (await payload.findByID({ collection: 'agent-plans', id: plan.id, overrideAccess: true }))
        .status,
    ).toBe('paused')
    await processAgentOperation(await request(), created.data.operation.id)
    expect(fetchMock).not.toHaveBeenCalled()
    const unicode = await request(
      owner,
      { agentID, payloadSiteID: siteID, collection: 'pages', instructions: '漢'.repeat(20000) },
      {},
      'unicode-test-key',
    )
    expect((await endpoint('agent-plans', 'post').handler(unicode)).status).toBe(202)
  })

  it('recovers persisted pre-dispatch commands after a worker interruption without another plan', async () => {
    const created = await create('recovery-test-key')
    await payload.update({
      collection: 'agent-operations',
      id: created.data.operation.id,
      overrideAccess: true,
      data: { status: 'running', claimedAt: new Date(Date.now() - 20 * 60_000).toISOString() },
    })
    // Pause the plan first so this recovery test cannot dispatch a remote write.
    await payload.update({
      collection: 'agent-plans',
      id: created.data.operation.planID,
      overrideAccess: true,
      data: { status: 'paused' },
    })
    // Keep other commands from earlier cases out of this worker batch.
    await payload.update({
      collection: 'agent-operations',
      overrideAccess: true,
      where: {
        and: [{ id: { not_equals: created.data.operation.id } }, { status: { equals: 'queued' } }],
      },
      data: { status: 'failed' },
    })
    await reconcileAgentOperations(await request())
    const op = await payload.findByID({
      collection: 'agent-operations',
      id: created.data.operation.id,
      overrideAccess: true,
    })
    expect(op.status).toBe('succeeded')
    expect(op.planID).toBe(created.data.operation.planID)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('binds publish to inspected remote content and rejects a stale reviewed revision without a PATCH', async () => {
    const draft = await makeDraft()
    const req = await request(owner, {}, { id: draft.planID, taskID: draft.taskID })
    const persistedTask = await payload.findByID({
      collection: 'agent-plan-tasks',
      id: draft.taskID,
      overrideAccess: true,
      depth: 0,
    })
    const persistedRun = await payload.findByID({
      collection: 'agent-runs',
      id: draft.runID,
      overrideAccess: true,
      depth: 0,
    })
    const receipts = await findDraftChatReceipts(req, [draft.runID])
    expect({
      state: getDraftChatState(persistedTask, persistedRun, receipts.docs[0]),
      binding: persistedTask.outputBinding,
      documentID: persistedRun.remoteDraft?.documentID,
      receiptDocument: receipts.docs[0]?.remoteDocumentID,
      runTask: persistedRun.planTask,
      taskID: persistedTask.id,
    }).toMatchObject({ state: 'editable' })
    await reviewDraft(req, draft.planID, draft.taskID)
    const review = await (
      await endpoint('agent-plans/:id/tasks/:taskID/draft', 'get').handler(req)
    ).json()
    expect(review.draft.outputPreview).toContain('Readable review content')
    expect(JSON.stringify(review)).not.toContain('private-remote-value')
    req.json = async () => ({ action: 'publish', reviewedRevision: review.draft.reviewedRevision })
    const accepted = await endpoint('agent-plans/:id/tasks/:taskID/actions', 'post').handler(req)
    expect(accepted.status).toBe(202)
    const op = (await accepted.json()).operation
    draft.setRevision('b')
    fetchMock.mockClear()
    await processAgentOperation(await request(), op.id)
    const failed = await payload.findByID({
      collection: 'agent-operations',
      id: op.id,
      overrideAccess: true,
    })
    expect(failed.status).toBe('failed')
    expect(failed.error).toMatchObject({ code: 'revision-conflict', status: 409 })
    expect(fetchMock.mock.calls.every(([, init]) => init.method !== 'PATCH')).toBe(true)
  })

  it('publishes once through one command, verifies remote publication, and makes draft review read-only', async () => {
    const draft = await makeDraft()
    const req = await request(owner, {}, { id: draft.planID, taskID: draft.taskID })
    const review = await (
      await endpoint('agent-plans/:id/tasks/:taskID/draft', 'get').handler(req)
    ).json()
    req.json = async () => ({ action: 'publish', reviewedRevision: review.draft.reviewedRevision })
    const accepted = await endpoint('agent-plans/:id/tasks/:taskID/actions', 'post').handler(req)
    expect(accepted.status).toBe(202)
    const op = (await accepted.json()).operation
    await Promise.all([
      processAgentOperation(await request(), op.id),
      processAgentOperation(await request(), op.id),
    ])
    const result = await payload.findByID({
      collection: 'agent-operations',
      id: op.id,
      overrideAccess: true,
    })
    expect(result.status, JSON.stringify(result.error)).toBe('succeeded')
    expect(result.planID).toBe(draft.planID)
    expect(result.taskID).toBe(draft.taskID)
    expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'PATCH')).toHaveLength(1)
    const published = await (
      await endpoint('agent-plans/:id/tasks/:taskID/draft', 'get').handler(req)
    ).json()
    expect(published.draft).toMatchObject({
      state: 'published',
      allowedActions: [],
      reviewedRevision: null,
    })
  })

  it.each(['pause', 'cancel'] as const)(
    'preserves %s while an already-dispatched workflow completes',
    async (action) => {
      const created = await create(`concurrent-${action}-key`)
      const planID = created.data.operation.planID as string
      await payload.update({
        collection: 'agent-plan-tasks',
        overrideAccess: true,
        where: { plan: { equals: planID } },
        data: { expectedOutput: { type: 'text' } },
      })
      let finish!: (value: Response) => void
      let signalStarted!: () => void
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve
      })
      fetchMock.mockImplementationOnce(async () => {
        signalStarted()
        return new Promise<Response>((resolve) => {
          finish = resolve
        })
      })
      const executing = processAgentOperation(await request(), created.data.operation.id)
      await started
      const plan = await payload.findByID({
        collection: 'agent-plans',
        id: planID,
        overrideAccess: true,
      })
      const req = await request(
        owner,
        { action, version: stateVersion(plan) },
        { id: planID },
        `${action}-while-running-key`,
      )
      const accepted = await endpoint('agent-plans/:id/actions', 'post').handler(req)
      expect(accepted.status).toBe(202)
      const op = (await accepted.json()).operation
      if (action === 'cancel') await processAgentOperation(await request(), op.id)
      else {
        // A concurrent runner cannot dispatch the same claimed task.
        await runPlanLoop({ req: await request(), planID })
      }
      finish(Response.json({ content: 'Workflow completed', status: 'succeeded' }))
      await executing
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(
        (await payload.findByID({ collection: 'agent-plans', id: planID, overrideAccess: true }))
          .status,
      ).toBe(action === 'pause' ? 'paused' : 'cancelled')
      const tasks = await payload.find({
        collection: 'agent-plan-tasks',
        overrideAccess: true,
        where: { plan: { equals: planID } },
      })
      expect(tasks.docs[0].status).toBe(action === 'pause' ? 'succeeded' : 'cancelled')
    },
  )

  it('creates an idempotent draft-bound session, edits conditionally, and recovers a confirmed message without replay', async () => {
    const draft = await makeDraft()
    const sessionReq = await request(
      owner,
      {},
      { id: draft.planID, taskID: draft.taskID },
      'draft-session-command-key',
    )
    const acceptedSession = await endpoint(
      'agent-plans/:id/tasks/:taskID/draft-sessions',
      'post',
    ).handler(sessionReq)
    const sessionOp = (await acceptedSession.json()).operation
    await processAgentOperation(await request(), sessionOp.id)
    const sessionResult = await payload.findByID({
      collection: 'agent-operations',
      id: sessionOp.id,
      overrideAccess: true,
    })
    expect(sessionResult.status, JSON.stringify(sessionResult.error)).toBe('succeeded')
    expect(sessionResult).toMatchObject({ planID: draft.planID, taskID: draft.taskID })
    const remote = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: string, init: RequestInit = {}) =>
      String(url).startsWith('https://n8n.test')
        ? Response.json({
            data: { reply: 'Changed the title.', changes: { title: 'Edited title' } },
            status: 'succeeded',
          })
        : remote(url, init),
    )
    const messageReq = await request(
      owner,
      { text: 'Change the title.' },
      { id: sessionResult.sessionID! },
      'draft-message-command-key',
    )
    const acceptedMessage = await endpoint('agent-sessions/:id/messages', 'post').handler(
      messageReq,
    )
    const messageOp = (await acceptedMessage.json()).operation
    await processAgentOperation(await request(), messageOp.id)
    let result = await payload.findByID({
      collection: 'agent-operations',
      id: messageOp.id,
      overrideAccess: true,
    })
    const messageRuns = await payload.find({
      collection: 'agent-runs',
      depth: 0,
      overrideAccess: true,
      where: { session: { equals: sessionResult.sessionID } },
    })
    expect(
      messageRuns.docs.map(({ status, errorCode, errorMessage }) => ({
        status,
        errorCode,
        errorMessage,
      })),
      JSON.stringify(
        messageRuns.docs.map(({ errorCode, errorMessage }) => ({ errorCode, errorMessage })),
      ),
    ).toMatchObject([{ status: 'succeeded' }])
    expect(result.status, JSON.stringify(result.error)).toBe('succeeded')
    expect(result).toMatchObject({
      planID: draft.planID,
      taskID: draft.taskID,
      sessionID: sessionResult.sessionID,
    })
    const messages = await endpoint('agent-sessions/:id/messages', 'get').handler(
      await request(owner, {}, { id: sessionResult.sessionID! }),
    )
    const history = await messages.json()
    expect(history.docs.map((message: { role: string }) => message.role)).toEqual([
      'user',
      'assistant',
    ])
    expect(history.docs[1].content).toContain('Draft updated.')
    expect(JSON.stringify(history)).not.toMatch(/private-|structuredContent|changes/)
    const callCount = fetchMock.mock.calls.length
    await payload.update({
      collection: 'agent-operations',
      id: messageOp.id,
      overrideAccess: true,
      data: { status: 'unknown' },
    })
    const lookup = await request(owner, {}, { id: messageOp.id })
    result = (await (await endpoint('agent-operations/:id', 'get').handler(lookup)).json())
      .operation
    expect(result.status).toBe('succeeded')
    expect(fetchMock).toHaveBeenCalledTimes(callCount)
    expect(
      (
        await endpoint('agent-sessions/:id/messages', 'get').handler(
          await request(other, {}, { id: sessionResult.sessionID! }),
        )
      ).status,
    ).toBe(404)
  })
})
