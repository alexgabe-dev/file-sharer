/* global process, URL */
/** @type {import('next').NextConfig} */
const apiOrigin = (() => {
  try { return new URL(process.env.NEXT_PUBLIC_API_BASE_URL ?? '').origin } catch { return '' }
})()
const driveMode = process.env.NEXT_PUBLIC_APP_MODE === 'drive'

// Strict CSP for the drive deployment: only our own origin and the API.
const csp = [
  "default-src 'self'",
  `connect-src 'self' ${apiOrigin}`.trim(),
  `img-src 'self' data: blob: ${apiOrigin}`.trim(),
  `media-src 'self' blob: ${apiOrigin}`.trim(),
  `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === 'production' ? '' : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'none'",
  "object-src 'none'",
].join('; ')

const nextConfig = {
  poweredByHeader: false,
  images: {
    unoptimized: true,
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive, nosnippet, noimageindex' },
          ...(driveMode
            ? [
                { key: 'Referrer-Policy', value: 'no-referrer' },
                { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains' },
                { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), interest-cohort=()' },
                { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
                { key: 'Content-Security-Policy', value: csp },
              ]
            : [{ key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' }]),
        ],
      },
    ]
  },
}

export default nextConfig
