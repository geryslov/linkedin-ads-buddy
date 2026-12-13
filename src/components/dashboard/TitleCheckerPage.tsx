import { useState, useCallback } from 'react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { WidgetCard, EmptyState, StatusPill } from './widgets';
import { Loader2, Search, Crown, Tag, Info, ArrowRight } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';
import { useToast } from '@/hooks/use-toast';

// Classification comes from LinkedIn's targeting workbook (`taxonomy` on each row, added by
// the edge function). LinkedIn's API never fills isSuperTitle / parentSuperTitle for titles.
type TitleKind = 'super' | 'standard' | 'generic' | 'unmapped';

interface TitleResult {
  id: string;
  urn: string;
  name: string;
  targetable: boolean;
  kind: TitleKind;
  superTitle: string | null;
  jobFunction: string | null;
  /** True when the function came from LinkedIn's API because the workbook has none. */
  jobFunctionFromApi: boolean;
}

const norm = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9+#]+/g, ' ').trim();

function classify(title: any): TitleResult {
  const tx = title.taxonomy as { superTitle: string; jobFunction: string | null } | null;
  const rawSuper = tx?.superTitle ?? null;
  let kind: TitleKind;
  let superTitle: string | null = null;
  if (!rawSuper || rawSuper === '#N/A') kind = 'unmapped';
  else if (rawSuper === 'Flagged-Title') kind = 'generic';
  else {
    superTitle = rawSuper;
    kind = norm(rawSuper) === norm(title.name || '') ? 'super' : 'standard';
  }
  const apiFunction: string | null = title.jobFunction?.name ?? null;
  return {
    id: title.id || '',
    urn: title.urn || '',
    name: title.name || '',
    targetable: title.targetable !== false,
    kind,
    superTitle,
    jobFunction: tx?.jobFunction ?? apiFunction,
    jobFunctionFromApi: !tx?.jobFunction && !!apiFunction,
  };
}

const KIND_PILL: Record<TitleKind, { tone: 'info' | 'neutral' | 'warning'; label: string; note: string }> = {
  super: { tone: 'info', label: 'Super Title', note: 'A super title itself — targets everyone grouped under it.' },
  standard: { tone: 'neutral', label: 'Standard Title', note: 'Specific role — more precise targeting.' },
  generic: { tone: 'warning', label: 'Generic Title', note: 'LinkedIn flags this as too generic: no super title or function grouping.' },
  unmapped: { tone: 'neutral', label: 'No Super Title', note: "LinkedIn's workbook gives this title no super title." },
};

interface TitleCheckerPageProps {
  accessToken: string | null;
  selectedAccount: string | null;
}

