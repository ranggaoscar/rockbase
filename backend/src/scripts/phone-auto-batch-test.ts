/** Planner contract test: eligibility, catalog parsing and per-phone content assignment. No DB, no phone. */
import assert from 'assert/strict';
import {
  AccountFacts, assignContent, autoBatchKey, contentOffset, dayKeyWib, eligibleAccounts, ineligibleReason,
  parseCatalog,
} from '../services/PhoneAutoBatchService';

const DAY = new Date('2026-12-17T17:00:00.000Z'); // 18 Dec 00:00 WIB
const now = new Date('2026-12-18T02:00:00.000Z'); // 09:00 WIB
const dayStart = DAY;

function facts(over: Partial<AccountFacts> = {}): AccountFacts {
  return {
    accountId: 'acc-1', username: 'slab_one', platform: 'Instagram', androidUserId: 0, deviceId: 'dev-1', deviceName: 'HP-1',
    deviceEnabled: true, deviceStatus: 'READY', androidHealth: 'HEALTHY', hasInventory: true, missingSince: null,
    jobsToday: 0, jobs: [], ...over,
  };
}

const caption = 'Amber Grey.\nGelombang urat cokelat tua di atas dasar abu krem.\n\n#AmberGrey #Marmer #BatuAlam';
const catalog = JSON.stringify({ entries: [
  { material: 'amber-grey', media: '/uploads/rb-v-amber-grey-20261218.mp4', caption },
  { material: 'ash-black', media: '/uploads/rb-v-ash-black-20261218.mp4', caption },
  { material: 'monet-grey', media: '/uploads/rb-v-monet-grey-20261218.mp4', caption },
  { material: 'photo-only', media: '/uploads/rb-amber-grey-20261218.jpg', caption },
] });

// ── catalog: only real, ASCII, allowed media survive ──
{
  const { entries, rejected } = parseCatalog(catalog, { reelsAllowed: true });
  assert.equal(entries.length, 4, 'all four entries are usable');
  assert.deepEqual(entries.find((e) => e.material === 'photo-only')!.platforms, ['Instagram'], 'a photo never goes to TikTok');
  assert.deepEqual(entries[0].platforms, ['Instagram', 'TikTok'], 'a Reel may go to both');
  assert.equal(rejected.length, 0);

  const off = parseCatalog(catalog, { reelsAllowed: false });
  assert.equal(off.entries.length, 1, 'with Reels off only the photo survives');
  assert.equal(off.entries[0].material, 'photo-only');
  assert.equal(off.rejected.length, 3);

  const bad = parseCatalog(JSON.stringify([
    { media: 'uploads/nope.mp4', caption },                       // not an /uploads reference
    { media: '/uploads/x.png', caption: 'Harga 12.000.000' },     // fine
    { media: '/uploads/y.png', caption: 'Marmer emas \u2014 mewah' }, // em-dash is not ASCII for `input text`
    { media: '/uploads/z.png' },                                  // caption missing
  ]), { reelsAllowed: true });
  assert.equal(bad.entries.length, 1, 'only the clean entry passes');
  assert.equal(bad.rejected.length, 3, 'each bad entry reports why');
  assert.match(bad.rejected.join('|'), /non-ASCII|ASCII|emoji/i);
}

