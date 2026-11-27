import fs from 'node:fs'
import path from 'node:path'
import { MEDIA_DIR } from './brand'

/* ============================================================================
 *  Artefact cleanup for deleted conversion records (v6 — OnlyFiles).
 *    • storage 'local' → delete db/media/L{key}.{ext}
 *    • storage 'onlyfiles' (and legacy markers) → drop the warm local
 *      mirror under MEDIA_DIR. The remote object itself is PERMANENT by
 *      design (OnlyFiles has no public delete API — the same permanence
 *      Catbox offered; deleting the record only removes it from the list).
 *  Best-effort: failures never break the record deletion itself.
 * ============================================================================ */

export function removeMediaFiles(fileKey: string, ext: string, storage: string): void {
  try {
    if (storage === 'local') {
      const p = path.join(MEDIA_DIR, `${fileKey}.${ext}`)
      if (fs.existsSync(p)) fs.rmSync(p, { force: true })
    } else {
      const mirror = path.join(MEDIA_DIR, `C${fileKey}.${ext}`)
      if (fs.existsSync(mirror)) fs.rmSync(mirror, { force: true })
    }
  } catch {
    /* best effort — the record removal is what matters */
  }
}
