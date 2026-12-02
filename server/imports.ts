import type { IncomingMessage } from 'node:http'
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { checked } from './card.ts'
import { convert, detectTempo, download, drumless } from './processing.ts'
import type { Tempo } from './processing.ts'
import type { ImportSource } from './provenance.ts'
import { basename } from 'node:path'

type Draft = {
  id: string
  cardId: string
  folder: string
  title: string
  seconds: number
  tempo: Tempo | null
  phase: string
  ready: boolean
  drumless: boolean
  source: ImportSource
  importedAt: string
  timer?: NodeJS.Timeout
}
let draft: Draft | undefined

function sizeLimit(max: number) {
  let size = 0
  return new Transform({
    transform(chunk, _, done) {
      size += chunk.length
      done(size > max ? new Error('File exceeds the 1 GB import limit.') : null, chunk)
    }
  })
}

export async function receiveAudio(req: IncomingMessage, input: string) {
  const size = Number(req.headers['content-length'])
  if (size > 1024 ** 3) throw new Error('File exceeds the 1 GB import limit.')
  await pipeline(req, sizeLimit(1024 ** 3), createWriteStream(input, { flags: 'wx' }))
}

function publicDraft(draft: Draft) {
  const { id, title, seconds, tempo, phase, ready, drumless, source } = draft
  return { id, title, seconds, tempo: ready ? tempo : null, phase, ready, drumless, source }
}

export function getDraft(id: unknown) {
  return draft?.id === id ? publicDraft(draft) : null
}

function finishedDraft(id: unknown) {
  if (!draft || draft.id !== id || !draft.ready) throw new Error('This preview expired. Prepare the audio again.')
  return draft
}

async function discard(current: Draft) {
  if (draft !== current) return
  clearTimeout(current.timer)
  draft = undefined
  await rm(current.folder, { recursive: true, force: true })
}

export async function cancelDraft(id: unknown) {
  await discard(finishedDraft(id))
}

export async function prepare(req: IncomingMessage, params: URLSearchParams) {
  const id = params.get('job')
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid import session.')
  const card = await checked(params.get('id'))
  const video = params.get('video')
  const separate = params.get('drums') === 'remove'
  const folder = await mkdtemp(join(tmpdir(), 'drum-card-work-'))
  // Reserve the new draft before yielding, so two tabs cannot prepare at once.
  if (draft && !draft.ready) {
    await rm(folder, { recursive: true, force: true })
    throw new Error('Another song is being prepared.')
  }
  const previous = draft
  const current: Draft = {
    id, cardId: card.id, folder, title: params.get('title') || 'New song',
    seconds: 0, phase: video ? 'Downloading audio' : 'Reading audio', tempo: null, ready: false,
    drumless: separate, importedAt: new Date().toISOString(),
    source: video ? { kind: 'youtube', videoId: video } :
      { kind: 'file', name: basename(params.get('filename') || params.get('title') || 'Local audio') }
  }
  draft = current
  try {
    if (previous) {
      clearTimeout(previous.timer)
      await rm(previous.folder, { recursive: true, force: true })
    }
    let input = join(folder, 'upload')
    if (video) {
      req.resume()
      const source = await download(video, folder)
      input = source.input
      current.title = source.title
    } else {
      await receiveAudio(req, input)
    }
    const original = join(folder, 'original.wav')
    current.phase = 'Converting audio'
    current.seconds = await convert(input, original)
    current.phase = 'Finding the tempo'
    current.tempo = await detectTempo(original)
    if (separate) {
      current.phase = 'Removing drums locally'
      await drumless(original, join(folder, 'drumless.wav'), folder)
    }
    current.phase = 'Ready to preview'
    current.ready = true
    current.timer = setTimeout(() => discard(current).catch(() => {}), 30 * 60_000).unref()
    return publicDraft(current)
  } catch (error) {
    await discard(current)
    throw error
  }
}

export function draftSource(id: unknown, mix: unknown) {
  const current = finishedDraft(id)
  if (mix === 'drumless' && !current.drumless) throw new Error('No drumless preview is available.')
  return { path: join(current.folder, mix === 'drumless' ? 'drumless.wav' : 'original.wav'), seconds: current.seconds }
}

// The batch owns this temporary folder after queueing. Other drafts may now be prepared.
export function takeDraft(id: unknown, cardId: string, mix: unknown) {
  const current = finishedDraft(id)
  if (current.cardId !== cardId) throw new Error('Prepare the import again for this card.')
  const source = draftSource(id, mix)
  clearTimeout(current.timer)
  draft = undefined
  return { ...source, folder: current.folder, original: join(current.folder, 'original.wav'), tempo: current.tempo, source: current.source, importedAt: current.importedAt, mix: mix === 'drumless' ? 'drumless' as const : 'original' as const }
}
