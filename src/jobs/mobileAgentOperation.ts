import type { TaskConfig } from 'payload'

import { processAgentOperation, reconcileAgentOperations } from '@/mobile/agentPlanOperations'

export const mobileAgentOperationTask: TaskConfig<{
  input: { operationID: string }
  output: { accepted: boolean }
}> = {
  slug: 'mobile-agent-operation',
  inputSchema: [{ name: 'operationID', type: 'text', required: true }],
  outputSchema: [{ name: 'accepted', type: 'checkbox' }],
  handler: async ({ input, req }) => {
    await processAgentOperation(req, input.operationID)
    return { output: { accepted: true } }
  },
}
export const mobileAgentOperationRecoveryTask: TaskConfig<{
  input: Record<string, never>
  output: { processed: number; recovered: number }
}> = {
  slug: 'mobile-agent-operation-recovery',
  inputSchema: [],
  outputSchema: [
    { name: 'processed', type: 'number' },
    { name: 'recovered', type: 'number' },
  ],
  schedule: [{ cron: '* * * * *', queue: 'n8n' }],
  handler: async ({ req }) => ({ output: await reconcileAgentOperations(req) }),
}
