import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { audioTools, cpuSeparation, installedTool, mlx, pythonEnv } from '../server/audio-tools.ts'

if (!mlx && !cpuSeparation) {
  console.error('Audio tools require an Apple Silicon Mac, Windows x64, or Linux x64/ARM64.')
  process.exit(1)
}

const env = {
  ...pythonEnv,
  UV_CACHE_DIR: fileURLToPath(new URL('cache', audioTools)),
  UV_PYTHON_INSTALL_DIR: fileURLToPath(new URL('python', audioTools)),
}

function run(command: string, args: string[]) {
  const result = spawnSync(command, args, { env, stdio: 'inherit' })
  if (result.error) {
    console.error(command === 'uv' && (result.error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'Install uv first and make sure it is on PATH. See Audio tools in the README.'
      : result.error.message)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('uv', ['venv', '--allow-existing', '--python', '3.12', fileURLToPath(new URL('venv', audioTools))])
const python = installedTool('python')
const pip = ['pip', 'install', '--python', python]
const tools = ['--upgrade-package', 'yt-dlp', 'yt-dlp[default]', 'beat-this==1.1.0', 'certifi']
if (cpuSeparation) {
  // Demucs uses the legacy TorchAudio WAV writer, which changed in 2.9.
  // Enable WAV output even when no compatible FFmpeg shared libraries are installed.
  run('uv', [...pip, '--index', 'https://download.pytorch.org/whl/cpu', ...tools,
    'torch==2.8.0+cpu', 'torchaudio==2.8.0', 'demucs==4.0.1', 'soundfile'])
} else {
  run('uv', [...pip, ...tools, 'demucs-mlx==1.6.1'])
}
run(python, [fileURLToPath(new URL('../server/beat_worker.py', import.meta.url)), '--warmup'])
console.log('Audio tools are ready.')
