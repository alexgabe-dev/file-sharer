'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, ArrowRight, ClipboardPaste, Fingerprint, Loader2, Mail, ShieldCheck } from 'lucide-react'
import { startAuthentication, browserSupportsWebAuthn } from '@simplewebauthn/browser'
import { ApiError, loginPasskeyOptions, sendLoginCode, verifyLoginCode, verifyLoginPasskey, type SecondFactorChallenge } from '@/lib/api/client'
import { LineMotifs, Logo } from './chrome'

function failure(error: unknown) {
  if (error instanceof ApiError) {
    switch (error.code) {
      case 'INVALID_CODE': return 'Hibás kód.'
      case 'CODE_EXPIRED': return 'A kód lejárt. Kérj újat.'
      case 'SECOND_FACTOR_EXPIRED': return 'A belépés lejárt. Add meg újra a jelszót.'
      case 'PASSKEY_FAILED': return 'A passkey nem fogadható el.'
      case 'EMAIL_FAILED': return 'A kódot nem sikerült elküldeni. Próbáld újra, vagy használd a passkeyt.'
      case 'RATE_LIMITED': return 'Túl sok próbálkozás. Várj egy kicsit.'
    }
    if (error.status === 0) return 'Nincs kapcsolat a szerverrel.'
  }
  // The browser's own passkey dialog was closed or timed out.
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return 'A passkey-es belépés megszakadt. Próbáld újra.'
  return 'Nem sikerült. Próbáld újra.'
}

/** The 6-digit code in typed, pasted or autofilled text. */
function codeFrom(raw: string) {
  const compact = raw.replace(/(\d)[ \u00a0-](?=\d)/g, '$1')
  const standalone = /(?<!\d)\d{6}(?!\d)/.exec(compact)
  return standalone ? standalone[0] : compact.replace(/\D/g, '').slice(0, 6)
}

/** "Touch ID", "Face ID" or a generic name for the button, guessed from the device. */
function passkeyLabel() {
  if (typeof navigator === 'undefined') return 'passkey'
  const ua = navigator.userAgent
  if (/iPhone|iPad/.test(ua)) return 'Face ID / Touch ID'
  if (/Macintosh/.test(ua)) return 'Touch ID'
  if (/Windows/.test(ua)) return 'Windows Hello'
  if (/Android/.test(ua)) return 'ujjlenyomat'
  return 'passkey'
}

