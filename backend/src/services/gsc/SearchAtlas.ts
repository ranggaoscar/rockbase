import type { GscPeriod } from './types';
import { GscError } from './GoogleDesktopOAuth';

export type AtlasMetric = { keys: string[]; impressions: number; clicks: number };
export interface AtlasDetail {
  pages: AtlasMetric[];
  devices: AtlasMetric[];
  countries: AtlasMetric[];
  ai: null | { pages: AtlasMetric[]; previous: AtlasMetric[]; total: AtlasMetric | null };
  limited: string[];
  syncedAt: string;
}

type Query = (body: Record<string, unknown>) => Promise<unknown>;

// One bounded request per dimension. AI rows have no query or position.
export async function fetchAtlas(query: Query, current: GscPeriod, previous: GscPeriod): Promise<AtlasDetail> {
  const limited: string[] = [];
  const read = async (name: string, dates: GscPeriod, dimensions: string[], ai = false) => {
    const rowLimit = dimensions.length ? 5000 : 1;
    const response = await query({
      ...dates,
      type: 'web',
      dataState: 'final',
      dimensions,
      rowLimit,
      ...(ai ? { scope: 'generativeAi' } : {}),
    });
    const invalid = () => new GscError('GSC_RESPONSE_INVALID', 'Google returned an invalid Atlas report.');
    if (!response || typeof response !== 'object' || Array.isArray(response)) throw invalid();
    const rows = 'rows' in response ? response.rows : [];
    if (!Array.isArray(rows) || rows.length > rowLimit) throw invalid();
    if (dimensions.length && rows.length === rowLimit) limited.push(name);
    return rows.map((row): AtlasMetric => {
      const keys = row?.keys ?? [];
      if (
        !Array.isArray(keys) ||
        keys.length !== dimensions.length ||
        keys.some((k) => typeof k !== 'string' || !k) ||
        !Number.isFinite(row?.clicks) ||
        !Number.isFinite(row?.impressions) ||
        row.clicks < 0 ||
        row.impressions < 0 ||
        (ai && row.position != null)
      )
        throw invalid();
      return { keys, clicks: row.clicks, impressions: row.impressions };
    });
  };
  const pages = await read('query/page', current, ['query', 'page']);
  const devices = await read('query/device', current, ['query', 'device']);
  const countries = await read('query/country', current, ['query', 'country']);
  let ai: AtlasDetail['ai'] = null;
  try {
    const total = await read('AI total', current, [], true);
    const currentPages = await read('AI pages', current, ['page'], true);
    const priorPages = await read('AI previous', previous, ['page'], true);
    ai = { total: total[0] ?? null, pages: currentPages, previous: priorPages };
  } catch (error) {
    // Unsupported scope must never turn Web results into AI evidence.
    if (!(error instanceof GscError) || !['GSC_API_FAILED', 'GSC_RESPONSE_INVALID'].includes(error.code))
      throw error;
  }
  return { pages, devices, countries, ai, limited, syncedAt: new Date().toISOString() };
}
