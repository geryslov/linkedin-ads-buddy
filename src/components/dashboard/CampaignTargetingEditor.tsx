import { useState, useCallback, useEffect, useRef } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Separator } from '@/components/ui/separator';
import { Tooltip, TooltipContent, TooltipTrigger, TooltipProvider } from '@/components/ui/tooltip';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useToast } from '@/hooks/use-toast';
import { supabase } from '@/integrations/supabase/client';
import { useSavedAudiences, TargetingEntity } from '@/hooks/useSavedAudiences';
import { SaveAudienceDialog } from './SaveAudienceDialog';
import { BulkImportDialog } from './BulkImportDialog';
import { CampaignSearchSelect } from './CampaignSearchSelect';
import { AccountListPicker } from './AccountListPicker';
import { TargetingChangeReport, describeMove, type TargetingMove, type TargetingRemoval } from './TargetingChangeReport';
import {
  Search,
  Plus,
  X,
  Briefcase,
  Building2,
  Sparkles,
  ShoppingCart,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Replace,
  PlusCircle,
  MinusCircle,
  Trash2,
  Save,
  FolderOpen,
  Upload,
  ChevronDown,
  Info,
  Megaphone,
  Factory,
  Globe,
} from 'lucide-react';

const LOCATION_FACET = 'urn:li:adTargetingFacet:locations';

interface Campaign {
  id: string;
  name: string;
  status: string;
}

// supabase-js hides the response body behind a generic "non-2xx status code".
// FunctionsHttpError carries the Response on `.context` — read the real reason.
async function readInvokeError(error: unknown): Promise<string> {
  const fallback = error instanceof Error ? error.message : 'The request failed.';
  const ctx = (error as { context?: unknown })?.context;
  if (ctx && typeof (ctx as Response).json === 'function') {
    try {
      const body = await (ctx as Response).clone().json();
      if (body?.message) return body.message;
      if (body?.error) return body.errorCode ? `${body.error} (${body.errorCode})` : body.error;
    } catch {
      try {
        const text = await (ctx as Response).clone().text();
        if (text) return text.slice(0, 300);
      } catch { /* ignore */ }
    }
  }
  return fallback;
}

// Per-facet capacity info returned by the backend (LinkedIn caps each facet at 100 values).
interface FacetStat {
  facet: string;
  existing: number;
  requested: number;
  willAdd: number;
  total: number;
  room: number;
  overLimit: boolean;
  dropped: number;
  willRemove?: number;
  notIncluded?: number;
}

interface TargetingUpdateResult {
  campaignId: string;
  success: boolean;
  message: string;
  errorCode?: string;
  accountId?: string;
  facets?: FacetStat[];
  moves?: TargetingMove[];
  removals?: TargetingRemoval[];
  rejectedFacets?: string[];
}

const facetLabel = (facet: string) => {
  const key = facet.split(':').pop() || facet;
  return key.charAt(0).toUpperCase() + key.slice(1);
};


type UpdateMode = 'append' | 'replace' | 'exclude' | 'remove';
type ReportMode = 'add' | 'replace' | 'exclude' | 'remove';

interface CampaignTargetingEditorProps {
  accessToken: string | null;
  selectedAccount: string | null;
  campaigns: Campaign[];
  canWrite: boolean;
  onRefreshCampaigns: () => void;
}

