import { createHash } from 'node:crypto'
import { APIError } from 'payload'

import { getPayloadAPIKeyAuthHeader } from './auth'
import { buildPayloadSiteEndpoint } from './buildEndpoint'
import { validateSchemaProfile } from './schemaProfile'
import type { PayloadSiteConfig } from './types'

const readJSON = async (response: Response) => {
  const text = await response.text()
  if (!text) return null

  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new APIError('Payload site response was not valid JSON.', 502)
  }
}

const getValidationFields = (body: unknown): { path: string; reason?: string }[] => {
  if (!body || typeof body !== 'object' || !('errors' in body) || !Array.isArray(body.errors)) return []
  return body.errors.flatMap((error) =>
    Array.isArray(error?.data?.errors)
      ? error.data.errors.flatMap((field: { path?: unknown; message?: unknown } | null) => {
          if (typeof field?.path !== 'string' || !/^[\w.[\]-]{1,160}$/.test(field.path)) return []
          const reason =
            field.message === 'Value must be unique' ? 'already in use' :
            field.message === 'This field is required.' ? 'required' :
            undefined
          return [{ path: field.path, reason }]
        })
      : [],
  ).slice(0, 10)
}

export const fetchSchemaProfile = async (site: PayloadSiteConfig) => {
  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: site.schemaProfileEndpoint || '/api/nodesui/schema-profile',
  })

  const response = await fetch(endpoint, {
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
    },
    method: 'GET',
  })

  if (response.redirected && new URL(response.url).origin !== new URL(endpoint).origin) {
    throw new APIError(
      'The schema profile request redirected to another origin. Use the final target site origin as the Base URL.',
      502,
    )
  }

  if (!response.ok) {
    if (response.status === 404) {
      throw new APIError(
        'Schema profile endpoint returned 404. Check the endpoint path and confirm the companion plugin is registered on the deployed target site.',
        404,
      )
    }
    if (response.status === 401 || response.status === 403) {
      throw new APIError(
        `Schema profile endpoint returned ${response.status}. Check the saved API key, its auth collection slug, and the target endpoint permissions.`,
        response.status,
      )
    }
    throw new APIError(`Payload site schema profile request failed with ${response.status}.`, response.status)
  }

  const body = await readJSON(response)
  const profile =
    body && typeof body === 'object' && 'schemaProfile' in body
      ? (body as { schemaProfile?: unknown }).schemaProfile
      : body

  const validation = validateSchemaProfile(profile)
  if (!validation.ok) {
    throw new APIError(validation.errors.join(' '), 502)
  }

  return validation
}

export const getPayloadSiteAPIUser = async (site: PayloadSiteConfig) => {
  const collection = site.apiKeyAuthCollection?.trim() || 'users'
  const params = new URLSearchParams({ depth: '0', 'select[roles]': 'true', 'select[roleNames]': 'true' })
  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: `/api/${encodeURIComponent(collection)}/me?${params.toString()}`,
  })
  const response = await fetch(endpoint, {
    cache: 'no-store',
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
    },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) return undefined
  const result = await readJSON(response)
  if (!result || typeof result !== 'object' || !('user' in result)) return undefined
  return result.user
}

export const writeDraftDocument = async ({
  collection,
  data,
  id,
  ifMatch,
  operation,
  site,
}: {
  collection: string
  data: Record<string, unknown>
  id?: string
  ifMatch?: string | null
  operation: 'create' | 'update'
  site: PayloadSiteConfig
}) => {
  const encodedCollection = encodeURIComponent(collection)
  const encodedID = id ? `/${encodeURIComponent(id)}` : ''
  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: `/api/${encodedCollection}${encodedID}?draft=true${ifMatch ? '&depth=0' : ''}`,
  })

  const response = await fetch(endpoint, {
    body: JSON.stringify(data),
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
      'content-type': 'application/json',
      ...(ifMatch ? { 'if-match': ifMatch } : {}),
    },
    method: operation === 'create' ? 'POST' : 'PATCH',
    redirect: 'error',
  })

  if (!response.ok) {
    if (ifMatch && (response.status === 409 || response.status === 412)) {
      throw new APIError('The draft changed while the agent was editing. Try again with the latest version.', response.status)
    }
    const fallback = `Payload site draft write failed with ${response.status}.`
    if (response.status >= 500) {
      throw new APIError(`${fallback} Check the target Payload server logs for the failed request.`, response.status)
    }

    const body = await readJSON(response).catch(() => null)
    const fields = getValidationFields(body).map(({ path, reason }) =>
      reason ? `${path} (${reason})` : path,
    )
    const message =
      fields.length
        ? `${fallback} Invalid fields: ${fields.join(', ')}.`
        : body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : fallback
    throw new APIError(message, response.status)
  }

  const body = await readJSON(response)

  if (!body || typeof body !== 'object') {
    throw new APIError('Payload site draft write returned an empty response.', 502)
  }

  return body as Record<string, unknown>
}

