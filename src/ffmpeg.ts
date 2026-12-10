import { spawn } from 'node:child_process';
import { ErrorCode, JobError } from './errors.ts';
import type { Ffprobe } from './probe.ts';
import type { OutputPlan } from './settings.ts';

// silence: 入力に音声がないときに作る無音トラックの長さ（秒）
export type Streams = { video?: number; audio?: number; silence?: number };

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
  }
  if (out.audio) {
    const track = out.audio.selector.track;
    if (track !== undefined) {
      // tracks は Probe の index と同じ 1 始まりのトラック番号
      const a = streams.find((s) => s.index === track - 1);
      if (a?.codec_type !== 'audio') {
        throw new JobError(ErrorCode.INVALID_SETTINGS, `Invalid audio track specified for audio_selector [${out.audio.selector.position}]. Audio track [${track}] not found in input container.`);
      }
      result.audio = a.index;
    } else {
      const a = streams.find((s) => s.codec_type === 'audio');
      const duration = Number(ff.format?.duration);
      // 実機と同じく、音声のない入力には無音トラックを付ける
      if (a) result.audio = a.index;
      else if (duration > 0) result.silence = duration;
      else throw new JobError(ErrorCode.MISSING_AUDIO, 'The input has no audio and its duration is unknown.');
    }
  }
  return result;
}

// FFmpeg の引数配列を組み立てる。シェルは使わず、ユーザー由来の値は検証済みの数値と enum のみ
// -protocol_whitelist file: 入力に仕込まれたプレイリスト等から外部 URL を読ませない（SSRF 対策）
export function buildArgs(input: string, output: string, out: OutputPlan, streams: Streams, threads: number): string[] {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-i', input];
  const silence = out.audio && streams.silence;
  if (silence) args.push('-f', 'lavfi', '-t', String(silence), '-i', `anullsrc=r=${out.audio!.sampleRate ?? 48000}:cl=stereo`);
  if (streams.video !== undefined) args.push('-map', `0:${streams.video}`);
  if (silence) args.push('-map', '1:a');
  else if (streams.audio !== undefined) args.push('-map', `0:${streams.audio}`);

  const v = out.video;
  if (v && streams.video !== undefined) {
    args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p');
    if (v.profile) args.push('-profile:v', v.profile);
    if (v.level) args.push('-level:v', v.level);
    if (v.crf !== undefined) {
      args.push('-crf', String(v.crf));
      if (v.maxBitrate) args.push('-maxrate', String(v.maxBitrate), '-bufsize', String(v.bufSize ?? v.maxBitrate * 2));
    } else if (v.bitrate) {
      const max = v.cbr ? v.bitrate : (v.maxBitrate ?? v.bitrate);
      args.push('-b:v', String(v.bitrate), '-maxrate', String(max), '-bufsize', String(v.bufSize ?? max * 2));
      if (v.cbr) args.push('-minrate', String(v.bitrate));
    }
    const filter = scaleFilter(v.width, v.height, v.stretch);
    if (filter) args.push('-vf', filter);
    if (v.framerate) args.push('-r', `${v.framerate[0]}/${v.framerate[1]}`);
    if (v.gop?.units === 'FRAMES') args.push('-g', String(Math.max(1, Math.round(v.gop.size))));
    if (v.gop?.units === 'SECONDS') args.push('-force_key_frames', `expr:gte(t,n_forced*${v.gop.size})`);
    if (v.bFrames !== undefined) args.push('-bf', String(v.bFrames));
    if (v.refs !== undefined) args.push('-refs', String(v.refs));
  } else {
    args.push('-vn');
  }

  const a = out.audio;
  if (a && (silence || streams.audio !== undefined)) {
    args.push('-c:a', 'aac');
    if (a.bitrate) args.push('-b:a', String(a.bitrate));
    if (a.sampleRate) args.push('-ar', String(a.sampleRate));
    if (a.channels) args.push('-ac', String(a.channels));
  } else {
    args.push('-an');
  }

  if (threads > 0) args.push('-threads', String(threads));
  args.push('-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', output);
  return args;
}

// MediaConvert の scalingBehavior: DEFAULT はレターボックス（Fit with padding）、片側指定は比率維持
export function scaleFilter(width?: number, height?: number, stretch = false): string | undefined {
  if (width && height) {
    if (stretch) return `scale=${width}:${height},setsar=1`;
    return `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  }
  if (width) return `scale=${width}:-2`;
  if (height) return `scale=-2:${height}`;
  return undefined;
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
