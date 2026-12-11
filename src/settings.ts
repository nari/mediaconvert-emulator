import path from 'node:path';
import { badRequest, type ValidationError } from './errors.ts';
import { parseS3Uri, type S3Location } from './s3.ts';

// ジョブ設定（ワイヤ上の camelCase JSON）を検証し、FFmpeg 用の出力計画に変換する。
// 各キーは次のいずれかに分類する:
//   supported   : FFmpeg 引数に変換する
//   no-op       : 指定値なら受け付けて messages.info に記録する（コンソール書き出しの既定値対策）
//   unsupported : 400 BadRequestException でパスを列挙する

// position は 1 始まりのセレクター番号（エラーメッセージ用）
export type AudioSelector = { track?: number; position?: number };
export type Rotate = (typeof ROTATE)[number];
export type VideoCodec = keyof typeof VIDEO_SETTINGS;
export type AudioCodec = keyof typeof AUDIO_SETTINGS;
export type Container = keyof typeof CONTAINERS;
export type VideoPlan = {
  codec: VideoCodec;
  tenBit?: boolean;
  rotate?: Rotate;
  width?: number;
  height?: number;
  stretch: boolean;
  profile?: string;
  level?: string;
  bitrate?: number;
  maxBitrate?: number;
  bufSize?: number;
  cbr: boolean;
  crf?: number;
  framerate?: [number, number];
  gop?: { size: number; units: 'FRAMES' | 'SECONDS' };
  bFrames?: number;
  refs?: number;
  coder?: 'cabac' | 'cavlc';
};
export type AudioPlan = { codec: AudioCodec; selectorName: string; selector: AudioSelector; bitrate?: number; sampleRate?: number; channels?: number; autoChannels?: boolean; languageCode?: string };
export type OutputPlan = { groupIndex: number; outputIndex: number; destination: S3Location; container: Container; faststart: boolean; video?: VideoPlan; audio?: AudioPlan };
export type Plan = { inputUri: string; rotate?: Rotate; outputs: OutputPlan[]; info: string[]; warnings: string[] };

// コーデックと、その設定のキー
const VIDEO_SETTINGS = { H_264: 'h264Settings', AV1: 'av1Settings', VP9: 'vp9Settings' } as const;
const AUDIO_SETTINGS = { AAC: 'aacSettings', OPUS: 'opusSettings' } as const;
// コンテナに入れられるコーデック（出典は docs/design.md 6.5）
const CONTAINERS = {
  MP4: { extension: 'mp4', video: ['H_264', 'AV1', 'VP9'], audio: ['AAC'] },
  WEBM: { extension: 'webm', video: ['VP9'], audio: ['OPUS'] },
} as const satisfies Record<string, { extension: string; video: readonly VideoCodec[]; audio: readonly AudioCodec[] }>;

const ROTATE = ['DEGREE_0', 'DEGREES_90', 'DEGREES_180', 'DEGREES_270', 'AUTO'] as const;

type Obj = Record<string, unknown>;
const ANY = Symbol('any');
// no-op として受け付ける値の一覧（ANY は任意の値）
type NoOp = Record<string, readonly unknown[] | typeof ANY>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class Ctx {
  errors: string[] = [];
  info: string[] = [];
  warnings: string[] = [];
  validation: ValidationError[] = [];

  // 実機と同じ文面の検証エラー。"settings.outputs[0].width" を JSON ポインタ "/outputs/0/width" にして報告する
  invalid(at: string, message: string) {
    const pointer = at.replace(/^settings/, '').replace(/[.[]/g, '/').replace(/\]/g, '');
    this.errors.push(`${pointer}: ${message}`);
    this.validation.push({ message, dataPath: [pointer] });
  }

  fail() {
    return badRequest(this.errors.join('; '), this.validation.length ? this.validation : undefined);
  }

  private range(v: number, at: string, min: number, max: number): number | undefined {
    if (v >= min && v <= max) return v;
    this.invalid(at, v < min ? `Should be greater than or equal to ${min}` : `Should be less than or equal to ${max}`);
    return undefined;
  }

  // 未知のキー・no-op 以外の値を検出する。obj が object でなければ false
  keys(obj: unknown, at: string, supported: readonly string[], noop: NoOp = {}): obj is Obj {
    if (!isObj(obj)) {
      this.errors.push(`${at} must be an object`);
      return false;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (supported.includes(k) || v === undefined || v === null) continue;
      const allowed = noop[k];
      if (allowed === ANY || allowed?.includes(v)) {
        this.info.push(`${at}.${k}=${JSON.stringify(v)} is accepted but has no effect in the emulator`);
        continue;
      }
      this.errors.push(allowed ? `${at}.${k}=${JSON.stringify(v)} is not supported by the emulator` : `${at}.${k} is not supported by the emulator`);
    }
    return true;
  }

  int(v: unknown, at: string, min: number, max: number): number | undefined {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isInteger(v)) {
      this.errors.push(`${at} must be an integer between ${min} and ${max}`);
      return undefined;
    }
    return this.range(v, at, min, max);
  }

  num(v: unknown, at: string, min: number, max: number): number | undefined {
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      this.errors.push(`${at} must be a number between ${min} and ${max}`);
      return undefined;
    }
    return this.range(v, at, min, max);
  }

  oneOf<T extends string | number>(v: unknown, at: string, values: readonly T[]): T | undefined {
    if (v === undefined || v === null) return undefined;
    if (!values.includes(v as T)) {
      this.errors.push(`${at}=${JSON.stringify(v)} is not supported by the emulator (supported: ${values.join(', ')})`);
      return undefined;
    }
    return v as T;
  }
}

