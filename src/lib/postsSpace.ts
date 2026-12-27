/** Ad accounts that have a ThoughtOS space, and their workspace there. Add a client by adding a line. */
export const POSTS_WORKSPACES: Record<string, string> = {
  '503269346': 'e242dbe4-0455-4886-8302-a89185211343', // Panorays
  '506621531': '99c37a1d-6d89-418a-b953-855561c3cf37', // Hyro
  '513475292': '3c7a301c-9a3a-4ba3-afd4-0083e17a12eb', // Datafy
  '515211878': '3a3a1634-93c4-481b-968e-1e5811df07b3', // Reindeer AI
  '517806287': '81a97160-87ff-46f6-bfd0-449942b126b7', // Opti
  '518518345': 'a88626d5-d6ef-436b-96fc-069b581349e7', // Sellence
  '530530559': '12fb911b-779c-4d9c-afa4-179388ff5fc5', // Luminar
};

export interface Post {
  id: string;
  content: string;
  status: string;
  publisher_name: string;
  created_at: string;
  updated_at: string;
  published_at: string | null;
  scheduled_at: string | null;
  schedule_status: string | null;
  schedule_error: string | null;
  linkedin_post_url: string | null;
  linkedin_post_urn: string | null;
  /** 'linkedin_api' = published through ThoughtOS. */
  publish_method: string | null;
  /** Deleted from LinkedIn; the results stay as they were then. */
  linkedin_deleted_at: string | null;
  document_id: string | null;
  media_url: string | null;
  impressions: number | null;
  unique_impressions: number | null;
  reactions: number | null;
  comments_count: number | null;
  reshares: number | null;
  engagement_rate: number | null;
  analytics_fetched_at: string | null;
}

export interface Reactor {
  post_id: string;
  actor_name: string;
  actor_headline: string | null;
  actor_profile_url: string | null;
  actor_avatar_url: string | null;
  reaction_type: string;
}

export interface Comment {
  id: string;
  post_id: string;
  author_name: string | null;
  author_headline: string | null;
  author_profile_url: string | null;
  author_avatar_url: string | null;
  content: string | null;
  commented_at: string | null;
}

export type Stage = 'drafts' | 'scheduled' | 'published';

export function stageOf(p: Pick<Post, 'status' | 'published_at' | 'linkedin_post_url' | 'schedule_status'>): Stage {
  if (p.published_at || p.linkedin_post_url || p.status === 'done') return 'published';
  return p.schedule_status === 'scheduled' ? 'scheduled' : 'drafts';
}

/** A draft nobody has scheduled: the only posts Buddy edits, reassigns or publishes. */
export const isOpenDraft = (p: Post) => p.status === 'draft' && !p.schedule_status && stageOf(p) === 'drafts';

/** Live on LinkedIn and published through ThoughtOS: the only live posts Buddy edits or deletes. */
export const isLivePost = (p: Post) =>
  p.publish_method === 'linkedin_api' && !p.linkedin_deleted_at && /^urn:li:(share|ugcPost):\d+$/.test(p.linkedin_post_urn ?? '');

export interface Section {
  id: string;
  document_id: string;
  section_number: number;
  content: string;
  publisher_id: string | null;
}

/**
 * The post made from a document section. ThoughtOS stores no link: it matches on identical
 * text. A document with one section and one post is matched even if the text was edited.
 */
export function postOfSection(section: Section, sections: Section[], posts: Post[]): Post | undefined {
  const mine = posts.filter((p) => p.document_id === section.document_id);
  const siblings = sections.filter((s) => s.document_id === section.document_id);
  return (
    mine.find((p) => p.id === section.id || p.content === section.content) ??
    (siblings.length === 1 && mine.length === 1 ? mine[0] : undefined)
  );
}

export const postDate = (p: Post) =>
  stageOf(p) === 'scheduled' ? p.scheduled_at ?? p.created_at : p.published_at ?? p.created_at;

export interface Person {
  name: string;
  headline: string | null;
  profileUrl: string | null;
  avatarUrl: string | null;
  reactions: number;
  comments: number;
  types: Record<string, number>;
}

