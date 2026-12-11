# MediaConvert Emulator 設計書（レビュー用 / v0.1）

> この文書は実装前のレビュー用です。「未確認」と書いた仕様は、推測で実装せず、実装時に一次情報で確認するか、エミュレータ独自の挙動として README に明記します。

## 0. 出典の略号

| 略号 | 出典 |
|---|---|
| [M] | AWS SDK JS v3 の Smithy モデル `mediaconvert.json`（commit 7dfcc486）https://github.com/aws/aws-sdk-js-v3/blob/7dfcc486ef9036ffdebcd1bd51f04e1fdd710473/codegen/sdk-codegen/aws-models/mediaconvert.json |
| [S] | Smithy restJson1 プロトコル仕様 https://smithy.io/2.0/aws/protocols/aws-restjson1-protocol.html |
| [EV] | MediaConvert EventBridge イベント https://docs.aws.amazon.com/mediaconvert/latest/ug/mediaconvert_event_list.html / ev_status_complete.html / ev_status_error.html / ev_status_progressing.html |
| [PE] | EventBridge PutEvents https://docs.aws.amazon.com/eventbridge/latest/APIReference/API_PutEvents.html / botocore `events/2015-10-07/service-2.json` |
| [LS] | LocalStack MediaConvert https://docs.localstack.cloud/aws/services/mediaconvert/ |
| [FF] | https://ffmpeg.org/legal.html / https://github.com/FFmpeg/FFmpeg/blob/master/LICENSE.md |
| [AP] | Alpine ffmpeg APKBUILD https://gitlab.alpinelinux.org/alpine/aports/-/blob/master/community/ffmpeg/APKBUILD |

---

## 1. 調査結果

### 1.1 プロトコルとオペレーション [M]

- プロトコルは **restJson1**、API version は `2017-08-29`、署名は SigV4 です。
- ワイヤ上の JSON キーは lowerCamelCase（`jsonName`）です。例: `settings.outputGroups[].outputs[].nameModifier`。
- SDK の型は PascalCase ですが、ワイヤ上は camelCase です。エミュレータは camelCase だけを扱います。

| Op | Method | Path | 成功時 | 入力 | 出力 |
|---|---|---|---|---|---|
| Probe | POST | /2017-08-29/probe | 200 | `inputFiles[].fileUrl` | `probeResults[]` |
| CreateJob | POST | /2017-08-29/jobs | **201** | `role`(必須) `settings`(必須) `clientRequestToken` `userMetadata` ほか | `job` |
| GetJob | GET | /2017-08-29/jobs/{id} | 200 | - | `job` |
| ListJobs | GET | /2017-08-29/jobs | 200 | query `maxResults`(1-20) `nextToken` `order` `queue` `status` | `jobs[]` `nextToken` |
| CancelJob | DELETE | /2017-08-29/jobs/{id} | **202** | - | 空 |
| DescribeEndpoints | POST | /2017-08-29/endpoints | 200 | `maxResults` `mode` `nextToken` | `endpoints[].url` `nextToken`（deprecated） |

**エラー** [M][S]

- 共通の body は `{"message": "..."}` です。
- エラー種別は、ヘッダ `X-Amzn-Errortype` か、body の `__type` / `code` のどれかで伝えます。クライアントはどれでも受理する必要があります。

| 例外 | HTTP |
|---|---|
| BadRequestException | 400 |
| ServiceQuotaExceededException | 402 |
| ForbiddenException | 403 |
| NotFoundException | 404 |
| ConflictException | 409 |
| UnprocessableEntityException | 422（Probe のみ） |
| TooManyRequestsException | 429 |
| InternalServerErrorException | 500 |

**Job の主なフィールド** [M]

| フィールド | 型・内容 |
|---|---|
| `id`, `arn`, `status` | `status` は SUBMITTED / PROGRESSING / COMPLETE / CANCELED / ERROR |
| `createdAt` | epoch 秒 |
| `timing.{submitTime, startTime, finishTime}` | epoch 秒 |
| `settings`, `role`, `queue`, `userMetadata`, `clientRequestToken` | |
| `errorCode` | **integer** |
| `errorMessage` | string |
| `jobPercentComplete` | integer |
| `currentPhase` | PROBING / TRANSCODING / UPLOADING |
| `outputGroupDetails[].outputDetails[]` | `{durationInMs, videoDetails{widthInPx, heightInPx}}` |
| `messages` | `{info[], warning[]}` |
| `warnings[]` | `{code, count}` |

**clientRequestToken** [M]

- `@idempotencyToken` が付いているので、SDK は値が無ければ自動で生成します。
- doc には「最大64文字。成功したリクエストから1分以内に同じトークンを再利用すると、元のジョブを返す」とあります。

### 1.2 Probe [M]

- 入力は `{"inputFiles":[{"fileUrl":"s3://..."}]}` です。
- 出力は `probeResults[]` で、各要素は次の3つを持ちます。
  - `container`
    - `format`
    - `duration`: 秒、double
    - `bitRate`: bps。doc の定義は「ファイルサイズ(byte)×8 ÷ 秒数」
    - `startTimecode`
    - `tracks[]`
  - `metadata`: `eTag`, `fileSize`, `lastModified`(epoch 秒), `mimeType`
  - `trackMappings[]`: `videoTrackIndexes` / `audioTrackIndexes` / `dataTrackIndexes`
