# Contributing

Thanks for your interest! This guide covers running the emulator from source, the tests, and how to check behavior against real AWS.

## Ground rules

- **Do not guess AWS behavior.** Confirm it in the AWS documentation or the SDK's Smithy model, and note the source in [docs/design.md](docs/design.md).
- **Never ignore a setting silently.** Every setting is either supported, accepted without effect, or rejected with its JSON path (see `src/settings.ts`). Approximations add a job warning.
- **Document differences from AWS** in the "Differences from AWS" section of the README.
- **Keep it small.** No new dependencies beyond the standard library, Fastify and the AWS SDK.

## Run from source

You need Node.js 24 or later, and `ffmpeg` / `ffprobe` on your `PATH`. Node runs the TypeScript directly, so there is no build step.

```sh
npm ci
AWS_ENDPOINT_URL=http://localhost:4566 npm start   # needs a running Floci
```

To try a local build in Docker instead:

```sh
docker build -t mediaconvert-emulator:local .
MEDIACONVERT_EMULATOR_IMAGE=mediaconvert-emulator:local docker compose up -d
```

## Tests

| Command | What it runs | Needs |
|---|---|---|
| `npm run typecheck` | TypeScript type check | – |
| `npm test` | Unit tests | – |
| `npm run test:docker` | Integration and E2E tests in containers, against the built image | Docker |
| `FLOCI_URL=http://localhost:4566 npm run test:integration` | Integration and E2E tests on the host | ffmpeg, a running Floci |

Before you open a pull request, run `npm run typecheck && npm test`. If you changed `src/` or the `Dockerfile`, run `npm run test:docker` too.

- **Integration tests** (`test/integration/api.test.ts`) call the emulator through `@aws-sdk/client-mediaconvert`. A stub server captures the EventBridge calls.
- **The E2E test** (`test/integration/e2e.test.ts`) uploads a video, runs Probe and CreateJob, checks the output file, and receives the `COMPLETE` event through an EventBridge rule and SQS in Floci.
- Test videos are generated with FFmpeg (`testsrc2`, `sine`), so there are no media files in the repository.

## Checking against AWS

Two tools check that the emulator behaves like MediaConvert.

### Contract check (every test run)

The AWS SDK quietly ignores unknown fields and tolerates missing ones, so a working SDK call does not prove the response is right. In integration and E2E tests, every raw response is therefore checked against the official AWS Smithy model ([`test/contract`](test/contract)). The check covers status codes, field names, types, enum values, required fields, ranges and error types. A mismatch fails the test that made the call.

The model excerpt is generated from the AWS SDK repository:

```sh
node test/contract/update-model.ts [commit]
```

### Comparison with real AWS (manual)

The model cannot tell you which optional fields AWS actually returns, or what its errors say. [`test/compat`](test/compat) sends the same requests to real MediaConvert and to the emulator, then compares the responses and events.

```sh
# 1. Real AWS. Creates a bucket, an IAM role, an EventBridge rule and an SQS queue
#    named mce-compat-*, and deletes them at the end, even on failure.
AWS_PROFILE=your-profile AWS_REGION=ap-northeast-1 test/compat/run.sh aws out/aws fixtures/

# 2. The emulator, with Floci
MC_ENDPOINT=http://localhost:8080 FLOCI_URL=http://localhost:4566 AWS_REGION=us-east-1 \
  test/compat/run.sh emulator out/emulator fixtures/

# 3. Report
node test/compat/compare.ts out/aws out/emulator
```

To run the 55 AV1 / VP9 / WebM / Opus cases, add `RECORD=codecs.ts` to each `test/compat/run.sh` command. Use the same value for both AWS and the emulator recordings.

Create the test videos first with `test/compat/make-fixtures.sh fixtures/` (needs ffmpeg). Running it on AWS transcodes a few seconds of video, which costs a few cents at most. MediaConvert keeps the job history for 90 days; it cannot be deleted. The recordings contain your account ID, so do not commit them.

## Adding support for a setting

1. Check the setting in the AWS documentation or the Smithy model.
2. Mark it as supported in `src/settings.ts` and map it to FFmpeg arguments in `src/ffmpeg.ts`.
3. Add unit tests. If it changes the output file, add an integration test that inspects the file with `ffprobe`.
4. Update the job settings table in the README.

## Project layout

```
AWS SDK ──HTTP──▶ server.ts ──▶ settings.ts ──▶ jobs.ts (in-memory, MAX_CONCURRENT_JOBS at a time)
                     │ Probe                        │
                     ▼                              ▼
              s3.ts → probe.ts         s3.ts download → ffprobe → ffmpeg.ts → s3.ts upload
                                                    │
                                            events.ts → EventBridge
```

| File | Responsibility |
|---|---|
| `src/index.ts` | Startup and graceful shutdown |
| `src/config.ts` | Environment variables |
| `src/server.ts` | HTTP routes and AWS error responses |
| `src/settings.ts` | Validates job settings and builds an output plan |
| `src/ffmpeg.ts` | Builds FFmpeg arguments and runs FFmpeg |
| `src/probe.ts` | Maps ffprobe output to the Probe API |
| `src/jobs.ts` | Job store, queue, timeouts and state changes |
| `src/s3.ts` | S3 URIs, downloads and uploads |
| `src/events.ts` | EventBridge events |

Design notes and the research behind them are in [docs/design.md](docs/design.md) (Japanese).

## Releasing

Push a tag such as `v1.2.3`. GitHub Actions builds `linux/amd64` and `linux/arm64` images and pushes `1.2.3`, `1.2`, `1` and `latest` to Docker Hub. The workflow needs the `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets and the `DOCKERHUB_IMAGE` variable.

After a release, update the tag in the README's `include` example.
