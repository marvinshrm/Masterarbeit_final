// loadtest.runner.mjs
// Generic load-testing runner for SpiceDB, Permify, and OpenFGA adapters.
// - Uses the same adapter interface as adapterTestDriver.mjs
// - Reads a cases file describing setup relationships and permission checks
//
// Usage examples:
//
// # NDJSON (one JSON object per line)
// $env:TARGET='all'; node .\loadtest.runner.mjs --cases .\cases.load.json --dataset .\results\load.ndjson
//
// # Summary JSON only
// $env:TARGET='spicedb'; node .\loadtest.runner.mjs --cases .\cases.load.json --concurrency 16 --duration 60 --out .\results\summary.json
//
//
// node .\loadtest.runner.mjs --cases .\cases.load.json  --out .\results2\summary.json --dataset .\results2\load.ndjson
// Cases file schema (example):
// {
//   "target": "spicedb|openfga|permify|all",
//   "verify": true,         // optional; can be overridden by env VERIFY
//   "setup": {
//     "deleteBefore": true, // best-effort; depends on adapter support
//     "relationships": [
//       {"resource": "system:sys-001", "relation": "writer", "subject": "user:writer_user_1"},
//       {"resource": "system:sys-001", "relation": "reader", "subject": "user:readonly_user_1"}
//     ]
//   },
//   "load": {
//     "mode": "closed",          // closed = N workers loop
//     "concurrency": 8,
//     "durationSec": 20,
//     "ramp": [                  // optional ramp; phases are run sequentially
//       {"concurrency": 2, "durationSec": 10},
//       {"concurrency": 8, "durationSec": 20}
//     ],
//     "warmupSec": 3             // optional warmup at target concurrency (not measured)
//   },
//   "cases": [
//     {"permission": "can_write", "resource": "system:sys-001", "subject": "user:writer_user_1",   "expected": true},
//     {"permission": "can_read",  "resource": "system:sys-001", "subject": "user:writer_user_1",   "expected": true},
//     {"permission": "can_read",  "resource": "system:sys-001", "subject": "user:readonly_user_1", "expected": true},
//     {"permission": "can_write", "resource": "system:sys-001", "subject": "user:readonly_user_1", "expected": false},
//     {"permission": "can_read",  "resource": "system:sys-001", "subject": "user:noperms_user_1",  "expected": false}
//   ]
// }
//
// Notes:
// - This runner focuses on permission checks (read path). You can add load for relationship writes
//   by putting many entries into setup.relationships and running multiple times.
// - For reproducibility, prefer generating unique resource IDs per run rather than relying on deletes
//   if your adapter cannot delete relationships efficiently.
//
// ------------------------------------------------------------------------

import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import fss from 'node:fs';
import path from 'node:path';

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

async function readJsonMaybe(p) {
  try {
    const raw = await fs.readFile(p, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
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

function uniqBy(arr, keyFn) {
  const seen = new Set();
  const out = [];
  for (const it of arr) {
    const k = keyFn(it);
    if (!seen.has(k)) {
      seen.add(k);
      out.push(it);
    }
  }
  return out;
}

function percentile(sortedArray, p) {
  if (sortedArray.length === 0) return 0;
  const idx = Math.min(sortedArray.length - 1, Math.ceil((p/100) * sortedArray.length) - 1);
  return sortedArray[idx];
}

// ---------- Adapter loading & setup ----------

async function loadAdapter(target) {
  const t = (target || 'spicedb').toLowerCase();
  const modPath = ADAPTER_MAP[t];
  if (!modPath) throw new Error(`Unknown TARGET=${target}. Use one of: ${Object.keys(ADAPTER_MAP).join(' | ')}`);
  const mod = await import(modPath);
  const {
    initAdapter,
    ensureSchema,
    createRelationship,
    checkPermission,
    deleteRelationshipsForResource,
  } = mod;

  if (!initAdapter || !ensureSchema || !createRelationship || !checkPermission) {
    throw new Error(`Adapter ${t} does not conform to required interface.`);
  }
  // Return a normalized object (delete fn optional)
  return {
    initAdapter,
    ensureSchema,
    createRelationship,
    checkPermission,
    deleteRelationshipsForResource: deleteRelationshipsForResource || (async () => false),
  };
}

function parseResource(str) {
  // "type:id" -> { type, id }
  const i = String(str).indexOf(':');
  if (i < 0) return null;
  return { type: str.slice(0, i), id: str.slice(i+1) };
}

async function bestEffortDelete(deleteFn, relationships) {
  if (!deleteFn) return;
  const resources = uniqBy(
      relationships
          .map(r => r.resource)
          .filter(Boolean),
      (r) => String(r)
  );
  for (const r of resources) {
    const parsed = parseResource(normalizeRef(r));
    if (parsed) {
      try {
        await deleteFn(parsed.type, parsed.id);
      } catch {
        // ignore
      }
    }
  }
}

async function applySetup(adapter, setup) {
  if (!setup) return;
  const rels = setup.relationships || [];
  if (setup.deleteBefore && rels.length) {
    await bestEffortDelete(adapter.deleteRelationshipsForResource, rels);
  }
  for (const { resource, relation, subject } of rels) {
    await adapter.createRelationship(normalizeRef(resource), relation, normalizeRef(subject));
  }
}

// ---------- Phase runner (closed workload) ----------

async function runPhase({ name, adapter, cases, concurrency, durationSec, verify, datasetStream, target }) {
  const stopAt = performance.now() + (durationSec * 1000);
  let idx = 0;
  let ok = 0, fail = 0, asserts = 0;
  const lats = [];

  async function worker(id) {
    while (performance.now() < stopAt) {
      const c = cases[idx++ % cases.length];
      const start = performance.now();
      let allowed = false;
      let errStr = '';
      try {
        allowed = await adapter.checkPermission(c.permission, normalizeRef(c.resource), normalizeRef(c.subject));
      } catch (err) {
        fail++;
        errStr = String((err && err.message) || err);
        // fall through to record latency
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
                  permission: c.permission,
                  resource: String(c.resource),
                  subject: String(c.subject),
                  latencyMs: dur,
                  allowed,
                  expected: c.expected,
                  verify: !!verify,
                  error: errStr || undefined,
                }) + '\n'
            );
          } catch {
            // ignore dataset write errors
          }
        }
      }

      if (verify) {
        if (String(allowed) === String(c.expected)) {
          ok++;
        } else {
          fail++;
          asserts++;
        }
      } else {
        ok++;
      }
    }
  }

  const workers = Array.from({ length: concurrency }, (_, i) => worker(i));
  await Promise.all(workers);

  // stats
  const sorted = lats.slice().sort((a,b) => a - b);
  const summary = {
    name,

    target,
    concurrency,
    durationSec,
    requests: lats.length,
    ok,
    fail,
    assertionMismatches: asserts,
    errorRate: (lats.length ? fail / lats.length : 0),
    mismatchRate: (lats.length ? asserts / lats.length : 0),
    rps: lats.length / (durationSec || 1),
    latencyMs: {
      p50: percentile(sorted, 50),
      p90: percentile(sorted, 90),
      p95: percentile(sorted, 95),
      p99: percentile(sorted, 99),
      max: sorted[sorted.length - 1] || 0,
      min: sorted[0] || 0,
      avg: lats.reduce((a,b)=>a+b,0) / (lats.length || 1),
    },
  };
  return summary;
}