export const readDraftDocument = async ({
  collection,
  id,
  site,
  allowPublished = false,
}: {
  collection: string
  id: string
  site: PayloadSiteConfig
  allowPublished?: boolean
}) => {
  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: `/api/${encodeURIComponent(collection)}/${encodeURIComponent(id)}?draft=true&depth=0`,
  })
  const response = await fetch(endpoint, {
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
    },
    redirect: 'error',
  })
  if (response.status === 409) {
    throw new APIError('The remote draft changed while it was loading. Try again with the latest version.', 409)
  }
  if (!response.ok) {
    throw new APIError(`Could not read the remote draft (HTTP ${response.status}).`, response.status)
  }
  const document = await readJSON(response)
  if (!document || typeof document !== 'object' || Array.isArray(document) || !('id' in document) || String(document.id) !== id) {
    throw new APIError('The remote draft response did not match the saved page.', 502)
  }
  if (!('_status' in document) || (document._status !== 'draft' && !(allowPublished && document._status === 'published'))) {
    throw new APIError('This page is no longer a draft.', 409)
  }
  const etag = response.headers.get('etag')
  return {
    document: document as Record<string, unknown>,
    etag: etag && /^"profile-draft-[a-f0-9]{64}"$/.test(etag) ? etag : null,
  }
}

export const getDraftRevision = ({ document, etag }: Awaited<ReturnType<typeof readDraftDocument>>) =>
  etag ?? createHash('sha256')
    .update(JSON.stringify(document, (_key, value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    ))
    .digest('hex')

export const publishDraftDocument = async ({
  collection,
  id,
  ifMatch,
  site,
}: {
  collection: string
  id: string
  ifMatch?: string | null
  site: PayloadSiteConfig
}) => {
  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: `/api/${encodeURIComponent(collection)}/${encodeURIComponent(id)}`,
  })

  const response = await fetch(endpoint, {
    body: JSON.stringify({ _status: 'published' }),
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
      'content-type': 'application/json',
      ...(ifMatch ? { 'if-match': ifMatch } : {}),
    },
    method: 'PATCH',
    ...(ifMatch ? { redirect: 'error' } : {}),
  })

  if (!response.ok) {
    const fallback = `Payload site draft publish failed with ${response.status}.`
    // Surface only our own diagnostics, never an upstream exception or HTML error page.
    if (response.status >= 500) {
      throw new APIError(`${fallback} Check the target Payload server logs for the failed request.`, response.status, null, true)
    }
    const errorBody = await readJSON(response).catch(() => null)
    const fieldPaths = getValidationFields(errorBody).map(({ path }) => path)
    const message = fieldPaths.length
      ? `${fallback} Invalid fields: ${fieldPaths.join(', ')}. Edit the remote draft and request publish approval again.`
      : response.status === 401 || response.status === 403
        ? `${fallback} Check the target site's API key and publish permissions.`
        : `${fallback} Review the remote draft in the target Payload admin before requesting publish approval again.`
    throw new APIError(message, response.status, null, true)
  }

  const body = await readJSON(response)

  if (!body || typeof body !== 'object') {
    throw new APIError('Payload site draft publish returned an empty response.', 502)
  }

  return body as Record<string, unknown>
}

export const findRemoteDocumentID = async ({
  collection,
  limit = 2,
  matchField,
  matchValue,
  site,
}: {
  collection: string
  limit?: number
  matchField: string
  matchValue: string
  site: PayloadSiteConfig
}) => {
  const encodedCollection = encodeURIComponent(collection)
  const params = new URLSearchParams({
    depth: '0',
    limit: String(limit),
  })
  params.set(`where[${matchField}][equals]`, matchValue)

  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: `/api/${encodedCollection}?${params.toString()}`,
  })

  const response = await fetch(endpoint, {
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
    },
    method: 'GET',
  })

  const body = await readJSON(response)

  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `Payload site relationship lookup failed with ${response.status}.`
    throw new APIError(message, response.status)
  }

  const docs = body && typeof body === 'object' && 'docs' in body ? (body as { docs?: unknown }).docs : undefined
  if (!Array.isArray(docs)) {
    throw new APIError('Payload site relationship lookup returned an invalid response.', 502)
  }
  if (docs.length === 0) return null
  if (docs.length > 1) {
    throw new APIError(
      `Payload site relationship lookup for ${collection}.${matchField} matched multiple documents.`,
      400,
    )
  }

  const doc = docs[0]
  if (!doc || typeof doc !== 'object' || !('id' in doc)) {
    throw new APIError('Payload site relationship lookup response did not include an id.', 502)
  }

  const id = doc.id
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null
}

export const uploadMediaDocument = async ({
  alt,
  caption,
  collection = 'media',
  file,
  filename,
  mimeType,
  site,
}: {
  alt: string
  caption?: string
  collection?: string
  file: Blob
  filename: string
  mimeType: string
  site: PayloadSiteConfig
}) => {
  const endpoint = buildPayloadSiteEndpoint({
    baseURL: site.baseURL,
    path: `/api/${encodeURIComponent(collection)}`,
  })
  const form = new FormData()
  form.append('file', file, filename)
  form.append(
    '_payload',
    JSON.stringify({
      alt,
      ...(caption ? { caption } : {}),
    }),
  )

  const response = await fetch(endpoint, {
    body: form,
    headers: {
      accept: 'application/json',
      authorization: getPayloadAPIKeyAuthHeader(site),
    },
    method: 'POST',
  })

  const body = await readJSON(response)

  if (!response.ok) {
    const message =
      body && typeof body === 'object' && 'error' in body && typeof body.error === 'string'
        ? body.error
        : `Payload site media upload failed with ${response.status}.`
    throw new APIError(message, response.status)
  }

  if (!body || typeof body !== 'object') {
    throw new APIError('Payload site media upload returned an empty response.', 502)
  }

  const result = body as Record<string, unknown>
  const id = result.id
  if (typeof id !== 'string' && typeof id !== 'number') {
    throw new APIError('Payload site media upload response did not include an id.', 502)
  }

  return {
    id: String(id),
    mimeType,
    response: result,
  }
}
