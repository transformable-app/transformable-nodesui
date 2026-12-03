import { APIError } from 'payload'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { PayloadSite } from '@/payload-types'
import {
  findRemoteDocumentID,
  getPayloadSiteAPIUser,
  readDraftDocument,
  uploadMediaDocument,
  writeDraftDocument,
} from '@/payloadSites/client'
import { readFile } from 'fs/promises'

import { writeCMSDraftFromTaskOutput } from '@/n8n/agents/plans/cmsDraftWriter'

vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
}))

vi.mock('@/payloadSites/client', () => ({
  findRemoteDocumentID: vi.fn(),
  getPayloadSiteAPIUser: vi.fn(),
  readDraftDocument: vi.fn(),
  uploadMediaDocument: vi.fn(),
  writeDraftDocument: vi.fn(),
}))

const mockedFindRemoteDocumentID = vi.mocked(findRemoteDocumentID)
const mockedGetPayloadSiteAPIUser = vi.mocked(getPayloadSiteAPIUser)
const mockedReadDraftDocument = vi.mocked(readDraftDocument)
const mockedUploadMediaDocument = vi.mocked(uploadMediaDocument)
const mockedWriteDraftDocument = vi.mocked(writeDraftDocument)
const mockedReadFile = vi.mocked(readFile)

const makeSite = (overrides: Partial<PayloadSite> = {}): PayloadSite =>
  ({
    id: 'site-1',
    adminURL: 'https://target.test/admin',
    allowedCollections: ['pages', 'media'],
    apiKeyAuthCollection: 'users',
    apiKeySecretReference: 'secret-ref',
    baseURL: 'https://target.test',
    companionPluginStatus: 'connected',
    enabled: true,
    fieldAllowlists: [
      {
        collection: 'pages',
        paths: [
          'title',
          'category',
          'hero',
          'hero.image',
          'layout',
          'layout.*',
          'layout.*.blockType',
          'layout.*.heading',
        ],
      },
    ],
    schemaProfile: {
      collections: [
        {
          blocks: [{ slug: 'content' }],
          fields: [],
          slug: 'pages',
        },
      ],
      plugin: { name: 'nodesui-companion', version: '0.1.0' },
      urlTemplates: {
        admin: '/admin/collections/{collection}/{id}?version={versionID}',
        preview: '/preview/{collection}/{id}?locale={locale}&tenant={tenant}',
      },
    },
    schemaProfileStatus: 'synced',
    slug: 'primary',
    writeBackEnabled: true,
    ...overrides,
  }) as PayloadSite

const makeReq = (site: PayloadSite) => {
  const updates: Array<Record<string, unknown>> = []
  return {
    payload: {
      find: vi.fn(async () => ({ docs: [site] })),
      findByID: vi.fn(async ({ collection }: { collection: string }) => {
        if (collection === 'payload-sites') return site
        if (collection === 'agent-artifacts') {
          return {
            id: 'artifact-1',
            kind: 'media',
            media: {
              id: 'media-local-1',
              filename: 'local-hero.png',
              filesize: 5,
              mimeType: 'image/png',
            },
          }
        }
        throw new Error('not found')
      }),
      update: vi.fn(async (args: Record<string, unknown>) => {
        updates.push(args)
        return args.data
      }),
      create: vi.fn(async (args: Record<string, unknown>) => args.data),
    },
    updates,
  }
}

const output = (overrides: Record<string, unknown> = {}) => ({
  document: {
    layout: [{ blockType: 'content', heading: 'Draft heading' }],
    title: 'Draft page',
  },
  target: {
    collection: 'pages',
    locale: 'en',
    operation: 'create',
    payloadSite: 'primary',
    tenant: 'default',
  },
  ...overrides,
})

const outputBinding = {
  allowedBlocks: ['content'],
  allowedFields: [
    'title',
    'category',
    'hero',
    'hero.image',
    'layout',
    'layout.*',
    'layout.*.blockType',
    'layout.*.heading',
  ],
  collection: 'pages',
  payloadSite: 'primary',
}

const targetOnlyOutputBinding = {
  collection: 'pages',
  payloadSite: 'primary',
}

const slugSchema = {
  collections: [{
    slug: 'pages',
    fields: [
      { name: 'generateSlug', type: 'checkbox' },
      { name: 'slug', type: 'text', required: true },
      { name: 'title', type: 'text' },
    ],
  }],
}

