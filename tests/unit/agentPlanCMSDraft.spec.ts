import { afterEach, describe, expect, it, vi } from 'vitest'

import { invokeN8nAgent } from '@/n8n/agents/adapters'
import { failPlanTask, finalizePlanTask } from '@/n8n/agents/plans/finalizeTask'
import { runPlanLoop } from '@/n8n/agents/plans/runPlanLoop'

vi.mock('@/n8n/agents/adapters', () => ({ invokeN8nAgent: vi.fn() }))
vi.mock('@/n8n/agents/invocationSecret', () => ({ getAgentInvocationSecret: vi.fn() }))
vi.mock('@/n8n/agents/plans/finalizeTask', () => ({
  failPlanTask: vi.fn(),
  finalizePlanTask: vi.fn(),
  refreshPlanStatus: vi.fn(),
}))

const binding = { allowedBlocks: ['content'], collection: 'pages', operation: 'create', payloadSite: 'remote' }

const setup = (connected: boolean, outputType = 'cms-draft', instructions = 'Add a content block') => {
  vi.clearAllMocks()
  const task = {
    expectedOutput: { type: outputType },
    id: 'task-1',
    instructions,
    status: 'pending',
    taskID: 'draft',
  }
  const plan = {
    agent: 'agent-1',
    id: 'plan-1',
    mode: 'dependency',
    objective: 'Draft a landing page',
    session: 'session-1',
  }
  const agent = {
    enabled: true,
    endpointPath: '/webhook/draft',
    id: 'agent-1',
    outputBinding: binding,
    server: { baseURL: 'https://n8n.example.com' },
    timeoutMS: 30_000,
  }
  const site = {
    allowedCollections: ['pages'],
    companionPluginStatus: connected ? 'connected' : 'failed',
    enabled: true,
    schemaProfile: {
      collections: [{
        blocks: [{ slug: 'content', fields: [{ name: 'body' }] }, { slug: 'hero' }],
        draftSupport: true,
        fields: [{ name: 'layout', type: 'blocks' }],
        slug: 'pages',
      }],
    },
    schemaProfileStatus: 'synced',
    writeBackEnabled: true,
  }
  const update = vi.fn(async ({ id }: { id: string }) => ({ id }))
  const req = {
    payload: {
      db: { updateOne: vi.fn(async () => ({ id: 'claim' })) },
      create: vi.fn(async () => ({ id: 'run-1' })),
      find: vi.fn(async () => ({ docs: [task] })),
      findByID: vi.fn(async ({ collection }: { collection: string }) => {
        if (collection === 'agent-plans') return plan
        if (collection === 'agents') return agent
        return site
      }),
      update,
    },
    user: { id: 'user-1', roleNames: ['Admin'] },
  }
  return { agent, req, site, update }
}

