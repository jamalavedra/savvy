// Counts what Cloudflare bills a SQLite-backed Durable Object for: rows read and
// written per SQL statement, key-value and alarm writes (one row each), and its
// requests: fetches and alarm runs. Durable Object SQL reports the rows, indexes
// included.
export interface StatementUsage {
  runs: number;
  rowsRead: number;
  rowsWritten: number;
}

export interface Usage {
  sql: Record<string, StatementUsage>;
  keyValueWrites: number;
  alarmsSet: number;
  alarmsRun: number;
  boots: number;
  fetches: number;
  rowsRead: number;
  rowsWritten: number;
  statements: number;
}

type Counts = Omit<Usage, "rowsRead" | "rowsWritten" | "statements">;
type Exec = (query: string, ...bindings: unknown[]) => Cursor;
interface Cursor {
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

const zero = (): Counts => ({
  sql: {},
  keyValueWrites: 0,
  alarmsSet: 0,
  alarmsRun: 0,
  boots: 0,
  fetches: 0,
});
let counts = zero();
let installed = false;

export function resetUsage() {
  counts = zero();
}

export function note(event: "boots" | "alarmsRun" | "fetches") {
  counts[event]++;
}

/** Wraps the storage prototypes once per isolate, so every handle is counted. */
export function installUsage(storage: DurableObjectStorage) {
  if (installed) return;
  installed = true;
  const sql = Object.getPrototypeOf(storage.sql) as { exec: Exec };
  const exec = sql.exec;
  sql.exec = function (this: unknown, query, ...bindings) {
    const cursor = exec.call(this, query, ...bindings);
    // The local runtime keeps the object's name in a table of its own.
    if (query.includes("__miniflare_")) return cursor;
    const window = counts;
    // Rows are counted as the caller drains the cursor, which it does synchronously.
    queueMicrotask(() => {
      const key = query.replace(/\s+/g, " ").trim().slice(0, 160);
      const entry = (window.sql[key] ??= {
        runs: 0,
        rowsRead: 0,
        rowsWritten: 0,
      });
      entry.runs++;
      entry.rowsRead += cursor.rowsRead;
      entry.rowsWritten += cursor.rowsWritten;
    });
    return cursor;
  };
  const wrap = (
    target: object,
    name: string,
    note: (first: unknown) => void,
  ) => {
    const methods = Object.getPrototypeOf(target) as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const original = methods[name]!;
    methods[name] = function (this: unknown, ...args) {
      note(args[0]);
      return original.apply(this, args);
    };
  };
  const written = (key: unknown) => {
    counts.keyValueWrites += Array.isArray(key)
      ? key.length
      : typeof key === "object" && key
        ? Object.keys(key).length
        : 1;
  };
  wrap(storage, "put", written);
  wrap(storage, "delete", written);
  wrap(storage.kv, "put", written);
  wrap(storage.kv, "delete", written);
  wrap(storage, "setAlarm", () => counts.alarmsSet++);
}

export function readUsage(): Usage {
  const statements = Object.values(counts.sql);
  const sum = (field: keyof StatementUsage) =>
    statements.reduce((total, entry) => total + entry[field], 0);
  return {
    ...counts,
    statements: sum("runs"),
    rowsRead: sum("rowsRead"),
    rowsWritten: sum("rowsWritten") + counts.keyValueWrites + counts.alarmsSet,
  };
}
