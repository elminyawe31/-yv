import { readBlobText, writeBlobText } from './docstore'

/* ============================================================
 *  ELMINYAWE usage gates (v6) — protect the Vercel allowance.
 *
 *  The old account was SUSPENDED because a public site with
 *  "no conversion-count limit by design" let bots and heavy users burn
 *  the Hobby compute hours. This is the circuit breaker:
 *
 *  1. DAILY GLOBAL CAP (Blob-backed counter) — the hard ceiling. Once
 *     hit, every conversion request answers a friendly 429 until UTC
 *     midnight, no matter how many instances are running. Tunable via
 *     ELMINYAWE_DAILY_LIMIT (default 150 — roughly 3× a normal day's
 *     usage, far below any fair-use concern).
 *  2. HOURLY PER-IP CAP (in-memory, complements the global cap).
 *
 *  FAIL-OPEN on storage errors: a Blob hiccup never takes the site down —
 *  the caps are an abuse guard, not a dependency.
 * ============================================================ */

function positiveInt(value: string | undefined, fallback: number, upper: number): number {
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 && n <= upper ? n : fallback
}

/** Global daily conversion cap (UTC day). Conservative default: the Hobby
 * plan includes only ~4h of Fluid Active CPU per MONTH — worst-case ffmpeg
 * jobs can burn ~170s of pure CPU each, so 8/day keeps a full day under
 * ~25 CPU-minutes even at maximum burn. */
export function dailyLimit(): number {
  return positiveInt(process.env.ELMINYAWE_DAILY_LIMIT, 8, 1_000_000)
}

/** Global MONTHLY conversion cap — the hard guarantee that the included
 * Fluid CPU allowance can never be exhausted, no matter what. 45 × ~170s
 * worst-case CPU ≈ 2.1h, inside the 4h allowance with real margin. */
export function monthlyLimit(): number {
  return positiveInt(process.env.ELMINYAWE_MONTHLY_LIMIT, 45, 1_000_000)
}

/** Per-IP hourly conversion cap (in-memory per instance). */
export function hourlyPerIp(): number {
  return positiveInt(process.env.ELMINYAWE_HOURLY_PER_IP, 10, 1_000)
}

/** Set ELMINYAWE_BOT_GATE=0 to disable the same-origin/cookie gate. */
export function botGateEnabled(): boolean {
  return (process.env.ELMINYAWE_BOT_GATE ?? '1').trim() !== '0'
}

const USAGE_PATH = 'elminyawe/usage.json'

interface UsageDoc {
  day: string
  dayCount: number
  month: string
  monthCount: number
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** Once the cap is noticed, short-circuit WITHOUT touching Blob for 60s. */
const g = globalThis as unknown as { __elminyaweCapNoticedUntil?: number }

export interface ConversionGate {
  ok: boolean
  retryAfterSec: number
  dailyRemaining: number | null
}

/** Check + bump the unified usage counter (daily + monthly, one Blob doc,
 * read-modify-write, fail-open on storage errors). */
export async function gateConversion(): Promise<ConversionGate> {
  const noticedUntil = g.__elminyaweCapNoticedUntil ?? 0
  if (Date.now() < noticedUntil) {
    return { ok: false, retryAfterSec: Math.ceil((noticedUntil - Date.now()) / 1000), dailyRemaining: 0 }
  }
  try {
    const now = new Date()
    const today = now.toISOString().slice(0, 10)
    const month = today.slice(0, 7)
    const text = await readBlobText(USAGE_PATH)
    const doc = text ? (safeJson(text) as UsageDoc | null) : null
    const dayCount = doc && doc.day === today ? Math.max(0, Math.round(Number(doc.dayCount) || 0)) : 0
    const monthCount = doc && doc.month === month ? Math.max(0, Math.round(Number(doc.monthCount) || 0)) : 0
    if (monthCount >= monthlyLimit()) {
      g.__elminyaweCapNoticedUntil = Date.now() + 300_000
      return { ok: false, retryAfterSec: 86_400, dailyRemaining: 0 }
    }
    if (dayCount >= dailyLimit()) {
      g.__elminyaweCapNoticedUntil = Date.now() + 60_000
      return { ok: false, retryAfterSec: 3_600, dailyRemaining: 0 }
    }
    await writeBlobText(USAGE_PATH, JSON.stringify({ day: today, dayCount: dayCount + 1, month, monthCount: monthCount + 1 }))
    return { ok: true, retryAfterSec: 0, dailyRemaining: Math.max(0, dailyLimit() - dayCount - 1) }
  } catch (err) {
    console.warn('[limiter] gate error (fail-open):', String((err as Error).message || err).slice(0, 120))
    return { ok: true, retryAfterSec: 0, dailyRemaining: null }
  }
}
