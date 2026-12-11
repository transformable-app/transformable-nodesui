import type { PayloadRequest } from 'payload'

import { redactValue, toOutputText } from '@/n8n/agents/redact'
import type { AgentInvokeResult } from '@/n8n/agents/types'

import {
  CMSDraftWriteError,
  getExpectedOutputType,
  recordCMSDraftWriteFailure,
  writeCMSDraftFromTaskOutput,
} from './cmsDraftWriter'
import { createRemoteDraftPublishApproval } from './remoteDraftApproval'
import { isPlanTerminal, type RunnablePlanTask } from './selectRunnableTasks'

const asPayloadJSON = (value: unknown) =>
  value as string | number | boolean | unknown[] | { [k: string]: unknown } | null | undefined

const getRelationshipID = (value: unknown): string | null => {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id
    return typeof id === 'string' ? id : null
  }

  return null
}

const getTaskStatusForResponse = (response: AgentInvokeResult) => {
  if (response.status === 'waiting') return 'waiting'
  if (response.status === 'needs-approval') return 'needs-approval'
  if (response.status === 'failed') return 'failed'
  return 'succeeded'
}

type CMSDraftRetry = (args: {
  attempt: number
  error: string
  previousOutput: unknown
}) => Promise<{ response: AgentInvokeResult; runID: string }>

const getPlanStatusFromTasks = (tasks: RunnablePlanTask[]) => {
  if (tasks.some((task) => task.status === 'running')) return 'running'
  if (tasks.some((task) => task.status === 'waiting' || task.status === 'needs-approval')) return 'waiting'
  if (tasks.some((task) => task.status === 'failed' || task.status === 'blocked')) return 'failed'
  if (tasks.some((task) => task.status === 'cancelled')) return 'cancelled'
  return isPlanTerminal(tasks) ? 'succeeded' : 'queued'
}

export const refreshPlanStatus = async ({
  planID,
  req,
}: {
  planID: string
  req: PayloadRequest
}) => {
  const tasksResult = await req.payload.find({
    collection: 'agent-plan-tasks',
    depth: 0,
    limit: 100,
    overrideAccess: true,
    req,
    where: { plan: { equals: planID } },
  })
  const tasks = tasksResult.docs as RunnablePlanTask[]
  const status = getPlanStatusFromTasks(tasks)
  const finishedAt = ['succeeded', 'failed', 'cancelled'].includes(status)
    ? new Date().toISOString()
    : undefined

  const refreshed = await req.payload.db.updateOne({
    collection: 'agent-plans',
    data: {
      finishedAt,
      status,
    },
    where: { and: [{ id: { equals: planID } }, { status: { not_in: ['paused', 'cancelled'] } }] },
    req,
  })
  return refreshed ?? req.payload.findByID({ collection: 'agent-plans', id: planID, depth: 0, overrideAccess: true, req })
}

const canFinalize = async (req: PayloadRequest, task: { status: string; plan: unknown }) => {
  if (task.status === 'cancelled') return false
  const planID = getRelationshipID((task as unknown as { plan?: unknown }).plan)
  if (!planID) return true
  const plan = await req.payload.findByID({ collection: 'agent-plans', id: planID, depth: 0, overrideAccess: true, req })
  return plan.status !== 'cancelled'
}

export const finalizePlanTask = async ({
  retryCMSDraft,
  req,
  response,
  runID,
  taskID,
}: {
  retryCMSDraft?: CMSDraftRetry
  req: PayloadRequest
  response: AgentInvokeResult
  runID: string
  taskID: string
}) => {
  const finishedAt = new Date().toISOString()
  const status = getTaskStatusForResponse(response)
  const outputValue = response.data ?? response.content
  const existingTask = await req.payload.findByID({
    collection: 'agent-plan-tasks',
    depth: 0,
    id: taskID,
    overrideAccess: true,
    req,
  })
  if (!await canFinalize(req, existingTask)) return existingTask
  let cmsDraftError: string | undefined
  let cmsDraftWriteSucceeded = false
  let activeRunID = runID
  let activeResponse = response
  let activeOutputValue = outputValue

  if (status === 'succeeded' && getExpectedOutputType(existingTask.expectedOutput) === 'cms-draft') {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const current = await req.payload.findByID({ collection: 'agent-plan-tasks', id: taskID, depth: 0, overrideAccess: true, req })
      if (!await canFinalize(req, current)) return current
      try {
        await writeCMSDraftFromTaskOutput({
          outputBinding: existingTask.outputBinding,
          output: activeOutputValue,
          req,
          runID: activeRunID,
        })
        cmsDraftWriteSucceeded = true
        break
      } catch (error) {
        const writeError = error instanceof Error ? error.message : 'CMS draft write failed.'
        await recordCMSDraftWriteFailure({
          error: writeError,
          req,
          runID: activeRunID,
        })

        const isRetryable = !(error instanceof CMSDraftWriteError) || error.retryable
        if (!isRetryable || attempt === 3 || !retryCMSDraft) {
          cmsDraftError = `CMS draft write failed on attempt ${attempt} of 3: ${writeError}`
          break
        }

        const retry = await retryCMSDraft({
          attempt: attempt + 1,
          error: writeError,
          previousOutput: activeOutputValue,
        })
        activeRunID = retry.runID
        activeResponse = retry.response
        activeOutputValue = retry.response.data ?? retry.response.content

        if (retry.response.status !== 'succeeded') {
          cmsDraftError = `CMS draft retry ${attempt + 1} could not produce a draft: ${retry.response.content || retry.response.status}`
          break
        }
      }
    }

    if (cmsDraftWriteSucceeded) {
      try {
        await createRemoteDraftPublishApproval({
          req,
          runID: activeRunID,
        })
      } catch (error) {
        cmsDraftError = error instanceof Error ? error.message : 'Remote draft approval could not be created.'
      }
    }
  }

  const finalStatus = cmsDraftError
    ? 'failed'
    : cmsDraftWriteSucceeded
      ? 'needs-approval'
      : getTaskStatusForResponse(activeResponse)
  const task = await req.payload.db.updateOne({
    collection: 'agent-plan-tasks',
    data: {
      errorCode: cmsDraftError ? 'workflow-error' : activeResponse.status === 'failed' ? 'workflow-error' : undefined,
      errorMessage: cmsDraftError ?? (activeResponse.status === 'failed' ? activeResponse.content : undefined),
      finishedAt: finalStatus === 'succeeded' || finalStatus === 'failed' ? finishedAt : undefined,
      latestRun: activeRunID,
      outputPreview: toOutputText(activeOutputValue),
      outputSummary: asPayloadJSON(
        redactValue(activeResponse.data ?? { content: activeResponse.content }, Infinity),
      ),
      status: finalStatus,
    },
    where: { and: [{ id: { equals: taskID } }, { status: { not_equals: 'cancelled' } }] },
    req,
  })
  if (!task) return existingTask

  const planID = getRelationshipID((task as unknown as { plan?: unknown }).plan)
  if (planID) await refreshPlanStatus({ planID, req })

  return task
}

