import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'

export const run = promisify(execFile)
export const fold = (name: string) => name.normalize('NFC').toLowerCase()
const fixture = process.env.DRUM_CARD_TEST_CARD
const volumes = '/Volumes'

export type Card = { root: string; id: string; key: string; name: string; test: boolean }
type DiskInfo = {
  MountPoint?: string
  RemovableMediaOrExternalDevice?: boolean
  RemovableMedia?: boolean
  Internal?: boolean
  BusProtocol?: string
  SystemImage?: boolean
  VolumeUUID?: string
  DiskUUID?: string
}
type MountedVolume = { root: string; uuid?: string; name?: string }
type LinuxDevice = {
  tran?: string
  rm?: boolean
  hotplug?: boolean
  uuid?: string
  partuuid?: string
  label?: string
  mountpoints?: (string | null)[]
  children?: LinuxDevice[]
}
const mountedCards = new Map<string, Card>()

function powershell(script: string, env = process.env) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env, timeout: 8000, windowsHide: true
  })
}

async function otherVolumes(): Promise<MountedVolume[]> {
  if (process.platform === 'win32') {
    const { stdout } = await powershell(String.raw`
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
      $externalLetters = foreach ($disk in Get-Disk -ErrorAction SilentlyContinue |
        Where-Object { -not $_.IsBoot -and -not $_.IsSystem -and $_.BusType -in 'USB','SD','MMC' }) {
        Get-Partition -DiskNumber $disk.Number -ErrorAction SilentlyContinue | ForEach-Object { $_.DriveLetter }
      }
      $volumes = foreach ($volume in Get-Volume) {
        if ($volume.DriveLetter -match '^[A-Z]$' -and $volume.FileSystem -and
          ($volume.DriveType -eq 'Removable' -or $volume.DriveLetter -in $externalLetters)) {
          $root = "$($volume.DriveLetter):\"
          $name = if ($volume.FileSystemLabel) { "$($volume.FileSystemLabel) ($root)" } else { $root }
          @{ root = $root; uuid = $volume.UniqueId; name = $name }
        }
      }
      ConvertTo-Json -InputObject @($volumes | Where-Object { $_ }) -Compress
    `)
    return JSON.parse(stdout)
  }
  if (process.platform !== 'linux') return []
  const { stdout } = await run('lsblk', [
    '--json', '--output', 'NAME,TRAN,RM,HOTPLUG,UUID,PARTUUID,LABEL,MOUNTPOINTS'
  ], { timeout: 4000 })
  const { blockdevices } = JSON.parse(stdout) as { blockdevices: LinuxDevice[] }
  function external(device: LinuxDevice, parent = false): MountedVolume[] {
    const connected = parent || device.rm || device.hotplug || ['usb', 'mmc'].includes(device.tran ?? '')
    const mounts = (device.mountpoints ?? []).flatMap(root => connected && root &&
      root.startsWith('/') && root !== '/' && root !== '/boot' && !root.startsWith('/boot/')
      ? [{ root, uuid: device.uuid || device.partuuid, name: device.label || basename(root) }] : [])
    return [...mounts, ...(device.children ?? []).flatMap(child => external(child, connected))]
  }
  return blockdevices.flatMap(device => external(device))
}

export async function directory(path: string) {
  const stat = await lstat(path)
  if (!stat.isDirectory()) throw new Error('Expected a real directory')
  return stat
}

function mountIdentity(root: string, stat: Awaited<ReturnType<typeof directory>>, uuid?: string) {
  const mount = `${root}:${stat.dev}:${stat.ino}:${stat.birthtimeMs}`
  return uuid ? `${uuid}:${mount}` : mount
}

