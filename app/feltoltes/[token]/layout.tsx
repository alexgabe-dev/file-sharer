import type { Metadata } from 'next'
import { headers } from 'next/headers'
import { previewText, requestPreview } from '@/lib/server/public-request'

// Link previews (Messenger, Viber, iMessage) read these: a real title and card instead of a bare token.
export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params
  const { title, description } = previewText(await requestPreview(token))
  // Absolute image URLs on the domain the link was opened on (tarhely.vizitor.hu, not a deployment URL).
  const head = await headers()
  const host = head.get('x-forwarded-host') ?? head.get('host')
  const proto = head.get('x-forwarded-proto') ?? (host?.startsWith('localhost') ? 'http' : 'https')
  return {
    ...(host ? { metadataBase: new URL(`${proto}://${host}`) } : {}),
    title: `${title} – vizitor tárhely`,
    description,
    openGraph: { title, description, siteName: 'vizitor tárhely', type: 'website', locale: 'hu_HU' },
    twitter: { card: 'summary_large_image', title, description },
  }
}

export default function Layout({ children }: { children: React.ReactNode }) {
  return children
}
