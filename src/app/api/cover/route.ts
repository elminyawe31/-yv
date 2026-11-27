import { NextResponse, type NextRequest } from 'next/server'
import { clientKey, rateLimit } from '@/lib/elminyawe/rate-limit'

export const dynamic = 'force-dynamic'

const VIDEO_ID_RE = /^[\w-]{11}$/

/**
 * YouTube cover-art link — v6: REDIRECT instead of byte-proxy.
 * The old proxy pulled every thumbnail through a serverless function
 * (unique visitors × videos = function invocations + origin transfer
 * for bytes that YouTube would happily serve directly). A 307 to
 * i.ytimg.com costs ~200 bytes of compute regardless of image size.
 * hqdefault always exists for valid ids (maxres 404s on some videos),
 * so no upstream probing is needed.
 */
export async function GET(req: NextRequest) {
  const limit = rateLimit(clientKey(req), 30, 5 * 60_000)
  if (!limit.ok) {
    return NextResponse.json({ ok: false, error: 'طلبات كثيرة؛ حاول لاحقًا.' }, { status: 429 })
  }

  const videoId = req.nextUrl.searchParams.get('videoId') || ''
  if (!VIDEO_ID_RE.test(videoId)) {
    return NextResponse.json({ ok: false, error: 'معرّف فيديو غير صالح.' }, { status: 400 })
  }

  return new Response(null, {
    status: 307,
    headers: {
      Location: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      'Cache-Control': 'public, max-age=86400, immutable',
    },
  })
}
