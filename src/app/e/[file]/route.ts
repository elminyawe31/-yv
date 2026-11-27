import fs from 'node:fs'
import { type NextRequest } from 'next/server'
import { resolveBrandedFile, localFileStream } from '@/lib/elminyawe/storage'
import { resolveOnlyFilesDirect, invalidateDlCache } from '@/lib/elminyawe/onlyfiles'
import { BRAND, MAX_FILE_BYTES } from '@/lib/elminyawe/brand'
import { clientKey, rateLimit } from '@/lib/elminyawe/rate-limit'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

/* ============================================================
 *  /e/:file — the branded public media link (v6)
 *
 *  BANDWIDTH ARCHITECTURE (why this route redirects):
 *  Vercel's "Fast Origin Transfer" quota counts EVERY byte a serverless
 *  function streams back through the CDN. Proxying media bytes here
 *  previously burned tens of GB per month (players re-fetch ranges,
 *  embeds, reshares…) — one of the two quota killers that got the old
 *  account suspended.
 *
 *  Now (OnlyFiles, v6):
 *   • Every /e/ link resolves the TEMP /dl/ token (3-min in-process
 *     cache) and answers HTTP 307 straight to it — the bytes never touch
 *     Vercel Compute. Range requests work end-to-end (verified 206).
 *   • ?download=1 → proxied ONCE per explicit click so the browser gets
 *     a branded attachment filename — set ELMINYAWE_DIRECT_DOWNLOADS=1
 *     to redirect these too (zero compute bandwidth).
 *   • ?proxy=1 → force the byte-proxy (escape hatch for visitors whose
 *     ISP blocks onlyfiles).
 *   • Local/mirrored files (dev) → streamed from disk as before.
 * ============================================================ */

function directDownloadsEnabled(): boolean {
  return (process.env.ELMINYAWE_DIRECT_DOWNLOADS || '').trim() === '1'
}

function setCommonHeaders(resHeaders: Headers, ext: string, download: boolean, filename: string) {
  resHeaders.set('Content-Type', ext === 'mp3' ? 'audio/mpeg' : 'video/mp4')
  resHeaders.set('Accept-Ranges', 'bytes')
  resHeaders.set(
    'Content-Disposition',
    `${download ? 'attachment' : 'inline'}; filename="${filename}"`
  )
}

/** 307 → direct storage URL. The redirect is tiny and CDN-cacheable. */
function redirectTo(url: string): Response {
  return new Response(null, {
    status: 307,
    headers: {
      Location: url,
      // dl tokens outlive the cache window; keep it conservative anyway.
      'Cache-Control': 'public, max-age=60, s-maxage=120, stale-while-revalidate=600',
    },
  })
}

function parseRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return null
  const m = header.match(/^bytes=(\d+)-(\d*)$/)
  if (!m) return null
  const start = parseInt(m[1], 10)
  const end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1
  if (start > end || start >= size) return null
  return { start, end }
}

