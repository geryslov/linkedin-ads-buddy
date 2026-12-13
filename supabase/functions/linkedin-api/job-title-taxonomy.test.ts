import { expect, test } from 'bun:test';
import { lookupJobTitle, enrichWithTaxonomy, queryTaxonomy, normalizeTitle } from './job-title-taxonomy.ts';

test('looks up a title regardless of case, spacing and punctuation', () => {
  const m = lookupJobTitle('  marketing   MANAGER ');
  expect(m).toEqual({ title: 'Marketing Manager', superTitle: 'Marketing Specialist', jobFunction: 'Marketing', jobFunctionId: '15' });
  expect(normalizeTitle('R&D Engineer')).toBe(normalizeTitle('R and D engineer'));
  expect(lookupJobTitle('Not A Real Title Xyz')).toBeNull();
  expect(lookupJobTitle('')).toBeNull();
});

test('workbook labels map to the dashboard job function labels and ids', () => {
  const support = queryTaxonomy({ jobFunction: 'Support', limit: 1 }) as { total: number; titles: { jobFunction: string; jobFunctionId: string }[] };
  expect(support.total).toBeGreaterThan(500);
  expect(support.titles[0]).toMatchObject({ jobFunction: 'Support', jobFunctionId: '26' });
  const byId = queryTaxonomy({ jobFunction: '26', limit: 1 }) as { total: number };
  expect(byId.total).toBe(support.total);
});

test('enrichment is additive and counts matches', () => {
  const { rows, matched } = enrichWithTaxonomy([{ entityName: 'Software Engineer', clicks: 3 }, { entityName: 'zzz', clicks: 1 }], 'entityName');
  expect(matched).toBe(1);
  expect(rows[0]).toMatchObject({ entityName: 'Software Engineer', clicks: 3, jobFunction: 'Engineering' });
  expect(rows[1]).toMatchObject({ entityName: 'zzz', superTitle: null, jobFunction: null, jobFunctionId: null });
});

test('search paginates; no filters returns a summary; titles[] is capped', () => {
  const p = queryTaxonomy({ jobFunction: 'Operations', limit: 50, offset: 50 }) as { total: number; titles: unknown[]; hasMore: boolean };
  expect(p.titles.length).toBe(50);
  expect(p.hasMore).toBe(true);
  const s = queryTaxonomy({}) as { totalTitles: number; jobFunctions: { titles: number }[] };
  expect(s.totalTitles).toBe(25412);
  expect(s.jobFunctions.reduce((a, f) => a + f.titles, 0)).toBe(25412);
  const big = queryTaxonomy({ titles: Array(600).fill('CEO') }) as { results: unknown[]; truncated: boolean };
  expect(big.results.length).toBe(500);
  expect(big.truncated).toBe(true);
});
