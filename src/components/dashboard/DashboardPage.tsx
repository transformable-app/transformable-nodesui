import configPromise from '@payload-config'
import { draftMode, headers as getHeaders } from 'next/headers'
import { redirect } from 'next/navigation'
import { getPayload } from 'payload'
import { cache } from 'react'

import { RenderBlocks } from '@/blocks/RenderBlocks'
import { LivePreviewListener } from '@/components/LivePreviewListener'
import type { Header } from '@/payload-types'
import { canReadDashboard } from '@/utilities/canReadDashboard'
import { generateMeta } from '@/utilities/generateMeta'
import { getCachedGlobal } from '@/utilities/getGlobals'

import PageClient from './PageClient'
import { DashboardPageShell } from './PageShell'

type SearchParams = Record<string, string | string[] | undefined>

export type DashboardPageProps = {
  searchParams: Promise<SearchParams>
}

export type SlugDashboardPageProps = DashboardPageProps & {
  params: Promise<{ slug: string }>
}

const queryDashboard = cache(async (slug: string) => {
  const { isEnabled: draft } = await draftMode()
  const payload = await getPayload({ config: configPromise })
  const headers = await getHeaders()
  const { user } = await payload.auth({ headers })

  const result = await payload.find({
    collection: 'pages',
    depth: 0,
    draft,
    limit: 1,
    pagination: false,
    overrideAccess: true,
    where: {
      slug: { equals: slug },
      ...(draft ? {} : { _status: { equals: 'published' } }),
    },
  })

  const page = result.docs[0]
  return page && (draft || canReadDashboard({ page, user })) ? page : null
})

export async function generateDashboardMetadata(slug: string) {
  return generateMeta({ doc: await queryDashboard(slug) })
}

export async function DashboardPage({
  embedded = false,
  path,
  searchParams: searchParamsPromise,
  slug,
}: DashboardPageProps & {
  embedded?: boolean
  path: string
  slug: string
}) {
  const [page, { isEnabled: draft }, searchParams] = await Promise.all([
    queryDashboard(slug),
    draftMode(),
    searchParamsPromise,
  ])

  if (!page) {
    const returnTo = new URLSearchParams()
    if (embedded) {
      for (const [key, value] of Object.entries(searchParams)) {
        if (value === undefined) continue
        for (const item of Array.isArray(value) ? value : [value]) {
          returnTo.append(key, item)
        }
      }
    }
    const query = returnTo.toString()
    const warning = encodeURIComponent('Please login to view this dashboard.')
    const destination = encodeURIComponent(query ? `${path}?${query}` : path)
    redirect(`/login?warning=${warning}&redirect=${destination}`)
  }

  const { description, layout, title } = page
  const content = (
    <>
      <PageClient />
      {draft && <LivePreviewListener />}

      <section className="space-y-6">
        <section className="overflow-hidden rounded-xl border bg-card p-8 shadow sm:p-10">
          <div className="max-w-4xl space-y-4">
            <h1 className="text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
              {title}
            </h1>
            {description ? <p className="text-lg leading-8 text-muted-foreground">{description}</p> : null}
          </div>
        </section>

        <div className="rounded-xl border bg-card p-4 shadow sm:p-6">
          <RenderBlocks blocks={layout} searchParams={searchParams} />
        </div>
      </section>
    </>
  )

  if (embedded) {
    return <main className="min-w-0 p-4 sm:p-6">{content}</main>
  }

  const headerData: Header = await getCachedGlobal('header', 1)()
  const navItems = (headerData.navItems || []).filter((item) => Boolean(item?.link))

  return (
    <DashboardPageShell headerData={headerData} navItems={navItems}>
      {content}
    </DashboardPageShell>
  )
}
