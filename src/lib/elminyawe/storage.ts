import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { probeOnlyFilesObject, uploadOnlyFiles, onlyFilesShortUrl } from './onlyfiles'
import { BRAND, MAX_FILE_BYTES, MEDIA_DIR, type MediaExt } from './brand'

/* ============================================================================
 *  Media file persistence — v6 (OnlyFiles ONLY on the server).
 *
 *  THE LADDER:
 *    1. OnlyFiles — the ONLY durable home for media on Vercel (Catbox is
 *       gone: it hard-blocks datacentre IPs incl. Vercel/AWS — see
 *       onlyfiles.ts). Uploads are budget-aware, retried 3× with backoff,
 *       and Range-verified after landing (the /dl/ token must really serve
 *       the bytes before we hand the user a link).
 *    2. Local disk under MEDIA_DIR — OFF-Vercel only (dev / self-host).
 *       On Vercel a final OnlyFiles failure THROWS with a clear Arabic
 *       message — the v5.2 class of "dead L-links" never comes back.
 *
 *  NUMBERS (records / history / settings) live in records.ts on Vercel
 *  Blob. Media FILES never touch any other storage.
 * ============================================================================ */

export interface StoredMedia {
  fileKey: string
  ext: MediaExt
  storage: 'onlyfiles' | 'local'
  remotePageUrl?: string
  localPath?: string
  sizeBytes: number
}

export interface BrandedFile {
  id: string
  ext: MediaExt
  storage: 'onlyfiles' | 'local'
  url: string
  /** Local mirror path (for warm same-instance replays). */
  localPath?: string
}

/** Local-disk files (dev/self-host legacy keys) — L + 16 hex chars. */
const LOCAL_KEY_RE = /^L[0-9a-f]{16}$/
const LOCAL_PREFIX = 'L'
/** OnlyFiles files mirrored locally under this prefix (same-instance warmth). */
const MIRROR_PREFIX = 'C'

function mirrorPath(key: string, ext: MediaExt): string {
  return path.join(MEDIA_DIR, `${MIRROR_PREFIX}${key}.${ext}`)
}

/** Best-effort local mirror of an uploaded file (never fails the pipeline). */
function mirrorLocally(srcFile: string, key: string, ext: MediaExt): string | null {
  try {
    fs.mkdirSync(MEDIA_DIR, { recursive: true })
    const dest = mirrorPath(key, ext)
    fs.copyFileSync(srcFile, dest)
    return dest
  } catch (err) {
    console.warn('[storage] local mirror failed (non-fatal):', String((err as Error).message || err).slice(0, 160))
    return null
  }
}

/** Public branded path for a stored media file. */
export function brandedPathForKey(fileKey: string, ext: MediaExt): string {
  return `/e/${BRAND}-${fileKey}.${ext}`
}

/**
 * Resolve a public /e/:filename back to a media source.
 *  - `L`+16-hex keys map to files under MEDIA_DIR (dev/self-host).
 *  - EVERYTHING else is an OnlyFiles id (stateless: short URL → page → dl).
 */
export function resolveBrandedFile(filename: string): BrandedFile | null {
  if (typeof filename !== 'string') return null
  const match = new RegExp(`^${BRAND}-([A-Za-z0-9_-]{1,128})\\.(mp3|mp4)$`).exec(filename)
  if (!match) return null
  const [, key, ext] = match
  if (LOCAL_KEY_RE.test(key)) {
    const localPath = path.join(MEDIA_DIR, `${key}.${ext}`)
    if (fs.existsSync(localPath)) {
      return { id: key, ext: ext as MediaExt, storage: 'local', url: localPath }
    }
    return null
  }
  const id = key
  const mirrored = mirrorPath(id, ext as MediaExt)
  return {
    id,
    ext: ext as MediaExt,
    storage: 'onlyfiles',
    url: onlyFilesShortUrl(id),
    ...(fs.existsSync(mirrored) ? { localPath: mirrored } : {}),
  }
}

function magicBytesValid(head: Buffer, ext: MediaExt): boolean {
  return ext === 'mp3'
    ? head.toString('ascii', 0, 3) === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)
    : ['ftyp', 'styp'].includes(head.toString('ascii', 4, 8))
}

export function assertMediaFile(file: string, ext: MediaExt): number {
  const stat = fs.statSync(file)
  if (!stat.isFile() || stat.size < 12 || stat.size > MAX_FILE_BYTES) {
    throw new Error('الملف فارغ أو تجاوز الحد الأقصى.')
  }
  const fd = fs.openSync(file, 'r')
  const bytes = Buffer.alloc(16)
  try {
    fs.readSync(fd, bytes, 0, 16, 0)
  } finally {
    fs.closeSync(fd)
  }
  if (!magicBytesValid(bytes, ext)) throw new Error(`ملف التحويل ليس ${ext.toUpperCase()} حقيقيًا.`)
  return stat.size
}

