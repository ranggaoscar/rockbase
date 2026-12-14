import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { ArrowRight, FileText, Loader2, PenLine, Radar, SendHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { GradeTag, Notice, SectionTitle, SourcePill, ago, type SourceStatus } from '@/components/growth/grammar'
import { useWorkContext } from '@/lib/brandRegistry'
import { isLocalMode } from '@/components/layout/nav'
import type { IssueGroup, Scan, Website } from '@/components/seo/api'
import { gscApi } from '@/components/seo/gscApi'
import { trendsApi } from '@/components/trends/api'
import api from '@/lib/api'
import { studioApi, type StudioDraftSummary } from '@/lib/drafts'
import { competitorItems, destination, fixItems, freshness, operationItems, radarItems, rankWorkItems, searchItems, studioItems, type GrowthBlockers, type WorkItem, type WorkScope } from '@/lib/workQueue'
import { competitorApi } from '@/lib/competitors'
import { useAppStore } from '@/store/useAppStore'
import { cn } from '@/lib/utils'
import type { StoneLayer } from '@/components/growth/StoneMonolith'
import PhoneDock from '@/components/farm/PhoneDock'

const StoneMonolith = lazy(() => import('@/components/growth/StoneMonolith'))
interface SourceRead { name: string; status: SourceStatus; detail: string }
interface Snapshot { key: string; items: WorkItem[]; sources: SourceRead[]; drafts: StudioDraftSummary[]; checkedAt: number }

export default function Today() {
  const ctx = useWorkContext()
  const navigate = useNavigate()
  const setContext = useAppStore(s => s.setContext)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [nonce, setNonce] = useState(0)
  const [activeStage, setActiveStage] = useState<number | null>(null)
  const scopeKey = JSON.stringify([ctx.workspaceId, ctx.brandKey, nonce])
  const ready = ctx.registry.status === 'ready' && !!ctx.workspaceId
  // Old results must not paint under a new workspace/brand, even before effect cleanup.
  const current = snapshot?.key === scopeKey ? snapshot : null
  const queue = useMemo(() => rankWorkItems(current?.items || [], 5), [current])
  const brandsKey = JSON.stringify(ctx.workspace?.brands || [])

  useEffect(() => {
    if (!ready) return
    const controller = new AbortController(), signal = controller.signal
    const workspaceId = ctx.workspaceId, brands = ctx.workspace!.brands
    const scopes: WorkScope[] = (ctx.brandKey ? brands.filter(b => b.key === ctx.brandKey) : brands).map(b => ({ workspaceId, brandKey: b.key, brandName: b.name }))
    if (!ctx.brandKey) scopes.push({ workspaceId, brandKey: '', brandName: 'Unassigned · workspace' })
    const now = Date.now(), items: WorkItem[] = [], sources: SourceRead[] = []
    let drafts: StudioDraftSummary[] = []
    const query = { workspace_id: workspaceId }
    const read = async (name: string, fn: () => Promise<void>) => {
      try { await fn() } catch { sources.push({ name, status: 'error', detail: 'Could not read this source. Nothing was inferred, and it is not zero.' }) }
    }
    void Promise.all([
      read('SEO / GSC', async () => {
        const { data: raw } = await api.get<Website[]>('/seo/websites', { params: query, signal })
        const sites = raw.map(s => ({ ...s, id: String(s.id) })).filter(s => (!s.workspace_id || s.workspace_id === workspaceId) && (!ctx.brandKey || s.brand_key === ctx.brandKey))
        if (!sites.length) sources.push({ name: 'SEO', status: 'empty', detail: 'No website in scope; no problems inferred.' })
        for (const website of sites) {
          if (signal.aborted) return
          const scope = scopes.find(s => s.brandKey === (website.brand_key || ''))
          if (!scope) continue
          const siteScope = { ...scope, websiteId: website.id }
          await read(`${scope.brandName} / crawl`, async () => {
            const { data: scans } = await api.get<Scan[]>(`/seo/websites/${encodeURIComponent(website.id)}/scans`, { params: query, signal })
            const scan = [...scans].filter(s => s.status === 'completed').sort((a,b) => (b.finished_at || '').localeCompare(a.finished_at || ''))[0]
            if (!scan) { sources.push({ name: `${scope.brandName} / crawl`, status: 'empty', detail: 'No completed crawl. Nothing started automatically.' }); return }
            const { data } = await api.get<{groups: IssueGroup[]}>(`/seo/scans/${encodeURIComponent(scan.id)}/issue-groups`, { params: query, signal })
            const found = fixItems(data.groups, { ...siteScope, scanId: String(scan.id) }, scan.finished_at || scan.started_at || null, now)
            items.push(...found)
            sources.push({ name: `${scope.brandName} / crawl`, status: freshness(scan.finished_at || scan.started_at, 30, now) !== 'current' ? 'stale' : 'ok', detail: `${found.length} cached findings · ${scan.finished_at || 'date unknown'}` })
          })
          if (isLocalMode) await read(`${scope.brandName} / GSC`, async () => {
            const { data: report } = await gscApi.report(workspaceId, website.id, 28)
            if (signal.aborted) return
            const found = report ? searchItems(report, siteScope, now) : []
            items.push(...found)
            sources.push({ name: `${scope.brandName} / GSC`, status: !report ? 'empty' : found.some(i => i.freshness !== 'current') ? 'stale' : 'ok', detail: report ? `Cached report · ${report.syncedAt}. No Google sync.` : 'No cached report; no search-growth claim.' })
          })
        }
      }),
      read('Radar', async () => {
        if (!isLocalMode) { sources.push({ name: 'Radar / GSC', status: 'mode', detail: 'Private cached signals are Local Mode only.' }); return }
        for (const scope of scopes.filter(s => s.brandKey)) {
          if (signal.aborted) return
          await read(`${scope.brandName} / Radar`, async () => {
            const { data } = await trendsApi.radar(workspaceId, scope.brandKey, signal)
            const found = radarItems(data, scope, now)
            items.push(...found)
            sources.push({ name: `${scope.brandName} / Radar`, status: !found.length ? 'empty' : found.some(i => i.freshness !== 'current') ? 'stale' : 'ok', detail: `${found.length} cached candidates; ideas are not measured demand.` })
          })
        }
      }),
      read('Studio', async () => {
        const { data } = await studioApi.list(workspaceId, signal)
        drafts = data.drafts.filter(d => d.workspaceId === workspaceId && d.status !== 'archived' && (!ctx.brandKey || d.brandKey === ctx.brandKey))
        for (const scope of scopes) items.push(...studioItems(drafts, scope, now))
        sources.push({ name: 'Studio', status: 'ok', detail: 'Server-side statuses & distribution references. Latest 200 drafts; browser-only notes excluded.' })
      }),
      read('Competitors', async () => {
        const {data: competitors} = await competitorApi.list(workspaceId, ctx.brandKey, signal)
        for (const competitor of competitors) {
          if (signal.aborted) return
          const scope = scopes.find(s => s.brandKey === competitor.brand_key)
          if (!scope || competitor.workspace_id !== workspaceId) continue
          await read(`${scope.brandName} / competitor`, async () => {
            const {data} = await competitorApi.findings(workspaceId, competitor.id, undefined, signal)
            const found = competitorItems(data, scope, now); items.push(...found)
            sources.push({name:`${scope.brandName} / ${competitor.name}`,status:!data.scan?'empty':found.some(i=>i.freshness!=='current')?'stale':'ok',detail:`${found.length} actionable snapshot findings; no crawl started.`})
          })
        }
        if (!competitors.length) sources.push({name:'Competitors',status:'empty',detail:'No registered competitor in scope. No external request or claim.'})
      }),
      read('Social blockers', async () => {
        const { data } = await api.get<GrowthBlockers>('/activity/growth-blockers', { params: query, signal })
        for (const scope of scopes) items.push(...operationItems(data, scope, brands.map(b => b.key), now))
        sources.push({ name: 'Social blockers', status: 'ok', detail: `Workspace database state only; no Redis/session probe.${data.truncated?.accounts || data.truncated?.posts ? ' Bounded results: more rows may exist.' : ''}` })
      }),
    ]).then(() => { if (!signal.aborted) setSnapshot({ key: scopeKey, items, sources, drafts, checkedAt: now }) })
    return () => controller.abort()
  }, [ready, scopeKey, brandsKey])

  function follow(item: WorkItem) { setContext({ workspaceId: item.scope.workspaceId, brandKey: item.scope.brandKey, websiteId: item.scope.websiteId || '' }) }
  const loading = !current && ready
  const layers: StoneLayer[] = [
    { key: 'opportunities', label: 'Opportunities', tone: '--signal', value: current ? current.items.filter(i => ['radar', 'fix', 'search', 'competitor'].includes(i.kind)).length : null, detail: 'Cached signals, not a growth score' },
    { key: 'search', label: 'Search', tone: '--patina', value: current ? current.items.filter(i => i.kind === 'fix' || i.kind === 'search').length : null, detail: 'Crawl and Search Console, if present' },
    { key: 'create', label: 'Drafts', tone: '--chalk', value: current?.drafts.length ?? null, detail: 'Drafts, not publications' },
    { key: 'publish', label: 'Publish', tone: '--ember', value: current ? current.items.filter(i => i.kind === 'operations').length : null, detail: 'Blockers, not publishing volume' },
    { key: 'results', label: 'Results', tone: '--ochre', value: null, detail: 'No combined growth score' },
  ]
  const jobs = [
    { id: 'write', to: '/studio?new=1', icon: PenLine, title: 'Write a draft', body: 'No Google, crawl, or social account needed.', cta: 'Start writing' },
    { id: 'find', to: '/opportunities', icon: Radar, title: 'Find an opportunity', body: 'Search, topics and competitors in one place.', cta: 'Open opportunities' },
    { id: 'publish', to: '/publish', icon: SendHorizontal, title: 'Publish or check the queue', body: 'Optional. Social accounts are not required to use RockBase.', cta: 'Open publish' },
  ]
  return <div className="space-y-8">
    <section className="panel sheen grid gap-4 overflow-hidden rounded-[28px] px-5 py-5 sm:px-8 sm:py-6 lg:grid-cols-[minmax(0,1fr)_240px] lg:items-center">
      <div className="min-w-0">
        <p className="eyebrow">Home · {new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}</p>
        <h1 className="font-display mt-2 max-w-[18ch] text-3xl font-semibold leading-[1.08] sm:mt-3 sm:text-5xl sm:leading-[1.05]">What should we do for {ctx.registry.status === 'ready' ? ctx.label : 'this brand'}?</h1>
        <p className="mt-2 max-w-xl text-sm leading-relaxed text-muted-foreground sm:mt-3">Pick one job. Writing works before anything is connected. Nothing on this page starts a crawl, a Google sync, an AI call, or a post.</p>
      </div>
      <div className="hidden lg:block" aria-hidden><Suspense fallback={<div className="h-44" />}><StoneMonolith className="h-44" layers={layers} active={activeStage} onActive={setActiveStage} onSelect={i => navigate(['/opportunities', '/seo', '/studio?new=1', '/publish', '/results'][i])} /></Suspense></div>
    </section>

    {isLocalMode && <PhoneDock />}

    <section aria-label="Start a job" className="grid gap-3 lg:grid-cols-3">
      {jobs.map((job) => {
        const Icon = job.icon
        const primary = job.id === 'write'
        return (
          <Link key={job.id} to={job.to} data-job={job.id} className={cn('panel sheen flex min-h-11 min-w-0 flex-col rounded-2xl p-5 text-left transition-[border-color] hover:border-[hsl(var(--line-strong))]', primary && 'border-patina/40')}>
            <Icon className={cn('h-4 w-4', primary ? 'text-patina' : 'text-muted-foreground')} />
            <span className="font-display mt-4 text-xl font-semibold">{job.title}</span>
            <span className="mt-2 flex-1 text-sm leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{job.body}</span>
            <span className="mt-4 inline-flex items-center gap-1 text-sm text-patina">{job.cta}<ArrowRight className="h-4 w-4" /></span>
          </Link>
        )
      })}
    </section>

    {ctx.registry.status === 'error' && <Notice tone="error" action={<Button size="sm" variant="outline" onClick={ctx.registry.retry}>Retry brand list</Button>}>The brand list didn’t load. You can still start a draft; if the workspace cannot be confirmed, it stays in this browser. {ctx.registry.message}</Notice>}

    <section aria-labelledby="continue" className="space-y-3">
      <SectionTitle id="continue" aside={<Link to="/studio">All drafts</Link>}>Continue</SectionTitle>
      {loading || ctx.registry.status === 'loading' ? <div className="panel p-5 text-sm text-muted-foreground" aria-busy><Loader2 className="mr-2 inline h-4 w-4 animate-spin" />Looking for drafts…</div>
        : !current?.drafts.length ? <p className="text-sm text-muted-foreground">No draft to continue for this brand. Start one above — it saves in RockBase and does not post.</p>
        : <ul className="panel divide-y divide-border overflow-hidden rounded-2xl">{current.drafts.slice(0, 3).map(d => {
          const scope = { workspaceId: ctx.workspaceId, brandKey: d.brandKey || '', brandName: ctx.workspace?.brands.find(b => b.key === d.brandKey)?.name || 'Unassigned' }
          return <li key={d.id}><Link className="row-hover flex min-h-11 items-start gap-3 p-4" to={destination(scope, `/studio/s/${encodeURIComponent(d.id)}`)} onClick={() => setContext({ workspaceId: scope.workspaceId, brandKey: scope.brandKey })}><FileText className="mt-0.5 h-4 w-4 shrink-0 text-patina" /><span className="min-w-0"><span className="block truncate text-sm font-medium">{d.title || 'Untitled draft'}</span><span className="text-xs text-muted-foreground">{scope.brandName}{d.status ? ` · ${d.status}` : ''} · opens the editor, does not post</span></span></Link></li>
        })}</ul>}
    </section>

    <section aria-labelledby="look" className="space-y-3">
      <SectionTitle id="look" aside={<button onClick={() => setNonce(n => n + 1)} className="inline-flex min-h-11 items-center gap-1">Re-read saved data</button>}>Worth a look</SectionTitle>
      <details className="text-xs leading-relaxed text-muted-foreground"><summary className="cursor-pointer">How these are ordered</summary><p className="mt-2">Saved evidence only. Severity, confidence, freshness and whether you can act on it. At most two per source. Opening a page does not complete the work, and a short list is not an all-clear.</p></details>
      {loading || ctx.registry.status === 'loading' ? <div className="panel p-5 text-sm text-muted-foreground" aria-busy>Reading saved evidence…</div>
        : !queue.length ? <div className="panel-quiet p-5"><p className="font-medium">Nothing saved to act on yet.</p><p className="mt-1 text-sm text-muted-foreground">That is not a growth result. Write now, or open Opportunities when you want to add a site, connect Google, or read topics.</p></div>
        : <ol className="panel divide-y divide-border overflow-hidden rounded-2xl">{queue.slice(0, 3).map((item) => <li key={item.id} className="p-4 sm:p-5" data-priority-id={item.id}>
          <div className="flex flex-wrap items-center gap-2 text-xs"><span className="font-semibold text-patina">{item.scope.brandName}</span><GradeTag grade={item.grade} /><span className="text-muted-foreground">{item.category}</span></div>
          <h2 className="mt-2 text-base font-medium leading-snug [overflow-wrap:anywhere]">{item.title}</h2>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{item.why}</p>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-[11px] text-muted-foreground">{item.source} · {item.freshness === 'current' ? 'current' : item.freshness === 'stale' ? 'older — verify first' : 'date unknown'}{item.observedAt ? <> · <time dateTime={item.observedAt}>{ago(item.observedAt)}</time></> : null}</p>
            <Button asChild size="sm"><Link to={item.primary.to} onClick={() => follow(item)}>{item.primary.label}<ArrowRight /></Link></Button>
          </div>
          <details className="mt-3 text-xs text-muted-foreground"><summary className="cursor-pointer">Evidence</summary><div className="mt-2 space-y-1">{item.evidence.map((line, i) => <p key={i} className="[overflow-wrap:anywhere]">{line}</p>)}{item.alsoIn && <p>{item.alsoIn}</p>}<p>Ordering only. Not predicted growth, reach, or a completed task.</p></div></details>
        </li>)}</ol>}
    </section>

    <details className="text-sm">
      <summary className="cursor-pointer text-muted-foreground">Where this came from</summary>
      <div className="panel mt-3 space-y-3 p-4">{current?.sources.map((s, i) => <div key={i} className="space-y-1"><SourcePill name={s.name} status={s.status} /><p className="text-xs leading-relaxed text-muted-foreground">{s.detail}</p></div>)}{!current && <p className="text-sm text-muted-foreground">No completed read yet.</p>}</div>
      <p className="mt-2 text-xs text-muted-foreground">{current ? `Read ${new Date(current.checkedAt).toLocaleTimeString()}. ` : ''}Missing data is not zero. Queue state is not reach, engagement, or conversion.</p>
    </details>
  </div>
}
