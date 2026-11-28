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

/** Normalized store id (no `store_` prefix) — BLOB_STORE_ID env is
 * AUTHORITATIVE when set: newer Blob store tokens may not embed the raw
 * store id in token segment [3], which makes every REST PUT answer 404
 * (verified live on a store created 2026-11-28). The token rule stays as
 * the fallback for projects that never set the env. */
function blobStoreId(): string {
  const token = process.env.BLOB_READ_WRITE_TOKEN || ''
  const fromToken = token.split('_')[3] || ''
  const raw = (process.env.BLOB_STORE_ID?.trim() || fromToken).trim()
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
  const res = await fetch(blobObjectUrl(pathname), {
    headers: { authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  })
  if (res.status === 404) return null
  if (!res.ok) {
    await res.body?.cancel().catch(() => {})
    throw new Error(`Blob read HTTP ${res.status}`)
  }
  return res.text()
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

/* ---------------- adaptive PUT (three wire shapes, PRIVATE access) ---------------- */

interface PutShape {
  name: string
  run: (storeId: string, pathname: string, text: string) => Promise<Response>
}

const putShapes: PutShape[] = [
  {
    /* SDK v1.x server put — option headers included (addRandomSuffix=false,
     * allowOverwrite=true) so repeat writes to the same pathname are legal. */
    name: 'api-put',
    run: (storeId, pathname, text) =>
      fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
        method: 'PUT',
        headers: {
          ...authHeaders(storeId),
          'x-vercel-blob-access': 'private',
          'x-add-random-suffix': '0',
          'x-allow-overwrite': '1',
          'x-content-type': 'application/json',
        },
        body: text,
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      }),
  },
  {
    /* SDK-canonical minimal header set — when the API validates option
     * headers strictly for read-write token puts. */
    name: 'api-put-min',
    run: (storeId, pathname, text) =>
      fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
        method: 'PUT',
        headers: {
          ...authHeaders(storeId),
          'x-vercel-blob-access': 'private',
          'x-content-type': 'application/json',
        },
        body: text,
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      }),
  },
  {
    /* Direct-store upload — PUT straight to the object URL (the older
     * protocol some deployments still answer). */
    name: 'store-put',
    run: (storeId, pathname, text) =>
      fetch(`https://${storeId}.public.blob.vercel-storage.com/${pathname}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${process.env.BLOB_READ_WRITE_TOKEN}`,
          'x-vercel-blob-store-id': storeId,
          'x-vercel-blob-access': 'private',
          'x-add-random-suffix': '0',
          'x-allow-overwrite': '1',
          'x-content-type': 'application/json',
        },
        body: text,
        signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
      }),
  },
]

const g2 = globalThis as unknown as {
  __elminyawePutShape?: string
  __elminyaweWriteStatus?: { attempted: boolean; ok: boolean | null; error?: string; shape?: string }
}
g2.__elminyaweWriteStatus ??= { attempted: false, ok: null }

/** Live write health for /api/health — no extra cost, reflects real writes. */
export function writeStatus(): { attempted: boolean; ok: boolean | null; error?: string; shape?: string } {
  return g2.__elminyaweWriteStatus!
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