/** One row per person across reactions and comments, most active first (as in ThoughtOS). */
export function mergePeople(reactors: Reactor[], comments: Comment[]): Person[] {
  const people = new Map<string, Person>();
  const touch = (name: string, headline: string | null, profileUrl: string | null, avatarUrl: string | null) => {
    // The profile link tells apart two people with the same name.
    const key = profileUrl || name;
    const p = people.get(key) ?? { name, headline: null, profileUrl: null, avatarUrl: null, reactions: 0, comments: 0, types: {} };
    p.headline ??= headline;
    p.profileUrl ??= profileUrl;
    p.avatarUrl ??= avatarUrl;
    people.set(key, p);
    return p;
  };
  for (const r of reactors) {
    const p = touch(r.actor_name, r.actor_headline, r.actor_profile_url, r.actor_avatar_url);
    const type = r.reaction_type || 'like';
    p.reactions += 1;
    p.types[type] = (p.types[type] || 0) + 1;
  }
  for (const c of comments) {
    touch(c.author_name || 'LinkedIn Member', c.author_headline, c.author_profile_url, c.author_avatar_url).comments += 1;
  }
  return [...people.values()].sort((a, b) => b.reactions + b.comments - (a.reactions + a.comments));
}

/** The people as a spreadsheet: the same facts as ThoughtOS's own "Export engagers". */
export function peopleCsv(people: Person[]): string {
  const types = [...new Set(people.flatMap((p) => Object.keys(p.types)))].sort();
  const cell = (v: string | number | null) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a headline must not run as a formula
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = people.map((p) => [p.name, p.headline, p.profileUrl, p.reactions, ...types.map((t) => p.types[t] ?? 0), p.comments]);
  return [['Name', 'Headline', 'LinkedIn profile', 'Reactions', ...types, 'Comments'], ...rows].map((r) => r.map(cell).join(',')).join('\n');
}

export interface PostAds {
  ads: number;
  active: number;
  /** From the account's top ads only, so a floor. Null = not among them. */
  spend: number | null;
}

/** Joins posts to ads: a creative's `reference` is the LinkedIn post it promotes. */
export function adsByPost(
  creatives: { id: string | number; reference?: string; status?: string }[],
  topAds: { creativeId: string; spend: number }[],
): Map<string, PostAds> {
  const spendByCreative = new Map(topAds.map((a) => [String(a.creativeId), a.spend]));
  const out = new Map<string, PostAds>();
  for (const c of creatives) {
    if (!c.reference) continue;
    const row = out.get(c.reference) ?? { ads: 0, active: 0, spend: null };
    row.ads += 1;
    if (c.status === 'ACTIVE') row.active += 1;
    const spend = spendByCreative.get(String(c.id));
    if (spend !== undefined) row.spend = (row.spend ?? 0) + spend;
    out.set(c.reference, row);
  }
  return out;
}

/** The first line, which is how a LinkedIn post introduces itself. */
export const titleOf = (content: string) =>
  content.split('\n').map((l) => l.replace(/^[#>*\s]+/, '').replace(/\*\*/g, '').trim()).find(Boolean) ?? 'Untitled post';

/** The text after the first line, on one line. */
export const restOf = (content: string) => content.split('\n').filter((l) => l.trim()).slice(1).join(' ');

const median = (numbers: number[]) => {
  const s = [...numbers].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The middle post's impressions. Null under four posts with numbers: too few to call anything usual. */
export function usualImpressions(posts: Post[]): number | null {
  const n = posts.map((p) => p.impressions ?? 0).filter((i) => i > 0);
  return n.length >= 4 ? median(n) : null;
}

/** The most seen post, and how many times the usual it got (null when that says little). */
export function standout(posts: Post[]): { post: Post | undefined; times: number | null } {
  const post = [...posts].sort((a, b) => (b.impressions ?? 0) - (a.impressions ?? 0) || postDate(b).localeCompare(postDate(a)))[0];
  const usual = usualImpressions(posts);
  const times = post?.impressions && usual ? post.impressions / usual : 0;
  return { post, times: times >= 1.5 ? times : null };
}

/** Published posts per calendar month for the last `count` months, oldest first. */
export function postsByMonth(posts: Post[], count: number, now = new Date()) {
  return Array.from({ length: count }, (_, i) => {
    const month = new Date(now.getFullYear(), now.getMonth() - count + 1 + i, 1);
    const mine = posts.filter((p) => {
      const d = new Date(postDate(p));
      return stageOf(p) === 'published' && d.getFullYear() === month.getFullYear() && d.getMonth() === month.getMonth();
    });
    return { month, posts: mine.length, impressions: mine.reduce((n, p) => n + (p.impressions ?? 0), 0) };
  });
}

/** A voice profile's opening text: ThoughtOS stores it as markdown with headings and markers. */
export const voiceIntro = (voice: string) =>
  voice
    .split('\n')
    .filter((l) => l.trim() && !/^\s*#/.test(l) && !/^\W*voice profile\b/i.test(l))
    .map((l) => l.replace(/\*\*/g, '').replace(/\[[A-Z ]+\]/g, '').replace(/^[\s\-•*]+/, '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' ');