export function CampaignTargetingEditor({ 
  accessToken, 
  selectedAccount, 
  campaigns,
  canWrite,
  onRefreshCampaigns 
}: CampaignTargetingEditorProps) {
  const { toast } = useToast();
  
  // Search state
  const [searchType, setSearchType] = useState<'titles' | 'skills' | 'companies' | 'industries' | 'locations'>('titles');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<TargetingEntity[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  
  // Selection cart
  const [selectedEntities, setSelectedEntities] = useState<TargetingEntity[]>([]);
  
  // Campaign targeting state - now supports multiple campaigns
  const [selectedCampaignIds, setSelectedCampaignIds] = useState<string[]>([]);
  const [updateMode, setUpdateMode] = useState<UpdateMode>('append');
  const [isUpdating, setIsUpdating] = useState(false);

  // LinkedIn caps each targeting facet at 100 values per campaign — capacity UX
  const [fillToLimit, setFillToLimit] = useState(false);
  const [applyResults, setApplyResults] = useState<TargetingUpdateResult[] | null>(null);
  // Snapshot of names + mode at apply time: the selection is cleared after a successful run.
  const [reportContext, setReportContext] = useState<{ names: Record<string, string>; mode: ReportMode }>({ names: {}, mode: 'add' });
  const [preflight, setPreflight] = useState<TargetingUpdateResult[] | null>(null);
  const [isPreflighting, setIsPreflighting] = useState(false);
  const [showPreflightDetail, setShowPreflightDetail] = useState(false);
  const preflightDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  
  
  
  // Saved audiences
  const { audiences, isLoading: isLoadingAudiences, fetchAudiences, saveAudience, deleteAudience } = useSavedAudiences(selectedAccount);
  const [showSaveDialog, setShowSaveDialog] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  
  // Bulk import
  const [showBulkImport, setShowBulkImport] = useState(false);
  const [showBulkSkillsImport, setShowBulkSkillsImport] = useState(false);
  const [showBulkCompanyImport, setShowBulkCompanyImport] = useState(false);
  const [showBulkIndustryImport, setShowBulkIndustryImport] = useState(false);
  const [showBulkLocationImport, setShowBulkLocationImport] = useState(false);
  const [showAccountLists, setShowAccountLists] = useState(false);

  // Skill suggestions
  const [skillSuggestions, setSkillSuggestions] = useState<TargetingEntity[]>([]);
  const [isFetchingSuggestions, setIsFetchingSuggestions] = useState(false);
  const suggestionsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Title suggestions
  const [titleSuggestions, setTitleSuggestions] = useState<TargetingEntity[]>([]);
  const [isFetchingTitleSuggestions, setIsFetchingTitleSuggestions] = useState(false);
  const titleSuggestionsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Audience size estimate
  const [audienceCount, setAudienceCount] = useState<{ total: number; active: number } | null>(null);
  const [isFetchingAudienceCount, setIsFetchingAudienceCount] = useState(false);
  const audienceCountDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  
  // Fetch saved audiences when account changes
  useEffect(() => {
    if (selectedAccount) {
      fetchAudiences();
    }
  }, [selectedAccount, fetchAudiences]);

  useEffect(() => {
    setSelectedEntities([]);
    setSelectedCampaignIds([]);
    setApplyResults(null);
    setPreflight(null);
  }, [selectedAccount]);

  // Note: mode is always user-controlled. "Add" merges companies/industries into the
  // campaign's existing facet as an OR (widening the audience), so a one-off company
  // request can be added on top of an existing company list without narrowing it.

  
  const handleSearch = useCallback(async () => {
    if (!accessToken || !searchQuery.trim()) {
      toast({ 
        title: 'Enter a search query', 
        description: 'Type at least 2 characters to search.', 
        variant: 'destructive' 
      });
      return;
    }
    
    if (searchQuery.trim().length < 2) {
      toast({ 
        title: 'Query too short', 
        description: 'Enter at least 2 characters.', 
        variant: 'destructive' 
      });
      return;
    }
    
    setIsSearching(true);
    setSearchError(null);
    
    try {
      const action = searchType === 'titles'
        ? 'search_job_titles'
        : searchType === 'skills'
          ? 'search_skills'
          : searchType === 'companies'
            ? 'search_companies'
            : searchType === 'locations'
              ? 'search_targeting_entities'
              : 'search_industries';
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: { 
          action, 
          accessToken,
          params: searchType === 'locations'
            ? { facet: LOCATION_FACET, query: searchQuery.trim() }
            : { query: searchQuery.trim() }
        }
      });
      
      if (error) throw error;
      
      const items = searchType === 'titles'
        ? data.titles
        : searchType === 'skills'
          ? data.skills
          : searchType === 'companies'
            ? data.companies
            : searchType === 'locations'
              ? data.entities
              : data.industries;
      const entities: TargetingEntity[] = (items || []).map((item: any) => ({
        id: item.id,
        urn: item.urn,
        name: item.name,
        type: searchType === 'titles' ? 'title' : searchType === 'skills' ? 'skill' : searchType === 'companies' ? 'company' : searchType === 'locations' ? 'location' : 'industry',
        targetable: item.targetable,
      }));
      
      setSearchResults(entities);
      
      if (entities.length === 0) {
        toast({ title: 'No results', description: `No ${searchType} found for "${searchQuery}".` });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Search failed';
      setSearchError(message);
      toast({ title: 'Search Error', description: message, variant: 'destructive' });
    } finally {
      setIsSearching(false);
    }
  }, [accessToken, searchQuery, searchType, toast]);
  
  const handleKeyPress = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleSearch();
  };
  
  const addToSelection = (entity: TargetingEntity) => {
    if (updateMode === 'remove' && entity.type !== 'title') {
      toast({ title: 'Job titles only', description: 'Remove mode deletes titles from inclusions. Switch mode to add other targeting.' });
      return;
    }
    if (selectedEntities.some(e => e.urn === entity.urn)) {
      toast({ title: 'Already selected', description: `${entity.name} is already in your selection.` });
      return;
    }
    setSelectedEntities(prev => [...prev, entity]);
    toast({ title: 'Added', description: `${entity.name} added to selection.` });
  };
  
  const addMultipleToSelection = (entities: TargetingEntity[]) => {
    const allowed = updateMode === 'remove' ? entities.filter(e => e.type === 'title') : entities;
    const newEntities = allowed.filter(e => !selectedEntities.some(s => s.urn === e.urn));
    if (newEntities.length === 0) {
      toast({
        title: updateMode === 'remove' && allowed.length === 0 ? 'Job titles only' : 'All already selected',
        description: updateMode === 'remove' && allowed.length === 0 ? 'Remove mode accepts job titles only.' : undefined,
      });
      return;
    }
    setSelectedEntities(prev => [...prev, ...newEntities]);
    const skipped = entities.length - allowed.length;
    toast({
      title: 'Added',
      description: `${newEntities.length} ${updateMode === 'remove' ? 'title' : 'item'}${newEntities.length === 1 ? '' : 's'} added to selection.${skipped ? ` ${skipped} non-title item(s) skipped.` : ''}`,
    });
  };
  
  const removeFromSelection = (urn: string) => {
    setSelectedEntities(prev => prev.filter(e => e.urn !== urn));
  };
  
  const clearSelection = () => {
    setSelectedEntities([]);
  };

  const changeUpdateMode = (mode: UpdateMode) => {
    setUpdateMode(mode);
    setApplyResults(null);
    setPreflight(null);
    if (mode === 'remove') {
      const nonTitleCount = selectedEntities.filter(e => e.type !== 'title').length;
      if (nonTitleCount > 0) {
        toast({ title: 'Non-title items left out', description: `${nonTitleCount} item(s) were removed from this selection because Remove accepts job titles only.` });
      }
      setSearchType('titles');
      setSearchResults([]);
      setSearchError(null);
      setSelectedEntities(prev => prev.filter(e => e.type === 'title'));
      setSkillSuggestions([]);
      setAudienceCount(null);
      setFillToLimit(false);
    }
  };
  
  // Bulk import handler
  const handleBulkResolve = async (titles: string[]): Promise<{ results: TargetingEntity[]; notFound: string[] }> => {
    if (!accessToken) {
      return { results: [], notFound: titles };
    }
    
    try {
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: { 
          action: 'bulk_search_titles', 
          accessToken,
          params: { titles }
        }
      });
      
      if (error) throw error;
      
      return {
        results: data.results || [],
        notFound: data.notFound || [],
      };
    } catch (err) {
      toast({ title: 'Bulk resolve failed', variant: 'destructive' });
      return { results: [], notFound: titles };
    }
  };
  
  // Bulk skills resolve handler
  const handleBulkSkillsResolve = async (skills: string[]): Promise<{ results: TargetingEntity[]; notFound: string[] }> => {
    if (!accessToken) return { results: [], notFound: skills };
    try {
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: {
          action: 'bulk_search_skills',
          accessToken,
          params: { skills }
        }
      });
      if (error) throw error;
      return { results: data.results || [], notFound: data.notFound || [] };
    } catch (err) {
      toast({ title: 'Bulk resolve failed', variant: 'destructive' });
      return { results: [], notFound: skills };
    }
  };

  // Companies / industries have no bulk endpoint, and LinkedIn rejects a typeahead
  // query longer than 100 chars — so resolve one name at a time, a few in parallel.
  const resolveEntityList = async (
    names: string[],
    kind: 'companies' | 'industries' | 'locations',
  ): Promise<{ results: TargetingEntity[]; notFound: string[] }> => {
    if (!accessToken) return { results: [], notFound: names };
    const action = kind === 'companies' ? 'search_companies' : kind === 'locations' ? 'search_targeting_entities' : 'search_industries';
    const key = kind === 'locations' ? 'entities' : kind;
    const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
    const found: TargetingEntity[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();

    const lookup = async (name: string) => {
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: {
          action,
          accessToken,
          params: kind === 'locations'
            ? { facet: LOCATION_FACET, query: name.slice(0, 90) }
            : { query: name.slice(0, 90) },
        },
      });
      if (error) throw error;
      const list = (data?.[key] || data?.results || []) as TargetingEntity[];
      if (!list.length) return null;
      return (
        list.find(r => norm(r.name || '') === norm(name)) ||
        list.find(r => norm(r.name || '').startsWith(norm(name))) ||
        list[0]
      );
    };

    const CHUNK = 4;
    for (let i = 0; i < names.length; i += CHUNK) {
      const settled = await Promise.all(
        names.slice(i, i + CHUNK).map(async (n) => {
          try {
            return { n, hit: await lookup(n) };
          } catch {
            return { n, hit: null };
          }
        }),
      );
      for (const { n, hit } of settled) {
        if (hit && !seen.has(hit.urn)) {
          seen.add(hit.urn);
          found.push({ ...hit, type: kind === 'companies' ? 'company' : kind === 'locations' ? 'location' : 'industry' });
        } else if (!hit) {
          missing.push(n);
        }
      }
    }
    return { results: found, notFound: missing };
  };


  // Fetch skill suggestions: uses selected skills if any, otherwise derives from selected titles
  const fetchSkillSuggestions = useCallback(async (selectedSkills: TargetingEntity[], selectedTitles: TargetingEntity[]) => {
    if (!accessToken || (selectedSkills.length === 0 && selectedTitles.length === 0)) {
      setSkillSuggestions([]);
      return;
    }
    setIsFetchingSuggestions(true);
    try {
      const excludeUrns = selectedSkills.map(s => s.urn);
      let data: any, error: any;

      if (selectedSkills.length > 0) {
        // Suggest more skills based on existing selected skills
        const skillNames = selectedSkills.map(s => s.name);
        ({ data, error } = await supabase.functions.invoke('linkedin-api', {
          body: { action: 'get_skill_suggestions', accessToken, params: { skillNames, excludeUrns } }
        }));
      } else {
        // Derive skill suggestions from the job titles in the selection
        const titleNames = selectedTitles.map(t => t.name);
        ({ data, error } = await supabase.functions.invoke('linkedin-api', {
          body: { action: 'get_skills_for_titles', accessToken, params: { titleNames, excludeUrns } }
        }));
      }

      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      setSkillSuggestions((data.suggestions || []).map((s: any) => ({
        id: s.id, urn: s.urn, name: s.name, type: 'skill' as const, targetable: s.targetable,
      })));
    } catch (err) {
      console.error('[fetchSkillSuggestions] error:', err);
      setSkillSuggestions([]);
    } finally {
      setIsFetchingSuggestions(false);
    }
  }, [accessToken]);

  // Auto-refresh skill suggestions when selection changes (debounced)
  useEffect(() => {
    if (suggestionsDebounceRef.current) clearTimeout(suggestionsDebounceRef.current);
    if (updateMode === 'remove') {
      setSkillSuggestions([]);
      return;
    }
    const selectedSkills = selectedEntities.filter(e => e.type === 'skill');
    const selectedTitles = selectedEntities.filter(e => e.type === 'title');
    suggestionsDebounceRef.current = setTimeout(() => {
      fetchSkillSuggestions(selectedSkills, selectedTitles);
    }, 600);
    return () => {
      if (suggestionsDebounceRef.current) clearTimeout(suggestionsDebounceRef.current);
    };
  }, [selectedEntities, fetchSkillSuggestions, updateMode]);

  const fetchTitleSuggestions = useCallback(async (selectedTitles: TargetingEntity[]) => {
    if (!accessToken || selectedTitles.length === 0) {
      setTitleSuggestions([]);
      return;
    }
    setIsFetchingTitleSuggestions(true);
    try {
      const titleNames = selectedTitles.map(t => t.name);
      const excludeUrns = selectedTitles.map(t => t.urn);
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: {
          action: 'get_title_suggestions',
          accessToken,
          params: { titleNames, excludeUrns }
        }
      });
      if (error) throw error;
      if (data?.error) throw new Error(data.error);
      const suggestions: TargetingEntity[] = (data.suggestions || []).map((s: any) => ({
        id: s.id,
        urn: s.urn,
        name: s.name,
        type: 'title' as const,
        targetable: s.targetable,
      }));
      setTitleSuggestions(suggestions);
    } catch (err) {
      console.error('[fetchTitleSuggestions] error:', err);
      setTitleSuggestions([]);
    } finally {
      setIsFetchingTitleSuggestions(false);
    }
  }, [accessToken]);

  // Auto-refresh title suggestions when selected titles change (debounced)
  useEffect(() => {
    const selectedTitles = selectedEntities.filter(e => e.type === 'title');
    if (titleSuggestionsDebounceRef.current) clearTimeout(titleSuggestionsDebounceRef.current);
    titleSuggestionsDebounceRef.current = setTimeout(() => {
      fetchTitleSuggestions(selectedTitles);
    }, 600);
    return () => {
      if (titleSuggestionsDebounceRef.current) clearTimeout(titleSuggestionsDebounceRef.current);
    };
  }, [selectedEntities, fetchTitleSuggestions]);

  // Audience size estimate
  const fetchAudienceCount = useCallback(async (entities: TargetingEntity[]) => {
    if (!accessToken || entities.length === 0) {
      setAudienceCount(null);
      return;
    }
    setIsFetchingAudienceCount(true);
    try {
      const titleUrns = entities.filter(e => e.type === 'title').map(e => e.urn);
      const skillUrns = entities.filter(e => e.type === 'skill').map(e => e.urn);
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: { action: 'get_audience_count', accessToken, params: { titleUrns, skillUrns } }
      });
      if (error) throw error;
      setAudienceCount({ total: data.total ?? 0, active: data.active ?? 0 });
    } catch (err) {
      console.error('[fetchAudienceCount] error:', err);
      setAudienceCount(null);
    } finally {
      setIsFetchingAudienceCount(false);
    }
  }, [accessToken]);

  useEffect(() => {
    if (audienceCountDebounceRef.current) clearTimeout(audienceCountDebounceRef.current);
    if (updateMode === 'remove') {
      setAudienceCount(null);
      return;
    }
    if (selectedEntities.length === 0) {
      setAudienceCount(null);
      return;
    }
    audienceCountDebounceRef.current = setTimeout(() => {
      fetchAudienceCount(selectedEntities);
    }, 800);
    return () => {
      if (audienceCountDebounceRef.current) clearTimeout(audienceCountDebounceRef.current);
    };
  }, [selectedEntities, fetchAudienceCount, updateMode]);

  // Save audience handler
  const handleSaveAudience = async (name: string, description: string) => {
    setIsSaving(true);
    try {
      const success = await saveAudience(name, description, selectedEntities);
      if (success) {
        setShowSaveDialog(false);
      }
    } finally {
      setIsSaving(false);
    }
  };
  
  // Load saved audience
  const handleLoadAudience = (entities: TargetingEntity[]) => {
    const allowed = updateMode === 'remove' ? entities.filter(e => e.type === 'title') : entities;
    setSelectedEntities(allowed);
    toast({
      title: 'Audience loaded',
      description: `${allowed.length} ${updateMode === 'remove' ? 'title' : 'item'}${allowed.length === 1 ? '' : 's'} loaded into selection.${allowed.length < entities.length ? ' Non-title items were left out.' : ''}`,
    });
  };

  const campaignName = useCallback(
    (id: string) => campaigns.find(c => c.id === id)?.name || `Campaign ${id}`,
    [campaigns]
  );

  const buildUrnParams = useCallback(() => ({
    titleUrns: selectedEntities.filter(e => e.type === 'title').map(e => e.urn),
    skillUrns: selectedEntities.filter(e => e.type === 'skill').map(e => e.urn),
    companyUrns: selectedEntities.filter(e => e.type === 'company').map(e => e.urn),
    industryUrns: selectedEntities.filter(e => e.type === 'industry').map(e => e.urn),
    // Countries/locations ride the generic facet map; the backend merges them
    // into the campaign's existing location facet (Add) or its exclusions.
    facets: (() => {
      const facets: Record<string, string[]> = {};
      for (const entity of selectedEntities) {
        const facet = entity.facet || (entity.type === 'location' ? LOCATION_FACET : undefined);
        if (facet) (facets[facet] ||= []).push(entity.urn);
      }
      return facets;
    })(),
  }), [selectedEntities]);

  // ── Capacity pre-check: read-only, runs before the user clicks Apply ──
  useEffect(() => {
    if (preflightDebounceRef.current) clearTimeout(preflightDebounceRef.current);
    if (!accessToken || selectedCampaignIds.length === 0 || selectedEntities.length === 0) {
      setPreflight(null);
      return;
    }

    preflightDebounceRef.current = setTimeout(async () => {
      setIsPreflighting(true);
      try {
        const { data, error } = await supabase.functions.invoke('linkedin-api', {
          body: {
            action: 'preflight_campaign_targeting',
            accessToken,
            params: {
              campaignIds: selectedCampaignIds,
              ...buildUrnParams(),
              mode: updateMode,
            },
          },
        });
        if (error) throw error;
        setPreflight((data?.results || []) as TargetingUpdateResult[]);
      } catch {
        setPreflight(null);
      } finally {
        setIsPreflighting(false);
      }
    }, 700);

    return () => {
      if (preflightDebounceRef.current) clearTimeout(preflightDebounceRef.current);
    };
  }, [accessToken, selectedCampaignIds, selectedEntities, updateMode, buildUrnParams]);

  const overLimitPreflight = (preflight || []).filter(r => r.errorCode === 'FACET_LIMIT_EXCEEDED');
  const compatibilityPreflight = (preflight || []).filter(r => r.errorCode === 'INCOMPATIBLE_TARGETING_COMBINATION');
  const movePreflight = (preflight || []).filter(r => r.moves?.length);
  const selectionName = useCallback(
    (urn: string) => selectedEntities.find(e => e.urn === urn)?.name || urn.split(':').pop() || urn,
    [selectedEntities]
  );



  const handleApplyTargeting = async () => {
    // NOTE: selectedAccount no longer required for API call - account is derived from campaign
    if (!accessToken || selectedCampaignIds.length === 0) {
      toast({ 
        title: 'Missing selection', 
        description: 'Select at least one campaign to apply targeting.', 
        variant: 'destructive' 
      });
      return;
    }
    
    if (selectedEntities.length === 0) {
      toast({ 
        title: 'No targeting selected', 
        description: 'Add at least one targeting entity to your selection.', 
        variant: 'destructive' 
      });
      return;
    }

    if (updateMode === 'remove' && selectedEntities.some(e => e.type !== 'title')) {
      toast({
        title: 'Job titles only',
        description: 'Remove mode accepts job titles only. Other targeting types were not changed.',
        variant: 'destructive',
      });
      return;
    }
    
    setIsUpdating(true);
    setApplyResults(null);
    setReportContext({
      names: Object.fromEntries(selectedEntities.map(e => [e.urn, e.name])),
      mode: updateMode === 'append' ? 'add' : updateMode,
    });

    try {
      // NOTE: accountId is no longer sent - backend derives it from campaign
      const { data, error } = await supabase.functions.invoke('linkedin-api', {
        body: {
          action: 'update_campaign_targeting',
          accessToken,
          params: {
            campaignIds: selectedCampaignIds,
            ...buildUrnParams(),
            mode: updateMode,
            fillToLimit,
          }
        }
      });
      
      if (error) throw new Error(await readInvokeError(error));
      if (data?.success === false && !Array.isArray(data?.results)) {
        throw new Error(data?.message || 'Update failed');
      }

      const results = (data?.results || []) as TargetingUpdateResult[];
      const successCount = results.filter(r => r.success).length;
      const totalCount = selectedCampaignIds.length;
      const removalCampaignCount = results.filter(r =>
        r.success && r.removals?.some(removal => removal.removed.length > 0)).length;

      setApplyResults(results);

      if (successCount === totalCount) {
        const unchangedCount = updateMode === 'remove' ? successCount - removalCampaignCount : 0;
        toast({ 
          title: updateMode === 'remove' ? (removalCampaignCount ? 'Titles removed' : 'No titles to remove') : 'Targeting Updated',
          description: updateMode === 'remove'
            ? `Removed titles from inclusions on ${removalCampaignCount} campaign(s)${unchangedCount ? `; ${unchangedCount} had none of the selected titles` : ''}. No exclusions were added.`
            : `Successfully ${updateMode === 'append' ? 'added' : updateMode === 'exclude' ? 'excluded' : 'replaced'} targeting on ${successCount} campaign(s).${results.some(r => r.moves?.length) ? ` Values moved between inclusions and exclusions on ${results.filter(r => r.moves?.length).length} — see the report.` : ''}`,
        });
        clearSelection();
        setSelectedCampaignIds([]);
        if (updateMode !== 'remove' || removalCampaignCount > 0) onRefreshCampaigns();
      } else {
        const failedResults = results.filter(r => !r.success);
        const errorCodes = failedResults.map(r => r.errorCode).filter(Boolean);

        const hasAllowlistError = errorCodes.includes('APP_NOT_AUTHORIZED_FOR_ACCOUNT');
        const hasTokenError = errorCodes.includes('TOKEN_EXPIRED');
        const hasRoleError = errorCodes.includes('ROLE_INSUFFICIENT');
        const limitCount = errorCodes.filter(c => c === 'FACET_LIMIT_EXCEEDED').length;

        let toastTitle = 'Update Failed';
        let toastDescription = '';
        
        if (hasAllowlistError) {
          toastTitle = 'App Not Authorized';
          toastDescription = 'This app isn\'t authorized for this account. Try another account or ask your admin to approve the LinkedIn app access (Developer Portal → Account Management).';
        } else if (hasTokenError) {
          toastTitle = 'Session Expired';
          toastDescription = 'Your LinkedIn session has expired. Please log out and reconnect.';
        } else if (hasRoleError) {
          toastTitle = 'Insufficient Permissions';
          toastDescription = 'You need Account Manager or Campaign Manager role on this ad account to make changes.';
        } else if (limitCount === failedResults.length) {
          toastTitle = 'Some campaigns skipped';
          toastDescription = `${successCount}/${totalCount} updated. ${limitCount} skipped — they'd exceed LinkedIn's 100-value facet limit. See the report below.`;
        } else {
          toastDescription = failedResults.length === 1
            ? failedResults[0].message
            : `${successCount}/${totalCount} campaigns updated. See the report below for per-campaign details.`;
        }
        
        toast({ 
          title: toastTitle, 
          description: toastDescription,
          variant: limitCount === failedResults.length ? 'default' : 'destructive'
        });
        
        // Log detailed results for debugging
        console.error('[CampaignTargetingEditor] Update results:', results);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Update failed';
      toast({ title: 'Update Error', description: message, variant: 'destructive' });
    } finally {
      setIsUpdating(false);
    }
  };
  
  const titleCount = selectedEntities.filter(e => e.type === 'title').length;
  const skillCount = selectedEntities.filter(e => e.type === 'skill').length;
  const companyCount = selectedEntities.filter(e => e.type === 'company').length;
  const industryCount = selectedEntities.filter(e => e.type === 'industry').length;
  const locationCount = selectedEntities.filter(e => e.type === 'location').length;
  const listEntities = selectedEntities.filter(e => e.type === 'audienceMatchingSegments');

  const formatAudienceSize = (n: number) => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${Math.round(n / 1_000)}K`;
    return n.toString();
  };

  // Label for skill suggestions — tells user whether they come from skills or titles
  const skillSuggestionLabel = (() => {
    if (isFetchingSuggestions) return 'Fetching skill suggestions…';
    const hasSkills = selectedEntities.some(e => e.type === 'skill');
    const hasTitles = selectedEntities.some(e => e.type === 'title');
    if (hasSkills) return 'Skills related to your selection';
    if (hasTitles) return 'Skills related to your job titles';
    return 'Suggested Skills';
  })();

  // shared tokens using platform design system
  const sectionLabel = "text-xs font-semibold text-muted-foreground";
  const titleChip = "inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-secondary border border-border text-text-2 hover:bg-secondary hover:border-border transition-colors cursor-pointer";
  const skillChip = "inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-secondary border border-border text-text-2 hover:bg-secondary hover:border-border transition-colors cursor-pointer";

  return (
    <TooltipProvider>
      <div className="space-y-4">

        {/* ── DEPLOY RAIL ── */}
        <Card className="border-border shadow-sm">
          <CardContent className="p-4">
            <div className="flex flex-col xl:flex-row items-stretch xl:items-end gap-3">

              {/* Campaign selector */}
              <div className="flex-1 min-w-0">
                <label className="text-xs font-medium text-muted-foreground mb-1.5 flex items-center gap-1.5">
                  <Megaphone className="h-3.5 w-3.5 text-primary" /> Target Campaigns
                </label>
                <CampaignSearchSelect
                  campaigns={campaigns}
                  selectedCampaignIds={selectedCampaignIds}
                  onChange={setSelectedCampaignIds}
                  disabled={!canWrite}
                />
              </div>

              {/* Mode toggle */}
              <div className="flex flex-col gap-1 shrink-0">
                <label className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                  Mode
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Info className="h-3.5 w-3.5 cursor-help" />
                    </TooltipTrigger>
                    <TooltipContent side="top" className="max-w-[240px] text-xs">
                      <p><strong>Add</strong> — merges into the campaign's existing facet as an OR, so extra companies/industries widen the list instead of narrowing it. If the campaign has no such facet yet, it becomes a new AND layer.</p>
                      <p className="mt-1"><strong>Replace</strong> — overwrites only the facets you selected.</p>
                      <p className="mt-1"><strong>Exclude</strong> — adds the selection to exclusions as OR values; overlapping inclusions move to exclusions.</p>
                      <p className="mt-1"><strong>Remove</strong> — deletes selected job titles from inclusions only. Nothing is added to exclusions.</p>

                    </TooltipContent>
                  </Tooltip>
                </label>
                <div className="grid grid-cols-2 sm:flex rounded-lg border border-border overflow-hidden">
                  {(['append', 'replace', 'exclude', 'remove'] as const).map(mode => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={updateMode === mode}
                      onClick={() => changeUpdateMode(mode)}
                      className={`flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium transition-colors ${
                        updateMode === mode
                          ? 'bg-primary text-primary-foreground'
                          : 'bg-background text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      {mode === 'append' ? <PlusCircle className="h-3.5 w-3.5" /> : mode === 'replace' ? <Replace className="h-3.5 w-3.5" /> : mode === 'exclude' ? <MinusCircle className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                      {mode === 'append' ? 'Add' : mode === 'replace' ? 'Replace' : mode === 'exclude' ? 'Exclude' : 'Remove'}
                    </button>
                  ))}
                </div>
              </div>

              {/* Audience reach is not an estimate of a removal operation. */}
              {updateMode !== 'remove' && <div className="flex flex-col items-center shrink-0 px-4 py-2 rounded-lg bg-muted/60 border border-border min-w-[90px]">
                <span className="text-xs text-muted-foreground font-medium">Reach</span>
                {isFetchingAudienceCount ? (
                  <Loader2 className="h-4 w-4 animate-spin text-muted-foreground mt-0.5" />
                ) : audienceCount && audienceCount.total > 0 ? (
                  <span className="text-xl font-semibold text-primary leading-tight">
                    {formatAudienceSize(audienceCount.total)}
                  </span>
                ) : (
                  <span className="text-lg font-semibold text-muted-foreground/40">—</span>
                )}
              </div>}

              {/* Apply */}
              <Button
                size="default"
                onClick={handleApplyTargeting}
                disabled={isUpdating || selectedEntities.length === 0 || (updateMode === 'remove' && titleCount === 0) || selectedCampaignIds.length === 0 || !canWrite || !accessToken || isPreflighting}
                className="shrink-0 min-w-[160px] shadow-sm"
              >
                {isUpdating ? (
                  <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Updating…</>
                ) : !canWrite ? (
                  <><AlertCircle className="mr-2 h-4 w-4" />Read Only</>
                ) : (
                  <><CheckCircle2 className="mr-2 h-4 w-4" />
                    {updateMode === 'exclude' ? 'Exclude from' : updateMode === 'replace' ? 'Replace on' : updateMode === 'remove' ? 'Remove from' : 'Add to'}{selectedCampaignIds.length > 0 ? ` ${selectedCampaignIds.length} Campaign${selectedCampaignIds.length !== 1 ? 's' : ''}` : ''}
                  </>
                )}
              </Button>
            </div>

            {updateMode === 'remove' && (
              <div className="mt-3 flex items-start gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs text-muted-foreground">
                <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-primary" />
                <span>Remove deletes selected job titles from inclusions only. It never adds exclusions; titles that are not present are reported as “not included.”</span>
              </div>
            )}

            {updateMode === 'remove' && !isPreflighting && preflight && preflight.length > 0 && (
              <div className="mt-3 rounded-lg border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                {preflight.filter(row => row.removals?.some(removal => removal.removed.length > 0)).length} campaign(s) contain selected titles to remove; {preflight.filter(row => !row.removals?.some(removal => removal.removed.length > 0)).length} have none. No exclusions will be added.
              </div>
            )}

            {!canWrite && (
              <div className="mt-3 flex items-center gap-2 text-xs text-warning bg-warning/10 border border-warning/30 rounded-lg px-3 py-2">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                Viewer access only — contact your Campaign Manager for write permissions.
              </div>
            )}

            {/* ── CAPACITY PRE-CHECK (LinkedIn caps each facet at 100 values per campaign) ── */}
            {isPreflighting && (
              <div className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking campaign capacity…
              </div>
            )}

            {!isPreflighting && overLimitPreflight.length > 0 && (
              <div className="mt-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 font-medium">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    {overLimitPreflight.length} of {selectedCampaignIds.length} campaigns will exceed LinkedIn's 100-value facet limit.
                  </span>
                  <button
                    className="underline underline-offset-2 shrink-0"
                    onClick={() => setShowPreflightDetail(v => !v)}
                  >
                    {showPreflightDetail ? 'Hide' : 'Show'} details
                  </button>
                </div>

                {showPreflightDetail && (
                  <ul className="mt-2 space-y-1">
                    {overLimitPreflight.map(r => (
                      <li key={r.campaignId} className="leading-snug">
                        <span className="font-medium">{campaignName(r.campaignId)}</span>
                        {' — '}
                        {(r.facets || []).filter(f => f.overLimit).map(f =>
                          `${facetLabel(f.facet)}: ${f.existing} existing + ${f.willAdd} new = ${f.total} (room for ${f.room})`
                        ).join('; ')}
                      </li>
                    ))}
                  </ul>
                )}

                <label className="mt-2 flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={fillToLimit}
                    onChange={(e) => setFillToLimit(e.target.checked)}
                    className="h-3.5 w-3.5 accent-amber-600"
                  />
                  Fill to the limit instead of skipping — add as many as fit, in selection order
                </label>
              </div>
            )}

            {compatibilityPreflight.length > 0 && (
              <div role="alert" className="mt-3 border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive">
                {compatibilityPreflight.map(r => (
                  <p key={r.campaignId}>{campaignName(r.campaignId)} — {r.message}</p>
                ))}
              </div>
            )}

            {!isPreflighting && movePreflight.length > 0 && (
              <div className="mt-3 rounded-lg border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
                <p className="font-medium">
                  {movePreflight.length} of {selectedCampaignIds.length} campaigns already have some of these values on the opposite side.
                  They'll be moved — no conflict.
                </p>
                <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto text-muted-foreground">
                  {movePreflight.map(r => (
                    <li key={r.campaignId}>
                      <span className="font-medium text-foreground">{campaignName(r.campaignId)}</span>
                      {' — '}
                      {(r.moves || []).map(m => describeMove(m, selectionName)).join('; ')}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* ── PER-CAMPAIGN RESULT REPORT ── */}
            {applyResults && applyResults.length > 0 && (
              <div className="mt-3">
                <TargetingChangeReport
                  rows={applyResults}
                  campaignName={campaignName}
                  nameFor={(urn) => reportContext.names[urn] || urn.split(':').pop() || urn}
                  mode={reportContext.mode}
                  onDismiss={() => setApplyResults(null)}
                />
              </div>
            )}
          </CardContent>
        </Card>

        {/* ── MAIN GRID ── */}
        <div className="grid lg:grid-cols-[1fr_320px] gap-4">

          {/* ── SEARCH & DISCOVER ── */}
          <Card className="border-border shadow-sm">
            <CardHeader className="px-4 pt-4 pb-3 border-b border-border/60">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <Search className="h-4 w-4 text-primary" /> Search &amp; Discover
              </CardTitle>
            </CardHeader>
            <CardContent className="p-4 space-y-4">

              <Button variant="outline" onClick={() => setShowAccountLists(true)} disabled={!selectedAccount || !accessToken || isUpdating || updateMode === 'remove'}>
                <FolderOpen className="mr-2 h-4 w-4" />Account lists
              </Button>

              {/* Search row */}
              <div className="flex gap-2">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="outline" className="w-32 justify-between shrink-0" disabled={updateMode === 'remove'}>
                      {searchType === 'titles'
                        ? <><Briefcase className="h-3.5 w-3.5 text-primary" /><span>Titles</span></>
                        : searchType === 'skills'
                          ? <><Sparkles className="h-3.5 w-3.5 text-text-2" /><span>Skills</span></>
                          : searchType === 'companies'
                            ? <><Building2 className="h-3.5 w-3.5 text-success" /><span>Companies</span></>
                            : searchType === 'locations'
                            ? <><Globe className="h-3.5 w-3.5 text-primary" /><span>Countries</span></>
                            : <><Factory className="h-3.5 w-3.5 text-warning" /><span>Industries</span></>
                      }
                      <ChevronDown className="h-3.5 w-3.5 text-muted-foreground ml-auto" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem onClick={() => { setSearchType('titles'); setSearchResults([]); }} className="gap-2">
                      <Briefcase className="h-4 w-4 text-primary" /> Job Titles
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => { setSearchType('skills'); setSearchResults([]); }} className="gap-2">
                      <Sparkles className="h-4 w-4 text-text-2" /> Skills
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => { setSearchType('companies'); setSearchResults([]); }} className="gap-2">
                      <Building2 className="h-4 w-4 text-success" /> Companies
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => { setSearchType('industries'); setSearchResults([]); }} className="gap-2">
                      <Factory className="h-4 w-4 text-warning" /> Industries
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => { setSearchType('locations'); setSearchResults([]); }} className="gap-2">
                      <Globe className="h-4 w-4 text-primary" /> Countries &amp; Locations
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>

                <Input
                  placeholder={`Search ${searchType === 'titles' ? 'job titles' : searchType === 'skills' ? 'skills' : searchType === 'companies' ? 'company names' : searchType === 'locations' ? 'countries, regions or cities' : 'industries'}…`}
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyPress={handleKeyPress}
                  disabled={isSearching}
                  className="flex-1"
                />

                <Button onClick={handleSearch} disabled={isSearching || !searchQuery.trim()} size="icon" variant="default">
                  {isSearching ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
                </Button>

                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="outline"
                      size="icon"
                      onClick={() => {
                        if (searchType === 'titles') setShowBulkImport(true);
                        else if (searchType === 'skills') setShowBulkSkillsImport(true);
                        else if (searchType === 'companies') setShowBulkCompanyImport(true);
                        else if (searchType === 'locations') setShowBulkLocationImport(true);
                        else setShowBulkIndustryImport(true);
                      }}
                    >
                      <Upload className="h-4 w-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {`Bulk import ${searchType === 'titles' ? 'job titles' : searchType === 'skills' ? 'skills' : searchType === 'companies' ? 'companies' : searchType === 'locations' ? 'countries' : 'industries'}`}
                  </TooltipContent>
                </Tooltip>
              </div>

              {searchError && (
                <div className="flex items-center gap-2 text-destructive text-xs p-2.5 bg-destructive/5 border border-destructive/20 rounded-lg">
                  <AlertCircle className="h-4 w-4 shrink-0" />{searchError}
                </div>
              )}

              {/* Results */}
              <ScrollArea className="h-[240px] pr-2">
                {searchResults.length > 0 ? (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs text-muted-foreground">{searchResults.length} result{searchResults.length !== 1 ? 's' : ''}</span>
                      <Button variant="ghost" size="sm" className="h-6 text-xs gap-1 px-2 text-primary" onClick={() => addMultipleToSelection(searchResults)}>
                        <Plus className="h-3 w-3" /> Add all
                      </Button>
                    </div>
                    {searchResults.map((entity) => {
                      const isSelected = selectedEntities.some(e => e.urn === entity.urn);
                      return (
                        <div
                          key={entity.urn}
                          onClick={() => !isSelected && addToSelection(entity)}
                          className={`flex items-center gap-2.5 px-3 py-2 rounded-lg border text-sm transition-colors ${
                            isSelected
                              ? 'bg-primary/5 border-primary/20 text-muted-foreground cursor-default'
                              : 'bg-background border-border hover:bg-muted/50 hover:border-border cursor-pointer'
                          }`}
                        >
                          {entity.type === 'title'
                            ? <Briefcase className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-muted-foreground/50' : 'text-primary'}`} />
                            : entity.type === 'skill'
                              ? <Sparkles className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-muted-foreground/50' : 'text-text-2'}`} />
                              : entity.type === 'company'
                                ? <Building2 className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-muted-foreground/50' : 'text-success'}`} />
                                : entity.type === 'location'
                                ? <Globe className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-muted-foreground/50' : 'text-primary'}`} />
                                : <Factory className={`h-3.5 w-3.5 shrink-0 ${isSelected ? 'text-muted-foreground/50' : 'text-warning'}`} />
                          }
                          <span className="flex-1 truncate">{entity.name}</span>
                          {isSelected
                            ? <CheckCircle2 className="h-4 w-4 text-primary/50 shrink-0" />
                            : <Plus className="h-4 w-4 text-muted-foreground/40 shrink-0" />
                          }
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center h-full text-muted-foreground py-8">
                    <Search className="h-8 w-8 mb-2 opacity-20" />
                    <p className="text-sm">Search {searchType === 'titles' ? 'job titles' : searchType === 'skills' ? 'skills' : searchType === 'companies' ? 'companies' : searchType === 'locations' ? 'countries' : 'industries'} above</p>
                  </div>
                )}
              </ScrollArea>

              {/* Suggestions relevant to the current mode */}
              <div className="border-t border-border/60 pt-4 space-y-3">

                  {/* Skill suggestions */}
                  {updateMode !== 'remove' && <div>
                  <div className="flex items-center gap-1.5 mb-2">
                    <Sparkles className="h-3.5 w-3.5 text-text-2" />
                    <span className={sectionLabel}>{skillSuggestionLabel}</span>
                    {isFetchingSuggestions && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground ml-1" />}
                  </div>
                  <div className="flex flex-wrap gap-1.5 min-h-[26px]">
                    {!isFetchingSuggestions && skillSuggestions.filter(s => !selectedEntities.some(e => e.urn === s.urn)).length > 0
                      ? skillSuggestions.filter(s => !selectedEntities.some(e => e.urn === s.urn)).map(entity => (
                          <button key={entity.urn} onClick={() => addToSelection(entity)} className={skillChip}>
                            <Plus className="h-3 w-3" />{entity.name}
                          </button>
                        ))
                      : !isFetchingSuggestions && (
                          <span className="text-xs text-muted-foreground italic">
                            {selectedEntities.length === 0 ? 'Add titles or skills to see suggestions' : 'No suggestions available'}
                          </span>
                        )
                    }
                  </div>
                </div>}

                {/* Title suggestions */}
                <div>
                  <div className="flex items-center gap-1.5 mb-2">
                    <Briefcase className="h-3.5 w-3.5 text-primary" />
                    <span className={sectionLabel}>{isFetchingTitleSuggestions ? 'Fetching suggestions…' : 'Suggested Titles'}</span>
                    {isFetchingTitleSuggestions && <Loader2 className="h-3 w-3 animate-spin text-muted-foreground ml-1" />}
                  </div>
                  <div className="flex flex-wrap gap-1.5 min-h-[26px]">
                    {!isFetchingTitleSuggestions && titleSuggestions.filter(t => !selectedEntities.some(e => e.urn === t.urn)).length > 0
                      ? titleSuggestions.filter(t => !selectedEntities.some(e => e.urn === t.urn)).map(entity => (
                          <button key={entity.urn} onClick={() => addToSelection(entity)} className={titleChip}>
                            <Plus className="h-3 w-3" />{entity.name}
                          </button>
                        ))
                      : !isFetchingTitleSuggestions && (
                          <span className="text-xs text-muted-foreground italic">
                            {selectedEntities.filter(e => e.type === 'title').length === 0 ? 'Add titles to see suggestions' : 'No suggestions available'}
                          </span>
                        )
                    }
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* ── RIGHT COLUMN ── */}
          <div className="space-y-4">

            {/* Targeting Set */}
            <Card className="border-border shadow-sm">
              <CardHeader className="px-4 pt-4 pb-3 border-b border-border/60">
                <div className="flex items-center justify-between">
                  <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                    <ShoppingCart className="h-4 w-4 text-primary" />
                    Targeting Set
                    {selectedEntities.length > 0 && (
                      <Badge variant="secondary" className="text-xs font-medium">{selectedEntities.length}</Badge>
                    )}
                  </CardTitle>
                  <div className="flex items-center gap-1">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setShowSaveDialog(true)} disabled={selectedEntities.length === 0}>
                          <Save className="h-3.5 w-3.5" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>Save as audience</TooltipContent>
                    </Tooltip>
                    {selectedEntities.length > 0 && (
                      <Button variant="ghost" size="sm" className="h-7 text-xs text-muted-foreground hover:text-destructive px-2" onClick={clearSelection}>
                        Clear
                      </Button>
                    )}
                  </div>
                </div>
              </CardHeader>
              <CardContent className="p-4">
                <ScrollArea className="h-[210px] pr-2">
                  {selectedEntities.length > 0 ? (
                    <div className="space-y-3">
                      {titleCount > 0 && (
                        <div>
                          <p className={`${sectionLabel} flex items-center gap-1.5 mb-1.5`}>
                            <Briefcase className="h-3 w-3 text-primary" /> Titles ({titleCount})
                          </p>
                          <div className="space-y-1">
                            {selectedEntities.filter(e => e.type === 'title').map(entity => (
                              <div key={entity.urn} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-secondary border border-border group hover:border-border transition-colors">
                                <span className="flex-1 text-xs text-text-2 truncate font-medium">{entity.name}</span>
                                <button onClick={() => removeFromSelection(entity.urn)} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-all shrink-0">
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {companyCount > 0 && (
                        <div>
                          <p className={`${sectionLabel} flex items-center gap-1.5 mb-1.5`}>
                            <Building2 className="h-3 w-3 text-success" /> Companies ({companyCount})
                          </p>
                          <div className="space-y-1">
                            {selectedEntities.filter(e => e.type === 'company').map(entity => (
                              <div key={entity.urn} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-success/10 border border-success/30 group hover:border-success/30 transition-colors">
                                <span className="flex-1 text-xs text-success truncate font-medium">{entity.name}</span>
                                <button onClick={() => removeFromSelection(entity.urn)} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-all shrink-0">
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {industryCount > 0 && (
                        <div>
                          <p className={`${sectionLabel} flex items-center gap-1.5 mb-1.5`}>
                            <Factory className="h-3 w-3 text-warning" /> Industries ({industryCount})
                          </p>
                          <div className="space-y-1">
                            {selectedEntities.filter(e => e.type === 'industry').map(entity => (
                              <div key={entity.urn} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-warning/10 border border-warning/30 group hover:border-warning/30 transition-colors">
                                <span className="flex-1 text-xs text-warning truncate font-medium">{entity.name}</span>
                                <button onClick={() => removeFromSelection(entity.urn)} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-all shrink-0">
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {locationCount > 0 && (
                        <div>
                          <p className={`${sectionLabel} flex items-center gap-1.5 mb-1.5`}>
                            <Globe className="h-3 w-3 text-primary" /> Countries &amp; Locations ({locationCount})
                          </p>
                          <div className="space-y-1">
                            {selectedEntities.filter(e => e.type === 'location').map(entity => (
                              <div key={entity.urn} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-secondary border border-border group hover:border-border transition-colors">
                                <span className="flex-1 text-xs text-text-2 truncate font-medium">{entity.name}</span>
                                <button onClick={() => removeFromSelection(entity.urn)} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-all shrink-0">
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {listEntities.length > 0 && (
                        <div>
                          <p className={`${sectionLabel} flex items-center gap-1.5 mb-1.5`}><FolderOpen className="h-3 w-3" />Account lists ({listEntities.length})</p>
                          <div className="space-y-1">
                            {listEntities.map(entity => <div key={entity.urn} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-muted border border-border">
                              <span className="flex-1 min-w-0 text-xs font-medium break-words">{entity.name}</span>
                              <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" aria-label={`Remove ${entity.name}`} onClick={() => removeFromSelection(entity.urn)}><X className="h-3 w-3" /></Button>
                            </div>)}
                          </div>
                        </div>
                      )}
                      {skillCount > 0 && (
                        <div>
                          <p className={`${sectionLabel} flex items-center gap-1.5 mb-1.5`}>
                            <Sparkles className="h-3 w-3 text-text-2" /> Skills ({skillCount})
                          </p>
                          <div className="space-y-1">
                            {selectedEntities.filter(e => e.type === 'skill').map(entity => (
                              <div key={entity.urn} className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-secondary border border-border group hover:border-border transition-colors">
                                <span className="flex-1 text-xs text-text-2 truncate font-medium">{entity.name}</span>
                                <button onClick={() => removeFromSelection(entity.urn)} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-all shrink-0">
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center h-full text-muted-foreground py-6">
                      <ShoppingCart className="h-8 w-8 mb-2 opacity-20" />
                      <p className="text-sm font-medium">Empty selection</p>
                      <p className="text-xs mt-0.5 text-center opacity-70">Search or import to add targeting</p>
                    </div>
                  )}
                </ScrollArea>
              </CardContent>
            </Card>

            {/* Saved Audiences */}
            <Card className="border-border shadow-sm">
              <CardHeader className="px-4 pt-4 pb-3 border-b border-border/60">
                <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                  <FolderOpen className="h-4 w-4 text-primary" /> Saved Audiences
                </CardTitle>
              </CardHeader>
              <CardContent className="p-4">
                {isLoadingAudiences ? (
                  <div className="flex items-center gap-2 text-muted-foreground text-xs py-2">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading…
                  </div>
                ) : audiences.length === 0 ? (
                  <p className="text-xs text-muted-foreground italic py-1">
                    No saved audiences yet. Save your selection to reuse it later.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {audiences.map(audience => (
                      <div
                        key={audience.id}
                        className="flex items-center gap-2 px-3 py-2 rounded-lg bg-background border border-border hover:bg-muted/50 hover:border-border transition-colors group cursor-pointer"
                      >
                        <button className="flex-1 text-left min-w-0" onClick={() => handleLoadAudience(audience.entities)}>
                          <span className="text-sm font-medium text-foreground truncate block">{audience.name}</span>
                          <span className="text-xs text-muted-foreground">
                            {audience.entities.filter((e: TargetingEntity) => e.type === 'title').length} titles · {audience.entities.filter((e: TargetingEntity) => e.type === 'skill').length} skills
                          </span>
                        </button>
                        <button onClick={() => deleteAudience(audience.id)} className="opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-destructive transition-all shrink-0">
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </div>

        {/* Dialogs */}
        <AccountListPicker open={showAccountLists} onOpenChange={setShowAccountLists} accountId={selectedAccount} accessToken={accessToken} mode={updateMode} onSelect={(entities, mode) => { addMultipleToSelection(entities); setUpdateMode(mode); }} />
        <SaveAudienceDialog open={showSaveDialog} onOpenChange={setShowSaveDialog} onSave={handleSaveAudience} isLoading={isSaving} />
        <BulkImportDialog open={showBulkImport} onOpenChange={setShowBulkImport} onResolve={handleBulkResolve} onAddToSelection={addMultipleToSelection} type="titles" />
        <BulkImportDialog open={showBulkSkillsImport} onOpenChange={setShowBulkSkillsImport} onResolve={handleBulkSkillsResolve} onAddToSelection={addMultipleToSelection} type="skills" />
        <BulkImportDialog open={showBulkCompanyImport} onOpenChange={setShowBulkCompanyImport} onResolve={(n) => resolveEntityList(n, 'companies')} onAddToSelection={addMultipleToSelection} type="companies" />
        <BulkImportDialog open={showBulkIndustryImport} onOpenChange={setShowBulkIndustryImport} onResolve={(n) => resolveEntityList(n, 'industries')} onAddToSelection={addMultipleToSelection} type="industries" />
        <BulkImportDialog open={showBulkLocationImport} onOpenChange={setShowBulkLocationImport} onResolve={(n) => resolveEntityList(n, 'locations')} onAddToSelection={addMultipleToSelection} type="locations" />
      </div>
    </TooltipProvider>
  );
}
