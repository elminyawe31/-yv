import fs from 'node:fs'
import path from 'node:path'
import { run } from './runner'
import { resolveFfmpeg, BRAND, type MediaExt } from './brand'

/* ============================================================
 *  Post-processing: clip trimming + ID3 metadata embedding
 *  Runs on the provider output inside the work dir, before
 *  the file is saved to storage. Uses stream copy first for
 *  speed, falling back to a re-encode when copy cuts nothing.
 *
 *  v6 — FFmpeg REALITY CHECK: ffmpeg does NOT exist on Vercel
 *  serverless. hasFfmpeg() probes once per instance and every
 *  ffmpeg-dependent feature now fails FAST with a clear message
 *  instead of spawning doomed processes. MP3 tagging is restored
 *  on Vercel via embedId3Buffer() — a pure-JS ID3v2.3 writer
 *  (UTF-16 text frames + APIC cover art, zero dependencies).
 * ============================================================ */

export interface TrimRange {
  start: number
  end: number
}

export interface TrimOptions {
  file: string
  ext: MediaExt
  start: number
  end: number
  workDir: string
  signal?: AbortSignal
  /** Remaining conversion budget — keeps ffmpeg inside the request deadline. */
  deadlineAt?: number
}

function ffmpegBudget(deadlineAt?: number): number {
  if (!deadlineAt) return 90_000
  return Math.max(5_000, Math.min(90_000, deadlineAt - Date.now() - 2_000))
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size
  } catch {
    return 0
  }
}

/* ---------------- ffmpeg availability (cached per instance) ---------------- */

const g = globalThis as unknown as { __elminyaweFfmpeg?: Promise<boolean> }

/* ffmpeg/ffprobe binaries ship inside node_modules via the
 * @ffmpeg-installer / @ffprobe-installer platform packages (no postinstall
 * scripts, so bun stays happy). They are NOT imported here — Turbopack
 * cannot statically resolve the dynamic requires inside those installers.
 * Instead the binaries are located on disk and shipped through
 * next.config outputFileTracingIncludes. PATH ffmpeg is the fallback. */
function resolveBundledBinary(scope: 'ffmpeg-installer', bin: string): string | null {
  const name = process.platform === 'win32' ? `${bin}.exe` : bin
  const plats = process.platform === 'win32' ? ['win32-x64'] : ['linux-x64', 'darwin-x64', 'darwin-arm64']
  const roots = [
    process.cwd(),
    path.join(process.cwd(), 'node_modules', `@${scope}`),
  ]
  for (const root of roots) {
    for (const plat of plats) {
      const candidate = path.join(root, 'node_modules', `@${scope}`, plat, name)
      try {
        if (fs.existsSync(candidate)) return candidate
      } catch {
        /* not there */
      }
    }
  }
  return null
}

function resolveFfmpegPath(): string {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH
  return resolveBundledBinary('ffmpeg-installer', 'ffmpeg') ?? resolveFfmpeg()
}

/** One-shot probe: is a real ffmpeg binary available on this runtime? */
export function hasFfmpeg(): Promise<boolean> {
  g.__elminyaweFfmpeg ??= (async () => {
    try {
      const { stdout } = await run(resolveFfmpegPath(), ['-version'], { timeout: 6_000 })
      return /ffmpeg version/i.test(stdout)
    } catch {
      return false
    }
  })()
  return g.__elminyaweFfmpeg
}

const NO_FFMPEG_MESSAGE = 'ffmpeg غير متاح على هذا الخادم — هذه الميزة تعمل في التشغيل الذاتي فقط.'

/**
 * Cut [start, end] out of a media file.
 * Returns the path of the trimmed file (always inside workDir).
 * Requires ffmpeg — throws a clear error where it is absent (Vercel).
 */
export async function applyTrim(opts: TrimOptions): Promise<string> {
  if (!(await hasFfmpeg())) throw new Error(NO_FFMPEG_MESSAGE)
  const { file, ext, workDir, signal } = opts
  const start = Math.max(0, Math.floor(opts.start))
  const end = Math.max(start + 1, Math.floor(opts.end))
  const duration = end - start
  const out = path.join(workDir, `trimmed.${ext}`)
  const budget = ffmpegBudget(opts.deadlineAt)

  /* ---- 1) stream copy (fast, near-keyframe accurate) ---- */
  try {
    await run(
      resolveFfmpegPath(),
      [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-ss', String(start),
        '-i', file,
        '-t', String(duration),
        '-c', 'copy',
        '-avoid_negative_ts', 'make_zero',
        out,
      ],
      { timeout: budget, dir: workDir, signal },
    )
    // A successful copy that produced a real file (> 4KB) is good enough.
    if (fileSize(out) > 4096) return out
    fs.rmSync(out, { force: true })
  } catch {
    fs.rmSync(out, { force: true })
    /* fall through to re-encode */
  }

  /* ---- 2) re-encode fallback (frame accurate) ---- */
  const audioArgs = ext === 'mp3'
    ? ['-c:a', 'libmp3lame', '-b:a', '192k']
    : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart']
  await run(
    resolveFfmpegPath(),
    [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-ss', String(start),
      '-i', file,
      '-t', String(duration),
      ...audioArgs,
      out,
    ],
    { timeout: budget, dir: workDir, signal },
  )
  if (fileSize(out) < 1024) {
    throw new Error('تعذّر قص المقطع — نطاق زمني غير صالح.')
  }
  return out
}

