import {
  DashboardPage,
  generateDashboardMetadata,
  type SlugDashboardPageProps,
} from '@/components/dashboard/DashboardPage'

export const dynamic = 'force-dynamic'

export default async function DashboardEmbedPage({ params, searchParams }: SlugDashboardPageProps) {
  const { slug } = await params
  return (
    <DashboardPage
      embedded
      path={`/${encodeURIComponent(slug)}/embed`}
      searchParams={searchParams}
      slug={slug}
    />
  )
}

export async function generateMetadata({ params }: SlugDashboardPageProps) {
  const { slug } = await params
  return generateDashboardMetadata(slug)
}
