import { FunctionsHttpError } from '@supabase/supabase-js';
import { thoughtos } from './client';
import { parsePosts, type DraftPost } from '@/lib/aiPosts';
import type { Member, Publisher } from '@/hooks/usePostsSpace';
import { isOpenDraft, postOfSection, type Post, type Section } from '@/lib/postsSpace';

async function askAi(name: 'create-document' | 'rewrite-section' | 'structure-post', body: object) {
  const { data, error } = await thoughtos.functions.invoke(name, { body });
  if (error instanceof FunctionsHttpError) {
    const detail = await error.context.json().catch(() => null);
    throw new Error(detail?.error || 'ThoughtOS could not write this. Try again.');
  }
  if (error) throw new Error('ThoughtOS did not answer. Try again.');
  if (!data?.success) throw new Error(data?.error || 'ThoughtOS returned no text. Try again.');
  return data;
}

async function callAi(name: 'create-document' | 'rewrite-section', body: object) {
  const data = await askAi(name, body);
  if (!data.content) throw new Error('ThoughtOS returned no text. Try again.');
  return data as { title?: string; content: string };
}

async function currentUser() {
  const user = (await thoughtos.auth.getSession()).data.session?.user;
  if (!user) throw new Error('Sign in to ThoughtOS again.');
  return user;
}

export interface Brief {
  topic: string;
  guidance: string;
  websites: string[];
  length: string;
  count: string;
  writers: Publisher[];
}

/** One AI answer. The ids are fixed here, so saving again after a failure adds nothing twice. */
export interface Batch {
  documentId: string;
  title: string;
  original: string;
  appendix: string | null;
  posts: DraftPost[];
}