- `tracks[]` の各要素:
  - `index`: **1始まり**
  - `trackType`: `video` / `audio` / `data`（小文字）
  - `codec`: enum
  - `duration`: 秒
  - `videoProperties`: `width`, `height`, `bitRate`, `bitDepth`, `frameRate{numerator,denominator}`, `displayAspectRatio`, `sampleAspectRatio`, `colorPrimaries`, `transferCharacteristics`, `matrixCoefficients`, `rotation`, `codecMetadata`
  - `audioProperties`: `channels`, `sampleRate`, `bitRate`, `bitDepth`, `channelLayout`, `languageCode`(ISO 639-3), `frameRate`
- **値が取れないフィールドは返さない**と doc に明記されています。そのため、欠損したフィールドは省略し、null は入れません。
- enum の値:
  - **Format**: `mp4, quicktime, matroska, webm, mxf, wave, avi, mpegts, mpegps, mp3, flac, asf, ogg, three_gp, three_g2, aac, ac3, eac3`
  - **Codec**: `AVC, HEVC, AV1, VP8, VP9, MPEG2, PRORES, AAC, AC3, EAC3, MP3, OPUS, PCM, FLAC, VORBIS, ..., UNKNOWN`
- 公開時期:
  - SDK への追加は botocore 1.37.4（2025-02-28）です。
  - 公式の What's New は 2026-02-24 です（https://aws.amazon.com/about-aws/whats-new/2026/02/aws-mediaconvert-introduces-video-probe/ ）。

### 1.3 EventBridge [EV][PE]

**エンベロープ**

| キー | 値 |
|---|---|
| `version` | `"0"` |
| `id` | UUID |
| `detail-type` | `"MediaConvert Job State Change"` |
| `source` | `"aws.mediaconvert"` |
| `account`, `time`, `region` | |
| `resources` | `[jobArn]` |

**detail**

- 全ステータス共通: `timestamp`(epoch **ミリ秒**), `accountId`, `queue`(ARN), `jobId`, `status`, `userMetadata`
- COMPLETE で追加:
  - `outputGroupDetails[]{type:"FILE_GROUP", outputDetails[]{outputFilePaths[], durationInMs, videoDetails{widthInPx,heightInPx}}}`
  - `warnings[]`
- ERROR で追加: `errorCode`(数値), `errorMessage`
- SUBMITTED のイベントは**発行されない**と公式に書かれています。

**PutEvents**

- `POST /`、`X-Amz-Target: AWSEvents.PutEvents`、awsJson1.1 です。
- `Entries[]` は1〜10件で、各エントリは `Source`, `DetailType`, `Detail`(**JSON 文字列**), `EventBusName`, `Resources`, `Time` を持ちます。
- 実際の AWS では、MediaConvert が default バスにイベントを出します。エミュレータは「AWS が出すイベントと同じ形のエントリを、自分で PutEvents する」ことで、これを再現します。

**ドキュメントの不整合**

- COMPLETE の例では JSON キーが `blackSegments`、表では `blackVideoSegments` になっています。
- 例の中の `"code": 000000` は JSON として不正です。
- MVP はこの2つのフィールドを出さないので、影響はありません。

### 1.4 既存の OSS

| 名前 | MediaConvert 対応 | 実際に変換するか |
|---|---|---|
| moto | 未実装（IMPLEMENTATION_COVERAGE.md で Unimplemented） https://github.com/getmoto/moto/blob/master/IMPLEMENTATION_COVERAGE.md | - |
| LocalStack | **Ultimate 限定のプレビュー**。CreateJob / GetJob / ListJobs / Queue 系のみ。Probe と CancelJob は無し [LS] | **しない**（時間が経つと状態だけ進み、イベントを発行） |
| Floci https://github.com/floci-io/floci | 非対応 | - |
| GitHub 検索 | 実際に FFmpeg で変換する MediaConvert エミュレータは見つからず（検索 API の範囲での結果） | - |

→ 「無料」で「実際に変換」して「Probe まで対応」するエミュレータには、明確な隙間があります。

### 1.5 FFmpeg のライセンス [FF][AP]

- `node:24-alpine` に `apk add ffmpeg` すると、FFmpeg 9.1 が入ります。ビルドオプションは `--enable-gpl --enable-version3 --enable-libx264` で、手元でも実測して確認しました。
- したがって、**配布するイメージに入る FFmpeg は GPLv3** です。
- libx264 は GPL なので、LGPL ビルドを選ぶと H.264 エンコードができなくなります（openh264 などの代替は画質と機能が劣ります）。
- 結論:
  - **GPL ビルドをそのまま同梱します。**
  - エミュレータ本体のソースは MIT のままにします。FFmpeg は別プロセスとして実行するだけで、リンクはしません。
  - イメージには `THIRD_PARTY_LICENSES` を入れ、ソースの入手先を案内します（Alpine aports と、該当バージョンの tarball）。
  - Alpine のバージョンはタグで固定し、どのソースに対応するかを特定できるようにします。
  - ※法的な助言ではありません。公開前にメンテナが最終確認してください。
- イメージサイズの実測（aarch64）: node:alpine が 164MB、ffmpeg を足すと **277MB（+113MB）** です。サイズの大部分は FFmpeg が占めます。