// CreateJob リクエスト本体のトップレベル
const STATUS_INTERVALS = ['SECONDS_10', 'SECONDS_12', 'SECONDS_15', 'SECONDS_20', 'SECONDS_30', 'SECONDS_60', 'SECONDS_120', 'SECONDS_180', 'SECONDS_240', 'SECONDS_300', 'SECONDS_360', 'SECONDS_420', 'SECONDS_480', 'SECONDS_540', 'SECONDS_600'] as const;

const REQUEST_NOOP: NoOp = {
  statusUpdateInterval: STATUS_INTERVALS, billingTagsSource: ['QUEUE', 'PRESET', 'JOB_TEMPLATE', 'JOB'],
  simulateReservedQueue: ['DISABLED', 'ENABLED'], tags: ANY, jobEngineVersion: ANY, accelerationSettings: ANY,
};

export function validateCreateJob(body: unknown): Plan {
  const ctx = new Ctx();
  if (!ctx.keys(body, 'request', ['role', 'settings', 'clientRequestToken', 'userMetadata', 'queue', 'priority'], REQUEST_NOOP)) {
    throw badRequest(ctx.errors.join('; '));
  }
  if (typeof body.role !== 'string' || body.role === '') ctx.errors.push("The 'role' field is required.");
  if (isObj(body.accelerationSettings) && body.accelerationSettings.mode !== 'DISABLED') {
    ctx.errors.push('accelerationSettings.mode must be DISABLED in the emulator');
  }
  if (body.clientRequestToken !== undefined && (typeof body.clientRequestToken !== 'string' || body.clientRequestToken.length > 64 || !/^[\x00-\x7f]*$/.test(body.clientRequestToken))) {
    ctx.errors.push('clientRequestToken must be a string of up to 64 ASCII characters');
  }
  if (body.userMetadata !== undefined && !(isObj(body.userMetadata) && Object.values(body.userMetadata).every((v) => typeof v === 'string'))) {
    ctx.errors.push('userMetadata must be a map of strings');
  }
  if (body.queue !== undefined && typeof body.queue !== 'string') ctx.errors.push('queue must be a string');
  ctx.int(body.priority, 'request.priority', -50, 50);
  if (body.tags !== undefined && !(isObj(body.tags) && Object.values(body.tags).every((v) => typeof v === 'string'))) {
    ctx.errors.push('tags must be a map of strings');
  }
  if (body.settings == null) {
    ctx.errors.push("The 'settings' field is required.");
    throw badRequest(ctx.errors.join('; '), []);
  }
  const plan = validateSettings(body.settings, ctx);
  if (ctx.errors.length) throw ctx.fail();
  return plan;
}

function validateSettings(settings: unknown, ctx: Ctx): Plan {
  const plan: Plan = { inputUri: '', outputs: [], info: ctx.info, warnings: ctx.warnings };
  if (!ctx.keys(settings, 'settings', ['inputs', 'outputGroups'], { timecodeConfig: ANY, followSource: [1] })) return plan;

  // 入力
  const inputs = settings.inputs;
  if (!Array.isArray(inputs) || inputs.length !== 1) {
    ctx.errors.push('settings.inputs must contain exactly one input (multiple inputs are not supported by the emulator)');
    return plan;
  }
  const selectors = validateInput(inputs[0], ctx, plan);

  // 出力グループ
  const groups = settings.outputGroups;
  if (groups === undefined) {
    ctx.invalid('settings', 'outputGroups is a required property');
    return plan;
  }
  if (!Array.isArray(groups) || groups.length === 0) {
    ctx.errors.push('settings.outputGroups must contain at least one output group');
    return plan;
  }
  const inputBase = plan.inputUri ? path.posix.parse(parseS3Uri(plan.inputUri).key).name : '';
  const seen = new Set<string>();
  groups.forEach((g, gi) => validateGroup(g, gi, ctx, plan, selectors, inputBase, seen));
  return plan;
}

const VIDEO_SELECTOR_NOOP: NoOp = {
  alphaBehavior: ['DISCARD'], colorSpace: ['FOLLOW'], colorSpaceUsage: ANY, embeddedTimecodeOverride: ANY,
  padVideo: ['DISABLED'], sampleRange: ['FOLLOW'], selectorType: ['AUTO'],
};

