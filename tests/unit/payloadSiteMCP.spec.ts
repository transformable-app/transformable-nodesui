import { describe, expect, it, vi } from 'vitest'

import { PayloadSites } from '@/collections/PayloadSites'
import { getAgentTargetSiteMCP, getTargetSiteMCP } from '@/payloadSites/mcp'
import { buildChatTriggerBody } from '@/n8n/agents/chatTriggerAdapter'
import { buildWebhookBody } from '@/n8n/agents/webhookAdapter'
import { toPreview } from '@/n8n/agents/redact'

const user = { id: 'user-1', roles: ['role-1'], roleNames: ['User'] }
const site = {
  id: 'site-1', name: 'Profiles', enabled: true, baseURL: 'https://profiles.test',
  mcpAPIKey: ' first-mcp-key ', allowedRoles: ['role-1'],
}

describe('target-site MCP credentials', () => {
  it('keeps sites without MCP credentials optional and disabled sites unavailable', () => {
    expect(getTargetSiteMCP({ ...site, mcpAPIKey: '' } as never, user as never)).toBeUndefined()
    expect(getTargetSiteMCP({ ...site, enabled: false } as never, user as never)).toBeUndefined()
  })

  it('isolates site credentials from model context and redacts runtime previews for both transports', () => {
    const first = getTargetSiteMCP(site as never, user as never)!
    const second = getTargetSiteMCP({ ...site, id: 'site-2', mcpAPIKey: 'second-mcp-key', baseURL: 'https://second.test' } as never, user as never)!
    expect(first.context.endpoint).toBe('https://profiles.test/api/mcp')
    expect(second.runtime.targetSiteMCP).toMatchObject({
      authorization: 'Bearer second-mcp-key', endpoint: 'https://second.test/api/mcp', payloadSite: 'site-2',
    })
    const invocation = {
      actor: { id: user.id, roles: [] }, requestID: 'request-1', sessionID: 'session-1',
      input: { data: { targetSiteMCP: first.context }, text: 'Find an existing page.' },
      runtime: first.runtime,
    }
    expect(JSON.stringify(invocation.input)).not.toContain('first-mcp-key')
    expect(buildWebhookBody(invocation).runtime?.targetSiteMCP.authorization).toBe('Bearer first-mcp-key')
    expect(buildChatTriggerBody(invocation).metadata.runtime?.targetSiteMCP.authorization).toBe('Bearer first-mcp-key')
    expect(toPreview(invocation)).not.toContain('first-mcp-key')
  })

  it('enforces site roles and allows administrators', () => {
    expect(() => getTargetSiteMCP(site as never, { ...user, roles: ['other-role'] } as never)).toThrow('cannot use MCP')
    expect(getTargetSiteMCP(site as never, { ...user, roles: [], roleNames: ['Admin'] } as never)).toBeDefined()
  })

  it('rejects cross-origin endpoints and invalid bearer keys before dispatch', () => {
    expect(() => getTargetSiteMCP({ ...site, mcpEndpoint: '//other.test/api/mcp' } as never, user as never)).toThrow('target Payload site origin')
    expect(() => getTargetSiteMCP({ ...site, mcpAPIKey: 'key\r\nInjected: value' } as never, user as never)).toThrow('MCP API key is invalid')
  })

  it('resolves the server-saved site binding using the current request', async () => {
    const req = { user, payload: { findByID: vi.fn(async () => site) } }
    const result = await getAgentTargetSiteMCP({ outputBinding: { payloadSite: 'site-1' } }, req as never)
    expect(req.payload.findByID).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'payload-sites', id: 'site-1', req,
    }))
    expect(result?.runtime.targetSiteMCP.authorization).toBe('Bearer first-mcp-key')
    await getAgentTargetSiteMCP({}, req as never)
    expect(req.payload.findByID).toHaveBeenCalledTimes(1)
  })

  it('encrypts the optional MCP key and limits its field to administrators', async () => {
    const field = PayloadSites.fields.find((field) => 'name' in field && field.name === 'mcpAPIKey')
    if (!field || field.type !== 'text') throw new Error('Missing MCP key field')
    const encrypt = vi.fn((value: string) => `encrypted:${value}`)
    const decrypt = vi.fn((value: string) => value.replace('encrypted:', ''))
    const req = { payload: { encrypt, decrypt }, user: { roleNames: ['Admin'] } }
    expect(await field.hooks?.beforeChange?.[0]?.({ req, value: ' key ' } as never)).toBe('encrypted:key')
    expect(await field.hooks?.afterRead?.[0]?.({ req, value: 'encrypted:key' } as never)).toBe('key')
    expect(await field.access?.read?.({ req } as never)).toBe(true)
    expect(await field.access?.read?.({ req: { user } } as never)).toBe(false)
    expect(await field.access?.update?.({ req: { user } } as never)).toBe(false)
  })
})
