# Changelog

All notable changes to `@archipelag/sdk` and `@archipelag/react` are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- `continue_final_message` in `ChatCompletionParams`: it carries an answer that ended with `finish_reason: 'length'` on from its last character. 0.4.0 passes it through too, without the type's description.

## [0.4.0] - 2026-12-15

`@archipelag/react` has no changes; its version moves with `@archipelag/sdk`.

### Added
- `client.tools.run(slug, { input, files, wait, timeout, pollInterval })` runs a tool Cargo (`resize`, `convert-image`, `pdf-extract`, ...). It base64-encodes the files into the input, submits the Job, waits for it (default timeout 300 000 ms) and returns a `ToolResult`.
  - `files` is an object of input field to a file (`Uint8Array`, Node.js `Buffer`, `ArrayBuffer` or `Blob`/`File`) or a list of files. For the tools in `TOOL_FILE_FIELDS` (resize, ocr, audio-convert, video-thumbnail, pdf-extract, pdf-merge, xlsx-parse, ...) it can be the file, or list of files, alone.
  - `ToolResult`: `raw` is the result object; `get(field)` reads a field. `files` maps every base64 file in it whose type is known from its first bytes (images, audio, video, PDF, ZIP) to a `ToolFile` (`name`, `data`, `mime`, `ext`), keyed by path such as `image` or `thumbnails[0].image`. `file(name)` decodes any base64 field.
  - `wait: false` returns the submitted Job; `client.tools.wait(job)` waits for it later.
  - `buildToolInput(slug, input, files)` builds a tool Job's input without sending it.
- `InputTooLargeError` (a `ValidationError`): a tool Job's input is over 6 MB as JSON (`TOOL_INPUT_LIMIT`), so files of about 4.5 MB together. It is thrown before the Job is sent.
- Every `ArchipelagError` has `code`, `details` and `status` (the same as `statusCode`). The SDK reads all three error bodies of the API: `{ error: "<code>", message, details }`, `{ error: "<text>" }`, and the OpenAI-compatible `{ error: { message, type, code } }`. New `parseErrorBody(body, fallback)`.
- `SDK_VERSION`.

### Fixed
- A 400 response raised `ValidationError` with `statusCode` 422; it now has the response's status. `responseBody` is now set on every API error, not only on the generic one.

### Changed
- HTTP 413 throws `ValidationError` (it was `ArchipelagError`; `ValidationError` is a subclass of it).

## [0.3.1] - 2026-12-13

### Fixed
- The packages' homepage pointed to `docs.archipelag.io/sdk/javascript`, which does not exist. It now points to https://docs.archipelag.io/sdks/javascript/.

## [0.3.0] - 2026-12-12

The Jobs API and image generation now match the Coordinator's API. The old
Job shape never matched it (`waitForJob` and `generateImage` never returned),
so it is replaced rather than kept alongside.

### Changed

- `Job` is now `{ id, state, workload, input, output, error, createdAt, startedAt, completedAt }`:
  - `status` is replaced by `state`, of the new type `JobState`
    (`submitted`, `queued`, `assigned`, `started`, `streaming`, `retrying`,
    `succeeded`, `failed`, `cancelled`, `expired`).
  - `workloadId` and `workloadSlug` are replaced by `workload`, the Cargo's slug.
  - `output` is a `JobOutput` object (`{ text?, result?, events? }`) or `null`, not a string.
  - `error`, `startedAt` and `completedAt` are `null` when unset.
- `JobStatus` is replaced by `JobState`. New type `TerminalJobState`.
- `listJobs(limit)` reads the API's `{ jobs: [...] }` list. Its `offset` parameter
  is gone: the API has no offset.
- `cancelJob` returns the new `CancelJobResult` (`{ id, state, message }`), not a `Job`.
- `waitForJob` throws `JobFailedError` when the Job failed, was cancelled or
  expired (`errorCode` is the state), and `TimeoutError` (was a plain
  `ArchipelagError`) when `timeout` passes.
- `generateImage` runs the `diffusers-stable-diffusion` Cargo by default
  (there is no `sdxl` Cargo), with 512×512, 20 steps and guidance scale 7.5.
  It sends only these defaults and the options you set, reads the image from
  `output.result`, and waits up to 10 s for an image that is stored just after
  the Job succeeded. Without an image it throws `JobFailedError` with
  `errorCode` `no_image`. `guidanceScale: 0` is now sent as 0.
- `streamJob` reads the Coordinator's named SSE events. `StreamEventType` gains
  `result`; `StreamEvent` gains `state`, `width`, `height`, `seed`, `result`
  and `output`. A stream timeout arrives as an `error` event, and the
  generator ends after `done` or `error`.
- `useImage` (`@archipelag/react`): `onFinish` is called with the image only.
- `Account`, `Workload` and `ApiKey` match their endpoints:
  - `Account` is `{ id, email, name, credits, role }`. `id` is a number, `credits` is read from the API's decimal string, and `createdAt` is gone.
  - `Workload` is `{ slug, name, description, runtimeType, requirements, pricing }`:
    - `requirements` is `{ vramMb, cpuCores, ramMb }` and `pricing` is `{ perJob, perToken, perSecond }`, in credits.
    - They replace `requiredVramMb`, `requiredRamMb` and `pricePerJob`.
    - `id` and `isEnabled` are gone.
  - `ApiKey` is `{ id, name, keyPrefix, scopes, createdAt, lastUsedAt }`. `prefix` is now `keyPrefix`, `id` is a number, and `expiresAt` is gone.
- `listWorkloads` and `listApiKeys` read the API's `{ workloads: [...] }` and `{ api_keys: [...] }`. `createApiKey` reads `{ api_key: { ..., key } }`. `deleteApiKey` takes a number or a string.
- `RuntimeType` lists the runtimes the catalog uses (`llmcpp`, `diffusers`, `container`, `wasm`), and allows others.

### Removed

- `ImageResult.usage`, `Job.usage`, `Job.durationMs` and `StreamEvent.usage`:
  the API reports no usage for Jobs, so these were always empty.

### Fixed

- API responses are read as sent. The client expected a `{ data: ... }`
  envelope, which the API does not use, so every Jobs call returned `undefined`.
- Error messages come from the API's `{ error, message }` body; validation
  errors read `details`.