function validateInput(input: unknown, ctx: Ctx, plan: Plan): Map<string, AudioSelector> {
  const at = 'settings.inputs[0]';
  const selectors = new Map<string, AudioSelector>();
  if (!ctx.keys(input, at, ['fileInput', 'audioSelectors', 'videoSelector'], {
    timecodeSource: ANY, timecodeStart: ANY, psiControl: ANY, filterEnable: ['AUTO', 'DISABLE'],
    filterStrength: [0], deblockFilter: ['DISABLED'], denoiseFilter: ['DISABLED'], inputScanType: ['AUTO'],
  })) return selectors;

  if (typeof input.fileInput !== 'string') {
    ctx.errors.push(`${at}.fileInput is required`);
  } else {
    try {
      const loc = parseS3Uri(input.fileInput);
      if (!loc.key || loc.key.endsWith('/')) throw badRequest('missing object key');
      plan.inputUri = input.fileInput;
    } catch {
      ctx.errors.push(`${at}.fileInput must be an s3://bucket/key URI (HTTP(S) inputs are not supported by the emulator)`);
    }
  }

  const vs = input.videoSelector;
  if (vs !== undefined && vs !== null && ctx.keys(vs, `${at}.videoSelector`, ['rotate'], VIDEO_SELECTOR_NOOP)) {
    plan.rotate = ctx.oneOf(vs.rotate, `${at}.videoSelector.rotate`, ROTATE);
  }

  if (input.audioSelectors !== undefined) {
    if (!isObj(input.audioSelectors)) {
      ctx.errors.push(`${at}.audioSelectors must be a map`);
      return selectors;
    }
    for (const [name, sel] of Object.entries(input.audioSelectors)) {
      const sat = `${at}.audioSelectors["${name}"]`;
      if (!ctx.keys(sel, sat, ['selectorType', 'tracks'], { defaultSelection: ANY, offset: [0], programSelection: ANY })) continue;
      const type = ctx.oneOf(sel.selectorType, `${sat}.selectorType`, ['TRACK'] as const);
      if (sel.tracks !== undefined && sel.tracks !== null) {
        if (!type) ctx.errors.push(`/inputs/0/audioSelectors/${name}: selectorType is a required property`);
        const tracks = sel.tracks;
        if (!Array.isArray(tracks) || tracks.length !== 1 || !Number.isInteger(tracks[0]) || (tracks[0] as number) < 1) {
          ctx.errors.push(`${sat}.tracks must contain exactly one track number >= 1 in the emulator`);
          continue;
        }
        selectors.set(name, { track: tracks[0] as number, position: Object.keys(input.audioSelectors).indexOf(name) + 1 });
      } else {
        selectors.set(name, {});
      }
    }
  }
  return selectors;
}

function validateGroup(
  group: unknown, gi: number, ctx: Ctx, plan: Plan, selectors: Map<string, AudioSelector>, inputBase: string, seen: Set<string>,
) {
  const at = `settings.outputGroups[${gi}]`;
  if (!ctx.keys(group, at, ['outputGroupSettings', 'outputs'], { name: ANY, customName: ANY })) return;
  const gs = group.outputGroupSettings;
  if (!ctx.keys(gs, `${at}.outputGroupSettings`, ['type', 'fileGroupSettings'])) return;
  if (gs.type !== 'FILE_GROUP_SETTINGS') {
    ctx.errors.push(`${at}.outputGroupSettings.type=${JSON.stringify(gs.type)} is not supported by the emulator (supported: FILE_GROUP_SETTINGS)`);
    return;
  }
  const fgs = gs.fileGroupSettings;
  if (!ctx.keys(fgs, `${at}.outputGroupSettings.fileGroupSettings`, ['destination'])) return;
  let dest: S3Location;
  try {
    dest = parseS3Uri(fgs.destination);
  } catch {
    ctx.errors.push(`${at}.outputGroupSettings.fileGroupSettings.destination must be an s3:// URI`);
    return;
  }
  if (dest.key.includes('$')) {
    ctx.errors.push(`${at}.outputGroupSettings.fileGroupSettings.destination: format identifiers ($...$) are not supported by the emulator`);
    return;
  }
  // destination の末尾がファイル名ならそれを、なければ入力ファイル名をベース名にする（FileGroupSettings.Destination の仕様）
  const dir = dest.key === '' || dest.key.endsWith('/') ? dest.key : dest.key.slice(0, dest.key.lastIndexOf('/') + 1);
  const base = dest.key === '' || dest.key.endsWith('/') ? inputBase : dest.key.slice(dir.length);

  const outputs = group.outputs;
  if (!Array.isArray(outputs) || outputs.length === 0) {
    ctx.errors.push(`${at}.outputs must contain at least one output`);
    return;
  }
  outputs.forEach((out, oi) => {
    const oat = `${at}.outputs[${oi}]`;
    if (!ctx.keys(out, oat, ['nameModifier', 'extension', 'containerSettings', 'videoDescription', 'audioDescriptions'], { outputSettings: ANY })) return;
    if (outputs.length > 1 && !out.nameModifier) ctx.errors.push(`${oat}.nameModifier is required when an output group has multiple outputs`);
    for (const k of ['nameModifier', 'extension'] as const) {
      const v = out[k];
      if (v !== undefined && (typeof v !== 'string' || v.includes('$') || v.includes('/') || v.length > 256)) {
        ctx.errors.push(`${oat}.${k} must be a string without "/" or format identifiers`);
      }
    }
    if (out.nameModifier === '') ctx.errors.push(`${oat}.nameModifier must not be empty`);
    const containerSettings = out.containerSettings;
    const specifiedContainer = isObj(containerSettings)
      ? ctx.oneOf(containerSettings.container, `${oat}.containerSettings.container`, ['MP4', 'WEBM'] as const)
      : undefined;
    const container = specifiedContainer || 'MP4';
    const validContainer = !isObj(containerSettings) || containerSettings.container == null || specifiedContainer !== undefined;
    let faststart = container === 'MP4';
    if (containerSettings !== undefined && ctx.keys(containerSettings, `${oat}.containerSettings`, container === 'MP4' ? ['container', 'mp4Settings'] : ['container'])) {
      const mp4 = containerSettings.mp4Settings;
      if (mp4 != null && ctx.keys(mp4, `${oat}.containerSettings.mp4Settings`, ['moovPlacement'], {
        cslgAtom: ['INCLUDE', 'EXCLUDE'], cttsVersion: [0], freeSpaceBox: ['EXCLUDE'],
        audioDuration: ['DEFAULT_CODEC_DURATION'], c2paManifest: ['EXCLUDE'],
      })) {
        const moov = ctx.oneOf(mp4.moovPlacement, `${oat}.containerSettings.mp4Settings.moovPlacement`, ['PROGRESSIVE_DOWNLOAD', 'NORMAL'] as const);
        faststart = moov !== 'NORMAL';
      }
    }
    const video = out.videoDescription === undefined ? undefined : validateVideo(out.videoDescription, `${oat}.videoDescription`, ctx);
    const audio = validateAudio(out.audioDescriptions, `${oat}.audioDescriptions`, ctx, selectors);
    if (out.videoDescription === undefined && !(out.audioDescriptions as unknown[] | undefined)?.length) ctx.errors.push(`${oat} must have a videoDescription or audioDescriptions`);
    const allowed: { video: readonly VideoCodec[]; audio: readonly AudioCodec[] } = CONTAINERS[container];
    if (validContainer && container === 'WEBM' && out.videoDescription === undefined) {
      ctx.invalid(oat, 'When you set up an audio-only output, you must specify a container that MediaConvert supports for audio-only outputs. For a list of supported audio-only outputs, see https://docs.aws.amazon.com/console/mediaconvert/supported-codecs-containers-audio-only.');
    } else if (validContainer && ((video && !allowed.video.includes(video.codec)) || (audio && !allowed.audio.includes(audio.codec)))) {
      ctx.invalid(oat, "You specified a combination of output container and codec that isn't valid. For a list of supported codec and container combinations, see https://docs.aws.amazon.com/console/mediaconvert/reference-codecs-containers.");
    }

    const key = `${dir}${base}${(out.nameModifier as string | undefined) ?? ''}.${(out.extension as string | undefined) || CONTAINERS[container].extension}`;
    if (seen.has(`${dest.bucket}/${key}`)) ctx.errors.push(`${oat} would overwrite another output: s3://${dest.bucket}/${key}`);
    seen.add(`${dest.bucket}/${key}`);
    plan.outputs.push({
      groupIndex: gi, outputIndex: oi, destination: { bucket: dest.bucket, key }, container, faststart,
      video: video && { ...video, ...(plan.rotate && { rotate: plan.rotate }) }, audio,
    });
  });
}

