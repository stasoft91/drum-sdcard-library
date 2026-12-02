import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { run } from './card.ts'
import { cpuSeparation, installedTool, pythonEnv } from './audio-tools.ts'

export type Tempo = { bpm: number; offset: number; beats?: number[]; repairedSections?: number }
type Answer = { tempo?: Tempo | null; error?: string }
type Active = { complete: (result: Tempo | null) => void; fail: (error: Error) => void }

const python = installedTool('python')
const script = fileURLToPath(new URL('./beat_worker.py', import.meta.url))
let worker: ChildProcessWithoutNullStreams | undefined
let active: Active | undefined
let idle: NodeJS.Timeout | undefined
let queue: Promise<unknown> = Promise.resolve()

function startWorker() {
  const child = spawn(python, ['-u', script], { env: pythonEnv })
  let diagnostic = ''
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    diagnostic = (diagnostic + text).slice(-1500)
  })

  function exit(error: Error) {
    if (worker !== child) return
    worker = undefined
    active?.fail(error)
  }

  child.on('error', () => exit(new Error('Beat This! could not start. Run npm run install-audio-tools.')))
  child.on('close', () => {
    if (diagnostic) console.error('Beat This! worker:', diagnostic.trim())
    exit(new Error('Beat This! stopped before returning a result. Check the audio tools installation.'))
  })
  child.stdin.on('error', error => exit(error))
  createInterface({ input: child.stdout }).on('line', line => {
    if (worker !== child || !active) return
    try {
      const answer: Answer = JSON.parse(line)
      if (answer.error) active.fail(new Error('Beat This! could not analyze this audio. ' + answer.error))
      else active.complete(answer.tempo ?? null)
    } catch {
      active.fail(new Error('Beat This! returned an invalid result.'))
    }
  })
  return child
}

function analyze(path: string, ffmpeg: string): Promise<Tempo | null> {
  clearTimeout(idle)
  const child = worker ??= startWorker()
  return new Promise<Tempo | null>((resolve, reject) => {
    function finish() {
      clearTimeout(timeout)
      active = undefined
      if (worker === child) {
        idle = setTimeout(() => {
          worker = undefined
          child.stdin.end()
        }, 30_000)
      }
    }
    const timeout = setTimeout(() => {
      child.kill()
      worker = undefined
      finish()
      reject(new Error('Beat This! took too long to analyze this audio.'))
    }, (cpuSeparation ? 30 : 10) * 60_000)
    active = {
      complete: tempo => { finish(); resolve(tempo) },
      fail: error => { finish(); reject(error) }
    }
    child.stdin.write(JSON.stringify({ path, ffmpeg }) + '\n')
  })
}

export function trackTempo(path: string, ffmpeg: string) {
  // Reuse the loaded model across a batch. The worker processes one song at a time.
  const result = queue.then(() => analyze(path, ffmpeg))
  queue = result.catch(() => {})
  return result
}

export async function alignReference(reference: string, backing: string, ffmpeg: string, seconds: number) {
  const { stdout } = await run(python, [script, '--align', reference, backing, ffmpeg, String(seconds)], {
    timeout: 120_000, env: pythonEnv
  })
  const result = JSON.parse(stdout)
  if (typeof result.offset !== 'number' || !Number.isFinite(result.offset)) {
    throw new Error(result.error || 'Could not align the original to this song.')
  }
  return result.offset as number
}
