import { Database, type SQLQueryBindings } from "bun:sqlite";
import { Effect, type Scope } from "effect";
import { IoError } from "../errors.ts";

/** A column of a table whose rows can be addressed by rowid. */
export interface Column {
  readonly table: string;
  readonly name: string;
}

export interface OpenDatabase {
  readonly tables: Effect.Effect<ReadonlyArray<string>, IoError>;
  readonly columns: (table: string) => Effect.Effect<ReadonlyArray<Column>, IoError>;
  /** Rows whose value in this column is a blob of at least `minBytes`. */
  readonly bigBlobs: (
    column: Column,
    minBytes: number,
  ) => Effect.Effect<ReadonlyArray<bigint>, IoError>;
  readonly blob: (column: Column, rowid: bigint) => Effect.Effect<Buffer, IoError>;
  readonly rowids: (table: string) => Effect.Effect<ReadonlyArray<bigint>, IoError>;
  readonly row: (table: string, rowid: bigint) => Effect.Effect<ReadonlyArray<unknown>, IoError>;
  readonly setBlob: (column: Column, rowid: bigint, bytes: Buffer) => Effect.Effect<void, IoError>;
  readonly begin: Effect.Effect<void, IoError>;
  readonly commit: Effect.Effect<void, IoError>;
  readonly intact: Effect.Effect<boolean, IoError>;
}

const quote = (name: string): string => `"${name.replaceAll('"', '""')}"`;
export const asBuffer = (value: unknown): Buffer | undefined =>
  value instanceof Uint8Array
    ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    : undefined;

const wrapDatabase = (path: string, db: Database): OpenDatabase => {
  const attempt = <A>(operation: string, run: () => A) =>
    Effect.try({ try: run, catch: (cause) => new IoError({ operation, path, cause }) });
  const firsts = (sql: string, ...args: ReadonlyArray<SQLQueryBindings>) =>
    attempt("query", () =>
      db
        .query(sql)
        .values(...args)
        .map((row) => row[0]),
    );
  const bigints = (values: ReadonlyArray<unknown>) =>
    values.filter((v): v is bigint => typeof v === "bigint");
  const strings = (values: ReadonlyArray<unknown>) =>
    values.filter((v): v is string => typeof v === "string");

  return {
    tables: firsts(
      `select name from pragma_table_list
       where schema = 'main' and type = 'table' and wr = 0 and name not like 'sqlite_%' order by name`,
    ).pipe(Effect.map(strings)),
    columns: (table) =>
      firsts("select name from pragma_table_info(?)", table).pipe(
        Effect.map((names) => strings(names).map((name) => ({ table, name }))),
      ),
    bigBlobs: ({ table, name }, minBytes) =>
      firsts(
        `select rowid from ${quote(table)}
         where typeof(${quote(name)}) = 'blob' and length(${quote(name)}) >= ? order by rowid`,
        minBytes,
      ).pipe(Effect.map(bigints)),
    blob: ({ table, name }, rowid) =>
      firsts(`select ${quote(name)} from ${quote(table)} where rowid = ?`, rowid).pipe(
        Effect.map(([value]) => asBuffer(value) ?? Buffer.alloc(0)),
      ),
    rowids: (table) =>
      firsts(`select rowid from ${quote(table)} order by rowid`).pipe(Effect.map(bigints)),
    row: (table, rowid) =>
      attempt(
        "query",
        () => db.query(`select * from ${quote(table)} where rowid = ?`).values(rowid)[0] ?? [],
      ),
    setBlob: ({ table, name }, rowid, bytes) =>
      attempt("update", () => {
        db.query(`update ${quote(table)} set ${quote(name)} = ? where rowid = ?`).run(bytes, rowid);
      }),
    // This is a staged copy: if we crash it is thrown away, so SQLite need not wait for the disk.
    // The caller syncs the finished file once.
    begin: attempt("begin", () => {
      db.run("pragma synchronous = off");
      db.run("begin immediate");
    }).pipe(Effect.asVoid),
    commit: attempt("commit", () => {
      db.run("commit");
      db.run("pragma wal_checkpoint(truncate)");
    }),
    intact: firsts("pragma integrity_check").pipe(Effect.map(([first]) => first === "ok")),
  };
};

/** Open a database for the scope. Only ever used on staged copies, never on an agent's own file. */
export const openDatabase = (path: string): Effect.Effect<OpenDatabase, IoError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => new Database(path, { readwrite: true, safeIntegers: true }),
      catch: (cause) => new IoError({ operation: "open database", path, cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.map((db) => wrapDatabase(path, db)));

const sqliteUri = (path: string): string =>
  `file:${path.replaceAll("%", "%25").replaceAll("?", "%3F").replaceAll("#", "%23")}?immutable=1`;

/** Open an idle database read-only without touching its directory or creating -shm. */
export const openDatabaseImmutable = (
  path: string,
): Effect.Effect<OpenDatabase, IoError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => new Database(sqliteUri(path), { readonly: true, safeIntegers: true }),
      catch: (cause) => new IoError({ operation: "open database", path, cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  ).pipe(Effect.map((db) => wrapDatabase(path, db)));
