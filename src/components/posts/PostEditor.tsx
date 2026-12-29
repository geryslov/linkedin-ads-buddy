import { useState } from 'react';
import { AlignLeft, Loader2, RefreshCw, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { rewritePost, structurePost } from '@/integrations/thoughtos/write';
import type { Publisher } from '@/hooks/usePostsSpace';

export const selectClass =
  'h-8 rounded-md border border-border bg-card px-2 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';

const TONES = ['professional', 'casual', 'bold', 'storytelling', 'data_driven', 'inspirational', 'humorous', 'contrarian'];
const LENGTHS: [string, string][] = [['short', '80 to 120 words'], ['medium', '150 to 250 words'], ['long', '300 to 450 words']];

/** A post's text with an AI structure pass, an AI rewrite and one step back. */
export function PostEditor({ value, onChange, writer, disabled, onBusy }: {
  value: string;
  onChange: (text: string) => void;
  writer?: Publisher;
  disabled?: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const [tone, setTone] = useState('professional');
  const [length, setLength] = useState('medium');
  const [busy, setBusy] = useState<'rewrite' | 'structure' | null>(null);
  const [notes, setNotes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [before, setBefore] = useState<string | null>(null);

  const run = async (kind: 'rewrite' | 'structure') => {
    setBusy(kind);
    onBusy?.(true);
    setError(null);
    try {
      const result = kind === 'structure' ? await structurePost(value, writer) : { text: await rewritePost(value, tone, length, writer), notes: [] };
      setBefore(value);
      setNotes(result.notes);
      onChange(result.text);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
      onBusy?.(false);
    }
  };

  const off = busy !== null || disabled;
  return (
    <div>
      <Textarea
        aria-label="Post text"
        dir="auto"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={off}
        rows={Math.min(18, Math.max(6, value.split('\n').length + 1))}
        className="text-sm leading-relaxed"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => run('structure')} disabled={off || !value.trim()} title="Reorders, splits and spaces the text. It adds nothing and keeps the voice.">
          {busy === 'structure' ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <AlignLeft className="mr-1.5 h-3.5 w-3.5" />}
          {busy === 'structure' ? 'Fixing' : 'Fix structure'}
        </Button>
        <span aria-hidden className="mx-1 h-5 w-px bg-border" />
        <select aria-label="Rewrite tone" className={selectClass} value={tone} onChange={(e) => setTone(e.target.value)} disabled={off}>
          {TONES.map((t) => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1).replace('_', ' ')}</option>)}
        </select>
        <select aria-label="Rewrite length" className={selectClass} value={length} onChange={(e) => setLength(e.target.value)} disabled={off}>
          {LENGTHS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <Button size="sm" variant="outline" onClick={() => run('rewrite')} disabled={off || !value.trim()}>
          {busy === 'rewrite' ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
          {busy === 'rewrite' ? 'Rewriting' : 'Rewrite'}
        </Button>
        {before !== null && !off && (
          <Button size="sm" variant="ghost" onClick={() => { onChange(before); setBefore(null); setNotes([]); }}>
            <Undo2 className="mr-1.5 h-3.5 w-3.5" /> Undo
          </Button>
        )}
      </div>
      {notes.length > 0 && !off && (
        <ul aria-label="What changed" className="mt-3 list-disc space-y-1 pl-5 text-[13px] text-text-2">
          {notes.map((n) => <li key={n} dir="auto">{n}</li>)}
        </ul>
      )}
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </div>
  );
}
