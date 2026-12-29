'use client'

import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, ArrowRightLeft, ChevronDown, Fingerprint, FolderPlus, Inbox, KeyRound, Link2, Loader2, LogIn, LogOut, Monitor, MonitorSmartphone, Newspaper, Pencil, RotateCcw, ShieldCheck, Smartphone, Trash2, Upload } from 'lucide-react'
import { listActivity, listSessions, revokeOtherSessions, revokeSession, type ActivityEntry, type SessionInfo } from '@/lib/drive/api'
import { errorMessage } from '@/lib/drive/errors'
import { SecurityPanel } from './security'
import { NotificationsPanel } from './notifications'

const time = new Intl.DateTimeFormat('hu-HU', { hour: '2-digit', minute: '2-digit' })
const day = new Intl.DateTimeFormat('hu-HU', { month: 'long', day: 'numeric', weekday: 'long' })
const dayWithYear = new Intl.DateTimeFormat('hu-HU', { year: 'numeric', month: 'long', day: 'numeric' })

function dayLabel(iso: string) {
  const date = new Date(iso)
  const today = new Date(); today.setHours(0, 0, 0, 0)
  const that = new Date(date); that.setHours(0, 0, 0, 0)
  const diff = Math.round((today.getTime() - that.getTime()) / 86400000)
  if (diff === 0) return 'Ma'
  if (diff === 1) return 'Tegnap'
  return date.getFullYear() === today.getFullYear() ? day.format(date) : dayWithYear.format(date)
}

