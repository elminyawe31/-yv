/* ============================================================
 *  ELMINYAWE records document transport — Vercel Blob (v6.1).
 *
 *  Replaces the Catbox album document store (v5.4): Catbox hard-blocks
 *  datacentre IPs incl. every Vercel server (see onlyfiles.ts header).
 *  Blob is ALREADY wired to this project — the BLOB_* env vars survive
 *  from the v5.2 era, zero new accounts, zero new tokens.
 *
 *  ⚠ PRIVATE STORE (v6.1 root-cause fix): this project's Blob store is
 *  configured PRIVATE — the API rejects `x-vercel-blob-access: public`
 *  with 400 "Cannot use public access on a private store", and public
 *  (unauthenticated) GETs answer 403. Every read therefore carries the
 *  Bearer token and every write advertises `private` access, exactly as
 *  @vercel/blob's get()/put() do for private stores. No user-facing URL
 *  ever needs public blob access — all reads come from our own functions.
 *
 *  PROTOCOL — mirrors @vercel/blob 1.x (no SDK dependency, so bun.lock
 *  stays untouched). Verified against vercel/storage source:
 *    storeId  = BLOB_READ_WRITE_TOKEN.split('_')[3]   (helpers.ts),
 *               falling back to BLOB_STORE_ID minus the `store_` prefix.
 *    write    PUT https://vercel.com/api/blob/?pathname=<p>  (put.ts)
 *             headers: authorization Bearer, x-vercel-blob-store-id,
 *             x-api-version: 13, x-vercel-blob-access: private, …
 *    delete   POST https://vercel.com/api/blob/delete   (del.ts)
 *             body: { "urls": ["<pathname>"] } — best-effort, never fatal.
 *    read     GET https://<id>.public.blob.vercel-storage.com/<p>
 *             + authorization Bearer  (get.ts private path; 404 = missing)
 *
 *  Hardening: the PUT is ADAPTIVE — three wire shapes tried in order and
 *  the first accepted shape is remembered per instance. writeStatus()
 *  exposes live write health; diagWrite() powers /api/health/probe.
 * ============================================================================ */

const BLOB_API = 'https://vercel.com/api/blob'
const BLOB_API_VERSION = '13'
const READ_TIMEOUT_MS = 10_000
const WRITE_TIMEOUT_MS = 15_000

export function blobConfigured(): boolean {
  return !!process.env.BLOB_READ_WRITE_TOKEN
}

/** Normalized store id (no `store_` prefix) — same rule as the SDK. */
function blobStoreId(): string {
  const token = process.env.BLOB_READ_WRITE_TOKEN || ''
  const fromToken = token.split('_')[3] || ''
  const raw = (fromToken || process.env.BLOB_STORE_ID || '').trim()
  return raw.startsWith('store_') ? raw.slice('store_'.length) : raw
}

