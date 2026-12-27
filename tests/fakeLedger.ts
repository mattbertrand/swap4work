// In-memory stand-in for the Base44 entity API, for isolated tests only.
//
// It implements exactly the operations the email ledger uses — filter,
// updateMany, create, update — with one crucial property: updateMany matches and
// applies in a single synchronous pass, so it behaves like a single conditional
// write. Two workers therefore cannot both match the same row.
//
// It never touches a database and never reaches a provider.

export type Row = Record<string, any>;

function matches(row: Row, query: Row) {
  for (const [key, cond] of Object.entries(query)) {
    if (key === '$or') {
      if (!(cond as Row[]).some((sub) => matches(row, sub))) return false;
      continue;
    }
    const value = row[key];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const c = cond as Row;
      if ('$lt' in c) { if (!(value != null && value < c.$lt)) return false; continue; }
      if ('$gt' in c) { if (!(value != null && value > c.$gt)) return false; continue; }
      if ('$ne' in c) { if (value === c.$ne) return false; continue; }
      if ('$exists' in c) {
        const has = value !== undefined;
        if (has !== c.$exists) return false;
        continue;
      }
      if ('$in' in c) { if (!(c.$in as any[]).includes(value)) return false; continue; }
      if (JSON.stringify(value) !== JSON.stringify(cond)) return false;
      continue;
    }
    if (cond === null || cond === undefined) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
}

function applyUpdate(row: Row, update: Row) {
  if (update.$set) for (const [k, v] of Object.entries(update.$set)) row[k] = v;
  if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) row[k] = (Number(row[k]) || 0) + Number(v);
  if (update.$unset) for (const k of Object.keys(update.$unset)) delete row[k];
  if (update.$addToSet) for (const [k, v] of Object.entries(update.$addToSet)) {
    const list = Array.isArray(row[k]) ? [...row[k]] : [];
    if (!list.includes(v)) list.push(v);
    row[k] = list;
  }
}

export function fakeDb() {
  const collections = new Map<string, Row[]>();
  const hooks: { beforeUpdateMany?: (name: string, query: Row, update: Row, api: any) => void } = {};
  let seq = 0;

  const coll = (name: string) => {
    if (!collections.has(name)) collections.set(name, []);
    return collections.get(name)!;
  };

  const api: any = {
    hooks,
    rows: coll,
    seed(name: string, data: Row) {
      const row = { id: `seed-${++seq}`, created_date: new Date().toISOString(), ...data };
      coll(name).push(row);
      return row;
    },
    entity(name: string) {
      return {
        async filter(query: Row = {}, options?: any) {
          const rows = coll(name).filter((r) => matches(r, query)).map((r) => ({ ...r }));
          return options ? { items: rows, has_more: false, next_cursor: null } : rows;
        },
        async updateMany(query: Row, update: Row) {
          if (hooks.beforeUpdateMany) hooks.beforeUpdateMany(name, query, update, api);
          let updated = 0;
          for (const row of coll(name)) {
            if (matches(row, query)) {
              applyUpdate(row, update);
              updated += 1;
            }
          }
          return { updated };
        },
        async update(id: string, data: Row) {
          const row = coll(name).find((r) => r.id === id);
          if (!row) throw new Error(`row not found: ${id}`);
          Object.assign(row, data);
          return { ...row };
        },
        async create(data: Row) {
          const row = { id: `row-${++seq}`, created_date: new Date().toISOString(), ...data };
          coll(name).push(row);
          return { ...row };
        },
        async delete(id: string) {
          const index = coll(name).findIndex((r) => r.id === id);
          if (index < 0) throw new Error(`row not found: ${id}`);
          coll(name).splice(index, 1);
          return { deleted: true };
        },
      };
    },
  };

  // Same shape the shared helpers expect: an entities container.
  api.entities = {
    EmailDelivery: api.entity('EmailDelivery'),
    User: api.entity('User'),
    ModerationStatus: api.entity('ModerationStatus'),
    BlockedUser: api.entity('BlockedUser'),
  };

  return api;
}

// A base44-shaped client whose provider is a supplied mock. Every call is
// recorded, so a test can prove the provider was never invoked.
export function fakeBase44(
  db: any,
  sendEmail?: (args: any) => Promise<any>,
  extraEntities: string[] = []
) {
  const calls: any[] = [];
  const entities: Record<string, any> = {
    EmailDelivery: db.entity('EmailDelivery'),
    User: db.entity('User'),
    ModerationStatus: db.entity('ModerationStatus'),
    BlockedUser: db.entity('BlockedUser'),
  };
  for (const name of extraEntities) entities[name] = db.entity(name);
  const base44 = {
    asServiceRole: {
      entities,
      integrations: {
        Core: {
          SendEmail: async (args: any) => {
            calls.push(args);
            if (sendEmail) return sendEmail(args);
            return { success: true };
          },
        },
      },
    },
  };
  return { base44, calls };
}

export function minutesFromNow(minutes: number) {
  return new Date(Date.now() + minutes * 60 * 1000).toISOString();
}