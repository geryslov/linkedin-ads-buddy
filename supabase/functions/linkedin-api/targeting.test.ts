import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { targetingCompatibilityError, resolveTargetingConflicts } from './targeting-compatibility.ts';

// Exercise the actual nested builder without starting the edge function or
// loading its remote imports and secrets.
const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
const removalStart = source.indexOf('const removalsFor = (payload:');
const removalEnd = source.indexOf('// Step 5a:', removalStart);
const start = source.indexOf('const buildBaseCriteria = (payload:');
const end = source.indexOf("if (mode === 'remove' && !removalsFor", start);
if (removalStart < 0 || removalEnd < 0 || start < 0 || end < 0) throw new Error('Targeting builder not found');
const javascript = ts.transpile(`${source.slice(removalStart, removalEnd)}\n${source.slice(start, end)}`, { target: ts.ScriptTarget.ES2020 });
const titlesFacet = 'urn:li:adTargetingFacet:titles';
const employerFacet = 'urn:li:adTargetingFacet:employers';
const builder = new Function('resolveTargetingConflicts', 'mode', 'existingTargeting', 'FACET_EMPLOYERS', 'FACET_INDUSTRIES', 'payload', `${javascript}; return { criteria: buildCriteria(payload), moves: movesFor(payload), removals: removalsFor(payload) };`);
const run = (...args: unknown[]) => builder(resolveTargetingConflicts, ...args);
const build = (...args: unknown[]) => run(...args).criteria;

describe('Campaign Editor exclusion serialization', () => {
  for (const mode of ['append', 'replace']) {
    for (const exclude of [undefined, {}]) {
      test(`${mode} supplies the required exclusion OR map for ${JSON.stringify(exclude)}`, () => {
        const criteria = build(mode, { include: { and: [] }, exclude }, employerFacet, 'urn:li:adTargetingFacet:industries', [[titlesFacet, ['urn:li:title:1']]]);
        expect(JSON.parse(JSON.stringify(criteria)).exclude).toEqual({ or: {} });
        expect(criteria.include.and[0].or[titlesFacet]).toEqual(['urn:li:title:1']);
      });
    }
    test(`${mode} preserves existing company exclusions`, () => {
      const exclude = { or: { [employerFacet]: ['urn:li:organization:123'] } };
      const criteria = build(mode, { include: { and: [] }, exclude }, employerFacet, 'urn:li:adTargetingFacet:industries', [[titlesFacet, ['urn:li:title:1']]]);
      expect(criteria.exclude).toEqual(exclude);
    });
  }
});

describe('Company targeting compatibility', () => {
  const sizeFacet = 'urn:li:adTargetingFacet:staffCountRanges';
  const industryFacet = 'urn:li:adTargetingFacet:industries';
  for (const mode of ['append', 'replace']) {
    for (const attribute of [sizeFacet, industryFacet]) {
      test(`${mode} rejects a separate company attribute AND filter without modifying the original`, () => {
        const original = { include: { and: [{ or: { [attribute]: ['urn:li:staffCountRange:(51,200)'] } }] } };
        const saved = structuredClone(original);
        const criteria = build(mode, original, employerFacet, industryFacet, [[employerFacet, ['urn:li:organization:123']]]);
        // Append already widens an Industry OR clause; only separate clauses conflict.
        const expectedConflict = mode === 'replace' || attribute === sizeFacet;
        expect(Boolean(targetingCompatibilityError(criteria))).toBe(expectedConflict);
        expect(original).toEqual(saved);
      });
    }
  }
  test('company names OR company size is compatible', () => {
    expect(targetingCompatibilityError({ include: { and: [{ or: {
      [employerFacet]: ['urn:li:organization:123'], [sizeFacet]: ['urn:li:staffCountRange:(51,200)'],
    } }] } })).toBeUndefined();
  });
  test('excluding companies preserves and permits included company size', () => {
    const original = { include: { and: [{ or: { [sizeFacet]: ['urn:li:staffCountRange:(51,200)'] } }] } };
    const criteria = build('exclude', original, employerFacet, industryFacet, [[employerFacet, ['urn:li:organization:123']]]);
    expect(targetingCompatibilityError(criteria)).toBeUndefined();
    expect(criteria.exclude.or[employerFacet]).toEqual(['urn:li:organization:123']);
    expect(criteria.include).toEqual(original.include);
  });
});
describe('Country targeting in the Campaign Editor', () => {
  const locationFacet = 'urn:li:adTargetingFacet:locations';
  const industryFacet = 'urn:li:adTargetingFacet:industries';
  const usa = 'urn:li:geo:103644278';
  const germany = 'urn:li:geo:101282230';
  const israel = 'urn:li:geo:101620260';
  const base = () => ({ include: { and: [
    { or: { [locationFacet]: [usa] } },
    { or: { [titlesFacet]: ['urn:li:title:1'] } },
  ] } });

  test('Include (Add) widens the existing country list instead of narrowing it', () => {
    const criteria = build('append', base(), employerFacet, industryFacet, [[locationFacet, [germany]]]);
    expect(criteria.include.and).toHaveLength(2);
    expect(criteria.include.and[0].or[locationFacet]).toEqual([usa, germany]);
  });

  test('Exclude adds countries to exclusions and leaves included countries alone', () => {
    const criteria = build('exclude', base(), employerFacet, industryFacet, [[locationFacet, [israel]]]);
    expect(criteria.exclude.or[locationFacet]).toEqual([israel]);
    expect(criteria.include.and[0].or[locationFacet]).toEqual([usa]);
  });

  test('Replace swaps the country list and keeps other targeting', () => {
    const criteria = build('replace', base(), employerFacet, industryFacet, [[locationFacet, [germany]]]);
    const locClauses = criteria.include.and.filter((c: any) => c.or[locationFacet]);
    expect(locClauses).toHaveLength(1);
    expect(locClauses[0].or[locationFacet]).toEqual([germany]);
    expect(criteria.include.and.some((c: any) => c.or[titlesFacet])).toBe(true);
  });
});

