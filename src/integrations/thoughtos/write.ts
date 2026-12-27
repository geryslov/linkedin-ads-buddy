import { FunctionsHttpError } from '@supabase/supabase-js';
import { thoughtos } from './client';
import { parsePosts, type DraftPost } from '@/lib/aiPosts';
import type { Publisher } from '@/hooks/usePostsSpace';
import type { Post } from '@/lib/postsSpace';

async function callAi(name: 'create-document' | 'rewrite-section', body: object) {
  const { data, error } = await thoughtos.functions.invoke(name, { body });
  if (error instanceof FunctionsHttpError) {
    const detail = await error.context.json().catch(() => null);
    throw new Error(detail?.error || 'ThoughtOS could not write this. Try again.');
  }
  if (error) throw new Error('ThoughtOS did not answer. Try again.');
  if (!data?.success || !data.content) throw new Error(data?.error || 'ThoughtOS returned no text. Try again.');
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
  return { documentId: crypto.randomUUID(), title: title || b.topic, original: content, ...parsePosts(content, b.writers) };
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

  const posts = await thoughtos.from('posts').upsert(
    batch.posts.map((p) => ({
      id: p.id,
      content: p.content,
      status: 'draft',
      scheduled_date: new Date().toISOString().slice(0, 10),
      publisher_name: writerOf(p).name,
      publisher_role: writerOf(p).role,
      linkedin_url: writerOf(p).linkedin_url,
      created_by: user.id,
      document_id: batch.documentId,
      workspace_id: workspaceId,
    })),
    once,
  );
  if (posts.error) throw posts.error;
}

/** Changes a draft's text, unless someone changed the post since `post` was loaded. Returns the saved version. */
export async function updateDraft(post: Post, content: string): Promise<Post> {
  const user = await currentUser();
  const { data, error } = await thoughtos
    .from('posts')
    .update({ content })
    .eq('id', post.id)
    .eq('status', 'draft')
    .eq('updated_at', post.updated_at)
    .select('updated_at');
  if (error) throw error;
  if (!data.length) throw new Error('This post changed in ThoughtOS since you opened it. Copy your text, then refresh the page.');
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
  return { ...post, content, updated_at: data[0].updated_at };
}
