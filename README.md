# Drum Card Library

A local app for managing drum module SD cards, backing tracks, and clicks.
The interface uses Vue and TypeScript and opens in your browser.

I use it to manage the backing-track library on my own Roland V31. It can also
prepare audio for other Roland modules that pair `Song.wav` with
`Song_Click.wav`. Check your module’s manual for its supported WAV format and
folder layout. Drum Card Library is an independent project with no affiliation
with Roland.

![Drum Card Library showing five fictional songs sorted by BPM, with click controls and a hidden track](docs/song-library.jpg)

*Demo library. The tracks are fictional. The metronome’s judgment is real.*

## Workflow demo

Hear the same phrase as the original mix, drumless, and drumless with a click.
The 15-second demo closes with a look at batch review.

[![Watch the workflow demo with sound](docs/workflow-preview.jpg)](docs/workflow.mp4)

## Release status

This is an early release. The Apple Silicon audio path has been tested on macOS.
Windows and Linux support is experimental. The CPU audio engine and dependency
resolution have been tested, and end-to-end testing on those platforms is pending.

## Requirements

- **Card management** needs [Node.js 24](https://github.com/nodejs/node/blob/v24.x/BUILDING.md#supported-platforms),
  a browser, and an SD reader. Use macOS 13.5+ on Apple Silicon, Windows x64 with
  Windows PowerShell, or Linux x64/ARM64 with glibc 2.28+, GNU coreutils, and
  `lsblk` with the `MOUNTPOINTS` column.
- **Audio import, BPM detection, and click generation** use FFmpeg and FFprobe.
  Music beat detection also needs Beat This! and a compatible PyTorch build.
  YouTube import needs yt-dlp and an internet connection.
- **Automatic drum removal** uses [Demucs MLX](https://pypi.org/project/demucs-mlx/1.6.1/)
  on Apple Silicon and [Demucs HTDemucs](https://github.com/facebookresearch/demucs)
  on CPU on Windows and Linux. CPU separation can take longer and needs no GPU.

## Getting started

Run `npm start` in this folder and open `http://127.0.0.1:7310` in your browser.
On Mac, you can also double-click **Open Drum Card Library.command**. Keep the
launcher running while using the app. In Windows PowerShell, use `npm.cmd`
if PowerShell blocks the `npm` script.

Insert an SD card and select it in the sidebar. Mounted cards can have any
volume name and can be empty. The picker also shows other physical external
volumes. Your browser remembers the selection and reopens that volume when your
system mounts it again using its volume ID when available. Allow Terminal
access to removable volumes if macOS asks. On Windows the card needs a drive
letter. On Linux, mount it in your file manager first if it does not appear.

- **Edit a song** to detect its BPM and optionally add it to the filename.
  The app uses the saved original beat grid when available and can measure
  regularly spaced pulses in an existing click track for naming. For music,
  it runs the full [Beat This!](https://github.com/CPJKU/beat_this)
  `final0` model locally and estimates tempo from its beat timestamps. It
  analyzes the full song (up to one hour) and uses Apple GPU acceleration when
  available, with CPU inference on Windows and Linux.
- **BPM first** finds missing tempos and previews names such as
  `097 BPM - Artist - Title.wav` for the selected songs, or the visible songs
  if none are selected. Filenames round tempo to the nearest whole BPM,
  and BPM-first prefixes are padded to three digits for sorting. The
  underlying detected tempo and click timing keep their precision.
  Detected BPMs above 140 are halved. BPM first
  also halves older filename tags above 140. Clicks that follow song beats
  use the detected beat positions. Fixed tempo mode uses the editable BPM.
- **Rename selected** accepts custom patterns using `{name}`, `{artist}`,
  `{title}`, and `{bpm}`. Artist and title come from filenames in the form
  `Artist - Title`. Songs and clicks rename together.
- **Add click** and **Redo click** generate a separate WAV that follows the
  song's beat positions. The app corrects short timing glitches when the
  beats on both sides agree. Preview the start, middle, end, or a specific
  time. Use **Shift (ms)**
  to move the click earlier or later. **Fixed tempo** is available for songs
  with a steady tempo or where automatic beat tracking needs correction.
  Replaced clicks are kept in a hidden backup folder on the card.
  Clicks are exported as stereo, 44.1 kHz, 16-bit PCM WAV.
- **Fix mono clicks** queues conversion of older mono exports paired with
  compatible stereo songs. It keeps the exact samples and timing, and
  backs up the original click when the batch is applied.
- **Add song** accepts a local audio file or a YouTube ID or link. Preparation
  detects BPM on the original audio before optional drum separation.
  Switch between original and drumless previews, edit the filename, and decide
  whether to save a click. The selected mix is queued as stereo 44.1 kHz,
  16-bit PCM WAV. When applied, the import saves its YouTube ID or local
  filename and the original beat grid locally. Drumless exports also save
  the original mix as a lossless FLAC. These records are matched to the
  audio, so renaming or hiding a song retains its source information.
- For an older **Redo click** with no saved original, attach the original
  file or YouTube ID. The app verifies alignment against the backing track
  before saving the original. Choose **SD file has drums** only for a full
  mix. The app never assumes an unknown SD file contains drums.
- **Hide** queues moving a song and its click into a hidden folder on the
  SD card, outside the active song list. Hidden songs stay visible in gray in the
  app. **Restore** queues moving them back.
- **Review changes** lists all pending changes together. Undo a song's changes,
  discard the batch, or choose **Apply to SD card**. Imports, renames and hides
  leave the card untouched until you apply. Pending changes remain available
  across browser reloads while the local server is running.
- **Recordings** and **Unpaired clicks** list the corresponding files. Supported
  audio files can be previewed.

## Working safely with an SD card

Keep a backup of the card and start with a spare card while checking compatibility.
Confirm the selected volume and review the batch before choosing **Apply to SD
card**. Leave the card connected until the write finishes, then eject it using
your operating system. The app's click backups live on the card, so keep a
separate copy of anything you need to recover.

Tempo and beat positions are estimates. Preview the clicks against your backing
track and verify playback on your module before relying on them live.

## Audio tools

Install FFmpeg and FFprobe and make them available on your `PATH`. Install
[uv](https://docs.astral.sh/uv/getting-started/installation/) as well. On
macOS, Homebrew can install all three with `brew install ffmpeg uv`.

Run `npm run install-audio-tools`, or double-click **Install Audio Tools.command**
on Mac. This creates a local Python 3.12 environment, installs the audio tools
for your platform, and downloads the Beat This! checkpoint. The first drum
separation downloads its own model weights. Audio processing runs locally.
Run the installer again to update yt-dlp when YouTube changes.

## From a YouTube link to a backing track

Choose **Add song → YouTube**, paste a link or video ID, and select
**Prepare song**. The app downloads the audio on your computer using
[yt-dlp](https://github.com/yt-dlp/yt-dlp). It analyzes the original mix for
tempo and beat positions, then can remove the drums so you can play the part
yourself.

Compare the original, the drumless mix, and the drumless mix with a click
that follows the detected beats. When you apply the batch, the app writes
your chosen mix and, if requested, a separate `_Click.wav` to the SD card.
It saves the video ID locally and keeps a copy of the original mix for
drumless imports so you can revisit the click later.

Use direct import only when the download method is permitted by YouTube and
you have permission or another legal basis to copy, process, and retain the
audio. See the [YouTube Terms of Service](https://www.youtube.com/t/terms).
For your own uploads, you can also export the file first via
[YouTube Studio or Google Takeout](https://support.google.com/youtube/answer/56100)
and use **Local file**. Drum Card Library is independent of YouTube.

## Local data and bug reports

Saved import records and retained original audio are stored locally under
`.audio-tools/sources/` by default. The browser stores the selected volume and
filename pattern for this app. Keep your audio, card contents, and import records
out of public bug reports unless you intend to share them and have the rights
to do so. A description of the issue and a redistributable sample are usually
enough to reproduce an audio problem.

## Development

For development, set `DRUM_CARD_TEST_CARD` to a disposable folder containing sample
audio and choose **Test card** from the picker. This mode can write to that folder.
Set `DRUM_CARD_NO_OPEN=1` to suppress browser launch and `DRUM_CARD_PORT` to choose
another port.

## License

The application code is provided **as is, without warranty** under the
[MIT License](LICENSE), which includes the full warranty disclaimer and
limitation of liability.

The bundled Vue runtime retains its [MIT license notice](ui/vendor/Vue-LICENSE).
Separately installed audio tools and downloaded model weights are subject to
their respective upstream terms. This repository contains source code and
the Vue runtime. Music, model weights, saved source records, and SD card
contents are kept outside the release.