### 1.6 FFmpeg で再現できる設定とできない設定

| 区分 | 設定 |
|---|---|
| ◎ ほぼ忠実に再現 | 入力 1 ファイル、MP4 コンテナ、H.264（CBR/VBR の bitrate・maxBitrate）、codecProfile、codecLevel、gopSize/gopSizeUnits、B フレーム数、フレームレート（SPECIFIED）、width/height、AAC（bitrate, sampleRate, codingMode 1_0/2_0/5_1）、nameModifier、extension |
| ○ 近似（warning を出す） | QVBR → CRF に近似、scalingBehavior（FIT / STRETCH）、qualityTuningLevel → x264 の preset |
| × MVP では非対応（400 エラー） | 複数入力（stitching）、inputClippings、HLS / DASH / CMAF / MSS、H.265 / ProRes など（AV1 / VP9 は 6.5 で対応）、キャプション、DRM、HDR 変換、イメージ挿入、ノイズ除去などのプリプロセッサ、Nielsen / Kantar / ESAM、audio normalization、remix、プリセット、ジョブテンプレート、Accelerated Transcoding |

---

## 2. 技術選定

| 項目 | 採用 | 理由とトレードオフ |
|---|---|---|
| 言語 / ランタイム | TypeScript + Node.js 24 LTS | AWS SDK JS v3 の型とテストを共有できる。Go の単一バイナリならイメージは小さくなるが、イメージの大部分は FFmpeg（約113MB）なので差は小さい |
| HTTP | Fastify | ルーティング、JSON パース、bodyLimit、pino による構造化ログ、graceful close が揃っている。`node:http` 単体でも作れるが、ログと bodyLimit を自前で書くことになる |
| S3 / EventBridge クライアント | `@aws-sdk/client-s3`, `@aws-sdk/client-eventbridge` | SigV4、Path Style、`AWS_ENDPOINT_URL_*` 環境変数を SDK が標準で解釈するので、自前実装が不要 |
| 入力検証 | 自前の allowlist ウォーカー（約100行） | 「未対応の JSON パスを列挙して 400 を返す」には専用ロジックが要る。zod は追加しない |
| ジョブキュー | 自前のセマフォ（約20行） | p-limit などの依存は追加しない |
| FFmpeg の実行 | `child_process.spawn(cmd, args[])` | シェルを通さない。fluent-ffmpeg はメンテ停止中で、不要 |
| テスト | Vitest | |
| CI / CD | GitHub Actions + docker/build-push-action（buildx、amd64/arm64） | |

依存は本番用が fastify と SDK 2つの計3つ、開発用が typescript、vitest、@aws-sdk/client-mediaconvert（テスト用）、@types/node です。

---

## 3. MVP のスコープ

**API**: Probe、CreateJob、GetJob、ListJobs、CancelJob、DescribeEndpoints

- ListJobs、CancelJob、DescribeEndpoints は実装コストが小さく、SDK 利用者がよく呼ぶので MVP に含めます。

**イベント**: PROGRESSING、COMPLETE、ERROR、CANCELED

- STATUS_UPDATE、INPUT_INFORMATION、NEW_WARNING、QUEUE_HOP はスコープ外です。

**入力 URL**: `s3://` のみ

- 実際の Probe と fileInput は `https://` も受け付けますが、エミュレータでは BadRequest を返し、README に明記します。
- 理由は SSRF 対策です。この制限で外部 HTTP の取得そのものが無くなります。

**スコープ外**: ご依頼の Out of Scope に従います。加えて、Queue の作成と取得、タグ API、Accelerated Transcoding も対象外です。

---

## 4. アーキテクチャ

```
 AWS SDK ──HTTP(restJson1)──▶ Fastify routes ──▶ settings 検証 ──▶ JobStore(Map)
                                   │                                   │
                                   │ Probe                             ▼
                                   ▼                         Semaphore(MAX_CONCURRENT_JOBS)
                     S3 GetObject → tmp → ffprobe                       │
                                                                       ▼
                                         Worker: S3 DL → ffprobe → ffmpeg(spawn) → S3 PUT
                                                                       │
                                                         状態更新 → EventBridge PutEvents
```

### 4.1 ジョブのライフサイクル

1. **CreateJob**
   1. settings を検証します。未対応の設定があれば、JSON パスを列挙して 400 を返します。
   2. `clientRequestToken` を照合します。60秒以内の再送なら既存のジョブを返します。
   3. ジョブを登録して SUBMITTED にし、201 を返します。
2. **ワーカー**（セマフォを取得してから開始）
   1. PROGRESSING に変え、イベントを発行します。
   2. currentPhase=PROBING: HeadObject でサイズ上限を確認し、GetObject で `mkdtemp` した一時ディレクトリに保存します。
   3. ffprobe で解析します。
   4. currentPhase=TRANSCODING: 出力ごとに ffmpeg を実行します。`-progress pipe:1` で `jobPercentComplete` を更新します。
   5. currentPhase=UPLOADING: すべての出力を PutObject します。
   6. **すべてのアップロードが成功してから** COMPLETE に変え、イベントを発行します。
   7. 失敗した場合は ERROR に変え、イベントを発行します。
   8. 最後に `finally` で一時ディレクトリを `rm -rf` します。
