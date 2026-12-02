import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, mkdtemp, open, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { checked, clickBackups, directory, entryNames, fold, hiddenFolder, library, move, stem, title } from './card.ts'
import type { Card } from './card.ts'
import { takeDraft } from './imports.ts'
import { clickSettings, duration, makeClick, stereoClick, wavLayout } from './processing.ts'
import type { ClickTiming } from './processing.ts'
import { saveProvenance } from './provenance.ts'


type Physical = Awaited<ReturnType<typeof library>>['songs'][number]
type ClickEdit = ClickTiming | { repair: true }
type Edit = {
  original?: Physical
  imported?: ReturnType<typeof takeDraft>
  file: string
  hidden: boolean
  click?: ClickEdit
}
type Batch = { edits: Map<string, Edit>; revision: string }
const batches = new Map<string, Batch>()

function folder(hidden: boolean) {
  return hidden ? hiddenFolder : ''
}

function plannedClick(edit: Edit) {
  if (edit.click && !('repair' in edit.click)) return stem(edit.file) + '_Click.wav'
  if (edit.original?.click) return edit.file === edit.original.file ? edit.original.click : stem(edit.file) + '_Click.wav'
  return null
}

function describe(key: string, edit: Edit) {
  const actions = []
  if (edit.imported) actions.push('Add song')
  if (edit.original && edit.file !== edit.original.file) actions.push('Rename')
  if (edit.hidden !== (edit.original?.hidden ?? false)) actions.push(edit.hidden ? 'Hide' : 'Restore')
  if (edit.click) actions.push('repair' in edit.click ? 'Convert click to stereo' : edit.original?.click ? 'Replace click' : 'Add click')
  return { key, from: edit.original?.file ?? null, file: edit.file, click: plannedClick(edit), hidden: edit.hidden, actions }
}

export async function workingLibrary(card: Card) {
  const disk = await library(card)
  const batch = batches.get(card.id)
  const project = (song: Physical) => {
    const edit = batch?.edits.get(song.key)
    return edit ? { ...song, file: edit.file, click: plannedClick(edit), hidden: edit.hidden, pending: true,
      clickQueued: Boolean(edit.click), tempo: null } : { ...song, pending: false, clickQueued: false, tempo: null }
  }
  const songs = disk.songs.map(project)
  for (const [key, edit] of batch?.edits || []) {
    if (!edit.imported) continue
    songs.push({ key, file: edit.file, folder: '', click: plannedClick(edit), hidden: edit.hidden, pending: true,
      ambiguous: false, clickQueued: Boolean(edit.click), tempo: edit.imported.tempo ? { bpm: edit.imported.tempo.bpm, offset: edit.imported.tempo.offset } : null })
  }
  const tempoPrefix = /^([0-9]+(?:[.p][0-9]+)?) BPM - /i
  songs.sort((a, b) => {
    const hiddenOrder = Number(a.hidden) - Number(b.hidden)
    if (hiddenOrder) return hiddenOrder
    const aTempo = tempoPrefix.exec(a.file)
    const bTempo = tempoPrefix.exec(b.file)
    const nameOrder = a.file.localeCompare(b.file, undefined, { numeric: true })
    if (aTempo && bTempo) return Number(aTempo[1].replace(/p/i, '.')) - Number(bTempo[1].replace(/p/i, '.')) || nameOrder
    return Number(Boolean(bTempo)) - Number(Boolean(aTempo)) || nameOrder
  })
  return { ...disk, songs, revision: batch?.revision ?? null,
    pending: Array.from(batch?.edits || [], ([key, edit]) => describe(key, edit)) }
}

function setEdits(card: Card, edits: Map<string, Edit>) {
  if (edits.size) batches.set(card.id, { edits, revision: randomUUID() })
  else batches.delete(card.id)
}

