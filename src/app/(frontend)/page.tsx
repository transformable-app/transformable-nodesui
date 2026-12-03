import {
  DashboardPage,
  generateDashboardMetadata,
  type DashboardPageProps,
} from '@/components/dashboard/DashboardPage'

export const dynamic = 'force-dynamic'

export default function HomePage({ searchParams }: DashboardPageProps) {
  return <DashboardPage path="/" searchParams={searchParams} slug="home" />
}

export function generateMetadata() {
  return generateDashboardMetadata('home')
}
