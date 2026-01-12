# Deploy Hook Proxy Worker

A Cloudflare Worker that acts as a proxy between CMS webhooks and the Workers Builds API.

## Why This Exists

```
┌─────────────────────────────────────────────────────────────────┐
│  The Problem:                                                   │
│                                                                 │
│  CMS (Contentful, Sanity, etc.)                                │
│       │                                                         │
│       │  Can only send: POST https://some-url.com              │
│       │  Cannot add: Authorization: Bearer <token>             │
│       │                                                         │
│  But Builds API requires the Authorization header!              │
└─────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────┐
│  The Solution:                                                  │
│                                                                 │
│  CMS ──POST──▶ This Worker ──POST + Auth──▶ Builds API         │
│                (no auth)      (has token)                       │
│                                                                 │
│  The Worker stores the API token as a secret and adds it       │
│  to the request when calling the Builds API.                   │
└─────────────────────────────────────────────────────────────────┘
```

## Setup

### 1. Clone/Copy this template

```bash
cd deploy-hook-proxy-template
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure wrangler.toml

Edit `wrangler.toml` and set:

```toml
[vars]
ACCOUNT_ID = "your-account-id"      # From dashboard URL or `wrangler whoami`
SCRIPT_NAME = "your-worker-name"    # The Worker you want to trigger builds for
BRANCH = "main"                     # Default branch to build
```

### 4. Create an API Token

Go to https://dash.cloudflare.com/profile/api-tokens and create a token with:

- **Permissions**: 
  - Account > Workers Scripts > Edit
  - (Add more if your build needs them)
  
- **Account Resources**: 
  - Include > Your Account

### 5. Set the secret

```bash
wrangler secret put BUILDS_API_TOKEN
# Paste your API token when prompted
```

### 6. Deploy

```bash
npm run deploy
# or
wrangler deploy
```

### 7. Get your webhook URL

After deploying, you'll get a URL like:
```
https://deploy-hook-proxy.<your-subdomain>.workers.dev
```

This is the URL you paste into your CMS webhook settings!

## Usage

### Basic: Just trigger a build

```bash
curl -X POST https://deploy-hook-proxy.<your-subdomain>.workers.dev
```

### Override branch

```bash
curl -X POST https://deploy-hook-proxy.<your-subdomain>.workers.dev \
  -H "Content-Type: application/json" \
  -d '{"branch": "develop"}'
```

### With CMS (Contentful example)

1. Go to Contentful > Settings > Webhooks
2. Create a new webhook
3. URL: `https://deploy-hook-proxy.<your-subdomain>.workers.dev`
4. Triggers: Select "Publish" for Entry
5. Save

Now when you publish content, it triggers a build!

## Optional: Webhook Secret

For extra security, you can require a secret:

```bash
wrangler secret put WEBHOOK_SECRET
# Enter a random string
```

Then include it in requests:
```bash
curl -X POST https://deploy-hook-proxy.<your-subdomain>.workers.dev \
  -H "X-Webhook-Secret: your-secret"
```

Or as a query parameter:
```
https://deploy-hook-proxy.<your-subdomain>.workers.dev?secret=your-secret
```

## How It Compares to Pages Deploy Hooks

| Feature | Pages Deploy Hooks | This Worker |
|---------|-------------------|-------------|
| URL format | Secret UUID in URL | Worker URL (+ optional secret) |
| Auth model | URL is the secret | Token stored as Worker secret |
| Customizable | No | Yes (branch, metadata, validation) |
| Visible in account | No | Yes (it's a Worker) |
| Token rotation | Delete & recreate | Just update the secret |

## Architecture

```
┌──────────────┐     ┌──────────────────┐     ┌──────────────┐
│              │     │                  │     │              │
│  Contentful  │────▶│  This Worker     │────▶│  Builds API  │
│  Sanity      │     │                  │     │              │
│  Strapi      │     │  - Receives POST │     │  Triggers    │
│  etc.        │     │  - Adds auth     │     │  build for   │
│              │     │  - Forwards      │     │  your Worker │
└──────────────┘     └──────────────────┘     └──────────────┘
      │                      │                       │
      │                      │                       │
   No auth              Has token                 Requires
   needed               as secret                 auth header
```

## Troubleshooting

### "Server configuration error: missing API token"
Run `wrangler secret put BUILDS_API_TOKEN` and enter your token.

### "Server configuration error: missing account or script configuration"
Edit `wrangler.toml` and set `ACCOUNT_ID` and `SCRIPT_NAME`.

### Build not triggering
1. Check the Worker logs: `wrangler tail`
2. Verify your API token has the right permissions
3. Make sure the Worker/script name is correct

## Local Development

```bash
npm run dev
# Worker runs at http://localhost:8787

# Test it:
curl -X POST http://localhost:8787
```

Note: You'll need to set secrets locally too:
```bash
wrangler secret put BUILDS_API_TOKEN --local
```
