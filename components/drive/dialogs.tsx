'use client'

import { Dialog } from '@base-ui/react/dialog'
import { AlertTriangle, BarChart3, Check, ChevronRight, Copy, Download, QrCode, HardDrive, Inbox, Link2, Loader2, Lock, LockOpen, ShieldAlert, Trash2, Upload } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Folder } from '@/lib/files/types'
import { FolderGlyph } from './file-icon'
import { compareNames, formatExpiry } from '@/lib/drive/format'
import { createRequest, createShare, createVault, deleteVault, listFolders, listRequests, listShares, unlockSpace, requestUrl, revokeRequest, revokeShare, shareUrl, updateShare, updateVault, type ShareLink, type SpaceSummary, type UploadRequest } from '@/lib/drive/api'
import { errorMessage } from '@/lib/drive/errors'
import { DEFAULT_LIMIT, LimitSelect, LinkQr, LinkStats, limitOf } from './share-extras'

export function Modal({ open, onOpenChange, title, description, children, wide = false, initialFocus }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; description?: ReactNode; children: ReactNode; wide?: boolean | 'xl'; initialFocus?: React.RefObject<HTMLElement | null> }) {
  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/60 backdrop-blur-[3px] transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0" />
      <Dialog.Popup initialFocus={initialFocus} data-sheet={wide ? '' : undefined} className={`vz-modal confirm-pop fixed left-1/2 top-1/2 z-50 max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-[12px] border border-border bg-popover p-6 text-card-foreground shadow-[0_30px_80px_-20px_#000] outline-none focus-visible:outline-none ${wide === 'xl' ? 'max-w-2xl' : wide ? 'max-w-lg' : 'max-w-sm'}`}>
        <Dialog.Title className="vz-title text-[1.65rem]">{title}</Dialog.Title>
        {description && <Dialog.Description className="mt-1.5 text-sm leading-6 text-muted-foreground">{description}</Dialog.Description>}
        {children}
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>
}

const buttonBase = 'vz-btn disabled:pointer-events-none disabled:opacity-50'
export const primaryButton = `${buttonBase} vz-btn-orange`
export const secondaryButton = `${buttonBase} border-[#ffffff26] text-[#d9dee1] hover:bg-[#ffffff0a]`

export function NameDialog({ open, onOpenChange, title, label, initial = '', submitLabel, onSubmit }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; label: string; initial?: string; submitLabel: string; onSubmit: (name: string) => Promise<void> | void }) {
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    setName(initial)
    setBusy(false)
    // Select the stem, not the extension, like every desktop file manager.
    window.requestAnimationFrame(() => {
      const input = inputRef.current
      if (!input) return
      const dot = initial.lastIndexOf('.')
      input.setSelectionRange(0, dot > 0 ? dot : initial.length)
    })
  }, [open, initial])
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    const trimmed = name.trim()
    if (!trimmed || busy) return
    setBusy(true)
    // A failed submit keeps the dialog open; the caller already showed the error.
    try { await onSubmit(trimmed); onOpenChange(false) } catch { /* shown by caller */ } finally { setBusy(false) }
  }
  return <Modal open={open} onOpenChange={onOpenChange} title={title} initialFocus={inputRef}>
    <form onSubmit={submit}>
      <label className="mt-4 block text-sm font-medium" htmlFor="drive-name">{label}</label>
      <input ref={inputRef} id="drive-name" value={name} maxLength={255} onChange={(event) => setName(event.target.value)} autoComplete="off" className="mt-2 h-11 w-full rounded-[6px] border border-input bg-[#0c0e11] px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      <div className="mt-6 flex justify-end gap-2"><Dialog.Close className={secondaryButton}>Mégse</Dialog.Close><button type="submit" disabled={!name.trim() || busy} className={primaryButton}>{busy && <Loader2 className="size-4 animate-spin" />}{submitLabel}</button></div>
    </form>
  </Modal>
}

