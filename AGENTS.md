# AGENTS.md

このリポジトリで作業する AI エージェント向けの手引き。利用者向けの説明は README.md、開発・テスト・リリースの手順は CONTRIBUTING.md、仕様の調査結果と設計判断は docs/design.md を見る。

## 概要

AWS Elemental MediaConvert の軽量エミュレータ。MediaConvert の REST API（restJson1, `/2017-08-29/...`）を Fastify で受け、FFmpeg で実際に変換し、S3 から入力を取得して S3 に出力し、EventBridge にジョブ状態イベントを送る。S3 / EventBridge の相手は Floci を推奨する（fork せず、エンドポイント設定で切り替える）。

## コマンド

| 目的 | コマンド | 必要なもの |
|---|---|---|
| 起動 | `npm start` | ffmpeg / ffprobe が PATH にあること |
| 型チェック | `npm run typecheck` | – |
| unit テスト | `npm test` | – |
| 結合テスト + E2E | `npm run test:docker` | Docker のみ（Floci と配布イメージを compose で起動） |
| 結合テスト（ホスト） | `FLOCI_URL=http://localhost:4566 npm run test:integration` | ffmpeg と起動済みの Floci |

変更後は少なくとも `npm run typecheck && npm test` を通す。src/ や Dockerfile を変えたら `npm run test:docker` も通す。

## 構成

- `src/index.ts` 起動・終了（WORK_DIR 配下の専用ディレクトリを起動時と終了時に削除する）
- `src/server.ts` ルーティングとエラー応答（`X-Amzn-Errortype` ヘッダ + `{"message"}`）
- `src/settings.ts` CreateJob の検証と、FFmpeg 用の実行計画（Plan）への変換
- `src/ffmpeg.ts` FFmpeg 引数の生成と実行
- `src/jobs.ts` ジョブの状態遷移・キュー・同時実行数・タイムアウト・キャンセル
- `src/probe.ts` ffprobe の結果を Probe API の形に変換
- `src/s3.ts` / `src/events.ts` S3 入出力と EventBridge 送信
- `test/unit` は外部依存なし。`test/integration` は実 FFmpeg と Floci を使う
- `test/contract` は AWS 公式の Smithy モデルの抜粋（`model.json`）と照合の仕組み。結合テストと E2E の MediaConvert クライアントは `checkContract()` を通すので、モデルと違う応答（キー名・型・enum・ステータス・エラー種別）はテストが失敗する。応答の形を変えたらここで引っかからないか確かめる
- `test/compat` は実機とエミュレータに同じリクエストを流して比べる手動の仕組み（実機にリソースを作り、最後に削除する。実行前に人の許可を取る）

## 守ること

- **推測で仕様を実装しない。** AWS の挙動は公式ドキュメント・SDK のモデルで確認し、出典を docs/design.md に残す。確認できない点は実装前に人に聞く。
- **未対応の設定は黙って無視しない。** `settings.ts` の `ctx.keys()` で「対応」「影響なし（no-op）」「未対応」を明示し、未対応は JSON パス付きの BadRequestException にする。近似で対応するもの（QVBR → CRF など）はジョブの warning に出す。
- **実機と違う挙動は README の「Differences from AWS」に書く。** 実機で確かめた結果は docs/design.md の 6.2 にある。
- **セキュリティ:** 外部コマンドは `execFile` / `spawn` に引数配列で渡し、シェルを使わない。FFmpeg に渡すユーザー由来の値は検証済みの数値と enum だけにする。入力は `s3://` のみ受け付ける（HTTP 入力は SSRF 対策で拒否）。FFmpeg / ffprobe には `-protocol_whitelist file` を付ける。サイズ上限とタイムアウトを外さない。
- **ビルド工程はない。** Node 24 の型除去で `.ts` を直接実行する。`enum` や `namespace` など型除去できない構文は使わない（tsconfig の `erasableSyntaxOnly`）。import には `.ts` 拡張子を付ける。
- **依存は増やさない。** 標準ライブラリと既存の依存（fastify, AWS SDK v3）で済ませる。
- コード内のコメントとドキュメントは日本語。README.md と CONTRIBUTING.md だけは英語（公開 OSS のため）。

## リリース

- `vX.Y.Z` タグを push すると `.github/workflows/release.yml` が amd64 / arm64 のイメージを Docker Hub（`naridocker/mediaconvert-emulator`）に `X.Y.Z` `X.Y` `X` `latest` で push する。バージョンはタグから決まり、package.json の version は使わない。
- 他のプロジェクトは `compose.yaml` をタグ指定で include して使う。`compose.yaml` は公開イメージを使う前提なので、`build:` を足さない。README の include 例のタグはリリースのたびに更新する。
- 公開イメージには GPL の FFmpeg を同梱している。FFmpeg の取得元やビルド構成を変えたら THIRD_PARTY_LICENSES.md も更新する。
