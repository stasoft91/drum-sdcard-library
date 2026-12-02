import { createApp, computed, onMounted, onUnmounted, ref, watch } from './vendor/vue.js'

type Song = { key: string; file: string; folder: string; click: string | null; ambiguous: boolean; hidden: boolean; pending: boolean; clickQueued: boolean; tempo: Tempo | null }
type Entry = { file: string; folder: string; playable: boolean; category?: string } & Partial<Song>
type Change = { key: string; from: string | null; file: string; click: string | null; hidden: boolean; actions: string[] }
type Library = { card: { id: string; name: string; test: boolean }; songs: Song[]; orphans: string[]; recordings: Entry[]; revision: string | null; pending: Change[] }
type Volume = { key: string; name: string }
type Section = 'songs' | 'recordings' | 'orphans'
type Form = { mode: 'rename' | 'import' | 'click' | 'bulk' | 'review'; id: string; key?: string; file: string; name: string; extension: string; click: boolean; upload?: File; revision?: string }
type Tempo = { bpm: number; offset: number; beats?: number[]; repairedSections?: number }
type ImportSource = { kind: 'youtube'; videoId: string } | { kind: 'file'; name: string }
type Provenance = { source: ImportSource; mix: 'original' | 'drumless' | 'unknown'; importedAt?: string }
type Analysis = { tempo: Tempo | null; provenance?: Provenance; needsReference: boolean }
type Draft = { id: string; title: string; seconds: number; tempo: Tempo | null; phase: string; ready: boolean; drumless: boolean; source: ImportSource }

const base = (file: string) => file.replace(/\.[^.]+$/, '')
const suffixBpm = /\s*\[(\d{2,3}(?:[.p]\d+)?) BPM\]\s*$/i
const bareSuffixBpm = /\s*\[(\d{2,3}[.p]\d+)\]\s*$/i
const prefixBpm = /^(\d{2,3}(?:[.p]\d+)?) BPM - /i
const withoutTempo = (name: string) => name.replace(prefixBpm, '').replace(suffixBpm, '').replace(bareSuffixBpm, '')
const filenameBpm = (bpm: number | '') => bpm === '' ? '' : String(Math.round(bpm))

function paddedBpm(bpm: number | '') {
  return bpm === '' ? '' : filenameBpm(bpm).padStart(3, '0')
}
const bpmPreset = '{bpm:03} BPM - {nameWithoutBpm}'
const usesBpm = (value: string) => /\{bpm(?::03)?\}/.test(value)
const cleanTitle = (title: string) => title.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-')
  .trim().replace(/^\.+|\.+$|_click$/gi, '').slice(0, 220) || 'New song'
function formatName(pattern: string, name: string, bpm: number | '') {
  const clean = withoutTempo(name)
  const separator = clean.indexOf(' - ')
  const fields = {
    name, nameWithoutBpm: clean, bpm: filenameBpm(bpm), 'bpm:03': paddedBpm(bpm), artist: separator < 0 ? '' : clean.slice(0, separator),
    title: separator < 0 ? clean : clean.slice(separator + 3)
  }
  return pattern.replace(/\{(nameWithoutBpm|name|artist|title|bpm:03|bpm)\}/g, (_, key) => String(fields[key])).trim()
}

const formatTime = (seconds: number) => Math.floor(seconds / 60) + ':' + String(Math.floor(seconds % 60)).padStart(2, '0')

const sections = [
  { key: 'songs', name: 'Songs', icon: '♫' },
  { key: 'recordings', name: 'Recordings', icon: '◉' },
  { key: 'orphans', name: 'Unpaired clicks', icon: '◷' }
] satisfies { key: Section; name: string; icon: string }[]
const summaries = {
  songs: 'Manage backing tracks, tempos, and clicks.',
  recordings: 'Audio takes, drum recordings and exports from your module.',
  orphans: 'Click tracks without a matching WAV song in the card root.'
}
const emptyMessages = {
  songs: 'Import audio to add your first backing track.',
  recordings: 'Record on your drum module to see takes here.',
  orphans: 'There are no unmatched click files on this card.'
}

async function request(url: string, options?: RequestInit) {
  const response = await fetch(url, options)
  const data = await response.json()
  if (!response.ok) throw new Error(data.error)
  return data
}

