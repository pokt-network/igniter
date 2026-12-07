import type { Metadata } from 'next'
import React from 'react'
import Link from 'next/link'
import PageHeader from '@igniter/ui/components/PageHeader'
import PageContent from '@igniter/ui/components/PageContent'
import { Button } from '@igniter/ui/components/button'
import { Settings2Icon } from 'lucide-react'
import { GetAppName } from '@/actions/ApplicationSettings'
import { auth } from '@/auth'
import { UserRole } from '@igniter/db/middleman/enums'
import { NotificationHistorySection } from './NotificationHistorySection'

export const dynamic = 'force-dynamic'

export async function generateMetadata(): Promise<Metadata> {
  const appName = await GetAppName()
  return {
    title: `Notifications - ${appName}`,
  }
}

export default async function Page() {
  // Only the owner configures notification channels; everyone keeps the history.
  const session = await auth()
  const isOwner = session?.user?.role === UserRole.Owner

  return (
    <>
      <PageHeader
        title="Notifications"
        subtitle="History of your supplier, transaction, and import updates."
        actions={
          isOwner ? (
            <Button variant="default" size="sm" asChild>
              <Link href="/app/notifications/manage">
                <Settings2Icon className="h-3.5 w-3.5 mr-1.5" />
                Manage Notifications
              </Link>
            </Button>
          ) : undefined
        }
      />
      <PageContent>
        <NotificationHistorySection />
      </PageContent>
    </>
  )
}
