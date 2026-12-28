import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version',
};

const BASE = 'https://api.apify.com/v2';

/** Who is calling, from linkedin-api's own access rules (member_access + admins). Null: not a signed-in LinkedIn user. */
async function callerAccess(req: Request, accessToken: unknown): Promise<{ status: string; allowedViews: string[] | null; isAdmin: boolean } | null> {
  if (typeof accessToken !== 'string' || !accessToken) return null;
  const res = await fetch(`${Deno.env.get('SUPABASE_URL')}/functions/v1/linkedin-api`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: req.headers.get('Authorization') ?? '',
      // Without an Origin, linkedin-api logs the call as Claude (MCP) activity.
      Origin: req.headers.get('Origin') ?? 'https://app.pipelight.io',
    },
    body: JSON.stringify({ action: 'get_my_access', accessToken }),
  });
  const access = await res.json().catch(() => null);
  // An unknown token still gets the default access, without a member id.
  return res.ok && access?.memberId && access.status === 'active' ? access : null;
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const token = Deno.env.get('APIFY_TOKEN');
    if (!token) {
      return new Response(JSON.stringify({ error: 'APIFY_TOKEN not configured' }), {
        status: 500,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const { path, method, body, accessToken } = await req.json();

    // Runs on our Apify account: the same people who may open Social Listener.
    const access = await callerAccess(req, accessToken);
    if (!access || !(access.isAdmin || access.allowedViews === null)) {
      return new Response(JSON.stringify({ error: 'This feature is available to full-access users only.' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    if (!path) {
      return new Response(JSON.stringify({ error: 'Missing path parameter' }), {
        status: 400,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // Only what Social Listener uses; the token would open the rest of the Apify account too.
    const run = method === 'POST';
    if (!(run ? /^\/acts\/[\w~-]+\/runs$/ : /^\/(acts\/[\w~-]+\/runs|actor-runs\/\w+|datasets\/\w+\/items|store)(\?[^#]*)?$/).test(path)
      || !['GET', 'POST', undefined].includes(method)) {
      return new Response(JSON.stringify({ error: 'This Apify request is not allowed' }), {
        status: 403,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const sep = path.includes('?') ? '&' : '?';
    const url = `${BASE}${path}${sep}token=${token}`;

    const fetchOptions: RequestInit = {
      method: method || 'GET',
      headers: { 'Content-Type': 'application/json' },
    };

    if (body && (method === 'POST' || method === 'PUT')) {
      fetchOptions.body = JSON.stringify(body);
    }

    const response = await fetch(url, fetchOptions);
    const data = await response.text();

    return new Response(data, {
      status: response.status,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  } catch (err) {
    const error = err as Error;
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