async function handle(req: NextRequest, fileParam: string) {
  const limit = rateLimit(clientKey(req), 600, 10 * 60_000)
  if (!limit.ok) {
    return new Response('طلبات كثيرة؛ حاول لاحقًا.', {
      status: 429,
      headers: { 'Retry-After': String(limit.retryAfterSec) },
    })
  }

  const file = resolveBrandedFile(fileParam)
  if (!file) {
    /* tell the visitor WHY an L-key link died: it predates the
     * durable-storage fix and lived only on the old ephemeral disk. */
    const expired = new RegExp(`^${BRAND}-L[A-Za-z0-9_-]{4,}\\.(mp3|mp4)$`).test(fileParam)
    return new Response(
      expired
        ? `${BRAND} — انتهت صلاحية هذا الملف (حُفظ مؤقتًا قبل تحديث الحفظ الدائم للتخزين). أعد التحويل وسيعمل رابطك الجديد بلا انتهاء.`
        : `${BRAND} — الرابط غير موجود`,
      { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
    )
  }

  const download = req.nextUrl.searchParams.get('download') === '1'
  const forceProxy = req.nextUrl.searchParams.get('proxy') === '1'
  const brandedName = `${BRAND}.${file.ext}`
  const resHeaders = new Headers()
  setCommonHeaders(resHeaders, file.ext, download, brandedName)

  // ---------- Local storage (or warm local mirror of a cloud upload) ----------
  if (file.storage === 'local' || file.localPath) {
    const stat = fs.statSync(file.localPath || file.url)
    const total = stat.size
    if (total > MAX_FILE_BYTES) return new Response('Media exceeds size limit', { status: 413 })
    const rangeHeader = req.headers.get('range')
    if (rangeHeader && (rangeHeader.length > 120 || !/^bytes=(?:\d+-\d*|-\d+)$/.test(rangeHeader))) {
      return new Response(null, { status: 416 })
    }
    let range = parseRange(rangeHeader, total)
    if (rangeHeader && !range) {
      resHeaders.set('Content-Range', `bytes */${total}`)
      return new Response(null, { status: 416, headers: resHeaders })
    }
    if (req.method === 'HEAD') {
      resHeaders.set('Content-Length', String(total))
      return new Response(null, { status: 200, headers: resHeaders })
    }
    if (range) {
      resHeaders.set('Content-Range', `bytes ${range.start}-${range.end}/${total}`)
      resHeaders.set('Content-Length', String(range.end - range.start + 1))
      return new Response(localFileStream(file.localPath || file.url, range), { status: 206, headers: resHeaders })
    }
    resHeaders.set('Content-Length', String(total))
    return new Response(localFileStream(file.localPath || file.url), { status: 200, headers: resHeaders })
  }

  // ---------- OnlyFiles: resolve the temp direct URL, then redirect ----------
  if (file.storage === 'onlyfiles') {
    let dlUrl: string
    try {
      dlUrl = await resolveOnlyFilesDirect(file.id, file.ext, { signal: req.signal })
    } catch (err) {
      console.warn('[playback] resolve failed:', String((err as Error).message || err).slice(0, 140), '| key:', file.id)
      return new Response('Media unavailable — أعد المحاولة بعد لحظات', { status: 502 })
    }
    if (!forceProxy && !(download && !directDownloadsEnabled())) {
      return redirectTo(dlUrl)
    }
    /* fall through to the byte-proxy (explicit download clicks or ?proxy=1) */
    return proxyBytes(req, dlUrl, resHeaders, file.id)
  }

  return new Response('Storage unavailable', { status: 502 })
}

/** Byte-proxy with Range pass-through + one FRESH-resolve retry (token expiry). */
async function proxyBytes(req: NextRequest, dlUrl: string, resHeaders: Headers, id: string): Promise<Response> {
  const rangeHeader = req.headers.get('range')
  if (rangeHeader && (rangeHeader.length > 120 || !/^bytes=(?:\d+-\d*|-\d+)$/.test(rangeHeader))) {
    return new Response(null, { status: 416 })
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 60_000)
  req.signal.addEventListener('abort', () => controller.abort(), { once: true })
  const fetchOnce = (url: string) =>
    fetch(url, {
      method: 'GET',
      cache: 'no-store',
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: '*/*', ...(rangeHeader ? { Range: rangeHeader } : {}) },
      redirect: 'error',
      signal: controller.signal,
    })
  try {
    let up = await fetchOnce(dlUrl)
    // One retry with a FRESH dl token — tokens expire and 403/404/5xx here.
    if ([403, 404, 410].includes(up.status) || up.status >= 500 || up.status === 429) {
      await up.body?.cancel().catch(() => {})
      invalidateDlCache(id)
      try {
        dlUrl = await resolveOnlyFilesDirect(id, undefined, { signal: controller.signal })
        up = await fetchOnce(dlUrl)
      } catch {
        /* fall through with the original response */
      }
    }
    if (up.status === 416) {
      const value = up.headers.get('content-range')
      if (value) resHeaders.set('Content-Range', value)
      await up.body?.cancel().catch(() => {})
      return new Response(null, { status: 416, headers: resHeaders })
    }
    if (!up.ok) {
      await up.body?.cancel().catch(() => {})
      return new Response('Storage unavailable', { status: up.status === 404 ? 404 : 502 })
    }
    const contentType = up.headers.get('content-type') || ''
    if (/^(?:text\/html|text\/plain|application\/json)/i.test(contentType)) {
      await up.body?.cancel().catch(() => {})
      return new Response('Storage returned a page, not media', { status: 502 })
    }
    const contentRange = up.headers.get('content-range') || ''
    const rangeTotal = contentRange.match(/\/(\d+)$/)?.[1] || null
    const total = Number(rangeTotal || up.headers.get('content-length'))
    if (Number.isFinite(total) && total > MAX_FILE_BYTES) {
      await up.body?.cancel().catch(() => {})
      return new Response('Media exceeds size limit', { status: 413 })
    }
    for (const header of ['cache-control', 'etag', 'last-modified']) {
      const value = up.headers.get(header)
      if (value) resHeaders.set(header, value)
    }
    if (req.method === 'HEAD') {
      await up.body?.cancel().catch(() => {})
      if (up.status === 206 && rangeTotal) resHeaders.set('Content-Length', rangeTotal)
      else {
        const cl = up.headers.get('content-length')
        if (cl) resHeaders.set('Content-Length', cl)
      }
      return new Response(null, { status: 200, headers: resHeaders })
    }
    if (up.status === 206) {
      const cr = up.headers.get('content-range')
      if (cr) resHeaders.set('Content-Range', cr)
    }
    const cl = up.headers.get('content-length')
    if (cl) resHeaders.set('Content-Length', cl)
    if (!up.body) return new Response(null, { status: 502, headers: resHeaders })
    return new Response(up.body, { status: up.status, headers: resHeaders })
  } catch (err) {
    const e = err as Error & { cause?: Error }
    console.warn('[playback] proxy failed:', String(e.message || e), '| cause:', String(e.cause?.message || ''), '| key:', id)
    return new Response('Media unavailable', { status: 502 })
  } finally {
    clearTimeout(timer)
  }
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ file: string }> }) {
  const { file } = await ctx.params
  return handle(req, file)
}

export async function HEAD(req: NextRequest, ctx: { params: Promise<{ file: string }> }) {
  const { file } = await ctx.params
  return handle(req, file)
}
