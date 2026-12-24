type TableName =
  | "drafts"
  | "draftPlayers"
  | "draftBans"
  | "draftFights"
  | "draftGuildSettings"
  | "knownPlayers";

class MockDb {
  private tables: Record<TableName, any[]>;
  private idCounter = 0;

  constructor(seed?: Partial<Record<TableName, any[]>>) {
    this.tables = {
      drafts: seed?.drafts ? [...seed.drafts] : [],
      draftPlayers: seed?.draftPlayers ? [...seed.draftPlayers] : [],
      draftBans: seed?.draftBans ? [...seed.draftBans] : [],
      draftFights: seed?.draftFights ? [...seed.draftFights] : [],
      draftGuildSettings: seed?.draftGuildSettings ? [...seed.draftGuildSettings] : [],
      knownPlayers: seed?.knownPlayers ? [...seed.knownPlayers] : [],
    };
  }

  query(table: TableName) {
    const rows = this.tables[table];
    return {
      withSearchIndex: (
        _index: string,
        builder: (q: {
          search: (field: string, term: string) => any;
          eq: (field: string, value: any) => any;
        }) => any
      ) => {
        let searchField = "";
        let searchTerm = "";
        const eqConditions: Array<{ field: string; value: any }> = [];
        const chain = {
          search(field: string, term: string) {
            searchField = field;
            searchTerm = term;
            return chain;
          },
          eq(field: string, value: any) {
            eqConditions.push({ field, value });
            return chain;
          },
        };
        builder(chain);
        const lowerTerm = searchTerm.trim().toLowerCase();
        const filtered = rows.filter((row) => {
          const matchesEq = eqConditions.every(
            (condition) => row[condition.field] === condition.value
          );
          if (!matchesEq) return false;
          if (!lowerTerm) return true;
          return String(row[searchField] ?? "")
            .toLowerCase()
            .includes(lowerTerm);
        });
        return {
          take: async (n: number) => filtered.slice(0, n),
          collect: async () => [...filtered],
        };
      },
      withIndex: (
        _index: string,
        builder: (q: {
          eq: (field: string, value: any) => any;
          gte: (field: string, value: any) => any;
          lt: (field: string, value: any) => any;
        }) => any
      ) => {
        const conditions: Array<{ field: string; value: any }> = [];
        const rangeConditions: Array<{
          field: string;
          op: "gte" | "lt";
          value: any;
        }> = [];
        const chain = {
          eq(field: string, value: any) {
            conditions.push({ field, value });
            return chain;
          },
          gte(field: string, value: any) {
            rangeConditions.push({ field, op: "gte", value });
            return chain;
          },
          lt(field: string, value: any) {
            rangeConditions.push({ field, op: "lt", value });
            return chain;
          },
        };
        builder(chain);
        const filtered = rows.filter((row) => {
          const matchesEq = conditions.every(
            (condition) => row[condition.field] === condition.value
          );
          if (!matchesEq) return false;
          return rangeConditions.every((condition) => {
            const rowValue = row[condition.field];
            if (rowValue === undefined) return condition.op === "lt";
            if (condition.op === "gte") return rowValue >= condition.value;
            return rowValue < condition.value;
          });
        });
        return {
          unique: async () => {
            if (filtered.length > 1) throw new Error("Unique query returned multiple rows");
            return filtered[0] ?? null;
          },
          collect: async () => [...filtered],
        };
      },
      collect: async () => [...rows],
    };
  }

  async get(id: string) {
    for (const table of Object.keys(this.tables) as TableName[]) {
      const row = this.tables[table].find((r) => r._id === id);
      if (row) return row;
    }
    return null;
  }

  async insert(table: TableName, value: any) {
    const id = value._id ?? `${table}:${++this.idCounter}`;
    this.tables[table].push({ ...value, _id: id });
    return id;
  }

  async patch(id: string, updates: Record<string, any>) {
    for (const table of Object.keys(this.tables) as TableName[]) {
      const idx = this.tables[table].findIndex((r) => r._id === id);
      if (idx !== -1) {
        const current = this.tables[table][idx];
        this.tables[table][idx] = { ...current, ...updates };
        return;
      }
    }
    throw new Error(`Doc not found: ${id}`);
  }

  async delete(id: string) {
    for (const table of Object.keys(this.tables) as TableName[]) {
      const idx = this.tables[table].findIndex((r) => r._id === id);
      if (idx !== -1) {
        this.tables[table].splice(idx, 1);
        return;
      }
    }
  }
}

export function makeCtx(seed?: Partial<Record<TableName, any[]>>) {
  const scheduled: Array<{ delayMs: number; fn: unknown; args: unknown }> = [];
  return {
    db: new MockDb(seed),
    scheduler: {
      runAfter: async (delayMs: number, fn: unknown, args: unknown) => {
        scheduled.push({ delayMs, fn, args });
      },
    },
    _scheduled: scheduled,
  } as any;
}
