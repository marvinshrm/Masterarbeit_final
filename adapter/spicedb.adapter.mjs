// Clean SpiceDB adapter using @authzed/authzed-node (v1)
import { v1 } from '@authzed/authzed-node';

const TOKEN    = process.env.SPICEDB_TOKEN    || 'averysecretpresharedkey';
const ENDPOINT = process.env.SPICEDB_ENDPOINT || '127.0.0.1:50051';
const SECURITY = v1.ClientSecurity.INSECURE_PLAINTEXT_CREDENTIALS;

let defaultClient = null;

export async function initAdapter() {
  const { promises: client } = v1.NewClient(TOKEN, ENDPOINT, SECURITY);
  defaultClient = client;
  return { client };
}

export const DEFAULT_SCHEMA = `
definition user {}

definition full_admin {}

definition kunde {
  relation kunden_auditor: user
  relation kunden_admin: user
  permission can_read = kunden_admin
}

definition system {
  relation eigentuemerorganisation_fuer_system: eigentuemerorganisation#member
  relation system_tsys: user
  relation system_fsys: user
  relation system_kunde: kunde
  relation reader: user
  relation writer: user
  permission can_write = system_tsys + writer
  permission can_read = writer + reader + system_fsys + system_kunde->kunden_auditor + can_write
}

definition eigentuemerorganisation {
  relation kunde: kunde
  relation system: system
  relation member: user
  permission can_read = kunde->kunden_auditor
}
`.trim();;

/*export const DEFAULT_SCHEMA = `
definition user {}

definition kunde {
  relation kunden_auditor: user
  relation kunden_admin: user
  permission can_read = kunden_admin
}

definition system {
  relation system_tsys: user
  relation system_fsys: user
  relation system_kunde: kunde
  relation reader: user
  relation writer: user
  permission can_write = system_tsys + writer
  permission can_read  = writer + reader + system_fsys + system_kunde->kunden_auditor + can_write
}
`.trim();*/

export async function ensureSchema(schemaString = DEFAULT_SCHEMA, client = defaultClient) {
  if (!client) throw new Error('ensureSchema: call initAdapter() first.');
  const resp = await client.writeSchema(v1.WriteSchemaRequest.create({ schema: schemaString }));
  return resp.writtenAt;
}

function parseRefString(ref) {
  const [ti, rel] = ref.split('#', 2);
  const [objectType, objectId] = ti.split(':', 2);
  return { objectType, objectId, relation: rel };
}
function toObjectReference(resource) {
  if (typeof resource === 'string') {
    const { objectType, objectId } = parseRefString(resource);
    return v1.ObjectReference.create({ objectType, objectId });
  }
  if (resource.objectType && resource.objectId) {
    return v1.ObjectReference.create(resource);
  }
  throw new Error('Unsupported resource format');
}
function toSubjectReference(subject) {
  if (typeof subject === 'string') {
    const { objectType, objectId, relation } = parseRefString(subject);
    return v1.SubjectReference.create({
      object: v1.ObjectReference.create({ objectType, objectId }),
      optionalRelation: relation || undefined,
    });
  }
  if (subject.objectType && subject.objectId) {
    return v1.SubjectReference.create({ object: v1.ObjectReference.create(subject) });
  }
  throw new Error('Unsupported subject format');
}

export function createReference(objectType, objectId) {
  return v1.ObjectReference.create({ objectType, objectId });
}

export async function createRelationship(resource, relation, subject, client = defaultClient) {
  if (!client) throw new Error('createRelationship: call initAdapter() first.');
  const resObj = toObjectReference(resource);
  const subRef = toSubjectReference(subject);
  const req = v1.WriteRelationshipsRequest.create({
    updates: [
      v1.RelationshipUpdate.create({
        operation: v1.RelationshipUpdate_Operation.TOUCH,
        relationship: v1.Relationship.create({ resource: resObj, relation, subject: subRef }),
      }),
    ],
  });
  await client.writeRelationships(req);
  return true;
}

export async function checkPermission(permission, resource, subject, client = defaultClient) {
  if (!client) throw new Error('checkPermission: call initAdapter() first.');
  const resObj = toObjectReference(resource);
  const subRef = toSubjectReference(subject);
  const resp = await client.checkPermission(
      v1.CheckPermissionRequest.create({
        resource: resObj,
        permission,
        subject: subRef,
        consistency: v1.Consistency.create({ requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true } }),
      }),
  );
  return resp.permissionship === v1.CheckPermissionResponse_Permissionship.HAS_PERMISSION;
}


