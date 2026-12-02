import { APIError } from 'payload'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentApprovalCollectionEndpoints } from '@/endpoints/agents'
import { resolveAgentApproval } from '@/n8n/agents/invokeAgent'
import { publishDraftDocument } from '@/payloadSites/client'
import { getResponseError } from '@/utilities/getResponseError'

vi.mock('@/n8n/agents/invokeAgent', () => ({ resolveAgentApproval: vi.fn() }))

describe('approval error reporting', () => {
  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  const publish = () => publishDraftDocument({
    collection: 'pages',
    id: 'page-1',
    site: { apiKey: 'test-key', baseURL: 'https://target.test' },
  })

  it('preserves publish validation field paths through the approval endpoint and UI parser', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      errors: [{ data: { errors: [{ path: 'hero.media' }, { path: 'meta.title' }] } }],
    }, { status: 400 })))
    vi.mocked(resolveAgentApproval).mockImplementation(publish as never)

    const response = await agentApprovalCollectionEndpoints[0]!.handler({
      json: async () => ({ approved: true }),
      routeParams: { id: 'approval-1' },
      user: { id: 'user-1' },
    } as never)

    expect(response.status).toBe(400)
    expect(getResponseError(await response.json(), 'fallback')).toContain('Invalid fields: hero.media, meta.title.')
  })

  it('reports the original publish 500 status without exposing the upstream body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('private server exception', { status: 500 })))
    vi.mocked(resolveAgentApproval).mockImplementation(publish as never)

    const response = await agentApprovalCollectionEndpoints[0]!.handler({
      json: async () => ({ approved: true }),
      routeParams: { id: 'approval-1' },
      user: { id: 'user-1' },
    } as never)

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({
      error: 'Payload site draft publish failed with 500. Check the target Payload server logs for the failed request.',
    })
  })

  it('leaves private Payload errors to the framework handler', async () => {
    const error = new APIError('private exception', 500)
    vi.mocked(resolveAgentApproval).mockRejectedValue(error)
    await expect(agentApprovalCollectionEndpoints[0]!.handler({
      json: async () => ({ approved: true }),
      routeParams: { id: 'approval-1' },
      user: { id: 'user-1' },
    } as never)).rejects.toBe(error)
  })

  it.each([
    [{ error: 'Approval expired.' }, 'Approval expired.'],
    [{ errors: [{ message: 'Forbidden' }] }, 'Forbidden'],
    [{ errors: [null, {}, { message: 'Not found' }] }, 'Not found'],
    [null, 'fallback'],
    [{ errors: [] }, 'fallback'],
  ])('reads custom and standard Payload responses: %j', (body, expected) => {
    expect(getResponseError(body, 'fallback')).toBe(expected)
  })
})
