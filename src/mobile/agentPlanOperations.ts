import type { Payload, PayloadRequest } from 'payload'

import type { AgentOperation } from '@/payload-types'
import type { AgentRequest } from '@/n8n/agents/types'
import { getRelationshipID } from '@/n8n/agents/resolveAgent'
import { createAgentPlan } from '@/n8n/agents/plans/createPlan'
import { runPlanLoop } from '@/n8n/agents/plans/runPlanLoop'
import { createAgentSession, sendAgentMessage } from '@/n8n/agents/invokeAgent'
import {
  createRemoteDraftPublishApproval,
  resolveRemoteDraftPublishApproval,
} from '@/n8n/agents/plans/remoteDraftApproval'
import { agentPlanCollectionEndpoints } from '@/n8n/agents/plans/endpoints'
import {
  getPlanPermissions,
  hash,
  MobilePlanError,
  object,
  planActions,
  readPlan,
  readTask,
  requirePlanPermission,
  safeError,
  stateVersion,
} from './agentPlans'
import { requireDraftSession, reviewDraft } from './agentPlanDrafts'

type Kind = AgentOperation['kind']
const permissionFor = (kind: Kind) =>
  kind === 'create'
    ? ('create' as const)
    : ['pause', 'resume', 'cancel'].includes(kind)
      ? ('control' as const)
      : ['message', 'draft-session'].includes(kind)
        ? ('edit' as const)
        : ('resolve' as const)
const scopeKey = (req: AgentRequest, key: string) =>
  hash([process.env.NODESUI_DEPLOYMENT_ID ?? 'local', req.user.id, key])
export const projectOperation = (op: AgentOperation) => ({
  id: op.id,
  idempotencyKey: op.idempotencyKey,
  kind: op.kind,
  status: op.status,
  planID: op.planID ?? null,
  taskID: op.taskID ?? null,
  sessionID: op.sessionID ?? null,
  createdAt: op.createdAt,
  updatedAt: op.updatedAt,
  error: op.error ?? null,
  result: op.result ?? null,
})
export const findOperationByKey = async (req: AgentRequest, key: string) =>
  (
    await req.payload.find({
      collection: 'agent-operations',
      depth: 0,
      limit: 1,
      overrideAccess: true,
      req,
      where: {
        and: [{ scopeKey: { equals: scopeKey(req, key) } }, { owner: { equals: req.user.id } }],
      },
    })
  ).docs[0]

