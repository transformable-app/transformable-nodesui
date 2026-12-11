import type { CollectionConfig } from 'payload'

/** Private durable outbox. Mobile endpoints expose only account-scoped safe projections. */
export const AgentOperations: CollectionConfig = {
  slug: 'agent-operations',
  admin: { hidden: true },
  access: { create: () => false, read: () => false, update: () => false, delete: () => false },
  fields: [
    { name: 'owner', type: 'relationship', relationTo: 'users', required: true, index: true },
    { name: 'scopeKey', type: 'text', required: true, unique: true, index: true },
    { name: 'idempotencyKey', type: 'text', required: true },
    { name: 'payloadHash', type: 'text', required: true },
    {
      name: 'kind',
      type: 'select',
      required: true,
      options: [
        'create',
        'pause',
        'resume',
        'cancel',
        'approve',
        'publish',
        'reject',
        'draft-session',
        'message',
      ],
    },
    {
      name: 'status',
      type: 'select',
      required: true,
      defaultValue: 'queued',
      index: true,
      options: ['queued', 'running', 'succeeded', 'failed', 'unknown'],
    },
    { name: 'planID', type: 'text', index: true },
    { name: 'taskID', type: 'text' },
    { name: 'sessionID', type: 'text' },
    { name: 'input', type: 'json', required: true },
    { name: 'result', type: 'json' },
    { name: 'error', type: 'json' },
    { name: 'claimedAt', type: 'date', index: true },
  ],
  timestamps: true,
}
