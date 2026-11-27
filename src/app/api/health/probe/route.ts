import { NextResponse, type NextRequest } from 'next/server'
import { blobConfigured, diagWrite } from '@/lib/elminyawe/docstore'
import { clientKey, rateLimit } from '@/lib/elminyawe/rate-limit'

export const dynamic = 'force-dynamic'

/**
 * TEMPORARY write-path diagnostic (v6.1): performs a real tiny Blob write
 * through EVERY wire shape and returns the RAW per-shape results plus the
 * delete + read-back statuses. No secrets are exposed — only our own
 * infra's error strings. Remove once the write path is stable.
 */
export async function GET(req: NextRequest) {
  const limit = rateLimit(`blobprobe:${clientKey(req)}`, 4, 60_000)
  if (!limit.ok) {
    return NextResponse.json({ ok: false, error: 'rate limited' }, { status: 429 })
  }
  if (!blobConfigured()) {
    return NextResponse.json({ ok: false, error: 'BLOB_READ_WRITE_TOKEN missing' })
  }
  const pathname = `elminyawe/probe-${Date.now()}.json`
  const diag = await diagWrite(pathname, JSON.stringify({ probe: Date.now() }))
  return NextResponse.json({ ok: diag.shapes.some((s) => s.ok), ...diag })
}