async function inspectCard({ root, uuid, name }: MountedVolume, parentDevice?: number): Promise<Card | null> {
  try {
    const stat = await lstat(root)
    if (!stat.isDirectory() || stat.dev === parentDevice) return null
    if (fixture || process.platform !== 'darwin') {
      const id = mountIdentity(root, stat, uuid)
      return { root, id, key: fixture ? `fixture:${root}` : uuid || id,
        name: fixture ? 'Test card' : name || basename(root), test: Boolean(fixture) }
    }

    const { stdout } = await run('/bin/zsh', ['-o', 'pipefail', '-c',
      '/usr/sbin/diskutil info -plist "$1" | /usr/bin/plutil -convert json -o - -- -',
      'disk-info', root], { timeout: 4000 })
    const info = JSON.parse(stdout) as DiskInfo
    if (info.MountPoint?.normalize('NFC') !== root.normalize('NFC') ||
        info.SystemImage || info.BusProtocol === 'Disk Image' ||
        !(info.RemovableMediaOrExternalDevice || info.RemovableMedia || info.Internal === false ||
          info.BusProtocol === 'Secure Digital')) return null
    const after = await lstat(root)
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.birthtimeMs !== stat.birthtimeMs) return null
    uuid = info.VolumeUUID || info.DiskUUID
    const id = mountIdentity(root, stat, uuid)
    return { root, id, key: uuid || id, name: basename(root), test: false }
  } catch (error) {
    const detail = error as NodeJS.ErrnoException & { stderr?: string }
    if (detail.code === 'ENOENT' || detail.stderr?.includes('Could not find disk')) return null
    throw error
  }
}

export async function cards() {
  const macVolumes = !fixture && process.platform === 'darwin'
  const candidates = fixture ? [{ root: resolve(fixture) }] : macVolumes
    ? (await readdir(volumes, { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => ({ root: join(volumes, entry.name) }))
    : await otherVolumes()
  const parentDevice = macVolumes ? (await directory(volumes)).dev : undefined
  const uniqueRoots = new Map(candidates.map(volume => [volume.root, volume]))
  const results = await Promise.allSettled(Array.from(uniqueRoots.values(), volume => inspectCard(volume, parentDevice)))
  const detected = results.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value] : [])
  const failure = results.find(result => result.status === 'rejected')
  if (!detected.length && failure) throw failure.reason
  mountedCards.clear()
  for (const card of detected) mountedCards.set(card.id, card)
  return detected.map(card => ({
    ...card,
    key: detected.some(other => other !== card && other.key === card.key) ? card.id : card.key
  })).sort((a, b) => a.name.localeCompare(b.name))
}

export async function checked(id: unknown) {
  const previous = typeof id === 'string' ? mountedCards.get(id) : undefined
  // Linux can reuse the device number of a different card mounted at the same path.
  const volume = previous && (!fixture && process.platform === 'linux'
    ? (await otherVolumes()).find(volume => volume.root === previous.root)
    : { root: previous.root, name: previous.name,
        uuid: previous.test || previous.key === previous.id ? undefined : previous.key })
  const current = volume && await inspectCard(volume,
    !fixture && process.platform === 'darwin' ? (await directory(volumes)).dev : undefined)
  if (!current || current.id !== id) throw new Error('The selected card is no longer mounted. Refresh the library.')
  return current
}

export const stem = (file: string) => basename(file, extname(file))
const isClick = (file: string) => /_click\.wav$/i.test(file)
const isAudio = (file: string) => /\.(wav|mp3)$/i.test(file)

