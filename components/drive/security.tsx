'use client'

import { useCallback, useEffect, useState } from 'react'
import { Check, Cloud, Fingerprint, Loader2, Mail, Pencil, Plus, ShieldAlert, ShieldCheck, Trash2, X } from 'lucide-react'
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser'
import { addPasskey, getSecurity, passkeyRegistrationOptions, removePasskey, renamePasskey, type PasskeyInfo, type SecurityState } from '@/lib/drive/api'
import { errorMessage } from '@/lib/drive/errors'
import { ApiError } from '@/lib/api/client'

const date = new Intl.DateTimeFormat('hu-HU', { year: 'numeric', month: 'short', day: 'numeric' })

/** A name for the new passkey from this device: "Mac – Chrome", "iPhone – Safari". */
function deviceName() {
  if (typeof navigator === 'undefined') return 'Passkey'
  const ua = navigator.userAgent
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Eszköz'
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\/|FxiOS/.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ''
  const method = os === 'iPhone' || os === 'iPad' ? 'Face ID' : os === 'Mac' ? 'Touch ID' : os === 'Windows' ? 'Windows Hello' : ''
  return [os, method || browser].filter(Boolean).join(' – ')
}

function failure(error: unknown) {
  if (error instanceof ApiError && error.code === 'LAST_FACTOR') return 'Ez az egyetlen második lépés. E-mailes kód nélkül nem törölhető.'
  if (error instanceof Error && error.name === 'InvalidStateError') return 'Ezen az eszközön már van passkey ehhez a tárhelyhez.'
  if (error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'AbortError')) return 'A passkey hozzáadása megszakadt.'
  return errorMessage(error)
}

