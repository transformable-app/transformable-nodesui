import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentPlanCollectionEndpoints } from '@/n8n/agents/plans/endpoints'
import { createRemoteDraftPublishApproval } from '@/n8n/agents/plans/remoteDraftApproval'
import { runPlanLoop } from '@/n8n/agents/plans/runPlanLoop'

vi.mock('@/n8n/agents/plans/remoteDraftApproval', () => ({
  createRemoteDraftPublishApproval: vi.fn(),
}))

vi.mock('@/n8n/agents/plans/runPlanLoop', () => ({
  runPlanLoop: vi.fn(),
}))

const mockedCreateRemoteDraftPublishApproval = vi.mocked(createRemoteDraftPublishApproval)
const mockedRunPlanLoop = vi.mocked(runPlanLoop)

const getEndpoint = (path: string) => {
  const endpoint = agentPlanCollectionEndpoints.find((candidate) => candidate.path === path)
  if (!endpoint) throw new Error(`Endpoint ${path} not found.`)
  return endpoint
}

describe('agent plan endpoints', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedCreateRemoteDraftPublishApproval.mockResolvedValue({ id: 'approval-1' } as never)
    mockedRunPlanLoop.mockResolvedValue({ dispatched: 1, planID: 'plan-1' } as never)
  })

  it.each([true, false])('only resumes when this request claims the approval (claimed: %s)', async (claimed) => {
    const updateOne = vi.fn(async () => claimed ? { id: 'task-doc-1', status: 'pending' } : null)
    const req = {
      payload: {
        db: { updateOne },
        find: vi.fn(async () => ({ docs: [] })),
        findByID: vi.fn(async ({ collection }: { collection: string }) => {
          if (collection === 'agent-plans') return { id: 'plan-1', status: 'waiting' }
          if (collection === 'agent-plan-tasks') {
            return {
              id: 'task-doc-1',
              plan: 'plan-1',
              status: 'needs-approval',
              taskID: 'draft',
            }
          }
          throw new Error('not found')
        }),
        update: vi.fn(async (args: Record<string, unknown>) => ({
          id: args.id,
          ...(args.data as object),
        })),
      },
      routeParams: { id: 'plan-1', taskID: 'draft' },
      user: { id: 'user-1' },
    }

    const response = await getEndpoint('/:id/tasks/:taskID/approve').handler(req as never)
    const body = await response.json()

    expect(response.status).toBe(claimed ? 200 : 409)
    expect(updateOne).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'agent-plan-tasks',
        data: expect.objectContaining({ status: 'pending' }),
        where: {
          and: [{ id: { equals: 'task-doc-1' } }, { status: { equals: 'needs-approval' } }],
        },
      }),
    )
    if (claimed) {
      expect(body.ok).toBe(true)
      expect(mockedRunPlanLoop).toHaveBeenCalledWith({ planID: 'plan-1', req })
    } else {
      expect(mockedRunPlanLoop).not.toHaveBeenCalled()
    }
  })

  it('creates a Payload approval for an already-created remote draft without rerunning the agent', async () => {
    const req = {
      payload: {
        find: vi.fn(async () => ({ docs: [] })),
        findByID: vi.fn(async ({ collection }: { collection: string }) => {
          if (collection === 'agent-plans') return { id: 'plan-1', status: 'waiting' }
          if (collection === 'agent-plan-tasks') {
            return {
              id: 'task-doc-1',
              latestRun: 'run-1',
              plan: 'plan-1',
              status: 'needs-approval',
              taskID: 'draft',
            }
          }
          if (collection === 'agent-runs') {
            return {
              id: 'run-1',
              remoteDraft: {
                collection: 'pages',
                documentID: 'remote-1',
                payloadSite: 'site-1',
                status: 'created',
              },
            }
          }
          throw new Error('not found')
        }),
        update: vi.fn(async (args: Record<string, unknown>) => ({
          id: args.id,
          ...(args.data as object),
        })),
      },
      routeParams: { id: 'plan-1', taskID: 'draft' },
      user: { id: 'user-1' },
    }

    const response = await getEndpoint('/:id/tasks/:taskID/approve').handler(req as never)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(body.approval).toEqual({ id: 'approval-1' })
    expect(mockedCreateRemoteDraftPublishApproval).toHaveBeenCalledWith({
      req, reviewCurrentDraft: true, runID: 'run-1',
    })
    expect(req.payload.update).not.toHaveBeenCalled()
    expect(mockedRunPlanLoop).not.toHaveBeenCalled()
  })

  it('includes pending Payload approvals with plan tasks', async () => {
    const req = {
      payload: {
        find: vi.fn(async ({ collection }: { collection: string }) => {
          if (collection === 'agent-plan-tasks') {
            return {
              docs: [
                {
                  id: 'task-doc-1',
                  latestRun: 'run-1',
                  status: 'waiting',
                  taskID: 'draft',
                  title: 'Draft',
                },
              ],
              totalDocs: 1,
            }
          }
          if (collection === 'agent-approvals') {
            return {
              docs: [
                {
                  expiresAt: '2026-07-07T00:00:00.000Z',
                  id: 'approval-1',
                  prompt: 'Review generated draft?',
                  run: 'run-1',
                  title: 'Draft approval',
                },
              ],
            }
          }
          return { docs: [] }
        }),
        findByID: vi.fn(async () => ({ id: 'plan-1', status: 'waiting' })),
      },
      routeParams: { id: 'plan-1' },
      user: { id: 'user-1' },
    }

    const response = await getEndpoint('/:id/tasks').handler(req as never)
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.planStatus).toBe('waiting')
    expect(body.docs[0].pendingApproval).toEqual({
      expiresAt: '2026-07-07T00:00:00.000Z',
      id: 'approval-1',
      prompt: 'Review generated draft?',
      title: 'Draft approval',
    })
  })

  it('unlocks chat only for a confirmed page create while publishing is pending', async () => {
    const draft = {
      collection: 'pages', documentID: 'page-1', operation: 'create', payloadSite: 'site-1', status: 'created',
    }
    const req = {
      payload: {
        find: vi.fn(async ({ collection }: { collection: string }) => {
          if (collection === 'agent-plan-tasks') {
            return {
              docs: ['run-1', 'run-2'].map((id) => ({
                id: `task-${id}`,
                latestRun: { id, planTask: `task-${id}`, remoteDraft: draft },
                status: 'needs-approval',
              })),
            }
          }
          return { docs: collection === 'remote-draft-audits'
            ? [{ payloadSite: 'site-1', remoteDocumentID: 'page-1', run: 'run-1' }]
            : [] }
        }),
        findByID: vi.fn(async () => ({ agent: 'agent-1', id: 'plan-1', status: 'waiting' })),
      },
      routeParams: { id: 'plan-1' },
      user: { id: 'user-1' },
    }

    const response = await getEndpoint('/:id/tasks').handler(req as never)
    const body = await response.json()

    expect(body.docs[0]).toMatchObject({
      draftChat: { agentID: 'agent-1', siteID: 'site-1', state: 'editable' },
      latestRun: 'run-1',
    })
    expect(body.docs[1]).not.toHaveProperty('draftChat')
  })
})