3. **CancelJob**
   - SUBMITTED ならそのまま CANCELED にします。
   - PROGRESSING なら ffmpeg に SIGTERM を送り、5秒たっても終わらなければ SIGKILL を送ってから CANCELED にします。
   - COMPLETE / ERROR / CANCELED のジョブには 何もせず 202 を返します（実機で確認済み。6.2）。
4. **タイムアウト**: `JOB_TIMEOUT_SECONDS` を超えたら kill し、ERROR にします。
5. **Graceful shutdown**（SIGTERM / SIGINT）
   1. Fastify を close して、新しい受付を止めます。
   2. キュー待ちのジョブと実行中のジョブを ERROR（"emulator shutting down"）にします。
   3. 一時ファイルを削除して終了します。

### 4.2 出力ファイル名

MediaConvert のファイルグループ出力の命名規則:

- `destination` が `/` で終わる場合: `<destination><入力のbasename><nameModifier>.<extension>`
- `/` で終わらない場合: 末尾のパス要素を basename として使います。
- extension の既定値は、MP4 なら `mp4`、WebM なら `webm` です（`Output.Extension` の doc [M]）。
- ※この規則は User Guide の該当ページと照合してから実装します（タスク T2）。

### 4.3 設定の扱い（「黙って無視しない」の具体化）

settings の各 JSON パスを、次の3つのどれかに分類します。

| 分類 | 扱い | 例 |
|---|---|---|
| supported | FFmpeg の引数に変換する | `h264Settings.bitrate` |
| no-op | 値が「既定値・効果なし」の場合だけ受け付け、`job.messages.info` に記録する | `afdSignaling: NONE`、`timecodeInsertion: DISABLED`、`sharpness: 50` |
| unsupported | **400 BadRequestException** を返し、該当パスをすべて列挙する | `hlsGroupSettings`、`codec: H_265`、no-op 以外の値の `afdSignaling` |

- 近似して扱う設定（QVBR など）は、`job.messages.warning` に記録します。
- no-op 区分を設ける理由: コンソールから書き出したジョブ JSON には既定値のフィールドが大量に含まれます。それらをすべて拒否すると、DX が大きく損なわれるためです。

### 4.4 FFmpeg 引数の生成（例）

```
ffmpeg -nostdin -hide_banner -y -i <tmp>/input
  -map 0:v:0 -map 0:a:0?                  # 音声トラックが無い入力にも対応する（? は任意 map）
  -c:v libx264 -profile:v high -level 4.1 -b:v 5M -maxrate 5M -bufsize 10M
  -vf scale=1280:-2                       # 片方だけ指定された場合はアスペクト比を維持
  -r 30000/1001 -g 60 -bf 2
  -c:a aac -b:a 96k -ar 48000 -ac 2
  -movflags +faststart -threads N -progress pipe:1 <tmp>/out-0
```

- 引数は**配列で生成**し、ユーザー入力から作る文字列は数値と enum に限定します。
- ファイル名はユーザー入力から作らず、`out-<index>` に固定します。

**入力に音声が無い場合**

- audioDescriptions は省略し、warning を記録します。
- 実際の MediaConvert の挙動（エラーになるかどうか）は**未確認**です。エミュレータでは DX を優先してこの挙動にし、README に明記します。

### 4.5 Probe のマッピング（ffprobe → Probe）

| ffprobe | Probe |
|---|---|
| `format.format_name` + `tags.major_brand` | `format`。`isom` / `mp41` などは mp4、`qt` は quicktime、`3gp*` は three_gp |
| `format.duration` | `duration`（秒、double） |
| `ファイルサイズ*8/duration` | `bitRate`（doc の定義どおりに計算） |
| `streams[]` の位置 + 1 | `index` |
| `codec_name` | `codec`（`h264`→AVC、`hevc`→HEVC、`aac`→AAC、`pcm_*`→PCM、未知→UNKNOWN） |
| `r_frame_rate` "30000/1001" | `frameRate{numerator:30000, denominator:1001}` |
| `channels`, `sample_rate`, `channel_layout`, `tags.language` | `audioProperties`。language は ISO 639-3 の場合だけ出す |
| HeadObject | `metadata{eTag, fileSize, lastModified, mimeType}` |
| 欠損値、`N/A` | フィールドごと省略する |
| 解析できないファイル | 400 BadRequestException（実機で確認済み。6.2） |

### 4.6 エラー応答

- 形式は、HTTP status、`X-Amzn-Errortype: <例外名>` ヘッダ、`{"message": "..."}` の組み合わせです。
- SDK が正しく `BadRequestException` などとして復元できることを、結合テストで検証します。

### 4.7 ID / ARN

| 項目 | 値 |
|---|---|
| ARN | `arn:aws:mediaconvert:{region}:{ACCOUNT_ID}:jobs/{id}` |
| queue | `arn:aws:mediaconvert:{region}:{ACCOUNT_ID}:queues/Default` |
| ジョブ ID | 実機の形式は**未確認**。`<epoch ミリ秒>-<ランダム6文字>` とし、README では「エミュレータ独自の形式で、不透明な文字列として扱うこと」と明記する |

### 4.8 セキュリティ

