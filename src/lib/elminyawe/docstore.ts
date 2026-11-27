/* ============================================================
 *  ELMINYAWE records document transport — Vercel Blob (v6).
 *
 *  Replaces the Catbox album document store (v5.4): Catbox hard-blocks
 *  datacentre IPs incl. every Vercel server (see onlyfiles.ts header).
 *  Blob is ALREADY wired to this project — the BLOB_* env vars survive
 *  from the v5.2 era, zero new accounts, zero new tokens.
 *
 *  PROTOCOL — mirrors @vercel/blob 1.x exactly (no SDK dependency, so
 *  bun.lock stays untouched and the build stays reproducible):
 *    storeId  = BLOB_READ_WRITE_TOKEN.split('_')[3]   (parseStoreIdFromReadWriteToken
 *               in vercel/storage packages/blob/src/helpers.ts), falling back
 *               to BLOB_STORE_ID with a stripped `store_` prefix.
 *    write    PUT https://vercel.com/api/blob/?pathname=<p>
 *             headers: authorization Bearer <rw-token>, x-vercel-blob-store-id,
 *             x-api-version: 13, x-vercel-blob-access: public,
 *             x-add-random-suffix: 0, x-allow-overwrite: 1, x-content-type.
 *             The API rejects overwrites by default → the SDK-era pattern is
 *             DELETE-then-PUT; both calls carry the same auth headers.
 *    read     GET https://<storeId>.public.blob.vercel-storage.com/<pathname>
 *             (public, no auth; a MISSING object answers 403/404 — verified)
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

function blobObjectUrl(pathname: string): string {
  const id = blobStoreId()
  if (!id) throw new Error('لا يمكن اشتقاق معرّف مخزن Blob.')
  return `https://${id}.public.blob.vercel-storage.com/${pathname}`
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

/** Read any blob object as text; null = object missing (fresh/bootstrap state). */
export async function readBlobText(pathname: string): Promise<string | null> {
  if (!blobConfigured()) throw new Error('BLOB_READ_WRITE_TOKEN غير مضبوط.')
  const res = await fetch(blobObjectUrl(pathname), {
    cache: 'no-store',
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  })
  if (res.status === 403 || res.status === 404) return null
  if (!res.ok) throw new Error(`Blob read HTTP ${res.status}`)
  return res.text()
}

/** Delete a blob object if present (best-effort — part of writeBlobText). */
async function deleteBlobObject(pathname: string): Promise<void> {
  try {
    const res = await fetch(`${BLOB_API}/?url=${encodeURIComponent(pathname)}`, {
      method: 'DELETE',
      headers: authHeaders(blobStoreId()),
      signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
    })
    if (res.ok || res.status === 404 || res.status === 403) return
    throw new Error(`Blob delete HTTP ${res.status}`)
  } catch (err) {
    /* A failed delete must not block the fresh PUT — the API may answer
     * 404/403 for a missing object; anything else is logged upstream. */
    if (!/HTTP 40[34]/.test(String((err as Error).message))) {
      throw err
    }
  }
}

/** Write any blob object (single stable pathname, overwrite-safe). */
export async function writeBlobText(pathname: string, text: string): Promise<void> {
  if (!blobConfigured()) throw new Error('BLOB_READ_WRITE_TOKEN غير مضبوط.')
  const storeId = blobStoreId()
  /* The Blob API rejects overwriting an existing pathname by default
   * (allowOverwrite is client-token-only in SDK v1) → delete, then put. */
  await deleteBlobObject(pathname)
  const res = await fetch(`${BLOB_API}/?pathname=${encodeURIComponent(pathname)}`, {
    method: 'PUT',
    headers: {
      ...authHeaders(storeId),
      'x-vercel-blob-access': 'public',
      'x-add-random-suffix': '0',
      'x-allow-overwrite': '1',
      'x-content-type': 'application/json',
    },
    body: text,
    signal: AbortSignal.timeout(WRITE_TIMEOUT_MS),
  })
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null
    throw new Error(`Blob write HTTP ${res.status} (${detail?.error?.code || '?'}): ${String(detail?.error?.message || '').slice(0, 120)}`)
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
