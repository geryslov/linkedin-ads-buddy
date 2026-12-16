import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Loader2, PlusCircle, MinusCircle, RefreshCw, Search } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import type { TargetingEntity } from '@/hooks/useSavedAudiences';
import type { AccountTargetingList } from '../../../supabase/functions/linkedin-api/account-lists';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  accountId: string | null;
  accessToken: string | null;
  mode: 'append' | 'replace' | 'exclude' | 'remove';
  onSelect: (entities: TargetingEntity[], mode: 'append' | 'exclude') => void;
}

export function AccountListPicker({ open, onOpenChange, accountId, accessToken, mode, onSelect }: Props) {
  const [lists, setLists] = useState<AccountTargetingList[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [listMode, setListMode] = useState<'append' | 'exclude'>('append');

  useEffect(() => {
    if (!open) return;
    setListMode(mode === 'exclude' ? 'exclude' : 'append');
  }, [open, mode]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setSelected([]); setLists([]); setQuery(''); setCategory('all'); setError(''); setNotice('');
    if (!accountId || !accessToken) { setLoading(false); setError('Select an account and connect LinkedIn.'); return; }
    setLoading(true);
    const load = async () => {
      try {
        const { data, error: invokeError } = await supabase.functions.invoke('linkedin-api', {
          body: { action: 'get_account_targeting_lists', accessToken, params: { accountId } },
        });
        if (invokeError) {
          const response = (invokeError as { context?: Response }).context;
          const body = response ? await response.clone().json().catch(() => undefined) : undefined;
          throw new Error(body?.error || body?.message || invokeError.message);
        }
        if (data?.error) throw new Error(data.error);
        if (!Array.isArray(data?.lists)) throw new Error('Account lists are unavailable. Please try again shortly.');
        if (cancelled) return;
        setLists(data.lists);
        setNotice([data.truncated ? 'LinkedIn returned only part of the account’s lists.' : '', data.metadataUnavailable ? 'Company/contact type details are unavailable for some lists; their names and targeting remain available.' : ''].filter(Boolean).join(' '));
      } catch (err) { if (!cancelled) setError((err as Error).message); }
      finally { if (!cancelled) setLoading(false); }
    };
    void load();
    return () => { cancelled = true; };
  }, [open, accountId, accessToken, revision]);

  const visible = lists.filter(list => (category === 'all' || list.category === category) && list.name.toLowerCase().includes(query.toLowerCase()));
  const categories = [...new Set(lists.map(list => list.category))].sort();
  const selectedLists = lists.filter(list => list.targetable && selected.includes(list.urn));

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="max-w-2xl w-[calc(100%_-_2rem)] max-h-[85dvh] overflow-hidden flex flex-col data-[state=open]:animate-none data-[state=closed]:animate-none">
      <DialogHeader>
        <DialogTitle>Account lists</DialogTitle>
        <DialogDescription>Contact, company and third-party audiences · Account {accountId || '—'}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={listMode === 'append' ? 'default' : 'outline'} size="sm" onClick={() => setListMode('append')}><PlusCircle className="mr-2 h-4 w-4" />Include</Button>
        <Button variant={listMode === 'exclude' ? 'default' : 'outline'} size="sm" onClick={() => setListMode('exclude')}><MinusCircle className="mr-2 h-4 w-4" />Exclude</Button>
        <Button className="ml-auto" variant="ghost" size="icon" aria-label="Refresh account lists" disabled={loading} onClick={() => setRevision(v => v + 1)}><RefreshCw className="h-4 w-4" /></Button>
      </div>
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1"><Search className="absolute left-3 top-3 h-4 w-4 text-muted-foreground" /><Input aria-label="Search account lists" placeholder="Search lists…" value={query} onChange={e => setQuery(e.target.value)} className="pl-9" /></div>
        <Select value={category} onValueChange={setCategory}><SelectTrigger className="sm:w-56" aria-label="List type"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All list types</SelectItem>{categories.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}</SelectContent></Select>
      </div>
      {notice && <p className="text-xs text-muted-foreground" role="status">{notice}</p>}
      <div className="min-h-48 overflow-y-auto border-y border-border divide-y divide-border" aria-busy={loading}>
        {loading ? <div className="py-12 flex justify-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading account lists…</div>
          : error ? <p role="alert" className="py-8 text-sm text-destructive">{error}</p>
          : !visible.length ? <p className="py-10 text-sm text-center text-muted-foreground">{lists.length ? 'No lists match your search.' : 'No contact, company or third-party lists are available in this account.'}</p>
          : visible.map(list => <label key={list.urn} className={`flex items-start gap-3 py-3 pr-2 ${list.targetable ? 'cursor-pointer' : 'opacity-60'}`}>
            <Checkbox className="mt-1 shrink-0" aria-label={list.name} checked={selected.includes(list.urn)} disabled={!list.targetable} onCheckedChange={checked => setSelected(prev => checked === true ? [...new Set([...prev, list.urn])] : prev.filter(urn => urn !== list.urn))} />
            <span className="flex-1 min-w-0"><span className="block text-sm font-medium break-words">{list.name}</span><span className="text-xs text-muted-foreground">{list.category}{list.memberCount !== undefined ? ` · ${list.memberCount.toLocaleString()} members` : ''}</span>{!list.targetable && <span className="block text-xs text-destructive">Unavailable for campaign targeting</span>}</span>
            <Badge variant="outline" className="shrink-0 text-xs">{list.status.toLowerCase().replace(/_/g, ' ')}</Badge>
          </label>)}
      </div>
      <DialogFooter className="gap-2 items-center">
        <span className="sm:mr-auto text-sm text-muted-foreground">{selectedLists.length} selected</span>
        <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
        <Button disabled={!selectedLists.length || loading} onClick={() => {
          onSelect(selectedLists.map(list => ({ id: list.id, urn: list.urn, name: list.name, facet: list.facet, type: 'audienceMatchingSegments', targetable: list.targetable })), listMode);
          onOpenChange(false);
        }}>{listMode === 'append' ? 'Include' : 'Exclude'} selected lists</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}