function authHeaders(storeId: string): Record<string, string> {
  const requestId = `${storeId}:${Date.now()}:${Math.random().toString(16).slice(2)}`
  return {
    authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`,
    'x-vercel-blob-store-id': storeId,
    'x-api-version': BLOB_API_VERSION,
    'x-api-blob-request-id': requestId,
    'x-api-blob-request-attempt': '0',
  }
}

function blobObjectUrl(pathname: string): string {
  const id = blobStoreId()
  if (!id) throw new Error('لا يمكن اشتقاق معرّف مخزن Blob.')
  return `https://${id}.public.blob.vercel-storage.com/${pathname}`
}

/** Read any blob object as text (PRIVATE store — Bearer auth required).
 * null = object missing (fresh/bootstrap state). Throws on auth/network. */
export async function readBlobText(pathname: string): Promise<string | null> {
  if (!blobConfigured()) throw new Error('BLOB_READ_WRITE_TOKEN غير مضبوط.')
  /* Object hosts differ by store access mode: PUBLIC stores serve at
   * {id}.public.blob... while PRIVATE stores serve at {id}.private.blob...
   * (confirmed via the REST PUT response url, 2026-11-29). Reading the wrong
   * host answers 404 even for existing objects, so try public auth-less →
   * public authed → private authed, then the REST API as a last resort.
   * The winning host is cached per instance. */
  const id = blobStoreId()
  if (!id) throw new Error('لا يمكن اشتقاق معرّف مخزن Blob.')
  const token = process.env.BLOB_READ_WRITE_TOKEN || ''
  const candidates: Array<{ url: string; auth: boolean }> = []
  const cachedHost = g2.__elminyaweReadHost
  if (cachedHost) {
    candidates.push({ url: `https://${cachedHost}/${pathname}`, auth: g2.__elminyaweReadMode !== 'pub' })
  } else {
    candidates.push(
      { url: `https://${id}.public.blob.vercel-storage.com/${pathname}`, auth: false },
      { url: `https://${id}.public.blob.vercel-storage.com/${pathname}`, auth: true },
      { url: `https://${id}.private.blob.vercel-storage.com/${pathname}`, auth: true },
    )
  }
  let lastStatus = 0
  const trace: string[] = []
  /* ANY candidate failure (403 wrong-host, 404 missing, 5xx blip) just means
   * "try the next candidate" — a private store 403s its public host, and a
   * fresh write can race propagation. The REST API read is the last resort
   * and the only place that decides null (missing) vs throw (broken). */
  for (let round = 0; round < 2; round++) {
    for (const cand of candidates) {
      const res = await fetch(cand.url, {
        headers: cand.auth ? { authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      })
      trace.push(`${new URL(cand.url).host}${cand.auth ? '+auth' : ''} → ${res.status}`)
      if (res.ok) {
        g2.__elminyaweReadHost = new URL(cand.url).host
        g2.__elminyaweReadMode = cand.auth ? 'priv' : 'pub'
        return await res.text()
      }
      lastStatus = res.status
      await res.body?.cancel().catch(() => {})
    }
    if (round === 0) await new Promise((s) => setTimeout(s, 400))
  }
  const res = await fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
    headers: authHeaders(id),
    cache: 'no-store',
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  })
  trace.push(`rest-api → ${res.status}`)
  g2.__elminyaweReadTrace = trace
  if (res.ok) return await res.text()
  lastStatus = res.status || lastStatus
  await res.body?.cancel().catch(() => {})
  g2.__elminyaweReadTrace = trace
  if (lastStatus === 404) return null
  throw new Error(`Blob read HTTP ${lastStatus}`)
}

/** Candidate trace of the last read (diagnostics). */
export function lastReadTrace(): string[] {
  return g2.__elminyaweReadTrace || []
}

/**
 * Write-visibility probe (diagnostics): write a UNIQUE-path object (default
 * random suffix), read back the canonical URL the API returned, and report
 * every header that hints at caching. Answers three questions separately:
 * 1) does the REST write land at all? 2) does the canonical URL serve the
 * fresh bytes? 3) is the object host CDN-caching? */