function update(edits: Map<string, Edit>, key: string, edit: Edit) {
  if (edit.original && edit.file === edit.original.file && edit.hidden === edit.original.hidden && !edit.click) {
    edits.delete(key)
  } else edits.set(key, edit)
}

function findEdit(disk: Awaited<ReturnType<typeof library>>, edits: Map<string, Edit>, key: unknown) {
  if (typeof key !== 'string') throw new Error('Select a song.')
  const edit = edits.get(key)
  if (edit) return edit
  const song = disk.songs.find(song => song.key === key)
  if (!song || song.ambiguous) throw new Error('The song or its click cannot be identified uniquely.')
  return { original: song, file: song.file, hidden: song.hidden } satisfies Edit
}

export async function queueChanges(card: Card, path: string, body: Record<string, unknown>) {
  const edits = new Map(batches.get(card.id)?.edits)
  if (path === '/api/import/save') {
    const file = title(body.name) + '.wav'
    const click = body.click === true ? clickSettings(body) : undefined
    const imported = takeDraft(body.job, card.id, body.mix)
    edits.set('import:' + randomUUID(), { imported, file, hidden: false, click })
  } else {
    const disk = await library(card)
    if (path === '/api/click/repair') {
      const keys = Array.isArray(body.keys) ? new Set(body.keys) : null
      let repaired = 0
      for (const song of disk.songs) {
        if (song.hidden || !song.click || song.ambiguous || edits.get(song.key)?.click || (keys && !keys.has(song.key))) continue
        const click = await wavLayout(join(card.root, song.folder, song.click))
        if (!click?.pcm || click.channels !== 1 || click.depth !== 16 || click.sampleRate !== 44100) continue
        const audio = await wavLayout(join(card.root, song.key))
        if (!audio?.pcm || audio.channels !== 2 || audio.depth !== click.depth || audio.sampleRate !== click.sampleRate) continue
        const edit = findEdit(disk, edits, song.key)
        update(edits, song.key, { ...edit, click: { repair: true } })
        repaired++
      }
      if (repaired) setEdits(card, edits)
      return { repaired }
    }
    if (path === '/api/rename') {
      const changes = body.changes ?? [{ key: body.key, name: body.name }]
      if (!Array.isArray(changes) || !changes.length || changes.length > 200) throw new Error('Select between 1 and 200 songs.')
      for (const { key, name } of changes) {
        const edit = findEdit(disk, edits, key)
        update(edits, key, { ...edit, file: title(name) + extname(edit.file) })
      }
    } else {
      const key = body.key
      if (typeof key !== 'string') throw new Error('Select a song.')
      const edit = findEdit(disk, edits, key)
      if (path === '/api/visibility') {
        if (typeof body.hidden !== 'boolean') throw new Error('Choose Hide or Restore.')
        update(edits, key, { ...edit, hidden: body.hidden })
      } else {
        if (!/\.wav$/i.test(edit.file)) throw new Error('The module requires a WAV song for a click track.')
        update(edits, key, { ...edit, click: clickSettings(body) })
      }
    }
  }
  setEdits(card, edits)
}

export async function workingSource(card: Card, key: unknown) {
  const edit = findEdit(await library(card), batches.get(card.id)?.edits || new Map(), key)
  if (edit.imported) {
    return { path: edit.imported.path, analysisPath: edit.imported.original, originalTempo: edit.imported.tempo, importSource: edit.imported.source, mix: edit.imported.mix, click: null, seconds: edit.imported.seconds }
  }
  const song = edit.original!
  await directory(join(card.root, song.folder))
  return { path: join(card.root, song.key), click: song.click ? join(card.root, song.folder, song.click) : null }
}

export async function clearBatch(card: Card, revision: unknown) {
  const batch = batches.get(card.id)
  if (!batch || revision !== batch.revision) throw new Error('The batch changed. Review it again.')
  batches.delete(card.id)
  await Promise.all(Array.from(batch.edits.values(), edit => edit.imported
    ? rm(edit.imported.folder, { recursive: true, force: true }).catch(() => {})
    : Promise.resolve()))
}