const H264_NOOP: NoOp = {
  adaptiveQuantization: ['OFF', 'AUTO', 'LOW', 'MEDIUM', 'HIGH', 'HIGHER', 'MAX'],
  fieldEncoding: ['PAFF', 'FORCE_FIELD', 'MBAFF'], flickerAdaptiveQuantization: ['DISABLED', 'ENABLED'],
  framerateConversionAlgorithm: ['DUPLICATE_DROP', 'INTERPOLATE', 'FRAMEFORMER'], gopBReference: ['DISABLED', 'ENABLED'],
  interlaceMode: ['PROGRESSIVE'], parControl: ['INITIALIZE_FROM_SOURCE'],
  qualityTuningLevel: ['SINGLE_PASS', 'SINGLE_PASS_HQ', 'MULTI_PASS_HQ'], repeatPps: ['DISABLED', 'ENABLED'],
  sceneChangeDetect: ['DISABLED', 'ENABLED', 'TRANSITION_DETECTION'], slowPal: ['DISABLED'],
  spatialAdaptiveQuantization: ['DISABLED', 'ENABLED'], syntax: ['DEFAULT'], telecine: ['NONE'], temporalAdaptiveQuantization: ['DISABLED', 'ENABLED'],
  unregisteredSeiTimecode: ['DISABLED'], scanTypeConversionMode: ['INTERLACED', 'INTERLACED_OPTIMIZE'], dynamicSubGop: ['ADAPTIVE', 'STATIC'],
  writeMp4PackagingType: ['AVC1'], saliencyAwareEncoding: ['DISABLED', 'PREFERRED'], endOfStreamMarkers: ['INCLUDE'],
};
const AV1_NOOP: NoOp = {
  adaptiveQuantization: H264_NOOP.adaptiveQuantization, fastDecode: ['DISABLED'], filmGrainSynthesis: ['DISABLED'],
  framerateConversionAlgorithm: H264_NOOP.framerateConversionAlgorithm, numberBFramesBetweenReferenceFrames: [...Array(16).keys()],
  sceneChangeDetect: H264_NOOP.sceneChangeDetect, slices: [1, 2, 4, 8, 16, 32],
  spatialAdaptiveQuantization: ['DISABLED', 'ENABLED'], temporalAdaptiveQuantization: ['DISABLED', 'ENABLED'],
};
const VP9_NOOP: NoOp = {
  framerateConversionAlgorithm: H264_NOOP.framerateConversionAlgorithm, parControl: ['INITIALIZE_FROM_SOURCE'],
};
const LEVELS = ['AUTO', 'LEVEL_1', 'LEVEL_1_1', 'LEVEL_1_2', 'LEVEL_1_3', 'LEVEL_2', 'LEVEL_2_1', 'LEVEL_2_2', 'LEVEL_3', 'LEVEL_3_1', 'LEVEL_3_2', 'LEVEL_4', 'LEVEL_4_1', 'LEVEL_4_2', 'LEVEL_5', 'LEVEL_5_1', 'LEVEL_5_2'] as const;