/** Progress note emitted by saveMedia — optional localized terminal line. */
export interface StorageProgressNote {
  message: string
  en: string
}

/** OnlyFiles upload attempts — 3 tries ride out brief bad-windows. */
const UPLOAD_ATTEMPTS = 3
/** Never spend more than this on a single upload attempt. */
const UPLOAD_ATTEMPT_CAP_MS = 120_000

/**
 * Persist the converted file — OnlyFiles (v6).
 * Budget-aware retries; the upload is Range-verified before being trusted.
 * On Vercel a final failure THROWS (no dead links); off-Vercel the local
 * disk remains the dev/self-host fallback where it is genuinely durable.
 */
export async function saveMedia(
  file: string,
  ext: MediaExt,
  opts: {
    deadlineAt: number
    signal?: AbortSignal
    displayName?: string
    onProgress?: (stage: string, note?: StorageProgressNote) => void
  }
): Promise<StoredMedia> {
  const sizeBytes = assertMediaFile(file, ext)
  const onProgress = opts.onProgress ?? (() => {})
  const sizeMB = (sizeBytes / 1048576).toFixed(1)

  let lastError = ''
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    if (opts.signal?.aborted) throw new Error('أُلغِيَ التحويل بعد إغلاق الطلب.')
    const remaining = Math.max(opts.deadlineAt - Date.now(), 8_000)
    const budget = Math.min(remaining, UPLOAD_ATTEMPT_CAP_MS)
    try {
      onProgress('upload', {
        message:
          attempt === 1
            ? `رفع الملف إلى التخزين السحابي (${sizeMB}MB)...`
            : `إعادة محاولة الرفع (${attempt}/${UPLOAD_ATTEMPTS})...`,
        en:
          attempt === 1
            ? `Uploading the file to cloud storage (${sizeMB}MB)...`
            : `Retrying the upload (${attempt}/${UPLOAD_ATTEMPTS})...`,
      })
      const saved = await uploadOnlyFiles(file, {
        displayName: opts.displayName,
        timeoutMs: budget,
        signal: opts.signal,
      })
      onProgress('verify')
      let check
      for (let i = 0; i < 2; i++) {
        check = await probeOnlyFilesObject(saved.id, ext, { signal: opts.signal })
        if (check.ok) break
        if (i < 1) await new Promise((r) => setTimeout(r, 1_000))
      }
      if (!check?.ok) {
        throw new Error(`لم تُتح قراءة الملف المرفوع (HTTP ${check?.status ?? 'غير متاح'}).`)
      }
      // Keep a warm local mirror so same-instance replays hit the disk.
      mirrorLocally(file, saved.id, ext)
      return {
        fileKey: saved.id,
        ext,
        storage: 'onlyfiles',
        remotePageUrl: saved.pageUrl,
        sizeBytes,
      }
    } catch (err) {
      if (opts.signal?.aborted) throw new Error('أُلغِيَ التحويل بعد إغلاق الطلب.')
      lastError = String((err as Error).message || err)
      console.warn(`[storage] upload attempt ${attempt}/${UPLOAD_ATTEMPTS} failed:`, lastError.slice(0, 200))
      if (attempt < UPLOAD_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 2_000 * attempt))
      }
    }
  }

  /* On Vercel there is no durable disk: fail LOUDLY instead of handing
   * the user a link that dies with the instance (the v5.2 dead-link bug). */
  if (process.env.VERCEL) {
    throw new Error(
      `تعذّر الحفظ في التخزين السحابي بعد ${UPLOAD_ATTEMPTS} محاولات — اضغط «تحويل» مرة أخرى وستنجح عادةً. (${lastError.slice(0, 120)})`
    )
  }

  // Local fallback — dev / self-host (persistent disk there).
  onProgress('store', {
    message: 'تعذّر الوصول للتخزين السحابي — حفظ محلي مؤقت (وضع التطوير)...',
    en: 'Cloud storage unreachable — saving locally (dev mode)...',
  })
  fs.mkdirSync(MEDIA_DIR, { recursive: true })
  const key = `${LOCAL_PREFIX}${crypto.randomBytes(8).toString('hex')}`
  const dest = path.join(MEDIA_DIR, `${key}.${ext}`)
  await fs.promises.copyFile(file, dest)
  return { fileKey: key, ext, storage: 'local', localPath: dest, sizeBytes }
}

/** Build a Web ReadableStream for a local media file (for /e route responses). */
export function localFileStream(localPath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const stream = fs.createReadStream(localPath, range)
  return Readable.toWeb(stream) as ReadableStream<Uint8Array>
}
