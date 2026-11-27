import { NextResponse, type NextRequest } from 'next/server'
import { adminOnlyResponse, isAdminRequest } from '@/lib/elminyawe/admin'
import {
  normalizeSolverUrl,
  testElminyaweSolver,
  TURNSTILE_SITE_KEY,
  TURNSTILE_PAGE_URL,
} from '@/lib/elminyawe/providers/turnstile'

export const dynamic = 'force-dynamic'
/* Cold Railway containers may need a minute to wake — generous budget. */
export const maxDuration = 90

/** POST { url } — documented 4-step solver test (admin only):
 *  reach → endpoint shape → REAL challenge solve → token validation. */
export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return adminOnlyResponse()

  let url = ''
  try {
    const body = (await req.json()) as { url?: unknown }
    url = typeof body?.url === 'string' ? body.url.trim() : ''
  } catch {
    /* invalid JSON */
  }
  url = normalizeSolverUrl(url)
  if (!url || !/^https?:\/\/[^\s]+$/i.test(url)) {
    return NextResponse.json(
      { ok: false, error: 'أدخل رابط خدمة صالحًا يبدأ بـ http:// أو https://' },
      { status: 400 }
    )
  }

  const report = await testElminyaweSolver(url, TURNSTILE_SITE_KEY, TURNSTILE_PAGE_URL, 75_000)
  return NextResponse.json({ ...report, testedUrl: url })
}