function ago(iso: string) {
  const minutes = Math.round((Date.now() - Date.parse(iso)) / 60000)
  if (minutes < 2) return 'most aktív'
  if (minutes < 60) return `${minutes} perce aktív`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} órája aktív`
  return `${Math.round(hours / 24)} napja aktív`
}

const quote = (value: string | null) => (value ? `„${value}”` : 'rejtett elem')
const items = (count: number) => `${count.toLocaleString('hu-HU')} elem`

/** One readable line per event; the actor goes in the meta line, so no verb conjugation is needed. */
function describe(entry: ActivityEntry): { title: string; note?: string; icon: typeof Upload; tone?: 'warn' } {
  const many = entry.count > 1
  switch (entry.action) {
    case 'login': return { title: entry.actor === 'member' ? 'Bejelentkezés a közös jelszóval' : 'Bejelentkezés', note: entry.detail?.includes('2fa:passkey') ? 'passkey-jel megerősítve' : entry.detail?.includes('2fa:email') ? 'e-mailes kóddal megerősítve' : undefined, icon: LogIn }
    case 'second_factor_failed': return { title: `Sikertelen második lépés${many ? ` (${entry.count}×)` : ''}`, note: 'a jelszó stimmelt, a kód vagy a passkey nem', icon: AlertTriangle, tone: 'warn' }
    case 'passkey_add': return { title: `Új passkey: ${quote(entry.target)}`, icon: Fingerprint }
    case 'passkey_remove': return { title: `Passkey törölve: ${quote(entry.target)}`, icon: Fingerprint, tone: 'warn' }
    case 'login_failed': return { title: `Sikertelen bejelentkezés${many ? ` (${entry.count}×)` : ''}`, icon: AlertTriangle, tone: 'warn' }
    case 'logout': return { title: 'Kijelentkezés', icon: LogOut }
    case 'session_revoked': return { title: many ? `${entry.count} eszköz kijelentkeztetve` : 'Egy eszköz kijelentkeztetve', icon: LogOut }
    case 'upload': return { title: many ? `${entry.count.toLocaleString('hu-HU')} fájl feltöltve` : `Feltöltve: ${quote(entry.target)}`, note: entry.detail ? (entry.actor === 'share' ? `megosztó linken, a(z) ${quote(entry.detail)} mappába` : `a ${quote(entry.detail)} fájlkérő linken`) : many && entry.target ? `utoljára: ${entry.target}` : undefined, icon: Upload }
    case 'folder_create': return many
      ? { title: `${entry.count.toLocaleString('hu-HU')} új mappa`, note: [entry.target ? `köztük: ${quote(entry.target)}` : null, entry.detail ? `ebben: ${entry.detail}` : null].filter(Boolean).join(' · ') || undefined, icon: FolderPlus }
      : { title: `Új mappa: ${quote(entry.target)}`, note: entry.detail ? `ebben: ${entry.detail}` : undefined, icon: FolderPlus }
    case 'rename': return { title: `Átnevezve: ${quote(entry.target)}`, note: entry.detail ? `korábban: ${entry.detail}` : undefined, icon: Pencil }
    case 'move': return { title: many ? `${items(entry.count)} áthelyezve` : `Áthelyezve: ${quote(entry.target)}`, note: entry.target === null ? undefined : `ide: ${entry.detail ?? 'a legfelső szintre'}`, icon: ArrowRightLeft }
    case 'trash': return { title: many ? `${items(entry.count)} a kukába` : `Kukába: ${quote(entry.target)}`, icon: Trash2 }
    case 'restore': return { title: many ? `${items(entry.count)} visszaállítva` : `Visszaállítva: ${quote(entry.target)}`, icon: RotateCcw }
    case 'purge': return { title: entry.detail === 'all' ? `Kuka ürítve (${items(entry.count)})` : many ? `${items(entry.count)} véglegesen törölve` : `Véglegesen törölve: ${quote(entry.target)}`, icon: Trash2, tone: 'warn' }
    case 'share_create': return { title: `Megosztási link: ${quote(entry.target)}`, icon: Link2 }
    case 'share_revoke': return { title: `Megosztás visszavonva: ${quote(entry.target)}`, icon: Link2 }
    case 'request_create': return { title: `Fájlkérő link: ${quote(entry.target)}`, icon: Inbox }
    case 'request_revoke': return { title: `Fájlkérő link visszavonva: ${quote(entry.target)}`, icon: Inbox }
    case 'vault_create': return { title: `Új védett mappa: ${quote(entry.target)}`, icon: ShieldCheck }
    case 'vault_update': return { title: entry.detail?.includes('password') ? `Új jelszó: ${quote(entry.target)}` : `Védett mappa átnevezve: ${quote(entry.target)}`, icon: KeyRound }
    case 'vault_delete': return { title: `Védett mappa törölve: ${quote(entry.target)}`, icon: Trash2, tone: 'warn' }
    case 'vault_unlock_failed': return { title: `Rossz jelszó: ${quote(entry.target)}${many ? ` (${entry.count}×)` : ''}`, icon: AlertTriangle, tone: 'warn' }
    case 'blog_save': return { title: `${entry.detail === 'new' ? 'Új cikkpiszkozat' : 'Cikk piszkozata mentve'}: ${quote(entry.target)}`, note: 'blog', icon: Newspaper }
    case 'blog_publish': return { title: `Cikk közzétéve: ${quote(entry.target)}`, note: 'vizitor.hu', icon: Newspaper }
    case 'blog_schedule': return { title: `Cikk időzítve: ${quote(entry.target)}`, note: entry.detail ? `közzététel: ${dayWithYear.format(new Date(entry.detail))} ${time.format(new Date(entry.detail))}` : undefined, icon: Newspaper }
    case 'blog_unpublish': return { title: `Közzététel visszavonva: ${quote(entry.target)}`, note: 'vizitor.hu', icon: Newspaper, tone: 'warn' }
    case 'blog_delete': return { title: `Cikk törölve: ${quote(entry.target)}`, note: 'blog, visszaállítható', icon: Trash2, tone: 'warn' }
    case 'blog_restore': return { title: `${entry.detail === 'version' ? 'Korábbi változat visszaállítva' : 'Törölt cikk visszaállítva'}: ${quote(entry.target)}`, note: 'blog', icon: RotateCcw }
    case 'blog_image': return { title: `${entry.detail === 'new' ? 'Új blogkép' : entry.detail === 'deleted' ? 'Blogkép törölve' : 'Blogkép adatai mentve'}: ${quote(entry.target)}`, icon: Newspaper }
    case 'blog_settings': return { title: entry.detail === 'rebuild' ? 'Weboldal újraépítése elindítva' : `${entry.detail?.startsWith('author') ? 'Szerző' : 'Kategória'} ${entry.detail?.endsWith('deleted') ? 'törölve' : 'mentve'}: ${quote(entry.target)}`, note: 'blog', icon: Newspaper }
    default: return { title: entry.action, icon: ShieldCheck }
  }
}

function actorLabel(entry: ActivityEntry) {
  if (entry.actor === 'owner') return entry.current ? 'Te, ezen az eszközön' : 'Te'
  if (entry.actor === 'member') return 'Közös jelszóval'
  if (entry.actor === 'request' || entry.actor === 'share') return entry.actorName ? entry.actorName : 'Névtelen feltöltő'
  return 'Ismeretlen'
}

export function ActivityView({ notify }: { notify: (message: string) => void }) {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null)
  const [entries, setEntries] = useState<ActivityEntry[] | null>(null)
  const [next, setNext] = useState<number | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [allDevices, setAllDevices] = useState(false)

  const load = useCallback(async () => {
    try {
      const [devices, page] = await Promise.all([listSessions(), listActivity()])
      setSessions(devices); setEntries(page.entries); setNext(page.nextBefore); setError('')
    } catch (caught) { setError(errorMessage(caught)); setSessions([]); setEntries([]) }
  }, [])
  useEffect(() => { void load() }, [load])

  const more = async () => {
    if (next === null || loadingMore) return
    setLoadingMore(true)
    try { const page = await listActivity(next); setEntries((current) => [...(current ?? []), ...page.entries]); setNext(page.nextBefore) } catch (caught) { notify(errorMessage(caught)) } finally { setLoadingMore(false) }
  }
  const signOut = async (session: SessionInfo) => {
    try { await revokeSession(session.id); notify('Eszköz kijelentkeztetve'); void load() } catch (caught) { notify(errorMessage(caught)) }
  }
  const signOutOthers = async () => {
    try { const { revoked } = await revokeOtherSessions(); notify(revoked > 0 ? `${revoked} eszköz kijelentkeztetve` : 'Nincs más bejelentkezett eszköz'); void load() } catch (caught) { notify(errorMessage(caught)) }
  }

  const groups: Array<{ label: string; entries: ActivityEntry[] }> = []
  for (const entry of entries ?? []) {
    const label = dayLabel(entry.at)
    const last = groups[groups.length - 1]
    if (last?.label === label) last.entries.push(entry); else groups.push({ label, entries: [entry] })
  }
  const others = (sessions ?? []).filter((session) => !session.current).length

  return <div className="mt-8 space-y-8">
    {error && <p role="alert" className="text-sm text-[#ff7a6b]">{error}</p>}
    <SecurityPanel notify={notify} onChange={load} />
    <NotificationsPanel notify={notify} />
    <section className="vz-panel overflow-hidden" aria-labelledby="devices-title">
      <div className="vz-bar flex items-center gap-3 px-3.5 py-2.5">
        <h2 id="devices-title" className="vz-path flex-1 px-3 py-1">bejelentkezett eszközök</h2>
        {others > 0 && <button onClick={signOutOthers} aria-label={`Kijelentkeztetés minden más eszközről (${others})`} title={`Kijelentkeztetés minden más eszközről (${others})`} className="vz-signout-all group relative flex size-10 shrink-0 items-center justify-center rounded-full border border-[#ff5c3533] bg-[#ff5c350d] text-[#ff8a6b] transition hover:border-[#ff5c35] hover:bg-[#ff5c351f] hover:text-[#ffb39e] hover:shadow-[0_0_0_4px_#ff5c3514,0_6px_20px_-6px_#ff5c3580] active:scale-95">
          <MonitorSmartphone className="size-[18px] transition-transform duration-300 group-hover:-rotate-6 group-hover:scale-110" strokeWidth={1.75} />
          <span className="vz-signout-badge absolute -right-1 -top-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#ff5c35] px-1 text-[0.625rem] font-semibold tabular-nums text-white ring-2 ring-[#111419]">{others}</span>
        </button>}
      </div>
      {sessions === null ? <ListSkeleton rows={2} /> : <ul className="p-1.5">{(allDevices ? sessions : sessions.slice(0, 5)).map((session) => {
        const Icon = session.device?.mobile ? Smartphone : Monitor
        return <li key={session.id} className="flex items-center gap-3.5 rounded-[8px] px-3 py-3">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#ffffff08] text-[#c9d0d4]"><Icon className="size-[18px]" strokeWidth={1.75} /></span>
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-center gap-x-2 text-sm text-[#eef1f2]">{session.device ? `${session.device.browser} · ${session.device.os}` : 'Korábbi bejelentkezés'}{session.current && <span className="rounded-full bg-[#4fbf8b1f] px-2 py-0.5 text-[0.6875rem] text-[#4fbf8b]">ez az eszköz</span>}</p>
            <p className="truncate text-xs text-[#7d878e]">{session.role === 'owner' ? 'Tulajdonos' : 'Közös jelszó'} · {ago(session.lastSeenAt)}{session.ip ? ` · ${session.ip}` : ''}</p>
            {!session.device && <p className="truncate text-xs text-[#6b747b]">Az eszköz adatai a következő belépéskor látszanak</p>}
          </div>
          {!session.current && <button onClick={() => signOut(session)} aria-label="Kijelentkeztetés erről az eszközről" title="Kijelentkeztetés erről az eszközről" className="group flex size-10 shrink-0 items-center justify-center rounded-full text-[#8f989e] transition hover:bg-[#ff5c3514] hover:text-[#ff8a6b] hover:shadow-[0_0_0_1px_#ff5c3540] active:scale-95"><LogOut className="size-[17px] transition-transform duration-300 group-hover:translate-x-0.5" strokeWidth={1.75} /></button>}
        </li>
      })}</ul>}
      {sessions && sessions.length > 5 && !allDevices && <button onClick={() => setAllDevices(true)} className="flex w-full items-center justify-center gap-1.5 border-t border-[#ffffff0a] py-3 text-xs text-[#9aa4aa] transition hover:text-[#f1f1ec]"><ChevronDown className="size-3.5" /> Mind a {sessions.length} eszköz</button>}
    </section>

    <section className="vz-panel overflow-hidden" aria-labelledby="activity-title">
      <div className="vz-bar flex items-center gap-3 px-3.5 py-2.5"><h2 id="activity-title" className="vz-path flex-1 px-3 py-1">tevékenység</h2></div>
      {entries === null ? <ListSkeleton rows={6} /> : entries.length === 0 ? <p className="p-8 text-center text-sm text-[#7d878e]">Még nincs bejegyzés.</p> : <div className="p-1.5">
        {groups.map((group) => <div key={group.label}>
          <p className="vz-eyebrow px-3 pb-1.5 pt-4">{group.label}</p>
          <ul>{group.entries.map((entry) => {
            const { title, note, icon: Icon, tone } = describe(entry)
            const where = entry.space && entry.space.kind !== 'drive' && entry.space.name ? entry.space.name : null
            return <li key={entry.id} className="flex gap-3.5 rounded-[8px] px-3 py-2.5">
              <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-full ${tone === 'warn' ? 'bg-[#ff5f5714] text-[#ff7a6b]' : 'bg-[#ffffff08] text-[#a8aeb2]'}`}><Icon className="size-4" strokeWidth={1.75} /></span>
              <div className="min-w-0 flex-1">
                <p className="text-sm leading-6 text-[#eef1f2] [overflow-wrap:anywhere]">{title}{where && <span className="text-[#7d878e]"> · {entry.space?.locked ? `zárt védett mappa (${where})` : where}</span>}</p>
                {note && <p className="text-xs leading-5 text-[#9aa4aa] [overflow-wrap:anywhere]">{note}</p>}
                <p className="text-xs leading-5 text-[#6b747b]">{actorLabel(entry)} · {entry.count > 1 && entry.startedAt !== entry.at ? `${time.format(new Date(entry.startedAt))}–${time.format(new Date(entry.at))}` : time.format(new Date(entry.at))}{entry.device ? ` · ${entry.device.browser}, ${entry.device.os}` : ''}{(entry.action === 'login' || entry.action === 'login_failed' || entry.action === 'second_factor_failed' || entry.actor === 'request' || entry.actor === 'share') && entry.ip ? ` · ${entry.ip}` : ''}</p>
              </div>
            </li>
          })}</ul>
        </div>)}
        {next !== null && <div className="flex justify-center p-3"><button onClick={more} disabled={loadingMore} className="vz-btn vz-btn-ghost">{loadingMore && <Loader2 className="size-4 animate-spin" />}Korábbiak</button></div>}
      </div>}
    </section>
    <p className="px-1 text-xs leading-5 text-[#6b747b]">A napló egy évig őrzi a bejegyzéseket. Zárt védett mappák fájlneveit csak feloldás után mutatja.</p>
  </div>
}

function ListSkeleton({ rows }: { rows: number }) {
  return <div className="space-y-1 p-1.5">{Array.from({ length: rows }, (_, index) => <div key={index} className="flex h-[60px] items-center gap-3.5 px-3"><div className="size-9 animate-pulse rounded-full bg-[#161a20]" /><div className="h-3 animate-pulse rounded bg-[#161a20]" style={{ width: `${35 + ((index * 17) % 30)}%` }} /></div>)}</div>
}
