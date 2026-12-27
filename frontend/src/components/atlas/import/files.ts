import Papa from 'papaparse'
import { unzipSync } from 'fflate'

export type Cell = string | number
export interface InputTable {
  name: string
  rows: Cell[][]
}
export const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_TEXT_BYTES = 24 * 1024 * 1024
const MAX_CELLS = 350000
export const accepts = '.zip,.csv,.xlsx,.tsv,.json'
export class ImportError extends Error {}
export function check(value: unknown, message: string): asserts value {
  if (!value) throw new ImportError(message)
}

function decode(bytes: Uint8Array) {
  const utf16 =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? 'utf-16be'
        : 'utf-8'
  try {
    const text = new TextDecoder(utf16, { fatal: true }).decode(bytes)
    check(!text.includes('\0'), 'Berkas ini bukan teks.')
    return text
  } catch {
    throw new ImportError('Teks tidak terbaca. Ekspor ulang sebagai CSV UTF-8 atau Excel .xlsx.')
  }
}

function readCsv(name: string, bytes: Uint8Array, budget: { cells: number }): InputTable {
  let text = decode(bytes)
  const sep = /^sep=([,;\t])\s*\r?\n/i.exec(text)
  if (sep) text = text.slice(sep[0].length)
  const rows: string[][] = []
  Papa.parse<string[]>(text, {
    delimiter: sep?.[1] || '',
    delimitersToGuess: [',', ';', '\t'],
    skipEmptyLines: 'greedy',
    worker: false,
    step(result) {
      const line = result.data
      check(
        !result.errors.some((e) => e.type === 'Quotes'),
        name + ' · tanda kutip CSV rusak di dekat baris ' + (rows.length + 1) + '.',
      )
      budget.cells += line.length
      check(
        line.length <= 128 && budget.cells <= MAX_CELLS && rows.length < 50020,
        'Tabel terlalu besar. Ekspor periode lebih pendek atau kurangi kolom.',
      )
      rows.push(line)
    },
  })
  return { name, rows }
}

// Read data entries in memory only. Never materialise a ZIP path on disk.
function archive(input: Uint8Array, excel: boolean) {
  let entries = 0,
    total = 0
  const selected = new Map<string, number>()
  try {
    const result = unzipSync(input, {
      filter(file) {
        check(++entries <= 256, 'Arsip terlalu banyak berkas. Pilih ekspor GSC asli.')
        const name = file.name
        check(
          !/(^|\/)RockBase-Portable\.html$/i.test(name),
          'Ini paket aplikasi RockBase. Pilih ZIP data dari Google Search Console atau buka CSV contoh di dalam paket.',
        )
        if (name.startsWith('__MACOSX/') || /(^|\/)\._/.test(name)) return false
        if (
          !(
            excel
              ? /^(?:xl\/(?:workbook\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml))$/i
              : /\.(?:csv|tsv)$/i
          ).test(name)
        )
          return false
        check(!selected.has(name), 'Ada nama file ganda dalam arsip. Ekspor ulang satu laporan.')
        check(file.compression === 8 || file.compression === 0, 'Kompresi arsip tidak didukung.')
        total += Math.max(file.originalSize, file.size)
        check(
          total <= MAX_TEXT_BYTES && file.originalSize >= 0,
          'Isi laporan melebihi 24 MB. Pilih periode yang lebih pendek.',
        )
        selected.set(name, file.originalSize)
        return true
      },
    })
    for (const [key, len] of selected)
      check(result[key]?.length === len, 'Ukuran isi arsip tidak cocok. Ekspor ulang dari GSC.')
    return result
  } catch (error) {
    if (error instanceof ImportError) throw error
    throw new ImportError('Arsip rusak atau dilindungi kata sandi. Gunakan ekspor ZIP atau XLSX asli GSC.')
  }
}

function xml(bytes: Uint8Array | undefined) {
  check(bytes, 'Struktur Excel tidak lengkap. Unduh ulang file .xlsx dari GSC.')
  const source = decode(bytes)
  check(!/<!doctype|<!entity/i.test(source), 'Deklarasi XML eksternal tidak didukung.')
  const doc = new DOMParser().parseFromString(source, 'application/xml')
  check(!doc.getElementsByTagName('parsererror').length, 'Isi lembar Excel rusak. Gunakan ekspor GSC asli.')
  return doc
}
const elements = (node: Document | Element, name: string) => Array.from(node.getElementsByTagNameNS('*', name))
const joined = (node: Element) =>
  elements(node, 't')
    .map((e) => e.textContent ?? '')
    .join('')
