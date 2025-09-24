// runner.relationWrites.mjs
// Standalone write-throughput/latency runner for SpiceDB, Permify, and OpenFGA.
// - Uses the same adapter interface as adapterTestDriver.mjs / loadtest.runner.mjs
// - Measures tuple write latency & RPS, independent from check/read tests
//
// Usage examples:
//   # 60s closed-loop, 32 workers, write alternating writer/reader relations
//   TARGET=all node ./runner.relationWrites.mjs --concurrency 32 --duration 60 --dataset ./out.ndjson
//
//   # Fixed-count test: write exactly 100k tuples as fast as possible with 16 workers
//   TARGET=spicedb node ./runner.relationWrites.mjs --concurrency 16 --count 100000 --dataset ./out.ndjson
//
//   # Customize relation set and types
//   TARGET=openfga node ./runner.relationWrites.mjs \
//     --relations writer,reader,system_tsys \
//     --resource_type system --subject_type user --duration 30
//
// Notes:
// - By default, we generate unique resource IDs each write to avoid relying on deletes.
// - OpenFGA: to exclude model/store setup from the measurement, pin via env:
//     OPENFGA_STORE_ID, OPENFGA_MODEL_ID
// - Permify: this runner writes with schemaVersion from initAdapter(); ensure your adapter sets it.
//
// ------------------------------------------------------------------------

import { performance } from 'node:perf_hooks';
import fsp from 'node:fs/promises';
import fs from 'node:fs';

const ADAPTER_MAP = {
  spicedb: './spicedb.adapter.mjs',
  permify: './permify.adapter.mjs',
  openfga: './openfga.adapter.mjs',
};

// ---------- CLI parsing & small helpers ----------
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, vRaw] = a.split('=', 2);
      const key = k.slice(2);
      const val = vRaw !== undefined ? vRaw : (argv[i+1] && !argv[i+1].startsWith('--') ? argv[++i] : 'true');
      out[key] = val;
    } else {
      out._.push(a);
    }
  }
  return out;
}
function asInt(v, def) {
  if (v === undefined || v === null) return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}
function asBool(v, def) {
  if (v === undefined || v === null) return def;
  const s = String(v).toLowerCase();
  if (s === 'true') return true;
  if (s === 'false') return false;
  return def;
}
function percentile(sortedArray, p) {
  if (sortedArray.length === 0) return 0;
  const idx = Math.min(sortedArray.length - 1, Math.ceil((p/100) * sortedArray.length) - 1);
  return sortedArray[idx];
}
function normalizeRef(x) {
  // Accept both strings like "type:id" and objects {type,id} or {objectType,objectId}
  if (typeof x === 'string') return x;
  if (x && typeof x === 'object') {
    if (x.type && x.id) return `${x.type}:${x.id}`;
    if (x.objectType && x.objectId) return `${x.objectType}:${x.objectId}`;
  }
  throw new Error('Unsupported reference: ' + JSON.stringify(x));
}

// ---------- Adapter loading ----------
async function loadAdapter(target) {
  const t = (target || 'openfga').toLowerCase();
  const modPath = ADAPTER_MAP[t];
  if (!modPath) throw new Error(`Unknown TARGET=${target}. Use one of: ${Object.keys(ADAPTER_MAP).join(' | ')}`);
  const mod = await import(modPath);
  const { initAdapter, ensureSchema, createRelationship, deleteRelationshipsForResource } = mod;
  if (!initAdapter || !ensureSchema || !createRelationship) {
    throw new Error(`Adapter ${t} does not conform to required interface (initAdapter, ensureSchema, createRelationship).`);
  }
  return {
    initAdapter,
    ensureSchema,
    createRelationship,
    deleteRelationshipsForResource: deleteRelationshipsForResource || (async () => false),
  };
}

// ---------- Write generator ----------
function makeTupleFactory({
                            resourceType = 'system',
                            subjectType = 'user',
                            relations = ['writer','reader'],
                            resourcePrefix = 'sys',
                            subjectPrefix = 'user',
                            runId = `${Date.now()}`,
                          }) {
  if (!Array.isArray(relations) || relations.length === 0) throw new Error('relations must be a non-empty array');
  let counter = 0;
  return () => {
    const i = counter++;
    const rel = relations[i % relations.length];
    const rid = `${resourcePrefix}-${runId}-${i}`;
    const sid = `${subjectPrefix}-${i}`;
    return {
      resource: `${resourceType}:${rid}`,
      relation: rel,
      subject: `${subjectType}:${sid}`,
      i,
    };
  };
}

