import { readTables, ImportError } from './files'
import { performance } from './performance'
import { parseSnapshot } from '../snapshot'
import type { Snapshot } from '../model'

export { accepts } from './files'
export async function importAtlas(input: File[]): Promise<Snapshot> {
  const loaded = await readTables(input)
  if (loaded.format === 'JSON') {
    try {
      return parseSnapshot(loaded.text)
    } catch {
      throw new ImportError(
        'JSON tidak cocok dengan format snapshot Search Atlas. Pilih file dari tombol Simpan snapshot.',
      )
    }
  }
  return performance(loaded.tables, loaded.format)
}

export function importMessage(error: unknown) {
  return error instanceof ImportError
    ? error.message
    : 'File tidak terbaca. Coba unduh ulang ekspor Performa GSC atau pilih tabel Kueri dalam format CSV.'
}
