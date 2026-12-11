#!/usr/bin/env bash
# 実機との比較（run.sh）に使う動画を作る。使い方: test/compat/make-fixtures.sh <出力先>（ffmpeg が必要）
set -euo pipefail
cd "${1:?output dir}"
ff() { ffmpeg -hide_banner -loglevel error -y "$@"; }
# $1: サイズ・レート・長さ
v() { echo "-f lavfi -i testsrc2=$1"; }
h264='-c:v libx264 -pix_fmt yuv420p'

# shellcheck disable=SC2086
{
  ff $(v size=640x360:rate=30:duration=2) -f lavfi -i sine=sample_rate=48000:duration=2 $h264 -preset ultrafast -c:a aac -ac 2 -shortest sample.mp4
  ff $(v size=320x240:rate=25:duration=1) $h264 -preset ultrafast video-only.mp4
  # 色情報がそろった High プロファイル、23.976fps、英語のモノラル音声
  ff $(v size=640x360:rate=24000/1001:duration=2) -f lavfi -i sine=sample_rate=44100:duration=2 $h264 -profile:v high \
    -vf setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv -c:a aac -ac 1 -metadata:s:a:0 language=eng -shortest high709.mp4
  # 色情報が一部だけ
  ff $(v size=320x240:rate=25:duration=1) $h264 -profile:v main -x264-params colorprim=bt709 partial.mp4
  ff $(v size=720x480:rate=30000/1001:duration=1) $h264 -profile:v main -vf setsar=8/9 -flags +ilme+ildct -x264-params tff=1 interlaced.mp4
  ff $(v size=640x360:rate=30:duration=1) -c:v libx265 -pix_fmt yuv420p10le -tag:v hvc1 \
    -x265-params colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:range=limited:log-level=error hevc10.mp4
  ff -f lavfi -i sine=sample_rate=48000:duration=2 -c:a aac -ac 2 audio-only.m4a
  # Opus のチャンネル数を試すためのモノラルと 5.1ch
  ff $(v size=640x360:rate=30:duration=2) -f lavfi -i sine=sample_rate=48000:duration=2 $h264 -preset ultrafast -c:a aac -ac 1 -shortest mono.mp4
  ff $(v size=640x360:rate=30:duration=2) -f lavfi -i sine=sample_rate=48000:duration=2 $h264 -preset ultrafast -c:a aac -ac 6 -shortest surround.mp4
  # 変換中のキャンセルを試すための長い動画
  ff $(v size=1280x720:rate=30:duration=60) -f lavfi -i sine=sample_rate=48000:duration=60 $h264 -preset ultrafast -crf 40 -c:a aac -ac 2 -shortest long.mp4
}
head -c 65536 /dev/urandom > broken.mp4
