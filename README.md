# MediaConvert Emulator

[![Docker Hub](https://img.shields.io/docker/v/naridocker/mediaconvert-emulator?sort=semver&label=docker%20hub)](https://hub.docker.com/r/naridocker/mediaconvert-emulator)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Run **AWS Elemental MediaConvert** on your machine. The emulator speaks the MediaConvert API, so the AWS SDK and the AWS CLI work unchanged. It transcodes for real with FFmpeg. Inputs and outputs go through a local S3 such as [Floci](https://github.com/floci-io/floci).

- **Real output.** Your jobs produce actual MP4 (H.264, AV1 or VP9 + AAC) and WebM (VP9 + Opus) files that you can play and inspect.
- **Same API.** Request and response shapes come from the official AWS model and have been compared with real MediaConvert.
- **No surprises.** If a setting is not supported, the job is rejected and the error names every unsupported field. Nothing is silently ignored.
- **Local only.** No AWS account, credentials or costs.

> This is an independent project, not an AWS product. "AWS" and "MediaConvert" are trademarks of Amazon.com, Inc. or its affiliates.

## Quick start

You need Docker and the [AWS CLI](https://aws.amazon.com/cli/).

**1. Start the emulator and Floci** (S3, EventBridge and SQS):

```sh
curl -O https://raw.githubusercontent.com/nari/mediaconvert-emulator/main/compose.yaml
docker compose up -d --wait
```

The emulator listens on `localhost:8080` and Floci on `localhost:4566`.

**2. Upload a video.** Any MP4 works. To make a 5-second test clip:

```sh
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/work" -w /work --entrypoint ffmpeg \
  naridocker/mediaconvert-emulator -loglevel error \
  -f lavfi -i testsrc2=duration=5 -f lavfi -i sine=duration=5 \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest sample.mp4
```

```sh
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_REGION=us-east-1

aws --endpoint-url http://localhost:4566 s3 mb s3://demo
aws --endpoint-url http://localhost:4566 s3 cp sample.mp4 s3://demo/inputs/sample.mp4
```

**3. Create a job:**

```sh
cat > settings.json <<'EOF'
{
  "Inputs": [{
    "FileInput": "s3://demo/inputs/sample.mp4",
    "AudioSelectors": { "Audio Selector 1": { "DefaultSelection": "DEFAULT" } }
  }],
  "OutputGroups": [{
    "OutputGroupSettings": {
      "Type": "FILE_GROUP_SETTINGS",
      "FileGroupSettings": { "Destination": "s3://demo/outputs/" }
    },
    "Outputs": [{
      "NameModifier": "_360p",
      "ContainerSettings": { "Container": "MP4" },
      "VideoDescription": {
        "Height": 360,
        "CodecSettings": { "Codec": "H_264", "H264Settings": { "RateControlMode": "QVBR", "MaxBitrate": 1000000 } }
      },
      "AudioDescriptions": [{
        "CodecSettings": { "Codec": "AAC", "AacSettings": { "Bitrate": 96000, "CodingMode": "CODING_MODE_2_0", "SampleRate": 48000 } }
      }]
    }]
  }]
}
EOF

JOB_ID=$(aws --endpoint-url http://localhost:8080 mediaconvert create-job \
  --role arn:aws:iam::000000000000:role/MediaConvertRole \
  --settings file://settings.json --query Job.Id --output text)
```

**4. Check the result:**

```sh
aws --endpoint-url http://localhost:8080 mediaconvert get-job --id "$JOB_ID" --query Job.Status   # "COMPLETE"
aws --endpoint-url http://localhost:4566 s3 ls s3://demo/outputs/                                  # sample_360p.mp4
```

Run `docker compose down` when you are done.

## Use it from your application

Keep your code as it is. Point MediaConvert at the emulator and everything else at Floci with the standard AWS SDK environment variables:

```sh
AWS_ENDPOINT_URL=http://localhost:4566               # S3, EventBridge, SQS, ... (Floci)
AWS_ENDPOINT_URL_MEDIACONVERT=http://localhost:8080  # MediaConvert (this emulator)
AWS_ACCESS_KEY_ID=test                               # any value; the AWS SDK needs one to sign requests
AWS_SECRET_ACCESS_KEY=test
AWS_REGION=us-east-1
```

Or pass the endpoint in code:

```ts
import { MediaConvertClient } from '@aws-sdk/client-mediaconvert';

const mediaConvert = new MediaConvertClient({ endpoint: 'http://localhost:8080' });
```

### Add it to your Docker Compose project

Include this repository's `compose.yaml` and pin a release tag:

```yaml
include:
  - https://github.com/nari/mediaconvert-emulator.git#v0.4.0:compose.yaml

services:
  app:
    build: .
    environment:
      AWS_ENDPOINT_URL: http://floci:4566
      AWS_ENDPOINT_URL_MEDIACONVERT: http://mediaconvert:8080
```

This adds the `floci` and `mediaconvert` services. Use `FLOCI_PORT` and `MEDIACONVERT_PORT` to change the host ports, and `MEDIACONVERT_EMULATOR_IMAGE` to use another image. Remote includes need a recent Docker Compose (tested with v5.7).

### Job state change events

With `EVENTBRIDGE_ENABLED=true` the emulator sends `MediaConvert Job State Change` events to EventBridge, in the same format as AWS. Create an EventBridge rule in Floci to route them to SQS or another target, just like on AWS.

## Configuration

All settings are environment variables. Only `AWS_ENDPOINT_URL` is required.

| Variable | Default | Description |
|---|---|---|
| `AWS_ENDPOINT_URL` | *(required)* | Where the emulator reaches S3 and EventBridge, e.g. `http://floci:4566`. The emulator does not start without it, so it never calls real AWS. |
| `AWS_ENDPOINT_URL_S3` | – | S3 endpoint, if different from `AWS_ENDPOINT_URL` |
| `AWS_ENDPOINT_URL_EVENTBRIDGE` | – | EventBridge endpoint, if different from `AWS_ENDPOINT_URL` |
| `EVENTBRIDGE_ENABLED` | `false` | Send job state change events |
| `EVENTBRIDGE_BUS_NAME` | `default` | Event bus for those events |
| `AWS_REGION` | `us-east-1` | Region in ARNs and events |
| `ACCOUNT_ID` | `000000000000` | Account ID in ARNs and events |
| `MAX_CONCURRENT_JOBS` | `2` | Jobs that run at the same time. Others wait as `SUBMITTED`. |
| `JOB_TIMEOUT_SECONDS` | `600` | Longer jobs fail with error code `1522` |
| `MAX_INPUT_FILE_SIZE_BYTES` | `2147483648` (2 GiB) | Larger inputs fail |
| `FFMPEG_THREADS` | `0` (auto) | Threads per FFmpeg process |
| `PORT` | `8080` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug` or `trace` (JSON logs) |
| `WORK_DIR` | OS temp dir | Temporary files go to `$WORK_DIR/mediaconvert-emulator`, which is wiped on start and stop |

The emulator always uses the credentials `test` / `test` and path-style S3 URLs. It ignores `AWS_ACCESS_KEY_ID`, `AWS_PROFILE` and similar variables from its environment.

## What is supported

### APIs

| Operation | Notes |
|---|---|
| `CreateJob` | Returns `201` with the job in `SUBMITTED` state. `clientRequestToken` makes retries idempotent for 60 seconds. Waiting jobs run by descending `priority`, then submission order. |
| `GetJob`, `ListJobs` | `ListJobs` supports `maxResults`, `nextToken`, `order`, `status` and `queue` |
| `CancelJob` | Cancels a `SUBMITTED` or `PROGRESSING` job. Does nothing to a finished one, like AWS. |
| `Probe` | `s3://` URLs only, up to 10 files |
| `DescribeEndpoints` | Returns the emulator's own URL (deprecated on AWS) |
| `GET /health` | Health check (not an AWS API) |

Errors use the AWS error types and the `X-Amzn-Errortype` header, so the SDK throws the usual exceptions (`BadRequestException`, `NotFoundException`, …).

### Job settings

A job has exactly one input and one or more file group outputs (`FILE_GROUP_SETTINGS`).

| Setting | Supported values |
|---|---|
| `inputs[].fileInput` | `s3://bucket/key` |
| `inputs[].audioSelectors` | Default selection, or `selectorType: TRACK` with a single track in `tracks` (the first audio track if omitted). `tracks` requires `selectorType`. Tracks are numbered among the audio tracks only, so `[1]` is the first audio track. |
| `inputs[].videoSelector.rotate` | `DEGREE_0` (default), `DEGREES_90`, `DEGREES_180`, `DEGREES_270`, `AUTO`. As on AWS, rotation metadata in the input is ignored unless you set `AUTO`. |
| `fileGroupSettings.destination` | `s3://bucket/prefix/` or `s3://bucket/prefix/basename` |
| `outputs[].nameModifier`, `extension` | Plain strings (format identifiers such as `$dt$` are not supported) |
| `containerSettings.container` | `MP4` (H.264, AV1 or VP9 video; AAC audio), `WEBM` (VP9 video, Opus audio; no audio-only outputs). Other combinations are rejected. |
| `containerSettings.mp4Settings.moovPlacement` | `PROGRESSIVE_DOWNLOAD` (default, fast start), `NORMAL` |
| `videoDescription.width`, `height` | Yes. Set one side to keep the aspect ratio. As on AWS, the output keeps the pixel aspect ratio of the input. |
| `videoDescription.scalingBehavior` | `DEFAULT` (fit with padding), `STRETCH_TO_OUTPUT` |
| `codecSettings.codec` | `H_264`, `AV1`, `VP9` |
| `h264Settings.rateControlMode` | `CBR`, `VBR` (`bitrate`, `maxBitrate`, `hrdBufferSize`), `QVBR` (approximated) |
| `h264Settings.codecProfile`, `codecLevel` | `BASELINE` (requires `entropyEncoding: CAVLC` and `numberBFramesBetweenReferenceFrames`), `MAIN`, `HIGH`; `AUTO`, `LEVEL_1` … `LEVEL_5_2` |
| `h264Settings.entropyEncoding` | `CABAC`, `CAVLC` |
| `h264Settings.framerateControl` | `INITIALIZE_FROM_SOURCE`, `SPECIFIED` (`framerateNumerator`, `framerateDenominator`) |
| `h264Settings.gopSize`, `gopSizeUnits` | `FRAMES` (default when `gopSize` is set), `SECONDS`, or `AUTO` without `gopSize` |
| `h264Settings.interlaceMode` | `PROGRESSIVE`. As on AWS, interlaced inputs are not deinterlaced. When they are scaled, AWS keeps the fields apart but the emulator does not. |
| `h264Settings.numberBFramesBetweenReferenceFrames`, `numberReferenceFrames` | Yes |
| `av1Settings.rateControlMode` | `QVBR` only, and it must be set (approximated; requires `maxBitrate`) |
| `av1Settings.gopSize`, `gopSizeUnits` | Optional. `FRAMES` (default), `SECONDS`. |
| `av1Settings.bitDepth` | `BIT_8` (default), `BIT_10` |
| `vp9Settings.rateControlMode` | `VBR` (`bitrate` is required; `maxBitrate` defaults to twice the `bitrate` and is ignored with `qualityTuningLevel: MULTI_PASS_HQ`) |
| `av1Settings`, `vp9Settings`: `framerateControl` | Same as `h264Settings.framerateControl` |
| `audioDescriptions[]` | At most one per output. `AAC` with `bitrate`, `sampleRate`, `codingMode` (`1_0`, `2_0`, `5_1`, `AUTO`), or `OPUS` with `bitrate`, `sampleRate`, `channels` (default `2`; as on AWS, `0` also gives stereo for mono and stereo inputs, and fails with error `1040` for inputs with more channels). Both support the `languageCode` fallback. |

**Everything else.** Job JSON exported from the AWS console contains many fields that only tune quality or repeat defaults (`sceneChangeDetect`, `adaptiveQuantization`, `afdSignaling: NONE`, …). The emulator accepts these and lists them in `job.messages.info`. The same goes for fine-grained encoder hints it cannot follow: `slices`, `gopClosedCadence`, `gopBReference`, `minIInterval`, `dynamicSubGop`, `repeatPps`, `hrdBufferInitialFillPercentage`, `hrdBufferFinalFillPercentage`, `cslgAtom`, and `framerateConversionAlgorithm` `INTERPOLATE` / `FRAMEFORMER`. Any other field that would change the output, such as `afdSignaling: AUTO`, is rejected with a `BadRequestException` that lists every unsupported path. Approximations are listed in `job.messages.warning`.

Not supported: HLS, DASH, CMAF and MSS outputs, codecs other than H.264, AV1, VP9, AAC and Opus, captions, DRM, image inserter, preprocessors, multiple inputs, clipping, queues, presets, job templates, tags, `jobsQueries`, search, certificates, policy, versions and resource shares.

## Differences from AWS

Response shapes are checked against the official AWS model in every test run. In December 2026 we also sent 55 requests to real MediaConvert, compared the responses and events, and aligned the emulator with them, down to error messages and warning codes. We also compared the 56 AV1 / VP9 / WebM / Opus cases in `test/compat/codecs.ts` with real MediaConvert in `ap-northeast-1` on December 11, 2026. These differences remain:

**Jobs**

- A job starts as soon as a slot is free. On AWS it stays `SUBMITTED` for about a second.
- Any `queue` is accepted. AWS returns `NotFoundException` for a queue that does not exist.
- An `audioSourceName` that matches no audio selector is rejected. AWS accepts the job.
- If several settings are invalid, the error lists all of them. AWS reports only the first.
- `messages.info` and `messages.warning` hold emulator-specific notes about the settings.
- Jobs are kept in memory only. They are never removed, and they are lost on restart. Running jobs fail with error `1999` on shutdown.

**HTTP**

- CORS preflight (`OPTIONS`) is not supported, so arbitrary websites cannot call the local API from a browser.

**Transcoding**

- QVBR is approximated with x264 CRF (`crf = 37 − 2 × qualityLevel`, capped at `maxBitrate`) for H.264 and SVT-AV1 CRF (`crf = 63 − 4 × qualityLevel`) for AV1, where a `maxBitrate` above 100 Mbps is treated as 100 Mbps. VP9 is encoded in a single pass whatever the `qualityTuningLevel`. Quality and bitrate differ from AWS, and no output is bit-exact.
- AWS accepts AV1 `rateControlMode: CBR`; the emulator supports QVBR only.
- AWS fails extremely small AV1 outputs such as 32×32 with error `1040`; the emulator transcodes them.
- AWS fails a job with error `1040` when an AV1 `maxBitrate` is too high for the resolution. The emulator transcodes it.
- An AV1 `slices` value that is not a power of two is rejected with a `BadRequestException`. AWS accepts the job and then fails it with error `1040`.
- When `qvbrSettings` is omitted, the emulator assumes quality level 7. AWS picks the level itself.
- Omitting `containerSettings` means MP4. AWS rejects the job.
- Outputs that change the frame rate can be a little longer than on AWS (2.08 s instead of 2.00 s for a 2-second clip converted from 30 to 24 fps).
- The only warning codes are `230001` and `230005` (missing color metadata) and `240000` (silent audio added because the input has none).
- Each output is uploaded with a single `PutObject`, so outputs are limited to 5 GB.
- `http://` and `https://` inputs are rejected to prevent SSRF. Use `s3://`.

**Probe**

- `codecMetadata` is returned for H.264 and HEVC only. `hdrMetadata` and `startTimecode` are not returned.

**Events**

- `STATUS_UPDATE` and `QUEUE_HOP` are not sent.
- `COMPLETE` events lack `blackVideoDetected`, `paddingInserted` and the `qvbr*` statistics.

## Security

The emulator does not check request signatures or IAM permissions, and anyone who can reach it can run FFmpeg on your machine. **Do not expose it to the internet.** The provided `compose.yaml` binds it to `127.0.0.1` only.

FFmpeg is started with an argument list, never through a shell, and only validated numbers and enum values from the request reach its command line.

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the emulator from source, the test suites, and how to compare it with real AWS.

## License

The source code is licensed under the [MIT License](LICENSE).

The Docker image bundles FFmpeg from Alpine Linux, which includes GPL components (libx264, libx265) and is licensed under the **GPL v3 or later**. See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).