export async function writeVisibilityProbe(): Promise<unknown> {
  const id = blobStoreId()
  if (!id) return { error: 'no store id' }
  const token = process.env.BLOB_READ_WRITE_TOKEN || ''
  const base = `https://${id}.private.blob.vercel-storage.com/`
  const out: Record<string, unknown> = {}
  const privatePut = async (pn: string, body: string, noSuffix: boolean) =>
    await fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pn)}`, {
      method: 'PUT',
      headers: {
        ...authHeaders(id),
        'x-vercel-blob-access': 'private',
        'x-content-type': 'application/json',
        ...(noSuffix ? { 'x-add-random-suffix': '0', 'x-allow-overwrite': '1' } : {}),
      },
      body,
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    })
  const readUrl = async (url: string) => {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    })
    const text = await res.text()
    return { status: res.status, cache: res.headers.get('x-vercel-cache'), body: text.slice(0, 140), matches: text.startsWith('ELMINYAWE-PROBE') }
  }

  try {
    /* 1) unique path + default random suffix → is the canonical URL immediately fresh? */
    const pn1 = `elminyawe/probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
    const p1 = await privatePut(pn1, 'ELMINYAWE-PROBE-ONE', false)
    const j1 = (await p1.json().catch(() => null)) as { url?: string; pathname?: string } | null
    out.exp1 = { putStatus: p1.status, canonicalPathname: j1?.pathname, ...(j1?.url ? await readUrl(j1.url) : {}) }

    /* 2) unique path + suffix suppressed → does x-add-random-suffix:0 work? */
    const pn2 = `elminyawe/probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
    const p2 = await privatePut(pn2, 'ELMINYAWE-PROBE-TWO', true)
    const j2 = (await p2.json().catch(() => null)) as { url?: string; pathname?: string } | null
    out.exp2 = { putStatus: p2.status, canonicalPathname: j2?.pathname, ...(j2?.url ? await readUrl(j2.url) : {}) }

    /* 3) overwrite cycle on one path: A → read → B → read (freshness) */
    const pn3 = `elminyawe/probe-ow-${Date.now()}.json`
    const url3 = `https://${id}.private.blob.vercel-storage.com/${pn3}`
    await privatePut(pn3, 'ELMINYAWE-PROBE-A', true)
    const rA = await readUrl(url3)
    await privatePut(pn3, 'ELMINYAWE-PROBE-B', true)
    const rB = await readUrl(url3)
    out.exp3 = { afterA: rA, afterB: rB, overwriteVisible: rB.matches && String(rB.body).includes('PROBE-B') }

    /* 4) the fixed records doc: cache state + first bytes */
    const rr = await readUrl(`${base}elminyawe/records.json`)
    out.recordsDoc = { pathname: 'elminyawe/records.json', ...rr }

    /* 5) cache-busting query on the private host — works or query-blind? */
    const cb1 = await readUrl(`${base}elminyawe/records.json?cb=${Date.now()}-a`)
    const cb2 = await readUrl(`${base}elminyawe/records.json?cb=${Date.now()}-b`)
    out.queryBust = { first: cb1, second: cb2, busts: cb1.cache === 'MISS' }

    /* 6) REST API GET for the fixed path (origin?) */
    const rest = await fetch(`${BLOB_API}/?pathname=${encodeURIComponent('elminyawe/records.json')}`, {
      headers: { authorization: `Bearer ${token}`, 'x-vercel-blob-store-id': id, 'x-api-version': BLOB_API_VERSION },
      cache: 'no-store',
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    })
    const restText = await rest.text()
    out.restGet = {
      status: rest.status,
      cache: rest.headers.get('x-vercel-cache'),
      contentType: rest.headers.get('content-type'),
      bodyPrefix: restText.slice(0, 140),
    }

    /* cleanup */
    const del = await fetch(`${BLOB_API}/delete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-vercel-blob-store-id': id },
      body: JSON.stringify({ urls: [pn1, pn2, pn3].map((p) => `https://${id}.private.blob.vercel-storage.com/${p}`) }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    })
    out.deleteStatus = del.status
  } catch (err) {
    out.error = String((err as Error)?.message || err).slice(0, 200)
  }
  return out
}

/** Best-effort delete — mirrors the SDK (POST /delete) and NEVER throws. */
async function deleteBlobObject(pathname: string): Promise<void> {
  try {
    const res = await fetch(`${BLOB_API}/delete`, {
      method: 'POST',
      headers: {
        ...authHeaders(blobStoreId()),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ urls: [pathname] }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    })
    if (!res.ok && res.status !== 404) {
      console.warn(`[docstore] delete HTTP ${res.status} (ignored — best effort)`)
    }
    await res.body?.cancel().catch(() => {})
  } catch (err) {
    console.warn('[docstore] delete failed (ignored):', String((err as Error).message || err).slice(0, 120))
  }
}

