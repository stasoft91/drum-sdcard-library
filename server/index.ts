import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream, constants } from 'node:fs'
import { access, mkdtemp, open, readFile, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { stripTypeScriptTypes } from 'node:module'
import { audio, cards, checked, run } from './card.ts'
import { clickSettings, detectClickTempo, detectTempo, download, duration, ffmpeg, mixClickPreview } from './processing.ts'
import { cancelDraft, draftSource, getDraft, prepare, receiveAudio } from './imports.ts'
import { getProvenance, saveProvenance, sourceInfo } from './provenance.ts'
import type { ImportSource } from './provenance.ts'
import { alignReference } from './beat-tracker.ts'
import { applyBatch, clearBatch, undoChange, queueChanges, workingLibrary, workingSource } from './batch.ts'

const host = '127.0.0.1'
const port = Number(process.env.DRUM_CARD_PORT || 7310)
const origin = `http://${host}:${port}`
const ui = new URL('../ui/', import.meta.url)
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.ts', 'text/javascript; charset=utf-8']],
  ['/vendor/vue.js', ['vendor/vue.js', 'text/javascript; charset=utf-8']],
])
const browserScript = stripTypeScriptTypes(await readFile(new URL('app.ts', ui), 'utf8'))
let writing = false

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body))
}

function errorMessage(error: unknown) {
  const detail = error as NodeJS.ErrnoException
  if (detail.code === 'EACCES' || detail.code === 'EPERM') {
    return process.platform === 'darwin'
      ? 'macOS denied card access. Allow Removable Volumes access for Terminal in System Settings.'
      : 'The system denied access to the card. Check its mount and file permissions.'
  }
  return detail.code === 'EROFS' ? 'The card is read-only. Check the SD adapter’s lock switch.' : detail.message
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 384_000) throw new Error('Request is too large.')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString())
}

function alignedTempo(tempo: Awaited<ReturnType<typeof detectTempo>>, offset: number, seconds: number) {
  if (!tempo?.beats?.length) return null
  const beats = tempo.beats.map(time => time + offset).filter(time => time >= 0 && time < seconds)
  return beats.length >= 2 ? { ...tempo, offset: beats[0], beats } : null
}

async function readSource(body: Record<string, unknown>) {
  const source = await workingSource(await checked(body.id), body.key)
  if (source.analysisPath) return { provenance: { source: source.importSource, mix: source.mix } }
  return { provenance: sourceInfo(await getProvenance(source.path)) }
}

async function analyzeSong(body: Record<string, unknown>) {
  const source = await workingSource(await checked(body.id), body.key)
  if (source.analysisPath) {
    const tempo = body.refresh === true ? await detectTempo(source.analysisPath) : source.originalTempo
    return { tempo, provenance: { source: source.importSource, mix: source.mix }, needsReference: false }
  }
  const record = await getProvenance(source.path)
  if (record) {
    let tempo = record.tempo
    if (body.refresh === true) {
      const original = record.mix === 'original' ? source.path : record.originalPath
      if (original && await access(original).then(() => true, () => false)) {
        const detected = await detectTempo(original)
        tempo = record.alignment === undefined ? detected : alignedTempo(detected, record.alignment, await duration(source.path))
        if (tempo) {
          const { originalPath, ...stored } = record
          await saveProvenance(source.path, { ...stored, tempo })
        }
      }
    }
    return { tempo, provenance: sourceInfo(record), needsReference: !tempo?.beats?.length }
  }
  if (body.source === 'sd-full-mix') {
    const tempo = await detectTempo(source.path)
    const record = { source: { kind: 'file' as const, name: basename(source.path) }, mix: 'original' as const, tempo }
    await saveProvenance(source.path, record)
    return { tempo, provenance: sourceInfo(record), needsReference: false }
  }
  if (body.fromMusic !== true && source.click) {
    const tempo = await detectClickTempo(source.click).catch(() => null)
    if (tempo) return { tempo, needsReference: false }
  }
  return { tempo: null, needsReference: true }
}

