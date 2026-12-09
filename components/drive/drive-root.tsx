'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { ArrowLeft, ArrowRight, Loader2, Lock } from 'lucide-react'
import { useAuth } from '@/lib/auth/auth'
import { ApiError, type SecondFactorChallenge } from '@/lib/api/client'
import { listSpaces, lockSpace, unlockSpace, type SpaceSummary } from '@/lib/drive/api'
import { LineMotifs, Logo, type Section } from './chrome'
import { DriveWorkspace, type Clipboard } from './workspace'
import { SecondFactorScreen } from './second-factor'

function loginError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return 'Hibás jelszó.'
    if (error.status === 429) return 'Túl sok próbálkozás. Várj egy kicsit.'
    if (error.status === 0) return 'Nincs kapcsolat a szerverrel.'
  }
  return 'Nem sikerült. Próbáld újra.'
}

/** Password screen shared by login, vault unlock and protected share links. */
export function PasswordScreen({ title, subtitle, submitLabel, onSubmit, onBack }: { title: string; subtitle?: string; submitLabel: string; onSubmit: (password: string) => Promise<void>; onBack?: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!password || busy) return
    setBusy(true)
    setError('')
    try { await onSubmit(password) } catch (caught) { setError(loginError(caught)); setPassword(''); input.current?.focus() } finally { setBusy(false) }
  }
  return <main className="relative isolate flex min-h-dvh flex-col overflow-hidden bg-[#0c0e11] px-5 text-[#f1f1ec]">
    <LineMotifs />
    <header className="relative z-10 flex h-20 items-center justify-between">
      <Logo />
      {onBack && <button onClick={onBack} className="flex items-center gap-2 text-sm text-[#92969b] transition hover:text-[#ff5c35]"><ArrowLeft className="size-4" /> Vissza</button>}
    </header>
    <div className="relative z-10 flex flex-1 items-center justify-center pb-24">
      <form onSubmit={submit} className="w-full max-w-[24rem]">
        {subtitle && <p className="vz-eyebrow flex items-center gap-2"><Lock className="size-3" />{subtitle}</p>}
        <h1 className="vz-title mt-4 text-[clamp(2.25rem,7vw,3.25rem)]">{title}</h1>
        <div className="vz-panel mt-8 flex items-center gap-2 p-1.5 transition focus-within:border-[#ff5c3580]">
          <input ref={input} type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoFocus autoComplete="current-password" aria-label="Jelszó" placeholder="Jelszó" aria-invalid={Boolean(error)} aria-describedby={error ? 'pw-error' : undefined} className="h-11 min-w-0 flex-1 bg-transparent px-3 font-mono focus-visible:outline-none text-[0.9375rem] outline-none placeholder:font-sans placeholder:text-[#6b747b]" />
          <button type="submit" disabled={!password || busy} aria-label={submitLabel} className="vz-btn vz-btn-orange h-11 shrink-0 px-4 disabled:opacity-50 disabled:hover:translate-y-0">{busy ? <Loader2 className="size-4 animate-spin" /> : <ArrowRight className="size-4" />}</button>
        </div>
        <p id="pw-error" role="alert" className="mt-3 min-h-5 text-sm text-[#ff7a6b]">{error}</p>
      </form>
    </div>
  </main>
}

const blank = <main className="min-h-dvh bg-[#0c0e11]" />

function readSpaceParam() {
  return typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('s')
}

export function DriveRoot() {
  const auth = useAuth()
  const [spaces, setSpaces] = useState<SpaceSummary[] | null>(null)
  const [activeToken, setActiveToken] = useState<string | null>(readSpaceParam)
  const [failed, setFailed] = useState(false)
  const [clipboard, setClipboard] = useState<Clipboard>(null)
  const [secondFactor, setSecondFactor] = useState<SecondFactorChallenge | null>(null)

  const loadSpaces = useCallback(async () => {
    try { setSpaces(await listSpaces()); setFailed(false) } catch { setFailed(true) }
  }, [])
  useEffect(() => { if (auth.status === 'authenticated') void loadSpaces(); else setSpaces(null) }, [auth.status, loadSpaces])
  useEffect(() => {
    const onPop = () => setActiveToken(readSpaceParam())
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const goTo = useCallback((token: string, nav?: { section: Section; folderId: string | null }) => {
    const params = new URLSearchParams()
    params.set('s', token)
    if (nav && nav.section !== 'drive') params.set('v', nav.section)
    if (nav?.folderId) params.set('f', nav.folderId)
    window.history.pushState(null, '', `${window.location.pathname}?${params.toString()}`)
    setActiveToken(token)
  }, [])

  if (auth.status === 'loading') return blank
  if (auth.status === 'unauthenticated') {
    if (secondFactor) return <SecondFactorScreen challenge={secondFactor} onDone={async () => { await auth.refresh(); setSecondFactor(null) }} onBack={() => setSecondFactor(null)} />
    return <PasswordScreen title="Tárhely" submitLabel="Belépés" onSubmit={async (password) => { const next = await auth.login(password); if (next) setSecondFactor(next) }} />
  }
  if (failed) return <main className="flex min-h-dvh items-center justify-center bg-[#0c0e11] p-6 text-center text-[#f1f1ec]"><div><h1 className="vz-title text-4xl">A tárhely nem érhető el</h1><button onClick={() => void loadSpaces()} className="vz-btn vz-btn-orange mt-6">Újra</button></div></main>
  if (!spaces) return blank

  const fallback = spaces.find((space) => space.kind === 'drive') ?? spaces[0]
  const active = spaces.find((space) => space.token === activeToken) ?? fallback
  if (!active) return <main className="flex min-h-dvh items-center justify-center bg-[#0c0e11] p-6 text-[#f1f1ec]"><h1 className="vz-title text-4xl">Nincs elérhető tárhely</h1></main>

  if (active.locked) {
    const back = fallback && fallback.token !== active.token ? () => goTo(fallback.token) : undefined
    return <PasswordScreen key={active.token} title={active.name} subtitle="Védett mappa" submitLabel="Feloldás" onBack={back} onSubmit={async (password) => { await unlockSpace(active.token, password); await loadSpaces() }} />
  }

  return <DriveWorkspace key={active.token} space={active} spaces={spaces} isOwner={auth.role === 'owner'} onSpace={goTo} clipboard={clipboard} onClipboard={setClipboard}
    onSpacesChanged={async (next) => { await loadSpaces(); if (next) goTo(next); else if (next === null && fallback) goTo(fallback.token) }}
    onLock={async (token) => { try { await lockSpace(token) } finally { if (token === active.token && fallback && fallback.token !== token) goTo(fallback.token); await loadSpaces() } }}
    onLogout={() => { void auth.logout(); window.history.replaceState(null, '', window.location.pathname) }} />
}
