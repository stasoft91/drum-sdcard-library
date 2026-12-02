import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import { run } from './card.ts'
import { audioTools, cpuSeparation, mlx, pythonEnv, tool } from './audio-tools.ts'
import { trackTempo } from './beat-tracker.ts'
import type { Tempo } from './beat-tracker.ts'
export type { Tempo } from './beat-tracker.ts'

const execute = promisify(execFile)
export const ffmpeg = process.env.DRUM_CARD_FFMPEG || 'ffmpeg'
export const ffprobe = process.env.DRUM_CARD_FFPROBE || 'ffprobe'

async function processAudio(command: string, args: string[], failure: string, timeout = 600_000, env = process.env) {
  try {
    return await run(command, args, { timeout, maxBuffer: 4 * 1024 ** 2, env })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`${basename(command)} is missing. See Audio tools in the README.`)
    }
    const detail = (error as { stderr?: string }).stderr?.trim().split('\n').slice(-2).join(' ')
    throw new Error(detail ? `${failure} ${detail.slice(0, 350)}` : failure)
  }
}

export async function download(id: string, work: string) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new Error('Enter a valid YouTube video ID.')
  const executable = await tool('yt-dlp')
  const { stdout } = await processAudio(executable, [
    '--ignore-config', '--no-playlist', '--no-progress', '--max-filesize', '500M',
    '--socket-timeout', '20', '--retries', '2', '--js-runtimes', 'node:' + process.execPath,
    '-f', 'bestaudio[acodec^=opus]/bestaudio[acodec^=mp4a]/bestaudio/best', '-o', join(work, 'source.%(ext)s'),
    '--print', 'after_move:%(title)s', '--no-simulate', '--',
    'https://www.youtube.com/watch?v=' + id
  ], 'Could not import this YouTube video.')
  const source = (await readdir(work)).find(file => /^source\.[a-z0-9]+$/i.test(file) && !file.endsWith('.part'))
  if (!source) throw new Error('No audio was downloaded. Try a local audio file.')
  return { input: join(work, source), title: stdout.trim().split('\n').at(-1) || id }
}

export async function convert(input: string, output: string) {
  await processAudio(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe',
    '-i', input, '-map', '0:a:0', '-vn', '-ac', '2', '-ar', '44100',
    '-c:a', 'pcm_s16le', '-t', '3601', output], 'Could not convert the source audio.')
  return duration(output)
}

