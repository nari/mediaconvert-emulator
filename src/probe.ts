import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ffprobe -show_format -show_streams の JSON（使う項目のみ）
export type FfprobeStream = {
  index: number;
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  profile?: string;
  level?: number;
  field_order?: string;
  color_range?: string;
  codec_tag_string?: string;
  bits_per_raw_sample?: string;
  bits_per_sample?: number;
  r_frame_rate?: string;
  sample_aspect_ratio?: string;
  display_aspect_ratio?: string;
  color_primaries?: string;
  color_transfer?: string;
  color_space?: string;
  sample_rate?: string;
  channels?: number;
  channel_layout?: string;
  bit_rate?: string;
  duration?: string;
  tags?: Record<string, string>;
  side_data_list?: { rotation?: number }[];
};
export type Ffprobe = {
  streams?: FfprobeStream[];
  format?: { format_name?: string; duration?: string; size?: string; tags?: Record<string, string> };
};

export async function runFfprobe(file: string, signal?: AbortSignal): Promise<Ffprobe> {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-protocol_whitelist', 'file', '-print_format', 'json', '-show_format', '-show_streams', file],
    { signal, maxBuffer: 16 * 1024 * 1024 },
  );
  return JSON.parse(stdout) as Ffprobe;
}

// 映像パケットの合計バイト数。長い動画でもメモリに溜めないよう、1 行ずつ足す
export async function videoPacketBytes(file: string, signal?: AbortSignal): Promise<number> {
  const child = spawn(
    'ffprobe',
    ['-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0', '-show_entries', 'packet=size', '-of', 'csv=p=0', file],
    { signal, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const sum = async () => {
    let bytes = 0;
    // 付加データのあるパケットは "123," のように区切りが付くので、先頭の数値だけを読む
    for await (const line of createInterface({ input: child.stdout })) bytes += Number.parseInt(line, 10) || 0;
    return bytes;
  };
  const [bytes, [code]] = await Promise.all([sum(), once(child, 'close')]);
  if (code !== 0) throw new Error(`ffprobe exited with ${code}`);
  return bytes;
}

export type S3ObjectMeta = { eTag?: string; fileSize?: number; lastModified?: Date; mimeType?: string };

// ffprobe の codec_name → Probe API の Codec enum
const CODECS: Record<string, string> = {
  h264: 'AVC', hevc: 'HEVC', av1: 'AV1', vp8: 'VP8', vp9: 'VP9', mpeg2video: 'MPEG2', mpeg1video: 'MPEG1',
  mpeg4: 'MP4V', prores: 'PRORES', mjpeg: 'MJPEG', jpeg2000: 'JPEG2000', dvvideo: 'DV', h263: 'H263',
  vc1: 'VC1', theora: 'THEORA', qtrle: 'QTRLE', rawvideo: 'UNCOMPRESSED', dnxhd: 'VC3',
  aac: 'AAC', ac3: 'AC3', eac3: 'EAC3', mp3: 'MP3', mp2: 'MP2', opus: 'OPUS', flac: 'FLAC', vorbis: 'VORBIS',
  wmav1: 'WMA', wmav2: 'WMA2', wmapro: 'WMAPRO', amr_nb: 'AMR', amr_wb: 'AMR',
  eia_608: 'C608', webvtt: 'WEBVTT',
};
const codecOf = (name = '') => CODECS[name] ?? (name.startsWith('pcm_') ? 'PCM' : 'UNKNOWN');

const COLOR_PRIMARIES: Record<string, string> = {
  bt709: 'ITU_709', bt470m: 'ITU_470M', bt470bg: 'ITU_470BG', smpte170m: 'SMPTE_170M', smpte240m: 'SMPTE_240M',
  film: 'GENERIC_FILM', bt2020: 'ITU_2020', smpte428: 'SMPTE_428_1', smpte431: 'SMPTE_431_2', smpte432: 'SMPTE_EG_432_1',
  ebu3213: 'EBU_3213_E',
};
const TRANSFER: Record<string, string> = {
  bt709: 'ITU_709', bt470m: 'ITU_470M', gamma22: 'ITU_470M', bt470bg: 'ITU_470BG', gamma28: 'ITU_470BG', smpte170m: 'SMPTE_170M', smpte240m: 'SMPTE_240M',
  log100: 'LOG10_2', log316: 'LOC10_2_5', bt1361e: 'ITU_1361',
  linear: 'LINEAR', 'iec61966-2-4': 'IEC_61966_2_4', 'iec61966-2-1': 'IEC_61966_2_1', 'bt2020-10': 'ITU_2020_10bit',
  'bt2020-12': 'ITU_2020_12bit', smpte2084: 'SMPTE_2084', smpte428: 'SMPTE_428_1', 'arib-std-b67': 'ARIB_B67',
};
const MATRIX: Record<string, string> = {
  gbr: 'RGB', bt709: 'ITU_709', fcc: 'FCC', bt470bg: 'ITU_470BG', smpte170m: 'SMPTE_170M', smpte240m: 'SMPTE_240M',
  ycgco: 'YCgCo', bt2020nc: 'ITU_2020_NCL', bt2020c: 'ITU_2020_CL', smpte2085: 'SMPTE_2085',
  'chroma-derived-nc': 'CD_NCL', 'chroma-derived-c': 'CD_CL', ictcp: 'ITU_2100ICtCp',
};

const WEBM_CODECS = new Set(['vp8', 'vp9', 'av1', 'opus', 'vorbis', 'webvtt']);

// ffprobe の format_name（+ major_brand）→ Probe API の Format enum
export function formatOf(ff: Ffprobe): string | undefined {
  const name = ff.format?.format_name ?? '';
  if (name.startsWith('mov,mp4')) {
    const brand = (ff.format?.tags?.major_brand ?? '').trim();
    if (brand === 'qt') return 'quicktime';
    if (brand.startsWith('3g2')) return 'three_g2';
    if (brand.startsWith('3gp')) return 'three_gp';
    return 'mp4';
  }
  if (name.startsWith('matroska')) {
    // ffprobe は matroska と webm を区別しないため、全ストリームが WebM 許可コーデックなら webm とみなす
    const all = (ff.streams ?? []).every((s) => WEBM_CODECS.has(s.codec_name ?? ''));
    return all && (ff.streams ?? []).length > 0 ? 'webm' : 'matroska';
  }
  const direct: Record<string, string> = {
    mxf: 'mxf', wav: 'wave', avi: 'avi', mpegts: 'mpegts', mpeg: 'mpegps', mp3: 'mp3', flac: 'flac',
    asf: 'asf', ogg: 'ogg', aac: 'aac', ac3: 'ac3', eac3: 'eac3',
  };
  return direct[name];
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v !== 'N/A' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
const posInt = (v: unknown) => {
  const n = num(v);
  return n !== undefined && n > 0 ? Math.round(n) : undefined;
};
export const ratio = (v: string | undefined, sep: string) => {
  const [a, b] = (v ?? '').split(sep).map(Number);
  return a > 0 && b > 0 ? { numerator: a, denominator: b } : undefined;
};
const bitDepthOf = (s: FfprobeStream) =>
  posInt(s.bits_per_raw_sample) ?? (s.pix_fmt ? Number(/p(\d{2})/.exec(s.pix_fmt)?.[1] ?? 8) : undefined);

// JSON 化で undefined のキーは消えるが、テストで比較しやすいよう明示的に除く
const compact = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

// "5.1(side)" → "5.1" のように Probe の channelLayout 表記へ寄せる
const channelLayoutOf = (v?: string) => v?.replace(/\(.*\)$/, '') || undefined;

// 実機は 3 つそろっているときだけ返す
function colorsOf(s: FfprobeStream) {
  const colorPrimaries = COLOR_PRIMARIES[s.color_primaries ?? ''];
  const transferCharacteristics = TRANSFER[s.color_transfer ?? ''];
  const matrixCoefficients = MATRIX[s.color_space ?? ''];
  return colorPrimaries && transferCharacteristics && matrixCoefficients ? { colorPrimaries, transferCharacteristics, matrixCoefficients } : {};
}

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
const interlaced = (s: FfprobeStream) => ['tt', 'bb', 'tb', 'bt'].includes(s.field_order ?? '');
// ffprobe は反時計回り、Probe は時計回りの角度（実機で確認）
const rotationOf = (s: FfprobeStream) => {
  const ccw = s.side_data_list?.find((d) => d.rotation)?.rotation;
  return ccw === undefined ? undefined : (360 - Math.round(ccw)) % 360;
};
const chromaOf = (s: FfprobeStream) => /^yuvj?(4\d\d)p/.exec(s.pix_fmt ?? '')?.[1];

// videoProperties.codecMetadata。実機で確かめた H.264 と HEVC だけ返す（docs/design.md 6.2）
function codecMetadataOf(s: FfprobeStream) {
  const h264 = s.codec_name === 'h264';
  if (!h264 && s.codec_name !== 'hevc') return undefined;
  const fps = ratio(s.r_frame_rate, '/');
  return compact({
    // ffprobe の "Constrained Baseline" は実機では "Baseline"、HEVC の "Main 10" は "Main"
    profile: h264 ? s.profile?.replace(/^Constrained /, '') : s.profile?.replace(/ 10$/, ''),
    level: s.level && s.level > 0 ? (s.level / (h264 ? 10 : 30)).toFixed(1) : undefined,
    chromaSubsampling: chromaOf(s),
    scanType: interlaced(s) ? 'Interlaced' : 'Progressive',
    width: posInt(s.width),
    height: posInt(s.height),
    bitDepth: bitDepthOf(s),
    sampleAspectRatio: ratio(s.sample_aspect_ratio, ':'),
    displayAspectRatio: ratio(s.display_aspect_ratio, ':'),
    ...(h264 && {
      // H.264 のタイミング情報はフィールド単位のため、分子・分母とも 2 倍の値になる
      codedFrameRate: fps && { numerator: fps.numerator * 2, denominator: fps.denominator * 2 },
      colorPrimaries: COLOR_PRIMARIES[s.color_primaries ?? ''] ?? 'UNSPECIFIED',
      transferCharacteristics: TRANSFER[s.color_transfer ?? ''] ?? 'UNSPECIFIED',
      matrixCoefficients: MATRIX[s.color_space ?? ''] ?? 'UNSPECIFIED',
    }),
  });
}

// AAC は 1 フレーム 1024 サンプル
function aacProperties(s: FfprobeStream) {
  const rate = posInt(s.sample_rate);
  if (s.codec_name !== 'aac' || !rate) return {};
  const g = gcd(rate, 1024);
  return { frameRate: { numerator: rate / g, denominator: 1024 / g }, bitDepth: 16 };
}

// INPUT_INFORMATION イベントの inputDetails。実機で値を確かめていない項目は返さない
export function toInputDetails(ff: Ffprobe, uri: string) {
  const streams = ff.streams ?? [];
  const video = streams.filter((s) => s.codec_type === 'video').map((s) => {
    const fps = ratio(s.r_frame_rate, '/');
    const chroma = chromaOf(s);
    return compact({
      bitDepth: bitDepthOf(s),
      codec: s.codec_name === 'h264' ? 'H_264' : undefined,
      colorFormat: chroma && `YUV_${chroma}`,
      fourCC: s.codec_tag_string,
      frameRate: fps && Math.round((fps.numerator / fps.denominator) * 100) / 100,
      height: posInt(s.height),
      interlaceMode: s.field_order === 'progressive' ? 'PROGRESSIVE' : undefined,
      sar: s.sample_aspect_ratio,
      standard: 'UNSPECIFIED',
      streamId: s.index + 1,
      width: posInt(s.width),
    });
  });
  const audio = streams.filter((s) => s.codec_type === 'audio').map((s) => compact({
    channels: posInt(s.channels),
    codec: s.codec_name === 'aac' ? 'AAC' : undefined,
    language: (s.tags?.language ?? 'und').toUpperCase(),
    sampleRate: posInt(s.sample_rate),
    streamId: s.index + 1,
  }));
  return [{ id: 1, uri, ...(audio.length && { audio }), ...(video.length && { video }) }];
}

// 実機が出す警告コード
export const WARNINGS: Record<number, string> = {
  230001: "Your input's color metadata is missing or incomplete.",
  230005: "MediaConvert can't find color sample range metadata in your input.",
  240000: 'MediaConvert added at least 100 milliseconds of audio silence to keep audio and video in sync.',
};

// 入力の色情報から警告コードを決める
export function colorWarnings(ff: Ffprobe): number[] {
  const v = ff.streams?.find((s) => s.codec_type === 'video');
  if (!v) return [];
  const missing = (x?: string) => !x || x === 'unknown' || x === 'unspecified';
  const codes: number[] = [];
  if ([v.color_primaries, v.color_transfer, v.color_space].some(missing)) codes.push(230001);
  if (missing(v.color_range)) codes.push(230005);
  return codes;
}

// ffprobe の結果を Probe API の ProbeResult に変換する。値が取れない項目は返さない（公式仕様）
export function toProbeResult(ff: Ffprobe, meta: S3ObjectMeta) {
  const duration = num(ff.format?.duration);
  const fileSize = meta.fileSize ?? num(ff.format?.size);
  const tracks: Record<string, unknown>[] = [];
  const mapping = { videoTrackIndexes: [] as number[], audioTrackIndexes: [] as number[], dataTrackIndexes: [] as number[] };

  for (const s of ff.streams ?? []) {
    const index = s.index + 1; // Probe の index は 1 始まり
    const base = { index, codec: codecOf(s.codec_name), duration: num(s.duration) };
    if (s.codec_type === 'video') {
      mapping.videoTrackIndexes.push(index);
      tracks.push(compact({
        ...base,
        trackType: 'video',
        videoProperties: compact({
          width: posInt(s.width),
          height: posInt(s.height),
          bitDepth: bitDepthOf(s),
          bitRate: posInt(s.bit_rate),
          frameRate: ratio(s.r_frame_rate, '/'),
          rotation: rotationOf(s),
          sampleAspectRatio: ratio(s.sample_aspect_ratio, ':'),
          displayAspectRatio: ratio(s.display_aspect_ratio, ':'),
          ...colorsOf(s),
          codecMetadata: codecMetadataOf(s),
        }),
      }));
    } else if (s.codec_type === 'audio') {
      mapping.audioTrackIndexes.push(index);
      const lang = s.tags?.language;
      tracks.push(compact({
        ...base,
        trackType: 'audio',
        audioProperties: compact({
          channels: posInt(s.channels),
          channelLayout: channelLayoutOf(s.channel_layout),
          sampleRate: posInt(s.sample_rate),
          bitRate: posInt(s.bit_rate),
          bitDepth: posInt(s.bits_per_raw_sample) ?? posInt(s.bits_per_sample),
          languageCode: lang && /^[a-z]{3}$/.test(lang) ? lang : undefined,
          ...aacProperties(s),
        }),
      }));
    } else if (s.codec_type === 'subtitle' || s.codec_type === 'data') {
      mapping.dataTrackIndexes.push(index);
      const lang = s.tags?.language;
      tracks.push(compact({ ...base, trackType: 'data', dataProperties: lang && /^[a-z]{3}$/.test(lang) ? { languageCode: lang } : undefined }));
    }
  }

  return {
    container: compact({
      format: formatOf(ff),
      duration,
      // 公式定義: ファイルサイズ(byte)×8 ÷ 秒数
      bitRate: fileSize && duration ? Math.round((fileSize * 8) / duration) : undefined,
      tracks,
    }),
    metadata: compact({
      eTag: meta.eTag,
      fileSize,
      lastModified: meta.lastModified ? Math.floor(meta.lastModified.getTime() / 1000) : undefined,
      mimeType: meta.mimeType,
    }),
    // shortcut: 全トラックを 1 つの mapping にまとめる。プログラム単位の分割が必要になったら program 情報から組み立てる
    trackMappings: [compact({
      videoTrackIndexes: mapping.videoTrackIndexes.length ? mapping.videoTrackIndexes : undefined,
      audioTrackIndexes: mapping.audioTrackIndexes.length ? mapping.audioTrackIndexes : undefined,
      dataTrackIndexes: mapping.dataTrackIndexes.length ? mapping.dataTrackIndexes : undefined,
    })],
  };
}
