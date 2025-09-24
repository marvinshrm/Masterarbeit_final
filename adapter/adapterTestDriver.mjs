// Clean test driver for comparing SpiceDB, Permify, and OpenFGA
// Usage:
//   TARGET=spicedb node adapterTestDriver.mjs
//   TARGET=permify  node adapterTestDriver.mjs
//   TARGET=openfga  node adapterTestDriver.mjs
//
// The adapters must all expose the same interface:
//   - initAdapter()
//   - ensureSchema(schemaString?)
//   - createReference(type, id)
//   - createRelationship(resource, relation, subject)
//   - checkPermission(permission, resource, subject)
//   - deleteRelationshipsForResource(type, id)  // best-effort



const TARGET = (process.env.TARGET || 'spicedb').toLowerCase();

const ADAPTER_MAP = {
  spicedb: './spicedb.adapter.mjs',
  permify: './permify.adapter.mjs',
  openfga: './openfga.adapter.mjs',
};

if (!ADAPTER_MAP[TARGET]) {
  console.error(`Unknown TARGET=${TARGET}. Use one of: spicedb | permify | openfga`);
  process.exit(1);
}

const {
  initAdapter,
  ensureSchema,
  createReference,
  createRelationship,
  checkPermission,
  deleteRelationshipsForResource,
  getAssignedRelationsForUser,
  getPermissionsForUser
} = await import(ADAPTER_MAP[TARGET]);


// ---- Scenario ----
await initAdapter();
await ensureSchema(); // use adapter default model/schema

const system = createReference('system', 'sys-001');
const writer = createReference('user',   'writer_user');
const reader = createReference('user',   'readonly_user');
const noperm = createReference('user',   'noperms_user');

try { await deleteRelationshipsForResource('system', 'sys-001'); } catch {}

await createRelationship(system, 'writer', writer);
await createRelationship(system, 'reader', reader);

async function expect(label, fn, expected) {
  const actual = await fn();
  const ok = actual === expected ? '✅' : '❌';
  console.log(`${ok} ${label}: ${actual} (expected ${expected})`);
  if (actual !== expected) process.exitCode = 1;
}

const perms = await getPermissionsForUser('user:writer_user', { resourceType: 'system' });
const perms2 = await getPermissionsForUser('user:readonly_user', { resourceType: 'system' });
const perms3 = await getPermissionsForUser('user:noperms_user', { resourceType: 'system' });


//const perms = await getPermissionsForUser('user:writer_user', { resourceType: 'system' });

//const perms = await getAssignedRelationsForUser(writer);
console.log('Permission list_');
console.log(perms);
console.log(perms2);
console.log(perms3);


console.log(`\n🔎 Scenario checks (${TARGET})`);
await expect('writer_user can_write system:sys-001', () => checkPermission('can_write', system, writer), true);
await expect('writer_user can_read  system:sys-001', () => checkPermission('can_read',  system, writer), true);
await expect('readonly_user can_write system:sys-001', () => checkPermission('can_write', system, reader), false);
await expect('readonly_user can_read  system:sys-001', () => checkPermission('can_read',  system, reader), true);
await expect('noperms_user  can_read  system:sys-001', () => checkPermission('can_read',  system, noperm), false);

console.log('\n🎉 Scenario complete');
