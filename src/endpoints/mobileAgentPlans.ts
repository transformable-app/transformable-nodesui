import type { Endpoint, PayloadRequest, Where } from 'payload'

import { getRelationshipID } from '@/n8n/agents/resolveAgent'
import {
  findDraftChatReceipts,
  getDraftChatReceipt,
  getDraftChatState,
} from '@/n8n/agents/plans/draftChat'
import {
  boundedPage,
  eligibleOptions,
  exactKeys,
  getPlanPermissions,
  hash,
  MobilePlanError,
  object,
  pageResult,
  projectPlan,
  projectTask,
  readPlan,
  readTask,
  requiredString,
  requirePlanPermission,
  safeError,
  stateVersion,
} from '@/mobile/agentPlans'
import {
  projectSession,
  requireDraftSession,
  reviewDraft,
  safeContent,
} from '@/mobile/agentPlanDrafts'
import {
  acceptOperation,
  applyControlBoundary,
  enqueueAgentOperation,
  findOperationByKey,
  prepareOperationPlan,
  projectOperation,
  reconcileOperationOutcome,
} from '@/mobile/agentPlanOperations'
import type { AgentOperation } from '@/payload-types'
import type { AgentRequest } from '@/n8n/agents/types'

const id = (req: PayloadRequest, name = 'id') => requiredString(req.routeParams?.[name])
const query = (req: PayloadRequest) => new URL(req.url ?? 'http://localhost').searchParams
const body = async (req: PayloadRequest) => {
  let value: unknown
  try {
    value = await req.json?.()
  } catch {
    throw new MobilePlanError('validation')
  }
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Buffer.byteLength(JSON.stringify(value)) > 131072
  )
    throw new MobilePlanError('validation')
  return object(value)
}
const route = (path: string, method: 'get' | 'post', handler: Endpoint['handler']): Endpoint => ({
  path: `/mobile/${path}`,
  method,
  handler: async (req) => {
    try {
      return await handler(req)
    } catch (error) {
      const { status, ...safe } = safeError(error)
      return Response.json({ error: safe }, { status })
    }
  },
})
const operationResponse = (operation: AgentOperation) =>
  Response.json({ operation: projectOperation(operation) }, { status: 202 })
const replay = async (
  req: AgentRequest,
  kind: AgentOperation['kind'],
  target: { planID?: string; taskID?: string; sessionID?: string },
  input: Record<string, unknown>,
) => {
  const key = req.headers.get('idempotency-key') ?? ''
  if (!/^[!-~]{8,128}$/.test(key)) throw new MobilePlanError('validation')
  const op = await findOperationByKey(req, key)
  if (op && op.payloadHash !== hash([kind, target, input]))
    throw new MobilePlanError('idempotency-conflict', 409)
  return op
}
const schedule = async (req: AgentRequest, op: AgentOperation) => {
  await enqueueAgentOperation(req.payload, op.id)
  return operationResponse(op)
}
const planStatuses = [
  'draft',
  'validating',
  'queued',
  'running',
  'waiting',
  'paused',
  'succeeded',
  'failed',
  'cancelled',
  'blocked',
  'timed-out',
]

