/** Turn engine and transport failures into a next step. Does not invent a successful result. */
export interface Recovery {
  title: string
  detail: string
  action?: { label: string; to: string }
  technical?: string
}

const WRITE = { label: 'Write a draft', to: '/studio?new=1' }

export function explainFailure(raw: unknown): Recovery {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim()
  const lower = text.toLowerCase()
  const technical = text ? text.slice(0, 500) : undefined
  const done = (recovery: Omit<Recovery, 'technical'>): Recovery => ({ ...recovery, technical })

  if (!text) {
    return { title: 'That didn’t finish', detail: 'Nothing was published or deleted. Try again before repeating it.' }
  }
  if (lower.includes('trend_local_only') || lower.includes('radar is available in local mode only')) {
    return done({
      title: 'Topic signals stay on this computer',
      detail: 'They are off in Server mode so private search history is not sent there. Writing and publishing are unchanged.',
      action: WRITE,
    })
  }
  if (lower.includes('trend_local_owner_required') || lower.includes('requires the local owner session')) {
    return done({
      title: 'Topics need the local owner session',
      detail: 'Use the local owner on this computer, or keep writing. No topic data was changed.',
      action: WRITE,
    })
  }
  if (lower.includes('setup_seo') || lower.includes('seo worker') || lower.includes('seo workspace could not')) {
    return done({
      title: 'Site scanning isn’t running',
      detail: 'Websites could not be read. You can still write. Start the SEO worker only if you need a scan, then retry. No crawl was started.',
      action: WRITE,
    })
  }
  if (lower.includes('brand registry') || lower.includes('registry unavailable')) {
    return done({
      title: 'The brand list didn’t load',
      detail: 'Retry the list. You can still start a draft; if the workspace cannot be confirmed, it stays in this browser until you move it.',
      action: WRITE,
    })
  }
  if (/search console|gsc_|\/gsc\b|google/.test(lower) && /not connected|disconnected|unavailable|could not|failed|401|403|not enabled/.test(lower)) {
    return done({
      title: 'Google isn’t available for this step',
      detail: 'That does not block writing, and it is not a search result of zero. Connect Google only when you want a report.',
      action: WRITE,
    })
  }
  if (lower.includes('econnrefused') || lower.includes('network error') || lower.includes('failed to fetch') || lower.includes('timeout') || lower.includes('econnreset')) {
    return done({
      title: 'RockBase couldn’t reach its own services',
      detail: 'Nothing was published. Retry after the app is reachable. Don’t submit the same post again until status is visible.',
      action: { label: 'Check publish status', to: '/publish' },
    })
  }
  if (lower.includes('queue') && (lower.includes('unavailable') || lower.includes('503'))) {
    return done({
      title: 'The queue couldn’t be read',
      detail: 'This is not an empty queue. Don’t post again until the current status loads.',
      action: { label: 'Open the queue', to: '/queue' },
    })
  }
  if (text.length <= 240 && !/[A-Z][A-Z0-9_]{3,}|ECONN|SETUP_|\/modules\/|status code \d{3}/.test(text)) {
    return { title: 'That step didn’t finish', detail: text, technical }
  }
  return done({
    title: 'That step didn’t finish',
    detail: 'Nothing was published or deleted. Retry once. The technical detail is for recovery, not a measured result.',
  })
}