/* ---------------- adaptive PUT (wire shapes × access modes) ----------------
 * Blob stores come in two access modes: PRIVATE (older default) and PUBLIC
 * (stores created via the REST API on newer accounts, verified 2026-11-28).
 * The private flag on a public store makes every PUT answer 404, and vice
 * versa — so the ladder tries each wire shape with both flags and caches
 * the first winner per instance. */

interface PutShape {
  name: string
  run: (storeId: string, pathname: string, text: string) => Promise<Response>
}

function apiPut(storeId: string, pathname: string, text: string, access: 'private' | 'public', minimal: boolean): Promise<Response> {
  const headers: Record<string, string> = {
    ...authHeaders(storeId),
    'x-vercel-blob-access': access,
    'x-content-type': 'application/json',
  }
  if (!minimal) {
    headers['x-add-random-suffix'] = '0'
    headers['x-allow-overwrite'] = '1'
  }
  return fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
    method: 'PUT',
    headers,
    body: text,
    signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
  })
}

function storePut(storeId: string, pathname: string, text: string, access: 'private' | 'public'): Promise<Response> {
  return fetch(`https://${storeId}.public.blob.vercel-storage.com/${pathname}`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`,
      'x-vercel-blob-store-id': storeId,
      'x-vercel-blob-access': access,
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-content-type': 'application/json',
    },
    body: text,
    signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
  })
}

const putShapes: PutShape[] = [
  { name: 'api-put-priv', run: (s, p, t) => apiPut(s, p, t, 'private', false) },
  { name: 'api-put-pub', run: (s, p, t) => apiPut(s, p, t, 'public', false) },
  { name: 'api-put-min-priv', run: (s, p, t) => apiPut(s, p, t, 'private', true) },
  { name: 'api-put-min-pub', run: (s, p, t) => apiPut(s, p, t, 'public', true) },
  { name: 'store-put-priv', run: (s, p, t) => storePut(s, p, t, 'private') },
  { name: 'store-put-pub', run: (s, p, t) => storePut(s, p, t, 'public') },
]

const g2 = globalThis as unknown as {
  __elminyawePutShape?: string
  __elminyaweReadMode?: 'pub' | 'priv'
  __elminyaweReadHost?: string
  __elminyaweLastWriteUrl?: string
  __elminyaweReadTrace?: string[]
  __elminyaweWriteStatus?: { attempted: boolean; ok: boolean | null; error?: string; shape?: string }
}
g2.__elminyaweWriteStatus ??= { attempted: false, ok: null }

/** Live write health for /api/health — no extra cost, reflects real writes. */
export function writeStatus(): { attempted: boolean; ok: boolean | null; error?: string; shape?: string } {
  return g2.__elminyaweWriteStatus!
}

/** Canonical URL of the most recent successful write (diagnostics). */
export function lastWriteUrl(): string {
  return g2.__elminyaweLastWriteUrl || ''
}

function markWrite(ok: boolean, shape?: string, error?: string): void {
  g2.__elminyaweWriteStatus = { attempted: true, ok, ...(shape ? { shape } : {}), ...(error ? { error: error.slice(0, 160) } : {}) }
}

/** Write any blob object (single stable pathname; adaptive shape + retry). */
export async function writeBlobText(pathname: string, text: string): Promise<void> {
  if (!blobConfigured()) throw new Error('BLOB_READ_WRITE_TOKEN غير مضبوط.')
  const storeId = blobStoreId()
  if (!storeId) throw new Error('لا يمكن اشتقاق معرّف مخزن Blob.')

  const preferred = g2.__elminyawePutShape
  const order = preferred
    ? [...putShapes.filter((s) => s.name === preferred), ...putShapes.filter((s) => s.name !== preferred)]
    : putShapes

  let lastError = ''
  for (const shape of order) {
    try {
      const res = await shape.run(storeId, pathname, text)
      if (res.ok) {
        const meta = (await res.json().catch(() => null)) as { url?: string; pathname?: string } | null
        g2.__elminyaweLastWriteUrl = meta?.url || ''
        g2.__elminyawePutShape = shape.name
        markWrite(true, shape.name)
        return
      }
      const detail = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null
      lastError = `HTTP ${res.status} (${detail?.error?.code || '?'}): ${String(detail?.error?.message || '').slice(0, 120)}`
      await res.body?.cancel().catch(() => {})
      /* Overwrite rejected → best-effort delete, then one retry of the
       * SAME shape before moving on. */
      if (
        detail?.error?.code === 'precondition_failed' ||
        detail?.error?.code === 'not_allowed' ||
        /exists|overwrite|conflict/i.test(lastError)
      ) {
        await deleteBlobObject(pathname)
        const retry = await shape.run(storeId, pathname, text)
        if (retry.ok) {
          const meta2 = (await retry.json().catch(() => null)) as { url?: string } | null
          g2.__elminyaweLastWriteUrl = meta2?.url || ''
          g2.__elminyawePutShape = shape.name
          markWrite(true, shape.name)
          return
        }
        lastError = `HTTP ${retry.status} after delete+retry`
        await retry.body?.cancel().catch(() => {})
      }
    } catch (err) {
      lastError = String((err as Error).message || err)
    }
  }
  markWrite(false, undefined, lastError)
  throw new Error(`Blob write failed (${order.map((s) => s.name).join(' → ')}): ${lastError.slice(0, 160)}`)
}

/* ---------------- raw per-shape diagnostic (temporary) ---------------- */

export interface WriteDiag {
  shape: string
  ok: boolean
  status?: number
  code?: string
  message?: string
  ms: number
}

/**
 * Try EVERY wire shape against the SAME pathname (later shapes may fail
 * "exists" once one succeeds — that itself is diagnostic), then probe the
 * delete endpoint and read back. Returns RAW results for /api/health/probe.
 */
export async function diagWrite(
  pathname: string,
  text: string
): Promise<{
  shapes: WriteDiag[]
  delete: { status?: number; error?: string }
  readBack: string | null
  storeIdLen: number
  tokenSegs: number
}> {
  const storeId = blobStoreId()
  const shapes: WriteDiag[] = []
  for (const shape of putShapes) {
    const t0 = Date.now()
    try {
      const res = await shape.run(storeId, pathname, text)
      const j = res.ok ? null : ((await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null)
      await res.body?.cancel().catch(() => {})
      shapes.push({
        shape: shape.name,
        ok: res.ok,
        status: res.status,
        ...(j?.error?.code ? { code: j.error.code } : {}),
        ...(j?.error?.message ? { message: String(j.error.message).slice(0, 160) } : {}),
        ms: Date.now() - t0,
      })
    } catch (err) {
      shapes.push({ shape: shape.name, ok: false, message: String((err as Error).message || err).slice(0, 160), ms: Date.now() - t0 })
    }
  }
  const del: { status?: number; error?: string } = {}
  try {
    const res = await fetch(`${BLOB_API}/delete`, {
      method: 'POST',
      headers: { ...authHeaders(storeId), 'content-type': 'application/json' },
      body: JSON.stringify({ urls: [pathname] }),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    })
    del.status = res.status
    await res.body?.cancel().catch(() => {})
  } catch (err) {
    del.error = String((err as Error).message || err).slice(0, 120)
  }
  let readBack: string | null = null
  try {
    readBack = await readBlobText(pathname)
  } catch (err) {
    readBack = 'READ-ERR: ' + String((err as Error).message || err).slice(0, 120)
  }
  return {
    shapes,
    delete: del,
    readBack,
    storeIdLen: storeId.length,
    tokenSegs: (process.env.BLOB_READ_WRITE_TOKEN || '').split('_').length,
  }
}

/* ---------------- records document helpers (fixed pathname) ---------------- */

const RECORDS_PATHNAME = 'elminyawe/records.json'

/** Read the records document; null = fresh/bootstrap state. */
export async function readDocText(): Promise<string | null> {
  return readBlobText(RECORDS_PATHNAME)
}

/** Overwrite the records document. */
export async function writeDocText(text: string): Promise<void> {
  return writeBlobText(RECORDS_PATHNAME, text)
}