/** The owner's second sign-in step: its state, the e-mail fallback and the passkeys. */
export function SecurityPanel({ notify, onChange }: { notify: (message: string) => void; onChange?: () => void }) {
  const [state, setState] = useState<SecurityState | null>(null)
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null)
  const [supported, setSupported] = useState(true)

  const load = useCallback(async () => {
    try { setState(await getSecurity()) } catch { setState(null) }
  }, [])
  useEffect(() => { setSupported(browserSupportsWebAuthn()); void load() }, [load])

  const add = async () => {
    if (busy) return
    setBusy(true)
    try {
      const options = await passkeyRegistrationOptions()
      const response = await startRegistration({ optionsJSON: options as Parameters<typeof startRegistration>[0]['optionsJSON'] })
      const next = await addPasskey(response, deviceName())
      setState(next)
      setEditing({ id: next.passkey.id, name: next.passkey.name })
      notify('Passkey hozzáadva')
      onChange?.()
    } catch (caught) { notify(failure(caught)) } finally { setBusy(false) }
  }
  const saveName = async () => {
    if (!editing) return
    const name = editing.name.trim()
    if (!name) { setEditing(null); return }
    try { setState(await renamePasskey(editing.id, name)); setEditing(null) } catch (caught) { notify(failure(caught)) }
  }
  const remove = async (passkey: PasskeyInfo) => {
    if (!window.confirm(`Törlöd ezt a passkeyt: „${passkey.name}”? Ezzel az eszközzel utána csak e-mailes kóddal lehet belépni.`)) return
    try { setState(await removePasskey(passkey.id)); notify('Passkey törölve'); onChange?.() } catch (caught) { notify(failure(caught)) }
  }

  if (!state) return null
  const on = state.twoFactor
  return <section className="vz-panel overflow-hidden" aria-labelledby="security-title">
    <div className="vz-bar flex items-center gap-3 px-3.5 py-2.5">
      <h2 id="security-title" className="vz-path flex-1 px-3 py-1">kétlépcsős belépés</h2>
      {supported && <button onClick={() => void add()} disabled={busy} className="vz-btn h-10 shrink-0 gap-2 border border-[#ffffff1f] px-3.5 text-sm text-[#e6eaec] transition hover:border-[#ff5c35] hover:text-[#ff8a6b] disabled:opacity-60">
        {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}<span className="max-sm:hidden">Passkey</span> hozzáadása
      </button>}
    </div>
    <div className="p-1.5">
      <div className="flex items-start gap-3.5 rounded-[8px] px-3 py-3">
        <span className={`flex size-10 shrink-0 items-center justify-center rounded-full ${on ? 'bg-[#4fbf8b1f] text-[#4fbf8b]' : 'bg-[#ff5c351a] text-[#ff8a6b]'}`}>{on ? <ShieldCheck className="size-[18px]" strokeWidth={1.75} /> : <ShieldAlert className="size-[18px]" strokeWidth={1.75} />}</span>
        <div className="min-w-0 flex-1">
          <p className="text-sm text-[#eef1f2]">{on ? 'Bekapcsolva' : 'Kikapcsolva'}</p>
          <p className="text-xs leading-5 text-[#7d878e]">{on
            ? 'A jelszó után passkey (ujjlenyomat, Face ID) vagy e-mailes kód is kell. Az MI-csatlakozás engedélyezésénél is.'
            : 'Most a jelszó egyedül elég. Adj hozzá egy passkeyt, vagy állíts be e-mailes kódot a szerveren (OWNER_EMAIL).'}</p>
        </div>
      </div>
      {state.email && <div className="flex items-center gap-3.5 rounded-[8px] px-3 py-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#ffffff08] text-[#c9d0d4]"><Mail className="size-[18px]" strokeWidth={1.75} /></span>
        <div className="min-w-0 flex-1"><p className="text-sm text-[#eef1f2]">Kód e-mailben</p><p className="truncate text-xs text-[#7d878e]">{state.email} · mindig elérhető tartalék</p></div>
      </div>}
      {state.passkeys.map((passkey) => <div key={passkey.id} className="flex items-center gap-3.5 rounded-[8px] px-3 py-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#ffffff08] text-[#c9d0d4]"><Fingerprint className="size-[18px]" strokeWidth={1.75} /></span>
        <div className="min-w-0 flex-1">
          {editing?.id === passkey.id
            ? <form onSubmit={(event) => { event.preventDefault(); void saveName() }} className="flex items-center gap-1.5">
              <input value={editing.name} onChange={(event) => setEditing({ id: passkey.id, name: event.target.value })} autoFocus maxLength={60} aria-label="Passkey neve" className="h-8 min-w-0 flex-1 rounded-md border border-[#ffffff1f] bg-[#0c0e11] px-2.5 text-sm text-[#eef1f2] outline-none focus:border-[#ff5c35]" />
              <button type="submit" aria-label="Mentés" className="flex size-8 items-center justify-center rounded-full text-[#4fbf8b] hover:bg-[#4fbf8b1a]"><Check className="size-4" /></button>
              <button type="button" onClick={() => setEditing(null)} aria-label="Mégse" className="flex size-8 items-center justify-center rounded-full text-[#8f989e] hover:bg-[#ffffff0d]"><X className="size-4" /></button>
            </form>
            : <p className="flex items-center gap-2 text-sm text-[#eef1f2]">{passkey.name}{passkey.synced && <span title="Szinkronizált passkey (iCloud-kulcskarika, Google jelszókezelő): a többi eszközödön is működik" className="flex items-center gap-1 rounded-full bg-[#ffffff0d] px-2 py-0.5 text-[0.6875rem] text-[#9aa4aa]"><Cloud className="size-3" />szinkronizált</span>}</p>}
          <p className="truncate text-xs text-[#7d878e]">Hozzáadva: {date.format(new Date(passkey.createdAt))}{passkey.lastUsedAt ? ` · utoljára: ${date.format(new Date(passkey.lastUsedAt))}` : ' · még nem használt'}</p>
        </div>
        {editing?.id !== passkey.id && <>
          <button onClick={() => setEditing({ id: passkey.id, name: passkey.name })} aria-label={`${passkey.name} átnevezése`} title="Átnevezés" className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#8f989e] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]"><Pencil className="size-[16px]" strokeWidth={1.75} /></button>
          <button onClick={() => void remove(passkey)} aria-label={`${passkey.name} törlése`} title="Törlés" className="flex size-10 shrink-0 items-center justify-center rounded-full text-[#8f989e] transition hover:bg-[#ff5c3514] hover:text-[#ff8a6b]"><Trash2 className="size-[16px]" strokeWidth={1.75} /></button>
        </>}
      </div>)}
      {state.passkeys.length === 0 && <p className="px-3 pb-3 pt-1 text-xs leading-5 text-[#6b747b]">{supported
        ? 'Még nincs passkey. Add hozzá ezen a gépen (ujjlenyomat) és a telefonodon (Face ID): utána a belépés egy érintés.'
        : 'Ez a böngésző nem támogatja a passkeyt.'}</p>}
    </div>
  </section>
}
