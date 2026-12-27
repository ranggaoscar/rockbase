import { buildSync } from 'esbuild'
import { zipSync, strToU8 } from 'fflate'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

const root = fileURLToPath(new URL('../', import.meta.url))
const out = resolve(root, 'build/portable')
const read = (name) => readFileSync(resolve(root, name), 'utf8')
const version = '1.0.0'
const bundle = buildSync({
  absWorkingDir: root,
  entryPoints: ['src/portable/App.tsx'],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  target: ['es2020'],
  minify: true,
  outfile: 'portable.js',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'inline',
})
const css = bundle.outputFiles.find((f) => f.path.endsWith('.css')).text
const js = bundle.outputFiles.find((f) => f.path.endsWith('.js')).text.replace(/<\/script/gi, '<\\/script')
const font = readFileSync(
  resolve(
    root,
    'node_modules/@fontsource-variable/bricolage-grotesque/files/bricolage-grotesque-latin-wght-normal.woff2',
  ),
).toString('base64')
const licenses = [
  '../LICENSE',
  ...[
    'react',
    'react-dom',
    'scheduler',
    'lucide-react',
    'papaparse',
    'fflate',
    '@fontsource-variable/bricolage-grotesque',
  ].map((dep) => 'node_modules/' + dep + '/LICENSE'),
]
  .map((name) => name + '\n' + read(name))
  .join('\n\n')
const script =
  js +
  '\ndocument.getElementById("close-licenses").addEventListener("click",()=>document.getElementById("licenses").close());'
const digest = createHash('sha256').update(script.replace(/\r\n?/g, '\n')).digest('base64')
const html = `<!doctype html>
<html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${digest}'; style-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'">
<meta name="referrer" content="no-referrer"><title>RockBase Portable · Search Atlas</title>
<style>@font-face{font-family:AtlasDisplay;font-style:normal;font-weight:200 800;font-display:swap;src:url(data:font/woff2;base64,${font}) format("woff2")}${css}</style>
</head><body><div id="root"><p>Buka file HTML ini dari folder perangkat Anda dengan browser modern yang mengizinkan JavaScript.</p></div>
<dialog id="licenses" aria-label="Lisensi"><div class="ps-row"><h2>Lisensi</h2><button class="ps-btn" id="close-licenses">Tutup</button></div><pre>${licenses.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</pre></dialog>
<script>${script}</script></body></html>`
const csv =
  '\uFEFF' +
  JSON.parse(read('src/portable/example.json'))
    .map((row) => row.join(','))
    .join('\r\n')
const info = `ROCKBASE PORTABLE ${version} · SEARCH ATLAS

1. Ekstrak seluruh paket lalu buka RockBase-Portable.html di browser modern.
2. Di Google Search Console, buka Performa > Hasil penelusuran.
3. Aktifkan klik, tayangan, CTR dan posisi, lalu pilih Ekspor > CSV atau Excel.
4. Tarik file .zip yang diunduh dari Google, CSV, atau .xlsx ke halaman Portable.
5. Untuk memisahkan pencarian merek, isi Merek sendiri. Gunakan koma untuk memisahkan variasi nama.
6. Simpan snapshot JSON untuk melanjutkan nanti. Simpan secara privat karena berisi data pencarian.

Tidak perlu server, akun RockBase, koneksi internet atau instalasi.
File contoh-gsc.csv berisi data simulasi. File ZIP paket ini adalah distribusi aplikasi,
bukan ZIP data GSC. Untuk contoh, buka file CSV yang disertakan.

Lisensi aplikasi dan pustaka tercantum dalam menu Lisensi.
`
const name = 'RockBase-Portable.html'
const files = { [name]: strToU8(html), 'contoh-gsc.csv': strToU8(csv), 'BACA-DULU.txt': strToU8(info) }
const zip = 'RockBase-Portable-' + version + '.zip'
const archive = zipSync(files, { level: 9, mtime: new Date(2020, 0, 1) })
mkdirSync(out, { recursive: true })
for (const [n, data] of Object.entries({ ...files, [zip]: archive })) {
  writeFileSync(resolve(out, n), data)
  console.log(n, data.byteLength + ' bytes')
}
console.log('Output:', out)
