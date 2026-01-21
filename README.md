# Universal Deploy Hook Proxy

**ONE proxy worker handles ALL your Workers' deploy hooks.**

Deploy once, trigger builds for any worker in your account using a simple URL pattern.

## The Problem

```
CMS (Ghost, ButterCMS, etc.)
     │
     │  Can only send: POST https://some-url.com
     │  Cannot add: Authorization: Bearer <token>
     │
But the Workers Builds API requires an Authorization header!
```

## The Solution

```
                    ┌─────────────────────────────┐
                    │   Universal Proxy Worker    │
                    │   (ONE for all workers)     │
                    └─────────────────────────────┘
                              │
          ┌───────────────────┼───────────────────┐
          │                   │                   │
          ▼                   ▼                   ▼
    POST /my-blog       POST /my-api       POST /docs
    ?secret=xxx         ?secret=xxx        ?secret=xxx
          │                   │                   │
          ▼                   ▼                   ▼
    Build my-blog       Build my-api       Build docs
```

**URL Pattern:** 
```
https://deploy-hooks.{subdomain}.workers.dev/{worker-name}?secret={your-secret}
```

## Quick Start

### 1. Create the project

```bash
npm create cloudflare@latest deploy-hooks -- --template=https://github.com/yomna-shousha/deploy-hook-proxy-template
cd deploy-hooks
```

### 2. Configure your account ID

Edit `wrangler.jsonc`:

```jsonc
{
  "vars": {
    "ACCOUNT_ID": "your-account-id"  // From dashboard URL: dash.cloudflare.com/{account-id}/...
  }
}
```

### 3. Set secrets

```bash
# API token with "Workers Builds:Edit" permission
# Create at: dash.cloudflare.com/profile/api-tokens
wrangler secret put BUILDS_API_TOKEN
```

```bash
# Generate a random webhook secret
openssl rand -hex 32
# Example output: 7f3a8b2c9d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a

# Save it as a secret
wrangler secret put WEBHOOK_SECRET
# Paste the generated secret when prompted
```

**Save this secret somewhere safe** - you'll need it for every webhook URL!

### 4. Deploy

```bash
wrangler deploy
```

### 5. Build your webhook URLs

The URL pattern is:
```
https://deploy-hooks.{subdomain}.workers.dev/{worker-name}?secret={your-secret}&branch={branch}
```

| Part | Description | Example |
|------|-------------|---------|
| `{subdomain}` | Your workers.dev subdomain | `my-account` |
| `{worker-name}` | The worker you want to build | `my-blog` |
| `{your-secret}` | The WEBHOOK_SECRET you generated | `7f3a8b2c...` |
| `{branch}` | Branch to build (optional, defaults to main) | `staging` |

**Examples:**

```bash
# Build "my-blog" on main branch
https://deploy-hooks.my-account.workers.dev/my-blog?secret=7f3a8b2c9d4e5f6a

# Build "my-blog" on staging branch
https://deploy-hooks.my-account.workers.dev/my-blog?secret=7f3a8b2c9d4e5f6a&branch=staging

# Build "my-api" on develop branch  
https://deploy-hooks.my-account.workers.dev/my-api?secret=7f3a8b2c9d4e5f6a&branch=develop
```

### 6. Test it!

```bash
# Test with curl
curl -X POST "https://deploy-hooks.your-subdomain.workers.dev/my-blog?secret=your-secret"
```

## Security

**The `WEBHOOK_SECRET` is required.** Without it, anyone who knows your worker names could trigger builds.

Include the secret in every request:
- As a query parameter: `?secret=your-secret`
- Or as a header: `X-Webhook-Secret: your-secret`

### Generating a Secure Secret

```bash
# Option 1: OpenSSL
openssl rand -hex 32

# Option 2: Node.js
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# Option 3: Use a password manager to generate a random string
```

### Rotating the Secret

If you need to rotate the secret:

```bash
wrangler secret put WEBHOOK_SECRET
# Enter new secret

# Then update all your CMS webhook URLs with the new secret
```

## CMS Integration Examples

### Ghost

1. Go to **Settings → Integrations → Add Custom Integration**
2. Name it "Deploy Hook"
3. Add Webhook:
   - Event: **Site changed (rebuild)**
   - Target URL: `https://deploy-hooks.your-subdomain.workers.dev/my-worker?secret=your-secret`

### WordPress (with WP Webhooks plugin)