export const mobileAgentPlanEndpoints: Endpoint[] = [
  route('agent-plan-options', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const { permissions } = await getPlanPermissions(req)
    return Response.json({ ...(await eligibleOptions(req)), permissions })
  }),
  route('agent-plans', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const { permissions } = await getPlanPermissions(req)
    const filters: Where[] = []
    const status = query(req).get('status')
    const agent = query(req).get('agent')
    if (status !== null) {
      if (!planStatuses.includes(status)) throw new MobilePlanError('validation')
      filters.push({ status: { equals: status } })
    }
    if (agent !== null) filters.push({ agent: { equals: requiredString(agent) } })
    const plans = await req.payload.find({
      collection: 'agent-plans',
      ...boundedPage(req),
      depth: 1,
      sort: '-createdAt',
      overrideAccess: false,
      req,
      user: req.user,
      where: filters.length ? { and: filters } : {},
    })
    return Response.json(
      pageResult(
        plans,
        plans.docs.map((plan) =>
          projectPlan(
            plan,
            permissions,
            typeof plan.agent === 'object' ? safeContent(plan.agent.name, 200) : null,
          ),
        ),
      ),
    )
  }),
  route('agent-plans', 'post', async (request) => {
    const req = await requirePlanPermission(request, 'create')
    const input = await body(req)
    exactKeys(input, [
      'agentID',
      'payloadSiteID',
      'collection',
      'instructions',
      'allowedFields',
      'allowedBlocks',
    ])
    const previous = await replay(req, 'create', {}, input)
    if (previous) return operationResponse(previous)
    for (const key of ['agentID', 'payloadSiteID', 'collection']) requiredString(input[key])
    requiredString(input.instructions, 20000)
    const options = await eligibleOptions(req)
    const agent = options.agents.find((agent) => agent.id === input.agentID)
    const site = options.sites.find((site) => site.id === input.payloadSiteID)
    const collection = site?.collections.find((collection) => collection.slug === input.collection)
    if (!agent || !site || !collection) throw new MobilePlanError('target-unavailable', 409)
    for (const key of ['allowedFields', 'allowedBlocks'] as const) {
      const value = input[key]
      if (
        value !== undefined &&
        (!Array.isArray(value) ||
          value.length > 100 ||
          value.some((entry) => typeof entry !== 'string' || !collection[key].includes(entry)))
      )
        throw new MobilePlanError('validation')
    }
    let op = await acceptOperation(req, 'create', {}, input)
    // Only local persistence before acknowledgement. No workflow or target-site request occurs here.
    op = await prepareOperationPlan(req, op)
    return schedule(req, op)
  }),
  route('agent-plans/:id', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const plan = await readPlan(req, id(req))
    const { permissions } = await getPlanPermissions(req)
    const agentID = getRelationshipID(plan.agent)
    const agent = agentID
      ? await req.payload
          .findByID({
            collection: 'agents',
            id: agentID,
            depth: 0,
            overrideAccess: false,
            req,
            user: req.user,
          })
          .catch(() => null)
      : null
    return Response.json({
      plan: projectPlan(plan, permissions, agent ? safeContent(agent.name, 200) : null),
    })
  }),
  route('agent-plans/:id/tasks', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const plan = await readPlan(req, id(req))
    const { permissions } = await getPlanPermissions(req)
    const result = await req.payload.find({
      collection: 'agent-plan-tasks',
      ...boundedPage(req),
      depth: 0,
      sort: 'createdAt',
      overrideAccess: false,
      req,
      user: req.user,
      where: { plan: { equals: plan.id } },
    })
    const docs = await Promise.all(
      result.docs.map(async (task) => {
        const runID = getRelationshipID(task.latestRun)
        const run = runID
          ? await req.payload
              .findByID({
                collection: 'agent-runs',
                id: runID,
                depth: 0,
                overrideAccess: false,
                req,
                user: req.user,
              })
              .catch(() => null)
          : null
        const receipt = runID
          ? getDraftChatReceipt(runID, (await findDraftChatReceipts(req, [runID])).docs)
          : undefined
        const draftAvailable =
          plan.status !== 'cancelled' && Boolean(getDraftChatState(task, run, receipt))
        const approvals = runID
          ? await req.payload.find({
              collection: 'agent-approvals',
              depth: 0,
              limit: 1,
              overrideAccess: false,
              req,
              user: req.user,
              where: { and: [{ run: { equals: runID } }, { status: { equals: 'pending' } }] },
            })
          : null
        return projectTask(task, permissions, draftAvailable, approvals?.docs[0])
      }),
    )
    return Response.json({
      ...pageResult(result, docs),
      planStatus: plan.status,
      planVersion: stateVersion(plan),
    })
  }),
  route('agent-plans/:id/actions', 'post', async (request) => {
    const req = await requirePlanPermission(request, 'control')
    const input = await body(req)
    exactKeys(input, ['action', 'version'])
    if (!['pause', 'resume', 'cancel'].includes(String(input.action)))
      throw new MobilePlanError('validation')
    requiredString(input.version, 128)
    const kind = input.action as 'pause' | 'resume' | 'cancel'
    const target = { planID: id(req) }
    const previous = await replay(req, kind, target, input)
    if (previous) return operationResponse(previous)
    await readPlan(req, target.planID)
    const op = await acceptOperation(req, kind, target, input)
    try {
      await applyControlBoundary(req, op)
    } catch (error) {
      await req.payload.update({
        collection: 'agent-operations',
        id: op.id,
        overrideAccess: true,
        req,
        data: { status: 'failed', error: safeError(error) },
      })
      throw error
    }
    return schedule(req, op)
  }),
  route('agent-plans/:id/tasks/:taskID/draft', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    return Response.json({ draft: (await reviewDraft(req, id(req), id(req, 'taskID'))).draft })
  }),
  route('agent-plans/:id/tasks/:taskID/draft-sessions', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const { draft, target } = await reviewDraft(req, id(req), id(req, 'taskID'))
    const result = await req.payload.find({
      collection: 'agent-sessions',
      ...boundedPage(req),
      depth: 0,
      sort: '-lastMessageAt',
      overrideAccess: false,
      req,
      user: req.user,
      where: {
        and: [
          { draftPlanTask: { equals: target.binding ? id(req, 'taskID') : '' } },
          { user: { equals: req.user.id } },
          { agent: { equals: target.agentID } },
        ],
      },
    })
    return Response.json(
      pageResult(
        result,
        result.docs.map((session) =>
          projectSession(
            session,
            target.planID,
            id(req, 'taskID'),
            !draft.allowedActions.includes('edit'),
          ),
        ),
      ),
    )
  }),
  route('agent-plans/:id/tasks/:taskID/draft-sessions', 'post', async (request) => {
    const req = await requirePlanPermission(request, 'edit')
    const input = await body(req)
    exactKeys(input, [])
    const target = { planID: id(req), taskID: id(req, 'taskID') }
    const previous = await replay(req, 'draft-session', target, input)
    if (previous) return operationResponse(previous)
    const review = await reviewDraft(req, target.planID, target.taskID)
    if (!review.draft.allowedActions.includes('edit')) throw new MobilePlanError('stale-state', 409)
    return schedule(req, await acceptOperation(req, 'draft-session', target, input))
  }),
  route('agent-sessions/:id/messages', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    await requireDraftSession(req, id(req))
    const result = await req.payload.find({
      collection: 'agent-messages',
      ...boundedPage(req),
      depth: 0,
      sort: 'sequence',
      overrideAccess: false,
      req,
      user: req.user,
      where: { and: [{ session: { equals: id(req) } }, { role: { in: ['user', 'assistant'] } }] },
    })
    return Response.json(
      pageResult(
        result,
        result.docs.map((message) => ({
          id: message.id,
          role: message.role,
          content: safeContent(message.content),
          status: message.status,
          createdAt: message.createdAt,
        })),
      ),
    )
  }),
  route('agent-sessions/:id/messages', 'post', async (request) => {
    const req = await requirePlanPermission(request, 'edit')
    const input = await body(req)
    exactKeys(input, ['text'])
    requiredString(input.text, 20000)
    // Resolve the immutable local session binding before duplicate lookup; publication must not cause replay.
    const session = await req.payload.findByID({
      collection: 'agent-sessions',
      id: id(req),
      depth: 0,
      overrideAccess: false,
      req,
      user: req.user,
    })
    const taskID = getRelationshipID(session.draftPlanTask)
    if (!taskID || getRelationshipID(session.user) !== req.user.id)
      throw new MobilePlanError('not-found', 404)
    const task = await req.payload.findByID({
      collection: 'agent-plan-tasks',
      id: taskID,
      depth: 0,
      overrideAccess: false,
      req,
      user: req.user,
    })
    const target = { planID: getRelationshipID(task.plan)!, taskID, sessionID: session.id }
    const previous = await replay(req, 'message', target, input)
    if (previous) return operationResponse(previous)
    await requireDraftSession(req, session.id, true)
    return schedule(req, await acceptOperation(req, 'message', target, input))
  }),
  route('agent-plans/:id/tasks/:taskID/actions', 'post', async (request) => {
    const req = await requirePlanPermission(request, 'resolve')
    const input = await body(req)
    exactKeys(input, ['action', 'reviewedRevision'])
    if (!['approve', 'publish', 'reject'].includes(String(input.action)))
      throw new MobilePlanError('validation')
    const kind = input.action as 'approve' | 'publish' | 'reject'
    const target = { planID: id(req), taskID: id(req, 'taskID') }
    const previous = await replay(req, kind, target, input)
    if (previous) return operationResponse(previous)
    const { task } = await readTask(req, target.planID, target.taskID)
    if (kind === 'approve') {
      if (input.reviewedRevision !== undefined || task.status !== 'needs-approval')
        throw new MobilePlanError('stale-state', 409)
    } else {
      requiredString(input.reviewedRevision, 128)
      const review = await reviewDraft(req, target.planID, target.taskID)
      if (
        !review.draft.allowedActions.includes(kind) ||
        review.draft.reviewedRevision !== input.reviewedRevision
      )
        throw new MobilePlanError('revision-conflict', 409)
    }
    return schedule(req, await acceptOperation(req, kind, target, input))
  }),
  route('agent-operations/by-key', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const key = requiredString(query(req).get('key'), 128, 8)
    const op = await findOperationByKey(req, key)
    if (!op) throw new MobilePlanError('not-found', 404)
    return Response.json({ operation: projectOperation(await reconcileOperationOutcome(req, op)) })
  }),
  route('agent-operations/:id', 'get', async (request) => {
    const req = await requirePlanPermission(request, 'read')
    const op = await req.payload
      .findByID({
        collection: 'agent-operations',
        id: id(req),
        depth: 0,
        overrideAccess: true,
        req,
      })
      .catch(() => null)
    if (!op || getRelationshipID(op.owner) !== req.user.id)
      throw new MobilePlanError('not-found', 404)
    return Response.json({ operation: projectOperation(await reconcileOperationOutcome(req, op)) })
  }),
]
