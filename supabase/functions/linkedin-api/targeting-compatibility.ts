const facet = (name: string) => `urn:li:adTargetingFacet:${name}`;

// LinkedIn forbids these facets in separate include AND clauses. Never fix
// this by removing filters or changing AND to OR: that changes the audience.
export function targetingCompatibilityError(criteria: any): string | undefined {
  const clauses: any[] = criteria?.include?.and || [];
  const has = (clause: any, name: string) =>
    Array.isArray(clause?.or?.[facet(name)]) && clause.or[facet(name)].length > 0;
  for (const company of ['employers', 'employersAll', 'employersPast']) {
    for (const attribute of ['staffCountRanges', 'industries']) {
      const conflict = clauses.some((clause, index) => has(clause, company) &&
        clauses.some((other, otherIndex) => index !== otherIndex && has(other, attribute)));
      if (conflict) {
        const label = attribute === 'staffCountRanges' ? 'Company size' : 'Industry';
        return `LinkedIn cannot combine Company names with a separate ${label} include filter. Remove the ${label} filter in LinkedIn Campaign Manager if you want to target these companies, or keep it and use a separate campaign. No targeting was changed.`;
      }
    }
  }
  return undefined;
}

export type TargetingMove = { facet: string; urns: string[]; from: 'include' | 'exclude'; to: 'include' | 'exclude' };

// A value cannot be both included and excluded. Whatever the user is adding now
// wins: it is removed from the opposite side and reported, never silently.
export function resolveTargetingConflicts(
  criteria: any,
  payload: Array<[string, string[]]>,
  direction: 'include' | 'exclude',
): { criteria: any; moves: TargetingMove[] } {
  const moves: TargetingMove[] = [];
  const excludeOr: Record<string, string[]> = { ...(criteria?.exclude?.or || {}) };
  let andClauses: any[] = (criteria?.include?.and || []).map((clause: any) =>
    clause?.or ? { ...clause, or: { ...clause.or } } : clause
  );

  for (const [facet, urns] of payload) {
    const adding = new Set(urns);
    const removed = new Set<string>();
    if (direction === 'include') {
      const current = excludeOr[facet];
      if (!Array.isArray(current)) continue;
      const kept = current.filter((u) => {
        if (adding.has(u)) { removed.add(u); return false; }
        return true;
      });
      if (kept.length) excludeOr[facet] = kept; else delete excludeOr[facet];
    } else {
      for (const clause of andClauses) {
        const current = clause?.or?.[facet];
        if (!Array.isArray(current)) continue;
        const kept = current.filter((u: string) => {
          if (adding.has(u)) { removed.add(u); return false; }
          return true;
        });
        if (kept.length) clause.or[facet] = kept; else delete clause.or[facet];
      }
      andClauses = andClauses.filter((clause: any) => !clause?.or || Object.keys(clause.or).length > 0);
    }
    if (removed.size) {
      moves.push({ facet, urns: [...removed], from: direction === 'include' ? 'exclude' : 'include', to: direction });
    }
  }

  if (!moves.length) return { criteria, moves };
  return {
    criteria: {
      ...criteria,
      include: { ...(criteria?.include || {}), and: andClauses },
      exclude: { ...(criteria?.exclude || {}), or: excludeOr },
    },
    moves,
  };
}
