import { createHmac } from 'node:crypto'

import { loadDraftChat } from '@/n8n/agents/plans/draftChat'
import { getRelationshipID, userCanInvokeAgent } from '@/n8n/agents/resolveAgent'
import { assertSiteCanWrite, loadPayloadSite } from '@/n8n/agents/plans/cmsDraftWriter'
import { readDraftDocument } from '@/payloadSites/client'
import type { AgentRequest } from '@/n8n/agents/types'
import type { AgentSession } from '@/payload-types'
import {
  getPlanPermissions,
  MobilePlanError,
  readTask,
  safeURL,
  siteAllowed,
  text,
} from './agentPlans'

export const safeContent = (value: unknown, max = 20000) =>
  text(value, max)
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:[\w-]+\s+)?API-Key\s+[^\s,;]+/gi, 'API-Key [redacted]')
    .replace(
      /\b(password|secret|api[-_ ]?key|authorization|token)\s*[:=]\s*[^\s,;]+/gi,
      '$1=[redacted]',
    )

/** Extract readable CMS content, never serialize documents or relationship/auth metadata. */
export const draftText = (value: unknown) => {
  const lines: string[] = []
  const visit = (value: unknown, depth: number) => {
    if (depth > 24 || lines.join('\n').length >= 8000) return
    if (Array.isArray(value)) {
      value.slice(0, 100).forEach((entry) => visit(entry, depth + 1))
      return
    }
    if (!value || typeof value !== 'object') return
    for (const [key, child] of Object.entries(value)) {
      if (
        ['title', 'text', 'description', 'alt', 'label', 'heading', 'summary'].includes(key) &&
        typeof child === 'string'
      )
        lines.push(safeContent(child, 2000))
      if (
        [
          'root',
          'children',
          'layout',
          'content',
          'body',
          'columns',
          'richText',
          'hero',
          'items',
          'cards',
        ].includes(key)
      )
        visit(child, depth + 1)
    }
  }
  visit(value, 0)
  return lines.join('\n').slice(0, 8000) || null
}
export const reviewedRevision = (
  req: AgentRequest,
  taskID: string,
  runID: string,
  siteID: string,
  documentID: string,
  revision: string,
) =>
  createHmac('sha256', req.payload.secret)
    .update(JSON.stringify([req.user.id, taskID, runID, siteID, documentID, revision]))
    .digest('hex')

export const reviewDraft = async (req: AgentRequest, planID: string, taskID: string) => {
  const { plan } = await readTask(req, planID, taskID)
  const target = await loadDraftChat({ req, taskID })
  if (target.planID !== plan.id) throw new MobilePlanError('not-found', 404)
  const site = await loadPayloadSite({ idOrSlug: target.siteID, req })
  if (!siteAllowed(site, req) || !site.enabled) throw new MobilePlanError('target-unavailable', 409)
  const remote = await readDraftDocument({
    collection: 'pages',
    id: target.documentID,
    site,
    allowPublished: true,
  })
  const published = remote.document._status === 'published'
  if (!published) assertSiteCanWrite(site, 'pages')
  const { permissions } = await getPlanPermissions(req)
  const run = await req.payload.findByID({
    collection: 'agent-runs',
    id: target.runID,
    depth: 0,
    overrideAccess: true,
    req,
  })
  const agent = await req.payload
    .findByID({
      collection: 'agents',
      id: target.agentID,
      depth: 1,
      overrideAccess: false,
      req,
      user: req.user,
    })
    .catch(() => null)
  const agentAvailable = Boolean(
    agent?.enabled && userCanInvokeAgent(agent as unknown as Record<string, unknown>, req.user),
  )
  const canWrite =
    agentAvailable &&
    !published &&
    target.state === 'editable' &&
    Boolean(remote.etag) &&
    (!plan.mobileMutationLock || plan.mobileMutationLock === req.context?.mobileOperationID)
  return {
    target,
    site,
    remote,
    draft: {
      planID,
      taskID,
      verified: true,
      state: published ? ('published' as const) : ('editable' as const),
      collection: 'pages',
      documentID: target.documentID,
      site: { id: site.id, name: text(site.name) },
      title: safeContent(remote.document.title, 200),
      reviewedRevision:
        !published && remote.etag
          ? reviewedRevision(req, taskID, target.runID, site.id, target.documentID, remote.etag)
          : null,
      adminURL: safeURL(run.remoteDraft?.adminURL),
      reviewURL: safeURL(run.remoteDraft?.previewURL),
      outputPreview: draftText(remote.document),
      allowedActions: canWrite
        ? [
            ...(permissions.edit ? ['edit'] : []),
            ...(permissions.resolve ? ['publish', 'reject'] : []),
          ]
        : [],
    },
  }
}
export const requireDraftSession = async (req: AgentRequest, id: string, editable = false) => {
  const session = await req.payload
    .findByID({
      collection: 'agent-sessions',
      id,
      depth: 0,
      overrideAccess: false,
      req,
      user: req.user,
    })
    .catch(() => null)
  const taskID = getRelationshipID(session?.draftPlanTask)
  // Even administrators cannot post into another account's conversation through mobile.
  if (!session || getRelationshipID(session.user) !== req.user.id || !taskID)
    throw new MobilePlanError('not-found', 404)
  const target = await loadDraftChat({ req, taskID })
  if (target.agentID !== getRelationshipID(session.agent))
    throw new MobilePlanError('not-found', 404)
  const review = await reviewDraft(req, target.planID, taskID)
  if (editable && !review.draft.allowedActions.includes('edit'))
    throw new MobilePlanError('stale-state', 409)
  return { session, ...review }
}
export const projectSession = (
  session: AgentSession,
  planID: string,
  taskID: string,
  readOnly: boolean,
) => ({
  id: session.id,
  title: safeContent(session.title, 200),
  status: session.status,
  planID,
  taskID,
  agentID: getRelationshipID(session.agent),
  readOnly,
  lastMessageAt: session.lastMessageAt ?? null,
  updatedAt: session.updatedAt,
})
