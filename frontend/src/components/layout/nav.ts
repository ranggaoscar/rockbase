import type { LucideIcon } from 'lucide-react'
import {
  Activity, BookOpenText, ClipboardCheck, Compass, Gauge, Globe2, Heart, KeyRound, Leaf, ListChecks,
  MonitorSmartphone, Network, Smartphone, PenLine, Radar, SendHorizontal, Settings, Sparkles, Sunrise, Target, Users, Wrench,
} from 'lucide-react'
import { PHONES_DESTINATION, PLACE_MATCH, PRIMARY_DESTINATIONS, TOOLS_DESTINATION, placeId, type PlaceId } from '@/lib/productNav'

/**
 * Four jobs, then tools. Legacy routes keep working; they are filed under the
 * job they belong to so deep links never break and the rail stays short.
 */
export type Availability = 'all' | 'local'
export interface NavLeaf { label: string; path: string; icon: LucideIcon; hint?: string; availability?: Availability; keywords?: string }
export interface NavPlace extends NavLeaf { id: PlaceId; verb: string; children?: NavLeaf[]; match: string[] }

export const isLocalMode = import.meta.env.VITE_ROCKBASE_MODE === 'local'

const primary = Object.fromEntries(PRIMARY_DESTINATIONS.map((item) => [item.id, item])) as Record<typeof PRIMARY_DESTINATIONS[number]['id'], typeof PRIMARY_DESTINATIONS[number]>

export const places: NavPlace[] = [
  { id: 'home', label: primary.home.label, verb: 'Start', path: primary.home.path, icon: Sunrise, match: [...PLACE_MATCH.home], hint: primary.home.job },
  {
    id: 'opportunities', label: primary.opportunities.label, verb: 'Discover', path: primary.opportunities.path, icon: Compass,
    match: [...PLACE_MATCH.opportunities], hint: primary.opportunities.job,
    keywords: 'seo gsc radar trends competitors crawl search console site',
    children: [
      { label: 'Search Atlas', path: '/atlas', icon: Radar, hint: '3D keyword map and Google AI', keywords: 'atlas geo gsc non-brand seo keywords competitors campaign' },
      { label: 'Search', path: '/seo', icon: Globe2, hint: 'Site health and Google', keywords: 'seo crawl scan gsc search console fixes pages' },
      { label: 'Topics', path: '/trends', icon: Radar, availability: 'local', hint: 'On this computer', keywords: 'radar trends topics rss ideas' },
      { label: 'Competitors', path: '/seo?tab=competitors', icon: Compass, hint: 'Public websites', keywords: 'competitors snapshots' },
    ],
  },
  {
    id: 'create', label: primary.create.label, verb: 'Write', path: primary.create.path, icon: PenLine,
    match: [...PLACE_MATCH.create], hint: primary.create.job, keywords: 'studio drafts content briefs articles captions writer',
    children: [
      { label: 'Drafts', path: '/studio', icon: BookOpenText },
      { label: 'Caption assistant', path: '/ai-writer', icon: Sparkles, hint: 'Optional' },
    ],
  },
  {
    id: 'publish', label: primary.publish.label, verb: 'Distribute', path: primary.publish.path, icon: SendHorizontal,
    match: [...PLACE_MATCH.publish], hint: primary.publish.job, keywords: 'compose post campaign queue activity social',
    children: [
      { label: 'Status', path: '/publish', icon: Compass },
      { label: 'New post', path: '/compose', icon: SendHorizontal },
      { label: 'Queue', path: '/queue', icon: ListChecks },
      { label: 'Activity', path: '/activity', icon: Activity },
      { label: 'Campaigns', path: '/campaigns', icon: Target, hint: 'Advanced' },
    ],
  },
]

/** Local Mode only: phones plugged into this PC and the social accounts on them. */
export const phonesPlace: NavPlace = {
  id: 'phones', label: PHONES_DESTINATION.label, verb: 'Devices', path: PHONES_DESTINATION.path, icon: Smartphone,
  match: [...PLACE_MATCH.phones], hint: PHONES_DESTINATION.job, availability: 'local',
  keywords: 'hp phone android instagram scan akun mirror usb device',
}

export const toolsPlace: NavPlace = {
  id: 'tools', label: TOOLS_DESTINATION.label, verb: 'Connect', path: TOOLS_DESTINATION.path, icon: Wrench,
  match: [...PLACE_MATCH.tools], hint: TOOLS_DESTINATION.job, keywords: 'setup results analytics accounts settings google',
  children: [
    { label: 'Results', path: '/results', icon: Gauge, keywords: 'analytics measure performance' },
    { label: 'Connections', path: '/setup', icon: Wrench },
    { label: 'Google', path: '/setup/google', icon: KeyRound, availability: 'local', keywords: 'gsc search console connect oauth' },
    { label: 'Accounts', path: '/accounts', icon: Users },
    { label: 'Sessions', path: '/farm', icon: MonitorSmartphone, keywords: 'farm view session control recovery' },
    { label: 'Proxies', path: '/proxies', icon: Network },
    { label: 'Warming', path: '/warming', icon: Leaf },
    { label: 'Engagement', path: '/engagement', icon: Heart },
    { label: 'Ops tools', path: '/validation', icon: ClipboardCheck, keywords: 'operational validation tools' },
    { label: 'Settings', path: '/settings', icon: Settings },
  ],
}

/** @deprecated Use toolsPlace. Kept so older imports still resolve to the same place. */
export const setupPlace = toolsPlace

export const allPlaces = [...places, ...(isLocalMode ? [phonesPlace] : []), toolsPlace]

export function placeFor(pathname: string): NavPlace | undefined {
  return allPlaces.find((place) => place.id === placeId(pathname))
}

export function leafActive(path: string, pathname: string) {
  const [route] = path.split('?')
  if (route === '/') return pathname === '/'
  return pathname === route || pathname.startsWith(`${route}/`)
}
