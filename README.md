<a href="https://docs.archipelag.io/sdks/javascript/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.png">
    <img src=".github/assets/banner-light.png" alt="Archipelag.io banner: Archipelag.io in TypeScript and React.">
  </picture>
</a>

<p align="center">
  <a href="https://www.npmjs.com/package/@archipelag/sdk"><img src="https://img.shields.io/npm/v/@archipelag/sdk?color=blue" alt="npm"></a>
  <a href="https://github.com/archipelag-io/archipelagio-js/blob/main/LICENSE"><img src="https://img.shields.io/github/license/archipelag-io/archipelagio-js" alt="License"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.0+-blue" alt="TypeScript"></a>
</p>

Official JavaScript/TypeScript SDK for [Archipelag.io](https://archipelag.io) distributed compute platform.

## Packages

- **[@archipelag/sdk](./packages/sdk)** - Core SDK for Node.js and browsers
- **[@archipelag/react](./packages/react)** - React hooks and components

## Quick Start

### Installation

```bash
# Core SDK
npm install @archipelag/sdk

# React hooks (optional)
npm install @archipelag/react
```

### Basic Usage

```typescript
import { Archipelag } from '@archipelag/sdk';

const client = new Archipelag({ apiKey: 'ak_xxx' });

// Chat
const result = await client.chat('Hello!');
console.log(result.content);

// Streaming
await client.chatStream('Tell me a story', {
  onToken: (token) => process.stdout.write(token),
  onDone: (usage) => console.log(`\n[${usage.totalTokens} tokens]`),
});

// Image generation (Stable Diffusion 1.5; 512x512, 20 steps by default)
const image = await client.generateImage('a sunset over mountains', { seed: 42 });
console.log(`Generated ${image.width}x${image.height} image`);
const src = `data:image/${image.imageFormat};base64,${image.imageData}`;
```

### Jobs

Every request to a Cargo runs as a Job. `waitForJob` polls until the Job
reaches a terminal state (`succeeded`, `failed`, `cancelled` or `expired`) and
throws `JobFailedError` unless it succeeded.

```typescript
const job = await client.createJob('diffusers-stable-diffusion', { prompt: 'a lighthouse' });
console.log(job.state); // "submitted"

const done = await client.waitForJob(job.id);
console.log(done.output?.result); // the Cargo's result object
console.log(done.output?.text);   // streamed text, for LLM Cargos

// Or follow it live
for await (const event of client.streamJob(job.id)) {
  if (event.type === 'progress') console.log(`step ${event.step}/${event.total}`);
  if (event.type === 'image') console.log(`${event.width}x${event.height} ${event.imageFormat}`);
  if (event.type === 'done') console.log(event.state);
}

const recent = await client.listJobs(10);
await client.cancelJob(job.id); // { id, state: 'cancelled', message }
```

### Tool Cargos

Tool Cargos are small sandboxed tools for files and data: `resize`,
`convert-image`, `audio-convert`, `pdf-extract`, `xlsx-parse`,
`language-detect` and more. The [Tool Reference](https://docs.archipelag.io/tools/reference/)
lists each tool's input and result fields. `client.tools.run` base64-encodes
your files into the input, submits the Job, waits for it and decodes the
files in the result:

```typescript
import { readFileSync, writeFileSync } from 'node:fs';

const result = await client.tools.run('resize', {
  input: { width: 320, format: 'webp' }, // the tool's other input fields
  files: readFileSync('photo.jpg'),       // Uint8Array, Buffer, ArrayBuffer or Blob
});
console.log(result.get('width'), result.get('height')); // any result field
writeFileSync('thumb.webp', result.file('image').data);

// Name the field when a tool takes several files, or isn't in TOOL_FILE_FIELDS
const diff = await client.tools.run('image-diff', {
  files: { image_a: readFileSync('a.png'), image_b: readFileSync('b.png') },
});

// Files nested in the result are found too, by path
const thumbs = await client.tools.run('video-thumbnail', {
  input: { count: 3 },
  files: readFileSync('clip.mp4'),
});
for (const [name, file] of Object.entries(thumbs.files)) {
  writeFileSync(`${name}.${file.ext}`, file.data); // "thumbnails[0].image.jpg", ...
}
```

A tool Job's input may be at most 6 MB as JSON, so the files of one Job can
be about 4.5 MB together. A larger input throws `InputTooLargeError` before
anything is sent. A Job the tool rejects throws `JobFailedError` with the
tool's message. In the browser, pass a `File` from an `<input type="file">`.

### Chat Completions (OpenAI-compatible)

```typescript
const completion = await client.chatCompletion(
  [
    { role: 'system', content: 'Answer in one sentence.' },
    { role: 'user', content: 'What is an archipelago?' },
  ],
  { model: 'auto', temperature: 0.3 } // any OpenAI parameter
);
console.log(completion.choices[0].message.content);

for await (const chunk of client.chatCompletionStream(messages)) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? '');
}
```

An answer that reaches `max_tokens` ends with `finish_reason: 'length'`. Send it back with
`continue_final_message: true` to get the rest: the model goes on from its last character,
and the response holds only the new text.

```typescript
const messages: ChatMessage[] = [{ role: 'user', content: 'Tell me the history of lighthouses.' }];
const model = 'gguf-qwen3.5-4b';
let [choice] = (await client.chatCompletion(messages, { model })).choices;
let answer = choice.message.content ?? '';

while (choice.finish_reason === 'length') {
  const soFar: ChatMessage[] = [...messages, { role: 'assistant', content: answer }];
  [choice] = (await client.chatCompletion(soFar, { model, continue_final_message: true })).choices;
  answer += choice.message.content ?? '';
}
```

This works with GGUF models, without `tools` or `response_format`.

### Tool Calling and Agents

Describe a tool with a JSON schema and a `run` function. `runAgent` sends the
conversation, runs the tools the model asks for (concurrently), feeds the
results back, and returns the final answer.

```typescript
import type { Tool } from '@archipelag/sdk';

const getWeather: Tool = {
  name: 'get_weather',
  description: 'Current weather for a city',
  parameters: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
  run: async ({ city }) => ({ city, temp: 4, sky: 'rain' }),
};

const result = await client.runAgent(
  [{ role: 'user', content: 'Should I bring an umbrella in Oslo?' }],
  [getWeather],
  { maxSteps: 6, onStep: (message) => console.log(message.tool_calls ?? message.content) }
);
console.log(result.content);   // final answer
console.log(result.messages);  // full conversation, including tool calls and results
```

Tool errors are sent to the model as the tool's result, so it can recover.

### Errors

API errors are `ArchipelagError`s (or a subclass: `AuthenticationError`,
`InsufficientCreditsError`, `NotFoundError`, `ValidationError`,
`RateLimitError`). Each has `statusCode` (also `status`), `message`, `code`
(the API's short error code such as `not_found`, when it sent one), `details`
(further fields, such as the fields that failed validation) and
`responseBody`. A Job that fails throws `JobFailedError` (`jobId`, `errorCode`).

### React Usage

```tsx
import { ArchipelagProvider, useChat } from '@archipelag/react';

function App() {
  return (
    <ArchipelagProvider apiKey="ak_xxx">
      <ChatComponent />
    </ArchipelagProvider>
  );
}

function ChatComponent() {
  // The whole conversation is sent each turn; stop() cancels a streaming answer
  const { messages, send, stop, isLoading, streamingContent } = useChat();

  return (
    <div>
      {messages.map((msg, i) => (
        <div key={i}>
          <strong>{msg.role}:</strong> {msg.content}
        </div>
      ))}
      {isLoading && <div>Assistant: {streamingContent}</div>}
      <input
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !isLoading) {
            send(e.currentTarget.value);
            e.currentTarget.value = '';
          }
        }}
      />
    </div>
  );
}
```

## Development

This is a pnpm workspace.

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Run tests
pnpm test
```

## Contributing

Contributions are welcome! Please see our [Contributing Guidelines](https://github.com/archipelag-io/.github/blob/main/CONTRIBUTING.md) and [Code of Conduct](https://github.com/archipelag-io/.github/blob/main/CODE_OF_CONDUCT.md).

## License

MIT