export async function duration(path: string) {
  const { stdout } = await processAudio(ffprobe, ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', path], 'Could not read the audio duration.')
  const seconds = Number(stdout.trim())
  if (!(seconds > 0 && seconds <= 3600)) throw new Error('Choose audio up to one hour long.')
  return seconds
}

export async function drumless(input: string, output: string, work: string) {
  if (!mlx && !cpuSeparation) throw new Error('Drum removal requires Apple Silicon, Windows x64, or Linux x64/ARM64.')
  const executable = await tool(mlx ? 'demucs-mlx' : 'demucs')
  const outputFolder = join(work, 'stems')
  const args = ['-n', 'htdemucs', '-o', outputFolder]
  const models = fileURLToPath(new URL('models', audioTools))
  if (mlx) {
    await processAudio(executable, [...args, input], 'Drum separation failed.', 30 * 60_000, {
      ...pythonEnv, DEMUCS_MLX_CACHE_DIR: process.env.DEMUCS_MLX_CACHE_DIR || models
    })
  } else {
    await processAudio(executable, [...args, '--device', 'cpu', '--float32', input], 'Drum separation failed.', 120 * 60_000, {
      ...pythonEnv, TORCH_HOME: process.env.TORCH_HOME || models
    })
  }
  const files = await readdir(outputFolder, { recursive: true })
  const stems = ['vocals', 'bass', 'other'].map(name => {
    const file = files.find(path => [name + '.wav', name + '.flac'].includes(basename(path).toLowerCase()))
    if (!file) throw new Error(`Demucs did not produce the ${name} stem.`)
    return join(outputFolder, file)
  })
  await processAudio(ffmpeg, ['-nostdin', '-v', 'error', ...stems.flatMap(path => ['-i', path]),
    '-filter_complex', '[0:a][1:a][2:a]amix=inputs=3:normalize=0,alimiter=limit=0.97:level=false:latency=true',
    '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', output], 'Could not mix the drumless stems.')
}

export function detectTempo(input: string) {
  return trackTempo(input, ffmpeg)
}

export async function detectClickTempo(input: string): Promise<Tempo | null> {
  const sampleRate = 8000
  const hop = 80
  const { stdout } = await execute(ffmpeg, ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-i', input,
    '-t', '120', '-map', '0:a:0', '-ac', '1', '-af', 'highpass=f=50', '-ar', String(sampleRate),
    '-f', 's16le', 'pipe:1'], { encoding: 'buffer', maxBuffer: 3 * 1024 ** 2, timeout: 30_000 })
  const peaks: number[] = []
  for (let frame = 0; frame + hop * 2 <= stdout.length; frame += hop * 2) {
    let peak = 0
    for (let j = frame; j < frame + hop * 2; j += 2) peak = Math.max(peak, Math.abs(stdout.readInt16LE(j)))
    peaks.push(peak)
  }
  const sorted = peaks.slice().sort((a, b) => a - b)
  const floor = sorted[Math.floor(sorted.length / 2)] || 0
  const signal = sorted[Math.floor(sorted.length * 0.98)] || 0
  if (signal < 100 || signal < 5 * floor) return null

  const threshold = Math.max(signal * 0.16, floor * 4, 25)
  const pulses: number[] = []
  let lastAbove = -Infinity
  for (const [frame, peak] of peaks.entries()) {
    if (peak < threshold) continue
    if (frame - lastAbove > 11) pulses.push(frame)
    lastAbove = frame
  }
  if (pulses.length < 8) return null
  const gaps = pulses.slice(1).map((frame, i) => frame - pulses[i])
  const median = (values: number[]) => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const middle = median(gaps)
  if (middle < 20 || middle > 200) return null
  const consistent = gaps.map(gap => Math.abs(gap - middle) <= Math.max(2, middle * 0.05))
  if (consistent.filter(Boolean).length < gaps.length * 0.75) return null
  const spans: number[] = []
  for (let i = 0; i + 8 < pulses.length; i++) {
    if (consistent.slice(i, i + 8).every(Boolean)) spans.push((pulses[i + 8] - pulses[i]) / 8)
  }
  const beat = spans.length ? median(spans) : median(gaps.filter((_, i) => consistent[i]))
  const bpm = Math.round(60000 / beat) / 10
  const first = consistent.findIndex(Boolean)
  const offset = pulses[first] / 100
  return { bpm: bpm > 140 ? bpm / 2 : bpm, offset: offset <= 60 ? offset : offset % (beat / 100) }
}

export type ClickTiming = { bpm: number; offset: number } | { beats: number[]; shift: number }

export function clickSettings(body: Record<string, unknown>): ClickTiming {
  if (body.timing === 'follow') {
    const { beats } = body
    const shift = Number(body.shiftMs ?? 0) / 1000
    if (!Array.isArray(beats) || beats.length < 2 || beats.length > 20_000 ||
        !beats.every((time, i) => typeof time === 'number' && Number.isFinite(time) &&
          time >= 0 && time <= 3600 && (!i || time - beats[i - 1] >= 0.07))) {
      throw new Error('Analyze the song to get a usable beat grid.')
    }
    if (!Number.isFinite(shift) || Math.abs(shift) > 0.25) throw new Error('Use a timing shift between −250 and +250 ms.')
    return { beats, shift }
  }
  const bpm = Number(body.bpm)
  const offset = Number(body.offset)
  if (!Number.isFinite(bpm) || bpm < 30 || bpm > 300 || !Number.isFinite(offset) || offset < 0 || offset > 60) {
    throw new Error('Use 30–300 BPM and a first beat offset between 0 and 60 seconds.')
  }
  return { bpm, offset }
}

function* clickTimes(settings: ClickTiming, start: number, end: number) {
  if ('beats' in settings) {
    for (const beat of settings.beats) {
      const time = beat + settings.shift
      if (time >= start && time < end) yield time
    }
  } else {
    const interval = 60 / settings.bpm
    const first = Math.max(0, Math.floor((start - settings.offset) / interval))
    for (let i = first; settings.offset + i * interval < end; i++) {
      const time = settings.offset + i * interval
      if (time >= start) yield time
    }
  }
}

