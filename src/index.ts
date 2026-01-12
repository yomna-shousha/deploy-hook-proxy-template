/**
 * Deploy Hook Proxy Worker
 * 
 * This Worker acts as a proxy between CMS webhooks (Contentful, Sanity, etc.)
 * and the Cloudflare Workers Builds API.
 * 
 * Why this exists:
 * - CMS platforms can only send POST requests to a URL (no custom auth headers)
 * - The Builds API requires an Authorization header with an API token
 * - This Worker bridges the gap: it receives unauthenticated POSTs and calls
 *   the Builds API with the stored token
 * 
 * The Builds API flow:
 * 1. Get worker tag from script name
 * 2. Get trigger_uuid from the triggers endpoint
 * 3. POST to /builds/triggers/{trigger_uuid}/builds
 * 
 * To simplify, we cache/store the trigger_uuid as an env var after first setup.
 */

interface Env {
  // Secrets (set via `wrangler secret put`)
  BUILDS_API_TOKEN: string;
  WEBHOOK_SECRET?: string;
  
  // Environment variables (set in wrangler.toml)
  ACCOUNT_ID: string;
  SCRIPT_NAME: string;
  BRANCH: string;
  
  // The trigger UUID - set this after running the setup endpoint
  TRIGGER_UUID?: string;
}

interface APIResponse<T> {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: T;
}

interface Worker {
  id: string;
  tag: string;
}

interface Trigger {
  trigger_uuid: string;
  branch_includes: string[];
  branch_excludes: string[];
}

interface Build {
  build_uuid: string;
  status: string;
}

