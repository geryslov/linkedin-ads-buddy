import { useState } from 'react';
import { Loader2, RefreshCw, Undo2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { rewritePost } from '@/integrations/thoughtos/write';
import type { Publisher } from '@/hooks/usePostsSpace';

export const selectClass =
  'h-8 rounded-md border border-border bg-card px-2 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60';

const TONES = ['professional', 'casual', 'bold', 'storytelling', 'data_driven', 'inspirational', 'humorous', 'contrarian'];
const LENGTHS: [string, string][] = [['short', '80 to 120 words'], ['medium', '150 to 250 words'], ['long', '300 to 450 words']];

/** A post's text with an AI rewrite and one step back. */
export function PostEditor({ value, onChange, writer, disabled, onBusy }: {
  value: string;
  onChange: (text: string) => void;
  writer?: Publisher;
  disabled?: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const [tone, setTone] = useState('professional');
  const [length, setLength] = useState('medium');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [before, setBefore] = useState<string | null>(null);

  const rewrite = async () => {
    setBusy(true);
    onBusy?.(true);
    setError(null);
    try {
      const text = await rewritePost(value, tone, length, writer);
      setBefore(value);
      onChange(text);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  };

  const off = busy || disabled;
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
        <select aria-label="Rewrite tone" className={selectClass} value={tone} onChange={(e) => setTone(e.target.value)} disabled={off}>
          {TONES.map((t) => <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1).replace('_', ' ')}</option>)}
        </select>
        <select aria-label="Rewrite length" className={selectClass} value={length} onChange={(e) => setLength(e.target.value)} disabled={off}>
          {LENGTHS.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
        <Button size="sm" variant="outline" onClick={rewrite} disabled={off || !value.trim()}>
          {busy ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />}
          {busy ? 'Rewriting' : 'Rewrite'}
        </Button>
        {before !== null && !off && (
          <Button size="sm" variant="ghost" onClick={() => { onChange(before); setBefore(null); }}>
            <Undo2 className="mr-1.5 h-3.5 w-3.5" /> Undo rewrite
          </Button>
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
    </div>
  );
}