describe('CMS draft plan dispatch', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('sends the saved target, output contract and allowed block schema to the workflow', async () => {
    const { req, update } = setup(true)
    const response = { content: 'Draft generated', status: 'succeeded' } as const
    vi.mocked(invokeN8nAgent).mockResolvedValue(response)

    await runPlanLoop({ planID: 'plan-1', req: req as never })

    expect(req.payload.findByID).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'agents',
      depth: 2,
      id: 'agent-1',
      overrideAccess: false,
      user: req.user,
    }))
    expect(invokeN8nAgent).toHaveBeenCalledWith(expect.objectContaining({
      agent: expect.objectContaining({ endpointPath: '/webhook/draft', timeoutMS: 180_000 }),
      server: { baseURL: 'https://n8n.example.com' },
    }))
    const invocation = vi.mocked(invokeN8nAgent).mock.calls[0]?.[0].invocation
    expect(invocation?.input.text).toContain('"payloadSite": "remote"')
    expect(invocation?.input.text).toContain('blockType')
    expect(invocation?.input.text).toContain('companion plugin')
    expect(invocation?.input.data).toMatchObject({
      outputBinding: binding,
      remoteCMSSchema: { blocks: [{ slug: 'content', fields: [{ name: 'body' }] }] },
    })
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'agent-plan-tasks',
      data: { outputBinding: expect.objectContaining(binding) },
      id: 'task-1',
    }))
    expect(finalizePlanTask).toHaveBeenCalledWith(expect.objectContaining({ response, taskID: 'task-1' }))
  })

  it('gets named target media outside the recent list and sends only reusable asset metadata', async () => {
    const { req, site } = setup(true, 'cms-draft', 'Use "launch photo.jpg" in the content block.')
    Object.assign(site, { apiKey: 'test-key', baseURL: 'https://profiles.test', readableCollections: ['media'] })
    Object.assign(site.schemaProfile.collections[0].blocks[0], {
      fields: [{ name: 'image', type: 'upload', relationTo: ['media', 'private-media'] }],
    })
    const fetch = vi.fn(async (url: string) => {
      const query = new URL(url).searchParams
      return Response.json({ docs: query.get('where[or][0][filename][equals]') === 'launch photo.jpg'
        ? [{ id: 'asset-1', filename: 'launch photo.jpg', alt: 'Product launch', privateField: 'ignored' }]
        : [{ id: 'asset-2', filename: 'recent.jpg' }] })
    })
    vi.stubGlobal('fetch', fetch)
    vi.mocked(invokeN8nAgent).mockResolvedValue({ content: 'Draft generated', status: 'succeeded' })

    await runPlanLoop({ planID: 'plan-1', req: req as never })

    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [url] of fetch.mock.calls) expect(new URL(url).pathname).toBe('/api/media')
    const invocation = vi.mocked(invokeN8nAgent).mock.calls[0]?.[0].invocation
    expect(invocation?.input.data?.targetMedia).toEqual([{
      collection: 'media',
      assets: [
        { id: 'asset-1', filename: 'launch photo.jpg', alt: 'Product launch' },
        { id: 'asset-2', filename: 'recent.jpg' },
      ],
    }])
    expect(invocation?.input.text).toContain('"id":"asset-1"')
    expect(invocation?.input.text).not.toContain('test-key')
  })

  it('provides the selected site MCP connection for generation and retries without exposing the key in prompts or previews', async () => {
    const { req, site, update } = setup(true)
    Object.assign(site, { id: 'site-1', name: 'Profiles', baseURL: 'https://profiles.test', mcpAPIKey: 'private-mcp-key' })
    vi.mocked(invokeN8nAgent).mockResolvedValue({ content: 'Draft generated', status: 'succeeded' })

    await runPlanLoop({ planID: 'plan-1', req: req as never })
    const [{ retryCMSDraft }] = vi.mocked(finalizePlanTask).mock.calls[0]!
    await retryCMSDraft?.({ attempt: 2, error: 'Invalid title', previousOutput: {} })

    expect(invokeN8nAgent).toHaveBeenCalledTimes(2)
    for (const [{ invocation }] of vi.mocked(invokeN8nAgent).mock.calls) {
      expect(invocation.runtime?.targetSiteMCP).toMatchObject({
        endpoint: 'https://profiles.test/api/mcp', authorization: 'Bearer private-mcp-key', payloadSite: 'site-1',
      })
      expect(invocation.input.text).toContain('Use MCP for reads only')
      expect(invocation.input.data?.targetSiteMCP).toMatchObject({ available: true, payloadSite: 'site-1' })
      expect(JSON.stringify(invocation.input)).not.toContain('private-mcp-key')
    }
    expect(JSON.stringify(update.mock.calls)).not.toContain('private-mcp-key')
    expect(JSON.stringify(req.payload.create.mock.calls)).not.toContain('private-mcp-key')
  })

  it('gives CMS draft corrections the same timeout as the first attempt', async () => {
    const { req } = setup(true)
    vi.mocked(invokeN8nAgent).mockResolvedValue({ content: 'Draft generated', status: 'succeeded' })

    await runPlanLoop({ planID: 'plan-1', req: req as never })
    const [{ retryCMSDraft }] = vi.mocked(finalizePlanTask).mock.calls[0]!
    expect(retryCMSDraft).toBeDefined()
    await retryCMSDraft?.({ attempt: 2, error: 'Invalid draft', previousOutput: {} })

    expect(invokeN8nAgent).toHaveBeenCalledTimes(2)
    expect(invokeN8nAgent).toHaveBeenNthCalledWith(2, expect.objectContaining({
      agent: expect.objectContaining({ timeoutMS: 180_000 }),
    }))
  })

  it('uses the saved agent timeout for other plan tasks', async () => {
    const { agent, req } = setup(true, 'text')
    vi.mocked(invokeN8nAgent).mockResolvedValue({ content: 'Summary generated', status: 'succeeded' })

    await runPlanLoop({ planID: 'plan-1', req: req as never })

    expect(invokeN8nAgent).toHaveBeenCalledWith(expect.objectContaining({ agent }))
  })

  it('reports a disconnected companion plugin before invoking the workflow', async () => {
    const { req } = setup(false)
    await runPlanLoop({ planID: 'plan-1', req: req as never })

    expect(invokeN8nAgent).not.toHaveBeenCalled()
    expect(failPlanTask).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'input-validation',
      errorMessage: expect.stringContaining('companion plugin'),
    }))
  })
})
