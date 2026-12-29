/**
 * TODO 1542: whether the folder a backend would be launched in is gone (deleted, moved, or its disk is not connected).
 * Only "there is no such directory" counts; any other answer (permission, I/O) is left to the launch itself.
 */
import { stat } from 'node:fs/promises'

export async function isWorkingFolderMissing(path: string): Promise<boolean> {
  if (path === '') return false
  try {
    return !(await stat(path)).isDirectory()
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'ENOENT' || code === 'ENOTDIR'
  }
}