export interface Id3Options {
  file: string
  title: string
  artist?: string | null
  /** Local image path (jpg/png) already downloaded to workDir. */
  cover: string | null
  workDir: string
  signal?: AbortSignal
  deadlineAt?: number
}

/* ---------------- pure-JS ID3v2.3 writer (no ffmpeg, no deps) ---------------- */

/** Syncsafe integer — ID3v2 size encoding (4×7 bits). */
function syncsafe(n: number): Buffer {
  return Buffer.from([(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f])
}

/** Text frame, ID3v2.3 encoding 1 (UTF-16LE with BOM) — Arabic-safe. */
function utf16Frame(id: string, text: string): Buffer {
  const body = Buffer.concat([
    Buffer.from([0x01]),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(text, 'utf16le'),
    Buffer.from([0x00, 0x00]),
  ])
  return Buffer.concat([Buffer.from(id, 'ascii'), syncsafe(body.length), Buffer.alloc(2), body])
}

/** APIC frame — attached picture (front cover), JPEG bytes. */
function apicFrame(cover: Buffer): Buffer {
  const body = Buffer.concat([
    Buffer.from([0x00]), // ISO-8859-1 description encoding
    Buffer.from('image/jpeg\u0000', 'latin1'),
    Buffer.from([0x03]), // picture type: front cover
    Buffer.from([0x00]), // empty description
    cover,
  ])
  return Buffer.concat([Buffer.from('APIC', 'ascii'), syncsafe(body.length), Buffer.alloc(2), body])
}

/** Strip an existing ID3v2 tag (any 2.x/3.x/4.x) so ours replaces it. */
function stripExistingId3(audio: Buffer): Buffer {
  if (audio.length > 10 && audio.toString('ascii', 0, 3) === 'ID3') {
    const size = ((audio[6]! & 0x7f) << 21) | ((audio[7]! & 0x7f) << 14) | ((audio[8]! & 0x7f) << 7) | (audio[9]! & 0x7f)
    const footer = (audio[5]! & 0x10) !== 0 ? 10 : 0
    const start = 10 + size + footer
    if (start > 0 && start < audio.length) return audio.subarray(start)
  }
  return audio
}

/**
 * Prepend a fresh ID3v2.3 tag (title/artist/album + cover) to MP3 bytes.
 * Pure Buffer math — works everywhere ffmpeg cannot (Vercel serverless).
 */
export function embedId3Buffer(
  audio: Buffer,
  opts: { title: string; artist?: string | null; cover?: Buffer | null }
): Buffer {
  const frames = [
    utf16Frame('TIT2', opts.title.slice(0, 200)),
    utf16Frame('TPE1', (opts.artist || BRAND).slice(0, 120)),
    utf16Frame('TALB', BRAND),
    utf16Frame('TENC', BRAND),
    ...(opts.cover && opts.cover.length > 128 ? [apicFrame(opts.cover)] : []),
  ]
  const tag = Buffer.concat(frames)
  const header = Buffer.concat([
    Buffer.from('ID3', 'ascii'),
    Buffer.from([0x03, 0x00, 0x00]), // v2.3, no flags
    syncsafe(tag.length),
  ])
  return Buffer.concat([header, tag, stripExistingId3(audio)])
}

/**
 * Embed ID3v2 title/artist + attached cover art into an MP3.
 * ffmpeg path (container rewrite, no audio re-encode) when available;
 * pure-JS writer everywhere else — metadata is a nicety, never fatal.
 */
export async function embedId3Smart(opts: Id3Options): Promise<string> {
  if (await hasFfmpeg()) {
    try {
      return await embedId3(opts)
    } catch {
      /* fall through to the pure-JS writer */
    }
  }
  const cover = opts.cover && fs.existsSync(opts.cover) ? fs.readFileSync(opts.cover) : null
  const tagged = embedId3Buffer(fs.readFileSync(opts.file), {
    title: opts.title,
    artist: opts.artist,
    cover,
  })
  const out = path.join(opts.workDir, 'tagged-js.mp3')
  fs.writeFileSync(out, tagged)
  return out
}

/**
 * Embed ID3v2 title/artist + attached cover art into an MP3 via ffmpeg.
 * Returns the new file path (container rewrite, no audio re-encode).
 */
export async function embedId3(opts: Id3Options): Promise<string> {
  const { file, title, artist, cover, workDir, signal } = opts
  const out = path.join(workDir, 'tagged.mp3')
  const budget = ffmpegBudget(opts.deadlineAt)

  const args = [
    '-y',
    '-hide_banner',
    '-loglevel', 'error',
    '-i', file,
  ]
  if (cover && fs.existsSync(cover)) {
    args.push('-i', cover)
  }
  args.push(
    '-map', '0:a',
    '-c', 'copy',
    '-id3v2_version', '3',
    '-write_id3v1', '1',
    '-metadata', `title=${title.slice(0, 200)}`,
    '-metadata', `artist=${(artist || 'ELMINYAWE').slice(0, 120)}`,
    '-metadata', 'album=ELMINYAWE',
    '-metadata', 'encoded_by=ELMINYAWE Media Studio',
  )
  if (cover && fs.existsSync(cover)) {
    args.push(
      '-map', '1:v',
      '-c:v', 'copy',
      '-metadata:s:v', 'title=Album cover',
      '-metadata:s:v', 'comment=Cover (front)',
      '-disposition:v', 'attached_pic',
    )
  }
  args.push(out)

  try {
    await run(resolveFfmpegPath(), args, { timeout: budget, dir: workDir, signal })
  } catch {
    fs.rmSync(out, { force: true })
    /* Metadata is a nicety — never fail the conversion for it. */
    return file
  }
  // Guard: a broken container rewrite must not destroy the audio.
  if (fileSize(out) < fileSize(file) * 0.95) {
    fs.rmSync(out, { force: true })
    return file
  }
  return out
}

export interface Mp4TagOptions {
  file: string
  title: string
  artist?: string | null
  workDir: string
  signal?: AbortSignal
  deadlineAt?: number
}

/**
 * Embed title/artist/comment metadata into an MP4 (iTunes-style atoms)
 * via a stream-copy remux with faststart. No re-encode, near-instant.
 * Returns the new file path, or the original on any failure.
 * Requires ffmpeg — silently skipped where it is absent (Vercel).
 */
export async function embedMp4Tags(opts: Mp4TagOptions): Promise<string> {
  if (!(await hasFfmpeg())) return opts.file
  const { file, title, artist, workDir, signal } = opts
  const out = path.join(workDir, 'tagged.mp4')
  const budget = ffmpegBudget(opts.deadlineAt)

  try {
    await run(
      resolveFfmpegPath(),
      [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-i', file,
        '-map', '0',
        '-c', 'copy',
        '-movflags', '+faststart',
        '-map_metadata', '-1',
        '-metadata', `title=${title.slice(0, 200)}`,
        '-metadata', `artist=${(artist || 'ELMINYAWE').slice(0, 120)}`,
        '-metadata', 'album=ELMINYAWE',
        '-metadata', 'comment=Converted by ELMINYAWE Media Studio',
        '-metadata', 'encoded_by=ELMINYAWE Media Studio',
        out,
      ],
      { timeout: budget, dir: workDir, signal },
    )
  } catch {
    fs.rmSync(out, { force: true })
    /* metadata is a nicety — never fail the conversion for it */
    return file
  }
  // Guard: a broken remux must not destroy the media.
  if (fileSize(out) < fileSize(file) * 0.95) {
    fs.rmSync(out, { force: true })
    return file
  }
  return out
}

/** Download the YouTube thumbnail to workDir for cover embedding. */
export async function downloadCover(
  videoId: string,
  workDir: string,
  signal?: AbortSignal,
): Promise<string | null> {
  for (const quality of ['maxresdefault', 'hqdefault']) {
    try {
      const res = await fetch(`https://i.ytimg.com/vi/${videoId}/${quality}.jpg`, {
        signal: signal ?? AbortSignal.timeout(8_000),
      })
      if (!res.ok) continue
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < 2048) continue // grey placeholder guard
      const p = path.join(workDir, `cover-${quality}.jpg`)
      fs.writeFileSync(p, buf)
      return p
    } catch {
      /* try the next quality */
    }
  }
  return null
}

