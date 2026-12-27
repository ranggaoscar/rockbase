/**
 * Task navigation for RockBase. Engines stay on their existing routes;
 * the shell files them under one job so a first visit is not a map of crawlers.
 */
export const PRIMARY_DESTINATIONS = [
  { id: 'home', label: 'Home', path: '/', job: 'See what to do for this brand' },
  { id: 'opportunities', label: 'Opportunities', path: '/opportunities', job: 'Find something worth acting on' },
  { id: 'create', label: 'Create', path: '/studio', job: 'Write or continue a draft' },
  { id: 'publish', label: 'Publish', path: '/publish', job: 'Post, or check what is queued' },
] as const

export const TOOLS_DESTINATION = { id: 'tools', label: 'Tools', path: '/setup', job: 'Connections, results and operations' } as const

/** Local Mode device place: plugged-in phones and the social accounts living on them. Not a job. */
export const PHONES_DESTINATION = { id: 'phones', label: 'Phones & Accounts', path: '/android-farm', job: 'Colok HP, scan dan hubungkan akun' } as const

export type PlaceId = typeof PRIMARY_DESTINATIONS[number]['id'] | typeof TOOLS_DESTINATION.id | typeof PHONES_DESTINATION.id

export const PLACE_MATCH: Record<PlaceId, readonly string[]> = {
  home: ['/'],
  opportunities: ['/opportunities', '/trends', '/seo', '/atlas'],
  create: ['/studio', '/ai-writer'],
  publish: ['/publish', '/compose', '/campaigns', '/queue', '/activity'],
  phones: ['/android-farm'],
  tools: ['/setup', '/results', '/analytics', '/accounts', '/farm', '/proxies', '/warming', '/engagement', '/validation', '/settings'],
}

const ORDER: PlaceId[] = ['opportunities', 'create', 'publish', 'phones', 'tools']

export function placeId(pathname: string): PlaceId {
  if (pathname === '/' || pathname === '') return 'home'
  return ORDER.find((id) => PLACE_MATCH[id].some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) ?? 'tools'
}

export type OpportunityLens = 'atlas' | 'search' | 'topics' | 'competitors'

/** Which evidence view is open. Overview (`/opportunities`) has no lens. */
export function activeLens(pathname: string, search = ''): OpportunityLens | null {
  if (pathname === '/atlas') return 'atlas'
  if (placeId(pathname) !== 'opportunities' || pathname === '/opportunities' || pathname.startsWith('/opportunities/')) return null
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
  if (pathname === '/trends' || pathname.startsWith('/trends/')) return params.has('competitor') ? 'competitors' : 'topics'
  if (params.get('tab') === 'competitors' || params.has('competitor')) return 'competitors'
  return 'search'
}

const KEPT_ON_SWITCH = ['workspace_id', 'brand_key', 'from', 'site'] as const

/** Switch lenses without carrying another engine's tab, focus or query. */
export function lensHref(lens: OpportunityLens | 'overview', currentSearch = ''): string {
  const current = new URLSearchParams(currentSearch.startsWith('?') ? currentSearch.slice(1) : currentSearch)
  const keep = new URLSearchParams()
  for (const key of KEPT_ON_SWITCH) {
    const value = current.get(key)
    if (value) keep.set(key, value)
  }
  if (lens === 'atlas') return '/atlas' + (keep.size ? '?' + keep.toString() : '')
  if (lens === 'overview') {
    const q = keep.toString()
    return q ? `/opportunities?${q}` : '/opportunities'
  }
  if (lens === 'topics') {
    const q = keep.toString()
    return q ? `/trends?${q}` : '/trends'
  }
  keep.set('tab', lens === 'competitors' ? 'competitors' : 'fixes')
  return `/seo?${keep.toString()}`
}
