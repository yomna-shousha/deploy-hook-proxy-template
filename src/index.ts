/**
 * Universal Deploy Hook Proxy Worker
 *
 * ONE proxy worker handles ALL your Workers' deploy hooks.
 *
 * URL Pattern:
 *   POST /{worker-name}?secret=xxx              → triggers build on default branch
 *   POST /{worker-name}?secret=xxx&branch=dev   → triggers build on "dev" branch
 *
 * Why this exists:
 * - CMS platforms (Ghost, ButterCMS, etc.) can only POST to a URL without auth headers
 * - The Builds API requires an Authorization header with an API token
 * - This Worker bridges the gap: receives webhook POSTs, verifies the secret, forwards to API
 *
 * Security:
 * - WEBHOOK_SECRET is REQUIRED to prevent unauthorized build triggers
 * - Include the secret as ?secret=xxx query param or X-Webhook-Secret header
 *
 * Setup:
 * 1. Deploy this worker
 * 2. Set secrets: BUILDS_API_TOKEN and WEBHOOK_SECRET
 * 3. Set ACCOUNT_ID in wrangler.jsonc
 * 4. Use: https://your-proxy.workers.dev/{worker-name}?secret=your-secret
 */

interface Env {
  // Required: API token with Workers Builds:Edit permission
  BUILDS_API_TOKEN: string;

  // Required: Your Cloudflare account ID
  ACCOUNT_ID: string;

  // Required: Secret to authenticate webhook requests
  // Prevents anyone from triggering builds if they know your worker names
  WEBHOOK_SECRET: string;

  // Optional: Default branch if not specified in request
  DEFAULT_BRANCH?: string;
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

interface Build {
  build_uuid: string;
  status: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    // Health check
    if (path === '/health' || path === '/') {
      return jsonResponse({
        status: 'ok',
        usage: 'POST /{worker-name}?secret=xxx&branch=main',
        example: `POST ${url.origin}/my-worker?secret=YOUR_SECRET&branch=main`,
        docs: 'https://developers.cloudflare.com/workers/ci-cd/builds/'
      });
    }

    // Extract worker name from path: /{worker-name}
    const workerName = path.slice(1).split('/')[0];

    if (!workerName) {
      return errorResponse(400, 'Missing worker name in URL path', {
        usage: 'POST /{worker-name}?branch=main',
        example: `POST ${url.origin}/my-worker`
      });
    }

    // Only allow POST for triggering builds
    if (request.method !== 'POST') {
      return errorResponse(405, 'Method not allowed. Send POST to trigger a build.', {
        usage: `POST ${url.origin}/${workerName}?secret=xxx&branch=main`
      });
    }

    // Validate configuration
    if (!env.BUILDS_API_TOKEN) {
      return errorResponse(
        500,
        'Missing BUILDS_API_TOKEN. Run: wrangler secret put BUILDS_API_TOKEN'
      );
    }

    if (!env.ACCOUNT_ID) {
      return errorResponse(
        500,
        'Missing ACCOUNT_ID. Set "ACCOUNT_ID" in wrangler.jsonc vars'
      );
    }

    if (!env.WEBHOOK_SECRET) {
      return errorResponse(
        500,
        'Missing WEBHOOK_SECRET. Run: wrangler secret put WEBHOOK_SECRET'
      );
    }

    // Validate webhook secret (REQUIRED)
    const providedSecret =
      request.headers.get('X-Webhook-Secret') ||
      url.searchParams.get('secret');

    if (providedSecret !== env.WEBHOOK_SECRET) {
      return errorResponse(401, 'Unauthorized: Invalid or missing webhook secret', {
        hint: 'Include secret as ?secret=xxx query param or X-Webhook-Secret header'
      });
    }

    // Get branch from query param or request body
    let branch = url.searchParams.get('branch') || env.DEFAULT_BRANCH || 'main';

    // Try to parse request body for branch override
    try {
      const text = await request.text();
      if (text) {
        const body = JSON.parse(text);
        if (body.branch) {
          branch = body.branch;
        }
      }
    } catch {
      // Body is optional, ignore parse errors
    }

    // Trigger the build
    return triggerBuild(env, workerName, branch);
  }
};

/**
 * Trigger a build for the specified worker
 */
async function triggerBuild(
  env: Env,
  workerName: string,
  branch: string
): Promise<Response> {
  console.log(`Triggering build for "${workerName}" on branch "${branch}"`);

  try {
    // Step 1: Get the worker's script tag
    const workerTag = await getWorkerTag(env, workerName);
    if (!workerTag) {
      return errorResponse(404, `Worker "${workerName}" not found`, {
        hint: 'Make sure the worker name matches exactly (case-sensitive)'
      });
    }

    // Step 2: Call the Builds API
    // Using the new triggerless builds endpoint: POST /builds/workers/{tag}/builds
    const buildsUrl = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/builds/workers/${workerTag}/builds`;

    const response = await fetch(buildsUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.BUILDS_API_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ branch })
    });

    const result = (await response.json()) as APIResponse<Build>;

    if (!result.success) {
      console.error('Builds API error:', JSON.stringify(result.errors));
      return errorResponse(response.status, 'Failed to trigger build', {
        errors: result.errors
      });
    }

    console.log(`Build triggered: ${result.result.build_uuid}`);

    return jsonResponse({
      success: true,
      message: 'Build triggered successfully',
      build: {
        id: result.result.build_uuid,
        status: result.result.status,
        worker: workerName,
        branch: branch
      }
    });
  } catch (error) {
    console.error('Error triggering build:', error);
    return errorResponse(
      500,
      `Internal error: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

/**
 * Get the script tag for a worker by name
 * The script tag is required for the Builds API
 */
async function getWorkerTag(env: Env, workerName: string): Promise<string | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${env.ACCOUNT_ID}/workers/scripts`;

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${env.BUILDS_API_TOKEN}`,
      'Content-Type': 'application/json'
    }
  });

  const result = (await response.json()) as APIResponse<Worker[]>;

  if (!result.success) {
    throw new Error(`Failed to list workers: ${JSON.stringify(result.errors)}`);
  }

  const worker = result.result.find((w) => w.id === workerName);
  return worker?.tag ?? null;
}

/**
 * Return a JSON response
 */
function jsonResponse(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

/**
 * Return an error response
 */
function errorResponse(
  status: number,
  message: string,
  details?: Record<string, unknown>
): Response {
  return new Response(
    JSON.stringify(
      {
        success: false,
        error: message,
        ...details
      },
      null,
      2
    ),
    {
      status,
      headers: { 'Content-Type': 'application/json' }
    }
  );
}
