import { Link } from 'react-router-dom'
import { ArrowRight, Globe2, PenLine, Radar, Users } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Notice, PageHeader } from '@/components/growth/grammar'
import { isLocalMode } from '@/components/layout/nav'
import { useWorkContext } from '@/lib/brandRegistry'
import { lensHref } from '@/lib/productNav'

/**
 * The front door for evidence. Search, topics and competitors stay on their
 * existing screens; this page only explains which one to open, and that none
 * of them is required before writing.
 */
export default function Opportunities() {
  const ctx = useWorkContext()
  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow={`Discover · ${ctx.label}`}
        title="Opportunities"
        lede="Search health, topic signals and public competitor pages live here. You do not need Google, a finished crawl, or a social account to look — or to write anyway."
        actions={<Button asChild><Link to="/studio?new=1"><PenLine />Write instead</Link></Button>}
      />
      {ctx.registry.status === 'error' && (
        <Notice tone="error" action={<Button size="sm" variant="outline" onClick={ctx.registry.retry}>Retry brand list</Button>}>
          The brand list didn’t load, so results can’t be scoped yet. Writing still works. {ctx.registry.message}
        </Notice>
      )}
      {!ctx.brandKey && ctx.registry.status === 'ready' && (
        <p className="text-sm text-muted-foreground">No single brand is selected. Pick one above if you want signals kept apart. Whole-workspace view does not mix one brand’s findings into another’s name.</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Lens
          icon={Radar}
          title="Search Atlas"
          body="Map non-brand keywords in 3D, compare two periods, inspect Google AI pages and shortlist opportunities for a campaign."
          to={lensHref('atlas')}
          cta="Open Search Atlas"
        />
        <Lens
          icon={Globe2}
          title="Search"
          body="Fixes from a crawl you already ran, and Google performance if a report is cached. Neither is required to open this."
          to={lensHref('search')}
          cta="Open Search"
        />
        <Lens
          icon={Radar}
          title="Topics"
          body={isLocalMode
            ? 'Ideas and observed signals for this brand. Refreshing a feed is a separate button — opening this does not fetch anything.'
            : 'Topic signals stay on the computer that owns the data. This server does not run them. Search and writing still work.'}
          to={lensHref('topics')}
          cta={isLocalMode ? 'Open Topics' : 'Why Topics is off'}
        />
        <Lens
          icon={Users}
          title="Competitors"
          body="Public pages you choose to compare. Nothing is scanned until you start a scan. Missing pages are not treated as deleted."
          to={lensHref('competitors')}
          cta="Open Competitors"
        />
      </div>
      <p className="text-xs text-muted-foreground">Google setup, accounts and measured results sit in Tools. They are optional for this page.</p>
    </div>
  )
}

function Lens({ icon: Icon, title, body, to, cta }: { icon: typeof Globe2; title: string; body: string; to: string; cta: string }) {
  return (
    <article className="panel flex h-full flex-col rounded-2xl p-5">
      <Icon className="h-4 w-4 text-patina" />
      <h2 className="font-display mt-4 text-xl font-semibold">{title}</h2>
      <p className="mt-2 flex-1 text-sm leading-relaxed text-muted-foreground">{body}</p>
      <Button variant="outline" size="sm" className="mt-5 w-fit" asChild><Link to={to}>{cta}<ArrowRight /></Link></Button>
    </article>
  )
}
