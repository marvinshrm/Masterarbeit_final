// getperms.benchmark.mjs
// Benchmark & logger for getPermissionsForUser across adapters.
// - Creates test systems and users
// - Assigns relationships (user1 has >= N systems)
// - Calls getPermissionsForUser and logs human-readable answers
// - Measures latency for user1 listing
// - Emits NDJSON (--dataset) and/or CSV (--csv) and a JSON summary (--out)
//
// Usage examples:
//   $env:TARGET='spicedb'; node .\getperms.benchmark.mjs --systems 40 --user1 20 --resourceType system --dataset .\results\percall.ndjson --csv .\results\percall.csv --out .\results\summary.json
//   $env:TARGET='openfga';  node .\getperms.benchmark.mjs --systems 30 --user1 25 --permissions can_write,can_read --dataset .\results\openfga.ndjson
//   $env:TARGET='permify';  node .\getperms.benchmark.mjs --csv .\results\permify.csv
//
// Defaults: systems=30, user1=20, resourceType=system, permissions=can_write,can_read

import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const ADAPTER_MAP = {
    spicedb: './spicedb.adapter.mjs',
    permify: './permify.adapter.mjs',
    openfga: './openfga.adapter.mjs',
};

function parseArgs(argv) {
    const out = {};
    for (let i = 2; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('--')) {
            const [k, vRaw] = a.split('=', 2);
            const key = k.slice(2);
            const val = vRaw !== undefined ? vRaw : (argv[i+1] && !argv[i+1].startsWith('--') ? argv[++i] : 'true');
            out[key] = val;
        }
    }
    return out;
}

function asInt(v, def) {
    if (v === undefined || v === null) return def;
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : def;
}

function pad(n, w = 3) {
    return String(n).padStart(w, '0');
}

async function loadAdapter(target) {
    const t = (target || 'spicedb').toLowerCase();
    const modPath = ADAPTER_MAP[t];
    if (!modPath) throw new Error(`Unknown TARGET=${target}. Use one of: ${Object.keys(ADAPTER_MAP).join(' | ')}`);
    const mod = await import(modPath);
    const {
        initAdapter,
        ensureSchema,
        createReference,
        createRelationship,
        getPermissionsForUser,
        deleteRelationshipsForResource,
    } = mod;
    if (!initAdapter || !ensureSchema || !createReference || !createRelationship || !getPermissionsForUser) {
        throw new Error('Adapter missing required functions.');
    }
    return {
        initAdapter,
        ensureSchema,
        createReference,
        createRelationship,
        getPermissionsForUser,
        deleteRelationshipsForResource: deleteRelationshipsForResource || (async () => {}),
    };
}

function normalizeRef(x) {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object') {
        const t = x.type || x.objectType;
        const id = x.id || x.objectId;
        if (t && id) return `${t}:${id}`;
    }
    throw new Error('Unsupported reference: ' + JSON.stringify(x));
}

async function ensureParentDir(filePath) {
    if (!filePath) return;
    const dir = path.dirname(path.resolve(filePath));
    await fsp.mkdir(dir, { recursive: true }).catch(() => {});
}

