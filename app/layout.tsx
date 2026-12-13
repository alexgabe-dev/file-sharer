import { Analytics } from '@vercel/analytics/next'
import type { Metadata, Viewport } from 'next'
import './globals.css'
import { AuthProvider } from '@/lib/auth/auth'

const DRIVE_MODE = process.env.NEXT_PUBLIC_APP_MODE === 'drive'
const API_ORIGIN = (() => { try { return new URL(process.env.NEXT_PUBLIC_API_BASE_URL ?? '').origin } catch { return null } })()

export const metadata: Metadata = DRIVE_MODE
  ? {
      title: 'vizitor tárhely',
      robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false, noimageindex: true } },
      icons: { icon: '/vizitor-icon.svg', apple: '/apple-touch-icon.png' },
      // Added to the iPhone home screen: the vizitor icon and a short name under it.
      // Home screen app: full screen, the content runs under a see-through status bar (safe areas in globals.css).
      appleWebApp: { capable: true, title: 'tárhely', statusBarStyle: 'black-translucent' },
      referrer: 'no-referrer',
    }
  : {
      title: 'Shared Files',
      description: 'A private shared space for uploading, finding, and viewing files.',
      robots: { index: false, follow: false },
    }

export const viewport: Viewport = DRIVE_MODE
  ? { colorScheme: 'dark', themeColor: '#0c0e11', userScalable: true, viewportFit: 'cover' }
  : { colorScheme: 'light dark', themeColor: '#f8f7f3', userScalable: true }

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang={DRIVE_MODE ? 'hu' : 'en'} className={DRIVE_MODE ? 'vz bg-background' : 'bg-background'}>
      <head>
        {API_ORIGIN && <link rel="preconnect" href={API_ORIGIN} crossOrigin="use-credentials" />}
        {DRIVE_MODE && <link rel="preload" href="/fonts/vizitor-regular.woff2" as="font" type="font/woff2" crossOrigin="anonymous" />}
      </head>
      <body>
        <AuthProvider>{children}</AuthProvider>
        {process.env.NODE_ENV === 'production' && !DRIVE_MODE && <Analytics />}
      </body>
    </html>
  )
}
