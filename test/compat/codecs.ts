// AV1 / VP9 / WebM / Opus の比較。run.sh から RECORD=codecs.ts で呼ぶ（環境変数は record.ts と同じ）。
// 全ケースの CreateJob を流してから終了を待ち、応答と出力ファイルの Content-Type を記録する
import fs from 'node:fs/promises';
import { CreateJobCommand, GetJobCommand, MediaConvertClient } from '@aws-sdk/client-mediaconvert';
import { HeadObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { onRawResponse, type RawResponse } from '../contract/check.ts';

const env = (k: string) => process.env[k] || (() => { throw new Error(`${k} is required`); })();
const [bucket, role, runId, out] = ['BUCKET', 'ROLE_ARN', 'RUN_ID', 'OUT'].map(env);
const region = env('AWS_REGION');
const mc = new MediaConvertClient({ region, endpoint: process.env.MC_ENDPOINT || undefined });
const s3 = new S3Client({ region, ...(process.env.MC_ENDPOINT && { endpoint: env('FLOCI_URL'), forcePathStyle: true }) });
const steps: Record<string, RawResponse> = {};
let current: string | undefined;
onRawResponse(mc, (raw) => { if (current) steps[current] = raw; });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Obj = Record<string, unknown>;
// 値に undefined を渡したキーは SDK が送らないので、省略の確認に使える
const video = (Codec: string, key: string, s: Obj, extra: Obj = {}) => ({ VideoDescription: { Width: 320, Height: 180, CodecSettings: { Codec, [key]: s, ...extra } } });
const av1 = (s: Obj = {}, extra: Obj = {}) => video('AV1', 'Av1Settings', { RateControlMode: 'QVBR', MaxBitrate: 1_000_000, GopSize: 1, GopSizeUnits: 'SECONDS', QvbrSettings: { QvbrQualityLevel: 7 }, ...s }, extra);
const vp9 = (s: Obj = {}) => video('VP9', 'Vp9Settings', { RateControlMode: 'VBR', Bitrate: 400_000, ...s });
const h264 = () => video('H_264', 'H264Settings', { RateControlMode: 'QVBR', MaxBitrate: 1_000_000 });
const aac = { AudioDescriptions: [{ CodecSettings: { Codec: 'AAC', AacSettings: { Bitrate: 96000, CodingMode: 'CODING_MODE_2_0', SampleRate: 48000 } } }] };
const opus = (s: Obj = { Bitrate: 96000, Channels: 2, SampleRate: 48000 }) => ({ AudioDescriptions: [{ CodecSettings: { Codec: 'OPUS', OpusSettings: s } }] });
const MP4 = { ContainerSettings: { Container: 'MP4' } };
const WEBM = { ContainerSettings: { Container: 'WEBM' } };

type Case = { input?: string; outputs: Obj[] };
const one = (...parts: Obj[]): Case => ({ outputs: [Object.assign({}, ...parts)] });
const cases: Record<string, Case> = {
  mixed: { outputs: [{ ...MP4, ...h264(), ...aac }, { ...MP4, ...av1(), ...aac }, { ...WEBM, ...vp9(), ...opus() }] },
  // AV1
  'av1-no-rate-control': one(MP4, av1({ RateControlMode: undefined })),
  'av1-cbr': one(MP4, av1({ RateControlMode: 'CBR', Bitrate: 400_000, MaxBitrate: undefined, QvbrSettings: undefined })),
  'av1-no-max': one(MP4, av1({ MaxBitrate: undefined })),
  'av1-max-huge': one(MP4, av1({ MaxBitrate: 1_152_000_000 })),
  'av1-qvbr-with-bitrate': one(MP4, av1({ Bitrate: 400_000 })),
  'av1-no-qvbr-settings': one(MP4, av1({ QvbrSettings: undefined })),
  'av1-no-gop': one(MP4, av1({ GopSize: undefined, GopSizeUnits: undefined })),
  'av1-gop-zero': one(MP4, av1({ GopSize: 0 })),
  'av1-gop-units-omitted': one(MP4, av1({ GopSize: 20, GopSizeUnits: undefined })),
  'av1-gop-auto': one(MP4, av1({ GopSizeUnits: 'AUTO' })),
  'av1-gop-fraction': one(MP4, av1({ GopSize: 0.5 })),
  'av1-10bit': one(MP4, av1({ BitDepth: 'BIT_10' })),
  'av1-fps': one(MP4, av1({ FramerateControl: 'SPECIFIED', FramerateNumerator: 24, FramerateDenominator: 1 })),
  'av1-fps-missing': one(MP4, av1({ FramerateControl: 'SPECIFIED' })),
  'av1-slices-3': one(MP4, av1({ Slices: 3 })),
  'av1-bframes-16': one(MP4, av1({ NumberBFramesBetweenReferenceFrames: 16 })),
  'av1-with-h264-settings': one(MP4, av1({}, { H264Settings: { RateControlMode: 'CBR', Bitrate: 1_000_000 } })),
  'av1-no-settings': one(MP4, av1({}, { Av1Settings: undefined })),
  'av1-tiny': one(MP4, { VideoDescription: { ...av1().VideoDescription, Width: 32, Height: 32 } }),
  'av1-odd': one(MP4, { VideoDescription: { ...av1().VideoDescription, Width: 321, Height: 181 } }),
  // VP9
  'vp9-no-rate-control': one(WEBM, vp9({ RateControlMode: undefined }), opus()),
  'vp9-no-bitrate': one(WEBM, vp9({ Bitrate: undefined }), opus()),
  'vp9-max-low': one(WEBM, vp9({ MaxBitrate: 200_000 }), opus()),
  'vp9-mp-max': one(WEBM, vp9({ MaxBitrate: 600_000, QualityTuningLevel: 'MULTI_PASS' }), opus()),
  'vp9-hq-max': one(WEBM, vp9({ MaxBitrate: 600_000, QualityTuningLevel: 'MULTI_PASS_HQ' }), opus()),
  'vp9-fps': one(WEBM, vp9({ FramerateControl: 'SPECIFIED', FramerateNumerator: 24, FramerateDenominator: 1 }), opus()),
  'vp9-fps-missing': one(WEBM, vp9({ FramerateControl: 'SPECIFIED' }), opus()),
  'vp9-no-settings': one(WEBM, video('VP9', 'Vp9Settings', undefined as never), opus()),
  // コンテナとの組み合わせ
  'webm-vp9-aac': one(WEBM, vp9(), aac),
  'webm-av1-opus': one(WEBM, av1(), opus()),
  'webm-h264-opus': one(WEBM, h264(), opus()),
  'mp4-vp9-aac': one(MP4, vp9(), aac),
  'mp4-av1-opus': one(MP4, av1(), opus()),
  'mp4-h264-opus': one(MP4, h264(), opus()),
  'mp4-opus-only': one(MP4, opus()),
  'webm-opus-only': one(WEBM, opus()),
  'webm-video-only': one(WEBM, vp9()),
  'webm-mp4-settings': one({ ContainerSettings: { Container: 'WEBM', Mp4Settings: {} } }, vp9(), opus()),
  'no-container-vp9': one(vp9(), opus()),
  'webm-extension': one(WEBM, vp9(), opus(), { Extension: 'mkv' }),
  // Opus
  'opus-empty': one(WEBM, vp9(), opus({})),
  'opus-no-settings': one(WEBM, vp9(), { AudioDescriptions: [{ CodecSettings: { Codec: 'OPUS' } }] }),
  'opus-bitrate-65000': one(WEBM, vp9(), opus({ Bitrate: 65000 })),
  'opus-bitrate-low': one(WEBM, vp9(), opus({ Bitrate: 24000 })),
  'opus-rate-44100': one(WEBM, vp9(), opus({ SampleRate: 44100 })),
  'opus-rate-16000': one(WEBM, vp9(), opus({ SampleRate: 16000 })),
  'opus-channels-1': one(WEBM, vp9(), opus({ Channels: 1 })),
  'opus-channels-3': one(WEBM, vp9(), opus({ Channels: 3 })),
  'opus-mono-follow': { input: 'mono.mp4', ...one(WEBM, vp9(), opus({ Channels: 0 })) },
  'opus-mono-omitted': { input: 'mono.mp4', ...one(WEBM, vp9(), opus({})) },
  'opus-surround-follow': { input: 'surround.mp4', ...one(WEBM, vp9(), opus({ Channels: 0 })) },
  'opus-surround-omitted': { input: 'surround.mp4', ...one(WEBM, vp9(), opus({})) },
  'opus-surround-2': { input: 'surround.mp4', ...one(WEBM, vp9(), opus({ Channels: 2 })) },
  'opus-silence': { input: 'video-only.mp4', ...one(WEBM, vp9(), opus({})) },
  // QVBR の品質と CRF の対応を見る
  'av1-quality': { outputs: [1, 4, 7, 10].map((QvbrQualityLevel) => ({ ...MP4, ...av1({ MaxBitrate: 20_000_000, QvbrSettings: { QvbrQualityLevel } }) })) },
};

async function step<T>(name: string, call: () => Promise<T>): Promise<T | undefined> {
  current = name;
  try {
    return await call();
  } catch (err) {
    if (!steps[name]) console.error(`${name}: no response recorded`, err);
    return undefined;
  } finally {
    current = undefined;
    console.error(`${name}: ${steps[name]?.status ?? '-'} ${steps[name]?.errorType ?? ''}`);
  }
}

const ids: [string, string][] = [];
for (const [name, { input = 'sample.mp4', outputs }] of Object.entries(cases)) {
  const res = await step(`create-${name}`, () => mc.send(new CreateJobCommand({
    Role: role, UserMetadata: { compatRun: runId, compatCase: name }, Priority: -50, // 同じキューの他のジョブを待たせない
    Settings: {
      Inputs: [{ FileInput: `s3://${bucket}/inputs/${input}`, AudioSelectors: { 'Audio Selector 1': { DefaultSelection: 'DEFAULT' } } }],
      OutputGroups: [{
        OutputGroupSettings: { Type: 'FILE_GROUP_SETTINGS', FileGroupSettings: { Destination: `s3://${bucket}/outputs/${name}` } },
        Outputs: outputs.map((o, i) => ({ NameModifier: `_${i}`, ...o })),
      }],
    },
  } as never)));
  if (res?.Job?.Id) ids.push([name, res.Job.Id]);
  await sleep(500);
}
for (const [name, Id] of ids) {
  const end = Date.now() + 600_000;
  while (!['COMPLETE', 'ERROR', 'CANCELED'].includes((await mc.send(new GetJobCommand({ Id }))).Job!.Status!) && Date.now() < end) await sleep(2000);
  await step(`job-${name}`, () => mc.send(new GetJobCommand({ Id })));
}
const types: Record<string, string | undefined> = {};
for (const { Key } of (await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: 'outputs/' }))).Contents ?? []) {
  types[Key!] = (await s3.send(new HeadObjectCommand({ Bucket: bucket, Key }))).ContentType;
}
await fs.writeFile(out, JSON.stringify(steps, null, 2) + '\n');
await fs.writeFile(out.replace('responses', 'content-types'), JSON.stringify(types, null, 2) + '\n');
