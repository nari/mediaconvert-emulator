# MediaConvert Emulator

A lightweight, local emulator for **AWS Elemental MediaConvert** that actually transcodes video with FFmpeg.

> **Disclaimer:** This is an independent open-source project. It is **not** an official AWS product and is not affiliated with or endorsed by Amazon Web Services. "AWS" and "MediaConvert" are trademarks of Amazon.com, Inc. or its affiliates.

## Overview

Applications that use the AWS SDK for MediaConvert can run against this emulator locally and in CI without AWS resources or costs. It is not a mock: it reads real input files from S3-compatible storage, probes them with `ffprobe`, transcodes them with `ffmpeg`, writes the outputs back to S3, and publishes MediaConvert-shaped job state change events to EventBridge.

It does **not** try to be a full clone of MediaConvert. It covers the subset that local development and E2E tests need, and it rejects everything else explicitly instead of ignoring it.

## Features

- Wire-compatible with the official AWS SDKs (restJson1, API version `2017-08-29`): Probe, CreateJob, GetJob, ListJobs, CancelJob, DescribeEndpoints
- Real media analysis (`ffprobe`) and real transcoding (`ffmpeg`, H.264 + AAC in MP4)
- Asynchronous jobs: `SUBMITTED → PROGRESSING → COMPLETE | ERROR | CANCELED`, with progress (`jobPercentComplete`)
- S3 input and output through any S3-compatible endpoint (Floci, LocalStack, MinIO, …)
- EventBridge `MediaConvert Job State Change` events (`PROGRESSING`, `COMPLETE`, `ERROR`, `CANCELED`)
- Unsupported settings are reported as a `BadRequestException` listing every offending JSON path
- In-memory job store, configurable concurrency, job timeout, idempotent `clientRequestToken`, graceful shutdown
- Single Docker image, non-root, multi-arch (`linux/amd64`, `linux/arm64`)

## Quick Start

```sh
docker run --rm -p 127.0.0.1:8080:8080 \
  -e AWS_ENDPOINT_URL=http://host.docker.internal:4566 \
  naridocker/mediaconvert-emulator:latest
```

