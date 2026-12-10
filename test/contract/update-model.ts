// AWS SDK JS v3 の Smithy モデル（MediaConvert）から、エミュレータが実装するオペレーションの
// 応答に関係する部分だけを取り出して test/contract/model.json に書き出す。
// 実行: node test/contract/update-model.ts [コミット]
// コミットを変えたら docs/design.md の [M] も合わせる
import fs from 'node:fs/promises';

const COMMIT = process.argv[2] ?? '7dfcc486ef9036ffdebcd1bd51f04e1fdd710473';
const URL = `https://raw.githubusercontent.com/aws/aws-sdk-js-v3/${COMMIT}/codegen/sdk-codegen/aws-models/mediaconvert.json`;
const OPERATIONS = ['Probe', 'CreateJob', 'GetJob', 'ListJobs', 'CancelJob', 'DescribeEndpoints'];
// 応答の検証に使うトレイトだけ残す（documentation などは捨てて小さくする）
const KEEP = ['jsonName', 'required', 'enumValue', 'range', 'length', 'pattern', 'httpError', 'timestampFormat', 'enum'].map((t) => `smithy.api#${t}`);
const NS = 'com.amazonaws.mediaconvert#';

type Traits = Record<string, unknown>;
type Ref = { target: string; traits?: Traits };
type Shape = { type: string; members?: Record<string, Ref>; member?: Ref; key?: Ref; value?: Ref; traits?: Traits; output?: Ref; errors?: Ref[] };

const res = await fetch(URL);
if (!res.ok) throw new Error(`${URL}: HTTP ${res.status}`);
const all = (await res.json()).shapes as Record<string, Shape>;

const short = (id: string) => id.replace(NS, '');
const traits = (t: Traits = {}) => {
  const kept = Object.fromEntries(Object.entries(t).filter(([k]) => KEEP.includes(k)).map(([k, v]) => [k.replace('smithy.api#', ''), v]));
  return Object.keys(kept).length ? kept : undefined;
};
const ref = (r: Ref) => ({ target: short(r.target), traits: traits(r.traits) });

const shapes: Record<string, unknown> = {};
const visit = (id: string) => {
  if (!id.startsWith(NS) || short(id) in shapes) return;
  const s = all[id];
  const out: Record<string, unknown> = { type: s.type, traits: traits(s.traits) };
  shapes[short(id)] = out;
  for (const k of ['member', 'key', 'value'] as const) {
    if (s[k]) {
      out[k] = ref(s[k]);
      visit(s[k].target);
    }
  }
  if (s.members) {
    out.members = Object.fromEntries(Object.entries(s.members).map(([n, m]) => [n, ref(m)]));
    for (const m of Object.values(s.members)) visit(m.target);
  }
};

const operations: Record<string, unknown> = {};
for (const name of OPERATIONS) {
  const op = all[NS + name];
  const http = op.traits!['smithy.api#http'] as { method: string; uri: string; code: number };
  operations[name] = { ...http, output: short(op.output!.target), errors: op.errors!.map((e) => short(e.target)) };
  visit(op.output!.target);
  for (const e of op.errors!) visit(e.target);
}

const file = new globalThis.URL('./model.json', import.meta.url);
await fs.writeFile(file, JSON.stringify({ source: URL, operations, shapes }) + '\n');
console.log(`wrote ${Object.keys(shapes).length} shapes to ${file.pathname}`);
