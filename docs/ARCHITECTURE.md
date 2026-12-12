# JavaScript SDK Architecture

> Internal developer documentation for the Archipelag.io JavaScript SDK.

## Overview

Monorepo containing the core SDK and React hooks for building applications on Archipelag.io.

## Package Structure

```
packages/
├── sdk/                    # @archipelag/sdk
│   └── src/
│       ├── index.ts       # Public exports
│       ├── client.ts      # Archipelag class
│       ├── types.ts       # TypeScript types
│       └── errors.ts      # Error classes
└── react/                  # @archipelag/react
    └── src/
        ├── index.ts       # Public exports
        ├── context.tsx    # ArchipelagProvider
        └── hooks/
            ├── useChat.ts
            └── useImage.ts
```

## SDK API

### Archipelag Client

```typescript
const client = new Archipelag({
  apiKey: 'ak_xxx',
  baseUrl: 'https://api.archipelag.io',
  timeout: 60000,
});

// High-level methods
await client.chat(prompt, options);
await client.chatStream(prompt, callbacks);
await client.generateImage(prompt, options);

// Job management (Job: { id, state, workload, input, output, error, createdAt, startedAt, completedAt })
await client.createJob(workload, input);   // workload is the Cargo slug
await client.getJob(jobId);
await client.listJobs(limit);
await client.waitForJob(jobId);            // throws JobFailedError unless the Job succeeded
client.streamJob(jobId);                   // async generator of StreamEvent
await client.cancelJob(jobId);             // { id, state, message }

// Batch operations
await client.batch(jobs);
await client.waitAll(jobs);

// Account
await client.getAccount();
await client.listApiKeys();
await client.createApiKey(name);
```

### Error Handling

```typescript
class ArchipelagError extends Error
class AuthenticationError extends ArchipelagError  // 401
class InsufficientCreditsError extends ArchipelagError  // 402
class NotFoundError extends ArchipelagError  // 404
class RateLimitError extends ArchipelagError  // 429 (has retryAfter)
class JobFailedError extends ArchipelagError
```

## React Package

### Provider

```tsx
<ArchipelagProvider apiKey="ak_xxx">
  <App />
</ArchipelagProvider>
```

### useChat Hook

```tsx
const {
  messages,           // ChatMessage[]
  send,              // (content) => Promise<void>
  isLoading,         // boolean
  streamingContent,  // string
  clear,             // () => void
} = useChat({
  systemPrompt: 'You are helpful',
  maxTokens: 500,
});
```

### useImage Hook

```tsx
const {
  generate,   // (prompt, options) => Promise<GeneratedImage>
  isLoading,
  progress,   // 0-100
  image,      // GeneratedImage | null
} = useImage({
  width: 512,     // defaults: 512x512, 20 steps, guidance 7.5,
  height: 512,    // Cargo diffusers-stable-diffusion
  steps: 20,
});
```

## Streaming

The SDK uses Server-Sent Events for streaming. `streamJob` maps the
Coordinator's named events onto `StreamEvent`: `state` → `status`,
`chunk` → `token`, `progress` → `progress`, `image` → `image`,
`result` → `result`, `complete` → `done`, `timeout` → `error`.

```typescript
for await (const event of client.streamJob(jobId)) {
  switch (event.type) {
    case 'status': console.log(event.state); break;
    case 'token': console.log(event.content); break;
    case 'progress': console.log(`${event.step}/${event.total}`); break;
    case 'image': console.log(event.imageFormat, event.width, event.height); break;
    case 'result': console.log(event.result); break;
    case 'done': console.log(event.state, event.output); break;
    case 'error': console.log(event.error); break; // stream timed out
  }
}
```

## Building

```bash
# Install dependencies
mise run setup

# Build all packages
mise run build

# Watch mode
mise run dev

# Run tests
mise run test

# Lint
mise run lint

# Type check
mise run typecheck

# Publish
mise run publish
```

## Dependencies

- `eventsource-parser` - SSE parsing for streaming
- `tsup` - TypeScript bundler
- `vitest` - Testing framework
- `turbo` - Monorepo task orchestration
