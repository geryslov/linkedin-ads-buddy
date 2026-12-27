import { expect, test } from 'bun:test';
import { fetchConversionBreakdown } from './conversions.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const row = (campaign: number, conversion: number, n: number, click: number) => ({
  pivotValues: [`urn:li:sponsoredCampaign:${campaign}`, `urn:lla:llaPartnerConversion:${conversion}`],
  externalWebsiteConversions: n, externalWebsitePostClickConversions: click, externalWebsitePostViewConversions: n - click,
});
const Q = { accountId: '1', from: '2026-11-27', to: '2026-12-26' };
const mock = (o: { rejectSplit?: boolean; names?: Response } = {}) => {
  const urls: string[] = [];
  const f = (async (url: string) => {
    urls.push(url);
    if (url.includes('/adAnalytics')) return o.rejectSplit && url.includes('PostClick') ? json({}, 400) : json({ elements: [row(10, 7, 5, 1), row(11, 7, 9, 0), row(10, 8, 2, 2), row(11, 8, 0, 0)] });
    if (url.includes('/rest/conversions')) return o.names ?? json({ results: { 7: { id: 7, name: 'All pages', type: 'KEY_PAGE_VIEW', enabled: false, urlMatchRuleExpression: [[{ matchType: 'CONTAINS', matchValue: 'x.com' }]] } }, statuses: {}, errors: {} });
    return json({ elements: [{ id: 10, name: 'Ten' }, { id: 11, name: 'Eleven' }] });
  }) as unknown as typeof fetch;
  return { f, urls };
};

test('groups campaign rows by conversion rule and names both', async () => {
  const { f, urls } = mock();
  const r = await fetchConversionBreakdown('t', Q, '202610', f);
  expect(urls[0]).toContain('pivots=List(CAMPAIGN,CONVERSION)');
  expect(urls.find((u) => u.includes('/rest/conversions'))).toContain('ids=List(7,8)');
  expect(r.totals).toEqual({ conversions: 16, postClick: 3, postView: 13 });
  expect(r.conversions[0]).toMatchObject({ id: '7', name: 'All pages', enabled: false, urlRules: ['CONTAINS x.com'], conversions: 14, postClick: 1 });
  expect(r.conversions[0].campaigns.map((c) => c.name)).toEqual(['Eleven', 'Ten']);
  expect(r.conversions[1].name).toBeNull();
  expect(r.conversions[1].campaigns.length).toBe(1);
  expect(r.metadata.warnings[0]).toContain('8');
});

test('a names failure keeps the numbers and says so; a rejected click/view split falls back', async () => {
  const { f } = mock({ rejectSplit: true, names: json({ message: 'no' }, 403) });
  const r = await fetchConversionBreakdown('t', Q, '202610', f);
  expect(r.totals).toEqual({ conversions: 16, postClick: null, postView: null });
  expect(r.metadata.clickViewSplit).toBe(false);
  expect(r.metadata.warnings[0]).toContain('403');
});

test('filters by campaign and rejects bad input', async () => {
  const { f, urls } = mock();
  await fetchConversionBreakdown('t', { ...Q, campaignIds: ['10'] }, '202610', f);
  expect(urls[0]).toContain('&campaigns=List(urn%3Ali%3AsponsoredCampaign%3A10)');
  expect(fetchConversionBreakdown('t', { ...Q, accountId: '' }, '202610', f)).rejects.toThrow('accountId');
  expect(fetchConversionBreakdown('t', { ...Q, campaignIds: ['x'] }, '202610', f)).rejects.toThrow('campaignIds');
});