The emulator needs an S3-compatible endpoint for input and output files. The easiest way is Docker Compose with [Floci](https://github.com/floci-io/floci), which provides S3, EventBridge and SQS.

## Docker Compose

```yaml
services:
  floci:
    image: floci/floci:latest
    ports:
      - "127.0.0.1:4566:4566"

  mediaconvert:
    image: naridocker/mediaconvert-emulator:latest
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      AWS_ENDPOINT_URL: http://floci:4566   # S3 and EventBridge
      EVENTBRIDGE_ENABLED: "true"
    depends_on:
      - floci
    cpus: 2
    mem_limit: 2g
```

### Use from another project

Include this repository's [`compose.yaml`](compose.yaml) from your project's `compose.yaml`. Docker Compose fetches it from GitHub; pin a tag:

```yaml
include:
  - https://github.com/nari/mediaconvert-emulator.git#v0.1.1:compose.yaml

services:
  app:
    build: .
    environment:
      AWS_ENDPOINT_URL: http://floci:4566
      AWS_ENDPOINT_URL_MEDIACONVERT: http://mediaconvert:8080
```

This starts `floci` and `mediaconvert` next to your services. From the host they listen on `127.0.0.1:4566` and `127.0.0.1:8080`; set `FLOCI_PORT` / `MEDIACONVERT_PORT` to change them. Set `MEDIACONVERT_EMULATOR_IMAGE` to use another image tag. Remote includes need a recent Docker Compose (tested with v5.7).

## AWS SDK Usage

No code changes are needed. Point MediaConvert at the emulator and everything else at your S3/EventBridge emulator with the standard SDK environment variables:

```sh
export AWS_REGION=us-east-1 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
export AWS_ENDPOINT_URL=http://localhost:4566                # Floci (S3, EventBridge, SQS, ...)
export AWS_ENDPOINT_URL_MEDIACONVERT=http://localhost:8080   # this emulator
```

Or set the endpoint explicitly:

```ts
import { MediaConvertClient, CreateJobCommand, GetJobCommand } from '@aws-sdk/client-mediaconvert';

const mc = new MediaConvertClient({ region: 'us-east-1', endpoint: 'http://localhost:8080' });

const { Job } = await mc.send(new CreateJobCommand({
  Role: 'arn:aws:iam::000000000000:role/MediaConvertRole',
  Settings: {
    Inputs: [{ FileInput: 's3://my-bucket/uploads/clip.mp4', AudioSelectors: { 'Audio Selector 1': { DefaultSelection: 'DEFAULT' } } }],
    OutputGroups: [{
      OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: 's3://my-bucket/encoded/' } },
      Outputs: [{
        NameModifier: '_720p',
        ContainerSettings: { Container: 'MP4' },
        VideoDescription: { Height: 720, CodecSettings: { Codec: 'H_264', H264Settings: { RateControlMode: 'QVBR', MaxBitrate: 5_000_000 } } },
        AudioDescriptions: [{ CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 128000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } } }],
      }],
    }],
  },
}));
// → s3://my-bucket/encoded/clip_720p.mp4
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` (JSON logs) |
| `AWS_REGION` | `us-east-1` | Region used in ARNs and SDK clients |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | `test` / `test` | Credentials for the S3/EventBridge endpoints |
| `AWS_ENDPOINT_URL` | – | Endpoint for all AWS services the emulator calls |
| `AWS_ENDPOINT_URL_S3` | – | S3 endpoint (overrides `AWS_ENDPOINT_URL`) |
| `AWS_ENDPOINT_URL_EVENTBRIDGE` | – | EventBridge endpoint (overrides `AWS_ENDPOINT_URL`) |
| `S3_FORCE_PATH_STYLE` | `true` | Use path-style S3 URLs |
| `MAX_CONCURRENT_JOBS` | `2` | Jobs transcoded in parallel; the rest wait as `SUBMITTED` |
| `JOB_TIMEOUT_SECONDS` | `600` | Jobs running longer fail with error code `1522` |
| `EVENTBRIDGE_ENABLED` | `false` | Publish job state change events |
| `EVENTBRIDGE_BUS_NAME` | `default` | Target event bus |
| `ACCOUNT_ID` | `000000000000` | Account ID used in ARNs and events |
| `MAX_INPUT_FILE_SIZE_BYTES` | `2147483648` | Larger inputs are rejected |
| `FFMPEG_THREADS` | `0` (auto) | `-threads` passed to FFmpeg |
| `WORK_DIR` | OS temp dir | Temporary files go to `$WORK_DIR/mediaconvert-emulator` (wiped on start and stop) |

## Supported APIs

| Operation | Method & path | Notes |
|---|---|---|
| Probe | `POST /2017-08-29/probe` | `s3://` URLs only, up to 10 files per request |
| CreateJob | `POST /2017-08-29/jobs` | Returns `201` with the job in `SUBMITTED` state |
| GetJob | `GET /2017-08-29/jobs/{id}` | |
| ListJobs | `GET /2017-08-29/jobs` | `maxResults`, `nextToken`, `order`, `status`, `queue` |
| CancelJob | `DELETE /2017-08-29/jobs/{id}` | Returns `202`; `ConflictException` for finished jobs |
| DescribeEndpoints | `POST /2017-08-29/endpoints` | Returns the emulator's own URL (deprecated in AWS) |
| Health check | `GET /health` | Not part of the AWS API |

Errors use the AWS shapes (`BadRequestException`, `NotFoundException`, `ConflictException`, `UnprocessableEntityException`, `InternalServerErrorException`) with the `X-Amzn-Errortype` header, so the SDK raises the usual exception classes.

## Supported Job Settings

Exactly one input and one or more `FILE_GROUP_SETTINGS` output groups.

| Setting | Support |
|---|---|
| `inputs[].fileInput` | `s3://bucket/key` |
| `inputs[].audioSelectors` | Default selection, or `selectorType: TRACK` with a single track |
| `fileGroupSettings.destination` | `s3://bucket/prefix/` or `s3://bucket/prefix/basename` |
| `outputs[].nameModifier`, `extension` | Yes (format identifiers such as `$dt$` are not supported) |
| `containerSettings.container` | `MP4` |
| `videoDescription.width` / `height` | Yes; one side only keeps the aspect ratio |
| `videoDescription.scalingBehavior` | `DEFAULT` (fit with padding), `STRETCH_TO_OUTPUT` |
| `codecSettings.codec` | `H_264` (libx264) |
| `h264Settings.rateControlMode` | `CBR`, `VBR` (`bitrate`, `maxBitrate`, `hrdBufferSize`), `QVBR` (approximated, see below) |
| `h264Settings.codecProfile` / `codecLevel` | `BASELINE`, `MAIN`, `HIGH` / `AUTO`, `LEVEL_1` … `LEVEL_5_2` |
| `h264Settings.framerateControl` | `INITIALIZE_FROM_SOURCE`, `SPECIFIED` (`framerateNumerator` / `framerateDenominator`) |
| `h264Settings.gopSize` / `gopSizeUnits` | `FRAMES`, `SECONDS`, `AUTO` |
| `h264Settings.numberBFramesBetweenReferenceFrames`, `numberReferenceFrames` | Yes |
| `audioDescriptions[]` | At most one per output; `AAC` with `bitrate`, `sampleRate`, `codingMode` (`1_0`, `2_0`, `5_1`, `AUTO`) |

**How other settings are handled.** Exported console job JSON contains many fields that only tune encoder quality or have default values (`afdSignaling: NONE`, `sceneChangeDetect`, `adaptiveQuantization`, …). These are accepted and recorded in `job.messages.info`. Any other setting, or a value that would change the output (for example `afdSignaling: AUTO`), is rejected with a `BadRequestException` listing every unsupported path. Approximations are recorded in `job.messages.warning`.

## Compatibility Matrix

| Area | Status |
|---|---|
| Request/response JSON field names, enums, status codes | ✅ Same as AWS (from the SDK's Smithy model) |
| Job lifecycle and `clientRequestToken` idempotency (60 s) | ✅ |
| Probe container/track metadata | ✅ Format, duration, bitrate, codecs, size, frame rate, channels, sample rate, color info |
| Probe `codecMetadata`, `hdrMetadata`, `rotation`, `startTimecode` | ❌ Not returned |
| EventBridge events | ✅ `PROGRESSING`, `COMPLETE`, `ERROR`, `CANCELED`; ❌ `STATUS_UPDATE`, `INPUT_INFORMATION`, `NEW_WARNING`, `QUEUE_HOP` |
| Error codes | ✅ `1010`, `1020`, `1021`, `1401`, `1404`, `1517`, `1522`, `1999` |
| HLS, DASH, CMAF, MSS output groups | ❌ |
| H.265, AV1, VP9, ProRes, … | ❌ |
| Captions, DRM, image inserter, preprocessors, multiple inputs, clipping | ❌ |
| Queues, presets, job templates, tags, IAM | ❌ |

## Known Limitations

- **QVBR is approximated** with x264 CRF (`crf = 37 − 2 × qualityLevel`, capped at `maxBitrate`). Quality and bitrate differ from AWS. Encoding is never bit-exact.
- **Inputs without audio:** when an output requests audio from the default selector but the input has no audio, the emulator omits audio and adds a warning. AWS may fail such jobs with error `1021`.
- **HTTP(S) inputs are rejected** to avoid SSRF. Use `s3://` URLs.
- Jobs live in memory, are never evicted, and are lost when the container restarts; restart long-running instances periodically. Running jobs fail with `1999` on shutdown.
- Job IDs look like `<epoch-ms>-<random>`; treat them as opaque strings.
- Outputs are uploaded with a single `PutObject`, so each output is limited to 5 GB.
- Requests are not authenticated (no SigV4 verification, no IAM). **Do not expose the emulator to the internet.**

## Architecture

```
AWS SDK ──HTTP──▶ Fastify routes ──▶ settings validation ──▶ in-memory job store
                     │ Probe                                   │ (semaphore: MAX_CONCURRENT_JOBS)
                     ▼                                         ▼
          S3 GetObject → ffprobe            worker: S3 download → ffprobe → ffmpeg → S3 upload
                                                               │
                                              job status update → EventBridge PutEvents
```

| File | Responsibility |
|---|---|
| `src/index.ts` | Startup, signal handling, graceful shutdown |
| `src/server.ts` | HTTP routes and AWS error responses |
| `src/settings.ts` | Job settings validation → output plan |
| `src/ffmpeg.ts` | FFmpeg argument generation and execution |
| `src/probe.ts` | ffprobe → Probe API mapping |
| `src/jobs.ts` | Job store, queue, worker, state transitions |
| `src/s3.ts` | S3 URI parsing, download, upload |
| `src/events.ts` | EventBridge events |

FFmpeg is always executed with an argument array (no shell). Only validated numbers and enum values from the request reach the command line, and temporary files use fixed names inside a per-job directory created with `mkdtemp`.

## Development

Requires Node.js 24+. TypeScript runs directly through Node's type stripping, so there is no build step.

```sh
npm ci
npm run typecheck
npm test                       # unit tests (no FFmpeg required)
npm start                      # needs ffmpeg/ffprobe on PATH
```

## Testing

| Suite | Command | Requirements |
|---|---|---|
| Unit | `npm test` | none |
| Integration + E2E | `npm run test:docker` | Docker (runs the tests in a container with FFmpeg and Floci) |
| Integration + E2E (host) | `FLOCI_URL=http://localhost:4566 npm run test:integration` | ffmpeg on PATH, a running Floci |

Integration tests call the emulator through `@aws-sdk/client-mediaconvert`. EventBridge calls are captured by a stub server. The E2E test uploads a video to S3, runs Probe and CreateJob, verifies the output, and receives the `COMPLETE` event through an EventBridge rule and an SQS queue in Floci. With `npm run test:docker` the E2E test runs against the built runtime image, so it checks the image that is shipped. All test media is generated with FFmpeg (`testsrc2`, `sine`).

## Releasing

Pushing a tag such as `v1.2.3` builds `linux/amd64` and `linux/arm64` images and pushes `1.2.3`, `1.2`, `1` and `latest` to Docker Hub. Configure the `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets and the `DOCKERHUB_IMAGE` variable (for example `yourname/mediaconvert-emulator`) in the repository settings.

## Contributing

Issues and pull requests are welcome. When adding support for a setting, please:

1. Confirm the behavior against the AWS documentation or the SDK's Smithy model.
2. Move the setting from "unsupported" to "supported" in `src/settings.ts` and map it in `src/ffmpeg.ts`.
3. Add unit tests, and an integration test if the setting changes the output file.

## License

The source code is licensed under the [MIT License](LICENSE).

The Docker image bundles FFmpeg from Alpine Linux, which is built with GPL components (libx264, libx265) and is licensed under the **GPL v3 or later**. See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for details and source information.
