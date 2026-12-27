import { describe, expect, it } from 'bun:test';
import { adsByPost, mergePeople, peopleCsv, postOfSection, stageOf, type Post, type Reactor } from './postsSpace';
import { isAllowedRequest } from '../integrations/thoughtos/client';

const post = { status: 'draft', published_at: null, linkedin_post_url: null, schedule_status: null };
const like = (over: Partial<Reactor>): Reactor => ({
  post_id: 'p', actor_name: 'Dana', actor_headline: null, actor_profile_url: null, actor_avatar_url: null, reaction_type: 'like', ...over,
});

describe('stageOf', () => {
  it('sorts posts into drafts, scheduled and published', () => {
    expect(stageOf(post)).toBe('drafts');
    expect(stageOf({ ...post, schedule_status: 'scheduled' })).toBe('scheduled');
    expect(stageOf({ ...post, schedule_status: 'failed' })).toBe('drafts');
    expect(stageOf({ ...post, status: 'done' })).toBe('published');
    expect(stageOf({ ...post, published_at: '2026-12-24', schedule_status: 'published' })).toBe('published');
  });
});

describe('mergePeople', () => {
  it('counts one person once across posts and keeps the fuller details', () => {
    const [p, ...rest] = mergePeople([like({ actor_profile_url: 'u1' }), like({ actor_profile_url: 'u1', actor_headline: 'CISO', reaction_type: 'praise' })], []);
    expect(rest).toEqual([]);
    expect(p).toMatchObject({ headline: 'CISO', reactions: 2, types: { like: 1, praise: 1 } });
  });
  it('keeps two people with the same name apart', () => {
    expect(mergePeople([like({ actor_profile_url: 'u1' }), like({ actor_profile_url: 'u2' })], [])).toHaveLength(2);
  });
});

describe('adsByPost', () => {
  it('counts ads per post and sums only the spend it knows', () => {
    const m = adsByPost(
      [{ id: 1, reference: 'urn:li:share:9', status: 'ACTIVE' }, { id: 2, reference: 'urn:li:share:9', status: 'PAUSED' }, { id: 3, reference: '' }, { id: 4, reference: 'urn:li:share:8' }],
      [{ creativeId: '1', spend: 100 }],
    );
    expect(m.get('urn:li:share:9')).toEqual({ ads: 2, active: 1, spend: 100 });
    expect(m.get('urn:li:share:8')).toEqual({ ads: 1, active: 0, spend: null });
    expect(m.size).toBe(2);
  });
});