/** Read-side reconciliation confirms persisted effects without resending a command. */
export const reconcileOperationOutcome = async (req: AgentRequest, op: AgentOperation) => {
  if (op.status !== 'unknown') return op
  let confirmed = false
  let sessionID = op.sessionID
  if (op.kind === 'draft-session') {
    const sessions = await req.payload.find({
      collection: 'agent-sessions',
      depth: 0,
      limit: 1,
      overrideAccess: false,
      req,
      user: req.user,
      where: {
        and: [
          { creationKey: { equals: op.id } },
          { user: { equals: req.user.id } },
          { draftPlanTask: { equals: op.taskID } },
        ],
      },
    })
    if (sessions.docs[0]) {
      sessionID = sessions.docs[0].id
      confirmed = true
    }
  } else if (op.kind === 'message' && sessionID) {
    const runs = await req.payload.find({
      collection: 'agent-runs',
      depth: 0,
      limit: 1,
      overrideAccess: false,
      req,
      user: req.user,
      where: {
        and: [
          { idempotencyKey: { equals: `${sessionID}:mobile:${op.id}` } },
          { status: { equals: 'succeeded' } },
        ],
      },
    })
    if (runs.docs[0]) {
      const messages = await req.payload.find({
        collection: 'agent-messages',
        depth: 0,
        limit: 1,
        overrideAccess: false,
        req,
        user: req.user,
        where: {
          and: [
            { run: { equals: runs.docs[0].id } },
            { role: { equals: 'assistant' } },
            { status: { equals: 'complete' } },
          ],
        },
      })
      confirmed = messages.docs.length > 0
    }
  } else if (op.planID) {
    const plan = await readPlan(req, op.planID)
    if (op.kind === 'publish' && op.taskID) {
      try {
        const review = await reviewDraft(req, op.planID, op.taskID)
        const run = await req.payload.findByID({
          collection: 'agent-runs',
          id: review.target.runID,
          depth: 0,
          overrideAccess: true,
          req,
        })
        confirmed = review.draft.state === 'published' && run.remoteDraft?.status === 'published'
      } catch {
        /* Keep an ambiguous or inaccessible outcome unknown. */
      }
    } else if (['pause', 'cancel'].includes(op.kind))
      confirmed = plan.lastControlOperation === op.id
    else if (['create', 'resume', 'approve'].includes(op.kind)) {
      const tasks = await req.payload.find({
        collection: 'agent-plan-tasks',
        depth: 0,
        limit: 50,
        overrideAccess: false,
        req,
        user: req.user,
        where: { plan: { equals: plan.id } },
      })
      confirmed =
        tasks.docs.some((task) => Boolean(task.latestRun)) &&
        !['queued', 'running'].includes(plan.status)
    }
  }
  if (!confirmed) return op
  if (op.planID) await releasePlanMutation(req, op.planID, op.id)
  return req.payload.update({
    collection: 'agent-operations',
    id: op.id,
    overrideAccess: true,
    req,
    data: {
      status: 'succeeded',
      sessionID,
      error: null,
      result: {
        ...(op.planID ? { planID: op.planID } : {}),
        ...(op.taskID ? { taskID: op.taskID } : {}),
        ...(sessionID ? { sessionID } : {}),
      },
    },
  })
}
export const acceptOperation = async (
  req: AgentRequest,
  kind: Kind,
  target: { planID?: string; taskID?: string; sessionID?: string },
  input: Record<string, unknown>,
) => {
  const key = req.headers.get('idempotency-key') ?? ''
  if (!/^[!-~]{8,128}$/.test(key)) throw new MobilePlanError('validation')
  const payloadHash = hash([kind, target, input])
  const existing = await findOperationByKey(req, key)
  if (existing) {
    if (existing.payloadHash !== payloadHash) throw new MobilePlanError('idempotency-conflict', 409)
    return existing
  }
  try {
    return await req.payload.create({
      collection: 'agent-operations',
      overrideAccess: true,
      req,
      data: {
        ...target,
        owner: req.user.id,
        scopeKey: scopeKey(req, key),
        idempotencyKey: key,
        payloadHash,
        kind,
        status: 'queued',
        input,
      },
    })
  } catch (error) {
    const raced = await findOperationByKey(req, key)
    if (!raced) throw error
    if (raced.payloadHash !== payloadHash) throw new MobilePlanError('idempotency-conflict', 409)
    return raced
  }
}
export const prepareOperationPlan = async (req: AgentRequest, op: AgentOperation) => {
  if (op.kind !== 'create' || op.planID) return op
  const body = object(op.input)
  const binding = {
    payloadSite: body.payloadSiteID,
    collection: body.collection,
    operation: 'create',
    ...(body.allowedFields ? { allowedFields: body.allowedFields } : {}),
    ...(body.allowedBlocks ? { allowedBlocks: body.allowedBlocks } : {}),
  }
  const { plan } = await createAgentPlan({
    input: {
      agent: body.agentID,
      mode: 'dependency',
      title: 'Generate CMS draft',
      objective: 'Generate CMS draft',
      outputBinding: binding,
      tasks: [
        {
          id: 'draft',
          title: 'Generate CMS draft',
          instructions: body.instructions,
          expectedOutput: { type: 'cms-draft' },
          riskLevel: 'low',
          requiresApproval: false,
        },
      ],
      approvalPolicy: { requireBeforeStart: false, requireBeforeWrite: false, requireOnRisk: true },
    },
    req,
    start: false,
    creationKey: op.id,
  })
  if (plan.status === 'draft')
    await req.payload.db.updateOne({
      collection: 'agent-plans',
      req,
      where: { and: [{ id: { equals: plan.id } }, { status: { equals: 'draft' } }] },
      data: {
        status: 'queued',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    })
  return req.payload.update({
    collection: 'agent-operations',
    id: op.id,
    data: { planID: plan.id },
    overrideAccess: true,
    req,
  })
}
export const lockPlanMutation = async (req: AgentRequest, planID: string, token: string) => {
  const locked = await req.payload.db.updateOne({
    collection: 'agent-plans',
    req,
    where: {
      and: [
        { id: { equals: planID } },
        {
          or: [{ mobileMutationLock: { exists: false } }, { mobileMutationLock: { equals: null } }],
        },
      ],
    },
    data: { mobileMutationLock: token },
  })
  if (!locked) throw new MobilePlanError('operation-conflict', 409)
}
export const releasePlanMutation = (req: AgentRequest, planID: string, token: string) =>
  req.payload.db.updateOne({
    collection: 'agent-plans',
    req,
    where: { and: [{ id: { equals: planID } }, { mobileMutationLock: { equals: token } }] },
    data: { mobileMutationLock: null },
  })
export const applyControlBoundary = async (req: AgentRequest, op: AgentOperation) => {
  const plan = await readPlan(req, op.planID!)
  if (plan.lastControlOperation === op.id) return
  const { permissions } = await getPlanPermissions(req)
  if (object(op.input).version !== stateVersion(plan)) throw new MobilePlanError('stale-state', 409)
  if (!planActions(plan, permissions).includes(op.kind))
    throw new MobilePlanError('stale-state', 409)
  const nextStatus = op.kind === 'pause' ? 'paused' : op.kind === 'cancel' ? 'cancelled' : 'queued'
  const changed = await req.payload.db.updateOne({
    collection: 'agent-plans',
    req,
    where: {
      and: [
        { id: { equals: plan.id } },
        { status: { equals: plan.status } },
        { updatedAt: { equals: plan.updatedAt } },
      ],
    },
    data: {
      status: nextStatus,
      lastControlOperation: op.id,
      updatedAt: new Date().toISOString(),
      ...(nextStatus === 'cancelled' ? { finishedAt: new Date().toISOString() } : {}),
    },
  })
  if (!changed) throw new MobilePlanError('stale-state', 409)
}
const executeControl = async (req: AgentRequest, op: AgentOperation) => {
  await applyControlBoundary(req, op)
  if (op.kind === 'cancel') {
    // Reuse cancellation cleanup after atomically establishing the cancellation boundary.
    const endpoint = agentPlanCollectionEndpoints.find(
      (endpoint) => endpoint.path === '/:id/cancel',
    )!
    const original = req.routeParams
    req.routeParams = { id: op.planID! }
    try {
      await endpoint.handler(req)
    } finally {
      req.routeParams = original
    }
  }
}
const executeTaskAction = async (req: AgentRequest, op: AgentOperation) => {
  const { plan, task } = await readTask(req, op.planID!, op.taskID!)
  if (plan.status === 'cancelled') throw new MobilePlanError('stale-state', 409)
  if (op.kind === 'approve') {
    const runID = getRelationshipID(task.latestRun)
    const run = runID
      ? await req.payload.findByID({
          collection: 'agent-runs',
          id: runID,
          depth: 0,
          overrideAccess: true,
          req,
        })
      : null
    if (run?.remoteDraft?.status === 'created' || task.status !== 'needs-approval')
      throw new MobilePlanError('stale-state', 409)
    const claimed = await req.payload.db.updateOne({
      collection: 'agent-plan-tasks',
      req,
      where: { and: [{ id: { equals: task.id } }, { status: { equals: 'needs-approval' } }] },
      data: { status: 'pending', updatedAt: new Date().toISOString() },
    })
    if (!claimed) throw new MobilePlanError('stale-state', 409)
    return
  }
  const review = await reviewDraft(req, plan.id, task.id)
  if (
    review.draft.state !== 'editable' ||
    !review.remote.etag ||
    !review.draft.allowedActions.includes(op.kind) ||
    review.draft.reviewedRevision !== object(op.input).reviewedRevision
  )
    throw new MobilePlanError('revision-conflict', 409)
  const approval = await createRemoteDraftPublishApproval({
    req,
    runID: review.target.runID,
    expectedRevision: review.remote.etag,
  })
  if (!approval || approval.draftRevision !== review.remote.etag)
    throw new MobilePlanError('revision-conflict', 409)
  const claimed = await req.payload.db.updateOne({
    collection: 'agent-approvals',
    req,
    where: {
      and: [
        { id: { equals: approval.id } },
        { status: { equals: 'pending' } },
        { draftRevision: { equals: review.remote.etag } },
      ],
    },
    data: { status: 'consuming', resolvedBy: req.user.id, updatedAt: new Date().toISOString() },
  })
  if (!claimed) throw new MobilePlanError('operation-conflict', 409)
  try {
    await resolveRemoteDraftPublishApproval({ approval, approved: op.kind === 'publish', req })
    // Verify actual publication; do not trust a successful PATCH acknowledgement alone.
    if (
      op.kind === 'publish' &&
      (await reviewDraft(req, plan.id, task.id)).draft.state !== 'published'
    )
      throw new MobilePlanError('upstream-failure', 502)
    await req.payload.update({
      collection: 'agent-approvals',
      id: approval.id,
      overrideAccess: true,
      req,
      data: {
        status: op.kind === 'publish' ? 'approved' : 'rejected',
        consumedAt: new Date().toISOString(),
      },
    })
  } catch (error) {
    await req.payload.update({
      collection: 'agent-approvals',
      id: approval.id,
      overrideAccess: true,
      req,
      data: { status: 'failed' },
    })
    throw error
  }
}

/** Claim once. A process crash after external dispatch is reconciled, never blindly replayed. */
export const processAgentOperation = async (req: PayloadRequest, operationID: string) => {
  let op = await req.payload.findByID({
    collection: 'agent-operations',
    id: operationID,
    depth: 0,
    overrideAccess: true,
    req,
  })
  const claimed = await req.payload.db.updateOne({
    collection: 'agent-operations',
    req,
    where: { and: [{ id: { equals: op.id } }, { status: { equals: 'queued' } }] },
    data: {
      status: 'running',
      claimedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  })
  if (!claimed) return
  let locked = false
  let externalStarted = false
  let keepLock = false
  try {
    const ownerID = getRelationshipID(op.owner)
    if (!ownerID) throw new MobilePlanError('forbidden', 403)
    const user = await req.payload.findByID({
      collection: 'users',
      id: ownerID,
      depth: 1,
      overrideAccess: true,
      req,
    })
    req.user = user
    const actor = await requirePlanPermission(req, permissionFor(op.kind))
    if (op.kind === 'create') {
      op = await prepareOperationPlan(actor, op)
      externalStarted = true
      await runPlanLoop({ req: actor, planID: op.planID! })
    } else if (['pause', 'resume', 'cancel'].includes(op.kind)) {
      await executeControl(actor, op)
      // Resume dispatch uses the durable outbox as well; its claim prevents duplicate starts.
      if (op.kind === 'resume') {
        externalStarted = true
        await runPlanLoop({ req: actor, planID: op.planID! })
      }
    } else {
      if (!op.planID) throw new MobilePlanError('not-found', 404)
      await readPlan(actor, op.planID)
      // Verify before acquiring the lock so projection editability remains usable internally.
      if (op.kind === 'message') await requireDraftSession(actor, op.sessionID!, true)
      else if (op.kind === 'draft-session') await reviewDraft(actor, op.planID, op.taskID!)
      else if (op.kind !== 'approve') await executeTaskActionPreview(actor, op)
      await lockPlanMutation(actor, op.planID, op.id)
      locked = true
      // The current operation owns the lock. Internal verification can proceed under that lock.
      actor.context = { ...actor.context, mobileOperationID: op.id }
      if (op.kind === 'draft-session') {
        const review = await reviewDraft(actor, op.planID, op.taskID!)
        if (!review.draft.allowedActions.includes('edit'))
          throw new MobilePlanError('stale-state', 409)
        const agent = await actor.payload.findByID({
          collection: 'agents',
          id: review.target.agentID,
          depth: 0,
          overrideAccess: false,
          req: actor,
          user: actor.user,
        })
        const session = await createAgentSession({
          creationKey: op.id,
          draftPlanTask: op.taskID!,
          req: actor,
          slug: agent.slug,
        })
        op = await actor.payload.update({
          collection: 'agent-operations',
          id: op.id,
          overrideAccess: true,
          req: actor,
          data: { sessionID: session.id },
        })
      } else if (op.kind === 'message') {
        const originalJSON = actor.json
        actor.json = async () => ({
          text: object(op.input).text,
          idempotencyKey: `mobile:${op.id}`,
        })
        try {
          externalStarted = true
          const response = await sendAgentMessage({ req: actor, sessionID: op.sessionID! })
          if (response.run.status === 'failed' || response.run.status === 'timed-out')
            throw new MobilePlanError('upstream-failure', 502)
        } finally {
          actor.json = originalJSON
        }
      } else {
        externalStarted = op.kind === 'publish'
        await executeTaskAction(actor, op)
      }
      await releasePlanMutation(actor, op.planID!, op.id)
      locked = false
      if (op.kind === 'approve') await runPlanLoop({ req: actor, planID: op.planID! })
    }
    await req.payload.update({
      collection: 'agent-operations',
      id: op.id,
      overrideAccess: true,
      req,
      data: {
        status: 'succeeded',
        result: {
          ...(op.planID ? { planID: op.planID } : {}),
          ...(op.taskID ? { taskID: op.taskID } : {}),
          ...(op.sessionID ? { sessionID: op.sessionID } : {}),
        },
      },
    })
  } catch (error) {
    const safe = safeError(error)
    const unknown = externalStarted && safe.status >= 500
    keepLock = unknown
    await req.payload.update({
      collection: 'agent-operations',
      id: op.id,
      overrideAccess: true,
      req,
      data: { status: unknown ? 'unknown' : 'failed', error: safe },
    })
  } finally {
    if (locked && op.planID && !keepLock)
      await releasePlanMutation(req as AgentRequest, op.planID, op.id)
  }
}
const executeTaskActionPreview = async (req: AgentRequest, op: AgentOperation) => {
  const { draft } = await reviewDraft(req, op.planID!, op.taskID!)
  if (
    !draft.allowedActions.includes(op.kind) ||
    draft.reviewedRevision !== object(op.input).reviewedRevision
  )
    throw new MobilePlanError('revision-conflict', 409)
}

export const reconcileAgentOperations = async (req: PayloadRequest) => {
  const stale = await req.payload.find({
    collection: 'agent-operations',
    depth: 0,
    limit: 50,
    overrideAccess: true,
    req,
    where: {
      and: [
        { status: { equals: 'running' } },
        { claimedAt: { less_than: new Date(Date.now() - 15 * 60_000).toISOString() } },
      ],
    },
  })
  for (const op of stale.docs) {
    // Creation before dispatch can safely resume using its unique creationKey.
    const tasks =
      op.kind === 'create' && op.planID
        ? await req.payload.find({
            collection: 'agent-plan-tasks',
            depth: 0,
            limit: 50,
            overrideAccess: true,
            req,
            where: { plan: { equals: op.planID } },
          })
        : null
    const safeToResume =
      op.kind === 'create' && (!op.planID || tasks?.docs.every((task) => task.attempts === 0))
    if (safeToResume && op.planID) {
      await req.payload.db.updateOne({
        collection: 'agent-plans',
        id: op.planID,
        req,
        data: { dispatchLock: null },
      })
      await req.payload.update({
        collection: 'agent-plan-tasks',
        overrideAccess: true,
        req,
        where: {
          and: [
            { plan: { equals: op.planID } },
            { status: { equals: 'running' } },
            { attempts: { equals: 0 } },
          ],
        },
        data: { status: 'pending' },
      })
    }
    await req.payload.db.updateOne({
      collection: 'agent-operations',
      req,
      where: {
        and: [
          { id: { equals: op.id } },
          { status: { equals: 'running' } },
          { claimedAt: { equals: op.claimedAt } },
        ],
      },
      data: {
        status: safeToResume ? 'queued' : 'unknown',
        error: safeToResume
          ? null
          : {
              code: 'upstream-failure',
              message: 'The outcome needs reconciliation. Refresh the plan and draft.',
              status: 502,
            },
      },
    })
    // Unknown external outcomes keep their mutation lock. A new write must not overtake them.
  }
  const queued = await req.payload.find({
    collection: 'agent-operations',
    depth: 0,
    limit: 10,
    sort: 'createdAt',
    overrideAccess: true,
    req,
    where: { status: { equals: 'queued' } },
  })
  for (const op of queued.docs) await processAgentOperation(req, op.id)
  return { processed: queued.docs.length, recovered: stale.docs.length }
}

/** Queue insertion is an optimization. The persisted outbox remains recoverable if enqueue fails. */
export const enqueueAgentOperation = async (payload: Payload, operationID: string) => {
  try {
    await payload.jobs.queue({
      task: 'mobile-agent-operation',
      queue: 'n8n',
      input: { operationID },
    })
  } catch {
    payload.logger.warn('Mobile agent operation saved; scheduled outbox recovery will enqueue it.')
  }
}
