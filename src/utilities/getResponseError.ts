const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

/** Read both custom endpoint errors and Payload's standard error response. */
export const getResponseError = (body: unknown, fallback: string): string => {
  if (!isRecord(body)) return fallback
  if (typeof body.error === 'string' && body.error.trim()) return body.error
  if (Array.isArray(body.errors)) {
    const messages = body.errors.flatMap((error) =>
      isRecord(error) && typeof error.message === 'string' && error.message.trim()
        ? [error.message]
        : [],
    )
    if (messages.length) return messages.join(' ')
  }
  return fallback
}