function xlsx(input: Uint8Array, budget: { cells: number }): InputTable[] {
  const files = archive(input, true)
  const book = xml(files['xl/workbook.xml'])
  const relationships = xml(files['xl/_rels/workbook.xml.rels'])
  const targets = new Map<string, string>()
  for (const rel of elements(relationships, 'Relationship')) {
    const target = rel.getAttribute('Target') || ''
    if (rel.getAttribute('TargetMode') === 'External') continue
    const local = target.replace(/^\/|^\.\//, '')
    if (/^(xl\/)?worksheets\/[^/]+\.xml$/.test(local))
      targets.set(rel.getAttribute('Id')!, local.startsWith('xl/') ? local : 'xl/' + local)
  }
  const pool = files['xl/sharedStrings.xml'] ? elements(xml(files['xl/sharedStrings.xml']), 'si').map(joined) : []
  const tables: InputTable[] = []
  for (const sheet of elements(book, 'sheet')) {
    const name = sheet.getAttribute('name') || 'Excel'
    const ref = sheet.getAttribute('r:id') || Array.from(sheet.attributes).find((a) => a.localName === 'id')?.value
    const path = ref && targets.get(ref)
    if (!path || sheet.getAttribute('state') === 'veryHidden') continue
    const doc = xml(files[path])
    const rows: Cell[][] = []
    for (const row of elements(doc, 'row')) {
      const line: Cell[] = []
      for (const cell of elements(row, 'c')) {
        const letters = cell
          .getAttribute('r')
          ?.match(/^[A-Z]+/i)?.[0]
          .toUpperCase()
        const col = letters ? [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1 : line.length
        check(
          col >= 0 && col < 128 && ++budget.cells <= MAX_CELLS,
          'Terlalu banyak sel Excel. Pilih ekspor GSC asli.',
        )
        check(
          !elements(cell, 'f').length,
          'Lembar ' + name + ' berisi rumus. Gunakan ekspor GSC asli atau simpan nilainya sebagai CSV.',
        )
        const type = cell.getAttribute('t')
        const value = elements(cell, 'v')[0]?.textContent ?? ''
        while (line.length < col) line.push('')
        if (type === 's') {
          check(/^\d+$/.test(value) && pool[Number(value)] !== undefined, 'Referensi teks Excel tidak valid.')
          line[col] = pool[Number(value)]
        } else if (type === 'inlineStr') line[col] = joined(cell)
        else if ((!type || type === 'n') && value !== '') line[col] = Number(value)
        else line[col] = value
      }
      if (line.some((x) => x !== '')) rows.push(line)
      check(rows.length <= 50020, 'Terlalu banyak baris Excel. Gunakan rentang yang lebih pendek.')
    }
    if (rows.length) tables.push({ name, rows })
  }
  check(tables.length, 'Tidak ada lembar Excel yang dapat dibaca.')
  return tables
}

export async function readTables(files: File[]) {
  check(files.length >= 1 && files.length <= 24, 'Pilih satu ekspor GSC, maksimal 24 tabel CSV.')
  check(
    files.every((f) => f.size > 0),
    'Ada berkas kosong. Pilih ekspor yang berisi data.',
  )
  check(
    files.reduce((a, f) => a + f.size, 0) <= MAX_FILE_BYTES,
    'Ukuran berkas melebihi 32 MB. Kurangi rentang tanggal.',
  )
  const ext = files[0].name.split('.').pop()?.toLowerCase()
  check(
    files.length === 1 || files.every((f) => /\.(csv|tsv)$/i.test(f.name)),
    'Pilih satu ZIP, Excel, JSON, atau beberapa CSV dari laporan yang sama.',
  )
  const first = new Uint8Array(await files[0].arrayBuffer())
  const budget = { cells: 0 }
  if (ext === 'json') return { format: 'JSON' as const, text: decode(first) }
  if (ext === 'xlsx') return { format: 'XLSX' as const, tables: xlsx(first, budget) }
  if (ext === 'zip') {
    const entries = Object.entries(archive(first, false))
    check(
      entries.length && entries.length <= 24,
      'ZIP harus memuat 1–24 tabel CSV dari satu laporan Performa GSC.',
    )
    return { format: 'ZIP' as const, tables: entries.map(([name, data]) => readCsv(name, data, budget)) }
  }
  check(
    ext === 'csv' || ext === 'tsv',
    'Gunakan ZIP, CSV, atau Microsoft Excel (.xlsx) dari laporan Performa GSC. Snapshot .json Atlas juga didukung.',
  )
  const tables = [readCsv(files[0].name, first, budget)]
  for (const file of files.slice(1))
    tables.push(readCsv(file.name, new Uint8Array(await file.arrayBuffer()), budget))
  return { format: 'CSV' as const, tables }
}
