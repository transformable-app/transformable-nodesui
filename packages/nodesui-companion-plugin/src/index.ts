import type { Block, Config, Endpoint, Field, Plugin, SanitizedConfig } from 'payload'

import type { NodesUICompanionPluginOptions } from './types.js'

export type { NodesUICompanionPluginOptions } from './types.js'

type SchemaFieldProfile = {
  blockSlugs?: string[]
  fields?: SchemaFieldProfile[]
  hasMany?: boolean
  label?: unknown
  maxRows?: number
  minRows?: number
  name: string
  options?: Array<{ label?: unknown; value: string }>
  relationTo?: string | string[]
  required?: boolean
  type: string
}

type SchemaBlockProfile = {
  fields: SchemaFieldProfile[]
  slug: string
}

const DEFAULT_ENDPOINT_PATH = '/nodesui/schema-profile'
const DEFAULT_PLUGIN_VERSION = '0.2.0'

type BlockProfiles = {
  registered: Map<string, Block>
  profiles: Map<string, SchemaBlockProfile>
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const fieldRecord = (field: Field): Record<string, unknown> =>
  field as unknown as Record<string, unknown>

const fieldHasSubFields = (field: Field): field is Field & { fields: Field[] } =>
  Array.isArray(fieldRecord(field).fields)

const fieldSupportsMany = (field: Field) => 'hasMany' in fieldRecord(field)

const getStringOptionValue = (option: unknown): { label?: unknown; value: string } | null => {
  if (typeof option === 'string') return { value: option }
  if (isPlainObject(option) && typeof option.value === 'string') {
    return { label: option.label, value: option.value }
  }
  return null
}

const getSelectOptions = (field: Field) => {
  const record = fieldRecord(field)
  if (!Array.isArray(record.options)) return undefined

  const options = record.options
    .map(getStringOptionValue)
    .filter((option): option is { label?: unknown; value: string } => Boolean(option))

  return options.length > 0 ? options : undefined
}

const getRelationTo = (field: Field) => {
  const relationTo = fieldRecord(field).relationTo
  return typeof relationTo === 'string' || Array.isArray(relationTo) ? relationTo : undefined
}

const getFieldName = (field: Field): string | null => {
  const name = fieldRecord(field).name
  if (typeof name === 'string') return name
  return null
}

const getFieldProfiles = (fields: Field[], blocks: BlockProfiles): SchemaFieldProfile[] =>
  fields.flatMap((field): SchemaFieldProfile[] => {
    if (field.type === 'tabs') {
      return field.tabs.flatMap((tab): SchemaFieldProfile[] => {
        const fields = getFieldProfiles(tab.fields, blocks)
        if (!('name' in tab) || !tab.name) return fields
        return [{ fields, label: tab.label, name: tab.name, type: 'group' }]
      })
    }

    if (field.type === 'row' || field.type === 'collapsible') {
      return getFieldProfiles(field.fields, blocks)
    }

    if (field.type === 'ui' || field.type === 'join') return []
    const profile = getFieldProfile(field, blocks)
    return profile ? [profile] : []
  })

const getFieldProfile = (field: Field, blocks: BlockProfiles): SchemaFieldProfile | null => {
  const name = getFieldName(field)
  if (!name || ['id', 'blockName', 'createdAt', 'updatedAt', '_status'].includes(name)) return null
  const record = fieldRecord(field)
  if (record.hidden || record.virtual) return null

  const profile: SchemaFieldProfile = {
    hasMany: fieldSupportsMany(field) && record.hasMany === true ? true : undefined,
    label: record.label,
    name,
    options: getSelectOptions(field),
    relationTo: getRelationTo(field),
    required: record.required === true ? true : undefined,
    type: field.type,
  }

  if (field.type === 'array' || field.type === 'blocks') {
    profile.maxRows = field.maxRows
    profile.minRows = field.minRows
  }

  if (fieldHasSubFields(field)) {
    profile.fields = getFieldProfiles(field.fields, blocks)
  }

  if (field.type === 'blocks') {
    const allowedBlocks = field.blockReferences ?? field.blocks
    profile.blockSlugs = allowedBlocks.map((block) => {
      const slug = typeof block === 'string' ? block : block.slug
      const definition = typeof block === 'string' ? blocks.registered.get(slug) : block
      if (definition && !blocks.profiles.has(slug)) {
        const blockProfile: SchemaBlockProfile = { fields: [], slug }
        blocks.profiles.set(slug, blockProfile)
        blockProfile.fields = getFieldProfiles(definition.fields, blocks)
      }
      return slug
    })
  }

  return profile
}

const getFieldPaths = (fields: SchemaFieldProfile[], prefix = ''): string[] =>
  fields.flatMap((field) => {
    const path = prefix ? `${prefix}.${field.name}` : field.name
    const nested = field.fields ? getFieldPaths(field.fields, path) : []
    return [path, ...nested]
  })

const buildSchemaProfile = (
  config: SanitizedConfig,
  options: Required<NodesUICompanionPluginOptions>,
) => {
  const writable = new Set(options.writableCollections)
  const registered = new Map(config.blocks?.map((block) => [block.slug, block]))
  const sourceCollections = config.collections ?? []
  const collections = sourceCollections
    .filter((collection) => writable.size === 0 || writable.has(collection.slug))
    .map((collection) => {
      const blocks: BlockProfiles = { registered, profiles: new Map() }
      const fields = getFieldProfiles(collection.fields, blocks)

      return {
        blocks: Array.from(blocks.profiles.values()),
        draftSupport: Boolean(
          collection.versions &&
          typeof collection.versions === 'object' &&
          collection.versions.drafts,
        ),
        fields,
        fieldPaths: getFieldPaths(fields),
        labels: collection.labels,
        slug: collection.slug,
        upload: Boolean(collection.upload),
        versions: Boolean(collection.versions),
      }
    })

  return {
    capabilities: {
      drafts: collections.some((collection) => collection.draftSupport),
      uploads: collections.some((collection) => collection.upload),
    },
    collections,
    plugin: {
      compatible: true,
      name: 'nodesui-companion',
      version: options.pluginVersion,
    },
    urlTemplates: options.urlTemplates,
  }
}

export const nodesUICompanionPlugin =
  (pluginOptions: NodesUICompanionPluginOptions = {}): Plugin =>
  (incomingConfig: Config): Config => {
    const options: Required<NodesUICompanionPluginOptions> = {
      endpointPath: pluginOptions.endpointPath || DEFAULT_ENDPOINT_PATH,
      pluginVersion: pluginOptions.pluginVersion || DEFAULT_PLUGIN_VERSION,
      urlTemplates: pluginOptions.urlTemplates || {},
      writableCollections: pluginOptions.writableCollections || ['pages', 'media'],
    }

    const schemaProfileEndpoint: Endpoint = {
      path: options.endpointPath,
      method: 'get',
      handler: async (req) =>
        Response.json(
          { schemaProfile: buildSchemaProfile(req.payload.config, options) },
          { headers: { 'Cache-Control': 'no-store' } },
        ),
    }

    return {
      ...incomingConfig,
      endpoints: [...(incomingConfig.endpoints ?? []), schemaProfileEndpoint],
    }
  }