// ---------- Main ----------

async function main() {
  const args = parseArgs(process.argv);
  const casesPath   = args.cases || process.env.CASES || path.join(process.cwd(), 'cases.load.json');
  const outPath     = args.out || process.env.OUT || '';
  const datasetPath = args.dataset || '';

  const cfg = await readJsonMaybe(casesPath) || {};
  const envTarget = process.env.TARGET || cfg.target || 'spicedb';
  const verify    = asBool(process.env.VERIFY, cfg.verify !== undefined ? cfg.verify : true);

  // Handle multi-target: TARGET=all or comma-separated list
  const targets = envTarget.toLowerCase() === 'all'
      ? Object.keys(ADAPTER_MAP)
      : envTarget.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  const baseCases = Array.isArray(cfg.cases) ? cfg.cases : [];
  if (baseCases.length === 0) {
    console.error('No cases found. Provide a cases file with a non-empty "cases" array.');
    process.exit(2);
  }

  const load = cfg.load || {};
  const defaultConcurrency = asInt(args.concurrency, load.concurrency ?? 8);
  const defaultDuration    = asInt(args.duration,    load.durationSec ?? 20);
  const warmupSec          = asInt(args.warmup,      load.warmupSec ?? 0);
  const ramp               = Array.isArray(load.ramp) ? load.ramp : null;

  // Open NDJSON stream if requested
  const datasetStream = datasetPath ? fss.createWriteStream(datasetPath, { flags: 'a' }) : null;

  const allResults = [];

  for (const target of targets) {
    console.log(`\n=== TARGET: ${target} ===`);
    const adapter = await loadAdapter(target);
    await adapter.initAdapter();
    await adapter.ensureSchema();
    await applySetup(adapter, cfg.setup);

    // Warmup
    if (warmupSec > 0) {
      console.log(`Warmup for ${warmupSec}s @ concurrency=${defaultConcurrency} ...`);
      await runPhase({ name: `warmup-${target}`, adapter, cases: baseCases, concurrency: defaultConcurrency, durationSec: warmupSec, verify: false, datasetStream: null, target });
    }

    if (ramp && ramp.length > 0) {
      for (let i = 0; i < ramp.length; i++) {
        const { concurrency = defaultConcurrency, durationSec = defaultDuration } = ramp[i] || {};
        const res = await runPhase({
          name: `ramp-${i+1}-${target}`,
          adapter,
          cases: baseCases,
          concurrency,
          durationSec,
          verify,
          datasetStream,
          target
        });
        allResults.push({ target, ...res });
        console.log(JSON.stringify(res, null, 2));
      }
    } else {
      const res = await runPhase({
        name: `steady-${target}`,
        adapter,
        cases: baseCases,
        concurrency: defaultConcurrency,
        durationSec: defaultDuration,
        verify,
        datasetStream,
        target
      });
      allResults.push({ target, ...res });
      console.log(JSON.stringify(res, null, 2));
    }
  }

  const out = {
    generatedAt: new Date().toISOString(),
    targets,
    results: allResults,
  };
  if (outPath) {
    await fs.writeFile(outPath, JSON.stringify(out, null, 2), 'utf8');
    console.log(`\nWrote summary to ${outPath}`);
  }

  if (datasetStream) {
    try { datasetStream.end(); } catch {}
    console.log(`Wrote NDJSON dataset to ${datasetPath}`);
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
