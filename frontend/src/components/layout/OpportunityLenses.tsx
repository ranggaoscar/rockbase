import { Link, useLocation } from 'react-router-dom'
import { activeLens, lensHref, type OpportunityLens } from '@/lib/productNav'
import { isLocalMode } from './nav'
import { cn } from '@/lib/utils'

const LENSES: Array<{ id: OpportunityLens | 'overview'; label: string }> = [
  { id: 'overview', label: 'Overview' },
  { id: 'atlas', label: 'Search Atlas' },
  { id: 'search', label: 'Search' },
  { id: 'topics', label: 'Topics' },
  { id: 'competitors', label: 'Competitors' },
]

/** One switch for search, topics and competitors. Query-specific, so two /seo links do not both look selected. */
export default function OpportunityLenses() {
  const { pathname, search } = useLocation()
  const current = pathname === '/opportunities' ? 'overview' : activeLens(pathname, search)
  return (
    <nav aria-label="Opportunity views" className="scrollbar-none -mx-4 mb-6 flex gap-1 overflow-x-auto border-b border-border px-4 sm:mx-0 sm:px-0">
      {LENSES.map((lens) => {
        const on = current === lens.id
        const localOnly = lens.id === 'topics' && !isLocalMode
        return (
          <Link
            key={lens.id}
            to={on ? `${pathname}${search}` : lensHref(lens.id, search)}
            aria-current={on ? 'page' : undefined}
            className={cn('shrink-0 border-b-2 px-3 py-2.5 text-sm transition-colors', on ? 'border-patina text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}
          >
            {lens.label}
            {localOnly && <span className="ml-1.5 text-[10px] text-muted-foreground">This computer</span>}
          </Link>
        )
      })}
    </nav>
  )
}
