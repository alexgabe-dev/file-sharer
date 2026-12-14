'use client'

import { useCallback, useEffect, useState } from 'react'
import { BellOff, BellRing, Loader2, Send } from 'lucide-react'
import { getNotifications, sendTestNotification, type NotificationState } from '@/lib/drive/api'
import { errorMessage } from '@/lib/drive/errors'
import { ApiError } from '@/lib/api/client'

const date = new Intl.DateTimeFormat('hu-HU', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** Whether the owner hears about guest uploads by e-mail, and a way to check it. */
export function NotificationsPanel({ notify }: { notify: (message: string) => void }) {
  const [state, setState] = useState<NotificationState | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(async () => { try { setState(await getNotifications()) } catch { setState(null) } }, [])
  useEffect(() => { void load() }, [load])

  const test = async () => {
    if (busy) return
    setBusy(true)
    try {
      const { recipient } = await sendTestNotification()
      notify(`Próbalevél elküldve: ${recipient}`)
    } catch (error) {
      notify(error instanceof ApiError && error.code === 'NOTIFY_FAILED' ? 'A levél nem ment el. Ellenőrizd a Resend kulcsot és a feladó címét a szerveren.' : errorMessage(error))
    } finally { setBusy(false) }
  }

  if (!state) return null
  const on = state.configured
  return <section className="vz-panel overflow-hidden" aria-labelledby="notify-title">
    <div className="vz-bar flex items-center gap-3 px-3.5 py-2.5">
      <h2 id="notify-title" className="vz-path flex-1 px-3 py-1">feltöltési értesítések</h2>
      {on && <button onClick={() => void test()} disabled={busy} className="vz-btn h-10 shrink-0 gap-2 border border-[#ffffff1f] px-3.5 text-sm text-[#e6eaec] transition hover:border-[#ff5c35] hover:text-[#ff8a6b] disabled:opacity-60">
        {busy ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}Próbalevél
      </button>}
    </div>
    <div className="flex items-start gap-3.5 px-4.5 py-4">
      <span className={`flex size-10 shrink-0 items-center justify-center rounded-full ${on ? 'bg-[#4fbf8b1f] text-[#4fbf8b]' : 'bg-[#ff5c351a] text-[#ff8a6b]'}`}>{on ? <BellRing className="size-[18px]" strokeWidth={1.75} /> : <BellOff className="size-[18px]" strokeWidth={1.75} />}</span>
      <div className="min-w-0 flex-1">
        <p className="text-sm text-[#eef1f2]">{on ? `E-mail megy ide: ${state.recipient}` : 'Kikapcsolva'}</p>
        <p className="text-xs leading-5 text-[#7d878e]">{on
          ? `Ha valaki megosztó vagy fájlkérő linken feltölt, kb. ${state.quietMinutes} perccel az utolsó fájl után egy összesítő levél jön. ${state.lastSentAt ? `Utolsó levél: ${date.format(new Date(state.lastSentAt))}.` : 'Még nem ment ki levél.'}`
          : `Nem kapsz levelet a vendégek feltöltéseiről. A szerveren ${state.missing.join(' és ')} beállítása kell (backend/.env), utána a szolgáltatás újraindítása.`}</p>
        {state.waitingUploads > 0 && <p className="mt-1 text-xs text-[#9aa4aa]">{state.waitingUploads} feltöltésről még nem ment ki levél.</p>}
      </div>
    </div>
  </section>
}
