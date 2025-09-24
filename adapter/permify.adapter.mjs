// Permify adapter (clean, JS only): init + schema + ops in one file.
import permify from "@permify/permify-node";
import { promises as fs } from "node:fs";
import { load as yamlLoad } from "js-yaml";

let client = null;
let tenantId = null;
let schemaVersion = null;

const endpoint = process.env.PERMIFY_GRPC || "localhost:3478";
const insecure = String(process.env.PERMIFY_INSECURE ?? "true") === "true";
const tenantIdEnv = process.env.PERMIFY_TENANT_ID || "test-tenant";
const SCHEMA_PATH = "./models/schema.yaml";

async function readSchemaFromYaml(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  const doc = yamlLoad(raw);
  if (typeof doc === "string") return doc.trim();
  if (doc && typeof doc.schema === "string") return doc.schema.trim();
  throw new Error("schema.yaml must contain `schema: |` with the Permify DSL.");
}

export async function initAdapter() {
  if (!tenantIdEnv) {
    throw new Error("Set PERMIFY_TENANT_ID for deterministic tests.");
  }
  client = permify.grpc.newClient({ endpoint, insecure });
  tenantId = tenantIdEnv || `tenant_${Math.floor(Math.random() * 100000)}`;

  const schema = await readSchemaFromYaml(SCHEMA_PATH);
  const { schemaVersion: sv } = await client.schema.write({ tenantId, schema });
  schemaVersion = sv;



  return { client, tenantId, schemaVersion };
}

// kept for compatibility with external callers
export async function ensureSchema(_schemaString = null) {
  if (!client) await initAdapter();
  return schemaVersion;
}

export function createReference(objectType, objectId) {
  return { type: objectType, id: objectId };
}

function normalizeRef(x) {
  if (typeof x === "string") {
    const [type, id] = x.split(":", 2);
    return { type, id };
  }
  return x;
}

export async function createRelationship(resource, relation, subject) {
  if (!client) throw new Error("createRelationship: call initAdapter() (Permify) first.");
  const entity = normalizeRef(resource);
  const subj = normalizeRef(subject);

  await client.data.write({
    tenantId,
    metadata: { schemaVersion },
    tuples: [{ entity, relation, subject: subj }],
  });

  return true;
}

export async function checkPermission(permission, resource, subject) {
  if (!client) throw new Error("checkPermission: call initAdapter() (Permify) first.");
  const subj = normalizeRef(subject);
  const ent = normalizeRef(resource);

  const res = await client.permission.check({
    tenantId,
    metadata: { schemaVersion, depth: 20 },
    entity: ent,
    permission,
    subject: subj,
  });
  return res?.can === 1;
}


export async function listSystemsForUser(subject, permission = 'can_read') {
  if (!client) throw new Error("listSystemsForUser: call initAdapter() (Permify) first.");
  const subj = normalizeRef(subject);
  const res = await client.permission.lookupEntity({
    tenantId,
    metadata: { schemaVersion, depth: 50 },
    entityType: 'system',
    permission,
    subject: subj,
    pageSize: 1000,          // single page for test purposes
    continuousToken: '',     // no paging
  });
  // API returns { entity_ids: ["sys-001", ...] }
  const ids = res?.entityIds || res?.entity_ids || [];
  return ids.map(id => `system:${id}`);
}
export async function deleteRelationshipsForResource(resourceType, resourceId) {
  if (!client) throw new Error("deleteRelationshipsForResource: call initAdapter() (Permify) first.");
  try {
    await client.data.delete({
      tenantId,
      filter: { entity: { type: resourceType, id: resourceId } },
    });
    return true;
  } catch {
    return false;
  }
}

// In permify.adapter.mjs
export async function getPermissionsForUser(subject, {
  resourceType = 'system',               // e.g. 'system' or 'document'
  permissions  = ['can_write', 'can_read'] // priority: first wins
} = {}) {
  if (!client) throw new Error('getPermissionsForUser: call initAdapter() (Permify) first.');

  // Accepts 'user:alice' or { type: 'user', id: 'alice' }
  const subj = normalizeRef(subject);

  // strongest permission per object (priority based on order in `permissions`)
  const strongestFor = new Map();

  for (const perm of permissions) {
    const res = await client.permission.lookupEntity({
      tenantId,
      metadata: { schemaVersion, depth: 50 },
      entityType: resourceType,
      permission: perm,
      subject: subj,
      pageSize: 1000,
      continuousToken: '',
    });

    // API may return either camelCase or snake_case depending on client version
    const ids = res?.entityIds || res?.entity_ids || [];
    for (const id of ids) {
      const object = `${resourceType}:${id}`;
      if (!strongestFor.has(object)) {
        strongestFor.set(object, perm);
      }
    }
  }

  return Array.from(strongestFor, ([object, permission]) => ({ object, permission }));
}


export async function getAssignedRelationsForUser(subject) {
  if (!client) throw new Error("getAssignedRelationsForUser: call initAdapter() (Permify) first.");
  const subj = (typeof subject === 'string')
      ? (() => { const [type, id] = subject.split(':', 2); return { type, id }; })()
      : { type: subject.type, id: subject.id };

  const res = await client.data.readRelationships({
    tenantId,
    metadata: { schemaVersion },
    filter: {
      // we filter only by subject to get "assigned" relations across types
      subject: { type: subj.type, ids: [subj.id] }, // note: ids[] is expected by API
    },
    pageSize: 1000,
    continuousToken: '',
  });

  const tuples = res?.tuples || [];
  return tuples.map(t => ({
    object: `${t.entity?.type}:${t.entity?.id}`,
    relation: t.relation,
  }));
}

/*
export async function getAssignedRelationsForUser(subject) {
  if (!client) throw new Error("getAssignedRelationsForUser: call initAdapter() (Permify) first.");
  const subj = normalizeRef(subject);

  // Direkt die Datenebene lesen: nach Subject filtern, paginiert falls nötig
  const res = await client.data.read({
    tenantId,
    metadata: { schemaVersion },
    filter: { subject: subj },
    pageSize: 1000,
    continuousToken: '',
  });

  const tuples = res?.tuples || res?.data?.tuples || [];
  return tuples.map(t => ({
    object: `${t.entity?.type}:${t.entity?.id}`,
    relation: t.relation,
  }));
}

*/