| 脅威 | 対策 |
|---|---|
| コマンドインジェクション | `spawn` に配列で渡す（`shell: false`）。引数に入るのは検証済みの数値と enum のみ |
| パストラバーサル | 一時ファイルは `mkdtemp` で作ったディレクトリの中の固定名。S3 のキーをローカルパスに使わない |
| SSRF | 入力は `s3://` のみ。S3 のエンドポイントは運用者が環境変数で決める |
| 巨大な入力 | HeadObject で `MAX_INPUT_FILE_SIZE_BYTES` を超えていたら ERROR。リクエストの body も `bodyLimit` で 1MB に制限 |
| 暴走 | ジョブのタイムアウト、`FFMPEG_THREADS`、compose の `cpus` / `mem_limit` の例 |
| 一時ファイルの残留 | `finally` で削除し、起動時にも一時ディレクトリを掃除する |
| 権限 | Docker は `USER node`（非 root） |
| 公開 | コンテナ内では `HOST=0.0.0.0` が必要なため、compose の例では `127.0.0.1:8080:8080` に bind する。README で「インターネットに公開しないこと」を明記する |

### 4.9 設定（環境変数）

| 変数 | 既定値 | 備考 |
|---|---|---|
| PORT | 8080 | |
| HOST | 0.0.0.0 | |
| LOG_LEVEL | info | |
| AWS_REGION | us-east-1 | |
| AWS_ENDPOINT_URL / AWS_ENDPOINT_URL_S3 / AWS_ENDPOINT_URL_EVENTBRIDGE | なし（必須） | サービス別の指定が優先。S3 の接続先（EventBridge 有効時はその接続先も）が無ければ起動しない |
| MAX_CONCURRENT_JOBS | 2 | |
| JOB_TIMEOUT_SECONDS | 600 | |
| EVENTBRIDGE_ENABLED | false | |
| 追加: ACCOUNT_ID | 000000000000 | |
| 追加: EVENTBRIDGE_BUS_NAME | default | |
| 追加: MAX_INPUT_FILE_SIZE_BYTES | 2GiB | |
| 追加: FFMPEG_THREADS | 0 (auto) | |

ローカル専用と割り切り、認証情報は `test` / `test` 固定、S3 はパス形式固定にしている。どちらも環境変数では変えられない。認証情報を SDK クライアントへ直接渡すので、ホストの実キーや `AWS_PROFILE` は使われない。接続先を必須にしたのは、設定し忘れたときに本物の AWS へ接続しにいかないようにするため。

`EVENTBRIDGE_ENABLED` の既定値を false にしたのは、EventBridge のエミュレータが無い環境でも起動直後から動くようにするためです。

---

## 5. ディレクトリ構成

```
src/
  index.ts         起動、シグナル処理、graceful shutdown
  config.ts        環境変数の読み込み
  server.ts        Fastify のルート（6 API と /health）
  errors.ts        AWS 例外の型と応答の整形
  s3.ts            s3:// のパース、ダウンロード、アップロード
  probe.ts         ffprobe の実行と Probe 形式へのマッピング
  settings.ts      JobSettings の allowlist 検証 → 内部の出力計画
  ffmpeg.ts        出力計画 → 引数配列、spawn、進捗のパース
  jobs.ts          JobStore、セマフォ、ワーカー、状態遷移
  events.ts        イベントの組み立てと PutEvents
test/
  unit/            s3uri, probe-mapping, settings, ffmpeg-args, jobs(state)
  integration/     SDK → エミュレータ（S3 は実物の互換ストレージ、EventBridge はテスト内の HTTP スタブ）
  contract/        Smithy モデルの抜粋と、応答をモデルと照合する仕組み（6.1）
  e2e/             生成した動画で一連のフロー
  fixtures/gen.sh  ffmpeg の lavfi（testsrc2 + sine）で動画を生成。音声なし版と破損ファイルも作る
Dockerfile  compose.yaml  .github/workflows/{ci,release}.yml
README.md  LICENSE(MIT)  THIRD_PARTY_LICENSES  CHANGELOG.md
```

ファイルを細かく分けず、1機能1ファイルにしています。

---

## 6. テスト戦略

| 層 | 対象 | 依存 |
|---|---|---|
| Unit | URI のパース、Probe のマッピング（ffprobe の JSON fixture → 期待値）、settings の分類、引数の生成、状態遷移、エラー整形 | 無し。FFmpeg も不要 |
| Integration | `@aws-sdk/client-mediaconvert` で 6 API を実際に呼ぶ。未対応設定 → 400、不正入力、存在しないジョブ → 404、破損ファイル → ERROR | ffmpeg、Floci（S3） |
| E2E | S3 へのアップロード → Probe → CreateJob → ポーリング → 出力を ffprobe で検証（解像度、コーデック） → Floci の EventBridge ルール経由で、SQS に COMPLETE イベントが届くことを確認 | ffmpeg、Floci（S3、EventBridge、SQS） |

- **EventBridge はテスト内の小さな HTTP サーバー**で受けます。特定のエミュレータに依存させないためです。PutEvents は awsJson なので、受信した body をそのまま検証できます。
- ホストに ffmpeg が無くても動くように、`docker compose run test` でコンテナ内でテストを実行できるようにします。CI では apt で ffmpeg を入れます。

### 6.1 応答がモデルと合っているかの照合 [M]

SDK は未知のキーを無視し、欠けたキーも `undefined` として通すので、SDK で呼べることだけではキー名の誤りやフィールドの抜けに気付けません。そこで、結合テストと E2E で受け取る**すべての生の応答**を Smithy モデルと照合します。