/** The model often opens with "**Post 1: Hook**", which ThoughtOS hands back as the title. */
const cleanTitle = (t = '') => t.replace(/[*#]/g, '').replace(/^\s*Post\s*\d+\s*[:\-—]?\s*/i, '').trim();

export async function createPosts(b: Brief): Promise<Batch> {
  const { title, content } = await callAi('create-document', {
    topic: b.topic,
    guidance: b.guidance || undefined,
    websiteUrls: b.websites.length ? b.websites : undefined,
    urlStrategy: 'cross',
    length: b.length,
    postCount: b.count,
    publisherProfiles: b.writers.map((w) => ({ name: w.name, linkedinUrl: w.linkedin_url || '', voiceProfile: w.voice_profile || '' })),
  });
  return { documentId: crypto.randomUUID(), title: cleanTitle(title) || b.topic, original: content, ...parsePosts(content, b.writers) };
}

export async function rewritePost(content: string, tone: string, length: string, writer?: Publisher): Promise<string> {
  const { content: text } = await callAi('rewrite-section', {
    content,
    tone,
    length,
    // The rewrite function takes no writer; its free-text guidelines carry the voice instead.
    workspaceSystemPrompt: writer?.voice_profile ? `Write as ${writer.name}. Keep this voice:\n${writer.voice_profile}` : '',
  });
  return text.trim();
}

/** ThoughtOS's structure pass: order, paragraphs and spacing change, the content and voice stay. */
export async function structurePost(content: string, writer?: Publisher): Promise<{ text: string; notes: string[] }> {
  const data = await askAi('structure-post', { content, publisher_name: writer?.name, voice_profile: writer?.voice_profile || undefined });
  if (!data.structured) throw new Error('ThoughtOS returned no text. Try again.');
  return {
    text: data.structured.trim(),
    notes: [data.hook_note, ...(data.changes ?? []).map((c: { note: string }) => c.note)].filter(Boolean),
  };
}

/** Saves one hand-written draft, with no document behind it. Safe to repeat with the same id. */
export async function saveDraft(draft: { id: string; content: string; writer: Publisher }, workspaceId: string) {
  await insertDrafts([draft], null, workspaceId, (await currentUser()).id);
}

/** Saves a document, its sections and one draft post per section, the way ThoughtOS does. */
export async function saveBatch(batch: Batch, workspaceId: string, writers: Publisher[]) {
  const user = await currentUser();
  const writerOf = (p: DraftPost) => writers.find((w) => w.id === p.writerId)!;
  const text = batch.posts.map((p, i) => `Post ${i + 1}\n\nWriter: ${writerOf(p).name}\n\n${p.content}`).join('\n\n');
  const once = { onConflict: 'id', ignoreDuplicates: true };

  const doc = await thoughtos.from('documents').upsert(
    {
      id: batch.documentId,
      title: batch.title,
      content: batch.appendix ? `${text}\n\n${batch.appendix}` : text,
      original_content: batch.original,
      appendix: batch.appendix,
      created_by: user.id,
      status: 'draft',
      workspace_id: workspaceId,
      publisher_ids: [...new Set(batch.posts.map((p) => p.writerId))],
    },
    once,
  );
  if (doc.error) throw doc.error;

  const sections = await thoughtos.from('document_sections').upsert(
    batch.posts.map((p, i) => ({
      id: p.sectionId,
      document_id: batch.documentId,
      section_number: i + 1,
      content: p.content,
      status: 'pending',
      appendix: p.sources,
      publisher_id: p.writerId,
    })),
    once,
  );
  if (sections.error) throw sections.error;

  await insertDrafts(batch.posts.map((p) => ({ id: p.id, content: p.content, writer: writerOf(p) })), batch.documentId, workspaceId, user.id);
}

const writerColumns = (w: Publisher) => ({ publisher_name: w.name, publisher_role: w.role, linkedin_url: w.linkedin_url });

/** Safe to repeat: a draft whose id already exists is left alone. */
async function insertDrafts(drafts: { id: string; content: string; writer: Publisher }[], documentId: string | null, workspaceId: string, userId: string) {
  const { error } = await thoughtos.from('posts').upsert(
    drafts.map((d) => ({
      id: d.id,
      content: d.content,
      status: 'draft',
      scheduled_date: new Date().toISOString().slice(0, 10),
      ...writerColumns(d.writer),
      created_by: userId,
      document_id: documentId,
      workspace_id: workspaceId,
    })),
    { onConflict: 'id', ignoreDuplicates: true },
  );
  if (error) throw error;
}

/** Makes a draft from a document section that has none. The post takes the section's id, so it cannot be made twice. */
export async function draftFromSection(section: Section, writer: Publisher, workspaceId: string) {
  const user = await currentUser();
  await insertDrafts([{ id: section.id, content: section.content, writer }], section.document_id, workspaceId, user.id);
  const { error } = await thoughtos.from('document_sections').update({ publisher_id: writer.id }).eq('id', section.id);
  if (error) throw error;
}

/** Splits a document that has no sections yet into sections and drafts for one writer. */
export async function splitDocument(documentId: string, posts: DraftPost[], writer: Publisher, workspaceId: string) {
  const user = await currentUser();
  const { error } = await thoughtos.from('document_sections').upsert(
    posts.map((p, i) => ({
      id: p.sectionId,
      document_id: documentId,
      section_number: i + 1,
      content: p.content,
      status: 'pending',
      appendix: p.sources,
      publisher_id: writer.id,
    })),
    { onConflict: 'id', ignoreDuplicates: true },
  );
  if (error) throw error;
  await insertDrafts(posts.map((p) => ({ id: p.id, content: p.content, writer })), documentId, workspaceId, user.id);
}

const CHANGED = 'This post changed in ThoughtOS since you opened it. Copy your text, then refresh the page.';

/** Updates a draft, unless it changed since `post` was loaded, and keeps its document section the same. */
async function patchDraft(post: Post, change: Partial<Post>, section: { content?: string; publisher_id?: string }): Promise<Post> {
  // Found before the change, because the section is matched by the old text.
  const linked = post.document_id ? await sectionOf(post) : undefined;
  const { data, error } = await thoughtos
    .from('posts')
    .update(change)
    .eq('id', post.id)
    .eq('status', 'draft')
    .eq('updated_at', post.updated_at)
    .select('updated_at');
  if (error) throw error;
  if (!data.length) throw new Error(CHANGED);
  if (linked) {
    // The post is what gets published, so a failed section update should not read as a failed save.
    const synced = await thoughtos.from('document_sections').update(section).eq('id', linked.id);
    if (synced.error) console.error('[posts] document section not updated:', synced.error);
  }
  return { ...post, ...change, updated_at: data[0].updated_at };
}

async function sectionOf(post: Post): Promise<Section | undefined> {
  const [sections, posts] = await Promise.all([
    thoughtos.from('document_sections').select('id,document_id,section_number,content,publisher_id').eq('document_id', post.document_id!),
    thoughtos.from('posts').select('id,content,document_id').eq('document_id', post.document_id!),
  ]);
  if (sections.error) throw sections.error;
  if (posts.error) throw posts.error;
  const all = sections.data as Section[];
  return all.find((s) => postOfSection(s, all, posts.data as unknown as Post[])?.id === post.id);
}

/** Gives a draft to another writer. */
export const assignDraft = (post: Post, writer: Publisher) => patchDraft(post, writerColumns(writer), { publisher_id: writer.id });

/** Changes a draft's text, unless someone changed the post since `post` was loaded. Returns the saved version. */
export async function updateDraft(post: Post, content: string): Promise<Post> {
  const user = await currentUser();
  const saved = await patchDraft(post, { content }, { content });
  // The change is saved by now, so a failed history row should not read as a failed save.
  const history = await thoughtos.from('post_edit_history').insert({
    post_id: post.id,
    edited_by: user.id,
    edited_by_email: user.email,
    previous_content: post.content,
    new_content: content,
    previous_status: post.status,
    new_status: post.status,
  });
  if (history.error) console.error('[posts] edit history not saved:', history.error);
  return saved;
}

/** LinkedIn may or may not have the post. Trying again could publish it twice. */
export class PublishUnclear extends Error {}

export const LINKEDIN_LIMIT = 3000;

/** Publishes a saved draft to the writer's own LinkedIn profile, now. Returns the link to it. */
export async function publishDraft(post: Post, writer: Publisher): Promise<string | null> {
  const { data: now, error: readError } = await thoughtos
    .from('posts')
    .select('status,schedule_status,published_at,linkedin_post_url,updated_at')
    .eq('id', post.id)
    .single();
  if (readError) throw readError;
  if (now.updated_at !== post.updated_at || !isOpenDraft(now as unknown as Post)) throw new Error(CHANGED);

  const { data, error } = await thoughtos.functions.invoke('linkedin-post', {
    body: { publisherId: writer.id, content: post.content, postId: post.id, mediaUrl: post.media_url },
  });
  // Only a 4xx says for certain that nothing went out.
  if (error instanceof FunctionsHttpError && error.context.status < 500) {
    const detail = await error.context.json().catch(() => null);
    throw new Error(String(detail?.error || 'LinkedIn refused the post.').slice(0, 300));
  }
  if (error || !data?.success) {
    throw new PublishUnclear(`No clear answer from LinkedIn. Check ${writer.name}'s profile before you try again: the post may already be live.`);
  }
  return data.linkedinPostUrl ?? null;
}

/** Edits or deletes a live post on LinkedIn. Both are safe to repeat after an unclear answer. */
async function changeLive(body: { action: 'edit' | 'delete'; postId: string; text?: string; previousText?: string }) {
  const { data, error } = await thoughtos.functions.invoke('linkedin-post', { body });
  if (!error && data?.success) return;
  const detail = error instanceof FunctionsHttpError ? await error.context.json().catch(() => null) : null;
  throw new Error(String(detail?.error || 'No clear answer from LinkedIn. It is safe to try again.').slice(0, 300));
}

/** Replaces the text of a live post on LinkedIn, and in the document it came from. */
export async function editLivePost(post: Post, text: string) {
  // Found before the change, because the section is matched by the old text.
  const linked = post.document_id ? await sectionOf(post) : undefined;
  await changeLive({ action: 'edit', postId: post.id, text, previousText: post.content });
  if (linked) {
    const synced = await thoughtos.from('document_sections').update({ content: text }).eq('id', linked.id);
    if (synced.error) console.error('[posts] document section not updated:', synced.error);
  }
}

/** Deletes a post from LinkedIn for good. ThoughtOS keeps its text and results. */
export const deleteLivePost = (post: Post) => changeLive({ action: 'delete', postId: post.id });

export async function isPlatformAdmin(): Promise<boolean> {
  const userId = (await thoughtos.auth.getSession()).data.session?.user.id;
  if (!userId) return false;
  const { data, error } = await thoughtos.from('user_roles').select('role').eq('user_id', userId);
  if (error) throw error;
  return data.some((r) => r.role === 'admin');
}

/**
 * Deletes a document with its sections and comments. The database refuses while posts point
 * at it, so they are detached first and stay in Posts; if the delete fails they are put back.
 */
export async function deleteDocument(documentId: string) {
  if (!(await isPlatformAdmin())) throw new Error('Only ThoughtOS admins can delete documents.');
  const detached = await thoughtos.from('posts').update({ document_id: null }).eq('document_id', documentId).select('id');
  if (detached.error) throw detached.error;
  const { data, error } = await thoughtos.from('documents').delete().eq('id', documentId).select('id');
  if (!error && data.length) return;
  if (detached.data.length) {
    const back = await thoughtos.from('posts').update({ document_id: documentId }).in('id', detached.data.map((p) => p.id));
    if (back.error) console.error('[posts] posts not put back on the document:', back.error);
  }
  throw error ?? new Error('ThoughtOS did not delete the document.');
}

const MEMBER_CHANGED = 'Nothing was changed. Their access may have changed meanwhile: refresh the page.';

/** Changes what one person may do in a workspace, unless their role changed since it was loaded. */
export async function setMemberRole(member: Member, role: string) {
  const { data, error } = await thoughtos.from('workspace_members').update({ role }).eq('id', member.id).eq('role', member.role).select('id');
  if (error) throw error;
  if (!data.length) throw new Error(MEMBER_CHANGED);
}

/** Takes one person's access to a workspace away. Their account, posts and writer card stay. */
export async function removeMember(member: Member) {
  const { data, error } = await thoughtos.from('workspace_members').delete().eq('id', member.id).select('id');
  if (error) throw error;
  if (!data.length) throw new Error(MEMBER_CHANGED);
}