const localHeader = { 'X-Drum-Card-Request': 'local' }
const volumePreference = 'drum-card-volume'
const patternPreference = 'drum-card-pattern'
const post = (url: string, data: object) => request(url, {
  method: 'POST', headers: { ...localHeader, 'Content-Type': 'application/json' }, body: JSON.stringify(data)
})

function videoId(value: string) {
  const input = value.trim()
  if (/^[A-Za-z0-9_-]{11}$/.test(input)) return input
  try {
    const url = new URL(input)
    const path = url.pathname.split('/').filter(Boolean)
    const id = url.hostname === 'youtu.be' ? path[0]
      : ['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)
        ? url.searchParams.get('v') || (['shorts', 'live', 'embed'].includes(path[0]) ? path[1] : '') : ''
    if (id && /^[A-Za-z0-9_-]{11}$/.test(id)) return id
  } catch {
    // Invalid input takes the same form error below.
  }
  throw new Error('Enter a YouTube video ID or link.')
}

createApp({
  setup() {
    const section = ref<Section>('songs')
    const library = ref<Library | null>(null)
    const volumes = ref<Volume[]>([])
    const preferredKey = ref(localStorage.getItem(volumePreference) || '')
    const preferredName = ref(localStorage.getItem(volumePreference + '-name') || '')
    const connected = computed(() => volumes.value.some(volume => volume.key === preferredKey.value))
    const loaded = ref(false)
    const busy = ref(false)
    const error = ref('')
    const notice = ref('')
    const formError = ref('')
    const query = ref('')
    const selected = ref<string[]>([])
    const dialog = ref<HTMLDialogElement | null>(null)
    const form = ref<Form | null>(null)
    const pattern = ref(localStorage.getItem(patternPreference) || '{name}')
    const playing = ref<{ file: string; src: string } | null>(null)
    const tempos = ref<Record<string, Tempo | null>>({})
    const bpm = ref<number | ''>('')
    const offset = ref(0)
    const includeBpm = ref(false)
    const addClick = ref(false)
    const clickMode = ref<'follow' | 'fixed'>('follow')
    const shiftMs = ref(0)
    const previewSection = ref<'start' | 'middle' | 'end' | 'time'>('start')
    const previewAt = ref(0)
    const analyzedTempo = computed(() => draft.value?.tempo ?? (form.value?.key ? tempos.value[form.value.key] : null))
    const beatGrid = computed(() => analyzedTempo.value?.beats)
    const canMakeClick = computed(() => clickMode.value === 'follow'
      ? (beatGrid.value?.length || 0) >= 2
      : validTempo.value)

    const source = ref<'file' | 'youtube'>('file')
    const youtube = ref('')
    const removeDrums = ref(true)
    const draft = ref<Draft | null>(null)
    const mix = ref<'original' | 'drumless'>('original')
    const phase = ref('')
    const analyzing = ref(false)
    const sourceRecord = ref<Provenance | null>(null)
    const needsReference = ref(false)
    const referenceType = ref<'youtube' | 'file'>('youtube')
    const referenceVideo = ref('')
    const referenceFile = ref<File | null>(null)
    const audition = ref('')
    const previewingClick = ref(false)
    const analysisProgress = ref('')
    const originalPlayer = ref<HTMLAudioElement | null>(null)
    let auditionVersion = 0

    function resetAudition() {
      auditionVersion++
      if (audition.value) URL.revokeObjectURL(audition.value)
      audition.value = ''
      previewingClick.value = false
    }

    watch([bpm, offset, mix, draft, form, clickMode, shiftMs, previewSection, previewAt], resetAudition, { flush: 'sync' })
    let loading = false
    let scanError = ''
    let timer: number

    function updateLibrary(current: Library | null) {
      if (library.value?.card.id !== current?.card.id) {
        playing.value = null
        notice.value = ''
        tempos.value = {}
        selected.value = []
      }
      library.value = current
      selected.value = selected.value.filter(file => current?.songs.some(song => song.key === file && !song.ambiguous))
    }

    async function load(manual = false) {
      if (loading || busy.value) return
      loading = true
      const key = preferredKey.value
      if (manual) error.value = ''
      try {
        const data = await request('/api/library?' + new URLSearchParams({ card: key }))
        volumes.value = data.volumes
        if (key !== preferredKey.value) return
        const preferred = volumes.value.find(volume => volume.key === key)
        if (preferred && preferred.name !== preferredName.value) {
          preferredName.value = preferred.name
          localStorage.setItem(volumePreference + '-name', preferred.name)
        }
        updateLibrary(data.library)
        if (error.value === scanError) error.value = ''
        scanError = data.cardError || ''
        if (scanError) error.value = scanError
      } catch (cause) {
        if (key !== preferredKey.value) return
        updateLibrary(null)
        scanError = cause.message
        error.value = scanError
      } finally {
        loaded.value = true
        loading = false
        if (key !== preferredKey.value) void load()
      }
    }

    function chooseVolume(event: Event) {
      const key = (event.target as HTMLSelectElement).value
      const volume = volumes.value.find(volume => volume.key === key)
      if (!volume || busy.value || analyzing.value || form.value || key === preferredKey.value) return
      localStorage.setItem(volumePreference, volume.key)
      localStorage.setItem(volumePreference + '-name', volume.name)
      preferredKey.value = volume.key
      preferredName.value = volume.name
      query.value = ''
      updateLibrary(null)
      void load(true)
    }

    onMounted(() => {
      load()
      timer = window.setInterval(load, 2500)
    })
    onUnmounted(() => window.clearInterval(timer))

    const filtered = computed<Entry[]>(() => {
      const current = library.value
      if (!current) return []
      const entries = section.value === 'songs'
        ? current.songs.map(song => ({ ...song, folder: '', playable: true }))
        : section.value === 'orphans'
          ? current.orphans.map(file => ({ file, folder: '', playable: true }))
          : current.recordings
      return entries.filter(entry => (entry.file + ' ' + entry.folder).toLowerCase().includes(query.value.trim().toLowerCase()))
    })
    const outputName = computed(() => {
      if (!form.value) return ''
      const name = form.value.name.trim()
      let output = form.value.mode === 'rename' ? formatName(pattern.value, name, bpm.value) : name
      if (includeBpm.value && bpm.value && (form.value.mode === 'import' || !usesBpm(pattern.value))) {
        output = withoutTempo(output) + ` [${filenameBpm(bpm.value)} BPM]`
      }
      return output
    })
    const bulkChanges = computed(() => (library.value?.songs || [])
      .filter(song => selected.value.includes(song.key))
      .map(song => {
        const oldName = base(song.file)
        const name = formatName(pattern.value, oldName, libraryTempo(song.key) || '')
        return { ...song, name, next: name + song.file.slice(oldName.length), bpm: libraryTempo(song.key) }
      }))
    const validTempo = computed(() => bpm.value !== '' && bpm.value >= 30 && bpm.value <= 300)
    const draftPreview = computed(() => draft.value ? '/api/import/preview?' + new URLSearchParams({
      job: draft.value.id, mix: mix.value
    }) : '')

    function libraryTempo(key: string) {
      const song = library.value?.songs.find(song => song.key === key)
      const name = song ? base(song.file) : ''
      const tag = prefixBpm.exec(name)?.[1] || suffixBpm.exec(name)?.[1] || bareSuffixBpm.exec(name)?.[1]
      const tagged = Number(tag?.replace(/p/i, '.'))
      return tempos.value[key]?.bpm || song?.tempo?.bpm || (tagged > 140 ? tagged / 2 : tagged) || null
    }

    function play(file: string, folder = '', key?: string, click = false) {
      if (!library.value) return
      const params = new URLSearchParams({ id: library.value.card.id, file, folder })
      if (key) {
        params.set('key', key)
        params.set('click', String(click))
      }
      playing.value = { file, src: '/api/audio?' + params }
    }

    function showForm(value: Form) {
      formError.value = ''
      form.value = value
      bpm.value = value.key ? libraryTempo(value.key) || '' : ''
      offset.value = (value.key ? tempos.value[value.key]?.offset : null) ?? 0
      includeBpm.value = false
      addClick.value = false
      clickMode.value = 'follow'
      shiftMs.value = 0
      previewSection.value = 'start'
      previewAt.value = 0
      sourceRecord.value = null
      needsReference.value = false
      referenceType.value = 'youtube'
      referenceVideo.value = ''
      referenceFile.value = null
      playing.value = null
      dialog.value?.showModal()
    }

    function openSong(entry: Entry, mode: 'rename' | 'click') {
      if (!library.value) return
      const name = base(entry.file)
      showForm({ mode, id: library.value.card.id, key: entry.key, file: entry.file,
        name, extension: entry.file.slice(name.length), click: Boolean(entry.click) })
      if (mode === 'click') analyze()
      else loadSource()
    }

    async function loadSource() {
      const current = form.value
      if (!current?.key) return
      try {
        const { provenance } = await post('/api/source', { id: current.id, key: current.key })
        if (form.value === current) sourceRecord.value = provenance
      } catch {
        // Source details are also returned by Detect BPM.
      }
    }

    function openBulk() {
      if (!library.value || !selected.value.length) return
      showForm({ mode: 'bulk', id: library.value.card.id, file: '', name: '', extension: '', click: false })
    }

    function sortByBpm() {
      if (!selected.value.length) {
        selected.value = filtered.value.filter(entry => entry.key && !entry.ambiguous && !entry.hidden).map(entry => entry.key!)
      }
      if (!selected.value.length) return
      pattern.value = bpmPreset
      openBulk()
      analyzeSelected()
    }

    function openReview() {
      const current = library.value
      if (!current?.revision) return
      showForm({ mode: 'review', id: current.card.id, revision: current.revision, file: '', name: '', extension: '', click: false })
    }

    function selectVisible() {
      const visible = filtered.value.filter(entry => entry.key && !entry.ambiguous && !entry.hidden).map(entry => entry.key!)
      const remove = visible.every(file => selected.value.includes(file))
      selected.value = remove ? selected.value.filter(file => !visible.includes(file)) : [...new Set([...selected.value, ...visible])]
    }

    function openImport() {
      if (!library.value) return
      draft.value = null
      source.value = 'file'
      removeDrums.value = true
      youtube.value = ''
      phase.value = ''
      showForm({ mode: 'import', id: library.value.card.id, file: '', name: '', extension: '.wav', click: false })
    }

    function closeDialog() {
      if (busy.value || analyzing.value) return
      if (draft.value) post('/api/import/discard', { job: draft.value.id }).catch(() => {})
      draft.value = null
      dialog.value?.close()
    }

    function chooseFile(event: Event) {
      const input = event.target as HTMLInputElement
      if (!form.value) return
      form.value.upload = input.files?.[0]
    }

    function acceptAnalysis(current: Form, result: Analysis) {
      sourceRecord.value = result.provenance || null
      needsReference.value = result.needsReference
      tempos.value = { ...tempos.value, [current.key!]: result.tempo }
      if (!result.tempo) {
        if (!result.needsReference) formError.value = 'No reliable beat grid found. You can enter a fixed tempo manually.'
        return
      }
      bpm.value = result.tempo.bpm
      offset.value = result.tempo.offset
      if (current.mode === 'rename') includeBpm.value = true
    }

    async function analyze(useCard = false, refresh = false) {
      const current = form.value
      if (!current || analyzing.value) return
      analyzing.value = true
      formError.value = ''
      try {
        const result = await post('/api/tempo', { id: current.id, key: current.key,
          fromMusic: current.mode === 'click', source: useCard ? 'sd-full-mix' : undefined, refresh })
        acceptAnalysis(current, result)
      } catch (cause) {
        formError.value = cause.message
      } finally {
        analyzing.value = false
      }
    }

    function chooseReference(event: Event) {
      referenceFile.value = (event.target as HTMLInputElement).files?.[0] || null
    }

    async function attachOriginal() {
      const current = form.value
      if (!current?.key || analyzing.value) return
      analyzing.value = true
      formError.value = ''
      try {
        const params = new URLSearchParams({ id: current.id, key: current.key })
        const file = referenceType.value === 'file' ? referenceFile.value : null
        if (referenceType.value === 'youtube') params.set('video', videoId(referenceVideo.value))
        else if (file) params.set('filename', file.name)
        else throw new Error('Choose the original audio file.')
        const result = await request('/api/tempo/reference?' + params, { method: 'POST', headers: localHeader, body: file || undefined })
        acceptAnalysis(current, result)
      } catch (cause) {
        formError.value = cause.message
      } finally {
        analyzing.value = false
      }
    }

    async function analyzeSelected() {
      if (!form.value || analyzing.value) return
      const id = form.value.id
      const files = bulkChanges.value.filter(song => !song.bpm).map(song => song.key)
      analyzing.value = true
      formError.value = ''
      let missing = 0
      try {
        for (const [index, file] of files.entries()) {
          analysisProgress.value = `Detecting tempo ${index + 1} of ${files.length}…`
          try {
            const { tempo } = await post('/api/tempo', { id, key: file })
            if (tempo) tempos.value[file] = tempo
            else missing++
          } catch {
            missing++
          }
        }
        if (missing) formError.value = `No tempo estimate for ${missing} of the selected songs. Set those tempos in Edit.`
      } finally {
        analysisProgress.value = ''
        analyzing.value = false
      }
    }

    async function prepareImport(current: Form) {
      const job = crypto.randomUUID()
      const params = new URLSearchParams({ id: current.id, job, drums: removeDrums.value ? 'remove' : 'keep' })
      if (source.value === 'youtube') {
        params.set('video', videoId(youtube.value))
      } else {
        if (!current.upload) throw new Error('Choose an audio file.')
        params.set('title', cleanTitle(base(current.upload.name)))
        params.set('filename', current.upload.name)
      }
      phase.value = 'Preparing audio'
      const update = window.setInterval(async () => {
        try {
          const result = await request('/api/import/status?' + new URLSearchParams({ job }))
          if (result.draft && busy.value && !draft.value) phase.value = result.draft.phase
        } catch {
          // The preparation request reports errors directly.
        }
      }, 700)
      try {
        const result = await request('/api/import/prepare?' + params, {
          method: 'POST', headers: localHeader, body: source.value === 'file' ? current.upload : undefined
        })
        draft.value = result.draft
        current.name = cleanTitle(result.draft.title)
        bpm.value = result.draft.tempo?.bpm ?? ''
        offset.value = result.draft.tempo?.offset ?? 0
        includeBpm.value = Boolean(bpm.value)
        addClick.value = Boolean(result.draft.tempo?.beats?.length)
        mix.value = result.draft.drumless ? 'drumless' : 'original'
      } finally {
        clearInterval(update)
        phase.value = ''
      }
    }

    function clickTiming() {
      return clickMode.value === 'follow'
        ? { timing: 'follow', beats: beatGrid.value, shiftMs: shiftMs.value }
        : { timing: 'fixed', bpm: bpm.value, offset: offset.value }
    }

    async function previewClick() {
      if (!form.value || !canMakeClick.value) return
      resetAudition()
      originalPlayer.value?.pause()
      const version = auditionVersion
      previewingClick.value = true
      formError.value = ''
      try {
        const response = await fetch('/api/click/preview', {
          method: 'POST', headers: { ...localHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: form.value.id, key: form.value.key, job: draft.value?.id,
            mix: mix.value, section: previewSection.value, previewAt: previewAt.value, ...clickTiming() })
        })
        if (!response.ok) throw new Error((await response.json()).error)
        const audio = await response.blob()
        if (version === auditionVersion) audition.value = URL.createObjectURL(audio)
      } catch (cause) {
        if (version === auditionVersion) formError.value = cause.message
      } finally {
        if (version === auditionVersion) previewingClick.value = false
      }
    }

    async function changeSource() {
      if (!draft.value || busy.value) return
      const job = draft.value.id
      draft.value = null
      await post('/api/import/discard', { job }).catch(() => {})
    }

    async function editBatch(path: string, data: object, message: string | ((result: { repaired: number }) => string)) {
      if (busy.value || !library.value) return
      busy.value = true
      error.value = ''
      formError.value = ''
      try {
        const result = await post(path, { id: library.value.card.id, ...data })
        notice.value = typeof message === 'function' ? message(result) : message
        if (path === '/api/batch/discard') dialog.value?.close()
      } catch (cause) {
        if (form.value) formError.value = cause.message
        else error.value = cause.message
      } finally {
        busy.value = false
        await load()
        if (path === '/api/batch/undo' && form.value?.mode === 'review') {
          if (library.value?.revision) form.value.revision = library.value.revision
          else dialog.value?.close()
        }
      }
    }

    function repairClicks() {
      return editBatch('/api/click/repair', selected.value.length ? { keys: selected.value } : {}, result =>
        result.repaired ? `Queued ${result.repaired} stereo click repairs.` : 'No matching mono clicks to repair.')
    }

    function toggleHidden(entry: Entry) {
      return editBatch('/api/visibility', { key: entry.key, hidden: !entry.hidden },
        entry.hidden ? 'Restore queued.' : 'Hide queued.')
    }

    function undoChange(key: string) {
      return editBatch('/api/batch/undo', { key, revision: library.value?.revision }, 'Change removed from the batch.')
    }

    function discardBatch() {
      return editBatch('/api/batch/discard', { revision: library.value?.revision }, 'Pending changes discarded.')
    }

    async function save() {
      const current = form.value
      if (!current || busy.value || analyzing.value) return
      formError.value = ''
      busy.value = true
      try {
        if (current.mode === 'import' && !draft.value) {
          await prepareImport(current)
          return
        }
        if (current.mode === 'review') {
          await post('/api/batch/apply', { id: current.id, revision: current.revision })
          notice.value = 'Batch applied to the card.'
          selected.value = []
        } else if (current.mode === 'import') {
          await post('/api/import/save', { id: current.id, job: draft.value!.id, name: outputName.value,
            mix: mix.value, click: addClick.value, ...(addClick.value ? clickTiming() : {}) })
          draft.value = null
          section.value = 'songs'
          query.value = ''
          notice.value = 'Song queued. Review the batch when ready.'
        } else if (current.mode === 'click') {
          await post('/api/click', { id: current.id, key: current.key, ...clickTiming() })
          notice.value = 'Click track queued.'
        } else if (current.mode === 'bulk') {
          await post('/api/rename', { id: current.id, changes: bulkChanges.value.map(({ key, name }) => ({ key, name })) })
          localStorage.setItem(patternPreference, pattern.value)
          notice.value = `Queued ${bulkChanges.value.filter(change => change.file !== change.next).length} renames.`
          selected.value = []
        } else {
          const name = outputName.value
          await post('/api/rename', { id: current.id, key: current.key, name })
          const savedTempo = tempos.value[current.key!]
          if (validTempo.value) {
            tempos.value = { ...tempos.value, [current.key!]: {
              bpm: Number(bpm.value), offset: savedTempo?.offset ?? 0, beats: savedTempo?.beats, repairedSections: savedTempo?.repairedSections
            } }
          }
          const remembered = pattern.value.includes('{') ? pattern.value : '{name}'
          localStorage.setItem(patternPreference, remembered)
          pattern.value = remembered
          notice.value = 'Filename change queued.'
        }
        dialog.value?.close()
      } catch (cause) {
        formError.value = cause.message
      } finally {
        busy.value = false
        await load()
      }
    }

    return { section, sections, summaries, emptyMessages, library, volumes, preferredKey, preferredName, connected, chooseVolume, loaded, busy, error, notice, formError,
      query, dialog, form, pattern, playing, filtered, outputName, base, load, play, openSong, openImport, closeDialog,
      chooseFile, save, bpm, offset, includeBpm, addClick, source, youtube, removeDrums, draft, mix, phase, validTempo,
      analyzing, analyze, draftPreview, changeSource, libraryTempo, formatTime, selected, bulkChanges, selectVisible, openBulk, audition, previewClick, previewingClick, resetAudition, originalPlayer, analysisProgress, analyzeSelected, sortByBpm, openReview, toggleHidden, undoChange, discardBatch, repairClicks, usesBpm, clickMode, shiftMs, previewSection, previewAt, canMakeClick, beatGrid, analyzedTempo, sourceRecord, needsReference, referenceType, referenceVideo, referenceFile, chooseReference, attachOriginal }
  }
}).mount('#app')