1. Install [WP Webhooks](https://wordpress.org/plugins/wp-webhooks/) plugin
2. Go to **WP Webhooks → Send Data**
3. Add trigger for "Post published"
4. Webhook URL: `https://deploy-hooks.your-subdomain.workers.dev/my-worker?secret=your-secret`

### ButterCMS

1. Go to **Settings → Webhooks**
2. Add webhook URL: `https://deploy-hooks.your-subdomain.workers.dev/my-worker?secret=your-secret`

### Contentful / Sanity / Strapi

These CMS platforms support custom headers, so you can call the Builds API directly with an Authorization header. However, if you prefer using this proxy for consistency:

1. Create a webhook in your CMS
2. URL: `https://deploy-hooks.your-subdomain.workers.dev/my-worker?secret=your-secret`

## API Reference

### Endpoints

| Method | Path | Description |
|--------|------|-------------|
| GET | `/` | Health check and usage info |
| GET | `/health` | Health check |
| POST | `/{worker-name}` | Trigger build for worker |

### Query Parameters

| Parameter | Required | Description | Example |
|-----------|----------|-------------|---------|
| `secret` | Yes | Your webhook secret | `?secret=abc123` |
| `branch` | No | Branch to build (default: main) | `?branch=staging` |

### Request Body (optional)

You can also specify the branch in the request body:

```json
{
  "branch": "staging"
}
```

### Responses

**Success (200):**
```json
{
  "success": true,
  "message": "Build triggered successfully",
  "build": {
    "id": "build-uuid",
    "status": "queued",
    "worker": "my-worker",
    "branch": "main"
  }
}
```

**Unauthorized (401):**
```json
{
  "success": false,
  "error": "Unauthorized: Invalid or missing webhook secret",
  "hint": "Include secret as ?secret=xxx query param or X-Webhook-Secret header"
}
```

**Not Found (404):**
```json
{
  "success": false,
  "error": "Worker \"unknown-worker\" not found",
  "hint": "Make sure the worker name matches exactly (case-sensitive)"
}
```

## How It Works

```
┌──────────────┐     ┌──────────────────────┐     ┌──────────────┐
│              │     │                      │     │              │
│  Ghost       │     │   This Proxy         │     │  Builds API  │
│  ButterCMS   │────▶│                      │────▶│              │
│  WordPress   │     │  1. Verify secret    │     │  Triggers    │
│  etc.        │     │  2. Add auth header  │     │  build for   │
│              │     │  3. Forward request  │     │  your Worker │
└──────────────┘     └──────────────────────┘     └──────────────┘
      │                        │                        │
   No auth                 Has token                 Requires
   (just URL              stored as                  auth header
   + secret)               secret
```

## Comparison to Pages Deploy Hooks

| Feature | Pages Deploy Hooks | This Proxy |
|---------|-------------------|------------|
| URL format | Secret UUID in URL | `/{worker-name}?secret=xxx` |
| Auth model | URL is the secret | Explicit secret parameter |
| Multiple sites | One hook per site | One proxy for all workers |
| Branch selection | Fixed per hook | Dynamic via `?branch=` |
| Customizable | No | Yes (add validation, logging, etc.) |
| Token rotation | Delete & recreate | Update the secret |

## Troubleshooting

### "Missing BUILDS_API_TOKEN"

```bash
wrangler secret put BUILDS_API_TOKEN
# Paste your API token
```

### "Missing WEBHOOK_SECRET"

```bash
wrangler secret put WEBHOOK_SECRET
# Enter a random secret string
```

### "Missing ACCOUNT_ID"

Edit `wrangler.jsonc` and set your account ID in the `vars` section.

### "Worker not found"

- Check the worker name is spelled correctly (case-sensitive)
- Make sure the worker exists in your account
- Verify your API token has access to Workers Builds

### Build not triggering

1. Check Worker logs: `wrangler tail`
2. Verify API token has `Workers Builds:Edit` permission
3. Make sure the worker has builds enabled

## Local Development

```bash
npm install
npm run dev

# Test it (will fail without secrets, but shows the flow)
curl -X POST "http://localhost:8787/my-worker?secret=test"
```

For local testing with real secrets:

```bash
# Create .dev.vars file (gitignored)
echo 'BUILDS_API_TOKEN=your-token' >> .dev.vars
echo 'WEBHOOK_SECRET=your-secret' >> .dev.vars
echo 'ACCOUNT_ID=your-account-id' >> .dev.vars

npm run dev
```

## Learn More

- [Workers Builds Documentation](https://developers.cloudflare.com/workers/ci-cd/builds/)
- [Event Subscriptions](https://developers.cloudflare.com/workers/ci-cd/builds/event-subscriptions/) - Get notified when builds complete