- `test/contract/model.json`：[M] から、実装している 6 オペレーションの出力とエラーに関係するシェイプだけを取り出したもの（約 940 シェイプ）。documentation などのトレイトは落としています。`node test/contract/update-model.ts [コミット]` で作り直します。
- `test/contract/check.ts`：`checkContract(client)` で SDK のデシリアライザの内側にミドルウェアを差し込み、照合します。食い違いがあれば、その呼び出しを `ContractError` で失敗させます。
- 照合する項目：成功時のステータスコード、キー名（`jsonName`）、未知のキー、`null`、型、enum の値、必須項目、`range` / `length` / `pattern`、タイムスタンプ（epoch-seconds）。エラーの場合は、`X-Amzn-Errortype` がそのオペレーションのエラーか、ステータスがそのエラーの `httpError` と一致するか、body の形が合っているか。
- 分からないこと：モデルに書かれていないこと。たとえば、実機がどの任意フィールドを実際に返すか、エラーメッセージの文面、状態遷移のタイミングなど。これは 6.2 の実機比較で確かめます。

### 6.2 実機との比較（2026-12-10 実施）

`test/compat/run.sh` で同じリクエストを実機（ap-northeast-1）とエミュレータに流し、`test/compat/compare.ts` で比べました（2 回目は 55 リクエスト）。手順は CONTRIBUTING.md にあります。記録にはアカウント ID が含まれるので、リポジトリには入れていません。

実機で確かめ、エミュレータを合わせた挙動:

| 項目 | 実機の挙動 |
|---|---|
| Job の既定フィールド | `accelerationSettings: {mode: DISABLED}`、`accelerationStatus: NOT_APPLICABLE`、`billingTagsSource: JOB`、`priority: 0`、`shareStatus: NOT_SHARED`、`statusUpdateInterval: SECONDS_60` を常に返す |
| 終了後の Job | `jobPercentComplete` を返さない。警告があれば `warnings: [{code, count}]` を返す |
| CancelJob | 終了済みでも `202` で、状態は変わらない |
| エラーの body | `message` のほかに `errorType`、`httpStatus`、`accountId`、`requestId`、`operation`、`settingsValidationErrorsJsonBlob`（モデル外）。範囲外の値は `/outputGroups/0/outputs/0/videoDescription/width: Should be greater than or equal to 32` の形 |
| ID | `\d{13}-\w{6}` でなければ `400` |
| Probe | メディアでないファイルは `400`（`422` ではない）。`videoProperties` の色情報は 3 つそろっているときだけ。`codecMetadata`、AAC の `frameRate`（サンプルレート÷1024）、`bitDepth: 16`、`languageCode: und` を返す |
| 音声のない入力 | 無音の音声トラックを付けて COMPLETE。警告 `240000` |
| 色情報のない入力 | 警告 `230001`（primaries / transfer / matrix のどれかがない）、`230005`（range がない） |
| 音声トラックの指定ミス、映像のない入力 | `1040` |
| 入力ファイルなし | `1404`。ロールに `s3:ListBucket` がないと S3 が 403 を返すので `1401` |
| イベント | `PROGRESSING` → `INPUT_INFORMATION` → `NEW_WARNING`（警告ごと） → `COMPLETE`。`CANCELED` は変換中のキャンセルでだけ届いた（SUBMITTED 中の取り消しでは届かなかった） |

### 6.3 API リファレンスとの照合（2026-12-10 実施）

