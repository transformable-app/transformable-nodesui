import { createHash } from 'node:crypto'
import type { PayloadRequest } from 'payload'

import { checkRole } from '@/access/utilities'
import type { AgentPlan, AgentPlanTask, PayloadSite } from '@/payload-types'
import { getRelationshipID, userCanInvokeAgent } from '@/n8n/agents/resolveAgent'
import type { AgentRequest } from '@/n8n/agents/types'

export const permissionNames = ['read', 'create', 'control', 'edit', 'resolve'] as const
export type PlanPermission = (typeof permissionNames)[number]
export const errorMessages = {
  validation: 'The request is invalid.',
  unauthorized: 'Sign in to continue.',
  forbidden: 'This action is not permitted.',
  'not-found': 'The record was not found.',
  'target-unavailable': 'The target site is not available.',
  'stale-state': 'The state changed. Refresh before trying again.',
  'revision-conflict': 'The draft changed. Review the latest draft before continuing.',
  'idempotency-conflict': 'This request key belongs to a different command.',
  'operation-conflict': 'Another operation is in progress. Refresh its status.',
  'upstream-failure': 'The upstream service did not confirm the operation.',
  internal: 'The operation could not be completed.',
} as const
export class MobilePlanError extends Error {
  constructor(
    public code: keyof typeof errorMessages,
    public status = 400,
  ) {
    super(errorMessages[code])
  }
}
export const safeError = (error: unknown) => {
  if (error instanceof MobilePlanError)
    return { code: error.code, message: error.message, status: error.status }
  const status =
    error && typeof error === 'object' && 'status' in error ? Number(error.status) : 500
  const code =
    status === 412 || status === 409
      ? 'revision-conflict'
      : status === 401
        ? 'unauthorized'
        : status === 403
          ? 'forbidden'
          : status === 404
            ? 'not-found'
            : status === 400
              ? 'validation'
              : status >= 500
                ? 'upstream-failure'
                : 'internal'
  return {
    code,
    message: errorMessages[code],
    status: status === 412 ? 409 : [400, 401, 403, 404, 409].includes(status) ? status : 502,
  }
}
export const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
export const hash = (value: unknown): string =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([k, v]) => [k, canonical(v)]),
        )
      : value
export const text = (value: unknown, max = 200) =>
  typeof value === 'string' ? value.slice(0, max) : ''