function validateVideo(vd: unknown, at: string, ctx: Ctx): VideoPlan | undefined {
  if (!ctx.keys(vd, at, ['codecSettings', 'width', 'height', 'scalingBehavior', 'sharpness', 'fixedAfd'], {
    afdSignaling: ['NONE'], antiAlias: ['DISABLED', 'ENABLED'], colorMetadata: ['INSERT'], dropFrameTimecode: ['DISABLED', 'ENABLED'], respondToAfd: ['NONE'],
    timecodeInsertion: ['DISABLED'], chromaPositionMode: ['AUTO'], timecodeTrack: ['DISABLED'],
  })) return undefined;
  const cs = vd.codecSettings;
  const codec = isObj(cs) ? (Object.keys(VIDEO_SETTINGS) as VideoCodec[]).find((c) => c === cs.codec) : undefined;
  const plan: VideoPlan = { codec: codec ?? 'H_264', stretch: false, cbr: false };
  for (const [k, min, max] of [['sharpness', 0, 100], ['fixedAfd', 0, 15]] as const) {
    const value = ctx.int(vd[k], `${at}.${k}`, min, max);
    if (value !== undefined) ctx.info.push(`${at}.${k}=${value} is accepted but has no effect in the emulator`);
  }
  // yuv420p は偶数サイズが必要
  for (const k of ['width', 'height'] as const) {
    const v = ctx.int(vd[k], `${at}.${k}`, 32, 8192);
    if (v !== undefined && v % 2 !== 0) ctx.errors.push(`${at}.${k} must be an even number in the emulator`);
    plan[k] = v;
  }
  plan.stretch = ctx.oneOf(vd.scalingBehavior, `${at}.scalingBehavior`, ['DEFAULT', 'STRETCH_TO_OUTPUT'] as const) === 'STRETCH_TO_OUTPUT';

  const settingsKey = VIDEO_SETTINGS[plan.codec];
  if (!ctx.keys(cs, `${at}.codecSettings`, ['codec', settingsKey])) return undefined;
  if (!codec) {
    ctx.errors.push(`${at}.codecSettings.codec=${JSON.stringify(cs.codec)} is not supported by the emulator (supported: ${Object.keys(VIDEO_SETTINGS).join(', ')})`);
    return undefined;
  }
  const validate = { H_264: validateH264, AV1: validateAv1, VP9: validateVp9 }[codec];
  validate(cs[settingsKey] ?? {}, `${at}.codecSettings.${settingsKey}`, ctx, plan);
  return plan;
}

// framerateControl: SPECIFIED のときの [分子, 分母]
function validateFramerate(s: Obj, at: string, ctx: Ctx): VideoPlan['framerate'] {
  if (ctx.oneOf(s.framerateControl, `${at}.framerateControl`, ['INITIALIZE_FROM_SOURCE', 'SPECIFIED'] as const) !== 'SPECIFIED') return undefined;
  const n = ctx.int(s.framerateNumerator, `${at}.framerateNumerator`, 1, 2147483647);
  const d = ctx.int(s.framerateDenominator, `${at}.framerateDenominator`, 1, 2147483647);
  if (n !== undefined && d !== undefined) return [n, d];
  ctx.errors.push(`${at}.framerateNumerator and framerateDenominator are required when framerateControl is SPECIFIED`);
  return undefined;
}

// QVBR の品質（1/3 単位に丸める）。未指定は 7
function validateQvbrLevel(qvbr: unknown, at: string, ctx: Ctx, noop: NoOp = {}): number {
  if (qvbr === undefined || !ctx.keys(qvbr, at, ['qvbrQualityLevel', 'qvbrQualityLevelFineTune'], noop)) return 7;
  return Math.round(((ctx.int(qvbr.qvbrQualityLevel, `${at}.qvbrQualityLevel`, 1, 10) ?? 7)
    + (ctx.num(qvbr.qvbrQualityLevelFineTune, `${at}.qvbrQualityLevelFineTune`, 0, 1) ?? 0)) * 3) / 3;
}