export function TitleCheckerPage({ accessToken, selectedAccount }: TitleCheckerPageProps) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<TitleResult[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const { toast } = useToast();

  const handleSearch = useCallback(async () => {
    if (!accessToken) {
      toast({
        title: 'Not authenticated',
        description: 'Please connect your LinkedIn account first.',
        variant: 'destructive',
      });
      return;
    }

    if (query.trim().length < 2) {
      toast({
        title: 'Query too short',
        description: 'Please enter at least 2 characters to search.',
        variant: 'destructive',
      });
      return;
    }

    setIsLoading(true);
    setError(null);
    setResults([]);
    setHasSearched(true);

    try {
      const { data, error: fnError } = await supabase.functions.invoke('linkedin-api', {
        body: {
          action: 'search_job_titles',
          accessToken,
          params: {
            query: query.trim(),
            accountId: selectedAccount,
          },
        },
      });

      if (fnError) {
        throw fnError;
      }

      if (data.error) {
        setError(data.error);
        setResults([]);
      } else {
        const processedResults: TitleResult[] = (data.titles || []).map(classify);

        setResults(processedResults);

        if (processedResults.length === 0) {
          toast({
            title: 'No results',
            description: `No job titles found matching "${query}"`,
          });
        }
      }
    } catch (err) {
      console.error('[TitleChecker] Error:', err);
      setError(err instanceof Error ? err.message : 'Failed to search job titles');
    } finally {
      setIsLoading(false);
    }
  }, [accessToken, query, selectedAccount, toast]);

  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleSearch();
    }
  };

  const superTitleCount = results.filter(t => t.kind === 'super').length;
  const standardTitleCount = results.filter(t => t.kind === 'standard').length;
  const otherCount = results.length - superTitleCount - standardTitleCount;

  return (
    <div className="space-y-4">
      <WidgetCard
        title="Title Checker"
        subtitle="See where a LinkedIn job title sits: title → super title → job function"
        toolbar={
          results.length > 0 ? (
            <div className="flex items-center gap-2">
              <StatusPill tone="info" label={`${superTitleCount} Super`} />
              <StatusPill tone="neutral" label={`${standardTitleCount} Standard`} />
              {otherCount > 0 && <StatusPill tone="warning" label={`${otherCount} Ungrouped`} />}
            </div>
          ) : undefined
        }
      >
        <div className="space-y-4">
          {/* Explainer */}
          <div className="rounded-lg bg-secondary/50 border border-border/60 px-4 py-3 flex gap-3">
            <Info className="h-4 w-4 text-muted-foreground shrink-0 mt-0.5" />
            <div className="text-xs text-muted-foreground space-y-1">
              <p>
                <Crown className="h-3 w-3 text-primary inline mr-1" />
                <strong className="text-foreground">Super Titles</strong> are LinkedIn's broad groupings
                (e.g. "Engineer", "Executive Director") — wider audience.
              </p>
              <p>
                <Tag className="h-3 w-3 text-muted-foreground inline mr-1" />
                <strong className="text-foreground">Standard Titles</strong> are specific roles
                (e.g. "Software Engineer", "Marketing Manager") — more precise targeting.
              </p>
              <p>
                Grouping and job function come from LinkedIn's targeting workbook. Generic titles
                like "Manager" or "Director" are flagged by LinkedIn and sit in no group.
              </p>
            </div>
          </div>

          {/* Search input */}
          <div className="flex gap-2">
            <Input
              placeholder="Enter job title (e.g., Engineer, Marketing Manager, CEO)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyPress={handleKeyPress}
              disabled={isLoading}
              className="flex-1 h-9"
            />
            <Button
              onClick={handleSearch}
              disabled={isLoading || !accessToken || query.trim().length < 2}
              className="h-9"
            >
              {isLoading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Searching...
                </>
              ) : (
                <>
                  <Search className="mr-2 h-4 w-4" />
                  Check
                </>
              )}
            </Button>
          </div>

          {/* Error Display */}
          {error && (
            <div className="flex items-center gap-2 px-3 py-2 bg-destructive/[0.06] border border-destructive/20 text-destructive rounded-lg">
              <span className="text-sm">{error}</span>
            </div>
          )}

          {/* Results */}
          {results.length > 0 && (
            <div className="space-y-2 max-h-[600px] overflow-y-auto">
              {results.map((title, index) => (
                <div
                  key={title.urn || index}
                  className="px-4 py-3 rounded-lg border border-border/70 bg-card transition-colors hover:border-primary/25"
                  style={{ boxShadow: 'var(--shadow-xs)' }}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex-1 min-w-0">
                      {/* Title name and type */}
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <span className="font-semibold text-sm text-foreground">{title.name}</span>
                        <StatusPill tone={KIND_PILL[title.kind].tone} label={KIND_PILL[title.kind].label} />
                      </div>

                      {/* Description */}
                      <p className="mt-1.5 text-xs text-muted-foreground">{KIND_PILL[title.kind].note}</p>

                      {/* Super title → job function */}
                      <div className="mt-1.5 flex items-center gap-1.5 text-xs flex-wrap">
                        {title.kind === 'standard' && title.superTitle && (
                          <>
                            <span className="text-muted-foreground">Belongs to</span>
                            <ArrowRight className="h-3 w-3 text-muted-foreground/60" />
                            <span className="inline-flex items-center gap-1 bg-primary/[0.06] border border-primary/10 px-1.5 py-0.5 rounded font-medium text-primary">
                              <Crown className="h-3 w-3" />
                              {title.superTitle}
                            </span>
                            <ArrowRight className="h-3 w-3 text-muted-foreground/60" />
                          </>
                        )}
                        <span className="text-muted-foreground">Function</span>
                        <span className="font-medium text-foreground">
                          {title.jobFunction ?? 'None in LinkedIn\'s workbook'}
                        </span>
                        {title.jobFunctionFromApi && (
                          <span className="text-muted-foreground">(from LinkedIn API — workbook has none)</span>
                        )}
                      </div>

                      {/* URN Reference */}
                      <div className="mt-2 text-[11px] text-muted-foreground font-mono bg-muted px-2 py-0.5 rounded w-fit">
                        {title.urn}
                      </div>
                    </div>

                    {/* Targetable */}
                    {title.targetable && <StatusPill tone="success" label="Targetable" className="shrink-0" />}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* No Results State */}
          {hasSearched && !isLoading && !error && results.length === 0 && (
            <EmptyState
              icon={Search}
              title="No matching titles"
              description={`No job titles found matching "${query}". Try a broader term.`}
            />
          )}
        </div>
      </WidgetCard>
    </div>
  );
}