async function files(root: string, folder = '') {
  let dir = root
  try {
    for (const segment of folder.split('/').filter(Boolean)) {
      dir = join(dir, segment)
      await directory(dir)
    }
    return (await readdir(dir, { withFileTypes: true }))
      .filter(entry => entry.isFile() && !entry.name.startsWith('.'))
      .map(entry => entry.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

// These directory names are used by the firmware and by cards from earlier releases.
const recordingFolders = {
  'Roland/V31/REC': 'Audio recording',
  'Roland/V31/SONG': 'Drum recording',
  EXPORT: 'Export',
}

export const hiddenFolder = '.v31-hidden'
export const clickBackups = '.v31-click-backups'

async function scanSongs(current: Card, folder: string) {
  const names = (await files(current.root, folder)).filter(isAudio)
  const clicks = names.filter(isClick)
  const songs = names.filter(file => !isClick(file)).map(file => {
    const matches = /\.wav$/i.test(file) ? clicks.filter(click => fold(click) === fold(stem(file) + '_Click.wav')) : []
    return { file, click: matches.length === 1 ? matches[0] : null, ambiguous: matches.length > 1 || (matches.length === 1 && names.filter(name => fold(name) === fold(file)).length > 1) }
  })
  const orphans = clicks.filter(click => !songs.some(song => song.click === click))
  return { songs: songs.map(song => ({ ...song, folder, key: join(folder, song.file), hidden: Boolean(folder) })), orphans }
}

export async function library(current: Card) {
  const { songs, orphans } = await scanSongs(current, '')
  const hidden = await scanSongs(current, hiddenFolder)
  const recordings = (await Promise.all(Object.entries(recordingFolders).map(async ([folder, category]) =>
    (await files(current.root, folder)).map(file => ({ folder, category, file, playable: isAudio(file) }))
  ))).flat()
  return { card: { id: current.id, name: current.name, test: current.test }, songs: [...songs, ...hidden.songs], orphans, recordings }
}

export function safeBpmName(name: string) {
  const round = (_: string, whole: string, fraction: string) => String(Math.round(Number(whole + '.' + fraction)))
  return name.replace(/^(\d{2,3})[.p](\d+)(?= BPM - )/i,
    (match, whole, fraction) => round(match, whole, fraction).padStart(whole.length, '0'))
    .replace(/(?<=\[)(\d{2,3})[.p](\d+)(?=(?: BPM)?\]\s*$)/i, round)
}

export function title(value: unknown) {
  if (typeof value !== 'string') throw new Error('Enter a filename')
  const name = safeBpmName(value.trim().normalize('NFC'))
  if (!name || name.startsWith('.') || /[<>:"/\\|?*\x00-\x1f\x7f]|[.]$|_click$/i.test(name) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name) || name.length > 240) {
    throw new Error('Use a valid SD filename without an extension or a reserved _Click ending.')
  }
  return name
}

export async function entryNames(root: string, folder: string) {
  const path = join(root, folder)
  try {
    await directory(path)
    return await readdir(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

export async function move(current: Card, from: string, to: string) {
  await checked(current.id)
  const destination = await entryNames(current.root, dirname(to))
  if (destination.some(name => fold(name) === fold(basename(to)))) {
    throw new Error(`A file named “${basename(to)}” already exists.`)
  }
  const source = join(current.root, from)
  const target = join(current.root, to)
  await directory(dirname(source))
  await directory(dirname(target))
  if (!(await lstat(source)).isFile()) throw new Error(`“${from}” is no longer a regular file.`)
  if (process.platform === 'win32') {
    await powershell("$ErrorActionPreference = 'Stop'; [IO.File]::Move($env:DRUM_CARD_MOVE_FROM, $env:DRUM_CARD_MOVE_TO)",
      { ...process.env, DRUM_CARD_MOVE_FROM: source, DRUM_CARD_MOVE_TO: target })
  } else {
    const noClobber = process.platform === 'linux' ? ['-n', '-T', '--'] : ['-n', '-h']
    await run('/bin/mv', [...noClobber, source, target])
  }
  // mv -n can silently skip an existing destination.
  const remaining = await entryNames(current.root, dirname(from))
  if (remaining.includes(basename(from)) || !(await lstat(target)).isFile()) {
    throw new Error(`Couldn’t move “${from}” to “${to}”.`)
  }
}

export async function audio(current: Card, folder: string, file: string) {
  if ((folder && ![hiddenFolder, ...Object.keys(recordingFolders)].includes(folder)) || !isAudio(file) || !(await files(current.root, folder)).includes(file)) {
    throw new Error('Audio file not found on this card.')
  }
  await checked(current.id)
  return open(join(current.root, folder, file), constants.O_RDONLY | constants.O_NOFOLLOW)
}
