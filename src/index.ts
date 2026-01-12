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
 * Security:
 * - The API token is stored as a secret (not in code)
 * - Optionally validate requests with a webhook secret
 * - The Worker URL itself acts as a "secret URL" (like Pages deploy hooks)
 */

interface Env {
  // Secrets (set via `wrangler secret put`)
  BUILDS_API_TOKEN: string;
  WEBHOOK_SECRET?: string;
  
  // Environment variables (set in wrangler.toml)
  ACCOUNT_ID: string;
  SCRIPT_NAME: string;
  BRANCH: string;
}

interface BuildsAPIResponse {
  success: boolean;
  errors: Array<{ code: number; message: string }>;
  messages: Array<{ code: number; message: string }>;
  result: {
    build_uuid: string;
    status: string;
    trigger: string;
  } | null;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Only allow POST requests
    if (request.method !== 'POST') {
      return new Response(JSON.stringify({
        success: false,
        error: 'Method not allowed. Send a POST request to trigger a build.'
      }), {
        status: 405,
        headers: { 
          'Content-Type': 'application/json',
          'Allow': 'POST'
        }
      });
    }

    // Validate configuration
    if (!env.BUILDS_API_TOKEN) {
      console.error('BUILDS_API_TOKEN secret is not set');
      return new Response(JSON.stringify({
        success: false,
        error: 'Server configuration error: missing API token'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    if (!env.ACCOUNT_ID || !env.SCRIPT_NAME) {
      console.error('ACCOUNT_ID or SCRIPT_NAME not configured');
      return new Response(JSON.stringify({
        success: false,
        error: 'Server configuration error: missing account or script configuration'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Optional: Validate webhook secret
    if (env.WEBHOOK_SECRET) {
      const providedSecret = request.headers.get('X-Webhook-Secret') || 
                             new URL(request.url).searchParams.get('secret');
      
      if (providedSecret !== env.WEBHOOK_SECRET) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Invalid webhook secret'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    // Parse request body (optional - we log it but don't require it)
    let requestBody: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text) {
        requestBody = JSON.parse(text);
      }
    } catch {
      // Body is optional, ignore parse errors
    }

    // Determine branch - can be overridden in request body
    const branch = (requestBody.branch as string) || env.BRANCH || 'main';

    console.log(`Triggering build for ${env.SCRIPT_NAME} on branch ${branch}`);

    // Call the Builds API
    // Note: This is the expected API endpoint - adjust if different
    const buildsApiUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/workers/scripts/${env.SCRIPT_NAME}/builds`;

    try {
      const response = await fetch(buildsApiUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${env.BUILDS_API_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          branch: branch,
          // Include metadata about the trigger source
          metadata: {
            trigger: 'deploy-hook',
            source: request.headers.get('User-Agent') || 'unknown',
            timestamp: new Date().toISOString(),
            // Pass through any CMS-specific data
            ...(requestBody.metadata || {})
          }
        })
      });

      const data = await response.json() as BuildsAPIResponse;

      if (!response.ok || !data.success) {
        console.error('Builds API error:', JSON.stringify(data));
        return new Response(JSON.stringify({
          success: false,
          error: 'Failed to trigger build',
          details: data.errors || data
        }), {
          status: response.status,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      console.log(`Build triggered successfully: ${data.result?.build_uuid}`);

      return new Response(JSON.stringify({
        success: true,
        message: 'Build triggered successfully',
        build: {
          id: data.result?.build_uuid,
          status: data.result?.status,
          branch: branch,
          script: env.SCRIPT_NAME
        }
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });

    } catch (error) {
      console.error('Error calling Builds API:', error);
      return new Response(JSON.stringify({
        success: false,
        error: 'Failed to call Builds API',
        details: error instanceof Error ? error.message : 'Unknown error'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
};