[API リファレンス](https://docs.aws.amazon.com/pdfs/mediaconvert/latest/apireference/mediaconvert-api.pdf)と照合し、次を合わせました。その後、実機（ap-northeast-1）に約 80 件のジョブを流して確かめました。仕様の文面と実機が違う点は実機に合わせています。

| 項目 | 挙動 |
|---|---|
| `AudioSelector.tracks` | 音声トラックだけを数える。全トラックを数えるのは `selectorType: STREAM`。`selectorType` なしの `tracks` は `400`、`TRACK` で `tracks` を省略すると最初の音声（いずれも実機で確認） |
| `VideoSelector.rotate` | 既定では、回転メタデータがあっても回転せず、メタデータも引き継がない。`AUTO` は 90 度単位から 1 度以内のときだけ従う（実機で確認） |
| `H264Settings.interlaceMode` | `PROGRESSIVE` でも、実機はデインターレースしない（櫛状の縞が残り、フラグだけプログレッシブになる）。する場合は `videoPreprocessors.deinterlacer` が要る（未対応） |
| 画素比（SAR） | 幅と高さの指定や `STRETCH_TO_OUTPUT` に関わらず、実機は入力の SAR を引き継ぐ。90 度回すと逆数になる。余白は SAR を無視したピクセル比で決まる |
| 片側だけの解像度 | 実機は残りの辺を四捨五入してから偶数に切り上げる（12 通りで確認） |
| `H264Settings.gopSizeUnits` | 実機では、`gopSize` だけなら `FRAMES`。`AUTO` と `gopSize` の併用と、`gopSize: 0` は `400` |
| `CreateJobRequest.priority` | 整数 `-50..50`。待機中は値が高い順、同値なら投入順に開始する |
| `H264Settings.entropyEncoding` | `CABAC` / `CAVLC` を libx264 の `-coder` に変換する |
| `Mp4Settings.moovPlacement` | 省略時と `PROGRESSIVE_DOWNLOAD` は MOOV を先頭にし、`NORMAL` は末尾にする |
| `AudioDescription.languageCode` | `FOLLOW_INPUT` では入力の言語がない場合だけ、指定した ISO 639-2 コードを出力に設定する。実機は `und` も入力の言語として扱い、置き換えない |
| `AacSettings.codingMode: CODING_MODE_AUTO` | 実機は 1 ch の入力を 2.0、2 / 6 ch はそのまま出力し、3 / 8 ch は `1040`（メッセージに「1、2、6 ch だけ」とあるので、ほかのチャンネル数も `1040` にする） |
| `H264Settings.codecProfile: BASELINE` | 実機は `entropyEncoding: CAVLC` と `numberBFramesBetweenReferenceFrames` の指定がないと `400` |
| Probe の `fieldOrder` / `rotation` | 実機はインターレースの H.264 でも `fieldOrder` を返さない。`rotation` は時計回りの角度 |
| Probe の `chromaSubsampling` | 実機は `420` / `422` / `444` の表記 |
| 空の JSON body | body 不要の DescribeEndpoints / CancelJob は `Content-Type: application/json` かつ空 body を受理する。不正 JSON と prototype pollution は拒否する |

### 6.4 実機と合わせていない点

合わせていない違いは README の「Differences from AWS」にあります。サンプルが少なく断定できない点:

- INPUT_INFORMATION の音声 `channels` は、モノラルの入力でも 2 だった。エミュレータは実際のチャンネル数を返す。
- VUI にだけ色情報を持つ HEVC では、Probe が色情報を返さなかった。コンテナ側の情報を見ている可能性があるが、ffprobe では区別できないので、エミュレータは返す。
- `blackVideoDetected`、`paddingInserted`、`qvbr*` は計測していないので返さない（0 を返すと嘘になる）。

### 6.5 AV1 / VP9 / WebM / Opus（2026-12-11 実装）

`test/compat/codecs.ts` の 56 ケースを実機（ap-northeast-1、2026-12-11）と比較した結果です。公式の対応表と違う挙動も実機を優先しました。

| 項目 | 実機で確認した挙動 |
|---|---|
| コンテナとコーデック | MP4 + VP9 + AAC は、[公式の対応表](https://docs.aws.amazon.com/mediaconvert/latest/ug/supported-containers-codecs-details.html)にはないが変換できる。WebM は VP9 + Opus。音声だけの WebM は `400`。不正な組み合わせは出力ごとに 1 件の `400` |
| 必須プロパティ | AV1 の `rateControlMode` / `maxBitrate`、VP9 の `rateControlMode` / `bitrate` を省略すると、設定オブジェクトを指す `400`（`<key> is a required property`） |
| AV1 の既定値 | `gopSize` は省略可で、FFmpeg に `-g` を渡さない。`gopSize: 0` は `gopSize: Should be greater than 0` の `400`。`bitDepth` 省略は 8 ビット |
| AV1 の制約 | `slices: 3` は `1040`、`AV1 codec supports only slice values that are powers of 2.`。320×180 で `maxBitrate: 1152000000` は `1040`。32×32 のような極端に小さい解像度も `1040` |
| VP9 の max bitrate | `MULTI_PASS_HQ` では `maxBitrate` を無視する。有効な `maxBitrate` が `bitrate` より小さいと CreateJob は `201`、ジョブは `1040`（`invalid vpX VBR max bitrate`） |
| Opus | `channels` 省略は入力に関係なく 2 ch。`channels: 0` はモノラル入力を 2 ch にし、3 ch 以上の入力は `1040`（1 / 2 ch のみ対応）。`bitrate` は 8000 の倍数でなければ `400` |
| WebM の完了情報 | `durationInMs` は映像の長さ。`averageBitrate` は映像パケットの合計バイト × 8 ÷ 映像の秒数と一致する |
| `containerSettings` 省略 | 実機は `400`。エミュレータは既存互換のため MP4 とみなす |

AV1 の `qvbrSettings` 省略時、実機の `qvbrAvgQuality` は 10 だった（H.264 も同じ）。エミュレータは品質 7 とみなす。AV1 QVBR は SVT-AV1 の CRF（`crf = 63 − 4 × 品質`）で近似し、100 Mbps を超える `maxBitrate` は FFmpeg の制約に合わせて 100 Mbps に切り下げる。`testsrc2` の 320×180 で品質 1 / 4 / 7 / 10 の映像ビットレートは、実機が 28 / 43 / 73 / 222 kbps、エミュレータが 36 / 78 / 171 / 384 kbps であり、この近似は実機のビットレートとは一致しない。

実機は AV1 の CBR を受け付けるが、Issue の範囲外なのでエミュレータは未対応とする。実機で `1040` になる極端に小さい AV1 解像度は、エミュレータでは変換できる。

---

## 7. Docker と配布

- **multi-stage ビルド**
  - build ステージ: `node:24-alpine` で `npm ci` と `tsc` を実行します。
  - runtime ステージ: `node:24-alpine` に `apk add ffmpeg`、`npm ci --omit=dev`、`USER node` を追加します。
- **HEALTHCHECK**: `node -e "fetch('http://127.0.0.1:8080/health')..."` で確認します。curl は入れません。
- **CI**（`ci.yml`）: lint（`tsc --noEmit`）、unit、integration/e2e を実行します。
- **リリース**（`release.yml`）: `v*.*.*` タグをきっかけに buildx で amd64/arm64 をビルドし、Docker Hub に push します。
  - タグは `X.Y.Z`、`X.Y`、`X`、`latest` の4種類です（docker/metadata-action を使います）。

---

## 8. 実装タスク（小さい単位、上から順に）

| # | タスク | 完了条件 |
|---|---|---|
| T0 | 雛形（package.json、tsconfig、vitest、Fastify、/health、config） | `npm test` が通り、/health が 200 を返す |
| T1 | errors.ts と SDK を使ったエラー復元のテスト | SDK 側で `BadRequestException` として受け取れる |
| T2 | 未確認事項を一次情報で確認する（出力ファイル名の規則、エラーコード表、冪等時の status、CancelJob の body） | 本書を更新する |
| T3 | s3.ts（URI のパース、DL/UL、サイズ上限）＋ unit テスト | |
| T4 | probe.ts（マッピング）＋ fixture を使った unit テスト | |
| T5 | Probe API ＋ integration テスト | |
| T6 | settings.ts（allowlist の3分類）＋ unit テスト | |
| T7 | ffmpeg.ts（引数生成、spawn、進捗、kill）＋ unit テスト | |
| T8 | jobs.ts（ストア、セマフォ、状態遷移、タイムアウト、冪等性）＋ unit テスト | |
| T9 | CreateJob / GetJob / ListJobs / CancelJob / DescribeEndpoints ＋ integration テスト | |
| T10 | events.ts（PutEvents）＋ スタブを使ったテスト | |
| T11 | graceful shutdown と一時ファイルの掃除 | |
| T12 | E2E テストと fixtures の生成スクリプト | |
| T13 | Dockerfile、compose.yaml、THIRD_PARTY_LICENSES | `docker run` で E2E が通る |
| T14 | GitHub Actions（CI とリリース） | |
| T15 | README（英語）、互換性マトリクス | |

---

## 9. レビューで決めてほしいこと

1. ~~テスト用の S3 互換ストレージ~~ → **決定: Floci**（https://github.com/floci-io/floci 、MIT）
   - 理由: S3 と EventBridge（カスタムバス、ルール、SQS/SNS/Lambda へのターゲット）を1コンテナでまかなえ、無料で使えます（README のサービス表で確認）。
   - compose の例と CI は Floci で固定します。エミュレータ本体は Floci に依存させず、`AWS_ENDPOINT_URL*` を差し替えれば他の S3 互換ストレージでも動くようにします。
   - unit テストと integration テストの EventBridge は、引き続きテスト内の HTTP スタブで受けます。E2E だけ Floci の EventBridge を使います。
   - Floci の Docker イメージ名、既定ポート、PutEvents → ルール → SQS の経路が実際に動くかは未確認です。T0 で実機確認します。
   - **Floci は fork しません**。アプリ側で `AWS_ENDPOINT_URL_MEDIACONVERT` を指定し、MediaConvert だけこのエミュレータに向ける「設定による adapter」で組み合わせます（この変数が効くかは T2 で確認）。Floci に「MediaConvert をサイドカーへ転送する仕組み」を提案するのは Phase 2 で検討します。
2. **決定: CRF 近似＋warning** ~~QVBR の扱い~~: CRF への近似（warning 付き）で受け付けるか、400 にするか
   - 推奨は近似です。実際のアプリは QVBR を多用するためです。
3. **決定: 実機に合わせて無音トラックを付ける（6.2。当初は省略＋warning）** ~~入力に音声が無いときの AAC 出力~~: 音声を省いて warning にするか、ERROR にするか
   - 推奨は省略して warning です。
4. **決定: 8080** ~~既定ポート~~: 8080 でよいか（LocalStack の 4566 との衝突は避けています）
5. **決定: MIT＋GPL FFmpeg 同梱** ~~ライセンス~~: 本体 MIT ＋ GPL の FFmpeg を同梱する方針でよいか

---

## 10. 実装結果（2026-12-08）

- T0〜T15 を実装しました。README は英語です。
- T2 で確認した事項:
  - 出力名の規則: `FileGroupSettings.Destination` と `Output.NameModifier` の doc [M] を確認しました。
  - エラーコード: https://docs.aws.amazon.com/mediaconvert/latest/ug/mediaconvert_error_codes.html を確認しました。
  - DEFAULT のスケーリングは Fit with padding（https://docs.aws.amazon.com/mediaconvert/latest/ug/video-scaling.html ）です。
- 実機で確認した事項:
  - Floci で、`aws.mediaconvert` を source とする PutEvents が、ルールを経由して SQS に届きました。
  - SDK は `AWS_ENDPOINT_URL_MEDIACONVERT` で MediaConvert だけを別のエンドポイントに向けられます。
- 設計からの変更:
  - TypeScript は Node 24 の型除去でそのまま実行するようにし、ビルド工程をなくしました。
  - CreateJob は、ジョブを SUBMITTED にした時点のスナップショットを返します。ワーカーは同期処理で PROGRESSING に遷移させます。