async function attachReference(req: IncomingMessage, params: URLSearchParams) {
  const current = await checked(params.get('id'))
  const backing = await workingSource(current, params.get('key'))
  if (backing.analysisPath) throw new Error('This import already has its original mix.')
  const work = await mkdtemp(join(tmpdir(), 'drum-card-original-'))
  try {
    const videoId = params.get('video')
    let input = join(work, 'upload')
    let source: ImportSource
    if (videoId) {
      req.resume()
      input = (await download(videoId, work)).input
      source = { kind: 'youtube', videoId }
    } else {
      await receiveAudio(req, input)
      source = { kind: 'file', name: basename(params.get('filename') || 'Original audio') }
    }
    const seconds = await duration(backing.path)
    const delta = await alignReference(input, backing.path, ffmpeg, seconds)
    const detected = await detectTempo(input)
    const tempo = alignedTempo(detected, delta, seconds)
    if (!tempo) throw new Error('No reliable beat grid was detected in this original.')
    const record = { source, mix: 'unknown' as const, tempo, alignment: delta }
    await checked(current.id)
    await saveProvenance(backing.path, record, input)
    return { tempo, provenance: sourceInfo(record), needsReference: false }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function auditionClick(req: IncomingMessage, res: ServerResponse, body: Record<string, unknown>) {
  const settings = clickSettings(body)
  let source
  if (body.job) {
    source = draftSource(body.job, body.mix)
  } else {
    const audio = await workingSource(await checked(body.id), body.key)
    source = { path: audio.path, seconds: audio.seconds ?? await duration(audio.path) }
  }
  const work = await mkdtemp(join(tmpdir(), 'drum-card-audition-'))
  try {
    await streamAudio(req, res, 'preview.wav', await mixClickPreview(source.path, work, source.seconds, settings, body.section, body.previewAt))
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function changeBatch(path: string, body: Record<string, unknown>) {
  if (path === '/api/import/discard') return cancelDraft(body.job)
  const card = await checked(body.id)
  if (path === '/api/batch/apply') return applyBatch(card, body.revision)
  if (path === '/api/batch/discard') return clearBatch(card, body.revision)
  if (path === '/api/batch/undo') return undoChange(card, body.revision, body.key)
  return queueChanges(card, path, body)
}

async function streamAudio(req: IncomingMessage, res: ServerResponse, file: string, handle: FileHandle) {
  try {
    const { size } = await handle.stat()
    const range = req.headers.range
    let start = 0
    let end = size - 1
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (match && (match[1] || match[2])) {
        if (match[1]) {
          start = Number(match[1])
          if (match[2]) end = Math.min(end, Number(match[2]))
        } else {
          start = Math.max(0, size - Number(match[2]))
        }
      }
      if (!match || (!match[1] && !match[2]) || start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
        return
      }
      res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': /\.wav$/i.test(file) ? 'audio/wav' : 'audio/mpeg',
      'Content-Length': range ? end - start + 1 : size,
      'Accept-Ranges': 'bytes'
    })
    if (req.method === 'HEAD' || !size) res.end()
    else await pipeline(createReadStream('', { fd: handle.fd, start, end, autoClose: false }), res)
  } finally {
    await handle.close()
  }
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-eval'; media-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
  if (req.headers.host !== `${host}:${port}` || req.headers['sec-fetch-site'] === 'cross-site') {
    return json(res, 403, { error: 'Open the app using its local address.' })
  }
  try {
    const url = new URL(req.url || '/', origin)
    const asset = assets.get(url.pathname)
    if (req.method === 'GET' && asset) {
      const [file, type] = asset
      res.writeHead(200, { 'Content-Type': type }).end(file === 'app.ts' ? browserScript : await readFile(new URL(file, ui)))
    } else if (req.method === 'GET' && url.pathname === '/api/library') {
      const available = await cards()
      const current = available.find(card => card.key === url.searchParams.get('card'))
      const volumes = available.map(({ key, name }) => ({ key, name }))
      try {
        json(res, 200, { volumes, library: current ? await workingLibrary(current) : null })
      } catch (error) {
        json(res, 200, { volumes, library: null, cardError: errorMessage(error) })
      }
    } else if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/audio') {
      const file = url.searchParams.get('file') || ''
      const current = await checked(url.searchParams.get('id'))
      const key = url.searchParams.get('key')
      if (!key) {
        await streamAudio(req, res, file, await audio(current, url.searchParams.get('folder') || '', file))
      } else {
        const source = await workingSource(current, key)
        const path = url.searchParams.get('click') === 'true' ? source.click : source.path
        if (!path) throw new Error('There is no click audio to preview.')
        await streamAudio(req, res, path, await open(path, constants.O_RDONLY | constants.O_NOFOLLOW))
      }
    } else if (req.method === 'GET' && url.pathname === '/api/import/status') {
      json(res, 200, { draft: getDraft(url.searchParams.get('job')) })
    } else if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/api/import/preview') {
      const { path } = draftSource(url.searchParams.get('job'), url.searchParams.get('mix'))
      await streamAudio(req, res, 'preview.wav', await open(path, 'r'))
    } else if (req.method === 'POST' && ['/api/rename', '/api/import/prepare', '/api/tempo/reference', '/api/source', '/api/import/save', '/api/import/discard', '/api/tempo', '/api/click', '/api/click/preview', '/api/click/repair', '/api/visibility', '/api/batch/apply', '/api/batch/discard', '/api/batch/undo'].includes(url.pathname)) {
      if (req.headers.origin !== origin || req.headers['x-drum-card-request'] !== 'local') {
        return json(res, 403, { error: 'Open the app before making changes.' })
      }
      if (url.pathname === '/api/click/preview') return await auditionClick(req, res, await readBody(req))
      if (url.pathname === '/api/tempo') return json(res, 200, await analyzeSong(await readBody(req)))
      if (url.pathname === '/api/source') return json(res, 200, await readSource(await readBody(req)))
      if (writing) return json(res, 409, { error: 'Wait for the current audio operation to finish.' })
      writing = true
      try {
        if (url.pathname === '/api/tempo/reference') return json(res, 200, await attachReference(req, url.searchParams))
        if (url.pathname === '/api/import/prepare') {
          return json(res, 200, { draft: await prepare(req, url.searchParams) })
        }
        const result = await changeBatch(url.pathname, await readBody(req))
        json(res, 200, { ok: true, ...result })
      } finally {
        writing = false
      }
    } else {
      json(res, 404, { error: 'Page not found.' })
    }
  } catch (error) {
    if (res.headersSent || res.destroyed) return res.destroy()
    json(res, 400, { error: errorMessage(error) })
  }
})
server.requestTimeout = 900_000
server.on('error', error => {
  console.error(`Couldn’t start Drum Card Library on ${origin}: ${error.message}`)
  process.exitCode = 1
})
server.listen(port, host, () => {
  console.log(`Drum Card Library is running at ${origin}. Press Control-C to quit.`)
  if (process.platform === 'darwin' && !process.env.DRUM_CARD_NO_OPEN) {
    run('/usr/bin/open', [origin]).catch(() => {})
  }
})