function validateAv1(s: unknown, at: string, ctx: Ctx, plan: VideoPlan) {
  if (!ctx.keys(s, at, [
    'rateControlMode', 'maxBitrate', 'qvbrSettings', 'gopSize', 'gopSizeUnits', 'bitDepth',
    'framerateControl', 'framerateNumerator', 'framerateDenominator',
  ], AV1_NOOP)) return;
  if (s.rateControlMode == null) ctx.invalid(at, 'rateControlMode is a required property');
  else if (s.rateControlMode !== 'QVBR') ctx.errors.push(`${at}.rateControlMode=${JSON.stringify(s.rateControlMode)} is not supported by the emulator (supported: QVBR)`);
  plan.maxBitrate = ctx.int(s.maxBitrate, `${at}.maxBitrate`, 1000, 1152000000);
  if (s.maxBitrate == null) ctx.invalid(at, 'maxBitrate is a required property');
  // QVBR は SVT-AV1 の CRF で近似する（品質 1→CRF 59, 7→35, 10→23）
  plan.crf = Math.round(63 - 4 * validateQvbrLevel(s.qvbrSettings, `${at}.qvbrSettings`, ctx));
  ctx.warnings.push(`${at}: QVBR is approximated with SVT-AV1 CRF ${plan.crf} capped at maxBitrate`);
  if (plan.maxBitrate && plan.maxBitrate > 100_000_000) ctx.warnings.push(`${at}: maxBitrate is capped at 100 Mbps by the emulator`);

  const size = ctx.num(s.gopSize, `${at}.gopSize`, 0, Infinity);
  const units = ctx.oneOf(s.gopSizeUnits, `${at}.gopSizeUnits`, ['FRAMES', 'SECONDS'] as const) ?? 'FRAMES';
  if (size) plan.gop = { size, units };
  else if (size === 0) ctx.invalid(`${at}.gopSize`, 'Should be greater than 0');
  plan.tenBit = ctx.oneOf(s.bitDepth, `${at}.bitDepth`, ['BIT_8', 'BIT_10'] as const) === 'BIT_10';
  plan.framerate = validateFramerate(s, at, ctx);
}

function validateVp9(s: unknown, at: string, ctx: Ctx, plan: VideoPlan) {
  if (!ctx.keys(s, at, ['rateControlMode', 'bitrate', 'maxBitrate', 'qualityTuningLevel', 'framerateControl', 'framerateNumerator', 'framerateDenominator'], VP9_NOOP)) return;
  if (s.rateControlMode == null) ctx.invalid(at, 'rateControlMode is a required property');
  else ctx.oneOf(s.rateControlMode, `${at}.rateControlMode`, ['VBR'] as const);
  plan.bitrate = ctx.int(s.bitrate, `${at}.bitrate`, 1000, 480000000);
  if (s.bitrate == null) ctx.invalid(at, 'bitrate is a required property');
  const max = ctx.int(s.maxBitrate, `${at}.maxBitrate`, 1000, 480000000);
  const quality = ctx.oneOf(s.qualityTuningLevel, `${at}.qualityTuningLevel`, ['MULTI_PASS', 'MULTI_PASS_HQ'] as const);
  // maxBitrate は MULTI_PASS（既定）のときだけ有効で、既定値は bitrate の 2 倍（Vp9Settings.MaxBitrate の仕様）
  const ignored = quality === 'MULTI_PASS_HQ' && max !== undefined;
  if (ignored) ctx.info.push(`${at}.maxBitrate is ignored unless qualityTuningLevel is MULTI_PASS`);
  plan.maxBitrate = (ignored ? undefined : max) ?? (plan.bitrate && plan.bitrate * 2);
  ctx.warnings.push(`${at}: VP9 is encoded in a single pass regardless of qualityTuningLevel`);
  plan.framerate = validateFramerate(s, at, ctx);
}

