import { NextResponse, type NextRequest } from 'next/server'
import { adminOnlyResponse, isAdminRequest } from '@/lib/elminyawe/admin'
import { importAdminRecords } from '@/lib/elminyawe/records'

export const dynamic = 'force-dynamic'

/** POST — admin restore: merge a JSON backup's history items into the
 * durable doc (dedup by id). Body: { items: [...] }. */
export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return adminOnlyResponse()
  const body = (await req.json().catch(() => null)) as { items?: unknown } | null
  const items = Array.isArray(body?.items) ? (body!.items as Array<Record<string, unknown>>) : null
  if (!items || !items.length) {
    return NextResponse.json({ ok: false, error: 'items مطلوبة (مصفوفة السجل).' }, { status: 400 })
  }
  try {
    const result = await importAdminRecords(items)
    return NextResponse.json({ ok: true, ...result })
  } catch (err) {
    return NextResponse.json({ ok: false, error: String((err as Error).message || err).slice(0, 160) }, { status: 500 })
  }
}
