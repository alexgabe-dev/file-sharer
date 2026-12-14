import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'

/** One upload burst by someone other than the owner, waiting to be e-mailed. */
export type DigestItem = { id: number; actor: 'request' | 'share' | 'member'; name: string | null; count: number; requestTitle: string | null; spaceName: string | null; spaceKind: string | null; startedAt: string; at: string }
export type Mail = { subject: string; text: string; html: string }
export type SendMail = (mail: Mail, idempotencyKey: string) => Promise<void>

/** Bursts that have gone quiet: nothing merged into them for `quietMs`. */
export function pendingDigest(db: Database.Database, now: number, quietMs: number): DigestItem[] {
  const cutoff = new Date(now - quietMs).toISOString()
  // Older than two days and still unsent (mail was down): drop rather than send stale news.
  db.prepare("UPDATE activity_log SET notified_at = ? WHERE notified_at IS NULL AND action = 'upload' AND actor IN ('request', 'share', 'member') AND at < ?").run(new Date(now).toISOString(), new Date(now - 2 * 86400_000).toISOString())
  return (db.prepare(`SELECT a.id, a.actor, a.actor_name AS name, a.count, a.detail AS requestTitle, s.name AS spaceName, s.kind AS spaceKind, a.started_at AS startedAt, a.at
    FROM activity_log a LEFT JOIN shared_spaces s ON s.id = a.space_id
    WHERE a.notified_at IS NULL AND a.action = 'upload' AND a.actor IN ('request', 'share', 'member') AND a.at < ? ORDER BY a.id`).all(cutoff) as DigestItem[])
}

