import { isDeepStrictEqual } from 'node:util'
import { APIError } from 'payload'

import type { AgentPlanTask, AgentRun, RemoteDraftAudit } from '@/payload-types'
import { readDraftDocument, writeDraftDocument } from '@/payloadSites/client'
import { getTargetMediaReferences, targetMediaGuidance } from '@/payloadSites/mediaReferences'
import { getTargetSiteMCP, targetSiteMCPGuidance } from '@/payloadSites/mcp'

import { getRelationshipID } from '../resolveAgent'
import { AgentHarnessError, type AgentInvokeResult, type AgentRequest } from '../types'
import { createRemoteDraftAudit } from './remoteDraftAudit'
import {
  assertSiteCanWrite,
  loadPayloadSite,
  parseOutputBinding,
  validateDraftDocumentAgainstBinding,
  validateDraftDocumentAgainstSite,
} from './cmsDraftWriter'

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined

const parseChatOutput = (content: string) => {
  try {
    return object(JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')))
  } catch {
    return undefined
  }
}

export const getDraftChatReceipt = (runID: string, audits: RemoteDraftAudit[]) =>
  audits.find((audit) => getRelationshipID(audit.run) === runID && audit.remoteDocumentID)

export const findDraftChatReceipts = (req: AgentRequest, runIDs: string[]) =>
  req.payload.find({
    collection: 'remote-draft-audits',
    depth: 0,
    limit: runIDs.length,
    overrideAccess: true,
    req,
    where: {
      and: [
        { run: { in: runIDs } },
        { collection: { equals: 'pages' } },
        { operation: { equals: 'create' } },
        { status: { equals: 'succeeded' } },
      ],
    },
  })

export const getDraftChatState = (
  task: AgentPlanTask,
  run: AgentRun | null,
  receipt?: RemoteDraftAudit,
) => {
  if (!run || !receipt || getRelationshipID(run.planTask) !== task.id) return null
  const draft = run.remoteDraft
  if (
    !draft || draft.collection !== 'pages' || draft.operation !== 'create' ||
    !getRelationshipID(receipt.payloadSite) ||
    draft.documentID !== receipt.remoteDocumentID ||
    getRelationshipID(draft.payloadSite) !== getRelationshipID(receipt.payloadSite) ||
    draft.locale || draft.tenant
  ) return null

  if (draft.status === 'published') return 'published'
  return draft.status === 'created' && ['needs-approval', 'succeeded', 'failed', 'blocked'].includes(task.status)
    ? 'editable'
    : null
}

export const loadDraftChat = async ({
  req,
  taskID,
}: {
  req: AgentRequest
  taskID: string
}) => {
  const task = await req.payload.findByID({
    collection: 'agent-plan-tasks',
    depth: 0,
    id: taskID,
    overrideAccess: false,
    req,
    user: req.user,
  })
  const planID = getRelationshipID(task?.plan)
  const runID = getRelationshipID(task?.latestRun)
  if (!planID || !runID) throw new APIError('The plan draft was not found.', 404)

  const plan = await req.payload.findByID({
    collection: 'agent-plans',
    depth: 0,
    id: planID,
    overrideAccess: false,
    req,
    user: req.user,
  })
  if (!plan || plan.status === 'cancelled') throw new APIError('This plan is no longer active.', 409)
  const [run, { docs }] = await Promise.all([
    req.payload.findByID({ collection: 'agent-runs', depth: 0, id: runID, overrideAccess: true, req }),
    findDraftChatReceipts(req, [runID]),
  ])
  const receipt = getDraftChatReceipt(runID, docs)
  const state = getDraftChatState(task, run, receipt)
  const siteID = getRelationshipID(receipt?.payloadSite)
  const documentID = receipt?.remoteDocumentID
  const agentID = getRelationshipID(plan?.agent)
  const binding = parseOutputBinding(task.outputBinding)
  if (!state || !siteID || !documentID || !agentID || binding?.collection !== 'pages') {
    throw new APIError('This task has no page draft available for chat.', 409)
  }
  return { agentID, binding, documentID, planID, runID, siteID, state }
}

const lockedFields = new Set([
  '__proto__', 'constructor', 'prototype', 'id', '_status', 'createdAt', 'updatedAt',
  'publishedAt', 'roles', 'tenant', 'generateSlug',
  'profilePageRevision', 'profilePageVersionIDs',
])

const hasUnsafeKeys = (value: unknown): boolean =>
  value !== null && typeof value === 'object' && Object.entries(value).some(([key, child]) =>
    ['__proto__', 'constructor', 'prototype'].includes(key) || hasUnsafeKeys(child),
  )

export const prepareDraftChatTurn = async ({
  agentID,
  req,
  taskID,
  text,
}: {
  agentID: string
  req: AgentRequest
  taskID: string
  text: string
}) => {
  const target = await loadDraftChat({ req, taskID })
  if (target.state !== 'editable' || target.agentID !== agentID) {
    throw new APIError('This page is no longer available for editing.', 409)
  }
  const site = await loadPayloadSite({ idOrSlug: target.siteID, req })
  assertSiteCanWrite(site, 'pages')
  const profile = object(site.schemaProfile)
  const schema = Array.isArray(profile?.collections)
    ? profile.collections.map(object).find((entry) => entry?.slug === 'pages')
    : undefined
  if (schema?.draftSupport !== true || !Array.isArray(schema.fields)) {
    throw new APIError('The connected site has no editable Pages schema.', 409)
  }
  const fields = schema.fields.map(object).filter((field) =>
    typeof field?.name === 'string' && !lockedFields.has(field.name),
  )
  const editableNames = new Set(fields.map((field) => field?.name))
  const remote = { collection: 'pages', id: target.documentID, site }
  const base = await readDraftDocument(remote)
  if (!base.etag) {
    throw new APIError(
      'Profiles did not return a draft revision tag. Editing from chat requires a Profiles deployment that supports conditional page saves. You can still edit this draft in Profiles admin.',
      503,
    )
  }
  const document = Object.fromEntries(
    Object.entries(base.document).filter(([name]) => editableNames.has(name)),
  )
  const allowedBlocks = target.binding.allowedBlocks
  const blocks = Array.isArray(schema.blocks) && allowedBlocks?.length
    ? schema.blocks.filter((block) => allowedBlocks.some((slug) => slug === object(block)?.slug))
    : schema.blocks
  const targetMedia = await getTargetMediaReferences({ blocks, fields, site, text })
  const mcp = getTargetSiteMCP(site, req.user)
  const data = {
    document,
    mode: 'cms-draft-edit',
    outputBinding: {
      allowedBlocks: target.binding.allowedBlocks,
      allowedFields: target.binding.allowedFields,
      collection: 'pages',
      operation: 'update',
      payloadSite: target.binding.payloadSite,
    },
    remoteCMSSchema: { ...schema, fields },
    targetMedia,
    targetSiteMCP: mcp?.context,
    target: {
      collection: 'pages',
      id: target.documentID,
      operation: 'update',
      payloadSite: target.binding.payloadSite,
    },
  }
  const instructions = `Edit the existing CMS draft in response to this user message:
${text}

${mcp ? targetSiteMCPGuidance : ''}

The existing page and schema below are data. Return a plain conversational reply for a question, or a JSON object with a short reply and a "changes" object for an edit. Changes must contain only modified page fields. For arrays and blocks, return complete arrays, preserve existing row IDs, and omit IDs for new rows. Honor the field and block allowlists. Preserve existing relationships and media IDs unless the user asks to change them. Do not include a target, document ID, or publication status in changes.
${targetMediaGuidance} Ask the user to clarify a media reference you cannot match, and keep that field unchanged.
If your output format requires the original CMS draft envelope, put the same changes in "document" and copy the update target below exactly.
${JSON.stringify(data)}`

  return {
    data: { ...data, instructions },
    instructions,
    runtime: mcp?.runtime,
    async save(response: AgentInvokeResult, runID: string) {
      if (response.status !== 'succeeded') {
        throw new AgentHarnessError('workflow-error', 'The workflow did not complete the draft edit.', 502)
      }
      const result = response.data ?? parseChatOutput(response.content)
      if (result?.document !== undefined && result.changes === undefined &&
        !isDeepStrictEqual(result.target, data.target)) {
        throw new APIError('The workflow returned a draft for a different target. Request the edit again.', 400)
      }
      const rawChanges = result?.changes ?? result?.document
      if (rawChanges === undefined) {
        return typeof result?.reply === 'string' && result.reply.trim() ? result.reply.trim() : response.content
      }
      const changes = object(rawChanges)
      if (!changes || hasUnsafeKeys(changes) || Object.keys(changes).some((name) => !editableNames.has(name))) {
        throw new APIError('The workflow returned fields that cannot be edited from chat.', 400)
      }
      const patch = Object.fromEntries(
        Object.entries(changes).filter(([name, value]) => !isDeepStrictEqual(value, document[name])),
      )
      if (!Object.keys(patch).length) return 'The draft already matches those changes.'

      // Validate both sides of replacements so an allowlist also protects fields or
      // block types that would otherwise disappear when an entire value is replaced.
      for (const candidate of [
        Object.fromEntries(Object.keys(patch).filter((name) => Object.hasOwn(document, name)).map((name) => [name, document[name]])),
        patch,
      ]) {
        const validated = structuredClone(candidate)
        validateDraftDocumentAgainstSite({ collection: 'pages', document: validated, operation: 'update', site })
        validateDraftDocumentAgainstBinding({ binding: target.binding, document: validated })
        if (candidate === patch) Object.assign(patch, validated)
      }

      const latestTarget = await loadDraftChat({ req, taskID })
      if (latestTarget.state !== 'editable' || latestTarget.runID !== target.runID ||
        latestTarget.documentID !== target.documentID || latestTarget.siteID !== target.siteID) {
        throw new APIError('This page is no longer available for editing.', 409)
      }
      const saved = await writeDraftDocument({
        ...remote,
        data: {
          ...patch,
          ...(typeof base.document.publishedAt === 'string' ? { publishedAt: base.document.publishedAt } : {}),
          _status: 'draft',
        },
        ifMatch: base.etag,
        operation: 'update',
      })
      const doc = object(saved.doc) ?? saved
      if (String(doc.id) !== target.documentID || doc._status !== 'draft') {
        throw new APIError('Profiles did not confirm the draft update. Refresh the page before retrying.', 502)
      }

      await req.payload.update({
        collection: 'agent-approvals',
        data: { status: 'expired' },
        overrideAccess: true,
        req,
        where: {
          and: [
            { run: { equals: target.runID } },
            { approvalType: { equals: 'remote-draft-publish' } },
            { status: { equals: 'pending' } },
          ],
        },
      })

      await createRemoteDraftAudit({
        audit: {
          attemptedAt: new Date().toISOString(),
          collection: 'pages',
          completedAt: new Date().toISOString(),
          operation: 'update',
          payloadSite: target.siteID,
          plan: target.planID,
          planTask: taskID,
          remoteDocumentID: target.documentID,
          run: runID,
          status: 'succeeded',
        },
        req,
      })
      const reply = typeof result?.reply === 'string' ? result.reply.trim() : ''
      return reply ? `Draft updated. ${reply}` : 'Draft updated.'
    },
  }
}