describe('isAllowedRequest', () => {
  const u = 'https://x.supabase.co';
  const posts = `${u}/rest/v1/posts`;
  const allowed = (url: string, method: string, body?: unknown) => isAllowedRequest(url, method, body && JSON.stringify(body));
  it('allows sign-in, reads and the two writing functions', () => {
    expect(allowed(`${u}/auth/v1/token?grant_type=refresh_token`, 'POST')).toBe(true);
    expect(allowed(`${posts}?select=id`, 'GET')).toBe(true);
    expect(allowed(`${u}/functions/v1/create-document`, 'POST', {})).toBe(true);
    expect(allowed(`${u}/functions/v1/rewrite-section`, 'POST', {})).toBe(true);
  });
  it('lets drafts be saved, and a text or writer be changed, nothing more', () => {
    expect(allowed(posts, 'POST', [{ content: 'a', status: 'draft' }])).toBe(true);
    expect(allowed(posts, 'POST', [{ content: 'a', status: 'draft' }, { content: 'b', status: 'done' }])).toBe(false);
    expect(allowed(posts, 'POST', { content: 'a', status: 'draft', schedule_status: 'scheduled' })).toBe(false);
    expect(allowed(`${posts}?id=eq.1`, 'PATCH', { content: 'a' })).toBe(true);
    expect(allowed(`${posts}?id=eq.1`, 'PATCH', { content: 'a', schedule_status: 'scheduled' })).toBe(false);
    expect(allowed(`${posts}?id=eq.1`, 'PATCH', { publisher_name: 'a', publisher_role: null, linkedin_url: null })).toBe(true);
    expect(allowed(`${posts}?id=eq.1`, 'PATCH', { status: 'done' })).toBe(false);
    expect(allowed(`${posts}?document_id=eq.1`, 'PATCH', { document_id: null })).toBe(true);
    expect(allowed(`${posts}?id=eq.1`, 'PATCH', { document_id: null, content: 'x' })).toBe(false);
    expect(allowed(`${posts}?id=eq.1`, 'PATCH', {})).toBe(false);
    expect(allowed(`${posts}?id=eq.1`, 'DELETE')).toBe(false);
    expect(allowed(`${u}/rest/v1/document_sections?id=eq.1`, 'PATCH', { publisher_id: 'a' })).toBe(true);
    expect(allowed(`${u}/rest/v1/document_sections?id=eq.1`, 'PATCH', { document_id: 'a' })).toBe(false);
  });
  it('deletes one document by id, and nothing wider', () => {
    const docs = `${u}/rest/v1/documents`;
    expect(allowed(`${docs}?id=eq.4a27c1d8-6f78&select=id`, 'DELETE')).toBe(true);
    expect(allowed(docs, 'DELETE')).toBe(false);
    expect(allowed(`${docs}?workspace_id=eq.1`, 'DELETE')).toBe(false);
    expect(allowed(`${docs}?id=neq.1`, 'DELETE')).toBe(false);
    expect(allowed(`${u}/rest/v1/document_sections?id=eq.1`, 'DELETE')).toBe(false);
  });
  it('allows publishing through the one function, and refuses everything else', () => {
    expect(allowed(`${u}/functions/v1/linkedin-post`, 'POST', {})).toBe(true);
    expect(allowed(`${u}/functions/v1/run-auto-likes`, 'POST', {})).toBe(false);
    expect(allowed(`${u}/rest/v1/rpc/anything`, 'GET')).toBe(false);
    expect(allowed(`${u}/rest/v1/publishers`, 'PATCH', { content: 'a' })).toBe(false);
    expect(allowed(`${u}/rest/v1/documents?id=eq.1`, 'PATCH', { content: 'a' })).toBe(false);
    expect(allowed(`${u}/storage/v1/object/a`, 'POST')).toBe(false);
  });
});

describe('peopleCsv', () => {
  it('writes one row a person, quotes text and defuses formulas', () => {
    const p = { avatarUrl: null, comments: 0 };
    const csv = peopleCsv([
      { ...p, name: 'Dana, "D"', headline: '=HYPERLINK("x")', profileUrl: 'https://l/1', reactions: 2, types: { like: 1, celebrate: 1 } },
      { ...p, name: 'Avi', headline: null, profileUrl: null, reactions: 0, types: {}, comments: 3 },
    ]);
    expect(csv.split('\n')).toEqual([
      'Name,Headline,LinkedIn profile,Reactions,celebrate,like,Comments',
      `"Dana, ""D""","'=HYPERLINK(""x"")",https://l/1,2,1,1,0`,
      'Avi,,,0,0,0,3',
    ]);
  });
});

describe('postOfSection', () => {
  const sec = (id: string, content: string, document_id = 'd') => ({ id, content, document_id, section_number: 1, publisher_id: null });
  const p = (id: string, content: string, document_id = 'd') => ({ id, content, document_id }) as Post;
  it('matches on identical text, or on the id of a draft made from the section', () => {
    const all = [sec('s1', 'A'), sec('s2', 'B')];
    expect(postOfSection(all[1], all, [p('x', 'B'), p('y', 'A')])?.id).toBe('x');
    expect(postOfSection(all[0], all, [p('s1', 'edited')])?.id).toBe('s1');
    expect(postOfSection(all[0], all, [p('x', 'edited')])).toBeUndefined();
  });
  it('matches the only post of a one-section document after an edit, never another document', () => {
    const one = [sec('s1', 'A')];
    expect(postOfSection(one[0], one, [p('x', 'edited')])?.id).toBe('x');
    expect(postOfSection(one[0], one, [p('x', 'A', 'other')])).toBeUndefined();
  });
});
