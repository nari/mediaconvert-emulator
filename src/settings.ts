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
export type VideoPlan = {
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
export type AudioPlan = { selectorName: string; selector: AudioSelector; bitrate?: number; sampleRate?: number; channels?: number; autoChannels?: boolean; languageCode?: string };
export type OutputPlan = { groupIndex: number; outputIndex: number; destination: S3Location; faststart: boolean; video?: VideoPlan; audio?: AudioPlan };
export type Plan = { inputUri: string; rotate?: Rotate; outputs: OutputPlan[]; info: string[]; warnings: string[] };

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
    let faststart = true;
    if (out.containerSettings !== undefined && ctx.keys(out.containerSettings, `${oat}.containerSettings`, ['container', 'mp4Settings'])) {
      ctx.oneOf(out.containerSettings.container, `${oat}.containerSettings.container`, ['MP4'] as const);
      const mp4 = out.containerSettings.mp4Settings;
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
    if (!video && !audio) ctx.errors.push(`${oat} must have a videoDescription or audioDescriptions`);

    const key = `${dir}${base}${(out.nameModifier as string | undefined) ?? ''}.${(out.extension as string | undefined) || 'mp4'}`;
    if (seen.has(`${dest.bucket}/${key}`)) ctx.errors.push(`${oat} would overwrite another output: s3://${dest.bucket}/${key}`);
    seen.add(`${dest.bucket}/${key}`);
    plan.outputs.push({
      groupIndex: gi, outputIndex: oi, destination: { bucket: dest.bucket, key }, faststart,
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
const LEVELS = ['AUTO', 'LEVEL_1', 'LEVEL_1_1', 'LEVEL_1_2', 'LEVEL_1_3', 'LEVEL_2', 'LEVEL_2_1', 'LEVEL_2_2', 'LEVEL_3', 'LEVEL_3_1', 'LEVEL_3_2', 'LEVEL_4', 'LEVEL_4_1', 'LEVEL_4_2', 'LEVEL_5', 'LEVEL_5_1', 'LEVEL_5_2'] as const;

function validateVideo(vd: unknown, at: string, ctx: Ctx): VideoPlan | undefined {
  if (!ctx.keys(vd, at, ['codecSettings', 'width', 'height', 'scalingBehavior', 'sharpness', 'fixedAfd'], {
    afdSignaling: ['NONE'], antiAlias: ['DISABLED', 'ENABLED'], colorMetadata: ['INSERT'], dropFrameTimecode: ['DISABLED', 'ENABLED'], respondToAfd: ['NONE'],
    timecodeInsertion: ['DISABLED'], chromaPositionMode: ['AUTO'], timecodeTrack: ['DISABLED'],
  })) return undefined;
  const plan: VideoPlan = { stretch: false, cbr: false };
  for (const [k, min, max] of [['sharpness', 0, 100], ['fixedAfd', 0, 15]] as const) {
    const value = ctx.int(vd[k], `${at}.${k}`, min, max);
    if (value !== undefined) ctx.info.push(`${at}.${k}=${value} is accepted but has no effect in the emulator`);
  }
  // libx264 / yuv420p は偶数サイズが必要
  for (const k of ['width', 'height'] as const) {
    const v = ctx.int(vd[k], `${at}.${k}`, 32, 8192);
    if (v !== undefined && v % 2 !== 0) ctx.errors.push(`${at}.${k} must be an even number in the emulator`);
    plan[k] = v;
  }
  plan.stretch = ctx.oneOf(vd.scalingBehavior, `${at}.scalingBehavior`, ['DEFAULT', 'STRETCH_TO_OUTPUT'] as const) === 'STRETCH_TO_OUTPUT';

  const cs = vd.codecSettings;
  if (!ctx.keys(cs, `${at}.codecSettings`, ['codec', 'h264Settings'])) return plan;
  if (cs.codec !== 'H_264') {
    ctx.errors.push(`${at}.codecSettings.codec=${JSON.stringify(cs.codec)} is not supported by the emulator (supported: H_264)`);
    return plan;
  }
  const h = cs.h264Settings ?? {};
  const hat = `${at}.codecSettings.h264Settings`;
  if (!ctx.keys(h, hat, [
    'rateControlMode', 'bitrate', 'maxBitrate', 'qvbrSettings', 'hrdBufferSize', 'codecProfile', 'codecLevel',
    'framerateControl', 'framerateNumerator', 'framerateDenominator', 'gopSize', 'gopSizeUnits',
    'numberBFramesBetweenReferenceFrames', 'numberReferenceFrames', 'entropyEncoding',
    'slices', 'softness', 'minIInterval', 'gopClosedCadence', 'hrdBufferInitialFillPercentage', 'hrdBufferFinalFillPercentage',
  ], H264_NOOP)) return plan;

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
    let level = 7;
    if (h.qvbrSettings !== undefined && ctx.keys(h.qvbrSettings, `${hat}.qvbrSettings`, ['qvbrQualityLevel', 'qvbrQualityLevelFineTune'], { maxAverageBitrate: ANY })) {
      level = Math.round(((ctx.int(h.qvbrSettings.qvbrQualityLevel, `${hat}.qvbrSettings.qvbrQualityLevel`, 1, 10) ?? 7)
        + (ctx.num(h.qvbrSettings.qvbrQualityLevelFineTune, `${hat}.qvbrSettings.qvbrQualityLevelFineTune`, 0, 1) ?? 0)) * 3) / 3;
    }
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

  const fc = ctx.oneOf(h.framerateControl, `${hat}.framerateControl`, ['INITIALIZE_FROM_SOURCE', 'SPECIFIED'] as const);
  if (fc === 'SPECIFIED') {
    const n = ctx.int(h.framerateNumerator, `${hat}.framerateNumerator`, 1, 2147483647);
    const d = ctx.int(h.framerateDenominator, `${hat}.framerateDenominator`, 1, 2147483647);
    if (n === undefined || d === undefined) ctx.errors.push(`${hat}.framerateNumerator and framerateDenominator are required when framerateControl is SPECIFIED`);
    else plan.framerate = [n, d];
  }

  const gopSize = ctx.num(h.gopSize, `${hat}.gopSize`, 0, Infinity);
  const units = ctx.oneOf(h.gopSizeUnits, `${hat}.gopSizeUnits`, ['FRAMES', 'SECONDS', 'AUTO'] as const);
  // 実機: gopSize だけなら FRAMES、AUTO との併用と 0 は 400（docs/design.md 6.3）
  if (gopSize === 0) ctx.errors.push(`${hat}.gopSize: Should be greater than 0`);
  else if (gopSize && units === 'AUTO') ctx.errors.push(`${hat}: In this output, you specified a value for GopSize and you set GopSizeUnits to AUTO. But these settings aren't compatible. Either remove GopSize from your job settings or set GopSizeUnits to FRAMES or SECONDS.`);
  else if (gopSize) plan.gop = { size: gopSize, units: units === 'SECONDS' ? units : 'FRAMES' };
  plan.bFrames = ctx.int(h.numberBFramesBetweenReferenceFrames, `${hat}.numberBFramesBetweenReferenceFrames`, 0, 7);
  plan.refs = ctx.int(h.numberReferenceFrames, `${hat}.numberReferenceFrames`, 1, 6);
  return plan;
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
  const plan: AudioPlan = { selectorName, selector: selector ?? {} };
  if (ad.customLanguageCode !== undefined && ad.customLanguageCode !== null) ctx.errors.push(`${aat}.customLanguageCode is not supported by the emulator`);
  if (ad.languageCode !== undefined && ad.languageCode !== null) {
    if (typeof ad.languageCode !== 'string' || !LANGUAGE_CODES.has(ad.languageCode)) ctx.errors.push(`${aat}.languageCode=${JSON.stringify(ad.languageCode)} is not a valid LanguageCode`);
    else plan.languageCode = ad.languageCode.toLowerCase();
  }

  const cs = ad.codecSettings;
  if (!ctx.keys(cs, `${aat}.codecSettings`, ['codec', 'aacSettings'])) return plan;
  if (cs.codec !== 'AAC') {
    ctx.errors.push(`${aat}.codecSettings.codec=${JSON.stringify(cs.codec)} is not supported by the emulator (supported: AAC)`);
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
