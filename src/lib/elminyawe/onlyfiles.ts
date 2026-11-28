import fs from 'node:fs'
import { MAX_FILE_BYTES, sanitizeName } from './brand'

/* ============================================================
 *  ELMINYAWE × OnlyFiles — the durable home for media files (v6).
 *
 *  WHY CATBOX IS GONE (v5.4 → v6): Catbox hard-blocks DATACENTRE IPs —
 *  including every Vercel (AWS) server — with a connection timeout that
 *  fires before the request even lands. Verified live by MINYAWE-LINK v8
 *  (repo `lin`): "الاتصال بـ catbox.moe من عناوين مراكز البيانات بيحصل
 *  timeout كامل... شامل سيرفرات Vercel (AWS)". On v5.x every conversion
 *  burned its whole deadline inside 4 doomed Catbox upload attempts —
 *  the #2 quota killer after the dead Turnstile solver.
 *
 *  OnlyFiles accepts datacentre IPs, serves HTTP Range on downloads
 *  (verified live: 206 partial), keeps uploads PERMANENT and caps at
 *  100MB per file (we cap at MAX_FILE_MB = 80).
 *
 *  CONTRACT (verified live 2026-11-28 from this network AND via MINYAWE-LINK):
 *    POST https://api.onlyfiles.com/v1/upload   multipart field "file"
 *      → { status:true, data:{ file:{ url:{ full, short }, metadata:{ id } } } }
 *    page URL  = https://onlyfiles.com/{id}/{uploaded-name}  (name LOWERCASED)
 *    short URL = https://onlyfiles.com/{id}                  (serves the page)
 *    direct    = https://onlyfiles.com/dl/{token.sig}/{id}/{name} — a TEMP
 *                token scraped from the page at request time (3-min cache).
 *    The short URL means /e/ links stay STATELESS: id → page → dl token,
 *    no database lookup on the hot path.
 * ============================================================================ */

const UPLOAD_URL = 'https://api.onlyfiles.com/v1/upload'
const ORIGIN = 'https://onlyfiles.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0 Safari/537.36'
const REFERER = 'https://onlyfiles.com/'

/** OnlyFiles own hard per-file ceiling. */
export const ONLYFILES_MAX_MB = 100

export interface OnlyFilesUpload {
  id: string
  pageUrl: string
  shortUrl: string
  sizeBytes: number
}

/** Short URL — serves (or redirects to) the file page. Works from the id alone. */
export function onlyFilesShortUrl(id: string): string {
  return `${ORIGIN}/${encodeURIComponent(id)}`
}

/**
 * Server-side upload of a local pipeline file. `displayName` becomes the
 * downloaded filename (lowercased by the provider) — pass the sanitized
 * video title for branded downloads.
 */