/** Second step of the owner sign-in: a passkey (fingerprint / Face ID) or the e-mailed 6-digit code. */
export function SecondFactorScreen({ challenge, onDone, onBack }: { challenge: SecondFactorChallenge; onDone: () => Promise<void>; onBack: () => void }) {
  const hasPasskey = challenge.methods.includes('passkey') && browserSupportsWebAuthn()
  const hasEmail = challenge.methods.includes('email')
  const [mode, setMode] = useState<'passkey' | 'email'>(hasPasskey ? 'passkey' : 'email')
  const [code, setCode] = useState('')
  const [sent, setSent] = useState(challenge.emailSent)
  const [cooldown, setCooldown] = useState(challenge.emailSent ? 30 : 0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const label = passkeyLabel()

  useEffect(() => {
    if (cooldown <= 0) return
    const timer = setTimeout(() => setCooldown((value) => value - 1), 1000)
    return () => clearTimeout(timer)
  }, [cooldown])

  const finish = useCallback(async (run: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try { await run(); await onDone() } catch (caught) {
      setError(failure(caught))
      if (caught instanceof ApiError && caught.code === 'SECOND_FACTOR_EXPIRED') setTimeout(onBack, 1800)
      setBusy(false)
      return false
    }
    return true
  }, [onBack, onDone])

  const usePasskey = () => finish(async () => {
    const options = await loginPasskeyOptions(challenge.ticket)
    const response = await startAuthentication({ optionsJSON: options as Parameters<typeof startAuthentication>[0]['optionsJSON'] })
    await verifyLoginPasskey(challenge.ticket, response)
  })

  const send = async () => {
    setBusy(true)
    setError('')
    try { await sendLoginCode(challenge.ticket); setSent(true); setCooldown(30); setMode('email'); setTimeout(() => input.current?.focus(), 0) } catch (caught) { setError(failure(caught)) } finally { setBusy(false) }
  }

  const submitCode = async (value: string) => {
    if (value.length !== 6 || busy) return
    const ok = await finish(() => verifyLoginCode(challenge.ticket, value))
    if (!ok) { setCode(''); input.current?.focus() }
  }
  const onCode = (raw: string) => {
    // A whole copied line ("Ellenőrző kód: 123 456") works too: take the 6-digit code from it.
    const digits = codeFrom(raw)
    setCode(digits)
    // Pasted or autofilled from the e-mail: go on without a click.
    if (digits.length === 6) void submitCode(digits)
  }
  const canPaste = typeof navigator !== 'undefined' && Boolean(navigator.clipboard?.readText)
  const paste = async () => {
    setError('')
    try {
      const digits = codeFrom(await navigator.clipboard.readText())
      if (digits.length === 6) onCode(digits)
      else { setError('A vágólapon nincs 6 számjegyű kód.'); input.current?.focus() }
    } catch { input.current?.focus() }
  }
  const submit = (event: FormEvent) => { event.preventDefault(); void submitCode(code) }

  return <main className="relative isolate flex min-h-dvh flex-col overflow-hidden bg-[#0c0e11] px-5 text-[#f1f1ec]">
    <LineMotifs />
    <header className="relative z-10 flex h-20 items-center justify-between">
      <Logo />
      <button onClick={onBack} className="flex items-center gap-2 text-sm text-[#92969b] transition hover:text-[#ff5c35]"><ArrowLeft className="size-4" /> Vissza</button>
    </header>
    <div className="relative z-10 flex flex-1 items-center justify-center pb-24">
      <div className="w-full max-w-[24rem]">
        <p className="vz-eyebrow flex items-center gap-2"><ShieldCheck className="size-3" />Második lépés</p>
        <h1 className="vz-title mt-4 text-[clamp(2.25rem,7vw,3.25rem)]">Igazold, hogy te vagy</h1>

        {mode === 'passkey' && hasPasskey && <div className="mt-8">
          <button onClick={() => void usePasskey()} disabled={busy} autoFocus className="vz-btn vz-btn-orange h-12 w-full justify-center gap-2.5 text-[0.9375rem] disabled:opacity-60">
            {busy ? <Loader2 className="size-4 animate-spin" /> : <Fingerprint className="size-[18px]" />} Belépés: {label}
          </button>
          <p className="mt-3 text-sm text-[#7d878e]">A gépeden vagy telefonodon tárolt passkey-jel: ujjlenyomat, arcfelismerés vagy a készülék kódja.</p>
          {hasEmail && <button onClick={() => (sent ? setMode('email') : void send())} disabled={busy} className="mt-6 flex items-center gap-2 text-sm text-[#9aa4aa] transition hover:text-[#ff5c35] disabled:opacity-50"><Mail className="size-4" /> Inkább kód e-mailben{challenge.email ? ` (${challenge.email})` : ''}</button>}
        </div>}

        {mode === 'email' && hasEmail && <form onSubmit={submit} className="mt-8">
          <p className="text-sm text-[#a8aeb2]">{sent ? <>Elküldtük a 6 számjegyes kódot ide: <span className="text-[#eef1f2]">{challenge.email}</span>. 10 percig érvényes.</> : <>Küldünk egy 6 számjegyes kódot ide: <span className="text-[#eef1f2]">{challenge.email}</span>.</>}</p>
          {sent ? <>
            <div className="vz-panel mt-4 flex items-center gap-2 p-1.5 transition focus-within:border-[#ff5c3580]">
              <input ref={input} value={code} onChange={(event) => onCode(event.target.value)} autoFocus inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]*" aria-label="Ellenőrző kód" placeholder="••••••" aria-invalid={Boolean(error)} aria-describedby={error ? 'code-error' : undefined}
                className="h-11 min-w-0 flex-1 bg-transparent px-3 text-center font-mono text-[1.375rem] tracking-[0.45em] outline-none placeholder:text-[#4a5157] focus-visible:outline-none" />
              <button type="submit" disabled={code.length !== 6 || busy} aria-label="Belépés" className="vz-btn vz-btn-orange h-11 shrink-0 px-4 disabled:opacity-50 disabled:hover:translate-y-0">{busy ? <Loader2 className="size-4 animate-spin" /> : <ArrowRight className="size-4" />}</button>
            </div>
            <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 text-sm">
              <button type="button" onClick={() => void send()} disabled={busy || cooldown > 0} className="text-[#9aa4aa] transition hover:text-[#ff5c35] disabled:opacity-50 disabled:hover:text-[#9aa4aa]">{cooldown > 0 ? `Új kód ${cooldown} mp múlva` : 'Új kód küldése'}</button>
              {canPaste && <button type="button" onClick={() => void paste()} disabled={busy} className="flex items-center gap-1.5 text-[#9aa4aa] transition hover:text-[#ff5c35] disabled:opacity-50"><ClipboardPaste className="size-4" /> Beillesztés</button>}
              {hasPasskey && <button type="button" onClick={() => { setError(''); setMode('passkey') }} className="flex items-center gap-1.5 text-[#9aa4aa] transition hover:text-[#ff5c35]"><Fingerprint className="size-4" /> {label}</button>}
            </div>
          </> : <button type="button" onClick={() => void send()} disabled={busy} className="vz-btn vz-btn-orange mt-4 h-12 w-full justify-center gap-2 disabled:opacity-60">{busy ? <Loader2 className="size-4 animate-spin" /> : <Mail className="size-4" />} Kód küldése</button>}
        </form>}

        {!hasPasskey && !hasEmail && <p className="mt-8 text-sm text-[#a8aeb2]">Ez a böngésző nem támogatja a passkeyt. Lépj be egy másik böngészőből vagy eszközről.</p>}
        <p id="code-error" role="alert" className="mt-3 min-h-5 text-sm text-[#ff7a6b]">{error}</p>
      </div>
    </div>
  </main>
}
