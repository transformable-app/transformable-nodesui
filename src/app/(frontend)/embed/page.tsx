import {
  DashboardPage,
  generateDashboardMetadata,
  type DashboardPageProps,
} from '@/components/dashboard/DashboardPage'

export const dynamic = 'force-dynamic'

export default function HomeEmbedPage({ searchParams }: DashboardPageProps) {
  return <DashboardPage embedded path="/embed" searchParams={searchParams} slug="home" />
}

export function generateMetadata() {
  return generateDashboardMetadata('home')
}
