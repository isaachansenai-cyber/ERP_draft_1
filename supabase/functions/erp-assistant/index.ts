// Supabase Edge Function: the ERP assistant (ADR 0050).
//
// POST { messages: [{ role, content }], location_id? } with the user's session
// token in Authorization. The Claude API key lives only in the function's
// secrets (ANTHROPIC_API_KEY); it never reaches the browser. Every database read
// runs with the caller's own token, so row-level security and the read
// functions' role checks decide what the assistant can see.
import Anthropic from '@anthropic-ai/sdk';
import { createClient } from '@supabase/supabase-js';
import { AssistantError, parseRequest, runAssistant, type ReadClient } from './core.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
  if (!apiKey) return json({ error: 'not_configured' }, 503);
  const authorization = req.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return json({ error: 'unauthorized' }, 401);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const db = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  }) as unknown as ReadClient;

  try {
    const request = parseRequest(await req.json().catch(() => null));
    const anthropic = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
    return json(await runAssistant({ anthropic, db, request }));
  } catch (e) {
    if (e instanceof AssistantError) return json({ error: e.code }, e.status);
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      console.error('erp-assistant: the Claude API rejected the key');
      return json({ error: 'not_configured' }, 503);
    }
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'busy' }, 429);
    if (e instanceof Anthropic.APIError) {
      console.error(`erp-assistant: Claude API error ${e.status}`);
      return json({ error: 'upstream_error' }, 502);
    }
    console.error('erp-assistant: unexpected error', e instanceof Error ? e.message : e);
    return json({ error: 'internal_error' }, 500);
  }
});
