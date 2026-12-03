import { buildConfig, slugField, type Config, type PayloadRequest } from 'payload'
import { describe, expect, it } from 'vitest'

import { nodesUICompanionPlugin } from '../../packages/nodesui-companion-plugin/src'

describe('NodesUI schema profile', () => {
  it('follows Payload field paths through tabs, rows, collapsibles, and blocks', async () => {
    const config: Config = {
      db: {} as Config['db'],
      secret: 'test',
      blocks: [
        {
          slug: 'content',
          fields: [
            {
              type: 'collapsible',
              label: 'Content',
              fields: [
                {
                  type: 'row',
                  fields: [
                    { name: 'heading', type: 'text', required: true },
                    { name: 'variant', type: 'select', options: ['wide', 'narrow'] },
                  ],
                },
              ],
            },
            {
              name: 'slides',
              type: 'array',
              fields: [
                { name: 'media', type: 'upload', relationTo: 'media', required: true },
                { name: 'page', type: 'relationship', relationTo: ['pages'] },
              ],
            },
          ],
        },
      ],
      collections: [
        {
          slug: 'pages',
          versions: { drafts: true },
          fields: [
            slugField(),
            { name: 'profilePageRevision', type: 'text', hidden: true },
            { name: 'profilePageVersionIDs', type: 'text', hidden: true, hasMany: true },
            {
              type: 'tabs',
              tabs: [
                {
                  label: 'Content',
                  fields: [
                    {
                      name: 'layout',
                      type: 'blocks',
                      required: true,
                      blocks: [],
                      // @ts-expect-error The fixture block is outside the site's generated block types.
                      blockReferences: ['content'],
                    },
                  ],
                },
                {
                  name: 'meta',
                  fields: [
                    { name: 'title', type: 'text' },
                    { name: 'overview', type: 'ui', admin: {} },
                  ],
                },
              ],
            },
          ],
        },
        { slug: 'media', upload: true, fields: [] },
        { slug: 'users', auth: true, fields: [] },
      ],
    }

    const configured = await buildConfig({
      ...config,
      plugins: [
        nodesUICompanionPlugin(),
        (incoming) => ({
          ...incoming,
          collections: incoming.collections?.map((collection) =>
            collection.slug === 'pages'
              ? { ...collection, fields: [...collection.fields, { name: 'subtitle', type: 'text' }] }
              : collection,
          ),
        }),
      ],
    })
    const endpoint = configured.endpoints?.find(({ path }) => path === '/nodesui/schema-profile')
    if (!endpoint) throw new Error('Schema profile endpoint is missing')

    const response = await endpoint.handler({ payload: { config: configured } } as PayloadRequest)
    const { schemaProfile } = await response.json()

    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(schemaProfile.capabilities).toEqual({ drafts: true, uploads: true })
    expect(schemaProfile.collections.map(({ slug }: { slug: string }) => slug)).toEqual([
      'pages',
      'media',
    ])
    const [pages] = schemaProfile.collections
    expect(pages.fieldPaths).toEqual(
      expect.arrayContaining(['slug', 'layout', 'meta', 'meta.title', 'subtitle']),
    )
    expect(pages.fieldPaths).not.toContain('meta.overview')
    expect(pages.fieldPaths).not.toContain('profilePageRevision')
    expect(pages.fieldPaths).not.toContain('profilePageVersionIDs')
    expect(pages.fields).toContainEqual(
      expect.objectContaining({
        name: 'layout',
        type: 'blocks',
        required: true,
        blockSlugs: ['content'],
      }),
    )
    expect(pages.blocks).toEqual([
      {
        slug: 'content',
        fields: [
          expect.objectContaining({ name: 'heading', type: 'text', required: true }),
          expect.objectContaining({
            name: 'variant',
            type: 'select',
            options: [{ value: 'wide' }, { value: 'narrow' }],
          }),
          expect.objectContaining({
            name: 'slides',
            type: 'array',
            fields: [
              expect.objectContaining({
                name: 'media',
                type: 'upload',
                relationTo: 'media',
                required: true,
              }),
              expect.objectContaining({
                name: 'page',
                type: 'relationship',
                relationTo: ['pages'],
              }),
            ],
          }),
        ],
      },
    ])
  })
})