export const requiredString = (value: unknown, max = 128, min = 1) => {
  if (
    typeof value !== 'string' ||
    value.trim().length < min ||
    value.length > max ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)
  ) {
    throw new MobilePlanError('validation')
  }
  return value.trim()
}
export const exactKeys = (value: Record<string, unknown>, allowed: string[]) => {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new MobilePlanError('validation')
}
export const safeURL = (value: unknown) => {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      [...url.searchParams.keys()].some((key) => /token|secret|key|auth|password/i.test(key))
    )
      return null
    return url.toString()
  } catch {
    return null
  }
}
export const getPlanPermissions = async (req: PayloadRequest) => {
  if (!req.user) throw new MobilePlanError('unauthorized', 401)
  // Fresh grants and roles: revocation applies to existing JWTs and queued commands.
  const user = await req.payload.findByID({
    collection: 'users',
    id: req.user.id,
    depth: 1,
    overrideAccess: true,
    req,
  })
  const admin = checkRole(['Admin'], user)
  const grants = user.mobileAgentPlans
  return {
    user,
    permissions: Object.fromEntries(
      permissionNames.map((name) => [
        name,
        admin || (grants?.read === true && grants?.[name] === true),
      ]),
    ) as Record<PlanPermission, boolean>,
  }
}
export const requirePlanPermission = async (
  req: PayloadRequest,
  permission: PlanPermission,
): Promise<AgentRequest> => {
  const { user, permissions } = await getPlanPermissions(req)
  if (!permissions.read || !permissions[permission]) throw new MobilePlanError('forbidden', 403)
  req.user = user
  return req as AgentRequest
}
export const readPlan = async (req: AgentRequest, id: string) => {
  const plan = await req.payload
    .findByID({
      collection: 'agent-plans',
      id,
      depth: 0,
      overrideAccess: false,
      req,
      user: req.user,
    })
    .catch(() => null)
  if (!plan) throw new MobilePlanError('not-found', 404)
  return plan
}
export const readTask = async (req: AgentRequest, planID: string, taskID: string) => {
  const plan = await readPlan(req, planID)
  const task = await req.payload
    .findByID({
      collection: 'agent-plan-tasks',
      id: taskID,
      depth: 0,
      overrideAccess: false,
      req,
      user: req.user,
    })
    .catch(() => null)
  if (!task || getRelationshipID(task.plan) !== plan.id) throw new MobilePlanError('not-found', 404)
  return { plan, task }
}
export const stateVersion = (plan: AgentPlan) => hash([plan.id, plan.status, plan.updatedAt])
export const planActions = (plan: AgentPlan, permissions: Record<PlanPermission, boolean>) => {
  if (!permissions.control) return []
  if (plan.status === 'paused') return ['resume', 'cancel']
  if (['draft', 'validating', 'queued', 'running', 'waiting', 'blocked'].includes(plan.status))
    return ['pause', 'cancel']
  return []
}
export const projectPlan = (
  plan: AgentPlan,
  permissions: Record<PlanPermission, boolean>,
  name: string | null = null,
) => {
  const binding = object(plan.outputBinding)
  return {
    id: plan.id,
    title: text(plan.title),
    objective: text(plan.objective, 2000),
    status: plan.status,
    version: stateVersion(plan),
    agent: { id: getRelationshipID(plan.agent), name },
    target:
      typeof binding.payloadSite === 'string' && typeof binding.collection === 'string'
        ? { payloadSiteID: binding.payloadSite, collection: binding.collection }
        : null,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
    allowedActions: planActions(plan, permissions),
    error: plan.errorCode
      ? { code: 'upstream-failure', message: errorMessages['upstream-failure'] }
      : null,
  }
}
export const projectTask = (
  task: AgentPlanTask,
  permissions: Record<PlanPermission, boolean>,
  draftAvailable: boolean,
  approval?: { id: string; title?: string | null; expiresAt: string },
) => ({
  id: task.id,
  taskID: task.taskID,
  planID: getRelationshipID(task.plan),
  title: text(task.title),
  status: task.status,
  attempts: task.attempts,
  maxAttempts: task.maxAttempts,
  updatedAt: task.updatedAt,
  allowedActions: [
    ...(draftAvailable ? ['review'] : []),
    ...(!draftAvailable && task.status === 'needs-approval' && permissions.resolve
      ? ['approve']
      : []),
  ],
  error: task.errorCode
    ? { code: 'upstream-failure', message: errorMessages['upstream-failure'] }
    : null,
  pendingApproval: approval
    ? { id: approval.id, title: text(approval.title), expiresAt: approval.expiresAt }
    : null,
  draftAvailable,
})
export const siteAllowed = (site: PayloadSite, req: AgentRequest) => {
  if (!site.allowedRoles?.length || checkRole(['Admin'], req.user)) return true
  const roles = new Set((req.user.roles ?? []).map(getRelationshipID))
  return site.allowedRoles.some((role) => roles.has(getRelationshipID(role)))
}
export const eligibleOptions = async (req: AgentRequest) => {
  const [agents, sites] = await Promise.all([
    req.payload.find({
      collection: 'agents',
      depth: 2,
      limit: 100,
      overrideAccess: false,
      req,
      user: req.user,
      sort: 'name',
      where: { enabled: { equals: true } },
    }),
    req.payload.find({
      collection: 'payload-sites',
      depth: 0,
      limit: 100,
      overrideAccess: false,
      req,
      user: req.user,
      sort: 'name',
      where: {
        and: [
          { enabled: { equals: true } },
          { writeBackEnabled: { equals: true } },
          { companionPluginStatus: { equals: 'connected' } },
          { schemaProfileStatus: { equals: 'synced' } },
        ],
      },
    }),
  ])
  const safeSites = sites.docs
    .filter((site) => siteAllowed(site, req))
    .flatMap((site) => {
      const profile = object(site.schemaProfile)
      const collections = (Array.isArray(profile.collections) ? profile.collections : [])
        .map(object)
        .filter(
          (collection) =>
            collection.draftSupport === true &&
            typeof collection.slug === 'string' &&
            site.allowedCollections?.includes(collection.slug),
        )
        .map((collection) => ({
          slug: String(collection.slug),
          label: text(collection.slug),
          allowedFields: (Array.isArray(collection.fields) ? collection.fields : [])
            .map(object)
            .flatMap((field) => (typeof field.name === 'string' ? [field.name] : [])),
          allowedBlocks: (Array.isArray(collection.blocks) ? collection.blocks : [])
            .map(object)
            .flatMap((block) => (typeof block.slug === 'string' ? [block.slug] : [])),
        }))
      return collections.length
        ? [{ id: site.id, name: text(site.name), slug: site.slug, collections }]
        : []
    })
  return {
    objectives: [{ id: 'cms-draft', label: 'Generate CMS draft' }],
    agents: agents.docs
      .filter(
        (agent) =>
          userCanInvokeAgent(agent as unknown as Record<string, unknown>, req.user) &&
          (agent.inputMode === 'structured' || Object.keys(object(agent.outputBinding)).length > 0),
      )
      .map((agent) => {
        const binding = object(agent.outputBinding)
        const site = safeSites.find(
          (site) => site.id === binding.payloadSite || site.slug === binding.payloadSite,
        )
        return {
          id: agent.id,
          name: text(agent.name),
          slug: agent.slug,
          defaultTarget:
            site && site.collections.some((c) => c.slug === binding.collection)
              ? { payloadSiteID: site.id, collection: String(binding.collection) }
              : null,
        }
      }),
    sites: safeSites,
    limits: { instructionsMaxLength: 20000 },
  }
}

export const boundedPage = (req: PayloadRequest) => {
  const query = new URL(req.url ?? 'http://localhost').searchParams
  const number = (key: string, fallback: number, max: number) => {
    const raw = query.get(key)
    if (raw === null) return fallback
    if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > max)
      throw new MobilePlanError('validation')
    return Number(raw)
  }
  return { page: number('page', 1, 100000), limit: number('limit', 20, 50) }
}
export const pageResult = <
  T extends {
    page?: number | null
    limit: number
    totalDocs: number
    totalPages: number
    hasNextPage: boolean
  },
>(
  result: T,
  docs: unknown[],
) => ({
  docs,
  page: result.page ?? 1,
  limit: result.limit,
  totalDocs: result.totalDocs,
  totalPages: result.totalPages,
  hasNextPage: result.hasNextPage,
})
