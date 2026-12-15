/**
 * @archipelag/sdk - Official JavaScript/TypeScript SDK for Archipelag.io
 *
 * @example
 * ```typescript
 * import { Archipelag } from '@archipelag/sdk';
 *
 * const client = new Archipelag({ apiKey: 'ak_xxx' });
 *
 * // Chat
 * const result = await client.chat('Hello!');
 * console.log(result.content);
 *
 * // Streaming
 * await client.chatStream('Tell me a story', {
 *   onToken: (token) => process.stdout.write(token),
 *   onDone: (usage) => console.log(`\n[${usage.totalTokens} tokens]`),
 * });
 *
 * // Image generation
 * const image = await client.generateImage('a sunset over mountains');
 * // image.imageData contains base64-encoded PNG
 *
 * // Tool Cargos: files in, files out
 * const result = await client.tools.run('resize', {
 *   input: { width: 320, format: 'webp' },
 *   files: readFileSync('photo.jpg'),
 * });
 * writeFileSync('thumb.webp', result.file('image').data);
 * ```
 */

export { Archipelag, SDK_VERSION } from './client';
export {
  DEFAULT_TOOL_TIMEOUT,
  TOOL_FILE_FIELDS,
  ToolResult,
  Tools,
  buildToolInput,
  type ToolFile,
  type ToolFileInput,
  type ToolFiles,
  type ToolRunOptions,
  type ToolWaitOptions,
} from './tool-cargos';
export * from './types';
export * from './errors';