// ---------- Write phase (supports duration OR fixed-count) ----------
async function runWritePhase({ name, adapter, concurrency, durationSec, count, datasetStream, target, tupleFactory }) {
  const durationMode = !Number.isFinite(count) || count <= 0;
  const stopAt = durationMode ? (performance.now() + (durationSec * 1000)) : Infinity;

  let ok = 0, fail = 0;
  const lats = [];
  let issued = 0; // total attempts (for count mode)

  // Simple cooperative counter for fixed-count mode
  function nextRemaining() {
    if (durationMode) return true;
    if (issued >= count) return false;
    issued++;
    return true;
  }

  async function worker(id) {
    while (performance.now() < stopAt && nextRemaining()) {
      const t = tupleFactory();
      const start = performance.now();
      let errStr = '';
      try {
        await adapter.createRelationship(normalizeRef(t.resource), t.relation, normalizeRef(t.subject));
        ok++;
      } catch (err) {
        fail++;
        errStr = String((err && err.message) || err);
      } finally {
        const dur = performance.now() - start;
        lats.push(dur);
        if (datasetStream) {
          try {
            datasetStream.write(
                JSON.stringify({
                  ts: new Date().toISOString(),
                  target,
                  phase: name,
                  conc: concurrency,
                  op: 'write',
                  resource: String(t.resource),
                  relation: t.relation,
                  subject: String(t.subject),
                  latencyMs: dur,
                  error: errStr || undefined,
                }) + '\n'
            );
          } catch {}
        }
      }
    }
  }

  const workers = Array.from({ length: concurrency }, (_, i) => worker(i));
  await Promise.all(workers);

  const sorted = lats.slice().sort((a,b)=>a-b);
  const measured = lats.length;
  return {
    name,
    mode: durationMode ? 'duration' : 'fixed-count',
    requests: measured,
    ok,
    fail,
    rps: durationMode ? (measured / (durationSec || 1)) : (measured / ((Math.max(...lats) - Math.min(...lats)) / 1000 || 1)),
    latencyMs: {
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted[sorted.length-1] || 0,
      min: sorted[0] || 0,
      avg: lats.reduce((a,b)=>a+b,0) / (measured || 1),
    },
  };
}

// ---------- Main ----------
async function main() {
  const args = parseArgs(process.argv);
  const outPath     = args.out || process.env.OUT || '';
  const datasetPath = args.dataset || '';

  const envTarget = (process.env.TARGET || 'openfga').toLowerCase();
  const targets = envTarget === 'all' ? Object.keys(ADAPTER_MAP) : envTarget.split(',').map(s => s.trim()).filter(Boolean);

  const concurrency = asInt(args.concurrency, 8);
  const durationSec = asInt(args.duration, 20);
  const warmupSec   = asInt(args.warmup, 0);
  const count       = asInt(args.count, 0); // 0 => duration mode

  // generation params
  const resourceType  = String(args.resource_type || 'system');
  const subjectType   = String(args.subject_type || 'user');
  const relations     = String(args.relations || 'writer,reader').split(',').map(s => s.trim()).filter(Boolean);
  const resourcePrefix= String(args.resource_prefix || 'sys');
  const subjectPrefix = String(args.subject_prefix || 'user');

  const runId = `${Date.now()}`;
  const datasetStream = datasetPath ? fs.createWriteStream(datasetPath, { flags: 'a' }) : null;

  const summaries = [];

  for (const target of targets) {
    console.log(`\n=== TARGET: ${target} ===`);
    const adapter = await loadAdapter(target);
    await adapter.initAdapter();
    await adapter.ensureSchema();

    const make = makeTupleFactory({ resourceType, subjectType, relations, resourcePrefix, subjectPrefix, runId });

    if (warmupSec > 0) {
      console.log(`Warmup (writes) for ${warmupSec}s @ concurrency=${concurrency} ...`);
      await runWritePhase({ name: `warmup-write-${target}`, adapter, concurrency, durationSec: warmupSec, count: 0, datasetStream: null, target, tupleFactory: make });
    }

    const summary = await runWritePhase({
      name: `write-${target}`,
      adapter,
      concurrency,
      durationSec,
      count,
      datasetStream,
      target,
      tupleFactory: make,
    });

    summaries.push({ target, ...summary });
    console.log(JSON.stringify({ target, ...summary }, null, 2));
  }

  if (outPath) {
    await fsp.writeFile(outPath, JSON.stringify({ summaries }, null, 2), 'utf8');
  }

  if (datasetStream) {
    await new Promise((resolve) => datasetStream.end(resolve));
  }
}

main().catch((err) => {
  console.error('[runner.relationWrites] Fatal:', err?.stack || String(err));
  process.exitCode = 1;
});
