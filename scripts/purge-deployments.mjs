/* Purge old Vercel deployments to reclaim Function Storage.
 *
 * Why: every deployment retains the full (uncompressed) bundles of ALL its
 * serverless functions until the deployment is deleted. On Hobby the team
 * allowance is 10GB — deploying often with a bundled ~105MB ffmpeg binary
 * inside /api/convert accumulates fast (9GB in 30 days once).
 *
 * Keeps per project: newest READY production deployment, newest READY
 * preview, and in-flight builds (<2h old). Deletes everything else.
 *
 * Usage: VERCEL_TOKEN=<token> node scripts/purge-deployments.mjs
 * (create a token at vercel.com/account/tokens — no CLI needed).
 */
import fs from 'node:fs'
import path from 'node:path'

const TEAM_SLUG = process.env.VERCEL_TEAM_SLUG || 'minyawe'
const token = process.env.VERCEL_TOKEN
if (!token) {
  console.error('Set VERCEL_TOKEN=<token> (vercel.com/account/tokens)')
  process.exit(1)
}

const API = 'https://api.vercel.com'
const api = async (p, opts = {}, tryN = 0) => {
  const r = await fetch(API + p, { ...opts, headers: { authorization: `Bearer ${token}` } })
  if (r.status === 429 && tryN < 3) {
    await new Promise((s) => setTimeout(s, 1500))
    return api(p, opts, tryN + 1)
  }
  const text = await r.text()
  let body = null; try { body = JSON.parse(text) } catch {}
  return { status: r.status, body, text }
}

const teams = await api(`/v2/teams?slug=${TEAM_SLUG}`)
const team = teams.body?.team || (teams.body?.teams || [])[0]
if (!team) { console.error(`team ${TEAM_SLUG} not found`); process.exit(1) }
const T = `teamId=${team.id}`
console.log('team:', team.slug, team.id)

const projects = []
for (let skip = 0; ;) {
  const r = await api(`/v9/projects?${T}&limit=100&skip=${skip}`)
  const list = r.body?.projects || []
  projects.push(...list)
  if (list.length < 100) break
  skip += 100
}

const INFLIGHT = new Set(['QUEUED', 'BUILDING', 'INITIALIZING'])
let deleted = 0, failed = 0

for (const p of projects) {
  const deps = []
  for (let skip = 0; ;) {
    const r = await api(`/v6/deployments?${T}&projectId=${p.id}&limit=100&skip=${skip}`)
    const list = r.body?.deployments || []
    deps.push(...list)
    if (list.length < 100) break
    skip += 100
    if (skip > 1000) break
  }
  if (!deps.length) { console.log(`- ${p.name}: none`); continue }

  const newest = (a, b) => (b.created || 0) - (a.created || 0)
  const ready = deps.filter((d) => d.readyState === 'READY')
  const keep = new Set()
  const prod = ready.filter((d) => d.target === 'production').sort(newest)
  const prev = ready.filter((d) => d.target !== 'production').sort(newest)
  if (prod[0]) keep.add(prod[0].uid)
  if (prev[0]) keep.add(prev[0].uid)

  const now = Date.now()
  let pdel = 0
  for (const d of deps) {
    if (keep.has(d.uid)) continue
    if (INFLIGHT.has(d.readyState) && now - (d.created || 0) < 2 * 3600e3) continue
    const r = await api(`/v13/deployments/${d.uid}?${T}`, { method: 'DELETE' })
    if (r.status === 200 || r.status === 204 || r.status === 404) { deleted++; pdel++ }
    else { failed++; console.log(`  ! ${d.uid} ${d.readyState} → ${r.status} ${String(r.text).slice(0, 100)}`) }
  }
  console.log(`- ${p.name}: total=${deps.length} kept=${keep.size} deleted=${pdel}`)
}
console.log(`DONE deleted=${deleted} failed=${failed}`)
