// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentPlanClient } from '@/blocks/AgentPlan/Component.client'
import { validateAgentPlanInput } from '@/n8n/agents/plans/validatePlan'

vi.mock('@/blocks/AgentChat/Component.client', () => ({ AgentChatClient: () => null }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Agent Plan block', () => {
  it.each([true, false])('starts draft creation and publishes in one click (pending approval: %s)', async (hasPendingApproval) => {
    const draftChat = { agentID: 'agent-1', documentID: 'page-1', siteID: 'site-1' }
    const waitingTask = {
      draftChat: { ...draftChat, state: 'editable' },
      id: 'task-1',
      pendingApproval: hasPendingApproval ? { id: 'approval-1', title: 'Publish draft' } : undefined,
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
    const fetchMock = vi.fn<typeof fetch>(async (url) => {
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
      if (url === '/api/agent-plans/plan-1/tasks/task-1/approve') {
        return Response.json({ approval: { id: 'approval-2' } })
      }
      if (url === `/api/agent-approvals/${hasPendingApproval ? 'approval-1' : 'approval-2'}/resolve`) {
        published = true
        return Response.json({ approval: { status: 'approved' } })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(createElement(AgentPlanClient, {
      agents: [{ id: 'agent-1', name: 'Test Agent', slug: 'test-agent' }],
      payloadSites: [{
        allowedCollections: ['pages'],
        baseURL: 'https://profiles.formable.app',
        id: 'site-1',
        name: 'Profiles',
        slug: 'profiles',
      }, {
        adminURL: 'https://cms.example.com/editor/',
        allowedCollections: ['pages'],
        baseURL: 'https://example.com',
        id: 'site-2',
        name: 'Other site',
        slug: 'other-site',
      }],
      userID: 'user-1',
    }))

    const profilesMediaURL = 'https://profiles.formable.app/admin/collections/media?depth=1&limit=100'
    const mediaLink = () => screen.getByRole<HTMLAnchorElement>('link', { name: 'Open media manager' })
    const siteSelect = screen.getByLabelText('Payload Site')
    expect(mediaLink().href).toBe(profilesMediaURL)
    fireEvent.change(siteSelect, { target: { value: 'other-site' } })
    expect(mediaLink().href).toBe('https://cms.example.com/editor/collections/media?depth=1&limit=100')
    fireEvent.change(siteSelect, { target: { value: 'profiles' } })

    fireEvent.change(screen.getByLabelText('Task instructions'), { target: { value: 'Draft a landing page.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Start plan' }))
    const waitingStatus = await screen.findByText('waiting')
    const startRequest = fetchMock.mock.calls.find(([url]) => url === '/api/agent-plans/start')?.[1]
    expect(validateAgentPlanInput(JSON.parse(String(startRequest?.body)))).toMatchObject({
      ok: true,
      plan: {
        outputBinding: { operation: 'create' },
        tasks: [{ requiresApproval: false }],
      },
    })
    const badge = waitingStatus.closest('[role="status"]') as HTMLElement
    expect(badge.textContent).toBe('Status waiting')
    expect(screen.queryByRole('button', { name: 'Approve draft creation' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Request publish approval' })).toBeNull()
    expect(screen.getAllByRole<HTMLAnchorElement>('link', { name: 'Open media manager' }).map(({ href }) => href))
      .toEqual([profilesMediaURL, profilesMediaURL])

    fireEvent.click(screen.getByRole('button', { name: 'Publish' }))

    await within(badge).findByText('succeeded')
    const publishCalls = fetchMock.mock.calls
      .filter(([url]) => typeof url === 'string' && /\/(approve|resolve)$/.test(url))
    expect(publishCalls.map(([url]) => url)).toEqual(hasPendingApproval
      ? ['/api/agent-approvals/approval-1/resolve']
      : ['/api/agent-plans/plan-1/tasks/task-1/approve', '/api/agent-approvals/approval-2/resolve'])
    expect(publishCalls.at(-1)?.[1]).toMatchObject({ body: JSON.stringify({ approved: true }), method: 'POST' })
    expect(screen.getByText('Page published')).toBeDefined()
    expect(screen.getByRole('button', { name: 'New plan' })).toBeDefined()
    for (const name of ['Pause', 'Resume', 'Cancel']) {
      expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled).toBe(true)
    }
  })
})
