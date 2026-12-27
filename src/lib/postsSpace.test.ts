import { describe, expect, it } from 'bun:test';
import { adsByPost, mergePeople, stageOf, type Reactor } from './postsSpace';
import { isReadOnlyRequest } from '../integrations/thoughtos/client';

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

describe('isReadOnlyRequest', () => {
  const u = 'https://x.supabase.co';
  it('allows sign-in and table reads only', () => {
    expect(isReadOnlyRequest(`${u}/auth/v1/token?grant_type=refresh_token`, 'POST')).toBe(true);
    expect(isReadOnlyRequest(`${u}/rest/v1/posts?select=id`, 'GET')).toBe(true);
    expect(isReadOnlyRequest(`${u}/rest/v1/posts`, 'POST')).toBe(false);
    expect(isReadOnlyRequest(`${u}/rest/v1/rpc/anything`, 'GET')).toBe(false);
    expect(isReadOnlyRequest(`${u}/functions/v1/linkedin-post`, 'POST')).toBe(false);
    expect(isReadOnlyRequest(`${u}/storage/v1/object/a`, 'POST')).toBe(false);
  });
});
