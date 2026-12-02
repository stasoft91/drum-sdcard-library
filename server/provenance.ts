import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { ffmpeg } from './processing.ts'
import { run } from './card.ts'
import type { Tempo } from './processing.ts'

export type ImportSource = { kind: 'youtube'; videoId: string } | { kind: 'file'; name: string }
type Provenance = { source: ImportSource; mix: 'original' | 'drumless' | 'unknown'; tempo: Tempo | null; originalFile?: string; importedAt?: string; alignment?: number }
const directory = process.env.DRUM_CARD_SOURCE_DIR || fileURLToPath(new URL('../.audio-tools/sources', import.meta.url))

async function fingerprint(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const { size } = await file.stat()
    // Keep this domain separator stable so existing saved sources still resolve.
    const hash = createHash('sha256').update('v31-audio-1:' + size)
    const chunk = Buffer.alloc(Math.min(size, 65536))
    const end = Math.max(0, size - chunk.length)
    for (const fraction of [0, 0.1, 0.25, 0.4, 0.55, 0.7, 0.85, 1]) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, Math.floor(end * fraction))
      if (bytesRead !== chunk.length) throw new Error('The song changed while reading its source information.')
      hash.update(chunk)
    }
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

export async function getProvenance(path: string) {
  const fingerprintId = await fingerprint(path)
  try {
    const record: Provenance = JSON.parse(await readFile(join(directory, fingerprintId + '.json'), 'utf8'))
    return { ...record, originalPath: record.originalFile === fingerprintId + '.flac' ? join(directory, record.originalFile) : null }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function saveProvenance(backing: string, record: Provenance, original?: string) {
  const fingerprintId = await fingerprint(backing)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const metadata = join(directory, fingerprintId + '.json')
  const staged = join(directory, randomUUID() + '.json')
  try {
    if (original) {
      const file = fingerprintId + '.flac'
      const temporaryAudio = join(directory, randomUUID() + '.flac')
      try {
        await run(ffmpeg, ['-nostdin', '-v', 'error', '-i', original, '-map', '0:a:0',
          '-map_metadata', '-1', '-c:a', 'flac', temporaryAudio], { timeout: 120_000 })
        await rename(temporaryAudio, join(directory, file))
      } finally {
        await rm(temporaryAudio, { force: true }).catch(() => {})
      }
      record = { ...record, originalFile: file }
    }
    await writeFile(staged, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    await rename(staged, metadata)
  } finally {
    await rm(staged, { force: true }).catch(() => {})
  }
}

export function sourceInfo(record: Provenance | null) {
  if (!record) return null
  return { source: record.source, mix: record.mix, importedAt: record.importedAt }
}
