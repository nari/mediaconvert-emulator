import { spawn } from 'node:child_process';
import { ErrorCode, JobError } from './errors.ts';
import { ratio, type Ffprobe } from './probe.ts';
import type { OutputPlan, Rotate } from './settings.ts';

// silence: 入力に音声がないときに作る無音トラックの長さ（秒）。sar: 入力の画素比。rotate: 時計回りの角度。displayMatrix: 入力に回転メタデータがある
export type Streams = {
  video?: number; audio?: number; silence?: number;
  fps?: number; sar?: string; rotate?: 90 | 180 | 270; displayMatrix?: boolean;
  audioChannels?: number; setAudioLanguage?: boolean;
};

// 出力計画が使う入力ストリーム（ffprobe の絶対 index）を決める
export function resolveStreams(ff: Ffprobe, out: OutputPlan): Streams {
  const streams = ff.streams ?? [];
  const result: Streams = {};
  if (out.video) {
    const v = streams.find((s) => s.codec_type === 'video');
    if (!v && !out.video.framerate) {
      throw new JobError(ErrorCode.INVALID_SETTINGS, 'You did not specify framerate for Video description [1] and there is no input framerate to follow. To resolve: Specify framerate, and resubmit your job.');
    }
    if (!v) throw new JobError(ErrorCode.MISSING_VIDEO, 'Your input file doesn\'t have video that the transcoder can consume.');
    result.video = v.index;
    const fps = ratio(v.r_frame_rate, '/');
    if (fps) result.fps = fps.numerator / fps.denominator;
    const rotation = v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation;
    if (rotation !== undefined) result.displayMatrix = true;
    result.rotate = rotationOf(out.video.rotate, rotation);
    // 実機は縮尺を変えても入力の画素比を引き継ぐ（90 度回すと逆数になる）
    const sar = ratio(v.sample_aspect_ratio, ':');
    const quarter = result.rotate === 90 || result.rotate === 270;
    if (sar) result.sar = quarter ? `${sar.denominator}/${sar.numerator}` : `${sar.numerator}/${sar.denominator}`;
  }
  if (out.audio) {
    const track = out.audio.selector.track;
    // tracks は音声トラックだけを数えた 1 始まりの番号（AudioSelector.Tracks の仕様）
    const a = track === undefined ? streams.find((s) => s.codec_type === 'audio') : streams.filter((s) => s.codec_type === 'audio')[track - 1];
    if (track !== undefined && !a) {
      throw new JobError(ErrorCode.INVALID_SETTINGS, `Invalid audio track specified for audio_selector [${out.audio.selector.position}]. Audio track [${track}] not found in input container.`);
    }
    if (a) {
      if (out.audio.autoChannels && a.channels) {
        if (out.audio.codec === 'OPUS' && a.channels > 2) {
          throw new JobError(ErrorCode.INVALID_SETTINGS, 'audio_description [1] OPUS audio encoder only supports 1 or 2 channel output.');
        }
        if (out.audio.codec === 'AAC' && ![1, 2, 6].includes(a.channels)) {
          throw new JobError(ErrorCode.INVALID_SETTINGS, `AAC audio encoder only supports 1, 2, or 6 channel outputs, but we found [${a.channels}] channels in your input. Adjust the number of channels in this audioDescription, or apply remix settings to your audio source, and resubmit your job.`);
        }
      }
      result.audio = a.index;
      result.audioChannels = a.channels;
      result.setAudioLanguage = !!out.audio.languageCode && !a.tags?.language;
    } else {
      const duration = Number(ff.format?.duration);
      // 実機と同じく、音声のない入力には無音トラックを付ける
      if (duration > 0) {
        result.silence = duration;
        result.setAudioLanguage = !!out.audio.languageCode;
      } else throw new JobError(ErrorCode.MISSING_AUDIO, 'The input has no audio and its duration is unknown.');
    }
  }
  return result;
}

// 既定は回転なし。AUTO は入力の回転メタデータ（ffprobe は反時計回り）が 90 度単位から 1 度以内のときだけ従う（InputRotate の仕様）
function rotationOf(rotate: Rotate | undefined, metadata = 0): Streams['rotate'] {
  const clockwise = rotate === 'AUTO' ? -metadata : Number(rotate?.split('_')[1] ?? 0);
  const right = Math.round(clockwise / 90) * 90;
  if (Math.abs(clockwise - right) > 1) return undefined;
  const deg = ((right % 360) + 360) % 360;
  return deg === 90 || deg === 180 || deg === 270 ? deg : undefined;
}

const ROTATE_FILTER = { 90: 'transpose=clock', 180: 'hflip,vflip', 270: 'transpose=cclock' } as const;

const VIDEO_ENCODER = {
  H_264: ['-c:v', 'libx264', '-preset', 'veryfast'],
  AV1: ['-c:v', 'libsvtav1', '-preset', '10'],
  VP9: ['-c:v', 'libvpx-vp9', '-deadline', 'good', '-cpu-used', '5', '-row-mt', '1'],
} as const;