const hu = new Intl.DateTimeFormat('hu-HU', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Budapest' })
const hm = new Intl.DateTimeFormat('hu-HU', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Budapest' })
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string)

const who = (item: DigestItem) => item.actor === 'member' ? 'Valaki a közös jelszóval' : (item.name?.trim() || 'Valaki')
const files = (count: number) => `${count.toLocaleString('hu-HU')} fájlt`
const when = (item: DigestItem) => item.startedAt === item.at ? hu.format(new Date(item.at)) : `${hu.format(new Date(item.startedAt))}–${hm.format(new Date(item.at))}`
const where = (item: DigestItem) => item.actor === 'share' ? (item.spaceKind === 'vault' ? `megosztó linken, a(z) ${item.spaceName ?? 'védett'} mappába` : `megosztó linken, a(z) „${item.requestTitle ?? 'megosztott'}” mappába`) : item.requestTitle ? `a „${item.requestTitle}” fájlkérő linken` : item.spaceName && item.spaceKind === 'vault' ? `a(z) ${item.spaceName} mappába` : null

/** Only counts, names and link titles: no file names, so a forwarded mail leaks nothing private. */
export function renderDigest(items: DigestItem[], appUrl: string): Mail {
  const total = items.reduce((sum, item) => sum + item.count, 0)
  const subject = items.length === 1
    ? `${who(items[0])} ${files(items[0].count)} töltött fel`
    : `${total.toLocaleString('hu-HU')} új fájl érkezett a tárhelyre`
  const lines = items.map((item) => `${who(item)} ${files(item.count)} töltött fel${where(item) ? ` ${where(item)}` : ''} (${when(item)})`)
  const text = [...lines, '', appUrl ? `Megnézed: ${appUrl}` : '', '', 'vizitor tárhely'].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n')
  const html = `<!doctype html><html lang="hu"><body style="margin:0;background:#0c0e11;padding:32px 16px;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#f1f1ec">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="font-size:20px;font-weight:600;color:#ff5c35;padding-bottom:4px">vizitor</td></tr>
<tr><td style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#7d878e;padding-bottom:28px">tárhely</td></tr>
<tr><td style="font-size:26px;line-height:1.2;font-weight:600;padding-bottom:20px">${escape(subject)}</td></tr>
${items.map((item) => `<tr><td style="padding:12px 16px;background:#111419;border:1px solid #1d2127;border-radius:10px;font-size:15px;line-height:1.5"><b>${escape(who(item))}</b> ${escape(files(item.count))} töltött fel${where(item) ? ` ${escape(where(item) as string)}` : ''}<br><span style="font-size:13px;color:#7d878e">${escape(when(item))}</span></td></tr><tr><td style="height:8px"></td></tr>`).join('\n')}
${appUrl ? `<tr><td style="padding-top:20px"><a href="${escape(appUrl)}" style="display:inline-block;background:#ff5c35;color:#1c1612;text-decoration:none;font-weight:600;font-size:14px;padding:11px 18px;border-radius:6px">Megnyitás</a></td></tr>` : ''}
<tr><td style="padding-top:28px;font-size:12px;color:#6b747b">Összesítő: egy menetben feltöltött fájlokról egy levél jön. A fájlneveket a levél nem tartalmazza.</td></tr>
</table></td></tr></table></body></html>`
  return { subject, text, html }
}

/** A short mail to check that upload notifications reach the owner. */
export function renderTestMail(appUrl: string): Mail {
  const subject = 'Próba: működnek a feltöltési értesítések'
  const body = 'Ha ezt a levelet látod, a tárhely értesít, amikor valaki megosztó vagy fájlkérő linken feltölt valamit. Egy menetről egy összesítő levél jön, kb. 10 perccel az utolsó feltöltés után.'
  const text = [subject, '', body, '', appUrl ? `Megnyitás: ${appUrl}` : '', '', 'vizitor tárhely'].filter((line, index, all) => line !== '' || all[index - 1] !== '').join('\n')
  const html = `<!doctype html><html lang="hu"><body style="margin:0;background:#0c0e11;padding:32px 16px;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#f1f1ec">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="font-size:20px;font-weight:600;color:#ff5c35;padding-bottom:4px">vizitor</td></tr>
<tr><td style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#7d878e;padding-bottom:28px">tárhely</td></tr>
<tr><td style="font-size:24px;line-height:1.25;font-weight:600;padding-bottom:16px">${escape(subject)}</td></tr>
<tr><td style="font-size:15px;line-height:1.6;color:#c9ced1">${escape(body)}</td></tr>
${appUrl ? `<tr><td style="padding-top:24px"><a href="${escape(appUrl)}" style="display:inline-block;background:#ff5c35;color:#1c1612;text-decoration:none;font-weight:600;font-size:14px;padding:11px 18px;border-radius:6px">Megnyitás</a></td></tr>` : ''}
</table></td></tr></table></body></html>`
  return { subject, text, html }
}

/** Sends one digest for everything that has gone quiet; marks it only after the mail went out. */
export async function runDigest(db: Database.Database, send: SendMail, options: { now?: number; quietMs: number; appUrl: string }) {
  const items = pendingDigest(db, options.now ?? Date.now(), options.quietMs)
  if (items.length === 0) return 0
  // Same bursts → same key: if the mail went out but marking failed, Resend will not send it twice.
  const key = `tarhely-digest-${createHash('sha256').update(items.map((item) => item.id).join(',')).digest('hex').slice(0, 32)}`
  await send(renderDigest(items, options.appUrl), key)
  const mark = db.prepare('UPDATE activity_log SET notified_at = ? WHERE id = ?')
  const at = new Date().toISOString()
  db.transaction(() => { for (const item of items) mark.run(at, item.id) })()
  return items.length
}

/** Resend HTTP API, as on vizitor.hu. The key and provider errors never reach a client or the log. */
export function resendSender(apiKey: string, from: string, to: string, fetchImpl: typeof fetch = fetch): SendMail {
  return async (mail, idempotencyKey) => {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey },
      body: JSON.stringify({ from, to: [to], subject: mail.subject, text: mail.text, html: mail.html }),
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error(`Resend responded with HTTP ${response.status}`)
    const body = await response.json().catch(() => null) as { id?: string } | null
    if (!body?.id) throw new Error('Resend accepted no e-mail id')
  }
}
