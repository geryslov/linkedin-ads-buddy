export interface AccountTargetingList {
  id: string;
  urn: string;
  facet: string;
  name: string;
  category: string;
  status: string;
  memberCount?: number;
  targetable: boolean;
}

export const MATCHED_LIST_FACET = 'urn:li:adTargetingFacet:audienceMatchingSegments';

type Row = Record<string, any>;
export function normalizeAccountLists(segments: Row[], dmps: Row[], accountId: string): AccountTargetingList[] {
  const metadata = new Map<string, Row>();
  for (const dmp of dmps) {
    for (const destination of dmp.destinations || []) {
      const id = String(destination.destinationSegmentId || '').replace(/^urn:li:adSegment:/, '');
      if (id) metadata.set(id, dmp);
    }
  }
  const lists = new Map<string, AccountTargetingList>();
  for (const segment of segments) {
    if (segment.account && segment.account !== `urn:li:sponsoredAccount:${accountId}`) continue;
    if (!['BULK', 'MARKET_AUTOMATION', 'MARKETING_AUTOMATION'].includes(segment.type)) continue;
    const id = String(segment.id || '').replace(/^urn:li:adSegment:/, '');
    if (!/^\d+$/.test(id)) continue;
    const dmp = metadata.get(id);
    const type = String(dmp?.type || '').toUpperCase();
    const company = type.includes('COMPANY');
    const contact = type.includes('USER') || type.includes('CONTACT') || type.includes('EMAIL');
    const thirdParty = segment.type !== 'BULK' || Boolean(dmp?.sourcePlatform && dmp.sourcePlatform !== 'LIST_UPLOAD');
    const category = thirdParty
      ? company ? 'Third-party company lists' : contact ? 'Third-party contact lists' : 'Third-party lists'
      : company ? 'Company lists' : contact ? 'Contact lists' : 'Company / contact lists';
    const status = String(segment.status || 'UNKNOWN');
    lists.set(id, {
      id, urn: `urn:li:adSegment:${id}`, facet: MATCHED_LIST_FACET,
      name: String(segment.name || dmp?.name || `List ${id}`), category, status,
      memberCount: typeof segment.approximateMemberCount === 'number' ? segment.approximateMemberCount : undefined,
      targetable: ['BUILDING', 'UPDATING', 'READY', 'ARCHIVED'].includes(status),
    });
  }
  return [...lists.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function fetchAccountLists(accessToken: string, accountId: string, version: string, fetchImpl: typeof fetch = fetch) {
  const id = String(accountId || '').replace(/^urn:li:sponsoredAccount:/, '');
  if (!/^\d+$/.test(id)) throw new Error('Select a valid ad account.');
  const headers = { Authorization: `Bearer ${accessToken}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0' };
  const readPages = async (base: string) => {
    const rows: Row[] = [];
    const seen = new Set<string>();
    for (let page = 0; page < 50; page++) {
      const response = await fetchImpl(`${base}&start=${page * 100}&count=100`, { headers });
      const body = await response.json();
      if (!response.ok) throw new Error(body.message || `LinkedIn list retrieval failed (${response.status}).`);
      const elements = Array.isArray(body.elements) ? body.elements : [];
      const fresh = elements.filter((row: Row) => !seen.has(String(row.id)));
      for (const row of fresh) { seen.add(String(row.id)); rows.push(row); }
      if (elements.length < 100) return { rows, truncated: false };
      if (!fresh.length) return { rows, truncated: true };
    }
    return { rows, truncated: true };
  };
  const segments = await readPages(`https://api.linkedin.com/rest/adSegments?q=accounts&accounts=List(urn%3Ali%3AsponsoredAccount%3A${id})`);
  // DMP metadata distinguishes company/contact lists; unavailable metadata must
  // not hide valid adSegments or guess a list's subtype from its name.
  let dmps: Row[] = [];
  let metadataUnavailable = false;
  try {
    const result = await readPages(`https://api.linkedin.com/rest/dmpSegments?q=account&account=urn:li:sponsoredAccount:${id}`);
    dmps = result.rows;
    metadataUnavailable = result.truncated;
  } catch { metadataUnavailable = true; }
  return { lists: normalizeAccountLists(segments.rows, dmps, id), truncated: segments.truncated, metadataUnavailable };
}