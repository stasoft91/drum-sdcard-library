import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const audioTools = new URL('../.audio-tools/', import.meta.url)
export const mlx = process.platform === 'darwin' && process.arch === 'arm64'
export const cpuSeparation = (process.platform === 'win32' && process.arch === 'x64') ||
  (process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch))
export const pythonEnv = { ...process.env, PYTHONUTF8: '1' }

export function installedTool(name: string) {
  const executable = process.platform === 'win32' ? `Scripts/${name}.exe` : `bin/${name}`
  return fileURLToPath(new URL('venv/' + executable, audioTools))
}

export async function tool(name: string) {
  const local = installedTool(name)
  try {
    await access(local, constants.X_OK)
    return local
  } catch {
    return name
  }
}