function validateH264(h: unknown, hat: string, ctx: Ctx, plan: VideoPlan) {
  if (!ctx.keys(h, hat, [
    'rateControlMode', 'bitrate', 'maxBitrate', 'qvbrSettings', 'hrdBufferSize', 'codecProfile', 'codecLevel',
    'framerateControl', 'framerateNumerator', 'framerateDenominator', 'gopSize', 'gopSizeUnits',
    'numberBFramesBetweenReferenceFrames', 'numberReferenceFrames', 'entropyEncoding',
    'slices', 'softness', 'minIInterval', 'gopClosedCadence', 'hrdBufferInitialFillPercentage', 'hrdBufferFinalFillPercentage',
  ], H264_NOOP)) return;

  const mode = ctx.oneOf(h.rateControlMode, `${hat}.rateControlMode`, ['CBR', 'VBR', 'QVBR'] as const) ?? 'CBR';
  plan.bitrate = ctx.int(h.bitrate, `${hat}.bitrate`, 1000, 1152000000);
  plan.maxBitrate = ctx.int(h.maxBitrate, `${hat}.maxBitrate`, 1000, 1152000000);
  plan.bufSize = ctx.int(h.hrdBufferSize, `${hat}.hrdBufferSize`, 0, 1152000000) || undefined;
  const entropy = ctx.oneOf(h.entropyEncoding, `${hat}.entropyEncoding`, ['CABAC', 'CAVLC'] as const);
  if (entropy) plan.coder = entropy.toLowerCase() as VideoPlan['coder'];
  for (const [k, min, max] of [['slices', 1, 32], ['softness', 0, 128], ['minIInterval', 0, 30], ['gopClosedCadence', 0, 2147483647], ['hrdBufferInitialFillPercentage', 0, 100], ['hrdBufferFinalFillPercentage', 0, 100]] as const) {
    const value = ctx.int(h[k], `${hat}.${k}`, min, max);
    if (value !== undefined) ctx.info.push(`${hat}.${k}=${value} is accepted but has no effect in the emulator`);
  }
  if (mode === 'CBR' || mode === 'VBR') {
    if (mode === 'CBR' && (h.bitrate == null || h.maxBitrate != null)) {
      ctx.invalid(hat, "You set Rate control mode to CBR but the settings values for Bitrate and Max bitrate aren't compatible with CBR. When you use CBR, you must specify a value for Bitrate and you must not specify a value for Max bitrate. Adjust your job settings and then resubmit your job.");
    } else if (h.bitrate == null) {
      ctx.errors.push(`${hat}.bitrate is required when rateControlMode is ${mode}`);
    }
    plan.cbr = mode === 'CBR';
    if (h.qvbrSettings !== undefined) ctx.errors.push(`${hat}.qvbrSettings is only valid with rateControlMode QVBR`);
  } else {
    if (plan.maxBitrate === undefined) ctx.errors.push(`${hat}.maxBitrate is required when rateControlMode is QVBR`);
    const level = validateQvbrLevel(h.qvbrSettings, `${hat}.qvbrSettings`, ctx, { maxAverageBitrate: ANY });
    // QVBR は x264 の CRF で近似する（品質 1→CRF 35, 7→23, 10→17）
    plan.crf = Math.round((37 - 2 * level) * 10) / 10;
    ctx.warnings.push(`${hat}: QVBR is approximated with x264 CRF ${plan.crf} capped at maxBitrate`);
  }

  const profile = ctx.oneOf(h.codecProfile, `${hat}.codecProfile`, ['BASELINE', 'MAIN', 'HIGH'] as const);
  if (profile === 'BASELINE' && (entropy !== 'CAVLC' || h.numberBFramesBetweenReferenceFrames == null)) {
    ctx.errors.push(`${hat}.codecProfile=BASELINE requires entropyEncoding=CAVLC and numberBFramesBetweenReferenceFrames`);
  }
  plan.profile = profile?.toLowerCase();
  const level = ctx.oneOf(h.codecLevel, `${hat}.codecLevel`, LEVELS);
  plan.level = level && level !== 'AUTO' ? level.slice(6).replace('_', '.') : undefined;

  plan.framerate = validateFramerate(h, hat, ctx);

  const gopSize = ctx.num(h.gopSize, `${hat}.gopSize`, 0, Infinity);
  const units = ctx.oneOf(h.gopSizeUnits, `${hat}.gopSizeUnits`, ['FRAMES', 'SECONDS', 'AUTO'] as const);
  // 実機: gopSize だけなら FRAMES、AUTO との併用と 0 は 400（docs/design.md 6.3）
  if (gopSize === 0) ctx.errors.push(`${hat}.gopSize: Should be greater than 0`);
  else if (gopSize && units === 'AUTO') ctx.errors.push(`${hat}: In this output, you specified a value for GopSize and you set GopSizeUnits to AUTO. But these settings aren't compatible. Either remove GopSize from your job settings or set GopSizeUnits to FRAMES or SECONDS.`);
  else if (gopSize) plan.gop = { size: gopSize, units: units === 'SECONDS' ? units : 'FRAMES' };
  plan.bFrames = ctx.int(h.numberBFramesBetweenReferenceFrames, `${hat}.numberBFramesBetweenReferenceFrames`, 0, 7);
  plan.refs = ctx.int(h.numberReferenceFrames, `${hat}.numberReferenceFrames`, 1, 6);
}

// 仕様の LanguageCode enum
const LANGUAGE_CODES = new Set(`
  AAR ABK AFR AKA AMH ARA ARG ASM AVA AVE AYM AZE BAK BAM BEL BEN BIH BIS BOD BOS BRE BUL CAT CES CHA CHE CHU CHV COR COS
  CRE CYM DAN DEU DIV DZO ELL ENG ENM EPO EST EUS EWE FAO FAS FIJ FIN FRA FRM FRY FUL GER GLA GLE GLG GLV GRN GUJ HAT HAU
  HEB HER HIN HMO HRV HUN HYE IBO IDO III IKU ILE INA IND IPK ISL ITA JAV JPN KAL KAN KAS KAT KAU KAZ KHM KIK KIN KIR KOM
  KON KOR KUA KUR LAO LAT LAV LIM LIN LIT LTZ LUB LUG MAH MAL MAR MKD MLG MLT MON MRI MSA MYA NAU NAV NBL NDE NDO NEP NLD
  NNO NOB NOR NYA OCI OJI ORI ORJ ORM OSS PAN PLI POL POR PUS QAA QPC QUE ROH RON RUN RUS SAG SAN SIN SLK SLV SME SMO SNA
  SND SOM SOT SPA SQI SRB SRD SRP SSW SUN SWA SWE TAH TAM TAT TEL TGK TGL THA TIR TNG TON TSN TSO TUK TUR TWI UIG UKR URD
  UZB VEN VIE VOL WLN WOL XHO YID YOR ZHA ZHO ZUL
`.trim().split(/\s+/));

const AAC_CHANNELS = { CODING_MODE_1_0: 1, CODING_MODE_2_0: 2, CODING_MODE_5_1: 6 } as const;

