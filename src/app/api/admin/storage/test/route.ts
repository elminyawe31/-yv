import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NextResponse, type NextRequest } from 'next/server'
import { adminOnlyResponse, isAdminRequest } from '@/lib/elminyawe/admin'
import { storageSelfTest, storeModeInfo } from '@/lib/elminyawe/records'
import { lastWriteUrl, writeVisibilityProbe } from '@/lib/elminyawe/docstore'
import { probeOnlyFilesObject, uploadOnlyFiles } from '@/lib/elminyawe/onlyfiles'

export const dynamic = 'force-dynamic'
export const maxDuration = 60

/* Tiny but REAL MP3 (ID3v2 header + one silent MPEG frame) — passes the
 * upload guards and proves the media ladder byte-real. */
function makeProbeMp3(destPath: string): string {
  const id3Header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x24])
  const tit2 = Buffer.concat([
    Buffer.from('TIT2', 'ascii'),
    Buffer.from([0x00, 0x00, 0x00, 0x1a]),
    Buffer.from([0x00]),
    Buffer.from('ELMINYAWE storage probe', 'ascii'),
  ])
  const mpeg = Buffer.alloc(417)
  mpeg[0] = 0xff
  mpeg[1] = 0xfb
  mpeg[2] = 0x90
  fs.writeFileSync(destPath, Buffer.concat([id3Header, tit2, mpeg]))
  return destPath
}

/** POST — full durable-storage roundtrip (admin only):
 *  media (OnlyFiles upload → read-back → signature verify)
 *  + records (Blob write → durable read → verify → cleanup). */
export async function POST(req: NextRequest) {
  if (!isAdminRequest(req)) return adminOnlyResponse()

  const startedAt = Date.now()
  const workDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'elminyawe-stest-'))
  const info = storeModeInfo()

  /* ---- media ladder (OnlyFiles) ---- */
  const mediaSteps: { name: string; ok: boolean; ms: number; detail?: string }[] = []
  let mediaOk = false
  if (info.mode !== 'memory') {
    try {
      let t0 = Date.now()
      const probeFile = makeProbeMp3(path.join(workDir, 'probe.mp3'))
      const saved = await uploadOnlyFiles(probeFile, { displayName: 'ELMINYAWE probe', timeoutMs: 60_000 })
      mediaSteps.push({ name: 'upload', ok: true, ms: Date.now() - t0 })

      t0 = Date.now()
      const check = await probeOnlyFilesObject(saved.id, 'mp3', { timeoutMs: 15_000 })
      mediaSteps.push({
        name: 'read+verify',
        ok: check.ok,
        ms: Date.now() - t0,
        ...(check.ok ? {} : { detail: `HTTP ${check.status ?? '?'}` }),
      })
      mediaOk = check.ok
    } catch (err) {
      mediaSteps.push({ name: 'upload', ok: false, ms: 0, detail: String((err as Error).message || err).slice(0, 160) })
    }
  } else {
    mediaSteps.push({ name: 'upload', ok: false, ms: 0, detail: 'memory mode — no durable media store' })
  }

  /* ---- records store (Blob / sqlite) ---- */
  const self = await storageSelfTest()
  const recordsOk = self.ok

  try {
    fs.rmSync(workDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }

  return NextResponse.json({
    ok: mediaOk && recordsOk,
    target: 'blob',
    totalMs: Date.now() - startedAt,
    media: { ok: mediaOk, steps: mediaSteps },
    probe: await writeVisibilityProbe(),
    records: {
      ok: recordsOk,
      mode: self.mode,
      storeDomain: self.storeDomain,
      steps: self.steps,
      totalRecords: self.totalRecords,
      lastWriteUrl: lastWriteUrl(),
    },
  })
}