async function apiCall<T>(url: string, token: string, options: RequestInit = {}): Promise<APIResponse<T>> {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...options.headers,
    },
  });
  return response.json() as Promise<APIResponse<T>>;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    
    // Setup endpoint - helps you get the trigger UUID
    if (url.pathname === '/setup' && request.method === 'GET') {
      return handleSetup(env);
    }
    
    // Health check
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ 
        status: 'ok',
        configured: Boolean(env.TRIGGER_UUID),
        script: env.SCRIPT_NAME,
        branch: env.BRANCH
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Only allow POST requests for triggering builds
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({
        success: false,
        error: 'Method not allowed. Send a POST request to trigger a build.',
        hint: 'GET /setup to find your trigger UUID, GET /health to check status'
      }), {
        status: 405,
        headers: { 
          'Content-Type': 'application/json',
          'Allow': 'POST, GET'
        }
      });
    }

    // Validate configuration
    if (!env.BUILDS_API_TOKEN) {
      return errorResponse(500, 'Server configuration error: missing API token. Run: wrangler secret put BUILDS_API_TOKEN');
    }

    if (!env.ACCOUNT_ID || !env.SCRIPT_NAME) {
      return errorResponse(500, 'Server configuration error: missing ACCOUNT_ID or SCRIPT_NAME in wrangler.toml');
    }

    // Optional: Validate webhook secret
    if (env.WEBHOOK_SECRET) {
      const providedSecret = request.headers.get('X-Webhook-Secret') || 
                             url.searchParams.get('secret');
      
      if (providedSecret !== env.WEBHOOK_SECRET) {
        return errorResponse(401, 'Invalid webhook secret');
      }
    }

    // Parse request body (optional)
    let requestBody: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text) {
        requestBody = JSON.parse(text);
      }
    } catch {
      // Body is optional
    }

    const branch = (requestBody.branch as string) || env.BRANCH || 'main';

    // If we have the trigger UUID cached, use it directly
    if (env.TRIGGER_UUID) {
      return triggerBuild(env, env.TRIGGER_UUID, branch);
    }

    // Otherwise, we need to discover it (slower path)
    console.log('TRIGGER_UUID not set, discovering...');
    
    try {
      const triggerUuid = await discoverTriggerUuid(env, branch);
      if (!triggerUuid) {
        return errorResponse(404, `No trigger found for branch "${branch}". Make sure your Worker has builds configured.`);
      }
      
      console.log(`Found trigger UUID: ${triggerUuid}. Add TRIGGER_UUID = "${triggerUuid}" to wrangler.toml for faster requests.`);
      
      return triggerBuild(env, triggerUuid, branch);
    } catch (error) {
      console.error('Error discovering trigger:', error);
      return errorResponse(500, `Failed to discover trigger: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
};

async function handleSetup(env: Env): Promise<Response> {
  if (!env.BUILDS_API_TOKEN) {
    return errorResponse(500, 'Missing BUILDS_API_TOKEN. Run: wrangler secret put BUILDS_API_TOKEN');
  }

  const results: Record<string, unknown> = {
    account_id: env.ACCOUNT_ID,
    script_name: env.SCRIPT_NAME,
    branch: env.BRANCH,
  };

  try {
    // Step 1: Get worker tag
    const workersUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/workers/scripts`;
    const workers = await apiCall<Worker[]>(workersUrl, env.BUILDS_API_TOKEN);
    
    if (!workers.success) {
      return errorResponse(500, `Failed to list workers: ${JSON.stringify(workers.errors)}`);
    }

    const worker = workers.result.find(w => w.id === env.SCRIPT_NAME);
    if (!worker) {
      return errorResponse(404, `Worker "${env.SCRIPT_NAME}" not found. Available: ${workers.result.map(w => w.id).join(', ')}`);
    }

    results.worker_tag = worker.tag;

    // Step 2: Get triggers
    const triggersUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/builds/workers/${worker.tag}/triggers`;
    const triggers = await apiCall<Trigger[]>(triggersUrl, env.BUILDS_API_TOKEN);

    if (!triggers.success) {
      return errorResponse(500, `Failed to list triggers: ${JSON.stringify(triggers.errors)}`);
    }

    results.triggers = triggers.result.map(t => ({
      trigger_uuid: t.trigger_uuid,
      branch_includes: t.branch_includes,
      branch_excludes: t.branch_excludes,
    }));

    // Find the trigger for the configured branch
    const matchingTrigger = triggers.result.find(t => 
      t.branch_includes.includes(env.BRANCH) || t.branch_includes.includes('*')
    );

    if (matchingTrigger) {
      results.recommended_trigger_uuid = matchingTrigger.trigger_uuid;
      results.setup_instructions = `Add this to your wrangler.toml:\n\nTRIGGER_UUID = "${matchingTrigger.trigger_uuid}"`;
    }

    return new Response(JSON.stringify({
      success: true,
      message: 'Setup information retrieved successfully',
      data: results
    }, null, 2), {
      headers: { 'Content-Type': 'application/json' }
    });

  } catch (error) {
    return errorResponse(500, `Setup failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

async function discoverTriggerUuid(env: Env, branch: string): Promise<string | null> {
  // Get worker tag
  const workersUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/workers/scripts`;
  const workers = await apiCall<Worker[]>(workersUrl, env.BUILDS_API_TOKEN);
  
  if (!workers.success) {
    throw new Error(`Failed to list workers: ${JSON.stringify(workers.errors)}`);
  }

  const worker = workers.result.find(w => w.id === env.SCRIPT_NAME);
  if (!worker) {
    throw new Error(`Worker "${env.SCRIPT_NAME}" not found`);
  }

  // Get triggers
  const triggersUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/builds/workers/${worker.tag}/triggers`;
  const triggers = await apiCall<Trigger[]>(triggersUrl, env.BUILDS_API_TOKEN);

  if (!triggers.success) {
    throw new Error(`Failed to list triggers: ${JSON.stringify(triggers.errors)}`);
  }

  // Find matching trigger - prefer exact branch match, fall back to wildcard
  const exactMatch = triggers.result.find(t => t.branch_includes.includes(branch));
  if (exactMatch) return exactMatch.trigger_uuid;

  const wildcardMatch = triggers.result.find(t => t.branch_includes.includes('*'));
  if (wildcardMatch) return wildcardMatch.trigger_uuid;

  return null;
}

async function triggerBuild(env: Env, triggerUuid: string, branch: string): Promise<Response> {
  console.log(`Triggering build for ${env.SCRIPT_NAME} on branch ${branch} (trigger: ${triggerUuid})`);

  const buildsUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/builds/triggers/${triggerUuid}/builds`;

  try {
    const response = await apiCall<Build>(buildsUrl, env.BUILDS_API_TOKEN, {
      method: 'POST',
      body: JSON.stringify({ branch }),
    });

    if (!response.success) {
      console.error('Builds API error:', JSON.stringify(response));
      return new Response(JSON.stringify({
        success: false,
        error: 'Failed to trigger build',
        details: response.errors
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    console.log(`Build triggered successfully: ${response.result.build_uuid}`);

    return new Response(JSON.stringify({
      success: true,
      message: 'Build triggered successfully',
      build: {
        id: response.result.build_uuid,
        status: response.result.status,
        branch: branch,
        script: env.SCRIPT_NAME
      }
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  } catch (error) {
    console.error('Error calling Builds API:', error);
    return errorResponse(500, `Failed to call Builds API: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({
    success: false,
    error: message
  }), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}