function validateAudio(descs: unknown, at: string, ctx: Ctx, selectors: Map<string, AudioSelector>): AudioPlan | undefined {
  if (descs === undefined || (Array.isArray(descs) && descs.length === 0)) return undefined;
  if (!Array.isArray(descs) || descs.length !== 1) {
    ctx.errors.push(`${at} must contain at most one audio description in the emulator`);
    return undefined;
  }
  const ad = descs[0];
  const aat = `${at}[0]`;
  if (!ctx.keys(ad, aat, ['codecSettings', 'audioSourceName', 'languageCode', 'customLanguageCode'], {
    audioTypeControl: ['FOLLOW_INPUT'], languageCodeControl: ['FOLLOW_INPUT'], audioType: ANY, streamName: ANY,
  })) return undefined;

  // 未指定時は "Audio Selector 1"（MediaConvert の既定セレクター名）
  const selectorName = typeof ad.audioSourceName === 'string' ? ad.audioSourceName : 'Audio Selector 1';
  const selector = selectors.get(selectorName);
  if (!selector) {
    if (ad.audioSourceName !== undefined || selectors.size > 0) {
      ctx.errors.push(`${aat}.audioSourceName "${selectorName}" does not match any audio selector in settings.inputs[0].audioSelectors`);
      return undefined;
    }
    ctx.info.push(`${aat}: no audio selector is defined; the first audio track of the input is used`);
  }
  const cs = ad.codecSettings;
  const codec = isObj(cs) ? (Object.keys(AUDIO_SETTINGS) as AudioCodec[]).find((c) => c === cs.codec) : undefined;
  const plan: AudioPlan = { codec: codec ?? 'AAC', selectorName, selector: selector ?? {} };
  if (ad.customLanguageCode !== undefined && ad.customLanguageCode !== null) ctx.errors.push(`${aat}.customLanguageCode is not supported by the emulator`);
  if (ad.languageCode !== undefined && ad.languageCode !== null) {
    if (typeof ad.languageCode !== 'string' || !LANGUAGE_CODES.has(ad.languageCode)) ctx.errors.push(`${aat}.languageCode=${JSON.stringify(ad.languageCode)} is not a valid LanguageCode`);
    else plan.languageCode = ad.languageCode.toLowerCase();
  }

  if (!ctx.keys(cs, `${aat}.codecSettings`, ['codec', AUDIO_SETTINGS[plan.codec]])) return undefined;
  if (!codec) {
    ctx.errors.push(`${aat}.codecSettings.codec=${JSON.stringify(cs.codec)} is not supported by the emulator (supported: ${Object.keys(AUDIO_SETTINGS).join(', ')})`);
    return undefined;
  }
  if (codec === 'OPUS') {
    const o = cs.opusSettings ?? {};
    const oat = `${aat}.codecSettings.opusSettings`;
    if (!ctx.keys(o, oat, ['bitrate', 'channels', 'sampleRate'])) return plan;
    const bitrate = ctx.int(o.bitrate, `${oat}.bitrate`, 32000, 192000);
    if (bitrate !== undefined && bitrate % 8000 !== 0) ctx.invalid(`${oat}.bitrate`, 'Should be a multiple of 8000');
    plan.bitrate = bitrate ?? 96000;
    plan.sampleRate = ctx.oneOf(o.sampleRate, `${oat}.sampleRate`, [16000, 24000, 48000] as const) ?? 48000;
    const channels = ctx.int(o.channels, `${oat}.channels`, 0, 2);
    if (channels === 0) plan.autoChannels = true;
    else plan.channels = channels ?? 2;
    return plan;
  }
  const a = cs.aacSettings ?? {};
  const cat = `${aat}.codecSettings.aacSettings`;
  if (!ctx.keys(a, cat, ['bitrate', 'sampleRate', 'codingMode'], {
    codecProfile: ['LC'], rateControlMode: ['CBR'], rawFormat: ['NONE'], specification: ANY,
    audioDescriptionBroadcasterMix: ['NORMAL'], loudnessMeasurementMode: ANY, rapInterval: ANY, targetLoudnessRange: ANY,
  })) return plan;
  const bitrates = [6000, 8000, 10000, 12000, 14000, 16000, 20000, 24000, 28000, 32000, 40000, 48000, 56000, 64000, 80000, 96000, 112000, 128000, 160000, 192000, 224000, 256000, 288000, 320000, 384000, 448000, 512000, 576000, 640000, 768000, 896000, 1024000] as const;
  plan.bitrate = ctx.oneOf(a.bitrate, `${cat}.bitrate`, bitrates);
  plan.sampleRate = ctx.oneOf(a.sampleRate, `${cat}.sampleRate`, [8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000] as const);
  const mode = ctx.oneOf(a.codingMode, `${cat}.codingMode`, ['CODING_MODE_1_0', 'CODING_MODE_2_0', 'CODING_MODE_5_1', 'CODING_MODE_AUTO'] as const);
  plan.channels = mode && mode !== 'CODING_MODE_AUTO' ? AAC_CHANNELS[mode] : undefined;
  if (mode === 'CODING_MODE_AUTO') plan.autoChannels = true;
  return plan;
}