// FFmpeg の引数配列を組み立てる。シェルは使わず、ユーザー由来の値は検証済みの数値と enum のみ
// -protocol_whitelist file: 入力に仕込まれたプレイリスト等から外部 URL を読ませない（SSRF 対策）
export function buildArgs(input: string, output: string, out: OutputPlan, streams: Streams, threads: number): string[] {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file'];
  // 入力の回転メタデータを打ち消す（FFmpeg の自動回転も出力への引き継ぎも止める）
  if (streams.displayMatrix) args.push('-display_rotation', '0');
  args.push('-i', input);
  const silence = out.audio && streams.silence;
  if (silence) args.push('-f', 'lavfi', '-t', String(silence), '-i', `anullsrc=r=${out.audio!.sampleRate ?? 48000}:cl=stereo`);
  if (streams.video !== undefined) args.push('-map', `0:${streams.video}`);
  if (silence) args.push('-map', '1:a');
  else if (streams.audio !== undefined) args.push('-map', `0:${streams.audio}`);

  const v = out.video;
  if (v && streams.video !== undefined) {
    if (v.codec === 'VP9' && v.bitrate && v.maxBitrate && v.maxBitrate < v.bitrate) {
      throw new JobError(ErrorCode.INVALID_SETTINGS, 'Error initializing encoder for video target [1] [invalid vpX VBR max bitrate]');
    }
    args.push(...VIDEO_ENCODER[v.codec], '-pix_fmt', v.tenBit ? 'yuv420p10le' : 'yuv420p');
    if (v.profile) args.push('-profile:v', v.profile);
    if (v.level) args.push('-level:v', v.level);
    if (v.crf !== undefined) {
      args.push('-crf', String(v.crf));
      // SVT-AV1 の上限は 100 Mbps
      const max = v.codec === 'AV1' && v.maxBitrate ? Math.min(v.maxBitrate, 100_000_000) : v.maxBitrate;
      if (max) args.push('-maxrate', String(max), '-bufsize', String(v.bufSize ?? max * 2));
    } else if (v.bitrate) {
      const max = v.cbr ? v.bitrate : (v.maxBitrate ?? v.bitrate);
      args.push('-b:v', String(v.bitrate), '-maxrate', String(max), '-bufsize', String(v.bufSize ?? max * 2));
      if (v.cbr) args.push('-minrate', String(v.bitrate));
    }
    const filters = [
      streams.rotate && ROTATE_FILTER[streams.rotate],
      scaleFilter(v.width, v.height, v.stretch, streams.sar),
    ].filter(Boolean);
    if (filters.length) args.push('-vf', filters.join(','));
    if (v.framerate) args.push('-r', `${v.framerate[0]}/${v.framerate[1]}`);
    if (v.gop?.units === 'FRAMES') args.push('-g', String(clampGop(Math.round(v.gop.size))));
    if (v.gop?.units === 'SECONDS') {
      args.push('-force_key_frames', `expr:gte(t,n_forced*${v.gop.size})`);
      // エンコーダーの既定（x264 は 250 フレーム）で途中にキーフレームが入らないよう、GOP の上限も合わせる
      const fps = v.framerate ? v.framerate[0] / v.framerate[1] : streams.fps;
      args.push('-g', String(clampGop(fps ? Math.ceil(v.gop.size * fps) : Infinity)));
    }
    if (v.bFrames !== undefined) args.push('-bf', String(v.bFrames));
    if (v.refs !== undefined) args.push('-refs', String(v.refs));
    if (v.coder) args.push('-coder', v.coder);
  } else {
    args.push('-vn');
  }

  const a = out.audio;
  if (a && (silence || streams.audio !== undefined)) {
    args.push('-c:a', a.codec === 'OPUS' ? 'libopus' : 'aac');
    if (a.bitrate) args.push('-b:a', String(a.bitrate));
    if (a.sampleRate) args.push('-ar', String(a.sampleRate));
    // 実機はモノラルの入力もステレオとして扱う
    const autoChannels = a.autoChannels && streams.audioChannels === 1 ? 2 : undefined;
    if (a.channels || autoChannels) args.push('-ac', String(a.channels ?? autoChannels));
    if (streams.setAudioLanguage && a.languageCode) args.push('-metadata:s:a:0', `language=${a.languageCode}`);
  } else {
    args.push('-an');
  }

  if (threads > 0) args.push('-threads', String(threads));
  if (out.faststart) args.push('-movflags', '+faststart');
  args.push('-f', out.container === 'WEBM' ? 'webm' : 'mp4', '-progress', 'pipe:1', '-nostats', output);
  return args;
}

const clampGop = (frames: number) => Math.min(2147483647, Math.max(1, frames));

// MediaConvert の scalingBehavior: DEFAULT はレターボックス（Fit with padding）、片側指定は比率維持（四捨五入してから偶数に切り上げ）
export function scaleFilter(width?: number, height?: number, stretch = false, sar = '1'): string | undefined {
  let scale: string;
  if (width && height) {
    scale = stretch ? `scale=${width}:${height}`
      : `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
  } else if (width) scale = `scale=${width}:ceil(round(${width}*ih/iw)/2)*2`;
  else if (height) scale = `scale=ceil(round(${height}*iw/ih)/2)*2:${height}`;
  else return undefined;
  return `${scale},setsar=${sar}`;
}

// FFmpeg を実行し、-progress の out_time_us から進捗（秒）を通知する。signal の abort で SIGKILL
export function runFfmpeg(args: string[], signal: AbortSignal, onProgress?: (seconds: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    child.stdout.on('data', (d: Buffer) => {
      const m = /out_time_us=(\d+)/.exec(d.toString());
      if (m && onProgress) onProgress(Number(m[1]) / 1e6);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new JobError(ErrorCode.UNEXPECTED, `Transcoding failed (ffmpeg exit ${code}): ${stderr.trim().split('\n').slice(-3).join(' | ')}`));
    });
  });
}