export async function listSystemsForUser(subject, permission = 'can_read', client = defaultClient) {
  if (!client) throw new Error('listSystemsForUser: call initAdapter() first.');
  // subject can be "user:alice" or {objectType:'user', objectId:'alice'}
  const subRef = toSubjectReference(subject);
  const req = v1.LookupResourcesRequest.create({
    resourceObjectType: 'system',
    permission,
    subject: subRef,
    consistency: v1.Consistency.create({
      requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true }
    }),
  });
  // lookupResources returns a stream; promises API resolves to an array of responses
  const results = await client.lookupResources(req);
  // Each response has resourceObjectId
  return results.map(r => `system:${r.resourceObjectId}`);
}
export async function deleteRelationshipsForResource(resourceType, resourceId, client = defaultClient) {
  if (!client) throw new Error('deleteRelationshipsForResource: call initAdapter() first.');
  const filter = v1.RelationshipFilter.create({ resourceType, optionalResourceId: resourceId });
  await client.deleteRelationships(v1.DeleteRelationshipsRequest.create({ relationshipFilter: filter }));
  return true;
}
// spicedb.adapter.mjs
export async function getAssignedRelationsForUser(subject, client = defaultClient) {
  if (!client) throw new Error('getAssignedRelationsForUser: call initAdapter() first.');

  // "user:alice"  -> { type:"user", id:"alice" }
  // {objectType:"user", objectId:"alice"} bleibt kompatibel
  const toTypeId = (s) => {
    if (typeof s === 'string') {
      const [ti, rel] = s.split('#', 2);
      const [type, id] = ti.split(':', 2);
      return { type, id, rel };
    }
    return {
      type: s.objectType || s.type,
      id: s.objectId || s.id,
      rel: s.relation,
    };
  };
  const subj = toTypeId(subject);

  const subjectFilter = v1.SubjectFilter.create({
    subjectObjectType: subj.type,          // e.g. "user"
    optionalSubjectId: subj.id,            // e.g. "writer_user"
    optionalRelation: subj.rel || undefined,
  });

  const req = v1.ReadRelationshipsRequest.create({
    relationshipFilter: v1.RelationshipFilter.create({
      optionalSubjectFilter: subjectFilter,
    }),
    consistency: v1.Consistency.create({
      requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true },
    }),
  });

  // readRelationships ist ein Server-Stream
  const results = [];
  const stream = await client.readRelationships(req);
  for await (const item of stream) {
    const rel = item.relationship;
    results.push({
      object: `${rel.resource.objectType}:${rel.resource.objectId}`,
      relation: rel.relation,
    });
  }
  return results;
}
export async function getPermissionsForUser(subject, {
  resourceType = 'system',             // z.B. 'document' oder 'system'
  permissions = ['can_write','can_read'],// Reihenfolge = Priorität
  client = defaultClient
} = {}) {
  if (!client) throw new Error('getPermissionsForUser: initAdapter() zuerst aufrufen.');
  const subRef = toSubjectReference(subject);

  const strongestFor = new Map();

  for (const perm of permissions) {
    const req = v1.LookupResourcesRequest.create({
      resourceObjectType: resourceType,
      permission: perm,
      subject: subRef,
      consistency: v1.Consistency.create({
        requirement: { oneofKind: 'fullyConsistent', fullyConsistent: true }
      }),
    });
    // promises-API liefert ein Array von Items mit resourceObjectId
    const results = await client.lookupResources(req);
    for (const r of results) {
      const object = `${resourceType}:${r.resourceObjectId}`;
      if (!strongestFor.has(object)) strongestFor.set(object, perm);
    }
  }
  return Array.from(strongestFor, ([object, permission]) => ({ object, permission }));
}


/*
export async function getAssignedRelationsForUser(subject, client = defaultClient) {
  if (!client) throw new Error('getAssignedRelationsForUser: call initAdapter() first.');
  const subRef = toSubjectReference(subject);

  // Filter NUR nach Subject; liest alle Relationships quer über Typen
  const filter = v1.RelationshipFilter.create({
    optionalSubjectFilter: v1.SubjectFilter.create({
      subjectObjectType: subRef.object.objectType,
      optionalSubjectId: subRef.object.objectId,
      optionalRelation: subRef.optionalRelation || undefined,
    }),
  });

  const req = v1.ReadRelationshipsRequest.create({ relationshipFilter: filter });
  const results = [];

  // readRelationships liefert einen Stream; über async iterator einsammeln
  const stream = await client.readRelationships(req);
  for await (const item of stream) {
    const rel = item.relationship;
    results.push({
      object: `${rel.resource.objectType}:${rel.resource.objectId}`,
      relation: rel.relation,
    });
  }
  return results;
}
*/
