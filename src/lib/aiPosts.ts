/** Splits what ThoughtOS's `create-document` returns into posts, by the same rules ThoughtOS uses. */

export interface Writer {
  id: string;
  name: string;
}
export interface DraftPost {
  id: string;
  sectionId: string;
  content: string;
  writerId: string;
  /** The sources the AI listed for this post. */
  sources: string | null;
}

const APPENDIX = [
  /(?:^|\n)\s*(?:#{1,3}\s*)?(?:📎\s*)?\**appendix\**[:\s\-—]*[^\n]*\n/i,
  /(?:^|\n)\s*(?:#{1,3}\s*)?(?:Sources?\s*(?:&|and)?\s*References?|References?\s*(?:&|and)?\s*Sources?)[:\s\-—]*[^\n]*\n/i,
];

function splitAppendix(text: string): { body: string; appendix: string | null } {
  for (const re of APPENDIX) {
    const m = text.match(re);
    if (m?.index !== undefined) return { body: text.slice(0, m.index).trim(), appendix: text.slice(m.index).trim() };
  }
  return { body: text.trim(), appendix: null };
}

/** The sources for one post, when the appendix lists them per post. */
function appendixFor(appendix: string | null, n: number): string | null {
  return appendix?.match(new RegExp(`Post\\s*${n}\\b\\s*:?[^\\n]*\\n([\\s\\S]*?)(?=Post\\s*\\d+\\s*:|$)`, 'i'))?.[1]?.trim() || null;
}

const isPostMarker = (line: string) => /^Post\s*#?\s*\d+\b/i.test(line.trim().replace(/^[#>*_`~\-\s]+/, ''));
const isSources = (line: string) => /^(data\s*sources?|references?|sources?:)/i.test(line.trim());

function sections(body: string): string[] {
  const out: string[][] = [];
  let skipping = false;
  for (const line of body.split('\n')) {
    if (isPostMarker(line)) {
      out.push([]);
      skipping = false;
    } else if (isSources(line)) {
      skipping = true;
    } else if (!skipping && out.length) {
      out[out.length - 1].push(line);
    }
  }
  // Drop the "---" rules the model puts between posts.
  const posts = out.map((l) => l.join('\n').replace(/(\n\s*-{3,}\s*)+$/, '').replace(/^(\s*-{3,}\s*\n)+/, '').trim()).filter(Boolean);
  return posts.length ? posts : body ? [body] : [];
}

export function parsePosts(text: string, writers: Writer[]): { posts: DraftPost[]; appendix: string | null } {
  const { body, appendix } = splitAppendix(text);
  const posts = sections(body).map((raw, i) => {
    const label = raw.match(/^[\s#*]*Writer\s*[:\-—][\s*]*([^\n*]+)\**[^\n]*\n?/i);
    const name = label?.[1].trim().toLowerCase();
    const writer = (name && writers.find((w) => w.name.toLowerCase().includes(name))) || writers[i % writers.length];
    return {
      id: crypto.randomUUID(),
      sectionId: crypto.randomUUID(),
      content: label ? raw.slice(label[0].length).trim() : raw,
      writerId: writer.id,
      sources: appendixFor(appendix, i + 1),
    };
  });
  return { posts, appendix };
}
