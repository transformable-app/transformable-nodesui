'use client'

import { Check, Loader2, Pause, Play, RefreshCcw, Send, Square, XCircle } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { AgentChatClient } from '@/blocks/AgentChat/Component.client'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/utilities/ui'
import { getResponseError } from '@/utilities/getResponseError'

type AgentOption = {
  id: string
  name: string
  outputBinding?: unknown
  slug: string
}

type PayloadSiteOption = {
  adminURL?: string | null
  allowedCollections: string[]
  baseURL: string
  id: string
  name: string
  schemaProfileHash?: string | null
  slug: string
}

type PlanTask = {
  draftChat?: {
    adminURL?: string
    agentID: string | null
    documentID: string
    reviewURL?: string
    siteID: string | null
    state: 'editable' | 'published'
  }
  errorMessage?: string | null
  id: string
  latestRun?: string | null
  outputPreview?: string | null
  pendingApproval?: {
    expiresAt?: string | null
    id: string
    prompt?: string | null
    title?: string | null
  } | null
  status?: string | null
  taskID?: string | null
  title?: string | null
}

type PlanState = {
  id: string
  status?: string | null
  title?: string | null
}

type Props = {
  agents: AgentOption[]
  description?: string | null
  payloadSites: PayloadSiteOption[]
  title?: string | null
  userID: string
}

const planObjectives = [
  {
    label: 'Generate CMS draft',
    taskTitle: 'Draft content',
    value: 'cms-draft',
  },
] as const

const terminalStatuses = new Set(['succeeded', 'failed', 'cancelled', 'blocked', 'timed-out', 'skipped'])

const getTaskStatusClass = (status?: string | null) => {
  if (status === 'succeeded') return 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700'
  if (status === 'failed' || status === 'blocked') return 'border-destructive/30 bg-destructive/10 text-destructive'
  if (status === 'running') return 'border-blue-500/30 bg-blue-500/10 text-blue-700'
  if (status === 'waiting' || status === 'needs-approval') return 'border-amber-500/30 bg-amber-500/10 text-amber-700'
  return 'border-border bg-muted text-muted-foreground'
}

const safeJSON = (value: string) => {
  if (!value.trim()) return undefined
  return JSON.parse(value) as Record<string, unknown>
}

const requestTaskApproval = async (planID: string, taskKey: string) => {
  const response = await fetch(`/api/agent-plans/${planID}/tasks/${encodeURIComponent(taskKey)}/approve`, {
    method: 'POST',
  })
  const data = (await response.json().catch(() => null)) as { approval?: { id: string } } | null
  if (!response.ok) throw new Error(getResponseError(data, 'Could not approve task.'))
  return data?.approval
}

const getAgentTarget = (agent: AgentOption | undefined, sites: PayloadSiteOption[]) => {
  const value = agent?.outputBinding
  const binding = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
  const savedSite = sites.find(({ id, slug }) => binding?.payloadSite === id || binding?.payloadSite === slug)
  const site = typeof binding?.payloadSite === 'string' && binding.payloadSite ? savedSite : sites[0]
  const collection = savedSite && typeof binding?.collection === 'string' &&
    savedSite.allowedCollections.includes(binding.collection)
    ? binding.collection
    : site?.allowedCollections[0] ?? ''
  const defaults = savedSite && collection === binding?.collection ? binding : undefined

  return {
    binding: defaults,
    collection,
    siteID: site?.slug || site?.id || '',
  }
}

const formatAllowlist = (value: unknown) => Array.isArray(value) ? value.join('\n') : ''
const formatResolvers = (value: unknown) =>
  Array.isArray(value) ? JSON.stringify({ relationshipResolvers: value }, null, 2) : ''

const getDraftAdminURL = (draft: PlanTask['draftChat'], site: PayloadSiteOption | undefined) => {
  if (!draft) return undefined
  const id = encodeURIComponent(draft.documentID)
  if (draft.adminURL && URL.canParse(draft.adminURL)) {
    const url = new URL(draft.adminURL)
    if (url.pathname.split('/').includes(id)) return url.href
    const adminPath = url.pathname.replace(/\/$/, '') || '/admin'
    const pagesPath = adminPath.endsWith('/collections/pages') ? adminPath : `${adminPath}/collections/pages`
    return new URL(`${pagesPath}/${id}`, url.origin).href
  }
  return site && URL.canParse(site.baseURL)
    ? new URL(`/admin/collections/pages/${id}`, site.baseURL).href
    : undefined
}

