// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentPlanClient } from '@/blocks/AgentPlan/Component.client'

vi.mock('@/blocks/AgentChat/Component.client', () => ({ AgentChatClient: () => null }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Agent Plan block', () => {
  it('shows the persisted plan status as a CMS draft moves from approval to published', async () => {
    const draftChat = { agentID: 'agent-1', documentID: 'page-1', siteID: 'site-1' }
    const waitingTask = {
      draftChat: { ...draftChat, state: 'editable' },
      id: 'task-1',
      pendingApproval: { id: 'approval-1', title: 'Publish draft' },
      status: 'needs-approval',
      title: 'Draft content',
    }
    const publishedTask = {
      draftChat: { ...draftChat, state: 'published' },
      id: waitingTask.id,
      status: 'succeeded',
      title: waitingTask.title,
    }
    let published = false
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/agent-plans/start') {
        return Response.json({ plan: { id: 'plan-1', status: 'queued' }, tasks: [] })
      }
      if (url === '/api/agent-plans/plan-1/tasks') {
        return Response.json(
          published
            ? { docs: [publishedTask], planStatus: 'succeeded' }
            : { docs: [waitingTask], planStatus: 'waiting' },
        )
      }
      if (url === '/api/agent-approvals/approval-1/resolve') {
        published = true
        return Response.json({ ok: true })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(createElement(AgentPlanClient, {
      agents: [{ id: 'agent-1', name: 'Test Agent', slug: 'test-agent' }],
      payloadSites: [{
        allowedCollections: ['pages'],
        baseURL: 'https://example.com',
        id: 'site-1',
        name: 'Profiles',
        slug: 'profiles',
      }],
      userID: 'user-1',
    }))

    fireEvent.click(screen.getByRole('button', { name: 'Start plan' }))
    const waitingStatus = await screen.findByText('waiting')
    const badge = waitingStatus.closest('[role="status"]') as HTMLElement
    expect(badge.textContent).toBe('Status waiting')

    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    await within(badge).findByText('succeeded')
    expect(screen.getByText('Page published')).toBeDefined()
    expect(screen.getByRole('button', { name: 'New plan' })).toBeDefined()
    for (const name of ['Pause', 'Resume', 'Cancel']) {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true)
    }
  })
})
