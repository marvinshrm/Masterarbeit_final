// OpenFGA adapter (auto-store + model.json): reads model from ./models/model.json
// and configures the client with authorizationModelId once written.
import { OpenFgaClient /*, CredentialsMethod */ } from '@openfga/sdk';
import { promises as fs } from 'node:fs';
import path from 'node:path';

let fga = null;
let storeId = null;
let modelId = null;

const API_URL = process.env.OPENFGA_API || 'http://localhost:8080';
const DEFAULT_MODEL_FILE =
    process.env.OPENFGA_MODEL_FILE || path.join(process.cwd(), 'models', 'model.json');

// If provided, we’ll use it instead of creating a new store.
const ENV_STORE_ID = process.env.OPENFGA_STORE_ID || '';

// Optionally let you name the store we auto-create
const ENV_STORE_NAME = process.env.OPENFGA_STORE_NAME || 'Auto-created Store';

// Allow overriding the model id (skip writing the model if present)
const ENV_MODEL_ID = process.env.OPENFGA_MODEL_ID || '';

/** Read an OpenFGA authorization model from JSON. The API accepts JSON only. */
async function readModelFromFile(filePath) {
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

/** Initialize the adapter. If no store id is configured, create a new store. */
export async function initAdapter() {
  // Create a transient client without a store id – required to call CreateStore/ListStores.
  // (Store-bound operations will be done with the store-bound client we build below.)
  const baseClient = new OpenFgaClient({
    apiUrl: API_URL,
    // credentials: { method: CredentialsMethod.ApiToken, config: { token: process.env.OPENFGA_API_TOKEN } }
  });

  if (ENV_STORE_ID) {
    storeId = ENV_STORE_ID;
  } else {
    const { id } = await baseClient.createStore({ name: ENV_STORE_NAME });
    storeId = id;
  }

  // Build the main client bound to the store. If a model id is provided, set it as default.
  const clientConfig = { apiUrl: API_URL, storeId };
  if (ENV_MODEL_ID) clientConfig.authorizationModelId = ENV_MODEL_ID;
  fga = new OpenFgaClient(clientConfig);

  modelId = ENV_MODEL_ID || null;

  return { fga, storeId, modelId };
}

/** Ensure a schema/model exists in the store. Returns the authorization model id. */
export async function ensureSchema(modelPath = DEFAULT_MODEL_FILE) {
  if (!fga || !storeId) await initAdapter();

  // If model id is explicitly provided, use it as-is.
  if (ENV_MODEL_ID) {
    modelId = ENV_MODEL_ID;
    return modelId;
  }

  // Read JSON model and write it to the store; keep the returned id and
  // reinitialize client so it always uses this authorizationModelId by default.
  const model = await readModelFromFile(modelPath);
  const { authorization_model_id } = await fga.writeAuthorizationModel(model);
  modelId = authorization_model_id;

  // Rebuild fga with authorizationModelId so subsequent calls always use it.
  fga = new OpenFgaClient({ apiUrl: API_URL, storeId, authorizationModelId: modelId });

  return modelId;
}

export function createReference(objectType, objectId) {
  return `${objectType}:${objectId}`;
}

export async function createRelationship(resource, relation, subject) {
  if (!fga) throw new Error('createRelationship: call initAdapter() first.');
  const object =
      typeof resource === 'string'
          ? resource
          : `${resource.type || resource.objectType}:${resource.id || resource.objectId}`;
  const user =
      typeof subject === 'string'
          ? subject
          : `${subject.type || subject.objectType}:${subject.id || subject.objectId}`;

  // fga already has authorizationModelId set; this is just in case you still want to override.
  const options = modelId ? { authorizationModelId: modelId } : undefined;

  await fga.write({ writes: [{ user, relation, object }] }, options);
  return true;
}

export async function checkPermission(permission, resource, subject) {
  if (!fga) throw new Error('checkPermission: call initAdapter() first.');
  const object =
      typeof resource === 'string'
          ? resource
          : `${resource.type || resource.objectType}:${resource.id || resource.objectId}`;
  const user =
      typeof subject === 'string'
          ? subject
          : `${subject.type || subject.objectType}:${subject.id || subject.objectId}`;

  const options = modelId ? { authorizationModelId: modelId } : undefined;
  const { allowed } = await fga.check({ user, relation: permission, object }, options);
  return allowed;
}


export async function listSystemsForUser(subject, permission = 'can_read') {
  if (!fga) throw new Error('listSystemsForUser: call initAdapter() first.');
  const user =
      typeof subject === 'string'
          ? subject
          : `${subject.type || subject.objectType}:${subject.id || subject.objectId}`;
  const options = modelId ? { authorizationModelId: modelId } : undefined;
  const resp = await fga.listObjects({ user, relation: permission, type: 'system' }, options);
  // resp.objects is an array of "system:sys-123" or "sys-123" depending on model version.
  // Normalize to "system:id".
  const objs = resp.objects || [];
  return objs.map(o => (o.includes(':') ? o : `system:${o}`));
}
// openfga.adapter.mjs
export async function deleteRelationshipsForResource(resourceType, resourceId) {
  if (!fga) throw new Error('deleteRelationshipsForResource: init first.');
  const object = `${resourceType}:${resourceId}`;
  const options = modelId ? { authorizationModelId: modelId } : undefined;

  // Page through all tuples for this object, then delete them.
  let cont = undefined, tuples = [];
  do {
    const resp = await fga.read({ object, pageToken: cont }, options);
    const items = resp?.tuples || resp?.authorization_tuples || [];
    tuples.push(...items.map(t => ({ user: t.user, relation: t.relation, object: t.object })));
    cont = resp?.continuation_token;
  } while (cont);

  if (tuples.length) await fga.write({ deletes: tuples }, options);
  return true;
}

// In openfga.adapter.mjs
export async function getPermissionsForUser(subject, {
  resourceType = 'document',              // e.g. 'system' or 'document'
  permissions  = ['can_write', 'can_read'] // priority: first wins
} = {}) {
  if (!fga) throw new Error('getPermissionsForUser: initAdapter() first.');

  // Accepts 'user:alice' or { type/objectType: 'user', id/objectId: 'alice' }
  const user =
      typeof subject === 'string'
          ? subject
          : `${subject.type || subject.objectType}:${subject.id || subject.objectId}`;

  // If your adapter stores the active auth model id, pass it through
  const options = modelId ? { authorizationModelId: modelId } : undefined;

  // strongest permission per object (priority based on order in `permissions`)
  const strongestFor = new Map();

  for (const perm of permissions) {
    // OpenFGA: effective access per permission via ListObjects
    // type = resource object type, relation = permission name, user = 'type:id'
    const resp = await fga.listObjects(
        { type: resourceType, relation: perm, user },
        options
    );

    // resp.objects can be array of ids or fully qualified refs depending on SDK
    const objs = resp?.objects || [];
    for (const o of objs) {
      const object = typeof o === 'string'
          ? (o.includes(':') ? o : `${resourceType}:${o}`)
          : (o.object || o); // be defensive if SDK returns {object:"type:id"}
      if (!strongestFor.has(object)) {
        strongestFor.set(object, perm);
      }
    }
  }

  return Array.from(strongestFor, ([object, permission]) => ({ object, permission }));
}

export async function getAssignedRelationsForUser(subject) {
  if (!fga) throw new Error('getAssignedRelationsForUser: call initAdapter() first.');
  const user =
      typeof subject === 'string'
          ? subject
          : `${subject.type || subject.objectType}:${subject.id || subject.objectId}`;

  const options = modelId ? { authorizationModelId: modelId } : undefined;

  const out = [];
  let cont = undefined;
  do {
    // Filtere den Read-Request direkt nach dem Benutzer, um alle seine Beziehungen zu erhalten.
    const resp = await fga.read({ user, pageToken: cont }, options);
    const items = resp?.tuples || [];
    for (const t of items) {
      out.push({ object: t.key.object, relation: t.key.relation });
    }
    cont = resp?.continuation_token;
  } while (cont);

  return out;
}

/*
export async function getAssignedRelationsForUser(subject) {
  if (!fga) throw new Error('getAssignedRelationsForUser: call initAdapter() first.');
  const user =
      typeof subject === 'string'
          ? subject
          : `${subject.type || subject.objectType}:${subject.id || subject.objectId}`;

  const options = modelId ? { authorizationModelId: modelId } : undefined;

  const out = [];
  let cont = undefined;
  do {
    // OpenFGA Read: per User filtern, paginiert
    const resp = await fga.read({ user, pageToken: cont }, options);
    const items = resp?.tuples || resp?.authorization_tuples || [];
    for (const t of items) out.push({ object: t.object, relation: t.relation });
    cont = resp?.continuation_token;
  } while (cont);

  return out;
}

*/