export async function uploadOnlyFiles(
  filePath: string,
  opts: { displayName?: string; timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<OnlyFilesUpload> {
  const stat = fs.statSync(filePath)
  if (!stat.isFile() || stat.size < 12 || stat.size > MAX_FILE_BYTES) {
    throw new Error('ملف فارغ أو يتجاوز الحد الأقصى.')
  }
  const ext = filePath.toLowerCase().endsWith('.mp4') ? 'mp4' : 'mp3'
  const name = `${sanitizeName(opts.displayName).slice(0, 72) || 'ELMINYAWE'}.${ext}`
  const body = new Blob([fs.readFileSync(filePath)], { type: ext === 'mp4' ? 'video/mp4' : 'audio/mpeg' })
  const form = new FormData()
  form.append('file', body, name)
  /* Retention MUST be requested explicitly: the API default is 24h — files
   * die overnight (verified 2026-11-28: all 27-11 uploads 404'd). The site's
   * retention menu is 3600/21600/86400/172800/0, where 0 = Forever. */
  form.append('expire', '0')

  const timeout = opts.timeoutMs ?? 120_000
  const res = await fetch(UPLOAD_URL, {
    method: 'POST',
    body: form,
    headers: { 'User-Agent': UA, Referer: REFERER },
    signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
  })
  const json = (await res.json().catch(() => null)) as
    | { status?: boolean; data?: { file?: { url?: { full?: string; short?: string }; metadata?: { id?: string } } }; error?: { message?: string } }
    | null
  if (!res.ok || !json?.status || !json?.data?.file?.metadata?.id || !json?.data?.file?.url?.full) {
    const msg = json?.error?.message
    throw new Error(`OnlyFiles رفض الرفع (HTTP ${res.status}): ${String(msg || 'استجابة غير متوقعة').slice(0, 100)}`)
  }
  const id = json.data.file.metadata.id
  return {
    id,
    pageUrl: json.data.file.url.full,
    shortUrl: json.data.file.url.short || onlyFilesShortUrl(id),
    sizeBytes: stat.size,
  }
}

/* ---------------- direct-link resolution (3-min cache) ---------------- */

interface DlCacheEntry { url: string; at: number }
const g = globalThis as unknown as { __elminyaweDlCache?: Map<string, DlCacheEntry> }
const dlCache = g.__elminyaweDlCache ?? new Map<string, DlCacheEntry>()
g.__elminyaweDlCache = dlCache
const DL_CACHE_MS = 3 * 60_000

function rememberDl(id: string, url: string): string {
  dlCache.set(id, { url, at: Date.now() })
  if (dlCache.size > 2000) {
    const oldest = dlCache.keys().next().value
    if (oldest) dlCache.delete(oldest)
  }
  return url
}

/** Drop a cached dl token (called when the upstream rejects it as expired). */
export function invalidateDlCache(id?: string): void {
  if (id) dlCache.delete(id)
  else dlCache.clear()
}

/** Permanent: the object no longer exists upstream (retention elapsed or
 * deleted by the host). Distinguishable from transient resolve failures. */
export class OnlyFilesGoneError extends Error {}

/** Scrape the temp /dl/ token off the file page. Throws when unavailable. */
async function scrapeDlLink(
  pageUrl: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const res = await fetch(pageUrl, {
    headers: { 'User-Agent': UA, Referer: REFERER },
    cache: 'no-store',
    signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 8_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 8_000),
  })
  if (!res.ok) {
    if (res.status === 404) throw new OnlyFilesGoneError('OnlyFiles: الملف لم يعد موجودًا.')
    throw new Error(`OnlyFiles page HTTP ${res.status}`)
  }
  const html = await res.text()
  const m = html.match(/(?:href|src)="(\/dl\/([^"]+))"/) || html.match(/(dl\/[A-Za-z0-9._%-]+\/[A-Za-z0-9._%-]+\/[^\s"'<>]+)/)
  if (!m) throw new Error('OnlyFiles: لم يُعثر على رابط التحميل المباشر.')
  const path = m[1].startsWith('/') ? m[1] : `/${m[1]}`
  return new URL(path, ORIGIN).href
}

/**
 * Resolve a TEMP direct download URL for a stored id (cached 3 minutes).
 * The short URL (id only) serves the page regardless of the upload name,
 * so resolution stays STATELESS — no record lookup on the hot path.
 */
export async function resolveOnlyFilesDirect(
  id: string,
  _ext?: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const cached = dlCache.get(id)
  if (cached && Date.now() - cached.at < DL_CACHE_MS) return cached.url
  return rememberDl(id, await scrapeDlLink(onlyFilesShortUrl(id), opts))
}

/** Cached Range-read of the first bytes — proves an upload is really served. */
export async function probeOnlyFilesObject(
  id: string,
  ext: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<{ ok: boolean; status: number | null; signatureValid: boolean }> {
  let status: number | null = null
  let signatureValid = false
  try {
    const dlUrl = await resolveOnlyFilesDirect(id, ext, { timeoutMs: opts.timeoutMs ?? 8_000, signal: opts.signal })
    const res = await fetch(dlUrl, {
      headers: { 'User-Agent': UA, Referer: REFERER, Range: 'bytes=0-15' },
      cache: 'no-store',
      redirect: 'manual',
      signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? 10_000)]) : AbortSignal.timeout(opts.timeoutMs ?? 10_000),
    })
    status = res.status
    if (res.status === 200 || res.status === 206) {
      if (res.body) {
        const reader = res.body.getReader()
        let first = Buffer.alloc(0)
        try {
          while (first.length < 16) {
            const { done, value } = await reader.read()
            if (done) break
            first = Buffer.concat([first, Buffer.from(value).subarray(0, 16 - first.length)])
          }
        } finally {
          await reader.cancel().catch(() => {})
        }
        signatureValid =
          ext === 'mp3'
            ? first.toString('ascii', 0, 3) === 'ID3' || (first[0] === 0xff && (first[1] & 0xe0) === 0xe0)
            : ['ftyp', 'styp'].includes(first.toString('ascii', 4, 8))
      }
    } else {
      await res.body?.cancel().catch(() => {})
    }
  } catch {
    /* network error — caller retries */
  }
  return { ok: (status === 200 || status === 206) && signatureValid, status, signatureValid }
}

/** Lightweight reachability probe (cached; stale value refreshes in background). */
let reachCache: { value: boolean; at: number } | null = null
export async function onlyFilesReachable(timeoutMs = 5_000): Promise<boolean> {
  if (reachCache && Date.now() - reachCache.at < (reachCache.value ? 300_000 : 60_000)) return reachCache.value
  let value = false
  try {
    const res = await fetch(ORIGIN, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) })
    value = res.status < 500
  } catch {
    value = false
  }
  reachCache = { value, at: Date.now() }
  return value
}