export const failPlanTask = async ({
  errorCode,
  errorMessage,
  req,
  runID,
  taskID,
}: {
  errorCode: string
  errorMessage: string
  req: PayloadRequest
  runID?: string
  taskID: string
}) => {
  const task = await req.payload.db.updateOne({
    collection: 'agent-plan-tasks',
    data: {
      errorCode,
      errorMessage,
      finishedAt: new Date().toISOString(),
      latestRun: runID,
      status: 'failed',
    },
    where: { and: [{ id: { equals: taskID } }, { status: { not_equals: 'cancelled' } }] },
    req,
  })
  if (!task) return null

  const planID = getRelationshipID((task as unknown as { plan?: unknown }).plan)
  if (planID) await refreshPlanStatus({ planID, req })

  return task
}

export const finalizePlanTaskFromRun = async ({
  req,
  response,
  run,
}: {
  req: Pick<PayloadRequest, 'payload'>
  response: AgentInvokeResult
  run: {
    id: string
    plan?: unknown
    planTask?: unknown
  }
}) => {
  const taskID = getRelationshipID(run.planTask)
  if (!taskID) return null
  const existingTask = await req.payload.findByID({
    collection: 'agent-plan-tasks',
    depth: 0,
    id: taskID,
    overrideAccess: true,
  })
  if (!await canFinalize(req as PayloadRequest, existingTask)) return existingTask

  const outputValue = response.data ?? response.content
  let cmsDraftError: string | undefined
  let cmsDraftWriteSucceeded = false

  if (
    response.status === 'succeeded' &&
    getExpectedOutputType(existingTask.expectedOutput) === 'cms-draft'
  ) {
    try {
      await writeCMSDraftFromTaskOutput({
        outputBinding: existingTask.outputBinding,
        output: outputValue,
        req: req as PayloadRequest,
        runID: run.id,
      })
      await createRemoteDraftPublishApproval({
        req: req as PayloadRequest,
        runID: run.id,
      })
      cmsDraftWriteSucceeded = true
    } catch (error) {
      cmsDraftError = error instanceof Error ? error.message : 'CMS draft write failed.'
      await recordCMSDraftWriteFailure({
        error: cmsDraftError,
        req: req as PayloadRequest,
        runID: run.id,
      })
    }
  }

  const status = cmsDraftError
    ? 'failed'
    : cmsDraftWriteSucceeded
      ? 'needs-approval'
      : getTaskStatusForResponse(response)

  const task = await req.payload.db.updateOne({
    collection: 'agent-plan-tasks',
    data: {
      errorCode: cmsDraftError ? 'workflow-error' : response.status === 'failed' ? 'workflow-error' : undefined,
      errorMessage: cmsDraftError ?? (response.status === 'failed' ? response.content : undefined),
      finishedAt:
        status === 'succeeded' || status === 'failed' ? new Date().toISOString() : undefined,
      latestRun: run.id,
      outputPreview: toOutputText(outputValue),
      outputSummary: asPayloadJSON(
        redactValue(response.data ?? { content: response.content }, Infinity),
      ),
      status,
    },
    where: { and: [{ id: { equals: taskID } }, { status: { not_equals: 'cancelled' } }] },
  })
  if (!task) return existingTask

  const planID = getRelationshipID(run.plan) ?? getRelationshipID((task as unknown as { plan?: unknown }).plan)
  if (planID) await refreshPlanStatus({ planID, req: req as PayloadRequest })

  return task
}