/* ============================================================
 *  Compress-to-fit: when a provider delivers a file larger than
 *  the platform limit (e.g. ytmp3.gl always returns its default
 *  720p MP4 regardless of the requested quality), re-encode it
 *  locally with ffmpeg at a computed bitrate so it fits.
 *  Requires ffmpeg — throws a clear error where it is absent.
 * ============================================================ */

export interface CompressToFitOptions {
  file: string
  ext: MediaExt
  /** Hard ceiling for the final file (bytes). */
  maxBytes: number
  workDir: string
  signal?: AbortSignal
  deadlineAt?: number
  /** Progress reporter (0-100 within the compress phase). */
  onProgress?: (stageMessage: string) => void
}

/** Read the duration (seconds) of a media file — parsed from
 * `ffmpeg -i` stderr instead of spawning the 75MB ffprobe binary, so
 * /api/convert ships ffmpeg ONLY (Function Storage halved). */
async function probeDuration(file: string): Promise<number> {
  if (!(await hasFfmpeg())) return 0
  try {
    const { stderr } = await run(
      resolveFfmpegPath(),
      ['-hide_banner', '-i', file, '-f', 'null', '-'],
      { timeout: 20_000 },
    )
    const m = (stderr || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (!m) return 0
    const d = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    return Number.isFinite(d) && d > 0 ? d : 0
  } catch {
    return 0
  }
}

function fmtKBps(bitsPerSecond: number): string {
  /* ffmpeg parses bare numbers as bits/sec — always emit the kbps suffix. */
  return `${Math.max(1, Math.round(bitsPerSecond / 1000))}k`
}

/**
 * Re-encode `file` so the result stays under `maxBytes`.
 * Returns the new file path; throws when even the minimum viable
 * bitrate cannot fit the limit.
 */
export async function compressToFit(opts: CompressToFitOptions): Promise<string> {
  if (!(await hasFfmpeg())) {
    throw new Error('لا يمكن إعادة الضغط على هذا الخادم (يتطلب ffmpeg) — اختر جودة أقل أو صيغة MP3.')
  }
  const { file, ext, maxBytes, workDir, signal } = opts
  const duration = await probeDuration(file)
  if (duration <= 0) {
    throw new Error('تعذّر قياس مدة الملف لإعادة ضغطه.')
  }

  /* Total average bitrate the container may carry (bits/sec), with a 4%
   * safety margin for container overhead. */
  const totalBps = (maxBytes * 8 * 0.96) / duration

  const out = path.join(workDir, `fitted.${ext}`)
  /* Compression may legitimately need longer than the trim budget — allow
   * up to 150s while still respecting the request deadline. */
  const budget = Math.max(
    5_000,
    Math.min(150_000, opts.deadlineAt ? opts.deadlineAt - Date.now() - 2_000 : 150_000),
  )

  if (ext === 'mp3') {
    /* Audio-only: 64kbps is the practical floor for music. */
    const audioKbps = Math.floor(totalBps / 1000)
    if (audioKbps < 64) {
      throw new Error('الملف طويل جدًا حتى بعد الضغط — جرّب قص المقطع أولًا.')
    }
    await run(
      resolveFfmpegPath(),
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', file,
        '-c:a', 'libmp3lame', '-b:a', `${Math.min(320, audioKbps)}k`,
        out,
      ],
      { timeout: budget, dir: workDir, signal },
    )
  } else {
    /* Video: allocate ~128kbps to AAC audio, the rest to H.264. Resolution
     * follows the bitrate budget (lower res also encodes much faster) and the
     * ultrafast preset keeps us inside the request deadline — with a fixed
     * target bitrate the preset only trades CPU time, not final size. */
    const AUDIO_BPS = 128_000
    const videoBps = totalBps - AUDIO_BPS
    if (videoBps < 80_000) {
      throw new Error('الفيديو طويل جدًا حتى بعد الضغط — جرّب جودة أقل أو صيغة MP3.')
    }
    const maxHeight = videoBps < 600_000 ? 360 : videoBps < 1_200_000 ? 480 : 720
    await run(
      resolveFfmpegPath(),
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', file,
        '-vf', `scale=-2:min(${maxHeight}\\,ih)`,
        '-c:v', 'libx264', '-preset', 'ultrafast',
        '-b:v', fmtKBps(videoBps), '-maxrate', fmtKBps(videoBps * 1.45), '-bufsize', fmtKBps(videoBps * 2.9),
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart',
        out,
      ],
      { timeout: budget, dir: workDir, signal },
    )
  }

  const fitted = fileSize(out)
  if (fitted < 1024) {
    fs.rmSync(out, { force: true })
    throw new Error('فشلت إعادة الضغط — لم ينتج ffmpeg ملفًا صالحًا.')
  }
  if (fitted > maxBytes) {
    fs.rmSync(out, { force: true })
    throw new Error('تعذّر ضغط الملف تحت الحد الأقصى — اختر جودة أقل.')
  }
  return out
}