// ── eligibility: every guard rail has a reason ──
{
  assert.equal(ineligibleReason(facts(), dayStart, 2), null, 'a clean account may post');
  assert.match(ineligibleReason(facts({ deviceEnabled: false }), dayStart, 2)!, /disabled/);
  assert.match(ineligibleReason(facts({ deviceStatus: 'OFFLINE' }), dayStart, 2)!, /OFFLINE/);
  assert.match(ineligibleReason(facts({ androidHealth: 'LOGIN_REQUIRED' }), dayStart, 2)!, /LOGIN_REQUIRED/);
  assert.match(ineligibleReason(facts({ hasInventory: false }), dayStart, 2)!, /scan/);
  assert.match(ineligibleReason(facts({ missingSince: new Date() }), dayStart, 2)!, /missing/);
  assert.match(ineligibleReason(facts({ jobsToday: 2 }), dayStart, 2)!, /retry cap/);
  const shared = facts({ jobs: [{ status: 'COMPLETED', verificationResult: 'SUCCESS', result: null, publishBoundaryAt: new Date('2026-12-18T01:00:00Z') }] });
  assert.match(ineligibleReason(shared, dayStart, 2)!, /already attempted/);
  const keptDraft = facts({ jobs: [{ status: 'NEEDS_ATTENTION', verificationResult: 'REEL_MANUAL_REVIEW', result: { draftDiscarded: false }, publishBoundaryAt: null }] });
  assert.match(ineligibleReason(keptDraft, dayStart, 2)!, /waiting for a person/, 'a kept draft counts like a Share');
  const discarded = facts({ jobs: [{ status: 'NEEDS_ATTENTION', verificationResult: 'REEL_MANUAL_REVIEW', result: { draftDiscarded: true }, publishBoundaryAt: null }] });
  assert.equal(ineligibleReason(discarded, dayStart, 2), null, 'a proven-discarded draft does not block the day');
  const queued = facts({ jobs: [{ status: 'QUEUED', verificationResult: null, result: null, publishBoundaryAt: null }] });
  assert.match(ineligibleReason(queued, dayStart, 2)!, /already queued/);

  const list = [facts(), facts({ accountId: 'acc-2', username: 'two', androidHealth: 'LOGIN_REQUIRED' }),
    facts({ accountId: 'acc-3', username: 'three', hasInventory: false })];
  assert.deepEqual(eligibleAccounts(list, dayStart, 2).map((f) => f.username), ['slab_one']);
}

// ── content assignment: one item per account, no media reused on the same phone, slot order kept ──
{
  const entries = parseCatalog(catalog, { reelsAllowed: true }).entries;
  const accounts = [
    facts({ accountId: 'b', username: 'dual', androidUserId: 999 }),
    facts({ accountId: 'a', username: 'main', androidUserId: 0 }),
    facts({ accountId: 'c', username: 'clock', platform: 'TikTok', androidUserId: 0 }),
    facts({ accountId: 'd', username: 'other_phone', deviceId: 'dev-2', deviceName: 'HP-2' }),
  ];
  const { assigned, skipped } = assignContent(accounts, entries, '20261218');
  assert.equal(assigned.length, 4);
  assert.equal(skipped.length, 0);
  assert.deepEqual(assigned.slice(0, 2).map((a) => a.account.username), ['main', 'dual'], 'slot order inside one phone');
  assert.equal(assigned[2].account.username, 'clock');
  assert.ok(assigned[2].entry.platforms.includes('TikTok'), 'TikTok only gets Reels');
  const usedOnPhone = assigned.filter((a) => a.account.deviceId === 'dev-1').map((a) => a.entry.media);
  assert.equal(new Set(usedOnPhone).size, usedOnPhone.length, 'no two accounts on one phone share media');
  // Same input twice = same plan (deterministic), and the offset is stable per account/day.
  const again = assignContent(accounts, entries, '20261218');
  assert.deepEqual(again.assigned.map((a) => a.entry.media), assigned.map((a) => a.entry.media));
  assert.equal(contentOffset('a', '20261218', entries.length), contentOffset('a', '20261218', entries.length));
  assert.notEqual(contentOffset('a', '20261218', entries.length), contentOffset('a', '20261219', entries.length), 'a new day rotates the content');

  const onlyIg = assignContent([facts({ platform: 'TikTok' })], entries.filter((e) => !e.platforms.includes('TikTok')), '20261218');
  assert.equal(onlyIg.assigned.length, 0, 'no entry for the platform means no post');
  assert.match(onlyIg.skipped[0].reason, /no catalog entry/);
}

// ── naming ──
{
  assert.equal(dayKeyWib(now), '20261218');
  assert.equal(dayKeyWib(new Date('2026-12-18T17:30:00.000Z')), '20261219', '00:30 WIB is already the next day');
  assert.equal(autoBatchKey('20261218', 1), 'auto-20261218-1');
  assert.match(autoBatchKey('20261218', 12), /^[a-zA-Z0-9_:-]{8,100}$/, 'batch keys stay inside the API rule');
}

console.log('PASS catalog: bad media, non-ASCII caption and Reels-off entries are dropped with reasons');
console.log('PASS eligibility: disabled phone, health, inventory, missing, retry cap, Share, kept draft, queued');
console.log('PASS content: one item per account, no reuse on one phone, slot order, deterministic, day rotation');
console.log('PASS naming: WIB day key and batch key format');
console.log('PASS phone-auto-batch');