const profilesSite = () => makeSite({
  fieldAllowlists: [],
  schemaProfile: {
    collections: [{
      slug: 'pages',
      fields: [{
        name: 'hero',
        type: 'group',
        fields: [{ name: 'media', relationTo: 'media', required: true, type: 'upload' }],
      }],
    }],
  },
  slug: 'profiles',
})

describe('cms-draft remote writer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
    mockedGetPayloadSiteAPIUser.mockResolvedValue(undefined)
    mockedWriteDraftDocument.mockResolvedValue({
      id: 'remote-doc-1',
      version: { id: 'version-1' },
    })
    mockedReadDraftDocument.mockResolvedValue({
      document: { _status: 'draft', id: 'remote-doc-1' },
      etag: null,
    })
    mockedUploadMediaDocument.mockResolvedValue({
      id: 'media-1',
      mimeType: 'image/png',
      response: { id: 'media-1' },
    })
    mockedFindRemoteDocumentID.mockResolvedValue('category-1')
    mockedReadFile.mockResolvedValue(Buffer.from('image'))
  })

  it.each([
    { name: 'generates the missing slug on create', document: { generateSlug: true }, expectedSlug: 'latest-self-hosting-apps' },
    { name: 'keeps an explicit slug', document: { slug: 'custom-slug' }, expectedSlug: 'custom-slug' },
    { name: 'honors an explicit opt-out', document: { generateSlug: false } },
    { name: 'honors the binding allowlist', allowedFields: ['title'] },
    { name: 'honors the site allowlist', siteAllowedFields: ['title'] },
    { name: 'omits the slug on update', operation: 'update' },
  ])('$name', async ({ document, expectedSlug, operation, allowedFields, siteAllowedFields }) => {
    const site = makeSite({
      fieldAllowlists: siteAllowedFields ? [{ collection: 'pages', paths: siteAllowedFields }] : [],
      schemaProfile: slugSchema,
    })
    const draftDocument = { title: 'Latest Self-Hosting Apps', ...document }
    await writeCMSDraftFromTaskOutput({
      output: output({
        document: draftDocument,
        target: {
          ...output().target,
          ...(operation === 'update' ? { operation, id: 'remote-doc-1' } : {}),
        },
      }),
      outputBinding: { ...targetOnlyOutputBinding, allowedFields },
      req: makeReq(site) as never,
      runID: 'run-1',
    })

    expect(mockedWriteDraftDocument.mock.calls[0][0].data).toEqual({
      ...draftDocument,
      ...(expectedSlug ? { slug: expectedSlug } : {}),
    })
  })

  it('rejects an unwrapped Lexical root inside a block before posting the draft', async () => {
    const req = makeReq(makeSite({
      fieldAllowlists: [],
      schemaProfile: {
        collections: [{
          slug: 'pages',
          fields: [{ name: 'layout', type: 'blocks' }],
          blocks: [{
            slug: 'content',
            fields: [{
              name: 'columns',
              type: 'array',
              fields: [{ name: 'richText', type: 'richText' }],
            }],
          }],
        }],
      },
    }))

    await expect(writeCMSDraftFromTaskOutput({
      output: output({
        document: {
          layout: [{ blockType: 'content', columns: [{ richText: { type: 'root', children: [] } }] }],
        },
      }),
      outputBinding: targetOnlyOutputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: 'Rich text field "layout.0.columns.0.richText" must wrap its Lexical root node in a root property.',
      retryable: true,
    })
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it('wraps generated CTA links before allowlist validation and posting', async () => {
    const req = makeReq(makeSite({
      fieldAllowlists: [{ collection: 'pages', paths: ['layout', 'layout.*.blockType', 'layout.*.links.*.link'] }],
      schemaProfile: {
        collections: [{
          slug: 'pages',
          fields: [{ name: 'layout', type: 'blocks' }],
          blocks: [{
            slug: 'cta',
            fields: [{
              name: 'links',
              type: 'array',
              fields: [{
                name: 'link',
                type: 'group',
                fields: [{ name: 'type' }, { name: 'url' }, { name: 'label' }],
              }],
            }],
          }],
        }],
      },
    }))
    const flat = { type: 'custom', url: 'https://example.com/start', label: 'Get started' }
    const nested = { link: { type: 'custom', url: 'https://example.com/docs', label: 'Docs' } }
    const document = { layout: [{ blockType: 'cta', links: [flat, nested] }] }
    const allowedFields = ['layout', 'layout.*.blockType', 'layout.*.links.*.link']

    await writeCMSDraftFromTaskOutput({
      output: output({ document }),
      outputBinding: { ...targetOnlyOutputBinding, allowedFields },
      req: req as never,
      runID: 'run-1',
    })

    expect(mockedWriteDraftDocument).toHaveBeenCalledWith(expect.objectContaining({
      data: { layout: [{ blockType: 'cta', links: [{ link: flat }, nested] }] },
    }))
    expect(document.layout[0].links[0]).toEqual({
      type: 'custom', url: 'https://example.com/start', label: 'Get started',
    })
  })

  it('writes a remote draft and records reviewable admin and preview URLs', async () => {
    const req = makeReq(makeSite())

    const remoteDraft = await writeCMSDraftFromTaskOutput({
      outputBinding,
      output: output(),
      req: req as never,
      runID: 'run-1',
    })

    expect(mockedWriteDraftDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'pages',
        operation: 'create',
        site: expect.objectContaining({ id: 'site-1' }),
      }),
    )
    expect(mockedReadDraftDocument).toHaveBeenCalledWith({
      collection: 'pages',
      id: 'remote-doc-1',
      site: expect.objectContaining({ id: 'site-1' }),
    })
    expect(remoteDraft).toEqual(
      expect.objectContaining({
        adminURL: 'https://target.test/admin/collections/pages/remote-doc-1?version=version-1',
        documentID: 'remote-doc-1',
        previewURL: 'https://target.test/preview/pages/remote-doc-1?locale=en&tenant=default',
        status: 'created',
        versionID: 'version-1',
      }),
    )
    expect(req.payload.update).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'agent-runs',
        data: { remoteDraft },
        id: 'run-1',
      }),
    )
    expect(req.payload.create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'remote-draft-audits',
        data: expect.objectContaining({
          collection: 'pages',
          payloadSite: 'site-1',
          remoteDocumentID: 'remote-doc-1',
          run: 'run-1',
          status: 'succeeded',
        }),
      }),
    )
  })

  it.each([
    ['mediumImpact', undefined],
    ['highImpact', null],
    ['mediumImpact', []],
  ])('reports missing media on a new Profiles %s hero before posting', async (type, media) => {
    const site = profilesSite()
    await expect(writeCMSDraftFromTaskOutput({
      output: {
        target: { collection: 'pages', operation: 'create', payloadSite: site.slug },
        document: { title: 'Managed Hosting', hero: { type, media } },
      },
      outputBinding: { collection: 'pages', payloadSite: site.slug },
      req: makeReq(site) as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: expect.stringContaining(`Required upload hero.media is missing for hero.type "${type}".`),
      retryable: true,
    })
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it.each([
    { type: 'lowImpact' },
    { type: 'mediumImpact', media: '0123456789abcdef01234567' },
  ])('allows a new Profiles hero with valid input %j', async (hero) => {
    const site = profilesSite()
    await writeCMSDraftFromTaskOutput({
      output: {
        target: { collection: 'pages', operation: 'create', payloadSite: site.slug },
        document: { title: 'Managed Hosting', hero },
      },
      outputBinding: { collection: 'pages', payloadSite: site.slug },
      req: makeReq(site) as never,
      runID: 'run-1',
    })
    expect(mockedWriteDraftDocument).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ hero }) }),
    )
  })

  it.each([
    ['media-sample-hero-background', 'media-sample-block'],
    ['media_hero_bg_001', 'media_meta_001'],
    ['media-hero-placeholder', 'media-cta-bg-placeholder'],
  ])('reports placeholder upload %s before posting the draft', async (heroMedia, blockImage) => {
    const req = makeReq(makeSite({
      fieldAllowlists: [],
      schemaProfile: {
        collections: [{
          slug: 'pages',
          fields: [
            { name: 'hero', type: 'group', fields: [{ name: 'media', type: 'upload' }] },
            { name: 'layout', type: 'blocks' },
          ],
          blocks: [{
            slug: 'content',
            fields: [{ name: 'image', type: 'upload' }],
          }],
        }],
      },
    }))

    await expect(writeCMSDraftFromTaskOutput({
      output: output({
        document: {
          hero: { media: heroMedia },
          layout: [{ blockType: 'content', image: blockImage }],
        },
      }),
      outputBinding: targetOnlyOutputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: expect.stringContaining('Placeholder media IDs in hero.media, layout.0.image.'),
      retryable: true,
    })
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it('reports wrapped placeholder uploads and fields from the wrong block before posting', async () => {
    const req = makeReq(makeSite({
      fieldAllowlists: [],
      schemaProfile: {
        collections: [{
          slug: 'pages',
          fields: [
            { name: 'layout', type: 'blocks', blockSlugs: ['heroSlider', 'cta', 'columns'] },
            { name: 'meta', type: 'group', fields: [{ name: 'image', type: 'upload' }] },
          ],
          blocks: [
            { slug: 'heroSlider', fields: [{ name: 'slides', type: 'array' }] },
            { slug: 'cta', fields: [{ name: 'backgroundImage', type: 'upload' }] },
            { slug: 'columns', fields: [{ name: 'items', type: 'array' }] },
          ],
        }],
      },
    }))

    await expect(writeCMSDraftFromTaskOutput({
      output: output({
        document: {
          layout: [
            { blockType: 'heroSlider', logos: [{ logo: { id: 'media_hero_logo_1' } }] },
            { blockType: 'cta', backgroundImage: { id: 'media_cta_bg_1' }, blockName: 'CTA' },
            { blockType: 'columns', columns: [{ size: 'oneThird' }] },
          ],
          meta: { image: { id: 'media_meta_1' } },
        },
      }),
      outputBinding: targetOnlyOutputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: expect.stringMatching(
        /Placeholder media IDs in layout\.1\.backgroundImage, meta\.image\..*Fields outside the selected block schema: layout\.0\.logos, layout\.2\.columns\./,
      ),
      retryable: true,
    })
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it.each([
    { relationTo: 'media', upload: null },
    { relationTo: 'media', value: null },
    {},
  ])('rejects malformed nested process uploads before posting: %j', async (backgroundImage) => {
    const req = makeReq(makeSite({
      fieldAllowlists: [],
      schemaProfile: {
        collections: [{
          slug: 'pages',
          fields: [{ name: 'layout', type: 'blocks', blockSlugs: ['process'] }],
          blocks: [{
            slug: 'process',
            fields: [{
              name: 'steps',
              type: 'array',
              fields: [{ name: 'backgroundImage', type: 'upload', relationTo: 'media' }],
            }],
          }],
        }],
      },
    }))
    const document = {
      layout: [{ blockType: 'process', steps: Array.from({ length: 3 }, () => ({ backgroundImage })) }],
    }

    await expect(writeCMSDraftFromTaskOutput({
      output: output({ document }),
      outputBinding: targetOnlyOutputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: expect.stringContaining('Invalid upload values in layout.0.steps.0.backgroundImage, layout.0.steps.1.backgroundImage, layout.0.steps.2.backgroundImage.'),
      retryable: true,
    })
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
    expect(req.payload.create).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'remote-draft-audits',
      data: expect.objectContaining({ status: 'failed' }),
    }))
  })

  it.each([
    ['media', 'existing-id'],
    ['media', 12],
    ['media', { id: 'existing-id' }],
    ['media', null],
    ['media', undefined],
    [['media', 'videos'], { relationTo: 'media', value: 'existing-id' }],
    [['media', 'videos'], { relationTo: 'videos', value: { id: 'existing-id' } }],
  ])('allows valid upload values for %j: %j', async (relationTo, image) => {
    const req = makeReq(makeSite({
      fieldAllowlists: [],
      schemaProfile: { collections: [{
        slug: 'pages',
        fields: [{ name: 'image', type: 'upload', relationTo }],
      }] },
    }))

    await writeCMSDraftFromTaskOutput({
      output: output({ document: { image } }),
      outputBinding: targetOnlyOutputBinding,
      req: req as never,
      runID: 'run-1',
    })
    expect(mockedWriteDraftDocument).toHaveBeenCalledWith(expect.objectContaining({ data: { image } }))
  })

  it('treats an HTTP 500 after a create is sent as non-retryable', async () => {
    const req = makeReq(makeSite())
    const message = 'Payload site draft write failed with 500.'
    mockedWriteDraftDocument.mockRejectedValueOnce(new APIError(message, 500))

    await expect(writeCMSDraftFromTaskOutput({
      output: output(),
      outputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({ message, retryable: false })
    expect(mockedWriteDraftDocument).toHaveBeenCalledTimes(1)
  })

  it('does not record success or retry creation when the new page cannot be read', async () => {
    const req = makeReq(makeSite())
    mockedReadDraftDocument.mockRejectedValueOnce(new APIError('Could not read the remote draft (HTTP 404).', 404))

    await expect(writeCMSDraftFromTaskOutput({
      output: output(),
      outputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: expect.stringContaining('page ID remote-doc-1, but NodesUI could not verify the draft'),
      retryable: false,
    })
    expect(mockedWriteDraftDocument).toHaveBeenCalledTimes(1)
    expect(req.payload.update).not.toHaveBeenCalled()
    expect(req.payload.create).toHaveBeenCalledWith(expect.objectContaining({
      collection: 'remote-draft-audits',
      data: expect.objectContaining({ remoteDocumentID: 'remote-doc-1', status: 'failed' }),
    }))
  })

  it('rejects a create response without a page ID without posting again', async () => {
    const req = makeReq(makeSite())
    mockedWriteDraftDocument.mockResolvedValueOnce({ message: 'OK' })

    await expect(writeCMSDraftFromTaskOutput({
      output: output(),
      outputBinding,
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({
      message: expect.stringContaining('returned no document ID'),
      retryable: false,
    })
    expect(mockedReadDraftDocument).not.toHaveBeenCalled()
    expect(req.payload.update).not.toHaveBeenCalled()
  })

  it.each([
    { user: { roles: [], roleNames: [] }, message: 'no assigned role' },
    { user: { roleNames: [] }, message: 'no assigned role' },
    { user: null, message: 'did not authenticate' },
  ])('stops a Profiles create when its API account cannot read drafts', async ({ user, message }) => {
    const site = profilesSite()
    const req = makeReq(site)
    mockedGetPayloadSiteAPIUser.mockResolvedValueOnce(user)

    await expect(writeCMSDraftFromTaskOutput({
      output: output({ target: { collection: 'pages', operation: 'create', payloadSite: site.slug } }),
      outputBinding: { collection: 'pages', payloadSite: site.slug },
      req: req as never,
      runID: 'run-1',
    })).rejects.toMatchObject({ message: expect.stringContaining(message), retryable: false })
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it('fetches allowed media URLs, uploads media, and writes the uploaded media id into the document', async () => {
    const site = profilesSite()
    const req = makeReq(site)
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob(['image'], { type: 'image/png' }), {
        headers: { 'content-length': '5', 'content-type': 'image/png' },
        status: 200,
      })),
    )

    await writeCMSDraftFromTaskOutput({
      outputBinding: { collection: 'pages', payloadSite: site.slug },
      output: output({
        target: { collection: 'pages', operation: 'create', payloadSite: site.slug },
        document: {
          hero: { type: 'mediumImpact' },
          title: 'Draft page',
        },
        mediaRequests: [
          {
            alt: 'Hero image',
            id: 'hero',
            purpose: 'block-asset',
            sourceURL: 'https://assets.test/hero.png',
            targetFieldPath: 'hero.media',
          },
        ],
      }),
      req: req as never,
      runID: 'run-1',
    })

    expect(mockedUploadMediaDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        alt: 'Hero image',
        collection: 'media',
        filename: 'hero.png',
        mimeType: 'image/png',
      }),
    )
    expect(mockedWriteDraftDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          hero: { media: 'media-1', type: 'mediumImpact' },
        }),
      }),
    )
  })

  it('uploads local NodesUI media artifacts without requiring a public source URL', async () => {
    const req = makeReq(makeSite())
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    await writeCMSDraftFromTaskOutput({
      outputBinding,
      output: output({
        document: {
          hero: {},
          layout: [{ blockType: 'content', heading: 'Draft heading' }],
          title: 'Draft page',
        },
        mediaRequests: [
          {
            alt: 'Local hero',
            artifactID: 'artifact-1',
            id: 'hero',
            purpose: 'block-asset',
            targetFieldPath: 'hero.image',
          },
        ],
      }),
      req: req as never,
      runID: 'run-1',
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(mockedReadFile).toHaveBeenCalledWith(expect.stringContaining('local-hero.png'))
    expect(mockedUploadMediaDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        alt: 'Local hero',
        filename: 'local-hero.png',
        mimeType: 'image/png',
      }),
    )
  })

  it('resolves configured relationship fields before writing the remote draft', async () => {
    const req = makeReq(makeSite())

    await writeCMSDraftFromTaskOutput({
      outputBinding: {
        ...outputBinding,
        relationshipResolvers: [
          {
            collection: 'categories',
            matchField: 'slug',
            targetPath: 'category',
          },
        ],
      },
      output: output({
        document: {
          category: 'news',
          layout: [{ blockType: 'content', heading: 'Draft heading' }],
          title: 'Draft page',
        },
      }),
      req: req as never,
      runID: 'run-1',
    })

    expect(mockedFindRemoteDocumentID).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'categories',
        matchField: 'slug',
        matchValue: 'news',
        site: expect.objectContaining({ id: 'site-1' }),
      }),
    )
    expect(mockedWriteDraftDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          category: 'category-1',
        }),
      }),
    )
  })

  it('rejects media source URLs that violate URL policy', async () => {
    const req = makeReq(makeSite())

    await expect(
      writeCMSDraftFromTaskOutput({
        outputBinding: targetOnlyOutputBinding,
        output: output({
          document: {
            hero: {},
            layout: [{ blockType: 'content', heading: 'Draft heading' }],
            title: 'Draft page',
          },
          mediaRequests: [
            {
              alt: 'Hero image',
              id: 'hero',
              purpose: 'block-asset',
              sourceURL: 'ftp://assets.test/hero.png',
              targetFieldPath: 'hero.image',
            },
          ],
        }),
        req: req as never,
        runID: 'run-1',
      }),
    ).rejects.toThrow('Media source URL must use HTTP or HTTPS.')

    expect(mockedUploadMediaDocument).not.toHaveBeenCalled()
    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
    expect(req.payload.create).toHaveBeenCalledWith(
      expect.objectContaining({
        collection: 'remote-draft-audits',
        data: expect.objectContaining({
          error: 'Media source URL must use HTTP or HTTPS.',
          payloadSite: 'site-1',
          run: 'run-1',
          status: 'failed',
        }),
      }),
    )
  })

  it('rejects generated fields outside the site field allowlist', async () => {
    const req = makeReq(makeSite())

    await expect(
      writeCMSDraftFromTaskOutput({
        outputBinding: targetOnlyOutputBinding,
        output: output({
          document: {
            layout: [{ blockType: 'content', heading: 'Draft heading' }],
            secretField: 'not allowed',
            title: 'Draft page',
          },
        }),
        req: req as never,
        runID: 'run-1',
      }),
    ).rejects.toThrow('Generated document field "secretField" is not allowlisted.')

    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it('rejects generated blocks outside the site block allowlist', async () => {
    const req = makeReq(makeSite())

    await expect(
      writeCMSDraftFromTaskOutput({
        outputBinding: targetOnlyOutputBinding,
        output: output({
          document: {
            layout: [{ blockType: 'hero', heading: 'Blocked' }],
            title: 'Draft page',
          },
        }),
        req: req as never,
        runID: 'run-1',
      }),
    ).rejects.toThrow('Block type "hero" is not allowed for this site.')

    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })

  it('rejects missing or mismatched cms-draft output bindings before remote writes', async () => {
    const req = makeReq(makeSite())

    await expect(
      writeCMSDraftFromTaskOutput({
        output: output(),
        req: req as never,
        runID: 'run-1',
      }),
    ).rejects.toThrow('CMS draft output binding is required.')

    await expect(
      writeCMSDraftFromTaskOutput({
        outputBinding: { collection: 'posts', payloadSite: 'primary' },
        output: output(),
        req: req as never,
        runID: 'run-1',
      }),
    ).rejects.toThrow('CMS draft target collection does not match the output binding.')

    expect(mockedWriteDraftDocument).not.toHaveBeenCalled()
  })
})
