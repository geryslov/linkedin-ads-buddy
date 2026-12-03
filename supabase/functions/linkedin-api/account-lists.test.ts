import { expect, test } from 'bun:test';
import { fetchAccountLists, normalizeAccountLists, MATCHED_LIST_FACET } from './account-lists.ts';

test('contact, company and third-party lists use matched-audience adSegment URNs', () => {
  const segments = [1, 2, 3, 4].map(id => ({ id, name: `List ${id}`, type: id > 2 ? 'MARKET_AUTOMATION' : 'BULK', status: 'READY', account: 'urn:li:sponsoredAccount:42' }));
  const dmps = ['USER_LIST_UPLOAD', 'COMPANY_LIST_UPLOAD', 'COMPANY', 'USER'].map((type, i) => ({ type, destinations: [{ destinationSegmentId: `urn:li:adSegment:${i + 1}` }] }));
  const lists = normalizeAccountLists(segments, dmps, '42');
  expect(lists.map(l => l.category)).toEqual(['Contact lists', 'Company lists', 'Third-party company lists', 'Third-party contact lists']);
  expect(lists.map(l => l.urn)).toEqual([1, 2, 3, 4].map(id => `urn:li:adSegment:${id}`));
  expect(lists.every(l => l.facet === MATCHED_LIST_FACET)).toBe(true);
});
test('foreign-account and retargeting segments cannot enter the list picker', () => {
  expect(normalizeAccountLists([{ id: 1, type: 'BULK', account: 'urn:li:sponsoredAccount:43' }, { id: 2, type: 'RETARGETING' }], [], '42')).toEqual([]);
});
test('unusable lists remain visible but cannot be selected', () => {
  const lists = normalizeAccountLists(['READY', 'BUILDING', 'UPDATING', 'ARCHIVED', 'EXPIRED', 'FAILED', 'ERROR'].map((status, id) => ({ id: id + 1, type: 'BULK', status })), [], '42');
  expect(lists.map(l => l.targetable)).toEqual([true, true, true, true, false, false, false]);
});
test('list retrieval paginates and preserves lists when DMP permission is missing', async () => {
  const urls: string[] = [];
  const mock = (async (url: string) => {
    urls.push(url);
    if (url.includes('dmpSegments')) return Response.json({ message: 'No permission' }, { status: 403 });
    return Response.json({ elements: url.includes('start=0&') ? Array.from({ length: 100 }, (_, i) => ({ id: i + 1, type: 'BULK', status: 'READY' })) : [{ id: 101, type: 'MARKET_AUTOMATION', status: 'READY' }] });
  }) as typeof fetch;
  const result = await fetchAccountLists('dummy', '42', '202610', mock);
  expect(result.lists).toHaveLength(101);
  expect(result.metadataUnavailable).toBe(true);
  expect(urls.some(url => url.includes('start=100&count=100'))).toBe(true);
  expect(urls[0]).toContain('accounts=List(urn%3Ali%3AsponsoredAccount%3A42)');
});