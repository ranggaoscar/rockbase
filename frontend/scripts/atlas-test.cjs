const ts = require('typescript')
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
function load(file) {
  const exports = {}
  const src = fs.readFileSync(path.join(__dirname, '../src/components/atlas', file + '.ts'), 'utf8')
  new Function(
    'exports',
    'require',
    ts.transpileModule(src, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
  )(exports, () => model)
  return exports
}
const model = load('model')
const { parseSnapshot } = load('snapshot')
const data = {
  version: 1,
  property: 'sc-domain:example.org',
  syncedAt: '2026-04-21',
  periods: {
    current: { startDate: '2026-04-12', endDate: '2026-04-18' },
    previous: { startDate: '2026-04-05', endDate: '2026-04-11' },
  },
  limited: false,
  total: null,
  queries: [
    'shop',
    'SHOP shoes',
    'workshop',
    'bravo shoes',
    'upload 123456',
    'misc',
    'harga meja',
    'apa itu meja',
  ].map((query) => ({ query, impressions: 25, clicks: 0, position: 3, previous: null })),
  atlas: {
    syncedAt: '2026-04-21',
    limited: [],
    devices: [],
    countries: [],
    pages: [],
    ai: {
      total: null,
      pages: [{ keys: ['https://example.org/blog/item'], clicks: 1, impressions: 10 }],
      previous: [],
    },
  },
}
const s = parseSnapshot(JSON.stringify(data))
const rows = model.makePoints(s, false, ['shop'], ['bravo'], ['misc'])
assert.deepEqual(
  rows.map((r) => r.kind),
  ['Brand', 'Brand', 'Non-brand', 'Brand lain', 'Tinjau', 'Tinjau', 'Non-brand', 'Non-brand'],
)
assert.deepEqual(
  rows.slice(-2).map((r) => r.g),
  [0, 2],
)
assert(rows.every((r) => r.delta === null))
assert(model.makePoints(s, false, [], [], []).every((r) => r.kind === 'Tinjau'))
const [ai] = model.makePoints(s, true, [], [], [])
assert.equal(ai.k, 'https://example.org/blog/item')
assert.equal(ai.g, 2)
assert.equal(ai.p, undefined)
assert.equal(ai.delta, null)
assert(!model.link('javascript:alert(1)'))
assert(!model.link('https://u:password@example.org/'))
assert.equal(
  model.csv([['=1+1', '   @cmd', 'ok', 'a"b', null, -7]]),
  '\uFEFF"\'=1+1","\'   @cmd","ok","a""b","","-7"',
)
assert.throws(() => parseSnapshot(JSON.stringify({ ...data, queries: [...data.queries, data.queries[0]] })))
assert.throws(() => parseSnapshot(JSON.stringify({ ...data, property: 'sc-domain:wrong.com' })))
assert.throws(() =>
  parseSnapshot(
    JSON.stringify({ ...data, queries: [{ query: 'term', impressions: -1, clicks: 1, position: 1 }] }),
  ),
)
assert.throws(() =>
  parseSnapshot(
    JSON.stringify({ ...data, periods: { current: data.periods.current, previous: data.periods.current } }),
  ),
)
assert.throws(() => parseSnapshot(JSON.stringify({ ...data, references: [{ url: 'javascript:alert(1)' }] })))
const competitor = { name: 'Store', id: 1 }
const page = {
  url: 'https://example.org/store',
  title: 'Harga',
  headings: [{ text: 'meja' }],
  successful_html: true,
}
assert.equal(model.evidence({ competitor, scan: { status: 'failed' }, pages: [page], findings: [] }).length, 0)
const evidence = model.evidence({
  competitor,
  scan: { id: 1, status: 'completed' },
  pages: [page, { ...page, successful_html: false }],
  findings: [],
})
assert.equal(evidence.length, 1)
assert(model.topic(evidence[0], 'harga meja'))
assert(model.topic(evidence[0], 'apa itu meja'))
assert(!model.topic(evidence[0], 'apa itu'))
assert(!model.topic(evidence[0], 'harga meja gratis'))
console.log('Atlas: segmentation, AI scope, import validation, export and competitor matching passed')