export async function makeClick(output: string, seconds: number, settings: ClickTiming, start = 0, preview = false) {
  const times = [...clickTimes(settings, start, seconds)]
  if (!times.length && !preview) throw new Error('There are no click beats within this song.')
  const rate = 44100
  const firstFrame = Math.round(start * rate)
  const frames = Math.round(seconds * rate) - firstFrame
  const frameBytes = 4
  const dataSize = frames * frameBytes
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(dataSize + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * frameBytes, 28)
  header.writeUInt16LE(frameBytes, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataSize, 40)
  const file = await open(output, 'wx')
  try {
    await file.writeFile(header)
    // A sparse WAV is silent between beats. Beat positions are rounded individually to avoid drift.
    await file.truncate(dataSize + 44)
    const tick = Buffer.alloc(Math.round(rate * 0.035) * frameBytes)
    for (let i = 0; i < tick.length / frameBytes; i++) {
      const sample = Math.round(16000 * Math.sin(2 * Math.PI * 1400 * i / rate) * Math.exp(-i / (rate * 0.006)))
      tick.writeInt16LE(sample, i * frameBytes)
      tick.writeInt16LE(sample, i * frameBytes + 2)
    }
    for (const time of times) {
      const frame = Math.round(time * rate) - firstFrame
      if (frame >= frames) break
      const bytes = Math.min(tick.length, (frames - frame) * frameBytes)
      await file.write(tick, 0, bytes, 44 + frame * frameBytes)
    }
  } finally {
    await file.close()
  }
}

export async function wavLayout(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const header = Buffer.alloc(12)
    if ((await file.read(header, 0, 12, 0)).bytesRead !== 12 ||
        header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8) !== 'WAVE') return null
    const { size } = await file.stat()
    for (let at = 12; at + 8 <= size;) {
      if ((await file.read(header, 0, 8, at)).bytesRead !== 8) return null
      const length = header.readUInt32LE(4)
      if (at + 8 + length > size) return null
      if (header.toString('ascii', 0, 4) === 'fmt ' && length >= 16) {
        const fmt = Buffer.alloc(16)
        if ((await file.read(fmt, 0, 16, at + 8)).bytesRead !== 16) return null
        return { pcm: fmt.readUInt16LE(0) === 1, channels: fmt.readUInt16LE(2),
          sampleRate: fmt.readUInt32LE(4), depth: fmt.readUInt16LE(14) }
      }
      at += 8 + length + (length & 1)
    }
    return null
  } finally {
    await file.close()
  }
}

export async function stereoClick(input: string, output: string) {
  const format = await wavLayout(input)
  if (!format?.pcm || format.channels !== 1 || format.sampleRate !== 44100 || format.depth !== 16) {
    throw new Error('The click is no longer a mono 44.1 kHz, 16-bit PCM WAV.')
  }
  // Duplicate samples to both channels without resampling, shifting or changing gain.
  await processAudio(ffmpeg, ['-nostdin', '-v', 'error', '-i', input, '-map', '0:a:0',
    '-af', 'pan=stereo|c0=c0|c1=c0', '-c:a', 'pcm_s16le', '-map_metadata', '-1',
    '-fflags', '+bitexact', output], 'Could not convert the click to stereo.')
}

export async function mixClickPreview(input: string, work: string, seconds: number, settings: ClickTiming, section: unknown, previewAt?: unknown) {
  const firstBeat = 'beats' in settings ? settings.beats[0] + settings.shift : settings.offset
  const length = Math.min(seconds, 15)
  const latestStart = Math.max(0, seconds - length)
  const position = Number(previewAt ?? 0)
  if (section === 'time' && (!Number.isFinite(position) || position < 0 || position > seconds)) {
    throw new Error('Choose a preview time within the song.')
  }
  const start = section === 'end' ? latestStart : section === 'middle' ? latestStart / 2
    : Math.min(latestStart, Math.max(0, section === 'time' ? position - length / 2 : firstBeat - 2))
  const click = join(work, 'click.wav')
  const output = join(work, 'preview.wav')
  await makeClick(click, start + length, settings, start, true)
  await processAudio(ffmpeg, ['-nostdin', '-v', 'error', '-ss', String(start), '-i', input, '-i', click,
    '-filter_complex', '[0:a]volume=0.75[song];[1:a]aformat=channel_layouts=stereo[tick];[song][tick]amix=inputs=2:duration=shortest:normalize=0,alimiter=limit=0.97:level=false:latency=true',
    '-t', String(length), '-ar', '44100', '-ac', '2', '-c:a', 'pcm_s16le', output], 'Could not make the click preview.')
  return open(output, 'r')
}