export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel, destructive = true, onConfirm }: { open: boolean; onOpenChange: (open: boolean) => void; title: string; description: ReactNode; confirmLabel: string; destructive?: boolean; onConfirm: () => Promise<void> | void }) {
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) setBusy(false) }, [open])
  return <Modal open={open} onOpenChange={onOpenChange} title={title} description={description}>
    {destructive && <div className="absolute right-6 top-6 flex size-9 items-center justify-center rounded-xl bg-destructive/10 text-destructive"><AlertTriangle className="size-4.5" /></div>}
    <div className="mt-6 flex justify-end gap-2"><Dialog.Close className={secondaryButton}>Mégse</Dialog.Close><button disabled={busy} onClick={async () => { setBusy(true); try { await onConfirm(); onOpenChange(false) } catch { /* shown by caller */ } finally { setBusy(false) } }} className={`${buttonBase} ${destructive ? 'bg-[#e5484d] text-white hover:bg-[#f2555a]' : 'vz-btn-orange'}`}>{busy && <Loader2 className="size-4 animate-spin" />}{confirmLabel}</button></div>
  </Modal>
}

/**
 * Folder picker: choose a place (the drive or a protected folder), browse its tree and move into
 * the current location. A locked protected folder is unlocked right here with its password.
 */
export function MoveDialog({ open, onOpenChange, folders, movingFolderIds, sourceFolderIds, startFolderId, count, rootLabel = 'Saját meghajtó', places = [], currentToken, startToken, onUnlocked, onMove }: { open: boolean; onOpenChange: (open: boolean) => void; folders: Folder[]; movingFolderIds: string[]; sourceFolderIds: Array<string | null>; startFolderId: string | null; count: number; rootLabel?: string; places?: SpaceSummary[]; currentToken?: string; startToken?: string; onUnlocked?: () => void; onMove: (targetId: string | null, targetToken?: string) => Promise<void> }) {
  const [place, setPlace] = useState<string | undefined>(startToken ?? currentToken)
  const [location, setLocation] = useState<string | null>(startFolderId)
  const [busy, setBusy] = useState(false)
  const [other, setOther] = useState<{ token: string; folders: Folder[] } | null>(null)
  const [opened, setOpened] = useState<Set<string>>(new Set())
  const [password, setPassword] = useState('')
  const [unlockError, setUnlockError] = useState<string | null>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    const initial = startToken ?? currentToken
    setPlace(initial); setLocation(initial === currentToken ? startFolderId : null); setBusy(false); setOther(null); setPassword(''); setUnlockError(null)
  }, [open, startFolderId, startToken, currentToken])
  const across = place !== undefined && place !== currentToken
  const target = places.find((item) => item.token === place)
  const locked = across && Boolean(target?.locked) && !opened.has(place!)
  const loading = across && !locked && other?.token !== place
  useEffect(() => {
    if (!open || !across || locked || other?.token === place) return
    let live = true
    listFolders(place!).then((rows) => { if (live) setOther({ token: place!, folders: rows.map((row) => ({ id: row.id, name: row.name, tone: '', parentId: row.parentId ?? null })) }) }).catch((err) => { if (live) setUnlockError(errorMessage(err)) })
    return () => { live = false }
  }, [open, across, locked, place, other?.token])
  const tree = across ? (other?.token === place ? other.folders : []) : folders
  const byId = useMemo(() => new Map(tree.map((folder) => [folder.id, folder])), [tree])
  // A folder can never move into itself or a descendant: hide that whole subtree.
  const blocked = useMemo(() => {
    const out = new Set(across ? [] : movingFolderIds)
    let grew = true
    while (grew) { grew = false; for (const folder of tree) if (folder.parentId && out.has(folder.parentId) && !out.has(folder.id)) { out.add(folder.id); grew = true } }
    return out
  }, [tree, movingFolderIds, across])
  const children = useMemo(() => tree.filter((folder) => (folder.parentId ?? null) === location && !blocked.has(folder.id)).sort((a, b) => compareNames(a.name, b.name)), [tree, location, blocked])
  // Everything selected already lives here: moving would change nothing.
  const alreadyHere = !across && sourceFolderIds.length > 0 && sourceFolderIds.every((id) => id === location)
  const trail: Folder[] = []
  for (let cursor = location ? byId.get(location) : undefined; cursor; cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined) trail.unshift(cursor)
  const choose = (token: string) => { if (token === place) return; setPlace(token); setLocation(token === currentToken ? startFolderId : null); setPassword(''); setUnlockError(null); window.requestAnimationFrame(() => passwordRef.current?.focus()) }
  const unlock = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!place || !password || busy) return
    setBusy(true); setUnlockError(null)
    try { await unlockSpace(place, password); setOpened((value) => new Set(value).add(place)); setPassword(''); onUnlocked?.() } catch (err) { setUnlockError(errorMessage(err)) } finally { setBusy(false) }
  }
  const placeLabel = (item: SpaceSummary) => item.kind === 'drive' ? 'Saját meghajtó' : item.name
  const rootName = across ? (target ? placeLabel(target) : '') : rootLabel
  const RootIcon = across && target?.kind !== 'drive' ? Lock : HardDrive
  return <Modal open={open} onOpenChange={onOpenChange} title={`${count} elem áthelyezése`} wide>
    {places.length > 1 && <div role="tablist" aria-label="Hová" className="mt-4 flex flex-wrap gap-1.5">
      {places.map((item) => {
        const active = item.token === place
        const isLocked = item.locked && !opened.has(item.token)
        return <button key={item.token} role="tab" aria-selected={active} onClick={() => choose(item.token)} className={`inline-flex h-9 items-center gap-2 rounded-[6px] border px-3 text-sm transition ${active ? 'border-[#ff5c35] bg-[#ff5c3514] text-[#f1f1ec]' : 'border-border text-muted-foreground hover:border-[#ffffff2e] hover:text-foreground'}`}>
          {item.kind === 'drive' ? <HardDrive className="size-4" /> : isLocked ? <Lock className="size-4 text-[#6b747b]" /> : <LockOpen className="size-4 text-[#ff5c35]" />}{placeLabel(item)}{item.token === currentToken && <span className="text-xs text-muted-foreground">· itt vagy</span>}
        </button>
      })}
    </div>}
    {locked ? <form onSubmit={unlock} className="mt-3 flex h-[calc(16rem+2.75rem+0.75rem)] flex-col items-center justify-center rounded-[10px] border border-border bg-[#111419] px-6 text-center">
      <span className="flex size-11 items-center justify-center rounded-full bg-[#ff5c3514] text-[#ff5c35]"><Lock className="size-5" /></span>
      <p className="mt-3 font-medium">{target?.name} zárolva van</p>
      <p className="mt-1 text-sm text-muted-foreground">Add meg a jelszavát, és utána kiválaszthatod, melyik mappájába kerüljenek.</p>
      <div className="mt-4 flex w-full max-w-sm gap-2">
        <input ref={passwordRef} type="password" value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Jelszó" autoComplete="current-password" aria-label={`${target?.name} jelszava`} className="h-10 min-w-0 flex-1 rounded-[6px] border border-input bg-[#0c0e11] px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
        <button type="submit" disabled={!password || busy} className={primaryButton}>{busy && <Loader2 className="size-4 animate-spin" />}Feloldás</button>
      </div>
      {unlockError && <p role="alert" className="mt-2 text-sm text-destructive">{unlockError}</p>}
    </form> : <>
      <nav aria-label="Hely" className="vz-path mt-3 flex flex-wrap items-center gap-1 px-2 py-1.5">
        <button onClick={() => setLocation(null)} className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 font-medium hover:bg-secondary"><RootIcon className="size-4" /> {rootName}</button>
        {trail.map((folder) => <span key={folder.id} className="inline-flex items-center gap-1"><ChevronRight className="size-3.5 text-muted-foreground" /><button onClick={() => setLocation(folder.id)} className="rounded-lg px-2 py-1 font-medium hover:bg-secondary">{folder.name}</button></span>)}
      </nav>
      <ul className="mt-3 h-64 overflow-y-auto rounded-[10px] border border-border bg-[#111419] p-1">
        {loading ? <li className="flex h-full items-center justify-center text-muted-foreground"><Loader2 className="size-5 animate-spin" /></li>
          : children.length === 0 ? <li className="flex h-full items-center justify-center text-sm text-muted-foreground">Nincsenek almappák</li>
          : children.map((folder) => <li key={folder.id}><button onClick={() => setLocation(folder.id)} className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm hover:bg-[#ff5c3512]"><FolderGlyph className="h-5 w-[25px]" /><span className="min-w-0 flex-1 truncate">{folder.name}</span><ChevronRight className="size-4 text-muted-foreground" /></button></li>)}
      </ul>
    </>}
    {across && target?.kind !== 'drive' && !locked && <p className="mt-3 text-xs leading-relaxed text-muted-foreground">Védett mappába kerülnek: a megosztó és fájlkérő linkjeik megszűnnek, és csak a mappa jelszavával lesznek elérhetők.</p>}
    <div className="mt-5 flex flex-wrap justify-end gap-2">{alreadyHere && <span className="mr-auto self-center text-sm text-muted-foreground max-sm:basis-full">Már ebben a mappában van.</span>}<Dialog.Close className={secondaryButton}>Mégse</Dialog.Close><button disabled={busy || alreadyHere || locked || loading} onClick={async () => { setBusy(true); try { await onMove(location, across ? place : undefined); onOpenChange(false) } catch { /* shown by caller */ } finally { setBusy(false) } }} className={primaryButton}>{busy && !locked && <Loader2 className="size-4 animate-spin" />}Áthelyezés ide</button></div>
  </Modal>
}

const expiryOptions: Array<{ label: string; days: number | null }> = [
  { label: '1 nap', days: 1 }, { label: '7 nap', days: 7 }, { label: '30 nap', days: 30 }, { label: 'Soha', days: null },
]

export type ShareTarget = { kind: 'file' | 'folder'; id: string; name: string }

export function ShareDialog({ open, onOpenChange, spaceToken, target, notify }: { open: boolean; onOpenChange: (open: boolean) => void; spaceToken: string; target: ShareTarget | null; notify: (message: string) => void }) {
  const [links, setLinks] = useState<ShareLink[] | null>(null)
  const [days, setDays] = useState<number | null>(7)
  const [password, setPassword] = useState('')
  const [allowDownload, setAllowDownload] = useState(true)
  const [allowUpload, setAllowUpload] = useState(false)
  const [limit, setLimit] = useState(DEFAULT_LIMIT)
  const [panel, setPanel] = useState<{ id: string; kind: 'qr' | 'stats' } | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  useEffect(() => {
    if (!open || !target) return
    let active = true
    setLinks(null); setPassword(''); setDays(7); setAllowDownload(true); setAllowUpload(false); setLimit(DEFAULT_LIMIT); setPanel(null); setError('')
    listShares(spaceToken).then((all) => { if (active) setLinks(all.filter((link) => link.targetId === target.id)) }).catch(() => { if (active) { setLinks([]); setError('A linkek nem tölthetők be.') } })
    return () => { active = false }
  }, [open, target, spaceToken])

  const copy = async (link: ShareLink) => {
    const url = shareUrl(link.token)
    try { await navigator.clipboard.writeText(url) } catch { window.prompt('Link másolása:', url) }
    setCopied(link.id)
    notify('Link vágólapra másolva')
    window.setTimeout(() => setCopied(''), 1800)
  }

  const create = async () => {
    if (!target) return
    setBusy(true); setError('')
    try {
      const { share } = await createShare(spaceToken, target.kind === 'file' ? { fileId: target.id } : { folderId: target.id }, { expiresInDays: days, password: password || null, allowDownload, ...(target.kind === 'folder' ? { allowUpload, maxUploadFiles: limit.files, maxUploadBytes: limit.bytes } : {}) })
      setLinks((current) => [share, ...(current ?? [])])
      setPassword('')
      await copy(share)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }

  const patch = async (link: ShareLink, options: Parameters<typeof updateShare>[2]) => {
    try {
      const { share } = await updateShare(spaceToken, link.id, options)
      setLinks((current) => current?.map((item) => (item.id === share.id ? share : item)) ?? null)
    } catch (err) { notify(errorMessage(err)) }
  }

  const revoke = async (link: ShareLink) => {
    try { await revokeShare(spaceToken, link.id); setLinks((current) => current?.filter((item) => item.id !== link.id) ?? null); notify('Link visszavonva') } catch { notify('A visszavonás nem sikerült.') }
  }

  return <Modal open={open} onOpenChange={onOpenChange} wide title={`„${target?.name ?? ''}” megosztása`}>
    <div className="mt-5 rounded-[10px] border border-border bg-[#111419] p-4">
      <p className="vz-eyebrow">Új link</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-medium text-muted-foreground">Lejárat
          <select value={days ?? 'never'} onChange={(event) => setDays(event.target.value === 'never' ? null : Number(event.target.value))} className="mt-1.5 h-10 w-full rounded-[6px] border border-input bg-[#0c0e11] px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {expiryOptions.map((option) => <option key={option.label} value={option.days ?? 'never'}>{option.label}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium text-muted-foreground">Jelszó
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={4} placeholder="Nincs jelszó" className="mt-1.5 h-10 w-full rounded-[6px] border border-input bg-[#0c0e11] px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring" />
        </label>
      </div>
      <fieldset className="mt-4">
        <legend className="text-xs font-medium text-muted-foreground">Mit tehetnek a link birtokosai?</legend>
        <p className="mt-1.5 text-xs text-muted-foreground">Megnézni mindig meg tudják.</p>
        <div className="mt-2 divide-y divide-border overflow-hidden rounded-[8px] border border-border bg-[#0c0e11]">
          <PermissionToggle checked={allowDownload} onChange={setAllowDownload} icon={<Download className="size-4" />} title="Letöltés engedélyezése" hint="Az eredeti fájlokat és a ZIP-et is letölthetik." />
          {target?.kind === 'folder' && <PermissionToggle checked={allowUpload} onChange={setAllowUpload} icon={<Upload className="size-4" />} title="Feltöltés engedélyezése" hint="Fájlokat tölthetnek fel ebbe a mappába és az almappáiba. Törölni, átnevezni vagy felülírni semmit nem tudnak." />}
        </div>
        {allowUpload && target?.kind === 'folder' && <label className="mt-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">Feltöltési keret a linkre<LimitSelect value={limit.id} onChange={setLimit} /></label>}
        {allowUpload && target?.kind === 'folder' && !password && <p className="mt-2 flex items-start gap-1.5 text-xs leading-relaxed text-[#f2b36b]"><ShieldAlert className="mt-px size-3.5 shrink-0" />Feltöltést engedő linkhez érdemes jelszót és lejáratot adni: aki a linket megkapja, a tárhelyedre tölthet fel.</p>}
      </fieldset>
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <button onClick={create} disabled={busy || (password.length > 0 && password.length < 4)} className={`${primaryButton} mt-4 w-full`}>{busy ? <Loader2 className="size-4 animate-spin" /> : <Link2 className="size-4" />}Link létrehozása</button>
    </div>

    <div className="mt-5">
      <p className="vz-eyebrow">Aktív linkek</p>
      {links === null ? <div className="mt-3 h-14 animate-pulse rounded-xl bg-secondary" /> : links.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">Nincs aktív link.</p> : <ul className="mt-3 space-y-2">{links.map((link) => <li key={link.id} className="rounded-[10px] border border-border bg-[#111419] p-3">
        <div className="flex items-center gap-2">
          <input readOnly value={shareUrl(link.token)} onFocus={(event) => event.currentTarget.select()} aria-label="Megosztási link" className="h-9 min-w-0 flex-1 rounded-lg bg-secondary px-2.5 font-mono text-xs outline-none" />
          <button onClick={() => setPanel((current) => current?.id === link.id && current.kind === 'qr' ? null : { id: link.id, kind: 'qr' })} aria-label="QR-kód" aria-pressed={panel?.id === link.id && panel.kind === 'qr'} title="QR-kód" className={`flex size-9 shrink-0 items-center justify-center rounded-lg border border-border hover:bg-secondary ${panel?.id === link.id && panel.kind === 'qr' ? 'bg-secondary text-accent' : ''}`}><QrCode className="size-4" /></button>
          <button onClick={() => setPanel((current) => current?.id === link.id && current.kind === 'stats' ? null : { id: link.id, kind: 'stats' })} aria-label="Statisztika" aria-pressed={panel?.id === link.id && panel.kind === 'stats'} title="Statisztika" className={`flex size-9 shrink-0 items-center justify-center rounded-lg border border-border hover:bg-secondary ${panel?.id === link.id && panel.kind === 'stats' ? 'bg-secondary text-accent' : ''}`}><BarChart3 className="size-4" /></button>
          <button onClick={() => copy(link)} aria-label="Link másolása" className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border hover:bg-secondary">{copied === link.id ? <Check className="size-4 text-accent" /> : <Copy className="size-4" />}</button>
          <button onClick={() => revoke(link)} aria-label="Link visszavonása" className="flex size-9 shrink-0 items-center justify-center rounded-lg text-destructive hover:bg-destructive/10"><Trash2 className="size-4" /></button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{formatExpiry(link.expiresAt)}</span>
          {link.hasPassword && <span className="inline-flex items-center gap-1"><Lock className="size-3" /> Jelszóval védett</span>}
          <span>{link.accessCount} megnyitás</span>
          {link.allowUpload && <span className="inline-flex items-center gap-1"><Upload className="size-3" /> {link.uploadCount}{link.maxUploadFiles !== null ? ` / ${link.maxUploadFiles}` : ''} feltöltés</span>}
          {link.downloadCount > 0 && <span className="inline-flex items-center gap-1"><Download className="size-3" /> {link.downloadCount} letöltés</span>}
          <span className="ml-auto inline-flex flex-wrap items-center gap-x-3 gap-y-1">
            <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={link.allowDownload} onChange={(event) => patch(link, { allowDownload: event.target.checked })} className="size-3.5 accent-[var(--accent)]" /> Letölthető</label>
            {link.kind === 'folder' && <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={link.allowUpload} onChange={(event) => patch(link, { allowUpload: event.target.checked })} className="size-3.5 accent-[var(--accent)]" /> Feltölthető</label>}
          </span>
          {link.hasPassword && <button onClick={() => patch(link, { password: null })} className="underline-offset-2 hover:underline">Jelszó törlése</button>}
        </div>
        {link.allowUpload && <label className="mt-2 flex items-center justify-between gap-3 text-xs text-muted-foreground">Feltöltési keret<LimitSelect value={limitOf(link)?.id ?? 'custom'} onChange={(next) => patch(link, { maxUploadFiles: next.files, maxUploadBytes: next.bytes })} /></label>}
        {panel?.id === link.id && (panel.kind === 'qr' ? <LinkQr url={shareUrl(link.token)} name={link.targetName} /> : <LinkStats spaceToken={spaceToken} link={link} />)}
      </li>)}</ul>}
    </div>
    <div className="mt-6 flex justify-end"><Dialog.Close className={secondaryButton}>Kész</Dialog.Close></div>
  </Modal>
}

function PermissionToggle({ checked, onChange, icon, title, hint }: { checked: boolean; onChange: (value: boolean) => void; icon: ReactNode; title: string; hint: string }) {
  return <label className="flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors hover:bg-[#ffffff05]">
    <span className={`mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[6px] ${checked ? 'bg-[#ff5c351f] text-accent' : 'bg-secondary text-muted-foreground'}`}>{icon}</span>
    <span className="min-w-0 flex-1"><span className="block text-sm text-foreground">{title}</span><span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{hint}</span></span>
    <input type="checkbox" role="switch" checked={checked} onChange={(event) => onChange(event.target.checked)} className="vz-switch mt-1 shrink-0" />
  </label>
}

export type ShortcutGroup = { title: string; items: Array<[keys: string[], label: string]> }

export function ShortcutsDialog({ open, onOpenChange, groups }: { open: boolean; onOpenChange: (open: boolean) => void; groups: ShortcutGroup[] }) {
  return <Modal open={open} onOpenChange={onOpenChange} title="Billentyűparancsok" wide="xl">
    <div className="mt-5 grid gap-x-8 gap-y-6 sm:grid-cols-2">
      {groups.map((group) => <section key={group.title}>
        <h3 className="vz-eyebrow mb-2">{group.title}</h3>
        <dl className="space-y-1.5">
          {group.items.map(([keys, label]) => <div key={label} className="flex items-center justify-between gap-4 whitespace-nowrap text-sm">
            <dt className="text-[#c9ced1]">{label}</dt>
            <dd className="flex shrink-0 gap-1">{keys.map((key) => <kbd key={key} className="min-w-6 rounded-[4px] border border-[#ffffff1f] bg-[#ffffff08] px-1.5 py-0.5 text-center font-mono text-[0.6875rem] text-[#e5e8ea] shadow-[inset_0_-1px_0_#ffffff14]">{key}</kbd>)}</dd>
          </div>)}
        </dl>
      </section>)}
    </div>
  </Modal>
}

const field = 'mt-1.5 h-10 w-full rounded-[6px] border border-input bg-[#0c0e11] px-2.5 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'

export async function copyText(text: string) {
  try { await navigator.clipboard.writeText(text) } catch { window.prompt('Link másolása:', text) }
}

/** Upload request: a link others can upload into, without seeing anything. */
export function RequestDialog({ open, onOpenChange, spaceToken, folder, notify, onChange }: { open: boolean; onOpenChange: (open: boolean) => void; spaceToken: string; folder: { id: string | null; name: string } | null; notify: (message: string) => void; onChange?: () => void }) {
  const [links, setLinks] = useState<UploadRequest[] | null>(null)
  const [title, setTitle] = useState('')
  const [message, setMessage] = useState('')
  const [days, setDays] = useState<number | null>(30)
  const [password, setPassword] = useState('')
  const [imagesOnly, setImagesOnly] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')
  const folderId = folder?.id ?? null

  useEffect(() => {
    if (!open || !folder) return
    let active = true
    setLinks(null); setTitle(folder.name); setMessage(''); setPassword(''); setDays(30); setImagesOnly(true); setError('')
    listRequests(spaceToken).then((all) => { if (active) setLinks(all.filter((link) => link.folderId === folderId)) }).catch(() => { if (active) { setLinks([]); setError('A linkek nem tölthetők be.') } })
    return () => { active = false }
  }, [open, folder, folderId, spaceToken])

  const copy = async (link: UploadRequest) => {
    await copyText(requestUrl(link.token))
    setCopied(link.id); notify('Link vágólapra másolva')
    window.setTimeout(() => setCopied(''), 1800)
  }
  const create = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!title.trim() || busy) return
    setBusy(true); setError('')
    try {
      const { request } = await createRequest(spaceToken, { title: title.trim(), message: message.trim() || undefined, folderId, password: password || undefined, expiresInDays: days, imagesOnly })
      setLinks((current) => [request, ...(current ?? [])])
      setPassword('')
      await copy(request)
      onChange?.()
    } catch (err) { setError(errorMessage(err)) } finally { setBusy(false) }
  }
  const revoke = async (link: UploadRequest) => {
    try { await revokeRequest(spaceToken, link.id); setLinks((current) => current?.filter((item) => item.id !== link.id) ?? null); notify('Link visszavonva'); onChange?.() } catch { notify('A visszavonás nem sikerült.') }
  }

  return <Modal open={open} onOpenChange={onOpenChange} wide title="Fájlkérő link" description={<>Aki megkapja, feltölthet ide: <span className="text-foreground">„{folder?.name}”</span>. A mappa tartalmát nem látja.</>}>
    <form onSubmit={create} className="mt-5 rounded-[10px] border border-border bg-[#111419] p-4">
      <label className="block text-xs font-medium text-muted-foreground">Cím a feltöltő oldalon
        <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} required className={field} />
      </label>
      <label className="mt-3 block text-xs font-medium text-muted-foreground">Üzenet <span className="opacity-70">(nem kötelező)</span>
        <textarea value={message} onChange={(event) => setMessage(event.target.value)} maxLength={1000} rows={2} placeholder="Pl. Ide töltsétek fel a képeket a hétvégéről." className={`${field} h-auto resize-none py-2 leading-6`} />
      </label>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="text-xs font-medium text-muted-foreground">Lejárat
          <select value={days ?? 'never'} onChange={(event) => setDays(event.target.value === 'never' ? null : Number(event.target.value))} className={field}>
            {expiryOptions.map((option) => <option key={option.label} value={option.days ?? 'never'}>{option.label}</option>)}
          </select>
        </label>
        <label className="text-xs font-medium text-muted-foreground">Jelszó
          <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={4} placeholder="Nincs jelszó" className={field} />
        </label>
      </div>
      <label className="mt-3 flex items-center gap-2.5 text-sm"><input type="checkbox" checked={imagesOnly} onChange={(event) => setImagesOnly(event.target.checked)} className="size-4 accent-[var(--accent)]" /> Csak képek és videók</label>
      {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
      <button type="submit" disabled={busy || !title.trim() || (password.length > 0 && password.length < 4)} className={`${primaryButton} mt-4 w-full`}>{busy ? <Loader2 className="size-4 animate-spin" /> : <Inbox className="size-4" />}Link létrehozása</button>
    </form>

    <div className="mt-5">
      <p className="vz-eyebrow">Aktív fájlkérő linkek</p>
      {links === null ? <div className="mt-3 h-14 animate-pulse rounded-xl bg-secondary" /> : links.length === 0 ? <p className="mt-2 text-sm text-muted-foreground">Nincs aktív link ehhez a mappához.</p> : <ul className="mt-3 space-y-2">{links.map((link) => <li key={link.id} className="rounded-[10px] border border-border bg-[#111419] p-3">
        <p className="mb-2 truncate text-sm">{link.title}</p>
        <div className="flex items-center gap-2">
          <input readOnly value={requestUrl(link.token)} onFocus={(event) => event.currentTarget.select()} aria-label="Fájlkérő link" className="h-9 min-w-0 flex-1 rounded-lg bg-secondary px-2.5 font-mono text-xs outline-none" />
          <button onClick={() => copy(link)} aria-label="Link másolása" className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border hover:bg-secondary">{copied === link.id ? <Check className="size-4 text-accent" /> : <Copy className="size-4" />}</button>
          <button onClick={() => revoke(link)} aria-label="Link visszavonása" className="flex size-9 shrink-0 items-center justify-center rounded-lg text-destructive hover:bg-destructive/10"><Trash2 className="size-4" /></button>
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span>{formatExpiry(link.expiresAt)}</span>
          {link.hasPassword && <span className="inline-flex items-center gap-1"><Lock className="size-3" /> Jelszóval védett</span>}
          {link.imagesOnly && <span>Csak képek</span>}
          <span>{link.uploadCount} feltöltés</span>
        </div>
      </li>)}</ul>}
    </div>
    <div className="mt-6 flex justify-end"><Dialog.Close className={secondaryButton}>Kész</Dialog.Close></div>
  </Modal>
}

/** Create a protected folder, or manage one the owner made. */
export function VaultDialog({ open, onOpenChange, vault, onCreated, onUpdated, onDeleted }: { open: boolean; onOpenChange: (open: boolean) => void; vault: SpaceSummary | null; onCreated: (space: SpaceSummary) => void; onUpdated: (space: SpaceSummary) => void; onDeleted: (token: string) => void }) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState<'' | 'save' | 'delete'>('')
  const [error, setError] = useState('')
  const [armed, setArmed] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  useEffect(() => { if (open) { setName(vault?.name ?? ''); setPassword(''); setConfirm(''); setError(''); setBusy(''); setArmed(false) } }, [open, vault])

  const creating = !vault
  const mismatch = password.length > 0 && confirm.length > 0 && password !== confirm
  const tooShort = password.length > 0 && password.length < 6
  const valid = name.trim().length > 0 && !mismatch && !tooShort && (creating ? password.length >= 6 && confirm === password : password === confirm && (password.length > 0 || name.trim() !== vault.name))

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!valid || busy) return
    setBusy('save'); setError('')
    try {
      if (creating) onCreated((await createVault(name.trim(), password)).space)
      else onUpdated((await updateVault(vault.token, { ...(name.trim() !== vault.name ? { name: name.trim() } : {}), ...(password ? { password } : {}) })).space)
      onOpenChange(false)
    } catch (err) { setError(errorMessage(err)) } finally { setBusy('') }
  }
  const remove = async () => {
    if (!vault) return
    if (!armed) { setArmed(true); return }
    setBusy('delete'); setError('')
    try { await deleteVault(vault.token); onDeleted(vault.token); onOpenChange(false) } catch (err) { setError(errorMessage(err)); setArmed(false) } finally { setBusy('') }
  }

  return <Modal open={open} onOpenChange={onOpenChange} initialFocus={nameRef} title={creating ? 'Új védett mappa' : 'Védett mappa beállításai'} description={creating ? 'Külön jelszóval nyílik, és nem jelenik meg a keresésben, amíg zárva van.' : undefined}>
    <form onSubmit={submit}>
      <label className="mt-5 block text-xs font-medium text-muted-foreground">Név
        <input ref={nameRef} value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="off" required className={field} />
      </label>
      <label className="mt-3 block text-xs font-medium text-muted-foreground">{creating ? 'Jelszó' : 'Új jelszó'} {!creating && <span className="opacity-70">(üresen hagyva marad a régi)</span>}
        <input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" minLength={6} required={creating} className={field} />
      </label>
      <label className="mt-3 block text-xs font-medium text-muted-foreground">Jelszó még egyszer
        <input type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" required={creating || password.length > 0} className={field} />
      </label>
      {(tooShort || mismatch || error) && <p role="alert" className="mt-3 text-sm text-destructive">{error || (tooShort ? 'Legalább 6 karakter legyen.' : 'A két jelszó nem egyezik.')}</p>}
      {!creating && password && <p className="mt-3 text-xs text-muted-foreground">A jelszócsere után a többi eszközön újra kell nyitni.</p>}
      <div className="mt-6 flex items-center justify-end gap-2">
        {!creating && <button type="button" onClick={remove} disabled={!!busy} className={`${buttonBase} mr-auto ${armed ? 'bg-[#e5484d] text-white hover:bg-[#f2555a]' : 'text-[#ff7a6b] hover:bg-destructive/10'}`}>{busy === 'delete' ? <Loader2 className="size-4 animate-spin" /> : <Trash2 className="size-4" />}{armed ? 'Biztosan törlöd?' : 'Törlés'}</button>}
        <Dialog.Close className={secondaryButton}>Mégse</Dialog.Close>
        <button type="submit" disabled={!valid || !!busy} className={primaryButton}>{busy === 'save' && <Loader2 className="size-4 animate-spin" />}{creating ? 'Létrehozás' : 'Mentés'}</button>
      </div>
    </form>
  </Modal>
}
