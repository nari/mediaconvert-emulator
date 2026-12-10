// run.sh で記録した実機とエミュレータの結果を比べ、違いを Markdown で出す。
// 使い方: node test/compat/compare.ts <実機の出力先> <エミュレータの出力先>
// 値そのものは実行ごとに変わる（ID・時刻・ARN など）ので、ステータス・エラー種別・キーの有無・型を比べる。
// ただし enum や状態など、意味のある値は両方を並べて出す
import fs from 'node:fs';

const [awsDir, emuDir] = process.argv.slice(2);
if (!awsDir || !emuDir) throw new Error('usage: compare.ts <aws dir> <emulator dir>');

type Raw = { op: string; status: number; errorType?: string; body: string };
const load = (dir: string) => JSON.parse(fs.readFileSync(`${dir}/responses.json`, 'utf8')) as Record<string, Raw>;
const loadEvents = (dir: string) =>
  fs.readFileSync(`${dir}/events.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

// 値を比べる価値のあるキー（実行ごとに変わらないもの）
const VALUE_KEYS = /(^|\.)(status|errorCode|errorMessage|message|currentPhase|type|codec|container|format|statusUpdateInterval|priority|accelerationStatus|billingTagsSource|simulateReservedQueue|jobPercentComplete|retryCount|warnings.*|messages.*|detail-type|source|version)$/;

// JSON を「パス → 型」に平らにする。配列の要素は [] にまとめる
function flatten(v: unknown, path = '$', out = new Map<string, Set<string>>(), values = new Map<string, Set<string>>()) {
  const add = (m: Map<string, Set<string>>, k: string, x: string) => (m.get(k) ?? m.set(k, new Set()).get(k)!).add(x);
  if (Array.isArray(v)) {
    add(out, path, 'array');
    v.forEach((x) => flatten(x, `${path}[]`, out, values));
  } else if (v && typeof v === 'object') {
    add(out, path, 'object');
    for (const [k, x] of Object.entries(v)) flatten(x, `${path}.${k}`, out, values);
  } else {
    add(out, path, v === null ? 'null' : typeof v);
    if (VALUE_KEYS.test(path.replaceAll('[]', ''))) add(values, path, JSON.stringify(v));
  }
  return { types: out, values };
}

function diff(aws: unknown, emu: unknown): string[] {
  const a = flatten(aws);
  const e = flatten(emu);
  const lines: string[] = [];
  const paths = [...new Set([...a.types.keys(), ...e.types.keys()])].sort();
  for (const p of paths) {
    const at = [...(a.types.get(p) ?? [])].join('|');
    const et = [...(e.types.get(p) ?? [])].join('|');
    if (!et) lines.push(`- only in AWS: \`${p}\` (${at})${a.values.has(p) ? ` = ${[...a.values.get(p)!].join(', ')}` : ''}`);
    else if (!at) lines.push(`- only in emulator: \`${p}\` (${et})${e.values.has(p) ? ` = ${[...e.values.get(p)!].join(', ')}` : ''}`);
    else if (at !== et) lines.push(`- type differs: \`${p}\` AWS ${at} / emulator ${et}`);
    else if (a.values.has(p) || e.values.has(p)) {
      const av = [...(a.values.get(p) ?? [])].sort().join(', ');
      const ev = [...(e.values.get(p) ?? [])].sort().join(', ');
      if (av !== ev) lines.push(`- value differs: \`${p}\` AWS ${av} / emulator ${ev}`);
    }
  }
  return lines;
}

const parse = (body: string) => (body.trim() ? JSON.parse(body) : {});
const aws = load(awsDir);
const emu = load(emuDir);
const report: string[] = ['# AWS vs emulator', ''];
for (const name of Object.keys(aws)) {
  const a = aws[name];
  const e = emu[name];
  const head = `## ${name} (${a.op})`;
  if (!e) {
    report.push(head, '', '- not recorded on the emulator', '');
    continue;
  }
  const lines: string[] = [];
  if (a.status !== e.status) lines.push(`- status differs: AWS ${a.status} / emulator ${e.status}`);
  if (a.errorType?.split(':')[0] !== e.errorType?.split(':')[0]) lines.push(`- error type differs: AWS ${a.errorType} / emulator ${e.errorType}`);
  lines.push(...diff(parse(a.body), parse(e.body)));
  report.push(head, '', ...(lines.length ? lines : ['- same shape']), '');
}

// イベントは状態ごとにまとめて比べる
const byStatus = (events: Record<string, any>[]) => Object.groupBy(events, (ev) => String(ev.detail?.status));
const ae = byStatus(loadEvents(awsDir));
const ee = byStatus(loadEvents(emuDir));
for (const status of [...new Set([...Object.keys(ae), ...Object.keys(ee)])].sort()) {
  const lines = !ee[status] ? ['- not emitted by the emulator'] : !ae[status] ? ['- not emitted by AWS'] : diff(ae[status], ee[status]);
  report.push(`## event: ${status} (AWS ${ae[status]?.length ?? 0} / emulator ${ee[status]?.length ?? 0})`, '', ...(lines.length ? lines : ['- same shape']), '');
}
console.log(report.join('\n'));
