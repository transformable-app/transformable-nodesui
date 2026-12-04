import { afterEach, describe, expect, it, vi } from 'vitest'

import { prepareDraftChatTurn } from '@/n8n/agents/plans/draftChat'

const etag = `"profile-draft-${'a'.repeat(64)}"`
const baseURL = 'https://profiles.test'
const page = { _status: 'draft', id: 'page-1', publishedAt: '2026-07-07T00:00:00Z', title: 'Original title' }
const task = {
  id: 'task-1',
  latestRun: 'run-1',
  outputBinding: { allowedFields: ['title'], collection: 'pages', operation: 'create', payloadSite: 'profiles' },
  plan: 'plan-1',
  status: 'needs-approval',
}

const setup = ({ auditedID = 'page-1', accessible = true, withMedia = false, withMCP = false } = {}) => {
  const documents = {
    'agent-plan-tasks': accessible ? task : null,
    'agent-plans': { agent: 'agent-1', id: 'plan-1', status: 'waiting' },
    'agent-runs': {
      id: 'run-1',
      planTask: 'task-1',
      remoteDraft: {
        collection: 'pages', documentID: page.id, operation: 'create', payloadSite: 'site-1', status: 'created',
      },
    },
    'payload-sites': {
      allowedCollections: ['pages'],
      apiKey: 'test-key',
      mcpAPIKey: withMCP ? 'draft-mcp-key' : undefined,
      baseURL,
      companionPluginStatus: 'connected',
      enabled: true,
      id: 'site-1',
      readableCollections: ['media'],
      schemaProfile: {
        collections: [{
          draftSupport: true,
          fields: [
            { name: 'title', type: 'text' },
            ...(withMedia ? [{ name: 'image', type: 'upload', relationTo: 'media' }] : []),
            { name: 'roles', type: 'relationship' },
            { name: 'profilePageRevision', type: 'text' },
            { name: 'profilePageVersionIDs', type: 'text', hasMany: true },
          ],
          slug: 'pages',
        }],
      },
      schemaProfileStatus: 'synced',
      writeBackEnabled: true,
    },
  }
  const req = {
    payload: {
      create: vi.fn(),
      find: vi.fn(async () => ({ docs: [{ run: 'run-1', payloadSite: 'site-1', remoteDocumentID: auditedID }] })),
      findByID: vi.fn(async ({ collection }: { collection: keyof typeof documents }) => documents[collection]),
      update: vi.fn(),
    },
    user: { id: 'user-1' },
  }
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetch)
  const prepare = (text = 'Change the title.') => prepareDraftChatTurn({
    agentID: 'agent-1', req: req as never, taskID: task.id, text,
  })
  const read = (tag = etag) =>
    fetch.mockResolvedValueOnce(Response.json(page, { headers: { etag: tag } }))

  return { fetch, prepare, read, req }
}

describe('chat on a generated Profile page', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('makes the audited draft site MCP connection available without putting credentials in the edit prompt', async () => {
    const { prepare, read } = setup({ withMCP: true })
    read()
    const turn = await prepare()
    expect(turn.runtime?.targetSiteMCP).toMatchObject({
      authorization: 'Bearer draft-mcp-key', endpoint: `${baseURL}/api/mcp`, payloadSite: 'site-1',
    })
    expect(turn.data.targetSiteMCP?.payloadSite).toBe('site-1')
    expect(turn.instructions).toContain('Use MCP for reads only')
    expect(turn.instructions).not.toContain('draft-mcp-key')
    expect(JSON.stringify(turn.data)).not.toContain('draft-mcp-key')
  })

  it('includes target-site media in the draft edit prompt and reports a partial lookup', async () => {
    const { fetch, prepare, read } = setup({ withMedia: true })
    read()
      .mockResolvedValueOnce(Response.json({ docs: [{ id: 'asset-1', filename: 'cover.jpg' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))

    const turn = await prepare('Use cover.jpg as the image.')

    expect(fetch).toHaveBeenNthCalledWith(2, expect.stringContaining('/api/media?'), expect.objectContaining({
      headers: expect.objectContaining({ authorization: 'users API-Key test-key' }),
    }))
    expect(turn.data.targetMedia).toEqual([{
      collection: 'media', assets: [{ id: 'asset-1', filename: 'cover.jpg' }], lookupIncomplete: true,
    }])
    expect(turn.instructions).toContain('"id":"asset-1"')
  })

  it('updates the original draft and expires its old publish approval', async () => {
    const { fetch, prepare, read, req } = setup()
    read().mockResolvedValueOnce(Response.json({ doc: { ...page, title: 'New title' } }))
    const turn = await prepare()
    const reply = await turn.save({
      content: 'Revised the title.',
      data: { changes: { title: 'New title' }, reply: 'Revised the title.' },
      status: 'succeeded',
    }, 'chat-run')

    expect(turn.data).toMatchObject({
      document: { title: 'Original title' },
      mode: 'cms-draft-edit',
      remoteCMSSchema: { fields: [{ name: 'title', type: 'text' }] },
    })
    expect(reply).toBe('Draft updated. Revised the title.')
    expect(fetch).toHaveBeenNthCalledWith(1, `${baseURL}/api/pages/page-1?draft=true&depth=0`, expect.anything())
    expect(fetch).toHaveBeenNthCalledWith(2, `${baseURL}/api/pages/page-1?draft=true&depth=0`, expect.objectContaining({
      body: JSON.stringify({ title: 'New title', publishedAt: page.publishedAt, _status: 'draft' }),
      headers: expect.objectContaining({ 'if-match': etag }),
      method: 'PATCH',
    }))
    expect(req.payload.update).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'agent-approvals', data: { status: 'expired' },
    }))
  })

  it('keeps conversational turns and unauthorized fields away from the write API', async () => {
    const { fetch, prepare, read } = setup()
    read()
    const turn = await prepare()
    await expect(turn.save({ content: 'The title is “Original title”.', status: 'succeeded' }, 'chat-run'))
      .resolves.toBe('The title is “Original title”.')
    await expect(turn.save({
      content: '', data: { changes: { _status: 'published', roles: [] } }, status: 'succeeded',
    }, 'chat-run')).rejects.toMatchObject({ status: 400 })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('rejects a stale revision without invalidating approval or retrying the write', async () => {
    const { fetch, prepare, read, req } = setup()
    read().mockResolvedValueOnce(new Response(null, { status: 412 }))
    const turn = await prepare()
    await expect(turn.save({
      content: '', data: { changes: { title: 'Stale edit' } }, status: 'succeeded',
    }, 'chat-run')).rejects.toMatchObject({ status: 412, message: expect.stringContaining('Try again') })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(req.payload.update).not.toHaveBeenCalled()
  })

  it('requires a Profile revision tag for edits', async () => {
    const { prepare, read } = setup()
    read('"ordinary-http-etag"')
    await expect(prepare()).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('supports conditional page saves'),
    })
  })

  it('reports a concurrent change while reading a Profile draft', async () => {
    const { fetch, prepare } = setup()
    fetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
    await expect(prepare()).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('Try again with the latest version'),
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([{ accessible: false }, { auditedID: 'different-page' }])(
    'requires the authorized task and its matching remote creation receipt (%o)',
    async (options) => {
      const { fetch, prepare, req } = setup(options)
      await expect(prepare()).rejects.toThrow()
      expect(fetch).not.toHaveBeenCalled()
      expect(req.payload.findByID).toHaveBeenCalledWith(expect.objectContaining({
        collection: 'agent-plan-tasks', overrideAccess: false, user: req.user,
      }))
    },
  )
})