describe('Matched account list targeting', () => {
  const facet = 'urn:li:adTargetingFacet:audienceMatchingSegments';
  const industry = 'urn:li:adTargetingFacet:industries';
  const first = 'urn:li:adSegment:1';
  const second = 'urn:li:adSegment:2';
  test('include widens the existing list and moves an excluded list into inclusions', () => {
    const existing = { include: { and: [{ or: { [facet]: [first] } }] }, exclude: { or: { [facet]: [second] } } };
    const { criteria, moves } = run('append', existing, employerFacet, industry, [[facet, [second]]]);
    expect(criteria.include.and).toEqual([{ or: { [facet]: [first, second] } }]);
    expect(criteria.exclude.or[facet]).toBeUndefined();
    expect(moves).toEqual([{ facet, urns: [second], from: 'exclude', to: 'include' }]);
  });
  test('exclude moves included lists into exclusions and reports the move', () => {
    const existing = { include: { and: [{ or: { [facet]: [first, second] } }] }, exclude: { or: {} } };
    const { criteria, moves } = run('exclude', existing, employerFacet, industry, [[facet, [second]]]);
    expect(criteria.include.and[0].or[facet]).toEqual([first]);
    expect(criteria.exclude.or[facet]).toEqual([second]);
    expect(moves).toEqual([{ facet, urns: [second], from: 'include', to: 'exclude' }]);
  });
});