export async function undoChange(card: Card, revision: unknown, key: unknown) {
  const batch = batches.get(card.id)
  if (!batch || revision !== batch.revision || typeof key !== 'string') throw new Error('The batch changed. Review it again.')
  const edit = batch.edits.get(key)
  if (!edit) throw new Error('This change is no longer pending.')
  const edits = new Map(batch.edits)
  edits.delete(key)
  setEdits(card, edits)
  if (edit.imported) await rm(edit.imported.folder, { recursive: true, force: true }).catch(() => {})
}

type Action = { from?: string; to: string; local?: string; click?: { input: string; settings: ClickEdit } }

async function plan(card: Card, batch: Batch) {
  const disk = await library(card)
  const onlyActive = disk.songs.filter(song => !song.hidden && !batch.edits.has(song.key)).length
  if (onlyActive + [...batch.edits.values()].filter(edit => !edit.hidden).length > 200) {
    throw new Error('The module supports up to 200 active songs. Hide some songs before applying.')
  }

  const actions: Action[] = []
  const destinations = new Set<string>()
  const occupied = new Set<string>()
  const moving = new Set<string>()
  for (const name of ['', hiddenFolder, clickBackups]) {
    for (const entry of await entryNames(card.root, name)) occupied.add(fold(join(name, entry)))
  }
  let editIndex = 0
  for (const edit of batch.edits.values()) {
    editIndex++
    const destinationFolder = folder(edit.hidden)
    const to = join(destinationFolder, edit.file)
    const click = plannedClick(edit)
    const clickTo = click ? join(destinationFolder, click) : null
    const original = edit.original
    if (original) {
      const now = disk.songs.find(song => song.key === original.key)
      if (!now || now.click !== original.click || now.ambiguous) throw new Error(`“${original.file}” changed on the card. Review the batch again.`)
      if (original.key !== to) actions.push({ from: original.key, to })
      if (original.click && clickTo) {
        const from = join(original.folder, original.click)
        if (edit.click) {
          const tag = batch.revision.slice(0, 8) + '-' + editIndex
          const backup = join(clickBackups, tag + ' - ' + Array.from(stem(original.click)).slice(0, 200).join('') + '.wav')
          if (occupied.has(fold(backup))) throw new Error('This batch’s click backup already exists. Check the backup folder.')
          actions.push({ from, to: backup })
        } else if (from !== clickTo) actions.push({ from, to: clickTo })
      }
    } else {
      actions.push({ local: edit.imported!.path, to })
    }
    if (edit.click && clickTo) {
      const input = 'repair' in edit.click
        ? join(card.root, original!.folder, original!.click!)
        : edit.imported?.path ?? join(card.root, original!.key)
      actions.push({ click: { input, settings: edit.click }, to: clickTo })
    }
    const targets = [to, clickTo || (/\.wav$/i.test(edit.file) ? join(destinationFolder, stem(edit.file) + '_Click.wav') : null)]
    for (const target of targets.filter(Boolean) as string[]) {
      const key = fold(target)
      if (destinations.has(key)) throw new Error(`Multiple files would use “${basename(target)}”.`)
      destinations.add(key)
    }
  }
  for (const action of actions) if (action.from) moving.add(fold(action.from))
  const unchanged = new Set<string>()
  for (const edit of batch.edits.values()) {
    if (!edit.original) continue
    for (const path of [edit.original.key, edit.original.click ? join(edit.original.folder, edit.original.click) : null]) {
      if (path && !moving.has(fold(path))) unchanged.add(fold(path))
    }
  }
  for (const destination of destinations) {
    if (occupied.has(destination) && !moving.has(destination) && !unchanged.has(destination)) {
      throw new Error(`“${basename(destination)}” is already on the card.`)
    }
  }
  return actions
}

