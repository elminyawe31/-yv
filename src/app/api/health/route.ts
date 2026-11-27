import { NextResponse, type NextRequest } from 'next/server'
import { BRAND, MAX_FILE_MB, MAX_CONCURRENT, CONVERSION_DEADLINE_MS } from '@/lib/elminyawe/brand'
import { onlyFilesReachable } from '@/lib/elminyawe/onlyfiles'
import { getActiveConversions } from '@/lib/elminyawe/convert'
import { enginesStatus } from '@/lib/elminyawe/providers'
import { countRecords, storeHealth, storeModeInfo } from '@/lib/elminyawe/records'
import { hasFfmpeg } from '@/lib/elminyawe/postprocess'
import { writeStatus } from '@/lib/elminyawe/docstore'

export const dynamic = 'force-dynamic'

/* Edge-cached 5min: the engine strip polls this every 90s per visitor —
 * the CDN absorbs the repeats instead of waking the function each time
 * (keeps Fast Origin Transfer and upstream reads near zero on idle polls). */
const HEALTH_HEADERS = { 'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600' }

export async function GET(_req: NextRequest) {
  /* Probe the ACTIVE store (blob/sqlite/memory) — never a raw Prisma call:
   * on Vercel each route boots its own instance, so the store must be
   * reached through the store layer. */
  const [store, conversions, remoteStorage, engines, ffmpeg] = await Promise.all([
    storeHealth(),
    countRecords().catch(() => 0),
    onlyFilesReachable(),
    enginesStatus(),
    hasFfmpeg(),
  ])
  const info = storeModeInfo()
  const writes = writeStatus()
  return NextResponse.json(
    {
      ok: true,
      brand: BRAND,
      storage: remoteStorage ? 'remote' : 'local',
      store: {
        mode: info.mode,
        persistent: info.persistent,
        /* Live write health (null = no write attempted yet on this instance). */
        write: writes.attempted ? { ok: writes.ok, shape: writes.shape, error: writes.error } : null,
      },
      db: store.ok,
      totalConversions: conversions,
      conversionSeconds: Math.floor(CONVERSION_DEADLINE_MS / 1000),
      maxMB: MAX_FILE_MB,
      activeConversions: getActiveConversions(),
      maxConcurrent: MAX_CONCURRENT,
      /* v6 capabilities: ffmpeg is absent on serverless — trim and MP4
       * metadata are unavailable there; MP3 tags use the pure-JS writer. */
      ffmpeg,
      trim: ffmpeg,
      /* Public endpoint: engine notes are generic — no internal details. */
      engines: engines.map((e) => ({
        id: e.id,
        label: e.label,
        techLabel: e.id,
        kind: e.kind,
        order: e.order,
        available: e.available,
        note: e.available ? undefined : e.note,
      })),
    },
    { headers: HEALTH_HEADERS }
  )
}