describe('Include/exclude conflicts move the value instead of failing', () => {
  const industryFacet = 'urn:li:adTargetingFacet:industries';
  const t1 = 'urn:li:title:1';
  const t2 = 'urn:li:title:2';

  test('excluding an included title removes it from inclusions and reports the move', () => {
    const existing = { include: { and: [{ or: { [titlesFacet]: [t1, t2] } }] } };
    const { criteria, moves } = run('exclude', existing, employerFacet, industryFacet, [[titlesFacet, [t1]]]);
    expect(criteria.include.and[0].or[titlesFacet]).toEqual([t2]);
    expect(criteria.exclude.or[titlesFacet]).toEqual([t1]);
    expect(moves).toEqual([{ facet: titlesFacet, urns: [t1], from: 'include', to: 'exclude' }]);
  });

  test('excluding the only included value drops the emptied include clause', () => {
    const existing = { include: { and: [{ or: { [titlesFacet]: [t1] } }, { or: { [industryFacet]: ['urn:li:industry:4'] } }] } };
    const { criteria } = run('exclude', existing, employerFacet, industryFacet, [[titlesFacet, [t1]]]);
    expect(criteria.include.and).toEqual([{ or: { [industryFacet]: ['urn:li:industry:4'] } }]);
  });

  for (const mode of ['append', 'replace']) {
    test(`${mode} of an excluded title removes it from exclusions and reports the move`, () => {
      const existing = { include: { and: [] }, exclude: { or: { [titlesFacet]: [t1, t2] } } };
      const { criteria, moves } = run(mode, existing, employerFacet, industryFacet, [[titlesFacet, [t1]]]);
      expect(criteria.exclude.or[titlesFacet]).toEqual([t2]);
      expect(criteria.include.and[0].or[titlesFacet]).toEqual([t1]);
      expect(moves).toEqual([{ facet: titlesFacet, urns: [t1], from: 'exclude', to: 'include' }]);
    });
  }

  test('template exclusion replace removes the same values from inclusions', () => {
    const existing = { include: { and: [{ or: { [titlesFacet]: [t1, t2] } }] }, exclude: { or: {} } };
    const { criteria, moves } = run('replace_exclude', existing, employerFacet, industryFacet, [[titlesFacet, [t2]]]);
    expect(criteria.include.and[0].or[titlesFacet]).toEqual([t1]);
    expect(criteria.exclude.or[titlesFacet]).toEqual([t2]);
    expect(moves).toHaveLength(1);
  });

  test('no overlap means no moves and untouched criteria', () => {
    const existing = { include: { and: [{ or: { [titlesFacet]: [t1] } }] }, exclude: { or: {} } };
    const { criteria, moves } = run('exclude', existing, employerFacet, industryFacet, [[titlesFacet, [t2]]]);
    expect(moves).toEqual([]);
    expect(criteria.include.and[0].or[titlesFacet]).toEqual([t1]);
  });
});

describe('Remove included job titles without excluding them', () => {
  const industryFacet = 'urn:li:adTargetingFacet:industries';
  const skillFacet = 'urn:li:adTargetingFacet:skills';
  const t1 = 'urn:li:title:1';
  const t2 = 'urn:li:title:2';
  const absent = 'urn:li:title:absent';

  test('removes matching titles from every inclusion clause and never moves them to exclusions', () => {
    const existing = {
      include: { and: [
        { or: { [titlesFacet]: [t1, t2], [skillFacet]: ['urn:li:skill:9'] } },
        { or: { [titlesFacet]: [t1], [industryFacet]: ['urn:li:industry:4'] } },
      ] },
      exclude: { or: { [titlesFacet]: [t1], [employerFacet]: ['urn:li:organization:123'] } },
    };
    const saved = structuredClone(existing);
    const { criteria, moves, removals } = run('remove', existing, employerFacet, industryFacet, [[titlesFacet, [t1, absent]]]);

    expect(criteria.include.and).toEqual([
      { or: { [titlesFacet]: [t2], [skillFacet]: ['urn:li:skill:9'] } },
      { or: { [industryFacet]: ['urn:li:industry:4'] } },
    ]);
    expect(criteria.exclude).toEqual(existing.exclude);
    expect(moves).toEqual([]);
    expect(removals).toEqual([{ facet: titlesFacet, removed: [t1], notIncluded: [absent] }]);
    expect(existing).toEqual(saved);
  });

  test('drops an emptied inclusion clause but preserves unrelated targeting', () => {
    const existing = {
      include: { and: [{ or: { [titlesFacet]: [t1] } }, { or: { [industryFacet]: ['urn:li:industry:4'] } }] },
      exclude: { or: {} },
    };
    const { criteria } = run('remove', existing, employerFacet, industryFacet, [[titlesFacet, [t1]]]);
    expect(criteria.include.and).toEqual([{ or: { [industryFacet]: ['urn:li:industry:4'] } }]);
    expect(criteria.exclude).toEqual({ or: {} });
  });

  test('an absent title is a reported no-op with unchanged inclusions and exclusions', () => {
    const existing = {
      include: { and: [{ or: { [titlesFacet]: [t1, t2] } }] },
      exclude: { or: { [titlesFacet]: [absent] } },
    };
    const { criteria, moves, removals } = run('remove', existing, employerFacet, industryFacet, [[titlesFacet, [absent]]]);
    expect(criteria).toEqual(existing);
    expect(moves).toEqual([]);
    expect(removals).toEqual([{ facet: titlesFacet, removed: [], notIncluded: [absent] }]);
  });
});