export async function applyBatch(card: Card, revision: unknown) {
  const batch = batches.get(card.id)
  if (!batch || revision !== batch.revision) throw new Error('The batch changed. Review it again.')
  const actions = await plan(card, batch)
  const local = await mkdtemp(join(tmpdir(), 'drum-card-apply-'))
  try {
    // Generate audio on the Mac before touching the card.
    for (const action of actions) {
      if (!action.click) continue
      action.local = join(local, randomUUID() + '.wav')
      if ('repair' in action.click.settings) await stereoClick(action.click.input, action.local)
      else await makeClick(action.local, await duration(action.click.input), action.click.settings)
    }
    for (const { imported } of batch.edits.values()) {
      if (!imported) continue
      const { path, source, mix, tempo, importedAt, original } = imported
      await saveProvenance(path, { source, mix, tempo, importedAt }, mix === 'drumless' ? original : undefined)
    }
    const fresh = await plan(await checked(card.id), batch)
    if (JSON.stringify(fresh.map(action => action.to)) !== JSON.stringify(actions.map(action => action.to))) {
      throw new Error('The files on the card changed. Review the batch again.')
    }
    await writePlan(card, actions)
    await clearBatch(card, revision)
  } finally {
    await rm(local, { recursive: true, force: true }).catch(() => {})
  }
}

async function writePlan(card: Card, actions: Action[]) {
  if (!actions.length) return
  const stageFolder = '.drum-card-batch-' + randomUUID().slice(0, 8)
  const stageRoot = join(card.root, stageFolder)
  const journal = join(stageRoot, 'recovery.json')
  const entries = actions.map((action, index) => ({ ...action, stage: join(stageFolder, String(index + 1) + '.tmp'), state: 'new' }))
  const createdFolders: string[] = []
  let createdStage = false
  let createdJournal = false
  try {
    await checked(card.id)
    for (const folder of [hiddenFolder, clickBackups]) {
      if (!actions.some(action => action.to.startsWith(folder + '/'))) continue
      const path = join(card.root, folder)
      try {
        await mkdir(path)
        createdFolders.push(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        await directory(path)
      }
    }
    await mkdir(stageRoot)
    createdStage = true
    await writeFile(journal, JSON.stringify(entries.map(({ stage, from, to }) => ({ stage, from, to })), null, 2), { flag: 'wx' })
    createdJournal = true
    for (const entry of entries) {
      if (!entry.local) continue
      await checked(card.id)
      const path = join(card.root, entry.stage)
      await copyFile(entry.local, path, constants.COPYFILE_EXCL)
      entry.state = 'staged'
      const handle = await open(path, 'r+')
      try { await handle.sync() } finally { await handle.close() }
    }
    for (const entry of entries) {
      if (!entry.from) continue
      await move(card, entry.from, entry.stage)
      entry.state = 'staged'
    }
    for (const entry of entries) {
      await move(card, entry.stage, entry.to)
      entry.state = 'published'
    }
  } catch (error) {
    try {
      for (const entry of entries.filter(entry => entry.state === 'published').reverse()) {
        await move(card, entry.to, entry.stage)
        entry.state = 'staged'
      }
      for (const entry of entries.filter(entry => entry.state === 'staged').reverse()) {
        if (entry.from) await move(card, entry.stage, entry.from)
        else {
          await checked(card.id)
          await unlink(join(card.root, entry.stage))
        }
      }
      await checked(card.id)
      if (createdJournal) await unlink(journal)
      if (createdStage) await rmdir(stageRoot)
      for (const path of createdFolders) await rmdir(path)
    } catch {
      throw new Error(`The batch was interrupted. Check the card and the recovery folder ${stageFolder} before retrying.`)
    }
    throw error
  }
  // Published files are complete even if removing the empty staging folder fails.
  await checked(card.id).then(async () => {
    await unlink(journal)
    await rmdir(stageRoot)
  }).catch(() => {})
}
