// Pure navigation and error-copy contracts. No UI, network, or fixtures.
const fs = require('node:fs')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const ts = require('typescript')
const path = require('node:path')

function load(rel) {
  const source = fs.readFileSync(path.join(__dirname, rel), 'utf8')
  const moduleContext = { exports: {}, URLSearchParams }
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, moduleContext)
  return moduleContext.exports
}

const nav = load('../src/lib/productNav.ts')
const errors = load('../src/lib/plainErrors.ts')
let n = 0
const check = (value, message) => { assert(value, message); n++ }

const labels = nav.PRIMARY_DESTINATIONS.map((item) => item.label)
check(JSON.stringify(labels) === JSON.stringify(['Home', 'Opportunities', 'Create', 'Publish']), 'primary destinations are the four jobs')
check(!labels.includes('Radar') && !labels.includes('Site & Search') && !labels.includes('Today'), 'engine names are not primary destinations')
check(nav.TOOLS_DESTINATION.label === 'Tools' && nav.TOOLS_DESTINATION.path === '/setup', 'tools stay out of the primary jobs')
check(nav.PHONES_DESTINATION.path === '/android-farm' && !labels.includes(nav.PHONES_DESTINATION.label), 'phones are a device place, not a fifth job')

const cases = [
  ['/atlas', 'opportunities'],
  ['/', 'home'],
  ['/opportunities', 'opportunities'],
  ['/seo', 'opportunities'],
  ['/seo/extra', 'opportunities'],
  ['/trends', 'opportunities'],
  ['/trends/x', 'opportunities'],
  ['/studio', 'create'],
  ['/studio/s/abc', 'create'],
  ['/ai-writer', 'create'],
  ['/publish', 'publish'],
  ['/compose', 'publish'],
  ['/campaigns', 'publish'],
  ['/queue', 'publish'],
  ['/activity', 'publish'],
  ['/results', 'tools'],
  ['/analytics', 'tools'],
  ['/setup', 'tools'],
  ['/setup/google', 'tools'],
  ['/accounts', 'tools'],
  ['/farm', 'tools'],
  ['/android-farm', 'phones'],
  ['/settings', 'tools'],
]
for (const [pathName, id] of cases) check(nav.placeId(pathName) === id, `${pathName} → ${id}`)

check(nav.activeLens('/opportunities', '') === null, 'overview has no lens')
check(nav.activeLens('/seo', '?tab=fixes') === 'search', 'search lens')
check(nav.activeLens('/seo', '?tab=search&q=stone') === 'search', 'google tab stays in search')
check(nav.activeLens('/seo', '?tab=competitors') === 'competitors', 'competitor tab')
check(nav.activeLens('/trends', '?focus=1') === 'topics', 'topics lens')
check(nav.activeLens('/trends', '?competitor=9') === 'competitors', 'focused competitor evidence')
check(nav.lensHref('search', '?workspace_id=ws&brand_key=a&tab=competitors&focus=1') === '/seo?workspace_id=ws&brand_key=a&tab=fixes', 'search switch drops competitor tab')
check(nav.lensHref('competitors', '?workspace_id=ws&tab=search') === '/seo?workspace_id=ws&tab=competitors', 'competitor switch')
check(nav.lensHref('topics', '?workspace_id=ws&tab=fixes&focus=9') === '/trends?workspace_id=ws', 'topics switch drops seo params')
check(nav.lensHref('overview', '?from=today&workspace_id=ws') === '/opportunities?workspace_id=ws&from=today', 'overview keeps identity')
check(nav.activeLens('/atlas') === 'atlas' && nav.lensHref('atlas', '?from=today&workspace_id=ws&site=2&q=private') === '/atlas?workspace_id=ws&from=today&site=2', 'Atlas keeps scoped identifiers only')

const worker = errors.explainFailure('SEO worker unavailable. Check the backend and run modules/seo/SETUP_SEO.bat')
check(worker.title === 'Site scanning isn’t running' && worker.action.to === '/studio?new=1' && !/SETUP_SEO/.test(worker.detail), 'seo worker becomes a recovery, not a bat path')
const local = errors.explainFailure('TREND_LOCAL_ONLY')
check(/this computer|Server mode/i.test(local.detail) && local.action.to === '/studio?new=1', 'local-only topics explain the mode')
const net = errors.explainFailure('connect ECONNREFUSED 127.0.0.1:6379')
check(net.title.includes('couldn’t reach') && net.action.to === '/publish' && !/6379/.test(net.detail), 'transport errors do not lead with Redis')
const human = errors.explainFailure('A scan is already active')
check(human.detail === 'A scan is already active', 'plain sentences stay intact')
check(!/zero/.test(worker.detail), 'a failure is not reported as zero')

console.log(`product-nav-test: ${n} assertions passed`)