const parseHTTPURL = (value?: string | null) => {
  if (!value || !URL.canParse(value)) return undefined
  const url = new URL(value)
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : undefined
}

function MediaManagerLink({ site }: { site: PayloadSiteOption | undefined }) {
  const admin = parseHTTPURL(site?.adminURL)
  const origin = admin?.origin ?? parseHTTPURL(site?.baseURL)?.origin
  if (!origin) return null

  const adminPath = admin?.pathname.replace(/\/+$/, '') || '/admin'
  const href = new URL(origin)
  href.pathname = `${adminPath}/collections/media`
  href.search = new URLSearchParams({ depth: '1', limit: '100' }).toString()
  return (
    <a className="text-sm underline" href={href.href} rel="noreferrer" target="_blank">
      Open media manager
    </a>
  )
}

export function AgentPlanClient({ agents, description, payloadSites, title }: Props) {
  const [agentID, setAgentID] = useState(agents[0]?.slug ?? agents[0]?.id ?? '')
  const initialTarget = getAgentTarget(agents[0], payloadSites)
  const [siteID, setSiteID] = useState(initialTarget.siteID)
  const selectedSite = useMemo(
    () => payloadSites.find((site) => site.slug === siteID || site.id === siteID),
    [payloadSites, siteID],
  )
  const selectedAgent = useMemo(
    () => agents.find((agent) => agent.slug === agentID || agent.id === agentID),
    [agentID, agents],
  )
  const [collection, setCollection] = useState(initialTarget.collection)
  const [objectiveID, setObjectiveID] = useState<string>(planObjectives[0].value)
  const objective = planObjectives.find(({ value }) => value === objectiveID) ?? planObjectives[0]
  const [instructions, setInstructions] = useState('')
  const [allowedFields, setAllowedFields] = useState(formatAllowlist(initialTarget.binding?.allowedFields))
  const [allowedBlocks, setAllowedBlocks] = useState(formatAllowlist(initialTarget.binding?.allowedBlocks))
  const [relationshipResolvers, setRelationshipResolvers] = useState(formatResolvers(initialTarget.binding?.relationshipResolvers))
  const [demoApproval, setDemoApproval] = useState(false)
  const [plan, setPlan] = useState<PlanState | null>(null)
  const [tasks, setTasks] = useState<PlanTask[]>([])
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [isPolling, setIsPolling] = useState(false)
  const [approvingTaskID, setApprovingTaskID] = useState<string | null>(null)
  const [resolvingTaskID, setResolvingTaskID] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const activePlanID = useRef<string | undefined>(undefined)
  const latestPoll = useRef(0)
  const appliedPoll = useRef(0)
  const planFieldsDisabled = isSubmitting || Boolean(plan?.id)
  const planFinished = Boolean(plan?.status && terminalStatuses.has(plan.status))

  const loadTasks = useCallback(
    async (planID = plan?.id) => {
      if (!planID || planID !== activePlanID.current) return
      const poll = ++latestPoll.current
      const canApply = () => activePlanID.current === planID && appliedPoll.current < poll
      setIsPolling(true)
      try {
        const response = await fetch(`/api/agent-plans/${planID}/tasks`, { cache: 'no-store' })
        const data = (await response.json()) as {
          docs?: PlanTask[]
          error?: string
          planStatus?: PlanState['status']
        }
        if (!response.ok) throw new Error(data.error || 'Could not load plan tasks.')
        if (canApply()) {
          appliedPoll.current = poll
          setTasks(Array.isArray(data.docs) ? data.docs : [])
          const { planStatus } = data
          if (planStatus) {
            setPlan((current) =>
              current?.id === planID && current.status !== planStatus
                ? { ...current, status: planStatus }
                : current,
            )
          }
        }
      } catch (loadError) {
        if (canApply()) setError(loadError instanceof Error ? loadError.message : 'Could not load plan tasks.')
      } finally {
        if (activePlanID.current === planID && latestPoll.current === poll) setIsPolling(false)
      }
    },
    [plan?.id],
  )

  useEffect(() => {
    if (!plan?.id || (plan.status && terminalStatuses.has(plan.status))) return
    const interval = window.setInterval(() => {
      void loadTasks(plan.id)
    }, 2500)
    return () => window.clearInterval(interval)
  }, [loadTasks, plan])

  const postPlanAction = async (action: 'cancel' | 'pause' | 'resume') => {
    if (!plan?.id || planFinished) return
    setError(null)
    const response = await fetch(`/api/agent-plans/${plan.id}/${action}`, { method: 'POST' })
    const data = (await response.json()) as { error?: string }
    if (activePlanID.current !== plan.id) return
    if (!response.ok) {
      setError(data.error || `Could not ${action} plan.`)
      return
    }
    void loadTasks(plan.id)
  }

  const approveTask = async (task: PlanTask) => {
    if (!plan?.id) return
    const taskKey = task.taskID || task.id
    setApprovingTaskID(taskKey)
    setError(null)

    try {
      await requestTaskApproval(plan.id, taskKey)
      void loadTasks(plan.id)
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : 'Could not approve task.')
    } finally {
      setApprovingTaskID(null)
    }
  }

  const resolveApproval = async (task: PlanTask, approved: boolean) => {
    if (!plan?.id || resolvingTaskID) return
    const pendingApproval = task.pendingApproval
    if (!pendingApproval && task.draftChat?.state !== 'editable') return

    setResolvingTaskID(task.id)
    setError(null)

    try {
      const approval = pendingApproval ?? await requestTaskApproval(plan.id, task.taskID || task.id)
      if (!approval?.id) throw new Error('This draft is no longer available for publishing.')
      const response = await fetch(`/api/agent-approvals/${encodeURIComponent(approval.id)}/resolve`, {
        body: JSON.stringify({ approved }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      const data = (await response.json().catch(() => null)) as { approval?: { status: string } } | null
      if (!response.ok) throw new Error(getResponseError(data, `Could not resolve approval (HTTP ${response.status}).`))
      if (data?.approval?.status !== (approved ? 'approved' : 'rejected')) {
        throw new Error('This approval is no longer pending. Check the draft status and try again.')
      }
      void loadTasks(plan.id)
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : 'Could not resolve approval.')
      void loadTasks(plan.id)
    } finally {
      setResolvingTaskID(null)
    }
  }

  const changeAgent = (id: string) => {
    const target = getAgentTarget(agents.find((agent) => agent.slug === id || agent.id === id), payloadSites)
    setAgentID(id)
    setSiteID(target.siteID)
    setCollection(target.collection)
    setAllowedFields(formatAllowlist(target.binding?.allowedFields))
    setAllowedBlocks(formatAllowlist(target.binding?.allowedBlocks))
    setRelationshipResolvers(formatResolvers(target.binding?.relationshipResolvers))
  }

  const clearTargetOptions = () => {
    setAllowedFields('')
    setAllowedBlocks('')
    setRelationshipResolvers('')
  }

  const submitPlan = async () => {
    if (planFieldsDisabled) return
    setError(null)
    setIsSubmitting(true)

    try {
      const fieldList = allowedFields
        .split(/\r?\n|,/)
        .map((item) => item.trim())
        .filter(Boolean)
      const blockList = allowedBlocks
        .split(/\r?\n|,/)
        .map((item) => item.trim())
        .filter(Boolean)
      const agentTarget = getAgentTarget(selectedAgent, payloadSites)
      const defaults = agentTarget.siteID === siteID && agentTarget.collection === collection
        ? agentTarget.binding
        : undefined
      const outputBinding = {
        fieldMappings: defaults?.fieldMappings,
        operation: defaults?.operation ?? 'create',
        allowedBlocks: blockList.length ? blockList : undefined,
        allowedFields: fieldList.length ? fieldList : undefined,
        collection,
        payloadSite: siteID,
        relationshipResolvers: safeJSON(relationshipResolvers)?.relationshipResolvers,
      }
      const body = {
        agent: agentID,
        approvalPolicy: {
          requireBeforeWrite: outputBinding.operation !== 'create',
          requireOnRisk: true,
        },
        mode: 'dependency',
        objective: objective.label,
        outputBinding,
        tasks: [
          {
            expectedOutput: { type: objective.value },
            id: 'draft',
            input: demoApproval ? { demoApproval: true } : undefined,
            instructions,
            requiresApproval: false,
            riskLevel: 'medium',
            title: objective.taskTitle,
          },
        ],
        title: objective.label,
      }

      const response = await fetch('/api/agent-plans/start', {
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      })
      const data = (await response.json()) as {
        error?: string
        errors?: string[]
        plan?: PlanState
        tasks?: PlanTask[]
      }
      if (!response.ok) {
        throw new Error(data.error || data.errors?.join(' ') || 'Could not start plan.')
      }
      activePlanID.current = data.plan?.id
      if (data.plan) setPlan(data.plan)
      setTasks(Array.isArray(data.tasks) ? data.tasks : [])
      if (data.plan?.id) void loadTasks(data.plan.id)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : 'Could not start plan.')
    } finally {
      setIsSubmitting(false)
    }
  }

  const prepareNewPlan = () => {
    activePlanID.current = undefined
    setInstructions('')
    setPlan(null)
    setTasks([])
    setIsPolling(false)
    setError(null)
  }

  const outputPreview = [...tasks].reverse().find((task) => task.outputPreview)?.outputPreview
  const draftTask = tasks.find((task) => task.draftChat)
  const draftSite = payloadSites.find(({ id }) => id === draftTask?.draftChat?.siteID)
  const draftAdminURL = getDraftAdminURL(draftTask?.draftChat, draftSite)
  const draftAgentID = draftTask?.draftChat?.agentID
  const draftAgent = useMemo(() => {
    const agent = agents.find(({ id }) => id === draftAgentID)
    return agent && {
      name: agent.name,
      placeholder: 'Ask for changes to this draft',
      slug: agent.slug,
      streamingEnabled: false,
    }
  }, [agents, draftAgentID])
  const refreshAfterChat = useCallback(() => { void loadTasks() }, [loadTasks])

  return (
    <Card className="overflow-hidden">
      <CardHeader className="border-b">
        <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
          <div>
            <CardTitle>{title || 'Agent plan'}</CardTitle>
            {description ? <p className="mt-2 max-w-3xl text-sm text-muted-foreground">{description}</p> : null}
          </div>
          {plan ? (
            <div aria-atomic="true" className="rounded-lg border bg-muted px-3 py-2 text-sm" role="status">
              <span className="text-muted-foreground">Status</span>{' '}
              <span className="font-medium">{plan.status || 'queued'}</span>
            </div>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="space-y-6 p-4 md:p-6">
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="agent-plan-agent">Agent</Label>
            <select
              className="h-10 w-full rounded-md border bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
              disabled={planFieldsDisabled}
              id="agent-plan-agent"
              onChange={(event) => changeAgent(event.target.value)}
              value={agentID}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.slug || agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="agent-plan-site">Payload Site</Label>
            <select
              className="h-10 w-full rounded-md border bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
              disabled={planFieldsDisabled}
              id="agent-plan-site"
              onChange={(event) => {
                const nextSiteID = event.target.value
                const nextSite = payloadSites.find(({ id, slug }) => id === nextSiteID || slug === nextSiteID)
                setSiteID(nextSiteID)
                setCollection((current) => nextSite?.allowedCollections.includes(current)
                  ? current
                  : nextSite?.allowedCollections[0] ?? '')
                clearTargetOptions()
              }}
              value={siteID}
            >
              <option value="" disabled>Select a Payload site</option>
              {payloadSites.map((site) => (
                <option key={site.id} value={site.slug || site.id}>
                  {site.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="grid gap-4 lg:grid-cols-[1fr_220px]">
          <div className="space-y-2">
            <Label htmlFor="agent-plan-objective">Plan objective</Label>
            <select
              className="h-10 w-full rounded-md border bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
              disabled={planFieldsDisabled}
              id="agent-plan-objective"
              onChange={(event) => setObjectiveID(event.target.value)}
              value={objectiveID}
            >
              {planObjectives.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="agent-plan-collection">Collection</Label>
            <select
              className="h-10 w-full rounded-md border bg-background px-3 text-sm disabled:cursor-not-allowed disabled:opacity-50"
              disabled={planFieldsDisabled}
              id="agent-plan-collection"
              onChange={(event) => {
                setCollection(event.target.value)
                clearTargetOptions()
              }}
              value={collection}
            >
              {(selectedSite?.allowedCollections ?? []).map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="space-y-2">
          <Label htmlFor="agent-plan-instructions">Task instructions</Label>
          <Textarea
            aria-describedby="agent-plan-instructions-help"
            disabled={planFieldsDisabled}
            id="agent-plan-instructions"
            onChange={(event) => setInstructions(event.target.value)}
            rows={6}
            value={instructions}
          />
          <p className="text-sm text-muted-foreground" id="agent-plan-instructions-help">
            Refer to blocks by name and files in the selected site’s Media library by exact filename. Put filenames with spaces in quotes.
          </p>
          <MediaManagerLink site={selectedSite} />
        </div>

        <Accordion collapsible type="single">
          <AccordionItem value="advanced">
            <AccordionTrigger>Advanced</AccordionTrigger>
            <AccordionContent className="space-y-4">
              <div className="grid gap-4 lg:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="agent-plan-fields">Allowed fields</Label>
                  <Textarea
                    disabled={planFieldsDisabled}
                    id="agent-plan-fields"
                    onChange={(event) => setAllowedFields(event.target.value)}
                    rows={3}
                    value={allowedFields}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="agent-plan-blocks">Allowed blocks</Label>
                  <Input
                    disabled={planFieldsDisabled}
                    id="agent-plan-blocks"
                    onChange={(event) => setAllowedBlocks(event.target.value)}
                    placeholder="hero, content"
                    value={allowedBlocks}
                  />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="agent-plan-resolvers">Relationship resolvers JSON</Label>
                <Textarea
                  disabled={planFieldsDisabled}
                  id="agent-plan-resolvers"
                  onChange={(event) => setRelationshipResolvers(event.target.value)}
                  placeholder='{"relationshipResolvers":[{"targetPath":"category","collection":"categories","matchField":"slug"}]}'
                  rows={6}
                  value={relationshipResolvers}
                />
              </div>
              <label className="flex items-center gap-2 rounded-lg border bg-muted/40 p-3 text-sm">
                <input
                  checked={demoApproval}
                  className="h-4 w-4 disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={planFieldsDisabled}
                  onChange={(event) => setDemoApproval(event.target.checked)}
                  type="checkbox"
                />
                <span>Request n8n HITL-style approval through Payload when the workflow provides a resume URL.</span>
              </label>
            </AccordionContent>
          </AccordionItem>
        </Accordion>

        {error ? <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive">{error}</div> : null}

        <div className="flex flex-wrap gap-2">
          {plan?.id && planFinished ? (
            <Button disabled={Boolean(approvingTaskID || resolvingTaskID)} onClick={prepareNewPlan} type="button">
              New plan
            </Button>
          ) : (
            <Button disabled={!selectedAgent || !selectedSite || !selectedSite.allowedCollections.includes(collection) || planFieldsDisabled} onClick={submitPlan} type="button">
              {isSubmitting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Send className="mr-2 h-4 w-4" />}
              Start plan
            </Button>
          )}
          <Button disabled={!plan?.id || isPolling} onClick={() => loadTasks()} type="button" variant="secondary">
            <RefreshCcw className={cn('mr-2 h-4 w-4', isPolling && 'animate-spin')} />
            Refresh
          </Button>
          <Button disabled={!plan?.id || planFinished} onClick={() => postPlanAction('pause')} type="button" variant="outline">
            <Pause className="mr-2 h-4 w-4" />
            Pause
          </Button>
          <Button disabled={!plan?.id || planFinished} onClick={() => postPlanAction('resume')} type="button" variant="outline">
            <Play className="mr-2 h-4 w-4" />
            Resume
          </Button>
          <Button disabled={!plan?.id || planFinished} onClick={() => postPlanAction('cancel')} type="button" variant="destructive">
            <Square className="mr-2 h-4 w-4" />
            Cancel
          </Button>
        </div>

        {plan && draftTask?.draftChat && draftAgent ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-sm font-medium text-emerald-700 dark:text-emerald-400" role="status">
              <Check className="h-4 w-4" />
              {draftTask.draftChat.state === 'published' ? 'Page published' :
                draftSite ? `Draft saved to ${draftSite.name}` : 'Remote draft saved'}
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {draftAdminURL ? (
                <a className="text-sm underline" href={draftAdminURL} rel="noreferrer" target="_blank">
                  Open page in admin
                </a>
              ) : null}
              {draftTask.draftChat.state === 'editable' && draftTask.draftChat.reviewURL ? (
                <a className="text-sm underline" href={draftTask.draftChat.reviewURL} rel="noreferrer" target="_blank">
                  Review draft
                </a>
              ) : null}
              {draftTask.draftChat.state === 'editable' ? <MediaManagerLink site={draftSite} /> : null}
            </div>
            <AgentChatClient
              agent={draftAgent}
              description={draftTask.draftChat.state === 'editable'
                ? 'Refer to a block by name or section heading. To reuse a file from the target site’s Media library, give its exact filename. Put filenames with spaces in quotes.'
                : undefined}
              key={`${plan.id}:${draftTask.id}`}
              onTurnSettled={refreshAfterChat}
              readOnly={draftTask.draftChat.state === 'published'}
              sessionsEndpoint={`/api/agent-plans/${encodeURIComponent(plan.id)}/tasks/${encodeURIComponent(draftTask.id)}/draft-sessions`}
              title="Edit page with chat"
            />
          </div>
        ) : null}

        <div className="overflow-hidden rounded-lg border">
          <div className="grid grid-cols-[130px_1fr_170px] border-b bg-muted px-3 py-2 text-xs font-medium uppercase text-muted-foreground">
            <span>Task</span>
            <span>Title</span>
            <span>Status</span>
          </div>
          {tasks.length ? (
            tasks.map((task) => (
              <div key={task.id} className="grid grid-cols-[130px_1fr_170px] items-start gap-3 border-b px-3 py-3 last:border-b-0">
                <span className="truncate text-sm text-muted-foreground">{task.taskID || task.id}</span>
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{task.title || 'Untitled task'}</div>
                  {task.pendingApproval?.prompt ? (
                    <div className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                      {task.pendingApproval.prompt}
                    </div>
                  ) : null}
                  {task.errorMessage ? <div className="mt-1 text-xs text-destructive">{task.errorMessage}</div> : null}
                </div>
                <div className="flex flex-col items-stretch gap-2">
                  <span className={cn('rounded-full border px-2 py-1 text-center text-xs font-medium', getTaskStatusClass(task.status))}>
                    {task.status || 'pending'}
                  </span>
                  {task.status === 'needs-approval' && !task.pendingApproval && task.draftChat?.state !== 'editable' ? (
                    <Button
                      disabled={approvingTaskID === (task.taskID || task.id)}
                      onClick={() => approveTask(task)}
                      size="sm"
                      type="button"
                      variant="secondary"
                    >
                      {approvingTaskID === (task.taskID || task.id) ? (
                        <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Check className="mr-2 h-3.5 w-3.5" />
                      )}
                      {!task.latestRun ? 'Approve draft creation' : 'Approve'}
                    </Button>
                  ) : null}
                  {task.pendingApproval || task.draftChat?.state === 'editable' ? (
                    <div className="grid grid-cols-2 gap-2">
                      <Button
                        disabled={Boolean(resolvingTaskID)}
                        onClick={() => resolveApproval(task, true)}
                        size="sm"
                        type="button"
                        variant="secondary"
                      >
                        {resolvingTaskID === task.id ? (
                          <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Check className="mr-2 h-3.5 w-3.5" />
                        )}
                        {task.draftChat?.state === 'editable' ? 'Publish' : 'Yes'}
                      </Button>
                      <Button
                        disabled={Boolean(resolvingTaskID)}
                        onClick={() => resolveApproval(task, false)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        {task.draftChat?.state === 'editable' ? 'Reject' : 'No'}
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            ))
          ) : (
            <div className="flex items-center gap-2 px-3 py-6 text-sm text-muted-foreground">
              <XCircle className="h-4 w-4" />
              No plan tasks yet.
            </div>
          )}
        </div>

        <Accordion collapsible type="single">
          <AccordionItem value="output-preview">
            <AccordionTrigger>Latest output preview</AccordionTrigger>
            <AccordionContent>
              <pre className="max-h-80 overflow-auto rounded-lg border bg-muted p-3 text-xs text-muted-foreground">
                {outputPreview || 'No output yet.'}
              </pre>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </CardContent>
    </Card>
  )
}