function csvEscape(s) {
    const str = String(s ?? '');
    return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

async function main() {
    const args = parseArgs(process.argv);
    const target = (process.env.TARGET || 'spicedb').toLowerCase();

    // Ensure at least 20 systems for user1
    const systemsCount = asInt(args.systems, 30);
    const user1Count   = Math.max(20, asInt(args.user1, 20));

    const resourceType = args.resourceType || 'system';
    const permissions  = String(args.permissions || 'can_write,can_read')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    const datasetPath = args.dataset || ''; // NDJSON
    const csvPath     = args.csv || '';
    const outPath     = args.out || '';     // JSON summary

    await ensureParentDir(datasetPath);
    await ensureParentDir(csvPath);
    await ensureParentDir(outPath);

    // CSV header
    if (csvPath && !fs.existsSync(csvPath)) {
        fs.writeFileSync(
            csvPath,
            'ts,target,resourceType,subject,latency_ms,total_count,object,permission\n',
            { encoding: 'utf8' }
        );
    }

    const datasetStream = datasetPath ? fs.createWriteStream(datasetPath, { flags: 'a' }) : null;

    console.log(
        `TARGET=${target} systems=${systemsCount} user1Systems=${user1Count} resourceType=${resourceType} permissions=${permissions.join('>')}`
    );

    const adapter = await loadAdapter(target);
    await adapter.initAdapter();
    await adapter.ensureSchema();

    // Build systems
    const systems = Array.from({ length: systemsCount }, (_, i) => {
        const id = `sys-${pad(i + 1)}`;
        return adapter.createReference(resourceType, id);
    });

    // Users
    const user1 = adapter.createReference('user', 'bench_user1'); // must have >=20 systems
    const user2 = adapter.createReference('user', 'bench_user2');
    const user3 = adapter.createReference('user', 'bench_user3');
    const user4 = adapter.createReference('user', 'bench_user4');

    // Cleanup (best effort)
    for (const s of systems) {
        const refStr = normalizeRef(s);
        const [type, id] = refStr.split(':', 2);
        try { await adapter.deleteRelationshipsForResource(type, id); } catch {}
    }

    // Create relationships
    // - user1: alternating writer/reader on first `user1Count` systems
    for (let i = 0; i < user1Count; i++) {
        const relation = i % 2 === 0 ? 'writer' : 'reader';
        await adapter.createRelationship(systems[i], relation, user1);
    }
    // - user2: a handful writers
    for (let i = user1Count; i < Math.min(user1Count + 5, systems.length); i++) {
        await adapter.createRelationship(systems[i], 'writer', user2);
    }
    // - user3: a handful readers
    for (let i = user1Count + 5; i < Math.min(user1Count + 10, systems.length); i++) {
        await adapter.createRelationship(systems[i], 'reader', user3);
    }
    // - user4: no permissions (control)

    // Helper to pretty print results
    const fmt = (arr) =>
        '[' +
        arr
            .map(({ object, permission }) => {
                const obj = String(object);
                const short = obj.startsWith(resourceType + ':') ? obj.slice(resourceType.length + 1) : obj;
                return `${resourceType}:${short}:${permission}`;
            })
            .join(', ') +
        ']';

    // Function to log NDJSON and CSV per call
    function logPerCall({ subject, latencyMs, results }) {
        const ts = new Date().toISOString();
        const total = Array.isArray(results) ? results.length : 0;

        if (datasetStream) {
            datasetStream.write(
                JSON.stringify({
                    ts,
                    target,
                    resourceType,
                    subject,
                    permissions,
                    latencyMs,
                    total,
                    results,
                }) + '\n'
            );
        }

        if (csvPath) {
            // One summary row (with total), plus one row per result (object+permission)
            const base = `${csvEscape(ts)},${csvEscape(target)},${csvEscape(resourceType)},${csvEscape(subject)},${csvEscape(latencyMs)},${csvEscape(total)}`;
            if (total === 0) {
                fs.appendFileSync(csvPath, `${base},,\n`, { encoding: 'utf8' });
            } else {
                for (const { object, permission } of results) {
                    fs.appendFileSync(
                        csvPath,
                        `${base},${csvEscape(object)},${csvEscape(permission)}\n`,
                        { encoding: 'utf8' }
                    );
                }
            }
        }
    }

    // Measure + log each user
    const subjects = [
        { ref: user1, label: 'bench_user1' },
        { ref: user2, label: 'bench_user2' },
        { ref: user3, label: 'bench_user3' },
        { ref: user4, label: 'bench_user4' },
    ];

    const answers = {};
    const metrics = {};

    for (const { ref, label } of subjects) {
        const t0 = performance.now();
        const list = await adapter.getPermissionsForUser(ref, { resourceType, permissions });
        const t1 = performance.now();
        const latency = +(t1 - t0).toFixed(2);

        answers[label] = list;
        metrics[label] = { latencyMs: latency, count: Array.isArray(list) ? list.length : 0 };

        console.log(`${label}: ${fmt(list)}`);
        logPerCall({ subject: label, latencyMs: latency, results: list });
    }

    console.log(`\nMetrics:`);
    for (const [k, v] of Object.entries(metrics)) {
        console.log(`  ${k}: count=${v.count} time=${v.latencyMs} ms`);
    }

    // Sanity for user1
    if (metrics.bench_user1.count < Math.min(user1Count, systems.length)) {
        console.warn('WARN: user1 returned fewer entries than relationships created. Check schema/permissions/relations.');
    }

    // JSON summary
    if (outPath) {
        const summary = {
            generatedAt: new Date().toISOString(),
            target,
            resourceType,
            permissions,
            systemsCount,
            user1CountTarget: user1Count,
            metrics,
        };
        await fsp.writeFile(outPath, JSON.stringify(summary, null, 2), 'utf8');
        console.log(`\nWrote JSON summary to ${outPath}`);
    }

    if (datasetStream) {
        try { datasetStream.end(); } catch {}
        console.log(`Wrote NDJSON dataset to ${datasetPath}`);
    }

    console.log('\nDone.');
}

main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
});
