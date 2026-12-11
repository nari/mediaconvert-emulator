#!/usr/bin/env bash
# 実機（AWS）とエミュレータに同じ操作を流し、生の応答と EventBridge イベントを記録する。
#   実機:         AWS_PROFILE=xxx AWS_REGION=ap-northeast-1 test/compat/run.sh aws <出力先> <動画のディレクトリ>
#   エミュレータ: MC_ENDPOINT=http://localhost:18080 FLOCI_URL=http://localhost:14566 AWS_REGION=us-east-1 test/compat/run.sh emulator <出力先> <動画のディレクトリ>
# 動画のディレクトリに置くファイルは CONTRIBUTING.md を参照（make-fixtures.sh で作れる）。
# 実機では mce-compat-<実行ID> という名前の S3 バケット・IAM ロール・EventBridge ルール・SQS キューを作り、終了時（失敗時も）に削除する。
# MediaConvert のジョブ履歴は API で削除できない（90 日で自動的に消える）。
set -euo pipefail

target=${1:?aws or emulator}
out=${2:?output dir}
fixtures=${3:?fixtures dir}
: "${AWS_REGION:?}"
export AWS_PAGER=''
mkdir -p "$out"
here=$(cd "$(dirname "$0")" && pwd)
run_id="mce-compat-$(date +%s)-$RANDOM"
name=$run_id

case $target in
  aws)
    ep=()
    ;;
  emulator)
    : "${MC_ENDPOINT:?}" "${FLOCI_URL:?}"
    ep=(--endpoint-url "$FLOCI_URL")
    export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test
    unset AWS_PROFILE
    ;;
  *) echo "unknown target: $target" >&2; exit 1 ;;
esac
awsx() { aws "${ep[@]}" "$@"; }

queue_url=''
role_created=''
cleanup() {
  set +e
  echo "== cleanup $name" >&2
  awsx events remove-targets --rule "$name" --ids q >/dev/null 2>&1
  awsx events delete-rule --name "$name" 2>/dev/null
  [[ -n $queue_url ]] && awsx sqs delete-queue --queue-url "$queue_url"
  awsx s3 rb "s3://$name" --force >/dev/null
  if [[ -n $role_created ]]; then
    aws iam delete-role-policy --role-name "$name" --policy-name s3
    aws iam delete-role --role-name "$name"
  fi
  echo "== cleanup done" >&2
}
trap cleanup EXIT

echo "== setup $name" >&2
awsx s3api create-bucket --bucket "$name" \
  $([[ $AWS_REGION != us-east-1 ]] && echo --create-bucket-configuration LocationConstraint="$AWS_REGION") >/dev/null
awsx s3 cp --quiet --recursive "$fixtures" "s3://$name/inputs/"

if [[ $target == aws ]]; then
  role_created=1
  role_arn=$(aws iam create-role --role-name "$name" --query Role.Arn --output text --assume-role-policy-document \
    '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"mediaconvert.amazonaws.com"},"Action":"sts:AssumeRole"}]}')
  aws iam put-role-policy --role-name "$name" --policy-name s3 --policy-document \
    "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:PutObject\"],\"Resource\":\"arn:aws:s3:::$name/*\"},{\"Effect\":\"Allow\",\"Action\":\"s3:ListBucket\",\"Resource\":\"arn:aws:s3:::$name\"}]}"
  sleep 15 # IAM ロールが MediaConvert から使えるようになるまで待つ
else
  role_arn="arn:aws:iam::000000000000:role/$name"
fi

# 今回のジョブのイベントだけを SQS に集める
queue_url=$(awsx sqs create-queue --queue-name "$name" --query QueueUrl --output text)
queue_arn=$(awsx sqs get-queue-attributes --queue-url "$queue_url" --attribute-names QueueArn --query Attributes.QueueArn --output text)
rule_arn=$(awsx events put-rule --name "$name" --query RuleArn --output text --event-pattern \
  "{\"source\":[\"aws.mediaconvert\"],\"detail\":{\"userMetadata\":{\"compatRun\":[\"$run_id\"]}}}")
policy=$(QUEUE_ARN=$queue_arn RULE_ARN=$rule_arn python3 -I -c 'import json,os;print(json.dumps({"Policy":json.dumps({"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"events.amazonaws.com"},"Action":"sqs:SendMessage","Resource":os.environ["QUEUE_ARN"],"Condition":{"ArnEquals":{"aws:SourceArn":os.environ["RULE_ARN"]}}}]})}))')
awsx sqs set-queue-attributes --queue-url "$queue_url" --attributes "$policy"
awsx events put-targets --rule "$name" --targets "Id=q,Arn=$queue_arn" >/dev/null

echo "== record" >&2
BUCKET=$name ROLE_ARN=$role_arn RUN_ID=$run_id OUT="$out/responses.json" node "$here/${RECORD:-record.ts}"

awsx s3 cp --quiet --recursive "s3://$name/outputs/" "$out/outputs/" # 出力ファイルも ffprobe で比べられるように残す

echo "== collect events" >&2
events="$out/events.jsonl"
: >"$events"
idle=0
while ((idle < 3)); do
  msgs=$(awsx sqs receive-message --queue-url "$queue_url" --max-number-of-messages 10 --wait-time-seconds 10 --output json)
  n=$(python3 -I -c 'import json,sys;d=json.loads(sys.stdin.read().strip() or "{}");[print(m["Body"].replace("\n"," "),file=open(sys.argv[1],"a")) for m in d.get("Messages",[])];print(len(d.get("Messages",[])))' "$events" <<<"$msgs")
  if ((n == 0)); then idle=$((idle + 1)); else idle=0; fi
  python3 -I -c 'import json,sys;[print(m["ReceiptHandle"]) for m in json.loads(sys.stdin.read().strip() or "{}").get("Messages",[])]' <<<"$msgs" |
    while read -r h; do awsx sqs delete-message --queue-url "$queue_url" --receipt-handle "$h"; done
done
echo "== $(wc -l <"$events" | tr -d ' ') events" >&2
