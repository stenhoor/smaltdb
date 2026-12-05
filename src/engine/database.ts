import {
  ConstraintError,
  type IndexEval,
  type IndexSchema,
  type MatViewInfo,
  type TableSchema,
  storageTypeFor,
  autoIndexName,
  indexSchemaFromDef,
  tableSchemaFromDef,
  coerceForColumn,
  findColumn,
  isColumnar,
} from './catalog/schema.js';
import { MisuseError, SmaltError, constraintMessage, withDetails, wordError } from './errors.js';
import { type StaticType, staticTypeOfStorage, truthy } from './exec/convert.js';
import { type ConflictAction, type GraphWriteCounts, PATH_TYPE, type PlanOp } from './plan/ops.js';
import { type EncodedPlan, canonicalJSON, decodeData, decodePlan, encodeData, encodePlan, plainJSON, planFromJSON, planToJSON } from './plan/codec.js';
import { type PlanStatementInput, nestedParams, paramCount, toBoundStatement, toPlanStatement } from './plan/statement.js';
import { type NormalizeCatalog, PATHS_FUNCTION, type TableTypes, normalizePlan, normalizeWrite } from './exec/plan-normalize.js';
import { type ValidateCatalog, validatePlan, validateSchemaOp } from './plan/validate.js';
import { type PlanExpr, forEachCol, typeOf } from './plan/expr.js';
import type { CollationName } from './plan/types.js';
import { type Compiled, type Fn, collationName } from './exec/expr.js';
import { type FunctionContext, aggregateFunctions, pureFunctionContext, scalarFunctions } from './exec/functions.js';
import { type ExecState, type Operator, TableAccess, explainAnalyze, explainRows } from './exec/operators.js';
import { GraphIndexes, endpointIndex, labelKeyIndex } from './exec/graph-index.js';
import { type DirectEdge, DirectGraph, type DirectTable, GraphPending, PENDING_READ, type SettleTables } from './exec/graph-pending.js';
import { searchPaths } from './exec/graph-paths.js';
import { type ExternalScan, type PhysicalEnv, type PlannedGraph, Planner, type QueryPlan, Registers, type ResultColumnInfo } from './exec/planner.js';
import { DEFAULT_WORK_MEM, SpillArea, openSpillFile } from './exec/spill.js';
import { COMPACT_ROWS, ColumnarTableWriter, deletedBitmap, loadDeleted } from './exec/columnar-table.js';
import { type PlanMorsels, planMorsels } from './exec/plan-morsel.js';
import type { BoundQuery, BoundStatement, BoundTransaction, BoundWrite } from './plan/bound.js';
import type { AlterAction, ColumnDef as ColumnDefinition, ExprDef, PropertyGraphDef, SchemaOp, Source, SourceEditor, TableDef } from './plan/schema.js';
import { FEATURE_HISTORY, FEATURE_PROPERTY_GRAPHS } from './storage/format.js';
import { SYSTEM_TABLES, type StoredDef, type StoredText, type SystemTableName, decodeDef, describeDefinition, encodeDef, isDescribed, isSystemTable, systemTableText } from './catalog/stored.js';
import type { BindContext } from './plan/bind-context.js';
import { type PlanMatview, matchMatviews } from './exec/plan-mv-match.js';
import { type ConflictMode, TableWriter, constraintError } from './exec/write.js';
import { type TemporalForm, type TemporalType, datetimeFromDate, isTemporal, rowsInForm, temporalText } from '../shared/temporal.js';
import { type NestedTypeName, anyResult, encodeNested, isNestedType, nestedResult } from '../shared/nested.js';
import type { PlanParams, ReaderSettings } from '../shared/protocol.js';
import { describeTable, logicalCatalog } from './catalog/logical.js';
import { outputTypes } from './plan/output.js';
import { type Catalog, type CatalogTable, type ViewInterfaceColumn, planTypeOfStorage } from './plan/catalog.js';
import { notNullColumns } from './plan/nullability.js';
import { conversion, isLossless } from './plan/conversions.js';
import {
  AsyncRequiredError,
  type ConnectionInfo,
  type ExternalColumn,
  type ExternalSource,
  ExternalRegistry,
  checkReaderOptions,
  externalError,
  formatOf,
  isFormatType,
} from './external/external.js';
import { BTree } from './storage/btree.js';
import { ColumnStore, ColumnStoreAppender, ColumnStoreWriter, ROW_GROUP_ROWS, chunkValue } from './storage/columnar.js';
import { KeyEncoder, type KeyColumn, ROWID_KEY_SIZE, decodeKey, encodeKey, readRowidKey, rowidSuffixStart, writeRowidKey } from './storage/key-codec.js';
import { compareRanges } from './util/bytes.js';
import { Pager, type PagerOptions } from './storage/pager.js';
import { RecordEncoder, RecordReader } from './storage/record.js';
import { analyzeIndex, analyzeTable, sampleTable, type TableStats } from './exec/stats.js';
import { type CatalogSnapshot, informationSchema } from './catalog/information-schema.js';
import { type LanguageStatement, type SmaltLanguage, type StatementParams, type StatementShape, languagePart, parseOneWith, registeredLanguage } from './plan/language.js';
import { ForeignKeys } from './exec/fk.js';
import { GraphRules } from './exec/graph-rules.js';
import { type GraphIds, type GraphLayout, GraphWrite, type GraphWriteHost, STAGE_ROWS, writesGraph } from './exec/graph-write.js';
import { HISTORY_COLUMN_NAMES, LOG_COLUMNS, VERSION_COLUMNS, historyHooks, logHooks, logTableName, sinceTableName, versionsTableName } from './exec/history.js';
import { PluginRegistry, type SmaltPlugin } from './plugin.js';
import { Collation, type SqlValue } from './values.js';
import type { Vfs, VfsFile } from './vfs/types.js';

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
  /** A `drop` or `alterTable` with `cascade`: the views it dropped because it broke their interface (ADR 0027). */
  cascaded?: string[];
  /** What a plan that writes a property graph did (ADR 0042). */
  graph?: GraphWriteCounts;
}

export interface QueryResult {
  columns: string[];
  rows: SqlValue[][];
  /** Each column's plan type ('any' where it is not known before the statement runs). */
  columnTypes?: StaticType[];
  /** A write's rows changed, as `run` gives it (its RETURNING rows are `rows`). */
  changes?: number;
  /** A write's last inserted rowid, as `run` gives it. */
  lastInsertRowid?: number | bigint;
  /** What a plan that writes a property graph did (ADR 0042). */
  graph?: GraphWriteCounts;
}

/** Parameters: positional array (slot 1 = index 0) or named object (`{ a: 1 }` matches `:a`, `@a`, `$a`). */
export type BindParams = readonly (SqlValue | boolean | undefined)[] | Readonly<Record<string, SqlValue | boolean>>;
/**
 * A text statement's parameters: by position or by name. One the statement reads as a list, struct or map takes a JS
 * array, object or `Map` (a statement of a language that reads its parameters so; SQL's are scalars).
 */
export type TextParams = BindParams | StatementParams;

export interface DatabaseOptions extends PagerOptions {
  /** Plugins to install (ADR 0012), e.g. `@smaltdb/parquet`. */
  plugins?: readonly SmaltPlugin[];
  /** Prepared-statement cache entries for exec/query helpers (default 64). */
  statementCacheSize?: number;
  /** 'wal' (default): atomic, durable commits via `<path>-wal`. 'off': in-place writes (not crash-atomic). */
  journalMode?: 'wal' | 'off';
  /**
   * Open the files with shared (OPFS `readwrite-unsafe`) handles so reader workers can open them
   * too (parallel readers). Exclusive access must then be ensured otherwise (the multi-tab lock).
   */
  sharedHandles?: boolean;
  /**
   * Estimated heap bytes a sort or hash aggregate may hold before it spills to the scratch file
   * (default 256 MiB; 0 never spills). `PRAGMA work_mem` changes it at runtime.
   */
  workMem?: number;
  /**
   * Scratch file for spilling sorts and hash aggregates: default `<path>-spill` for a writable
   * file database; false for none (operators then stay in memory). Readers get none unless given
   * a path. In-memory databases never spill.
   */
  spillPath?: string | false;
  /**
   * Bytes a property graph's index may take in memory (ADR 0040; default 256 MiB). A graph that needs more is not
   * indexed, and its plans read the B+trees; 0 turns graph indexes off. Readers hold none.
   */
  graphIndexMem?: number;
  /**
   * Whether a property graph's writes land in its index first, its tables written behind (ADR 0042, section 2): in
   * a database in memory, for a graph whose index is held. Default true; false writes the tables as each statement
   * runs, as a database with a file does.
   */
  graphWriteBehind?: boolean;
}

const DEFAULT_GRAPH_INDEX_MEM = 256 * 1024 * 1024;

const CATALOG_NAMES = new Set(['smalt_schema', 'sqlite_schema', 'sqlite_master']);

/**
 * `list_elements(list [, emptyAsNull [, keepNulls]])` (ADR 0031, section 2): one row per element of a list value, the
 * element and its position (from 0), in order. A NULL list and an empty one give no row, unless `keepNulls` (a NULL
 * list) or `emptyAsNull` (an empty one) is true: then one row, a NULL element at position 0. A table function, so its argument may read
 * the row of the join's left input (a lateral source): `explode` is a join with it. The element's static type is
 * `any` here; a plan's `source` gives its type.
 */
const LIST_ELEMENTS: { columns: { name: string; type: StaticType }[]; rows: (args: SqlValue[]) => SqlValue[][] } = {
  columns: [
    { name: 'element', type: 'any' },
    { name: 'position', type: 'int' },
  ],
  rows: (args) => {
    const list = args[0];
    const on = (v: SqlValue | undefined): boolean => v !== undefined && v !== null && v !== 0 && v !== 0n;
    if (list === null || list === undefined) return on(args[2]) ? [[null, 0]] : [];
    if (!(list instanceof Uint8Array)) throw new SmaltError('SMALT_MISMATCH', 'list_elements takes a list');
    const values = decodeKey(list);
    if (values.length === 0) return on(args[1]) ? [[null, 0]] : [];
    const out: SqlValue[][] = new Array(values.length);
    for (let i = 0; i < values.length; i++) out[i] = [values[i], i];
    return out;
  },
};

/**
 * `range(start, stop [, step])` (ADR 0033 step 5): the integers from `start` to `stop`, both included, `step` apart
 * (default 1; negative counts down), as Cypher's `range` and PostgreSQL's `generate_series` give them. One column,
 * `value`. Rows are made as they are read, so a long range costs no memory. A NULL argument gives no rows; a step of 0,
 * or an argument that isn't a whole number, is an error.
 */
const RANGE: { columns: { name: string; type: StaticType }[]; rows: (args: SqlValue[]) => Iterable<SqlValue[]> } = {
  columns: [{ name: 'value', type: 'int' }],
  rows: (args) => {
    if (args.length < 2 || args.length > 3) throw new SmaltError('SMALT_ERROR', `range takes 2 or 3 arguments, not ${args.length}`);
    const [a, b, c = 1] = args;
    if (a === null || b === null || c === null || a === undefined || b === undefined) return [];
    const whole = (v: SqlValue, what: string): bigint => {
      if (typeof v === 'bigint') return v;
      if (typeof v === 'number' && Number.isInteger(v)) return BigInt(v);
      throw new SmaltError('SMALT_MISMATCH', `range: the ${what} must be a whole number, not ${typeof v === 'number' ? String(v) : typeof v === 'string' ? JSON.stringify(v) : 'a blob'}`);
    };
    const start = whole(a, 'start');
    const stop = whole(b, 'stop');
    const step = whole(c, 'step');
    if (step === 0n) throw new SmaltError('SMALT_RANGE', 'range: the step must not be 0');
    const small = (x: bigint): SqlValue => (x >= -(2n ** 53n) && x <= 2n ** 53n ? Number(x) : x);
    return {
      *[Symbol.iterator]() {
        for (let x = start; step > 0n ? x <= stop : x >= stop; x += step) yield [small(x)];
      },
    };
  },
};

/** A view: its source in its language, bound where the view is read (the SQL front end merges it into the query). */
export interface ViewSchema {
  name: string;
  source: Source;
  columns?: string[];
  /** Its interface (ADR 0027), captured the first time it bound. */
  interface?: ViewInterfaceColumn[];
  /** Made with interfaces, and not bound yet. Neither field: made before interfaces, so it reflects what it reads. */
  pending?: boolean;
}

/** A compiled ON CONFLICT clause (target -1 = rowid, n = index position, null = any constraint). */
interface Upsert {
  target: number | null;
  update: { sets: { col: number; c: Compiled }[]; where: Fn | null; oldBase: number; oldRowid: number } | null;
}

/** An external table (M8): columns as declared or inferred at creation, and its WITH options. */
interface ExternalTableDef {
  name: string;
  columns: ExternalColumn[];
  options: Record<string, SqlValue>;
  sql: string;
  /** The language of its text (absent: SQL), or that it was defined without source text (ADR 0016 section 6). */
  language?: string;
  described?: boolean;
}

/** For formats that read only what they need (Parquet), the source of its schema only (the footer): what planning and column inference need. */
const schemaSourceOf = (s: ExternalSource): ExternalSource => (s.pushdown ? { ...s, key: `${s.key}|schema`, schemaOnly: true } : s);

/** An external source a materialized view read at its last refresh (smalt_extcache). */
interface ExternalCacheEntry {
  label: string;
  location: string;
  format: string;
  options: Record<string, SqlValue>;
  connection: string | null;
  validator: string | null;
}

/** Catalog key of a connection (connections have their own namespace). */
const connectionKey = (name: string): string => `\u0000connection:${name.toLowerCase()}`;
/** Property graphs have their own names, apart from tables' (ADR 0033): their catalog key. */
const graphKey = (name: string): string => `\u0000graph:${name.toLowerCase()}`;


interface CatalogEntry {
  type: 'table' | 'index' | 'view' | 'matview' | 'external' | 'connection' | 'graph';
  name: string;
  rowid: number | bigint;
}

/** A compiled statement body, bound to one schema version. */
interface Program {
  regCount: number;
  /** Query plans produce rows; exec programs only side effects. */
  plan?: QueryPlan;
  exec?: (r: SqlValue[]) => RunResult;
  /** Statement is read-only (no write transaction needed). */
  readonly: boolean;
  /** Writes at most one row after all checks pass, so it needs no statement journal. */
  singleRowWrite?: boolean;
  /** Table sizes the cost-based plan assumed (root page -> estimated rows). */
  rowAssumptions?: Map<number, number>;
  /** It reads a property graph's index in memory (ADR 0040), which only this engine holds. */
  graphIndex?: boolean;
  /** External sources the statement reads (M8): loaded by the async API before it runs. */
  externals?: ExternalSource[];
  /** Result rows for utility statements (PRAGMA, EXPLAIN) computed at run time. */
  rows?: (r: SqlValue[]) => SqlValue[][];
  columns: string[];
  columnTypes: StaticType[];
  /** The bound statement it was compiled from (a language's statement or plan data). */
  bound?: BoundStatement;
  /** It reads memory-resident objects: TEMP tables and views, memory materialized views (seen while binding). */
  memory?: boolean;
  /** The language of the statement's source: it words the statement's errors (ADR 0016 section 10). */
  language?: SmaltLanguage;
  /**
   * For a statement of a language whose statements are plan data: the parameters it reads as a list, struct or map
   * (`nestedParams`), null when it reads none as one. Any other language's parameters are scalars.
   */
  nested?: readonly (NestedTypeName | undefined)[] | null;
  /** How its result rows are given (`resultForm` of `columnTypes`), worked out at the first run. */
  form?: ResultForm;
  /** A plan that writes a property graph: what it writes may land in the graph's index, the tables written behind. */
  graphWrite?: boolean;
  /**
   * It read a table that was behind its graph's index (ADR 0042, section 2): from then on the tables are brought up
   * to date before it runs, where it would be stopped and run again.
   */
  settles?: boolean;
  /**
   * The searches it was stopped at that may read their index as it is another time (`PendingRead.search`): the
   * tables are brought up to date before it runs when one of them may not then.
   */
  searches?: (() => boolean)[];
}

/**
 * A program with every field a program may have, in one order: what kind of statement it is for (a query, a write, a
 * setting) then shows in its fields' values, and not in which fields it has. A JavaScript engine lays an object out
 * by the fields it was given and their order, and compiles the code that reads it for the layouts it has met; a
 * program laid out another way sends the code that runs every statement (`registers`, `execute`) back to be compiled
 * again. So the first write after many reads did, and the first setting.
 *
 * Every field of `Program` is named here: one that is added to it and not listed does not compile.
 */
function programOf(p: Program): Program {
  const whole: { [K in keyof Required<Program>]: Program[K] } = {
    regCount: p.regCount,
    plan: p.plan,
    exec: p.exec,
    readonly: p.readonly,
    singleRowWrite: p.singleRowWrite,
    rowAssumptions: p.rowAssumptions,
    graphIndex: p.graphIndex,
    externals: p.externals,
    rows: p.rows,
    columns: p.columns,
    columnTypes: p.columnTypes,
    bound: p.bound,
    memory: p.memory,
    language: p.language,
    nested: p.nested,
    form: p.form,
    graphWrite: p.graphWrite,
    settles: p.settles,
    searches: p.searches,
  };
  return whole;
}

/** Whether the tables are brought up to date before a program runs: it reads them, or a search of its can't read its index as it is. */
const settlesFirst = (p: Program): boolean => p.settles === true || (p.searches !== undefined && !p.searches.every((s) => s()));

/** A program was stopped at a table that is behind: what it is remembered by. */
function stoppedAt(p: Program, search: (() => boolean) | null): void {
  if (search === null) p.settles = true;
  else if (p.searches === undefined) p.searches = [search];
  else if (!p.searches.includes(search)) p.searches.push(search);
}

/** The statement that brings the tables up to date with the graph indexes: it writes, and gives nothing. */
const SETTLE: Program = programOf({ regCount: 0, readonly: false, columns: [], columnTypes: [] });

let graphCheck: boolean | undefined;
/**
 * SMALT_GRAPH_INDEX_CHECK=1 (tests; ADR 0040, section 3): every graph index is compared with its tables after each
 * statement that writes, and a query that read one is run again without it and must give the same rows in order.
 */
function graphCheckOn(): boolean {
  if (graphCheck === undefined) {
    const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
    graphCheck = !!g.process?.env?.SMALT_GRAPH_INDEX_CHECK;
  }
  return graphCheck;
}

/** The same value: NaN equal to itself, blobs by their bytes, and lists, structs and maps (as results carry them) by their parts. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b || (a !== a && b !== b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (a instanceof Uint8Array || b instanceof Uint8Array) return a instanceof Uint8Array && b instanceof Uint8Array && a.length === b.length && a.every((byte, i) => byte === b[i]);
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

let roundTrip: boolean | undefined;
/** SMALT_PLAN_ROUNDTRIP=1 (tests): every plan goes through its JSON form before the engine plans it. */
function roundTripOn(): boolean {
  if (roundTrip === undefined) {
    const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
    roundTrip = !!g.process?.env?.SMALT_PLAN_ROUNDTRIP;
  }
  return roundTrip;
}

/**
 * The engine's synchronous core: one database file, one connection. Runs inside the engine worker
 * (or directly in Node for tests). See docs/ARCHITECTURE.md.
 */
/** Root page numbers at or above this live in the memory store (see Database.mem). */
const MEM_BASE = 2 ** 30;

export class Database implements FunctionContext {
  readonly pager: Pager;
  private readonly tables = new Map<string, TableSchema>();
  private readonly indexes = new Map<string, IndexSchema>();
  private readonly catalogEntries = new Map<string, CatalogEntry>();
  private readonly views = new Map<string, ViewSchema>();
  /** M8: connections and external tables (lower-cased names). */
  /** Connections, with their catalog text, its language (absent: SQL), and whether they were defined without source text. */
  private readonly connections = new Map<string, ConnectionInfo & { sql: string; language?: string; described?: boolean }>();
  /** Property graphs by lower-case name (ADR 0033, G4). */
  private readonly graphs = new Map<string, { graph: PropertyGraphDef; sql: string; language?: string; described?: boolean }>();
  private readonly externals = new Map<string, ExternalTableDef>();
  /** M8: registered files, credential providers and the data loaded for running statements. */
  /** External data (M8): registered files and credentials, loaded sources, and plugin formats (ADR 0012). */
  readonly external: ExternalRegistry;
  /** TEMP views: this connection only, never stored (they shadow main-schema views, like SQLite's temp schema). */
  private readonly tempViews = new Map<string, ViewSchema>();
  /** Creation order of TEMP tables, indexes and views: temp.sqlite_schema lists them in it, as SQLite does. */
  private readonly tempSeq = new WeakMap<object, number>();
  private nextTempSeq = 0;
  private catalogTable!: TableSchema;
  /** Incremented on every schema change (prepared statements recompile). */
  schemaVersion = 0;
  private autocommit = true;
  private lastRowid: number | bigint = 0;
  private lastChanges = 0;
  private total = 0;
  private readonly state: ExecState = { epoch: 0 };
  private readonly cache = new Map<string, Statement>();
  private readonly trees = new Map<number, BTree>();
  private readonly cacheSize: number;
  /** Open read cursors (a write while one is open would invalidate it). */
  readonly activeCursors = new OpenCursors();
  private closed = false;

  /**
   * Memory store (M7, ADR 0010): pages of memory-resident objects (TEMP tables, `location =
   * 'memory'` materialized views) of a file-backed database. Their root page numbers are offset by
   * {@link MEM_BASE}; {@link tree} routes them here. Null for in-memory databases (everything is
   * in memory already).
   */
  private readonly mem: Pager | null;
  /** TEMP tables (by lower-case name); they shadow main tables of the same name. */
  private tempTables = new Map<string, TableSchema>();
  /**
   * Memory-resident materialized views: runtime roots and refresh state (the catalog records only
   * the definition, with root {@link MEM_BASE} as a marker).
   */
  private memViews = new Map<string, MemView>();
  /** Temp DDL / memory refreshes happened in the current statement (restore on failure). */
  private memDirty = false;
  /** Memory-object state at BEGIN, and at each SQL savepoint (parallel to sqlSavepoints). */
  private txnMem: MemSnapshot | null = null;
  private memSnapshots: MemSnapshot[] = [];

  private snapshotMem(): MemSnapshot {
    if (this.tempTables.size === 0 && this.memViews.size === 0) return EMPTY_MEM_SNAPSHOT;
    return {
      temps: [...this.tempTables].map(([k, t]) => [k, t, [...t.indexes]]),
      views: [...this.memViews].map(([k, v]) => [k, { ...v, indexRoots: new Map(v.indexRoots) }]),
    };
  }

  /** Put back temp tables and memory-view roots (their pages were rolled back with the store). */
  private restoreMem(snap: MemSnapshot): void {
    this.tempTables = new Map(
      snap.temps.map(([k, t, ix]) => {
        t.indexes = ix;
        return [k, t];
      }),
    );
    this.memViews = new Map(snap.views.map(([k, v]) => [k, { ...v, indexRoots: new Map(v.indexRoots) }]));
  }

  /** Scratch area for sorts and hash aggregates that outgrow work_mem (M7.2). */
  private readonly spill: SpillArea;

  private constructor(file: VfsFile | null, options: DatabaseOptions, walFile?: VfsFile, reader = false, spillFile: { file: VfsFile; release: () => void } | null = null) {
    this.external = new ExternalRegistry(new PluginRegistry(options.plugins));
    this.pager = file === null ? Pager.openMemory(options) : reader ? Pager.openReader(file, walFile!, options) : Pager.open(file, options, walFile);
    this.spill = new SpillArea(spillFile?.file ?? null, options.workMem ?? DEFAULT_WORK_MEM, spillFile?.release ?? null);
    this.mem = file === null ? null : Pager.openMemory({ pageSize: this.pager.pageSize });
    this.cacheSize = options.statementCacheSize ?? 64;
    this.writeBehind = file === null && !reader && options.graphWriteBehind !== false;
    this.graphIndexes = new GraphIndexes(
      {
        schemaVersion: () => this.schemaVersion,
        graphs: () => [...this.graphs.values()].map((g) => g.graph),
        getTable: (n) => this.tables.get(n.toLowerCase()),
        openTree: (root) => this.tree(root),
        changeCounter: () => this.pager.changeCounter,
        uncommitted: () => this.pager.inTransaction,
        rows: (t, a, b) => this.endpointRows(t, a, b),
      },
      reader ? 0 : (options.graphIndexMem ?? DEFAULT_GRAPH_INDEX_MEM),
    );
    if (this.pager.catalogRoot === 0) {
      if (reader) throw new SmaltError('SMALT_CANTOPEN', 'reader: the database has no catalog yet');
      this.pager.catalogRoot = BTree.create(this.pager);
      this.pager.definitionRoot = BTree.create(this.pager);
      this.pager.commit();
    }
    this.loadSchema();
    if (!reader) this.rebuildMemoryViews();
  }

  /**
   * Memory-resident materialized views lose their rows when the database closes: recompute them at
   * open (in the memory store only; nothing is written to the file). A view whose query fails stays
   * unpopulated.
   */
  private rebuildMemoryViews(): void {
    if (!this.mem) return;
    let pending = [...this.tables.values()].filter((t) => t.matview && t.rootPage >= MEM_BASE && !t.matview.populated);
    // The rebuild recomputes the rows the views held (their committed inputs are unchanged), so
    // views over them stay as fresh as they were: nothing is marked stale and the file is not written.
    this.rebuilding = true;
    try {
      while (pending.length > 0) {
        // Views over other pending memory views wait for those (dependency order, not catalog order).
        const waiting = new Set(pending.map((t) => t.name.toLowerCase()));
        // A view whose language cannot name what it reads (not registered here) waits for nothing; filling it fails.
        const ready = pending.filter((t) => ![...(this.matviewDeps(t.matview!) ?? [])].some((d) => d !== t.name.toLowerCase() && waiting.has(d)));
        const batch = ready.length > 0 ? ready : pending; // a cycle: try the rest anyway
        for (const t of batch) {
          try {
            this.fillMatview(t);
          } catch {
            // leave it unpopulated: reading it reports why it needs a refresh
          }
        }
        pending = pending.filter((t) => !batch.includes(t));
      }
    } finally {
      this.rebuilding = false;
    }
    this.mem.commit();
  }

  /** Memory views are being rebuilt at open (see {@link rebuildMemoryViews}). */
  private rebuilding = false;

  /** `path` ':memory:' opens a new in-memory database (see {@link openMemory}). */
  static async open(vfs: Vfs, path: string, options: DatabaseOptions = {}): Promise<Database> {
    if (path === ':memory:') return Database.openMemory(options);
    const shared = options.sharedHandles === true;
    const file = await vfs.open(path, { shared });
    const wal = (options.journalMode ?? 'wal') === 'wal' ? await vfs.open(`${path}-wal`, { shared }) : undefined;
    return new Database(file, options, wal, false, await Database.openSpill(vfs, options.spillPath ?? `${path}-spill`));
  }

  /**
   * A read-only snapshot reader of a WAL-mode database written by another handle (parallel reader
   * workers). Call {@link refreshSnapshot} before each query to see the latest commit.
   */
  static async openReader(vfs: Vfs, path: string, options: DatabaseOptions = {}): Promise<Database> {
    const file = await vfs.open(path, { shared: true, create: false });
    const wal = await vfs.open(`${path}-wal`, { shared: true, create: false });
    return new Database(file, options, wal, true, await Database.openSpill(vfs, options.spillPath ?? false));
  }

  /** The scratch file, or null (none wanted, or it cannot be opened: then nothing spills). */
  private static async openSpill(vfs: Vfs, path: string | false): Promise<{ file: VfsFile; release: () => void } | null> {
    return path === false ? null : openSpillFile(vfs, path);
  }

  /** Reader: move to the latest committed state (reloads the schema if it changed). */
  refreshSnapshot(): void {
    if (this.pager.refreshSnapshot()) this.loadSchemaIfChanged();
  }

  /** Bytes of the WAL up to its last commit (0 without a WAL): the log does not change below this until a checkpoint. */
  walCommittedBytes(): number {
    return this.pager.walSize;
  }

  /** Parallel readers: checkpoints are skipped while `gate` returns false. */
  setCheckpointGate(gate: (() => boolean) | null): void {
    this.pager.checkpointGate = gate;
  }

  /**
   * A new in-memory database: no file, no write-ahead log, no page checksums. Transactions and
   * statements still roll back; the data is gone when the database is closed.
   */
  static openMemory(options: DatabaseOptions = {}): Database {
    return new Database(null, options);
  }

  /** Open from already-open files (pass `walFile` for WAL mode). */
  static openFile(file: VfsFile, options: DatabaseOptions = {}, walFile?: VfsFile): Database {
    return new Database(file, options, walFile);
  }

  /**
   * @internal Changes when committed data changes in the file: statements re-check their row-count assumptions
   * when it or {@link memChangeCount} moves. Two numbers, read on every run of a statement (as one text they were
   * built three times a run).
   */
  changeCount(): number {
    // Rows a graph's index holds ahead of its tables count as the tables' (`rowsNow`): a commit that left some moves it.
    return this.pager.changeCounter + this.pending.commits;
  }

  /** @internal The same for the memory store (TEMP tables); -1 where there is none. */
  memChangeCount(): number {
    return this.mem ? this.mem.changeCounter : -1;
  }

  /** Copy the WAL into the database file (also happens automatically and on close). */
  checkpoint(): void {
    if (!this.autocommit) throw new SmaltError('SMALT_BUSY', 'cannot checkpoint inside a transaction');
    this.pager.checkpoint();
  }

  /** Shared B+tree handle for a root page (BTree objects hold scratch buffers; reuse them). */
  tree(root: number): BTree {
    let t = this.trees.get(root);
    if (t === undefined) {
      t = this.freshTree(root);
      this.trees.set(root, t);
    }
    return t;
  }

  /** A new B+tree handle for `root`, in the store the root number belongs to. */
  freshTree(root: number): BTree {
    if (root >= MEM_BASE) {
      if (!this.mem) throw new SmaltError('SMALT_CORRUPT', `memory root ${root} in an in-memory database`);
      return new BTree(this.mem, root - MEM_BASE);
    }
    return new BTree(this.pager, root);
  }

  /** Create an empty B+tree in the main or the memory store; returns its (routable) root number. */
  private createTree(memory: boolean): number {
    return memory && this.mem ? BTree.create(this.mem) + MEM_BASE : BTree.create(this.pager);
  }

  /** Transaction boundaries apply to both stores (the memory store commits after the main one). */
  private readonly tx = {
    beginStatement: (): void => {
      this.pager.beginStatement();
      this.mem?.beginStatement();
      this.pending.begin();
    },
    commitStatement: (): void => {
      this.pager.commitStatement();
      this.mem?.commitStatement();
      this.pending.release(this.pending.depth);
    },
    rollbackStatement: (): void => {
      this.pager.rollbackStatement();
      this.mem?.rollbackStatement();
      this.dropColumnarCaches();
      this.pendingRolledBack(this.pending.rollbackTo(this.pending.depth, false));
      this.graphIndexes.rolledBack();
    },
    commit: (): void => {
      this.pager.commit();
      this.mem?.commit();
      this.pending.commit();
      this.graphIndexes.committed();
    },
    rollback: (): void => {
      this.pager.rollback();
      this.mem?.rollback();
      this.dropColumnarCaches();
      this.pendingRolledBack(this.pending.rollback());
      this.graphIndexes.rolledBack();
    },
    releaseAllPins: (): void => {
      this.pager.releaseAllPins();
      this.mem?.releaseAllPins();
    },
    beginSavepoint: (): number => {
      const d = this.pager.beginSavepoint();
      this.mem?.beginSavepoint();
      this.pending.begin();
      return d;
    },
    releaseSavepoint: (d: number): void => {
      this.pager.releaseSavepoint(d);
      this.mem?.releaseSavepoint(d);
      this.pending.release(d);
    },
    rollbackToSavepoint: (d: number, keep: boolean): void => {
      this.pager.rollbackToSavepoint(d, keep);
      this.mem?.rollbackToSavepoint(d, keep);
      this.dropColumnarCaches();
      this.pendingRolledBack(this.pending.rollbackTo(d, keep));
      this.graphIndexes.rolledBack();
    },
  };

  // ---------------------------------------------------------------- FunctionContext

  lastInsertRowid(): number | bigint {
    return this.lastRowid;
  }
  changes(): number {
    return this.lastChanges;
  }
  totalChanges(): number {
    return this.total;
  }
  /** 'now' for date/time functions: read once per statement execution (reset in execute()). */
  now(): number {
    return (this.stmtNow ??= Date.now());
  }
  private stmtNow: number | undefined;

  /**
   * Install a check that runs periodically while statements execute (every few hundred page
   * fetches). Throwing from it aborts the statement like any error (it is rolled back); throw a
   * SmaltError with code SMALT_INTERRUPT to signal cancellation. The check must clear its own
   * trigger before throwing, so the rollback is not interrupted again.
   */
  setInterruptCheck(check: (() => void) | null): void {
    this.pager.interrupt = check;
    if (this.mem) this.mem.interrupt = check;
    this.spill.interrupt = check;
  }

  get inTransaction(): boolean {
    return !this.autocommit;
  }

  // ---------------------------------------------------------------- public API

  /** Compile a single statement: SQL, or with `language` a statement of that registered language (ADR 0042, section 4). */
  prepare(sql: string, options: { language?: string } = {}): Statement {
    this.checkOpen();
    const language = this.textLanguage(options.language);
    return this.statementOf(parseOneWith(language, sql), sql, language);
  }

  /** The language of a text given to the string API: SQL, or the registered language named. */
  private textLanguage(name: string | undefined): SmaltLanguage {
    return name === undefined || name === 'sql' ? this.sql : this.languageOf(name);
  }

  /**
   * A parsed statement as a compiled one. One whose language gives it a shape (`LanguageStatement.shape`) runs what
   * the first statement of that shape bound to, with its own values, where that one is still kept: it binds nothing.
   */
  private statementOf(parsed: LanguageStatement, text: string, language: SmaltLanguage): Statement {
    const shape = parsed.shape;
    if (shape === undefined) return new Statement(this, parsed, text, language);
    let byHash = this.shapes.get(language.name);
    if (byHash === undefined) this.shapes.set(language.name, (byHash = new Map()));
    const sameHash = byHash.get(shape.hash);
    if (sameHash !== undefined) {
      for (const kept of sameHash) {
        if (!shape.same(kept.parsed)) continue;
        // What the kept statement bound to reads this one's parameters and values: it must have as many of each.
        if (kept.parsed.paramCount !== parsed.paramCount || kept.parsed.shape!.values.length !== shape.values.length) {
          throw new SmaltError('SMALT_MISUSE', `the ${language.name} language gives two statements one shape that do not take the same parameters: ${JSON.stringify(kept.sql)} and ${JSON.stringify(text)}`);
        }
        return new Statement(this, parsed, text, language, kept);
      }
    }
    const st = new Statement(this, parsed, text, language);
    if (sameHash === undefined) byHash.set(shape.hash, [st]);
    else sameHash.push(st);
    // The oldest shape goes when there are too many: statements made for it keep running what it bound to.
    this.shapeOrder.push(st);
    if (this.shapeOrder.length > SHAPE_CACHE_FACTOR * this.cacheSize) {
      const old = this.shapeOrder.shift()!;
      const of = this.shapes.get(old.language.name)!;
      const hash = old.parsed.shape!.hash;
      const left = of.get(hash)!.filter((s) => s !== old);
      if (left.length > 0) of.set(hash, left);
      else of.delete(hash);
    }
    return st;
  }

  /** Statements kept by their shape: by their language's name, then by the shape's hash. */
  private readonly shapes = new Map<string, Map<number, Statement[]>>();
  /** The statements in `shapes`, the oldest first. */
  private readonly shapeOrder: Statement[] = [];

  /** SQL, the language of the string API: registered by smaltql (`import '@smaltworks/smaltql/register'`, or a worker's `defineWorker`). */
  private get sql(): SmaltLanguage {
    return (this.sqlLanguage ??= this.languageOf('sql'));
  }
  private sqlLanguage: SmaltLanguage | undefined;

  /** SQL text as its statements. */
  private parseSql(sql: string): LanguageStatement[] {
    return languagePart(this.sql, 'parse')(sql);
  }

  /** SQL text holding exactly one statement. */
  private parseOneSql(sql: string): LanguageStatement {
    return parseOneWith(this.sql, sql);
  }

  /** @internal Whether `sql` holds more than one statement (false when it does not parse: running it reports that). */
  isScript(sql: string): boolean {
    try {
      return this.parseSql(sql).length > 1;
    } catch {
      return false;
    }
  }

  /** Run one or more statements, discarding any rows. `language`: the registered language they are written in (SQL without). */
  exec(sql: string, params?: TextParams, options: { language?: string } = {}): void {
    this.checkOpen();
    const language = this.textLanguage(options.language);
    const stmts = languagePart(language, 'parse')(sql);
    if (params !== undefined && stmts.length > 1) throw new MisuseError('parameters can only be bound with a single statement');
    for (const ps of stmts) this.statementOf(ps, ps.text, language).run(params);
  }

  /**
   * Run a single statement and return all rows; `temporal` gives dates and times as text (default), `Date`s or
   * `Temporal` objects (ADR 0019). `language`: the registered language it is written in (SQL without). The statement
   * is kept by its text, so the same text binds once (`cached`).
   */
  query(sql: string, params?: TextParams, options: { temporal?: TemporalForm; language?: string } = {}): QueryResult {
    const st = this.cached(sql, options.language);
    const r = st.result(params);
    const rows = rowsInForm(r.rows, r.columnTypes!, options.temporal);
    // What a write of a property graph did comes with its rows (`RunResult.graph`).
    return r.graph === undefined ? { columns: r.columns, rows } : { columns: r.columns, rows, graph: r.graph };
  }

  run(sql: string, params?: TextParams, options: { language?: string } = {}): RunResult {
    return this.cached(sql, options.language).run(params);
  }

  // ---------------------------------------------------------------- plans (ADR 0014 section 4)

  /**
   * Compile a statement given as plan data: a query plan, or a bound statement (plan/statement.ts). Its plans are
   * validated first; its parameters are positional.
   */
  preparePlan(stmt: PlanStatementInput): PlanStatement {
    this.checkOpen();
    const bound = this.receivedStatement(stmt);
    return new PlanStatement(this, bound, paramCount(bound));
  }

  /** A statement given as plan data, as it is received: its plans validated, and in the engine's terms. */
  private receivedStatement(stmt: PlanStatementInput): BoundStatement {
    const bound = normalizeBound(toBoundStatement(stmt, (plan) => this.receivedPlan(plan), (plan) => outputTypes(plan, this.tableTypes)), this.normalizeCatalog);
    if (bound.kind === 'schema') validateSchemaOp(bound.op, this.validateCatalog);
    return bound;
  }

  /** Run a query given as plan data and return all rows (statements are cached by the plan's canonical form). */
  queryPlan(stmt: PlanStatementInput, params?: PlanParams, options: { temporal?: TemporalForm } = {}): QueryResult {
    return inForm(this.cachedPlan(stmt).result(params as BindParams | undefined), options.temporal);
  }

  /** `queryPlan` for a plan that may read external data: its sources are fetched first. */
  async queryPlanAsync(stmt: PlanStatementInput, params?: PlanParams, options: { signal?: AbortSignal; temporal?: TemporalForm } = {}): Promise<QueryResult> {
    const st = this.cachedPlan(stmt);
    return this.withExternal(options.signal, st, () => inForm(st.result(params as BindParams | undefined), options.temporal));
  }

  /** A plan from outside the engine, as it is received: validated, giving its output width. */
  private receivedPlan(plan: PlanOp): number {
    const p = roundTripOn() ? planFromJSON(planToJSON(plan)) : plan;
    return validatePlan(p, this.validateCatalog);
  }

  /** @internal A compiled plan statement from the cache (or compiled and cached). */
  cachedPlan(stmt: PlanStatementInput): PlanStatement {
    this.checkOpen();
    // The canonical text, found by the plain JSON text when it has one (the same statement run again, most often).
    const plain = plainJSON(stmt);
    let key = plain === null ? undefined : this.planKeys.get(plain);
    if (key === undefined) {
      key = canonicalJSON(stmt);
      if (plain !== null) {
        this.planKeys.set(plain, key);
        if (this.planKeys.size > this.cacheSize) this.planKeys.delete(this.planKeys.keys().next().value!);
      }
    }
    let st = this.planCache.get(key);
    if (st) {
      this.planCache.delete(key);
      this.planCache.set(key, st);
      return st;
    }
    st = this.preparePlan(stmt);
    this.planCache.set(key, st);
    if (this.planCache.size > this.cacheSize) this.planCache.delete(this.planCache.keys().next().value!);
    return st;
  }

  private readonly planCache = new Map<string, PlanStatement>();
  /** The canonical text of plan statements, by their plain JSON text ({@link plainJSON}). */
  private readonly planKeys = new Map<string, string>();

  /** @internal Whether a plan statement reads memory-resident objects (as {@link usesMemoryObjects} for SQL). */
  planUsesMemoryObjects(bound: BoundStatement): boolean {
    if (bound.kind === 'setting') return true;
    if (this.tempTables.size === 0 && this.tempViews.size === 0 && this.memViews.size === 0) return false;
    const walk = (x: unknown): boolean => {
      if (Array.isArray(x)) return x.some(walk);
      if (!x || typeof x !== 'object') return false;
      const o = x as Record<string, unknown>;
      if (o.op === 'scan' && typeof o.table === 'string') {
        const db = o.db as 'main' | 'temp' | undefined;
        const t = this.getTable(o.table, db);
        if (t && (t.temp || t.rootPage >= MEM_BASE)) return true;
        // A view, read by name (ADR 0016 section 6): a TEMP one, or one that reads a memory object (as SQL text's
        // recording context sees through views). A view whose language cannot say what it reads stays here too.
        const v = t ? undefined : this.getView(o.table, db);
        if (v) {
          if (this.tempViews.get(v.name.toLowerCase()) === v) return true;
          let deps: Set<string>;
          try {
            deps = this.sourceDeps(v.source);
          } catch {
            return true;
          }
          for (const d of deps) {
            if (this.tempTables.has(d) || this.tempViews.has(d)) return true;
            const r = this.tables.get(d);
            if (r && r.rootPage >= MEM_BASE) return true;
          }
        }
      }
      for (const k in o) if (walk(o[k])) return true;
      return false;
    };
    return walk(bound);
  }

  // ---------------------------------------------------------------- external data (M8)

  /**
   * Run one statement that may read external tables or `read_csv` / `read_json`, returning all
   * rows. Its sources are fetched first (concurrently), then it runs like `query`.
   */
  async queryAsync(sql: string, params?: TextParams, options: { signal?: AbortSignal; language?: string } = {}): Promise<QueryResult> {
    this.checkOpen();
    const st = this.prepare(sql, options);
    return this.runExternal(options.signal, st, () => {
      const r = st.result(params);
      return { columns: r.columns, rows: r.rows, ...(r.graph ? { graph: r.graph } : {}) };
    });
  }

  /** `run` for a statement that may read external data. */
  async runAsync(sql: string, params?: TextParams, options: { signal?: AbortSignal; language?: string } = {}): Promise<RunResult> {
    this.checkOpen();
    const st = this.prepare(sql, options);
    return this.runExternal(options.signal, st, () => st.run(params));
  }

  /** `exec` for statements that may read external data (CREATE EXTERNAL TABLE, materialized views over it, …). */
  async execAsync(sql: string, params?: TextParams, options: { signal?: AbortSignal; language?: string } = {}): Promise<void> {
    this.checkOpen();
    const language = this.textLanguage(options.language);
    const stmts = languagePart(language, 'parse')(sql);
    if (params !== undefined && stmts.length > 1) throw new MisuseError('parameters can only be bound with a single statement');
    for (const ps of stmts) {
      const st = this.statementOf(ps, ps.text, language);
      await this.runExternal(options.signal, st, () => st.run(params));
    }
  }

  /** `withExternal` for the async text API. */
  private runExternal<T>(signal: AbortSignal | undefined, st: Statement, run: () => T): Promise<T> {
    return this.withExternal(signal, st, run);
  }

  /**
   * Load the external sources `st` reads, then `run` it. A source discovered only while running
   * (a view over `read_csv`, a materialized view's query) is loaded and the statement retried; each
   * attempt is atomic, so a retry starts from a clean state.
   */
  /** @internal (also used by the export functions) */
  async withExternal<T>(signal: AbortSignal | undefined, st: PreparedStatement, run: () => T): Promise<T> {
    // `REFRESH … IF CHANGED`, in any language or as a plan: revalidate the view's sources first (HEAD requests,
    // stats), so that the refresh runs only if needed.
    const view = refreshIfChanged(st);
    if (view === null) return this.loadAndRun(signal, st, run);
    const key = view.toLowerCase();
    this.refreshDecisions.set(key, await this.matviewChanged(view, signal));
    try {
      return await this.loadAndRun(signal, st, run);
    } finally {
      this.refreshDecisions.delete(key);
    }
  }

  private async loadAndRun<T>(signal: AbortSignal | undefined, st: PreparedStatement, run: () => T): Promise<T> {
    const held = new Set<string>();
    const load = async (sources: ExternalSource[]): Promise<boolean> => {
      const need = sources.filter((s) => !held.has(s.key));
      if (need.length === 0) return false;
      for (const k of await this.external.acquire(need, signal)) held.add(k);
      return true;
    };
    try {
      // First round: every source known before running, fetched together. `read_csv('…')` calls with
      // constant arguments are found in the statement text (planning needs their columns).
      const first = st instanceof Statement ? this.literalExternalSources(st.parsed) : [];
      try {
        first.push(...st.externalSources);
      } catch (e) {
        if (!(e instanceof AsyncRequiredError)) throw e;
        first.push(...e.sources);
      }
      await load(first);
      for (;;) {
        try {
          await load(st.externalSources);
          // Cancelled (or its tab closed, its transaction rolled back) while a source that ignores
          // the signal was fetched: the statement must not run now.
          if (signal?.aborted) throw new SmaltError('SMALT_INTERRUPT', 'interrupted');
          return run();
        } catch (e) {
          // Retry only when it is new data that is missing (never loop on the same sources).
          if (!(e instanceof AsyncRequiredError) || !(await load(e.sources))) throw e;
        }
      }
    } finally {
      this.external.release([...held]);
    }
  }

  /**
   * Call method `method` of plugin `plugin` (ADR 0012), e.g. `@smaltdb/io`'s importCSV. Plugins
   * export helpers that call this (`importCSV(db, …)`); `session` is the calling client session
   * (`'local'` in-process).
   */
  async callPlugin(plugin: string, method: string, args: unknown[], options: { session?: string; signal?: AbortSignal } = {}): Promise<unknown> {
    this.checkOpen();
    const signal = options.signal;
    const query = async (sql: string, params?: BindParams): Promise<{ columns: string[]; rows: SqlValue[][]; columnTypes: StaticType[] }> => {
      const st = this.prepare(sql);
      return this.withExternal(signal, st, () => ({ columns: st.columns, rows: st.all(params), columnTypes: st.columnTypes }));
    };
    const queryPlan = async (stmt: PlanStatementInput, params?: readonly SqlValue[]): Promise<{ columns: string[]; rows: SqlValue[][]; columnTypes: StaticType[] }> => {
      const st = this.preparePlan(stmt);
      return this.withExternal(signal, st, () => ({ columns: st.columns, rows: st.all(params as BindParams | undefined), columnTypes: st.columnTypes }));
    };
    return this.external.plugins.call({ db: this, session: options.session ?? 'local', signal, query, queryPlan }, plugin, method, args);
  }

  /** The plugins installed in this engine (name and version). */
  get plugins(): readonly { name: string; version: string }[] {
    return this.external.plugins.plugins;
  }

  close(): void {
    if (this.closed) return;
    for (const c of this.activeCursors.all()) c.close();
    this.pager.close();
    this.mem?.close();
    this.spill.close();
    this.closed = true;
  }

  /** A statement by its text, kept: SQL's in `cache`, another language's among its own. */
  private cached(sql: string, language?: string): Statement {
    let cache: Map<string, Statement> | undefined = this.cache;
    if (language !== undefined && language !== 'sql') cache = this.otherCaches.get(language);
    let st = cache !== undefined ? cache.get(sql) : undefined;
    if (st) {
      cache!.delete(sql);
      cache!.set(sql, st);
      return st;
    }
    st = this.prepare(sql, { language });
    // A statement that runs what another of its shape bound to costs little to make again, and an application's
    // statements of one shape seldom have the same text twice: such a text is kept when it comes a second time.
    if (st.runsKept && !this.cameBefore(st.parsed.shape!)) return st;
    // A language's statements are kept once it has one (a name that is not registered has failed above).
    if (cache === undefined) this.otherCaches.set(language!, (cache = new Map()));
    cache.set(sql, st);
    if (cache.size > this.cacheSize) cache.delete(cache.keys().next().value!);
    return st;
  }

  /**
   * Whether a statement of this shape with these values came before, as far as is remembered: by a number made of the
   * shape's hash and its values, in one of 256 places. Two statements may have one number (the second is then kept by
   * its text a run early), and one may give its place to another before it comes again (it is then kept a run late).
   */
  private cameBefore(shape: StatementShape): boolean {
    let h = shape.hash | 0;
    const values = shape.values;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      let x = 0;
      if (typeof v === 'string') {
        const n = v.length;
        x = n;
        // Its end tells most apart: names and ids that count up differ there.
        for (let k = n > 8 ? n - 8 : 0; k < n; k++) x = (Math.imul(x, 31) + v.charCodeAt(k)) | 0;
      } else if (typeof v === 'number') x = (v | 0) ^ ((v * 4096) | 0);
      else if (typeof v === 'bigint') x = Number(BigInt.asIntN(32, v));
      h = (Math.imul(h, 31) + x) | 0;
    }
    // 0 is a place nothing has come to.
    if (h === 0) h = 1;
    const at = h & 255;
    if (this.cameOnce[at] === h) return true;
    this.cameOnce[at] = h;
    return false;
  }
  private readonly cameOnce = new Int32Array(256);

  /** The statements of the registered languages other than SQL, kept by their text: by the language's name. */
  private readonly otherCaches = new Map<string, Map<string, Statement>>();

  private checkOpen(): void {
    if (this.closed) throw new MisuseError('database is closed');
  }

  // ---------------------------------------------------------------- schema

  /**
   * A table by name. Unqualified names see a TEMP table before a main table of the same name;
   * `schema` 'main' or 'temp' asks for that schema's table only.
   */
  getTable(name: string, schema?: string): TableSchema | undefined {
    const lower = name.toLowerCase();
    const s = schema?.toLowerCase();
    // temp.sqlite_schema is the TEMP catalog, a virtual table (see tempSchemaRows).
    if (CATALOG_NAMES.has(lower)) return s === 'temp' ? undefined : this.catalogTable;
    const t = this.tables.get(lower);
    if (s === 'main') return t?.temp ? this.shadowedMain.get(lower) : t;
    if (s === 'temp') return t?.temp ? t : undefined;
    return t;
  }

  /** Main tables currently shadowed by a TEMP table of the same name (reachable as `main.name`). */
  private shadowedMain = new Map<string, TableSchema>();

  private fkInvolvedNow(name: string): boolean {
    const t = this.tables.get(name.toLowerCase());
    if (!t) return false;
    this.fk.sync(this.schemaVersion);
    return this.fk.involved(t);
  }

  /** Writer for user DML: deletions it makes (DELETE, REPLACE conflicts) run foreign-key processing. */
  private writerFor(table: TableSchema): TableWriter {
    // A node table that a graph's writes into its index need empty is written: they are asked again.
    if (this.directWatched.size > 0 && this.directWatched.has(table)) {
      this.directs.clear();
      this.directWatched.clear();
    }
    this.touchTable(table);
    const c = table.columnar;
    // Row tables keep one writer per schema object, reused by later statements (its encoders and buffers cost
    // more to build than a one-row write); one taken by the running statement is busy until it ends.
    const reuse = !c && this.executeDepth > 0;
    if (reuse) {
      const e = this.writers.get(table);
      // CREATE INDEX adds to a table's index list in place: a writer serves only the list it was built for.
      const cached = e !== undefined && e.version === this.schemaVersion && e.indexes === table.indexes && e.count === table.indexes.length ? e.w : undefined;
      if (cached !== undefined && !this.writersBusy.has(cached)) {
        cached.resetStatement();
        this.take(cached);
        return cached;
      }
    }
    const w = c
      ? new ColumnarTableWriter(table, this.pager, (root) => this.tree(root), () => this.storeOf(table, true), this.tree(c.delRoot), (dDelta, dDeleted) => {
          this.columnarTouched.add(table);
          if (dDeleted !== 0) c.delVersion = (c.delVersion ?? 0) + 1;
          if (c.counts) {
            c.counts.delta += dDelta;
            c.counts.deleted += dDeleted;
          }
        })
      : new TableWriter(table, this.pager, (root) => this.tree(root));
    this.writersMade++;
    w.beforeDelete = (row) => {
      if (this.fk.involved(table)) this.fk.beforeDelete(table, row);
      if (this.graphRules.involved(table)) this.graphRules.beforeDelete(table, row);
    };
    // An edge table of an indexed property graph: its rows are also in the graph's index (ADR 0040).
    const roles = c ? undefined : this.graphIndexes.rolesOf(table);
    if (roles) {
      const ix = this.graphIndexes;
      w.graph = {
        inserted: (row, rowid) => ix.inserted(roles, row, rowid),
        updated: (old, next, rowid) => ix.updated(roles, old, next, rowid),
        deleted: (row, rowid) => ix.deleted(roles, row, rowid),
        truncated: () => ix.truncated(roles),
      };
    }
    // A graph's label index table: its entries are also in the graph's index.
    const labelRoles = c ? undefined : this.graphIndexes.labelRolesOf(table);
    if (labelRoles) {
      const ix = this.graphIndexes;
      w.graph = {
        inserted: (row) => ix.labelInserted(labelRoles, row),
        updated: (old, next) => ix.labelUpdated(labelRoles, old, next),
        deleted: (row) => ix.labelDeleted(labelRoles, row),
        truncated: () => ix.labelTruncated(labelRoles),
      };
    }
    // A node or edge table of an indexed graph with a props column: the index may know its rows' maps (ADR 0041).
    const propRoles = c ? undefined : this.graphIndexes.propRolesOf(table);
    if (propRoles) {
      const ix = this.graphIndexes;
      const other = w.graph;
      w.graph = {
        inserted: (row, rowid) => (other?.inserted(row, rowid), ix.propsChanged(propRoles, rowid)),
        updated: (old, next, rowid) => (other?.updated(old, next, rowid), ix.propsUpdated(propRoles, old, next, rowid)),
        deleted: (row, rowid) => (other?.deleted(row, rowid), ix.propsChanged(propRoles, rowid)),
        truncated: () => (other?.truncated(), ix.propsTruncated(propRoles)),
      };
    }
    if (table.history) {
      const get = (name: string): TableSchema => {
        const t = this.tables.get(name.toLowerCase());
        if (!t) throw new SmaltError('SMALT_CORRUPT', `table ${table.name} keeps history, but its history table ${name} is missing`);
        return t;
      };
      const writer = (t: TableSchema) => this.historyWriter(t);
      const now = () => this.pager.nextCommit().id;
      const touched = () => (this.historyTouched = true);
      w.history =
        table.history === 'log'
          ? logHooks(writer(get(logTableName(table.name))), table.columns.length, now, touched)
          : historyHooks(writer(get(sinceTableName(table.name))), writer(get(versionsTableName(table.name))), now, touched);
    }
    w.onDelete = (row) => {
      if (this.fk.involved(table)) this.fk.afterDelete(table, row);
    };
    if (reuse) {
      const e = this.writers.get(table);
      if (e === undefined || this.writersBusy.has(e.w) === false) this.writers.set(table, { w, version: this.schemaVersion, indexes: table.indexes, count: table.indexes.length });
      this.take(w);
    }
    return w;
  }

  /** The running statement takes writer `w`: busy until the statement ends, or the internal plan it runs in. */
  private take(w: TableWriter): void {
    this.writersBusy.add(w);
    this.writersTaken.push(w);
  }

  /**
   * The writer of history table `t`: one, whichever writer of its table reports to it. A table can have several
   * writers at once (a plan run inside a statement that is writing the table takes its own), and a writer remembers
   * the last rowid of its table, so two of them would give a history row the same rowid and the second would replace
   * the first. It serves the schema it was made for: a history table can be given an index, as any table.
   */
  private historyWriter(t: TableSchema): TableWriter {
    const e = this.historyWriters.get(t);
    if (e !== undefined && e.version === this.schemaVersion) return e.w;
    const w = new TableWriter(t, this.pager, (root) => this.tree(root));
    this.historyWriters.set(t, { w, version: this.schemaVersion });
    return w;
  }

  /** History tables' writers (see historyWriter), by schema object. */
  private readonly historyWriters = new WeakMap<TableSchema, { w: TableWriter; version: number }>();

  /** Reusable row-table writers (see writerFor), by schema object: DDL replaces the object. */
  private readonly writers = new WeakMap<TableSchema, { w: TableWriter; version: number; indexes: TableSchema['indexes']; count: number }>();
  private readonly writersBusy = new Set<TableWriter>();
  /** The busy writers in the order they were taken: an internal plan frees the ones it took when it ends. */
  private readonly writersTaken: TableWriter[] = [];
  /** Writers made since the database was opened (tests read it: a writer made for every row is the cost this avoids). */
  private writersMade = 0;

  /** Foreign-key enforcement (on by default; PRAGMA foreign_keys = OFF disables it). */
  private readonly fk = new ForeignKeys({
    getTable: (n) => this.tables.get(n.toLowerCase()),
    allTables: () => [...this.tables.values()].filter((t) => !t.system),
    run: (plan, params) => this.internalPlan(plan, params) ?? [],
    defaultValue: (t, c) => this.tableExprs(t).defaults[c] ?? null,
  });

  /** Property graphs' rules on writes to their tables (ADR 0033, G4; exec/graph-rules.ts). */
  private readonly graphRules = new GraphRules({
    graphs: () => [...this.graphs.values()].map((g) => g.graph),
    getTable: (n) => this.tables.get(n.toLowerCase()),
    schemaVersion: () => this.schemaVersion,
    rowExists: (t, rowid) => this.rowExists(t, rowid),
    nextRowid: (t) => this.writerFor(t).newRowid(),
    run: (plan, params) => this.internalPlan(plan, params) ?? [],
    // Any graph that indexes the table holds its relationships: the first tells.
    connected: (t, byStart, id) => {
      const role = this.graphIndexes.rolesOf(t)?.[0];
      return role === undefined ? undefined : this.graphIndexes.connected(role, byStart, id);
    },
  });

  /** Property graphs' indexes in memory (ADR 0040; exec/graph-index.ts). */
  private readonly graphIndexes: GraphIndexes;

  /** @internal The graph indexes, for tests and benchmarks. */
  get graphIndexState(): GraphIndexes {
    return this.graphIndexes;
  }

  // ---------------------------------------------------------------- a graph's writes into its index (ADR 0042, section 2)

  /** The rows property graphs' indexes hold ahead of their tables (exec/graph-pending.ts). */
  private readonly pending = new GraphPending();
  /** Whether graphs' writes may land in their indexes: a database in memory, unless it was opened without. */
  private readonly writeBehind: boolean;
  /** Each graph's writes into its index, or null where they go to its tables: by name in lower case, for a schema. */
  private readonly directs = new Map<string, { version: number; d: DirectGraph | null }>();
  /** The node tables those writes need empty: a write to one asks again (`writerFor`). */
  private readonly directWatched = new Set<TableSchema>();
  /** Above zero while a statement that writes runs: the tables can be brought up to date inside it. */
  private writing = 0;
  /** A rollback left the log another than the indexes took it for: what is left of it is to be written (`recoverPending`). */
  private pendingRecover = false;
  /** @internal SMALT_GRAPH_INDEX_CHECK for this database (tests turn it off to leave rows ahead of the tables). */
  graphChecks = graphCheckOn();

  /** @internal The rows graph indexes hold ahead of their tables, for tests and benchmarks. */
  get graphPendingState(): GraphPending {
    return this.pending;
  }

  /** @internal Whether a graph's index holds rows its tables have not yet. */
  get behind(): boolean {
    return this.pending.any;
  }

  /**
   * A graph's writes into its index, or null where they go to its tables as the statement runs. Asked for every
   * write: an index that was dropped, or let its property maps go, is not written into.
   */
  private directGraph(name: string): DirectGraph | null {
    if (!this.writeBehind || this.graphIndexes.suspended) return null;
    const key = name.toLowerCase();
    const have = this.directs.get(key);
    if (have !== undefined && have.version === this.schemaVersion && (have.d === null || have.d.valid)) return have.d;
    // Another schema, or another index: what the one before took is written first.
    this.settle();
    const d = this.makeDirect(key);
    this.directs.set(key, { version: this.schemaVersion, d });
    return d;
  }

  /**
   * What takes a graph's writes into its index, when the graph can be written so: its index is held, with its label
   * sets and the property maps of its tables, and its tables are the plain ones a graph is made with. That is: a node
   * table of an id and props, the label index with its unique index, edge tables of a start, an end and props or
   * none, and other node tables with no rows; no history, no copies, no foreign key, no check, no unique index but
   * the label index's, no index but on columns or on a key of props; no table in another graph; and no materialized
   * view in the database (one may read a table and is not told of rows its table has not).
   */
  private makeDirect(key: string): DirectGraph | null {
    const def = this.graphs.get(key)?.graph;
    if (!def || def.history !== undefined || def.nodes.some((n) => n.copy) || this.matviewTables().length > 0) return null;
    let layout: GraphLayout;
    try {
      layout = this.graphLayout(def.name);
    } catch {
      return null;
    }
    const get = (n: string): TableSchema | undefined => this.tables.get(n.toLowerCase());
    const nodeT = get(layout.nodes.table);
    const labelT = get(layout.labels.table);
    const edgeTs = def.edges.map((e) => get(e.table));
    const others = def.nodes.map((n) => get(n.table)).filter((t) => t !== nodeT);
    if (!nodeT || !labelT || edgeTs.includes(undefined) || others.includes(undefined)) return null;
    const all = [nodeT, labelT, ...(edgeTs as TableSchema[]), ...(others as TableSchema[])];
    if (new Set(all).size !== all.length) return null;
    this.fk.sync(this.schemaVersion);
    for (const t of all) {
      if (t.columnar || t.temp || t.history || t.matview || t.system || t.checks.length > 0 || t.foreignKeys.length > 0 || this.fk.involved(t)) return null;
    }
    const names = new Set(all.map((t) => t.name.toLowerCase()));
    for (const [k, other] of this.graphs) {
      if (k === key) continue;
      const g = other.graph;
      if ([...g.nodes.map((n) => n.table), ...g.edges.map((e) => e.table), ...(g.labels ? [g.labels.table] : [])].some((n) => names.has(n.toLowerCase()))) return null;
    }
    // An index on columns, or on a key of a map (`map_get(props, 'k')`, which gives a value or NULL for any map): its
    // keys are computed when the tables are written, and that must not fail.
    const plain = (t: TableSchema, unique?: IndexSchema): boolean =>
      t.indexes.every((x) => (x === unique || !x.unique) && !x.where && x.columns.every((c) => c.column >= 0 || (c.expr?.expr?.k === 'call' && c.expr.expr.fn === 'map_get' && c.expr.expr.args.length === 2 && c.expr.expr.args[1]!.k === 'lit')));
    if (nodeT.columns.length !== 2 || nodeT.rowidAlias !== layout.nodes.id || nodeT.columns[layout.nodes.props]!.type !== 'MAP' || !plain(nodeT)) return null;
    const unique = labelKeyIndex(labelT, layout.labels.node, layout.labels.label);
    if (labelT.columns.length !== 2 || labelT.rowidAlias >= 0 || !unique || !plain(labelT, unique)) return null;
    for (const t of others as TableSchema[]) {
      const c = this.tree(t.rootPage).cursor();
      try {
        if (c.first()) return null;
      } finally {
        c.close();
      }
    }
    // The index, built now if it isn't: with its label sets and the tables' property maps.
    const ix = this.graphIndexes;
    const labelRole = ix.labelRolesOf(labelT)?.find((r) => r.graph.name.toLowerCase() === key);
    if (!labelRole) return null;
    const g = ix.open(labelRole.graph);
    if (g === null || g.labels === null || g.propsOff) return null;
    const mapsOf = (t: TableSchema) => {
      const role = ix.propRolesOf(t)?.find((r) => r.graph === g);
      return role ? ix.propsOf(role) : null;
    };
    const trees = (t: TableSchema): BTree[] => [this.tree(t.rootPage), ...t.indexes.map((x) => this.tree(x.rootPage))];
    // A key of an index on props holds a value of the map and the rowid: props this long have no value that doesn't fit.
    const keyRoom = (ts: readonly BTree[]): number => (ts.length > 1 ? Math.min(...ts.slice(1).map((x) => x.maxKeySize)) - 64 : Infinity);
    const part = (t: TableSchema, props: number, maps: DirectTable['maps']): DirectTable => {
      const ts = trees(t);
      return { table: t, trees: ts, reader: new RecordReader(t.layout, t.recordDefaults), props, maps, maxProps: t.indexes.some((x) => x.columns.some((c) => c.column < 0)) ? keyRoom(ts) : Infinity };
    };
    const nodeMaps = mapsOf(nodeT);
    if (nodeMaps === null) return null;
    const edges: DirectEdge[] = [];
    for (const [i, e] of def.edges.entries()) {
      const t = edgeTs[i]!;
      const start = findColumn(t, e.start);
      const end = findColumn(t, e.end);
      const props = e.props === undefined ? -1 : findColumn(t, e.props);
      const role = ix.rolesOf(t)?.find((r) => r.graph === g);
      if (!role || role.type !== i || role.start !== start || role.end !== end) return null;
      if (t.columns.length !== (props < 0 ? 2 : 3) || t.rowidAlias >= 0 || !plain(t) || (props >= 0 && t.columns[props]!.type !== 'MAP')) return null;
      const maps = props < 0 ? null : mapsOf(t);
      if (props >= 0 && maps === null) return null;
      edges.push({ ...part(t, props, maps), start, end });
    }
    const labelTrees = trees(labelT);
    for (const t of others as TableSchema[]) this.directWatched.add(t);
    return new DirectGraph(key, def.name, g, part(nodeT, layout.nodes.props, nodeMaps), { table: labelT, trees: labelTrees, node: layout.labels.node, maxLabel: Math.floor(keyRoom(labelTrees) / 4) }, edges, this.pending);
  }

  /**
   * Writes the rows graph indexes hold ahead of their tables, inside the statement or transaction that is running:
   * through the tables' writers, with the indexes and the graphs' rules not told (they have them already).
   */
  private settle(): void {
    if (!this.pending.any) return;
    const ix = this.graphIndexes;
    const taken = this.writersTaken.length;
    ix.muted = true;
    this.graphRules.muted = true;
    // The writers are the tables' own, as for a statement's rows.
    this.executeDepth++;
    for (const w of this.settleWriters.values()) w.fresh();
    try {
      this.pending.settle((graph) => this.settleTables(graph));
    } finally {
      ix.muted = false;
      this.graphRules.muted = false;
      this.executeDepth--;
      while (this.writersTaken.length > taken) this.writersBusy.delete(this.writersTaken.pop()!);
    }
    // An index that grew past its limit while it could not be let go is held to it now.
    for (const e of this.directs.values()) if (e.d !== null) ix.settled(e.d.index);
  }

  /**
   * @internal Brings the tables up to date as a statement of its own, before a statement that reads them. Where
   * another statement's cursor is open nothing can be written: that statement is the one to stop and run again.
   */
  settleNow(): void {
    if (!this.pending.any) return;
    if (this.activeCursors.size > 0) {
      PENDING_READ.search = null;
      throw PENDING_READ;
    }
    this.execute(SETTLE, () => undefined);
  }

  /** Whether an index that holds rows ahead of its tables is over its limit. */
  private pendingOver(): boolean {
    for (const e of this.directs.values()) if (e.d !== null && e.d.index.pinned && this.graphIndexes.over(e.d.index)) return true;
    return false;
  }

  /** A rollback took entries from the log, or undid what was written of it: the indexes that took them hold what it has not. */
  private pendingRolledBack(changed: boolean): void {
    if (!changed) return;
    // They are dropped with the rollback, and built again from the tables at their next use.
    for (const e of this.directs.values()) if (e.d !== null) e.d.index.dirty = true;
    this.pendingRecover = true;
  }

  /**
   * After such a rollback, once the schema is loaded again: what is left of the log (rows of earlier commits, or of
   * the open transaction before the savepoint) is written to the tables, which the indexes are built again from.
   */
  private recoverPending(): void {
    if (!this.pendingRecover) return;
    if (this.pending.any) {
      // Nothing is written under an open cursor: what is left waits for the next statement (`executeInner`).
      if (this.activeCursors.size > 0) return;
      this.pendingRecover = false;
      if (this.autocommit) this.execute(SETTLE, () => undefined);
      else this.settle();
    }
    this.pendingRecover = false;
  }

  /** Each graph's tables as its index's rows are written to them, for a schema; `fresh` before each use (the writers are a statement's). */
  private readonly settleWriters = new Map<string, { version: number; tables: SettleTables; fresh: () => void }>();

  /** A graph's tables as its index's rows are written to them (`GraphPending.settle`). */
  private settleTables(key: string): SettleTables {
    const have = this.settleWriters.get(key);
    if (have !== undefined && have.version === this.schemaVersion) return have.tables;
    const made = this.makeSettleTables(key);
    this.settleWriters.set(key, { version: this.schemaVersion, ...made });
    return made.tables;
  }

  private makeSettleTables(key: string): { tables: SettleTables; fresh: () => void } {
    const def = this.graphs.get(key)?.graph;
    if (!def) throw new SmaltError('SMALT_INTERNAL', `no property graph ${key} for the rows its index holds`);
    const layout = this.graphLayout(def.name);
    const table = (n: string): TableSchema => {
      const t = this.tables.get(n.toLowerCase());
      if (!t) throw new SmaltError('SMALT_INTERNAL', `property graph ${def.name}: no table ${n} for the rows its index holds`);
      return t;
    };
    const put = (w: TableWriter, row: SqlValue[], rowid: number | bigint): void => {
      if (w.resolveConflicts(row, rowid, null, undefined)) w.writeRow(row, rowid);
    };
    const setProps = (w: TableWriter, column: number, rowid: number, props: Uint8Array): void => {
      const old = w.readRow(rowid);
      if (old === null) throw new SmaltError('SMALT_INTERNAL', `property graph ${def.name}: row ${rowid} of ${w.table.name}, whose properties its index holds, is not in the table`);
      const next = old.slice();
      next[column] = props;
      w.updateRow(old, rowid, next, rowid);
    };
    const nodeT = table(layout.nodes.table);
    const labelT = table(layout.labels.table);
    const unique = labelKeyIndex(labelT, layout.labels.node, layout.labels.label);
    const uniqueAt = unique ? labelT.indexes.indexOf(unique) : -1;
    let nodeW: TableWriter | undefined;
    let labelW: TableWriter | undefined;
    const labelRow = (node: number, label: string): SqlValue[] => {
      const row: SqlValue[] = [null, null];
      row[layout.labels.node] = node;
      row[layout.labels.label] = label;
      return row;
    };
    let edges: { add(rowid: number, start: number, end: number, props: Uint8Array | null): void; set(rowid: number, props: Uint8Array): void; del(rowid: number): void }[] = [];
    const fresh = (): void => {
      nodeW = labelW = undefined;
      edges = [];
    };
    const tables: SettleTables = {
      node: {
        add: (id, props) => {
          const row: SqlValue[] = [null, null];
          row[layout.nodes.id] = id;
          row[layout.nodes.props] = props;
          put((nodeW ??= this.writerFor(nodeT)), row, id);
        },
        set: (id, props) => setProps((nodeW ??= this.writerFor(nodeT)), layout.nodes.props, id, props),
        del: (id) => void (nodeW ??= this.writerFor(nodeT)).deleteRow(id),
      },
      label: {
        add: (node, label) => {
          const w = (labelW ??= this.writerFor(labelT));
          put(w, labelRow(node, label), w.newRowid());
        },
        del: (node, label) => {
          const w = (labelW ??= this.writerFor(labelT));
          const rowid = uniqueAt < 0 ? null : w.conflictOn(uniqueAt, labelRow(node, label), 0, null);
          if (rowid !== null) w.deleteRow(rowid);
        },
      },
      edge: (at) => {
        let e = edges[at];
        if (e === undefined) {
          const d = def.edges[at]!;
          const t = table(d.table);
          const start = findColumn(t, d.start);
          const end = findColumn(t, d.end);
          const props = d.props === undefined ? -1 : findColumn(t, d.props);
          const w = this.writerFor(t);
          e = edges[at] = {
            add: (rowid, s, f, map) => {
              const row: SqlValue[] = new Array(t.columns.length).fill(null);
              row[start] = s;
              row[end] = f;
              if (props >= 0) row[props] = map;
              put(w, row, rowid);
            },
            set: (rowid, map) => setProps(w, props, rowid, map),
            del: (rowid) => void w.deleteRow(rowid),
          };
        }
        return e;
      },
    };
    return { tables, fresh };
  }

  /** A property graph as the planner reads it for `relationships` (PhysicalEnv.graph). */
  private plannedGraph(name: string): PlannedGraph | undefined {
    const g = this.graphs.get(name.toLowerCase())?.graph;
    if (!g) return undefined;
    const edges = g.edges.map((e) => {
      const table = this.tables.get(e.table.toLowerCase());
      if (!table) throw new SmaltError('SMALT_ERROR', `property graph ${g.name}: no such table: ${e.table}`);
      return { type: e.type, table, start: findColumn(table, e.start), end: findColumn(table, e.end), props: e.props !== undefined ? findColumn(table, e.props) : -1 };
    });
    const ix = this.graphIndexes;
    // The graph's index is every edge table's: the first one's role names it.
    const role = edges.length > 0 ? ix.rolesOf(edges[0]!.table)?.find((r) => r.graph.name.toLowerCase() === g.name.toLowerCase()) : undefined;
    return {
      name: g.name,
      caseSensitive: g.caseSensitive !== false,
      edges,
      indexed: role !== undefined,
      lists: () => {
        const open = role ? ix.open(role.graph) : null;
        return open === null ? null : { out: open.out!, in: open.in! };
      },
      props: (type) => {
        const held = role ? ix.propRolesOf(edges[type]!.table)?.find((r) => r.graph === role.graph) : undefined;
        return held ? ix.propsOf(held) : null;
      },
    };
  }

  /** What the planner needs to answer a label index table from its graph's index (PhysicalEnv.graphLabels). */
  private graphLabels(t: TableSchema): ReturnType<NonNullable<PhysicalEnv['graphLabels']>> {
    const role = this.graphIndexes.labelRolesOf(t)?.[0];
    if (!role) return undefined;
    const ix = this.graphIndexes;
    return { node: role.node, label: role.label, labels: () => ix.open(role.graph)?.labels ?? null };
  }

  /** What the planner needs to read a table's props from its graph's index (PhysicalEnv.graphProps). */
  private graphProps(t: TableSchema): ReturnType<NonNullable<PhysicalEnv['graphProps']>> {
    const role = this.graphIndexes.propRolesOf(t)?.[0];
    if (!role) return undefined;
    const ix = this.graphIndexes;
    return { column: role.column, maps: () => ix.propsOf(role) };
  }

  /**
   * For an index on one key of a node table's props, and no more (`map_get(props, 'k')`), in a database whose
   * graphs' writes may land in their indexes: whether a search of it for a value may read it and the table as they
   * are (PhysicalEnv.graphAhead). True while the table is the node table of a graph written so and every node its
   * index holds ahead of the table has under that key what its row in the table has (`DirectGraph.keyClear`).
   */
  private graphAhead(t: TableSchema, idx: IndexSchema): (() => boolean) | undefined {
    if (!this.writeBehind) return undefined;
    // The key alone: an index with more columns has entries that a change of another of them moves.
    const first = idx.columns.length === 1 ? idx.columns[0]!.expr?.expr : undefined;
    if (first === undefined || first.k !== 'call' || first.fn !== 'map_get' || first.args.length !== 2) return undefined;
    const [of, name] = first.args;
    const role = this.graphIndexes.propRolesOf(t)?.[0];
    if (!role || of!.k !== 'col' || of!.index !== role.column || name!.k !== 'lit' || typeof name!.value !== 'string') return undefined;
    const key = name!.value;
    const component = encodeKey([key]);
    const clear = (): boolean => {
      for (const e of this.directs.values()) {
        const d = e.d;
        if (d !== null && d.nodes.table === t) return e.version === this.schemaVersion && d.valid && d.keyClear(key, component);
      }
      return false;
    };
    const tree = this.tree(idx.rootPage);
    return () => {
      if (clear()) return true;
      if (tree.guard !== null) {
        // The index is behind for this search now. The statement is stopped here, and remembered by the search:
        // the tables are written before a later run of it only if the search could not read the index then either.
        PENDING_READ.search = clear;
        throw PENDING_READ;
      }
      return false;
    };
  }

  /** What the planner needs to read an edge table through its graph's index (PhysicalEnv.graphEdge). */
  private graphEdge(t: TableSchema): ReturnType<NonNullable<PhysicalEnv['graphEdge']>> {
    const role = this.graphIndexes.rolesOf(t)?.[0];
    if (!role) return undefined;
    const ix = this.graphIndexes;
    return {
      type: role.type,
      start: role.start,
      end: role.end,
      lists: (byStart) => {
        const g = ix.open(role.graph);
        return g === null ? null : byStart ? g.out : g.in;
      },
    };
  }

  /** Every row of a table as [column a, column b, rowid]: a graph index of an edge table without an endpoint index. */
  private endpointRows(t: TableSchema, a: number, b: number): SqlValue[][] {
    const access = new TableAccess(this.tree(t.rootPage), new RecordReader(t.layout, t.recordDefaults), t.name, t.rowidAlias);
    access.use(a, 0);
    access.use(b, 1);
    access.useRowid(2);
    const regs: SqlValue[] = [null, null, null];
    const out: SqlValue[][] = [];
    const c = this.tree(t.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        access.loadGeneric(c, regs);
        out.push([regs[0]!, regs[1]!, regs[2]!]);
      }
    } finally {
      c.close();
    }
    return out;
  }

  private readonly rowKey = new Uint8Array(ROWID_KEY_SIZE);

  /**
   * Whether a table has a row, for the graph rules' checks on every row written: a row table's B-tree is asked
   * directly (a writer, made when the table's own is busy writing, would cost more than the check). A columnar table
   * asks its writer, which also looks in its segments.
   */
  private rowExists(t: TableSchema, rowid: number | bigint): boolean {
    if (t.columnar) return this.writerFor(t).rowExists(rowid);
    writeRowidKey(this.rowKey, 0, rowid);
    return this.tree(t.rootPage).has(this.rowKey);
  }

  private internalPrograms = new WeakMap<PlanOp, { version: number; prog: Program }>();
  /** How many rows the write last run by `internalPlan` changed. */
  private internalChanges = 0;

  /**
   * Run an internal statement (foreign-key checks and actions) with positional parameters, inside
   * the current statement: no transaction handling, and changes() is not affected.
   */
  private internalPlan(plan: PlanOp, params: SqlValue[]): SqlValue[][] | null {
    for (;;) {
      let p: Program | undefined;
      try {
        p = this.internalProgram(plan);
        // A plan that writes a table, or one known to read a table that was behind its graph's index: the tables
        // are brought up to date first (ADR 0042, section 2). Any other is stopped at such a table, and runs again.
        if (this.pending.any && (p.exec !== undefined || settlesFirst(p))) this.settleInside(null);
        return this.runInternal(p, params);
      } catch (e) {
        if (e !== PENDING_READ || !this.pending.any) throw e;
        const search = PENDING_READ.search;
        if (p !== undefined) stoppedAt(p, search);
        this.settleInside(search);
      }
    }
  }

  /** An internal plan's program, compiled once for a schema and kept by the plan itself. */
  private internalProgram(plan: PlanOp): Program {
    let c = this.internalPrograms.get(plan);
    if (!c || c.version !== this.schemaVersion) {
      const write = plan.op === 'append' || plan.op === 'update' || plan.op === 'delete';
      const bound = normalizeBound(toBoundStatement(write ? { kind: 'write', plan } : plan, (x) => this.receivedPlan(x)), this.normalizeCatalog);
      c = { version: this.schemaVersion, prog: this.compileBound(bound, paramCount(bound), '') };
      this.internalPrograms.set(plan, c);
    }
    return c.prog;
  }

  /** Brings the tables up to date inside the statement that is running, when it is one that writes. */
  private settleInside(search: (() => boolean) | null): void {
    // A statement that only reads can't write here: it is stopped, and starts again once the tables are written.
    if (this.writing === 0) {
      PENDING_READ.search = search;
      throw PENDING_READ;
    }
    this.settle();
  }

  private runInternal(p: Program, params: SqlValue[]): SqlValue[][] | null {
    const regs: SqlValue[] = new Array(p.regCount).fill(null);
    params.forEach((v, i) => (regs[i] = v));
    const saved = [this.lastChanges, this.total, this.lastRowid] as const;
    // The writers the plan takes are free again when it ends: the next run of it, for the statement's next row,
    // takes them again where it would make its own.
    const taken = this.writersTaken.length;
    try {
      if (p.exec) {
        this.internalChanges = p.exec(regs).changes;
        return null;
      }
      const root = p.plan!.root;
      const out: SqlValue[][] = [];
      try {
        root.open(regs);
        while (root.next()) out.push(p.plan!.outRegs.map((g) => regs[g]));
      } finally {
        root.close();
      }
      return out;
    } finally {
      [this.lastChanges, this.total, this.lastRowid] = saved;
      while (this.writersTaken.length > taken) this.writersBusy.delete(this.writersTaken.pop()!);
    }
  }

  /** @internal Virtual tables for the planner: information_schema views and pragma_*() functions. */
  virtualTable(schema: string | undefined, name: string): { columns: { name: string; type: StaticType }[]; rows: (args: SqlValue[]) => Iterable<SqlValue[]> } | undefined {
    if (schema === undefined && name.toLowerCase() === 'smalt_partials' && this.morsel !== null) {
      // The partial aggregates being merged (morsel parallelism).
      const m = this.morsel;
      const columns = [...Array.from({ length: m.keys }, (_, i) => `k${i}`), ...Array.from({ length: m.width - m.keys }, (_, i) => `a${i}`)];
      // Typed like the partial query's columns: a REAL partial (max(x) = 2.0) stays REAL when merged.
      // Rows are read when the plan runs (merge statements are cached and reused).
      return { columns: columns.map((c, i) => ({ name: c, type: m.types[i] ?? ('any' as StaticType) })), rows: () => this.morsel?.rows ?? [] };
    }
    if (schema === 'information_schema') {
      const vt = informationSchema(name, this.catalogSnapshot());
      return vt && { columns: vt.columns, rows: () => vt.rows() };
    }
    if (schema === 'temp') {
      // temp.sqlite_schema (sqlite_temp_schema): the TEMP catalog, which is never stored.
      if (!CATALOG_NAMES.has(name.toLowerCase())) return undefined;
      const types: StaticType[] = ['text', 'text', 'text', 'int', 'text'];
      return { columns: ['type', 'name', 'tbl_name', 'rootpage', 'sql'].map((c, i) => ({ name: c, type: types[i] })), rows: () => this.tempSchemaRows() };
    }
    // As in SQLite, a schema qualifier on a pragma function (main.pragma_table_info) changes nothing.
    const lower = name.toLowerCase().replace(/^(main|temp)\./, '');
    if (schema === undefined && lower === PATHS_FUNCTION) return this.pathsFunction;
    if (schema === undefined && lower.startsWith(STAGE_ROWS)) {
      // The rows a stage of the running plan that writes a graph holds (exec/graph-write.ts): read when the plan runs.
      const stage = this.stageOwner?.stage(Number(lower.slice(STAGE_ROWS.length)));
      return stage && { columns: stage.types.map((type, i) => ({ name: `c${i}`, type })), rows: () => stage.rows };
    }
    if (schema === undefined && lower === 'list_elements') return LIST_ELEMENTS;
    if (schema === undefined && lower === 'range') return RANGE;
    if (!lower.startsWith('pragma_')) return undefined;
    const pragma = lower.slice('pragma_'.length);
    let current: SqlValue[] = [];
    const p = this.pragmaTable(pragma, () => (current[0] === null || current[0] === undefined ? undefined : String(current[0])));
    if (!p) return undefined;
    return {
      columns: p.columns.map((c) => ({ name: c, type: 'any' as StaticType })),
      rows: (args) => {
        current = args;
        // Unlike PRAGMA, the table-valued form yields no rows for an unknown table.
        try {
          return p.rows();
        } catch (e) {
          if (e instanceof SmaltError && /^no such table/.test(e.message)) return [];
          throw e;
        }
      },
    };
  }

  /** Rows of temp.sqlite_schema, in creation order. rootpage is the root page in the memory store. */
  private tempSchemaRows(): SqlValue[][] {
    const page = (root: number): number => (root >= MEM_BASE ? root - MEM_BASE : root);
    const out: [number, SqlValue[]][] = [];
    const seq = (o: object): number => this.tempSeq.get(o) ?? 0;
    for (const t of this.tempTables.values()) {
      out.push([seq(t), ['table', t.name, t.name, page(t.rootPage), t.sql]]);
      for (const ix of t.indexes) out.push([seq(ix), ['index', ix.name, t.name, page(ix.rootPage), ix.sql ?? null]]);
    }
    for (const v of this.tempViews.values()) out.push([seq(v), ['view', v.name, v.name, 0, v.source.text]]);
    return out.sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  }

  /** A view's query alone, as its language writes it; null when the language cannot (one view must not hide the rest). */
  private viewDefinition(source: Source): string | null {
    const language = registeredLanguage(source.language);
    if (!language?.viewDefinition) return null;
    try {
      return language.viewDefinition(source);
    } catch {
      return null;
    }
  }

  private catalogSnapshot(): CatalogSnapshot {
    for (const t of this.tables.values()) if (t.matview) this.matviewPolicy(t.matview);
    return {
      tables: [...this.tables.values(), ...this.shadowedMain.values()],
      views: [...this.views.values()].map((v) => ({ name: v.name, sql: v.source.text, definition: this.viewDefinition(v.source) })),
      definition: (source) => this.viewDefinition(source),
      viewColumns: (name) => {
        const v = this.views.get(name.toLowerCase());
        if (!v) return null;
        try {
          const { env, catalog } = this.viewCheckEnv();
          const planner = new Planner(env, new Registers(0));
          planner.sqlText = v.source.text;
          const plan = this.planView(v.source, planner, catalog);
          return plan.columns.map((c, i) => ({ name: v.columns?.[i] ?? c.name, declType: c.declType ?? '' }));
        } catch {
          return null;
        }
      },
      functions: [
        ...[...scalarFunctions].map(([name, f]) => ({ name, kind: 'FUNCTION' as const, deterministic: f.deterministic })),
        ...[...aggregateFunctions.keys()].map((name) => ({ name, kind: 'AGGREGATE' as const, deterministic: true })),
      ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      externals: [...this.externals.values()].map((x) => {
        const { location, format, connection, ...rest } = x.options;
        // The format in effect (given, or from the file extension; tsv reads as csv with tabs).
        let fmt: string | null = format === undefined || format === null ? null : String(format).toLowerCase();
        if (fmt === null) {
          try {
            fmt = formatOf(String(location), x.options, x.name, this.external.plugins).name;
          } catch {
            fmt = null;
          }
        }
        return { name: x.name, columns: x.columns, location: String(location), format: fmt, connection: connection === undefined || connection === null ? null : String(connection), options: JSON.stringify(rest) };
      }),
      connections: [...this.connections.values()].map((c) => ({
        name: c.name,
        type: this.external.plugins.connectionType(String(c.options.type ?? 'http')),
        url: c.options.url === undefined || c.options.url === null ? null : String(c.options.url),
        credentials: c.options.credentials === undefined || c.options.credentials === null ? null : String(c.options.credentials),
        options: JSON.stringify(Object.fromEntries(Object.entries(c.options).filter(([k]) => !['type', 'url', 'credentials'].includes(k)))),
      })),
    };
  }

  /** @internal View by name (for the planner); `schema` 'main' or 'temp' asks for that schema's view only. */
  getView(name: string, schema?: string): ViewSchema | undefined {
    const s = schema?.toLowerCase();
    if (s === 'main') return this.views.get(name.toLowerCase());
    if (s === 'temp') return this.tempViews.get(name.toLowerCase());
    return this.tempViews.get(name.toLowerCase()) ?? this.views.get(name.toLowerCase());
  }

  /**
   * A view as a language reads it (BindContext.getView): with `reshaped` when its query no longer gives exactly its
   * interface (ADR 0027): a column's type changed losslessly, or a view over `*` gained a column. A language that binds
   * the view's text itself then reads the interface's columns, converted (`conversion`). Worked out once per schema.
   */
  private languageView(name: string, schema?: string): (ViewSchema & { reshaped?: true }) | undefined {
    const v = this.getView(name, schema);
    if (!v?.interface) return v;
    let r = this.reshapedViews.get(v);
    if (r?.version !== this.schemaVersion) {
      let reshaped = false;
      try {
        const now = this.boundInterface(v);
        reshaped = now.length !== v.interface.length || now.some((c, i) => c.type !== v.interface![i]!.type);
      } catch {
        // A view that doesn't bind is reported where it is read.
      }
      this.reshapedViews.set(v, (r = { version: this.schemaVersion, reshaped }));
    }
    return r.reshaped ? { ...v, reshaped: true } : v;
  }

  private reshapedViews = new WeakMap<ViewSchema, { version: number; reshaped: boolean }>();

  tableNames(): string[] {
    return [...this.tables.values()].map((t) => t.name);
  }

  /**
   * The logical catalog (ADR 0016 section 7): tables, views and functions described in plan terms, the settings that
   * change what a statement means, and the engine's help for building plans.
   */
  get catalog(): Catalog {
    return (this.logical ??= logicalCatalog({
      tables: () => [...this.tables.values(), ...this.shadowedMain.values()].filter((t) => !t.system && !/^(smalt|sqlite)_/i.test(t.name)),
      externals: () => [...this.externals.values()],
      connections: () => [...this.connections.values()],
      graphs: () => [...this.graphs.values()],
      views: () => [...[...this.tempViews.values()].map((v) => ({ ...v, temp: true })), ...[...this.views.values()].map((v) => ({ ...v, temp: false }))],
      settings: () => ({ foreignKeys: this.fk.enabled, workMem: this.spill.workMem, matviewRewrite: this.matviewRewriteOn, parallelAggregates: this.parallelAggregates }),
      schemaVersion: () => this.schemaVersion,
      funcCtx: this,
    }));
  }

  private logical: Catalog | null = null;

  private loadSchema(): void {
    this.tables.clear();
    this.indexes.clear();
    this.views.clear();
    this.connections.clear();
    this.graphs.clear();
    this.externals.clear();
    this.catalogEntries.clear();
    this.catalogTable = { ...tableSchemaFromDef(SYSTEM_TABLES.smalt_schema, systemTableText('smalt_schema'), this.pager.catalogRoot).table, system: true };
    // Opening parses nothing: objects are read from their stored definitions (catalog/stored.ts).
    const rows = this.scanCatalog();
    const defs = this.scanDefinitions();
    const def = <K extends StoredDef['kind']>(key: string, kind: K): Extract<StoredDef, { kind: K }> => {
      const d = defs.get(key);
      if (!d) throw new SmaltError('SMALT_CORRUPT', `missing definition of ${key}`);
      const v = decodeDef(d, key);
      if (v.kind !== kind) throw new SmaltError('SMALT_CORRUPT', `definition of ${key} is a ${v.kind}, not a ${kind}`);
      return v as Extract<StoredDef, { kind: K }>;
    };
    const autoRoots = new Map<string, number>();
    for (const r of rows) if (r.type === 'index' && r.sql === null) autoRoots.set(r.name.toLowerCase(), r.rootpage);
    const columnarTables = new Set<string>();
    for (const r of rows) {
      if (r.type === 'connection') {
        const c = def(connectionKey(r.name), 'connection');
        this.catalogEntries.set(connectionKey(r.name), { type: 'connection', name: r.name, rowid: r.rowid });
        this.connections.set(r.name.toLowerCase(), { name: r.name, options: { ...c.options }, sql: r.sql!, ...(c.language !== undefined ? { language: c.language } : {}), ...(isDescribed(c) ? { described: true } : {}) });
        continue;
      }
      if (r.type === 'graph') {
        const g = def(graphKey(r.name), 'graph');
        this.catalogEntries.set(graphKey(r.name), { type: 'graph', name: r.name, rowid: r.rowid });
        this.graphs.set(r.name.toLowerCase(), { graph: g.graph, sql: r.sql!, ...(g.language !== undefined ? { language: g.language } : {}), ...(isDescribed(g) ? { described: true } : {}) });
        continue;
      }
      this.catalogEntries.set(r.name.toLowerCase(), { type: r.type as CatalogEntry['type'], name: r.name, rowid: r.rowid });
      if (r.type === 'external') {
        const x = def(r.name.toLowerCase(), 'external');
        this.externals.set(r.name.toLowerCase(), { name: r.name, columns: x.columns.map((c) => ({ name: c.name, declType: c.declaredType, ...(c.type && isFormatType(c.type) ? { type: c.type } : {}) })), options: { ...x.options }, sql: r.sql!, ...(x.language !== undefined ? { language: x.language } : {}), ...(isDescribed(x) ? { described: true } : {}) });
        continue;
      }
      if (r.type === 'view') {
        const v = def(r.name.toLowerCase(), 'view');
        this.views.set(r.name.toLowerCase(), { name: r.name, source: { language: v.language, text: r.sql! }, ...(v.columns ? { columns: [...v.columns] } : {}), ...viewInterfaceFields(v) });
        continue;
      }
      if (r.type !== 'table') continue;
      const stored = isSystemTable(r.name) ? undefined : def(r.name.toLowerCase(), 'table');
      const t = stored ? stored.table : SYSTEM_TABLES[r.name.toLowerCase() as SystemTableName];
      if (t.storage === 'columnar') columnarTables.add(r.name.toLowerCase());
      const { table, implicitIndexes } = tableSchemaFromDef(t, r.sql!, r.rootpage);
      if (isSystemTable(r.name)) {
        table.system = true;
        table.described = true; // defined in code: its text, old or new, is never a language's to edit
      }
      if (stored?.language !== undefined && stored.language !== 'sql') table.language = stored.language;
      if (isDescribed(stored)) table.described = true;
      implicitIndexes.forEach((spec, i) => {
        const name = autoIndexName(table.name, i + 1);
        const root = autoRoots.get(name.toLowerCase());
        if (root === undefined) throw new SmaltError('SMALT_CORRUPT', `missing automatic index ${name}`);
        const idx: IndexSchema = { name, table: table.name, rootPage: root, columns: spec.columns, unique: true, origin: spec.origin, constraintName: spec.constraintName, onConflict: spec.onConflict };
        table.indexes.push(idx);
        this.indexes.set(name.toLowerCase(), idx);
      });
      this.tables.set(table.name.toLowerCase(), table);
    }
    this.loadMatviews(rows.filter((r) => r.type === 'matview'), (key) => def(key, 'matview'));
    this.loadColumnar(columnarTables);
    this.loadHorizons();
    for (const r of rows) {
      if (r.type !== 'index' || r.sql === null) continue;
      const table = this.tables.get(r.tbl_name.toLowerCase());
      if (!table) throw new SmaltError('SMALT_CORRUPT', `index ${r.name} references missing table ${r.tbl_name}`);
      let root = r.rootpage;
      if (root === MEM_BASE) {
        // Index of a memory-resident view: its runtime root (an empty tree after reopening).
        const mv = this.memViews.get(table.name.toLowerCase());
        root = mv?.indexRoots.get(r.name.toLowerCase()) ?? this.createTree(true);
        mv?.indexRoots.set(r.name.toLowerCase(), root);
      }
      const idx = indexSchemaFromDef(def(r.name.toLowerCase(), 'index').index, r.sql, table, root);
      this.prepareIndex(table, idx, true);
      table.indexes.push(idx);
      this.indexes.set(idx.name.toLowerCase(), idx);
    }
    // TEMP tables live outside the catalog: re-add them (they shadow main tables of the same name).
    this.shadowedMain.clear();
    for (const [lower, t] of this.tempTables) {
      const main = this.tables.get(lower);
      if (main) this.shadowedMain.set(lower, main);
      this.tables.set(lower, t);
      for (const idx of t.indexes) this.indexes.set(idx.name.toLowerCase(), idx);
    }
    this.loadStats();
    this.schemaVersion++;
  }

  private scanCatalog(): { rowid: number | bigint; type: string; name: string; tbl_name: string; rootpage: number; sql: string | null }[] {
    const tree = new BTree(this.pager, this.pager.catalogRoot);
    const reader = new RecordReader(this.catalogTable.layout);
    const out = [];
    const c = tree.cursor();
    for (let ok = c.first(); ok; ok = c.next()) {
      c.loadValue();
      reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
      c.loadKey();
      out.push({
        rowid: readRowidKey(c.keyBytes, c.keyOffset),
        type: reader.column(0) as string,
        name: reader.column(1) as string,
        tbl_name: reader.column(2) as string,
        rootpage: Number(reader.column(3)),
        sql: reader.column(4) as string | null,
      });
    }
    c.close();
    return out;
  }

  private catalogWriter(): TableWriter {
    return new TableWriter(this.catalogTable, this.pager, (root) => this.tree(root));
  }

  /** Add a catalog row, and the object's definition (`def`; none for system tables and automatic indexes). */
  private addCatalogRow(type: string, name: string, tblName: string, root: number, sql: string | null, key = name.toLowerCase(), def?: StoredDef): void {
    const w = this.catalogWriter();
    const rowid = w.newRowid();
    w.writeRow([type, name, tblName, root, sql], rowid);
    this.catalogEntries.set(key, { type: type as CatalogEntry['type'], name, rowid });
    if (def) this.writeDefinition(key, def);
  }

  private removeCatalogRow(name: string, key = name.toLowerCase()): void {
    const e = this.catalogEntries.get(key);
    if (!e) return;
    this.catalogWriter().deleteRow(e.rowid);
    this.catalogEntries.delete(key);
    this.deleteDefinition(key);
  }

  /** Rows of smalt_definition by key (rebuilt when the schema is read). */
  private definitionRows = new Map<string, number | bigint>();

  /**
   * The stored definitions by key, as text. Their table is not in the catalog (`sqlite_schema` does not list it): its
   * root is in the database header.
   */
  private scanDefinitions(): Map<string, StoredText> {
    this.definitionRows = new Map();
    const out = new Map<string, StoredText>();
    const root = this.pager.definitionRoot;
    if (root === 0) return out;
    const reader = new RecordReader(this.definitionTable().layout);
    const c = new BTree(this.pager, root).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        c.loadKey();
        const key = String(reader.column(0));
        const exprs = reader.column(2);
        out.set(key, { def: String(reader.column(1)), exprs: exprs === null ? null : String(exprs) });
        this.definitionRows.set(key, readRowidKey(c.keyBytes, c.keyOffset));
      }
    } finally {
      c.close();
    }
    return out;
  }

  /** The definitions table's schema (its tree is created with the database). */
  private definitionTable(): TableSchema {
    const root = this.pager.definitionRoot;
    if (this.defTable?.rootPage !== root) this.defTable = { ...tableSchemaFromDef(SYSTEM_TABLES.smalt_definition, systemTableText('smalt_definition'), root).table, system: true };
    return this.defTable;
  }

  private defTable: TableSchema | null = null;

  /** Store an object's definition under its catalog key (replacing the one there). */
  private writeDefinition(key: string, def: StoredDef): void {
    const w = this.definitionWriter();
    const old = this.definitionRows.get(key);
    if (old !== undefined) w.deleteRow(old);
    const rowid = w.newRowid();
    const text = encodeDef(def);
    w.writeRow([key, text.def, text.exprs], rowid);
    this.definitionRows.set(key, rowid);
  }

  private deleteDefinition(key: string): void {
    const old = this.definitionRows.get(key);
    if (old === undefined) return;
    this.definitionWriter().deleteRow(old);
    this.definitionRows.delete(key);
  }

  /** A writer for the definitions table (kept: DDL writes a definition per object), its rowid cache cleared. */
  private definitionWriter(): TableWriter {
    const table = this.definitionTable();
    if (this.defWriter?.table !== table) this.defWriter = new TableWriter(table, this.pager, (root) => this.tree(root));
    this.defWriter.resetStatement();
    return this.defWriter;
  }

  private defWriter: TableWriter | null = null;


  private schemaChanged(): void {
    this.pager.schemaCookie = (this.pager.schemaCookie + 1) >>> 0;
    this.schemaVersion++;
  }

  // ---------------------------------------------------------------- compilation

  /**
   * @internal The physical plan of a SELECT, as `compile` makes it, with the plans of subqueries run from
   * inside expressions and the planner's row estimates. For test/plan-shapes.test.ts.
   */
  planOf(sql: string): { root: Operator; columns: { name: string; type: StaticType }[]; subplans: readonly { label: string; root: Operator }[]; estimates: WeakMap<Operator, number> } {
    this.checkOpen();
    const ps = this.parseOneSql(sql);
    const b = this.receivedBound(ps.bind(this.bindContext()) as BoundStatement);
    if (b.kind !== 'query') throw new MisuseError('planOf takes a SELECT statement');
    const bound: BoundQuery = b;
    const planner = new Planner(this.plannerDeps(this.rewritePolicy(bound)), new Registers(ps.paramCount));
    planner.sqlText = ps.text;
    const plan = this.planQuery(bound, planner);
    return { root: plan.root, columns: plan.columns.map((c) => ({ name: c.name, type: c.type })), subplans: planner.subplans, estimates: planner.estimates };
  }

  /**
   * The plan statement a language binds `text` to, without running it (ADR 0022): what it submits to the engine, as
   * plan data, before the engine's own rewrites. The language is the database's (SQL unless another is registered as
   * the default). The result can be shown, stored, or run with `queryPlan`.
   */
  boundPlan(text: string): PlanStatementInput {
    this.checkOpen();
    return toPlanStatement(this.parseOneSql(text).bind(this.bindContext()) as BoundStatement);
  }

  /** What the SQL front end (ADR 0014, step 5) reads of the catalog (it reads the database's state when called). */
  /**
   * A plan from a language as the engine receives it: validated (plan/validate.ts) before it is planned. With
   * SMALT_PLAN_ROUNDTRIP=1 (tests) it goes through its JSON form first (plan/codec.ts), so the suites check that a
   * decoded plan plans and runs as the original.
   */
  private received<T extends { plan: PlanOp }>(fe: T): T {
    const r = roundTripOn() ? { ...fe, plan: planFromJSON(planToJSON(fe.plan)) } : fe;
    validatePlan(r.plan, this.validateCatalog);
    // A language's plan may hold operations the planner plans only after rewriting (sample, pivot, explode, as-of
    // joins, …), as plan statements do (smaltdb ADR 0022). Plans without them are left exactly as given.
    if (!needsRewrite(r.plan)) return r;
    const write = r.plan.op === 'append' || r.plan.op === 'update' || r.plan.op === 'delete';
    return { ...r, plan: write ? normalizeWrite(r.plan, this.normalizeCatalog) : normalizePlan(r.plan, this.normalizeCatalog) };
  }

  /** A table's column types as plans read them (rewrites that read the catalog: `asOf`). */
  private readonly tableTypes: TableTypes = (t, db) => this.getTable(t, db)?.columns.map((c) => (c.rowidAlias ? 'int' : planTypeOfStorage(c.type, c.declaredType)));
  private readonly normalizeCatalog: NormalizeCatalog = {
    types: this.tableTypes,
    history: (t, db) => this.getTable(t, db)?.history,
    searchable: (name, db, a, b) => {
      const t = db === 'temp' ? undefined : this.tables.get(name.toLowerCase());
      if (!t || t.temp || t.columnar || !endpointIndex(t, a, b) || !endpointIndex(t, b, a)) return false;
      // An edge table of a property graph, by its two endpoints: the graph's rules keep them node ids.
      for (const g of this.graphs.values()) {
        for (const e of g.graph.edges) {
          if (e.table.toLowerCase() !== name.toLowerCase()) continue;
          const ends = [findColumn(t, e.start), findColumn(t, e.end)];
          if (ends.includes(a) && ends.includes(b) && a !== b) return true;
        }
      }
      return false;
    },
    graph: (name) => {
      const g = this.graphs.get(name.toLowerCase())?.graph;
      if (!g) return undefined;
      const edges = g.edges.map((e) => {
        const t = this.tables.get(e.table.toLowerCase());
        if (!t) throw new SmaltError('SMALT_ERROR', `property graph ${g.name}: no such table: ${e.table}`);
        return { type: e.type, table: t.name, start: findColumn(t, e.start), end: findColumn(t, e.end), props: e.props !== undefined ? findColumn(t, e.props) : -1 };
      });
      return { caseSensitive: g.caseSensitive !== false, edges };
    },
  };

  /** The searches `smalt_paths` has run, by what they walk (its third argument), for the current schema. */
  private pathSearches = new Map<string, { version: number; ways: { edge: number; table: TableSchema; from: number; tree: BTree }[]; minHops: number; maxHops: number | undefined; target: boolean }>();

  /**
   * `smalt_paths(start, target, what)`: the rows of a path search (exec/graph-paths.ts), which the rewrite of a `paths`
   * operation calls for each of its input rows (exec/plan-normalize.ts). `what` is the rewrite's own description of the
   * edge tables and bounds; the function is not for plans to call.
   */
  private readonly pathsFunction = {
    columns: [
      { name: 'end', type: 'int' as StaticType },
      { name: 'hops', type: 'int' as StaticType },
      { name: 'path', type: PATH_TYPE as StaticType },
    ],
    rows: (args: SqlValue[]): Iterable<SqlValue[]> => {
      const what = String(args[2]);
      let s = this.pathSearches.get(what);
      if (!s || s.version !== this.schemaVersion) {
        const w = JSON.parse(what) as { edges: { table: string; start: number; end: number }[]; direction: 'out' | 'in' | 'both'; minHops: number; maxHops?: number; target: boolean };
        const ways: { edge: number; table: TableSchema; from: number; tree: BTree }[] = [];
        w.edges.forEach((e, edge) => {
          const table = this.tables.get(e.table.toLowerCase());
          const pairs: [number, number][] = w.direction === 'out' ? [[e.start, e.end]] : w.direction === 'in' ? [[e.end, e.start]] : [[e.start, e.end], [e.end, e.start]];
          for (const [from, to] of pairs) {
            const idx = table && endpointIndex(table, from, to);
            if (!table || !idx) throw new SmaltError('SMALT_ERROR', `${PATHS_FUNCTION}: ${e.table} has no index on its endpoints`);
            ways.push({ edge, table, from, tree: this.tree(idx.rootPage) });
          }
        });
        if (this.pathSearches.size >= 256) this.pathSearches.clear();
        this.pathSearches.set(what, (s = { version: this.schemaVersion, ways, minHops: w.minHops, maxHops: w.maxHops, target: w.target }));
      }
      // The graph's index, where it has one now; a table outside it is read from its endpoint index.
      const ix = this.graphIndexes;
      const ways = s.ways.map((way) => {
        const role = ix.rolesOf(way.table)?.[0];
        const g = role ? ix.open(role.graph) : null;
        return { edge: way.edge, tree: way.tree, lists: g === null || !role ? null : way.from === role.start ? g.out : g.in, type: role?.type ?? 0 };
      });
      return searchPaths({ ways, minHops: s.minHops, maxHops: s.maxHops, target: s.target }, args[0] ?? null, args[1] ?? null);
    },
  };

  /** FunctionContext: a history table's horizon now (`history_horizon`). */
  historyHorizon(table: string): number {
    return this.horizons.get(table.toLowerCase()) ?? 0;
  }

  /** History tables' horizons (smalt_history; ADR 0033, decision 16): reading before them is an error. */
  private horizons = new Map<string, number>();

  private loadHorizons(): void {
    this.horizons = new Map();
    const t = this.tables.get('smalt_history');
    if (!t) return;
    const reader = new RecordReader(t.layout, t.recordDefaults);
    const c = this.tree(t.rootPage).cursor();
    for (let ok = c.first(); ok; ok = c.next()) {
      c.loadValue();
      reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
      this.horizons.set(String(reader.column(0)).toLowerCase(), Number(reader.column(1)));
    }
    c.close();
  }

  /**
   * Forget history (ADR 0033, decision 16): drop what no read as of `before` or later needs (versions that ended by
   * then; log entries of commits up to it), and record the horizon, below which `asOf` is an error.
   */
  private forgetHistory(stmt: Extract<BoundStatement, { action: 'forget' }>, at: SqlValue): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    if (at === null) return none;
    if (typeof at !== 'number' && typeof at !== 'bigint') throw new SmaltError('SMALT_MISMATCH', 'forget: expected a commit id or a time, a number');
    let before = Number(at);
    if ('time' in stmt.before) {
      const commits = this.tables.get('smalt_commits');
      let last = 0;
      if (commits) {
        const reader = new RecordReader(commits.layout, commits.recordDefaults);
        const c = this.tree(commits.rootPage).cursor();
        for (let ok = c.first(); ok; ok = c.next()) {
          c.loadValue();
          reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
          if (Number(reader.column(1)) <= before) last = Math.max(last, Number(reader.column(0)));
        }
        c.close();
      }
      before = last;
    }
    let targets = [...this.tables.values()].filter((t) => t.history);
    if (stmt.table !== undefined) {
      const t = this.getTable(stmt.table, 'main');
      if (!t) throw new SmaltError('SMALT_ERROR', `no such table: ${stmt.table}`);
      if (!t.history) throw new SmaltError('SMALT_ERROR', `table ${t.name} keeps no history`);
      targets = [t];
    }
    if (targets.length === 0 || before <= 0) return none;
    if (!this.tables.has('smalt_history')) this.createTable(systemTableOp('smalt_history'), true);
    const hist = this.tables.get('smalt_history')!;
    const histWriter = new TableWriter(hist, this.pager, (root) => this.tree(root));
    let dropped = 0;
    for (const t of targets) {
      // Versions that ended by then ($to, column 2), or log entries of commits up to it ($commit, column 0).
      const [name, column] = t.history === 'log' ? [logTableName(t.name), 0] : [versionsTableName(t.name), 2];
      const h = this.tables.get(name.toLowerCase());
      if (!h) continue;
      const reader = new RecordReader(h.layout, h.recordDefaults);
      const gone: (number | bigint)[] = [];
      const c = this.tree(h.rootPage).cursor();
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        if (Number(reader.column(column)) <= before) {
          c.loadKey();
          gone.push(readRowidKey(c.keyBytes, c.keyOffset));
        }
      }
      c.close();
      const w = new TableWriter(h, this.pager, (root) => this.tree(root));
      for (const id of gone) w.deleteRow(id);
      dropped += gone.length;
      // The horizon only moves forward.
      const key = t.name.toLowerCase();
      const next = Math.max(this.horizons.get(key) ?? 0, before);
      const r = new RecordReader(hist.layout, hist.recordDefaults);
      const hc = this.tree(hist.rootPage).cursor();
      let existing: number | bigint | null = null;
      for (let ok = hc.first(); ok; ok = hc.next()) {
        hc.loadValue();
        r.reset(hc.valueBytes, hc.valueOffset, hc.valueLength);
        if (String(r.column(0)).toLowerCase() === key) {
          hc.loadKey();
          existing = readRowidKey(hc.keyBytes, hc.keyOffset);
        }
      }
      hc.close();
      histWriter.writeRow([t.name, next], existing ?? histWriter.newRowid());
      this.horizons.set(key, next);
    }
    // Plans read the horizon when they are made: make them again.
    this.dirtySchema = true;
    this.schemaChanged();
    return { changes: dropped, lastInsertRowid: this.lastRowid };
  }

  private readonly validateCatalog: ValidateCatalog = {
    tableColumns: (name, db) => this.getTable(name, db)?.columns.length ?? this.viewWidth(name, db),
    tableHistory: (name, db) => this.getTable(name, db)?.history,
    sourceColumns: (kind, name, schema) => {
      if (kind === 'external' || (kind === 'function' && this.external.plugins.isExternalFunction(name))) return 'data';
      return this.virtualTable(kind === 'virtual' ? schema : undefined, name)?.columns.length;
    },
    graph: (name) => {
      const g = this.graphs.get(name.toLowerCase())?.graph;
      return g ? { types: g.edges.map((e) => e.type), caseSensitive: g.caseSensitive !== false, history: g.history !== undefined } : undefined;
    },
  };

  /** The number of columns of view `name`: its declared column names, or its query's columns, bound by its language. */
  private viewWidth(name: string, schema?: string): number | undefined {
    const v = this.getView(name, schema);
    if (!v) return undefined;
    return v.columns?.length ?? v.interface?.length ?? languagePart(this.languageOf(v.source.language), 'bindView')(v.source, this.bindContext()).columns.length;
  }

  /**
   * `plan` with each `scan` of a view replaced by the view's query, bound by its language now (views are bound late, by
   * name: ADR 0016 section 6), and the scanned columns taken from it. A view's query may itself scan views.
   */
  private expandViews(plan: PlanOp, depth = 0): PlanOp {
    const walk = (x: unknown): unknown => {
      if (x === null || typeof x !== 'object' || ArrayBuffer.isView(x)) return x; // data (values' columns, blobs) holds no plans
      if (Array.isArray(x)) {
        let out: unknown[] | undefined;
        for (let i = 0; i < x.length; i++) {
          const r = walk(x[i]);
          if (r !== x[i]) (out ??= x.slice())[i] = r;
        }
        return out ?? x;
      }
      const o = x as Record<string, unknown>;
      if (o.k === 'native') return x;
      if (o.op === 'scan') return this.viewScan(o as unknown as Extract<PlanOp, { op: 'scan' }>, depth) ?? x;
      let out: Record<string, unknown> | undefined;
      for (const key in o) {
        if (key === 'origin') continue;
        const r = walk(o[key]);
        if (r !== o[key]) (out ??= { ...o })[key] = r;
      }
      return out ?? x;
    };
    return walk(plan) as PlanOp;
  }

  /** `b` with the views its plans scan expanded (`expandViews`); as it is when there are none. */
  private boundWithViews(b: BoundStatement): BoundStatement {
    if (this.views.size === 0 && this.tempViews.size === 0) return b;
    switch (b.kind) {
      case 'query':
      case 'write': {
        const plan = this.expandViews(b.plan);
        return plan === b.plan ? b : ({ ...b, plan } as BoundStatement);
      }
      case 'explain': {
        const plan = this.expandViews(b.query.plan);
        return plan === b.query.plan ? b : { ...b, query: { ...b.query, plan } };
      }
      default:
        return b;
    }
  }

  /** A `scan` of a view as the view's query (null: it scans a table). */
  private viewScan(scan: Extract<PlanOp, { op: 'scan' }>, depth: number): PlanOp | null {
    if (this.getTable(scan.table, scan.db)) return null;
    const v = this.getView(scan.table, scan.db);
    if (!v) return null;
    if (depth > 64) throw new SmaltError('SMALT_ERROR', `view ${v.name} reads itself, or views nested too deeply`);
    if (scan.columns.some((c) => c < 0)) throw new SmaltError('SMALT_ERROR', `view ${v.name} has no rowid`);
    const bound = this.received(languagePart(this.languageOf(v.source.language), 'bindView')(v.source, this.bindContext()));
    const query = this.expandViews(bound.plan, depth + 1);
    // A column whose type changed losslessly since the view's interface was captured gives the interface's type.
    const exprs = scan.columns.map((c): PlanExpr => {
      const col: PlanExpr = { k: 'col', input: 0, index: c, depth: 0, type: 'any', collation: 'binary' };
      const want = v.interface?.[c]?.type;
      const now = bound.columns[c]?.type;
      const fn = want !== undefined && now !== undefined && now !== want ? conversion(now, want)?.fn : undefined;
      return fn ? { k: 'call', fn, args: [{ ...col, type: now! }], type: want! } : col;
    });
    return normalizePlan({ op: 'project', input: query, exprs, ...(scan.origin !== undefined ? { origin: scan.origin } : {}) }, this.normalizeCatalog);
  }

  /** The logical catalog languages bind against (plan/bind-context.ts): the planner's tables, views and sources. */
  private bindContext(): BindContext {
    return (this.bindCtx ??= {
      table: (n, schema) => this.described(this.plannedTable(n, schema)),
      writeTable: (n, schema) => this.described(this.targetTable(n, schema))!,
      indexTable: (n, schema) => this.described(this.indexTarget(n, schema))!,
      getView: (n, schema) => this.languageView(n, schema),
      isExternal: (n) => this.externals.has(n.toLowerCase()),
      externalColumns: (n) => this.externalTableScan(n)?.columns,
      externalFunctionColumns: (n, args, named) => this.externalFunctionScan(n, args, named)?.columns,
      isExternalFunction: (n) => this.external.plugins.isExternalFunction(n),
      virtualTable: (schema, n) => this.virtualTable(schema, n),
      catalog: this.catalog,
      funcCtx: this,
    });
  }

  private bindCtx: BindContext | null = null;

  /** `t` as the catalog describes it, kept while the schema is unchanged (CREATE INDEX changes a table in place). */
  private described(t: TableSchema | undefined): CatalogTable | undefined {
    if (!t) return undefined;
    const hit = this.descriptions.get(t);
    if (hit && hit.version === this.schemaVersion && hit.indexes === t.indexes.length) return hit.table;
    const table = describeTable(t);
    this.descriptions.set(t, { version: this.schemaVersion, indexes: t.indexes.length, table });
    return table;
  }

  private readonly descriptions = new WeakMap<TableSchema, { version: number; indexes: number; table: CatalogTable }>();

  /** The environment that checks a view still plans after a schema change: tables and views only, no sources. */
  private viewCheckEnv(): { env: PhysicalEnv; catalog: BindContext } {
    const getTable = (n: string): TableSchema | undefined => this.getTable(n);
    return {
      env: {
        getTable,
        openTree: (root) => this.tree(root),
        funcCtx: this,
        state: this.state,
        // External sources, where their data is loaded (AsyncRequiredError otherwise).
        externalTable: (n) => this.externalTableScan(n),
        externalFunction: (n, args, named) => (this.external.plugins.isExternalFunction(n) ? this.externalFunctionScan(n, args, named) : undefined),
      },
      catalog: {
        table: (n) => this.described(getTable(n)),
        writeTable: (n, schema) => this.described(this.targetTable(n, schema))!,
        indexTable: (n, schema) => this.described(this.indexTarget(n, schema))!,
        getView: (n) => this.getView(n),
        isExternal: (n) => this.externals.has(n.toLowerCase()),
        externalColumns: (n) => this.externalTableScan(n)?.columns,
        externalFunctionColumns: (n, args, named) => this.externalFunctionScan(n, args, named)?.columns,
        isExternalFunction: (n) => this.external.plugins.isExternalFunction(n),
        virtualTable: (schema, n) => this.virtualTable(schema, n),
        catalog: this.catalog,
        funcCtx: this,
      },
    };
  }

  /** A table the planner reads: a materialized view must have been populated. */
  private plannedTable(name: string, schema?: string): TableSchema | undefined {
    const t = this.getTable(name, schema);
    if (t?.matview && !t.matview.populated) {
      throw new SmaltError('SMALT_ERROR', `materialized view "${t.name}" has not been populated (use REFRESH MATERIALIZED VIEW)`);
    }
    return t;
  }

  /**
   * A top-level SELECT through the plan layer (ADR 0014), against `catalog` (the planner's tables), with
   * materialized-view matching on its plan under the statement's policy (exec/plan-mv-match.ts).
   */
  private planView(source: Source, planner: Planner, catalog: BindContext = this.bindContext(), iface?: readonly ViewInterfaceColumn[]): QueryPlan {
    const bound = this.received(languagePart(this.languageOf(source.language), 'bindView')(source, catalog));
    const fe = iface ? asInterface(bound, iface) : bound;
    const rewrite = planner.env.rewritePlan;
    const p = planner.planPlan(rewrite ? rewrite(fe.plan) : fe.plan, fe.columns);
    if (!p) throw new SmaltError('SMALT_INTERNAL', `the physical planner declined a query\n  in: ${source.text}`);
    return p;
  }

  /** A bound query planned: materialized-view matching under the statement's policy, then the physical planner. */
  private planQuery(q: BoundQuery, planner: Planner): QueryPlan {
    const rewrite = planner.env.rewritePlan;
    const p = planner.planPlan(rewrite ? rewrite(q.plan) : q.plan, q.columns);
    if (!p) throw new SmaltError('SMALT_INTERNAL', `the physical planner declined a query\n  in: ${planner.sqlText}`);
    return p;
  }

  /**
   * @internal Compile a statement into a program for the current schema: the language binds it,
   * and the engine dispatches on the bound statement (plan/bound.ts).
   */
  compile(ps: LanguageStatement, language: SmaltLanguage = this.sql, params?: BindParams): Program {
    const reads = this.recordingContext();
    const given = ps.bind(reads.ctx, params);
    // A language whose statements are plan data: received as a plan given to `preparePlan` is.
    const data = language.plans === 'data';
    const bound = data ? this.receivedStatement(given as PlanStatementInput) : this.receivedBound(given as BoundStatement);
    // Its parameters, then the values its language took out of it (`LanguageStatement.shape`).
    const count = ps.paramCount + (ps.shape?.values.length ?? 0);
    // The program is this statement's own: what the statement adds is set on it (`programOf`: its fields are there).
    const p = this.compileBound(bound, count, ps.text);
    p.bound = bound;
    p.language = language;
    // Settings (work_mem, foreign_keys) belong to this connection.
    p.memory = reads.memory() || bound.kind === 'setting';
    if (!data) return p;
    // Plan data names its tables without looking them up, and may read a parameter as a list, struct or map.
    p.memory = p.memory || this.planUsesMemoryObjects(bound);
    p.nested = nestedParams(bound, count);
    return p;
  }

  /**
   * The catalog a statement binds against, noting whether its language looked up memory-resident objects (TEMP
   * tables and views, memory materialized views): parallel readers cannot see those. A lookup is noted before it may
   * fail (a memory view a reader never filled), so a statement that does not bind is still placed.
   */
  private recordingContext(): { ctx: BindContext; memory: () => boolean } {
    let memory = false;
    const base = this.bindContext();
    const note = (n: string, schema: string | undefined): void => {
      const t = this.getTable(n, schema);
      if (t && (t.temp || t.rootPage >= MEM_BASE)) memory = true;
    };
    const ctx: BindContext = {
      ...base,
      table: (n, schema) => (note(n, schema), base.table(n, schema)),
      writeTable: (n, schema) => (note(n, schema), base.writeTable(n, schema)),
      getView: (n, schema) => {
        const v = base.getView?.(n, schema);
        if (v && this.tempViews.get(v.name.toLowerCase()) === this.getView(n, schema)) memory = true;
        return v;
      },
    };
    return { ctx, memory: () => memory };
  }

  /** @internal Whether a statement that does not compile reads memory-resident objects (as far as binding got). */
  bindsMemoryObjects(ps: LanguageStatement): boolean {
    const reads = this.recordingContext();
    try {
      ps.bind(reads.ctx);
    } catch {
      // as far as it got
    }
    return reads.memory();
  }

  /** A bound statement's plans as the engine receives them (see {@link received}). */
  private receivedBound(b: BoundStatement): BoundStatement {
    switch (b.kind) {
      case 'query':
      case 'write':
        return this.received(b);
      case 'explain':
        return { ...b, query: this.received(b.query) };
      case 'schema':
        // CREATE TABLE … AS SELECT: its rows are a plan like any other.
        return b.op.op === 'createTable' && b.op.rows ? { ...b, op: { ...b.op, rows: this.received({ plan: b.op.rows }).plan } } : b;
      default:
        return b;
    }
  }

  /**
   * @internal A bound statement's program (its plans already received): the engine dispatches on its kind
   * (plan/bound.ts). `text` names it in errors (its source, where there is one).
   */
  compileBound(given: BoundStatement, paramCount: number, text: string): Program {
    const bound = this.boundWithViews(given);
    const regs = new Registers(paramCount);
    const planner = new Planner(this.plannerDeps(this.rewritePolicy(bound)), regs);
    planner.sqlText = text;
    // Every program records what it compiles: statements given as plans and as a language's text alike.
    const done = (p: Omit<Program, 'regCount'>): Program =>
      programOf({
        ...p,
        bound: given,
        regCount: regs.count,
        rowAssumptions: planner.rowAssumptions,
        externals: planner.finishExternals(),
        ...(planner.readsGraphIndex ? { graphIndex: true } : {}),
      });
    switch (bound.kind) {
      case 'query': {
        const plan = this.planQuery(bound, planner);
        return done({ plan, readonly: true, columns: plan.columns.map((c) => c.name), columnTypes: plan.columns.map((c) => c.type) });
      }
      case 'write':
        return done(this.compileWrite(bound, planner));
      case 'explain': {
        const plan = this.planQuery(bound.query, planner);
        if (bound.mode === 'analyze') {
          const round = (x: number): number => Math.round(x * 1000) / 1000;
          return done({
            readonly: true,
            rows: (r) => explainAnalyze(plan.root, r, planner.estimates).map((x) => [x.id, x.parent, x.detail, x.estRows === null ? null : Math.round(x.estRows), x.loops, x.rows, round(x.timeMs)]),
            columns: ['id', 'parent', 'detail', 'est_rows', 'loops', 'rows', 'time_ms'],
            columnTypes: ['int', 'int', 'text', 'int', 'int', 'int', 'real'],
          });
        }
        return done({
          readonly: true,
          rows: () => explainRows(plan.root).map((x) => [x.id, x.parent, 0, x.detail]),
          columns: ['id', 'parent', 'notused', 'detail'],
          columnTypes: ['int', 'int', 'int', 'text'],
        });
      }
      case 'transaction':
        return done({ exec: () => this.transactionControl(bound), readonly: true, columns: [], columnTypes: [] });
      case 'setting':
        return done(this.compilePragma(bound, planner));
      case 'maintenance':
        switch (bound.action) {
          case 'analyze':
            return done({ exec: () => this.analyze(bound.target, bound.schema), readonly: false, columns: [], columnTypes: [] });
          case 'refresh':
            return done({ exec: () => this.refreshMatview(bound), readonly: false, columns: [], columnTypes: [] });
          case 'forget': {
            const b = bound.before as Record<string, unknown> | undefined;
            if (!b || typeof b !== 'object' || ('commit' in b) === ('time' in b)) throw new SmaltError('SMALT_PLAN', 'forget: expected before: { commit } or { time }');
            if (bound.table !== undefined && typeof bound.table !== 'string') throw new SmaltError('SMALT_PLAN', 'forget: expected a table name');
            const at = planner.compileAt([('commit' in bound.before ? bound.before.commit : bound.before.time)], () => -1)[0];
            return done({ exec: (regs) => this.forgetHistory(bound, at.fn(regs)), readonly: false, columns: [], columnTypes: [] });
          }
          default:
            throw new SmaltError('SMALT_UNSUPPORTED', 'vacuum statements are not supported yet');
        }
      case 'schema':
        return done(this.compileSchemaOp(bound.op, paramCount));
    }
  }

  /** A schema operation's program (plan/schema.ts). */
  private compileSchemaOp(op: SchemaOp, paramCount: number): Omit<Program, 'regCount'> {
    // A view made with interfaces that didn't bind can only start to after a schema operation: try it then (ADR 0027).
    const run = (f: (regs: SqlValue[]) => RunResult): Omit<Program, 'regCount'> => ({
      exec: (regs) => {
        let r = f(regs);
        // An index, a connection or a new external table changes nothing a view gives. Inside a transaction the check
        // waits for COMMIT, as deferred foreign keys do: a rebuild drops a table and renames another into its place.
        // With `cascade`, the views the operation breaks are dropped with it, now.
        if ((op.op === 'drop' || op.op === 'alterTable') && op.cascade) {
          const cascaded = this.dropBrokenInterfaces();
          if (cascaded.length > 0) r = { ...r, cascaded };
        } else if (op.op === 'createTable' || op.op === 'createView' || op.op === 'drop' || op.op === 'alterTable') {
          if (this.autocommit) this.checkInterfaces();
          else this.interfaceCheckDue = true;
        }
        this.capturePendingInterfaces();
        return r;
      },
      readonly: false,
      columns: [],
      columnTypes: [],
    });
    switch (op.op) {
      case 'createTable':
        return run((regs) => (op.rows ? this.createTableAs(op, op.rows, regs, paramCount) : this.createTable(op)));
      case 'createIndex':
        return run(() => this.createIndex(op));
      case 'createConnection':
        return run(() => this.createConnection(op));
      case 'createPropertyGraph':
        return run(() => this.createPropertyGraph(op));
      case 'alterPropertyGraph':
        return run(() => this.alterPropertyGraph(op));
      case 'createExternalTable':
        return run(() => this.createExternalTable(op));
      case 'createView':
        if (op.materialized) return run(() => this.createMatview(op));
        if (op.schema && !['main', 'temp'].includes(op.schema.toLowerCase())) throw new SmaltError('SMALT_ERROR', `unknown database ${op.schema}`);
        return run(() => this.createView(op));
      case 'drop':
        return run(() => this.drop(op));
      case 'alterTable':
        return run(() => this.alterTable(op));
      default: {
        // Every schema operation is handled above: a new one fails to compile here until it is (ADR 0033 step 0).
        const unhandled: never = op;
        throw new SmaltError('SMALT_INTERNAL', `unknown schema operation ${(unhandled as { op: string }).op}`);
      }
    }
  }

  /**
   * Whether the SELECTs a statement plans (top level, subqueries, CTEs, views) may be answered from
   * materialized views, and which tables' views are excluded. Queries and EXPLAIN: yes. INSERT …
   * SELECT: yes, except views over the table being written (the statement changes it while it
   * reads) and when foreign keys may change other tables. UPDATE, DELETE and the rest: no.
   */
  private rewritePolicy(bound: BoundStatement): { exclude: string | null } | null {
    if (!this.matviewRewriteOn) return null;
    if (bound.kind === 'query' || bound.kind === 'explain') return { exclude: null };
    if (bound.kind === 'write' && bound.plan.op === 'append' && bound.plan.input && bound.plan.input.op !== 'values' && !this.fkInvolvedNow(bound.plan.table)) return { exclude: bound.plan.table.toLowerCase() };
    return null;
  }

  /** What the planner reads from the database. Unpopulated materialized views cannot be read. */
  private plannerDeps(rewrite: { exclude: string | null } | null = null): PhysicalEnv {
    return {
      rewritePlan: rewrite ? (plan) => this.matviewRewritePlan(plan, rewrite.exclude) : undefined,
      externalTable: (n) => this.externalTableScan(n),
      externalFunction: (n, args, named) => (this.external.plugins.isExternalFunction(n) ? this.externalFunctionScan(n, args, named) : undefined),
      getTable: (n, schema) => this.plannedTable(n, schema),
      virtualTable: (schema, n) => this.virtualTable(schema, n),
      openTree: (root) => this.tree(root),
      sampledStats: (t) => this.sampledStats(t),
      columnStore: (t) => this.storeOf(t, true),
      liveRows: (t) => this.liveRows(t),
      graphEdge: (t) => this.graphEdge(t),
      graph: (name) => this.plannedGraph(name),
      graphLabels: (t) => this.graphLabels(t),
      graphProps: (t) => this.graphProps(t),
      graphAhead: (t, idx) => this.graphAhead(t, idx),
      deletedRows: (t) => this.deletedRowsOf(t),
      funcCtx: this,
      state: this.state,
      spill: this.spill,
    };
  }


  /** Program for a write statement; with RETURNING it produces rows (and still counts changes). */
  private dmlProgram(c: { exec: (r: SqlValue[], out?: SqlValue[][]) => RunResult; returning?: { columns: string[]; types: StaticType[] } }, singleRowWrite = false): Omit<Program, 'regCount'> {
    if (!c.returning) return { exec: (r) => c.exec(r), readonly: false, singleRowWrite, columns: [], columnTypes: [] };
    return {
      readonly: false,
      singleRowWrite,
      rows: (r) => {
        const out: SqlValue[][] = [];
        c.exec(r, out);
        return out;
      },
      columns: c.returning.columns,
      columnTypes: c.returning.types,
    };
  }

  /** Open SQL savepoints, oldest first, with their pager depth. */
  private readonly sqlSavepoints: { name: string; depth: number }[] = [];
  /** The transaction was started by SAVEPOINT (releasing the outermost savepoint commits). */
  private txnFromSavepoint = false;

  private transactionControl(stmt: BoundTransaction): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    switch (stmt.action) {
      case 'begin':
        if (!this.autocommit) throw new SmaltError('SMALT_ERROR', 'cannot start a transaction within a transaction');
        this.commitInfo = commitInfoOf(stmt);
        this.txnMem = this.snapshotMem();
        this.autocommit = false;
        this.txnFromSavepoint = false;
        break;
      case 'commit':
        if (this.autocommit) throw new SmaltError('SMALT_ERROR', 'cannot commit - no transaction is active');
        {
          const more = commitInfoOf(stmt);
          if (more) this.commitInfo = { ...this.commitInfo, ...more };
        }
        this.commitTransaction();
        break;
      case 'rollback':
        if (this.autocommit) throw new SmaltError('SMALT_ERROR', 'cannot rollback - no transaction is active');
        if (stmt.savepoint) {
          const i = this.findSavepoint(stmt.savepoint);
          this.tx.rollbackToSavepoint(this.sqlSavepoints[i].depth, true);
          this.sqlSavepoints.length = i + 1;
          this.restoreMem(this.memSnapshots[i]);
          this.memSnapshots.length = i + 1;
          this.loadSchema();
          this.recoverPending();
        } else this.rollbackTransaction();
        break;
      case 'savepoint':
        if (this.autocommit) {
          this.txnMem = this.snapshotMem();
          this.autocommit = false;
          this.txnFromSavepoint = true;
        }
        this.memSnapshots.push(this.snapshotMem());
        this.sqlSavepoints.push({ name: stmt.name, depth: this.tx.beginSavepoint() });
        break;
      case 'release': {
        const i = this.findSavepoint(stmt.name);
        this.tx.releaseSavepoint(this.sqlSavepoints[i].depth);
        this.sqlSavepoints.length = i;
        this.memSnapshots.length = i;
        if (i === 0 && this.txnFromSavepoint) this.commitTransaction();
        break;
      }
    }
    return none;
  }

  private findSavepoint(name: string): number {
    for (let i = this.sqlSavepoints.length - 1; i >= 0; i--) if (this.sqlSavepoints[i].name.toLowerCase() === name.toLowerCase()) return i;
    throw new SmaltError('SMALT_ERROR', `no such savepoint: ${name}`);
  }

  /** A schema operation in the open transaction may have broken a view's interface: checked at COMMIT (ADR 0027). */
  private interfaceCheckDue = false;

  /** @internal How the last explicit transaction ended (the server reports it to `db.transaction()`). */
  lastTransactionEnd: 'commit' | 'rollback' | null = null;

  private commitTransaction(): void {
    // Deferred foreign-key violations keep the transaction open, as in SQLite; so does a broken view interface.
    this.fk.checkCommit();
    if (this.interfaceCheckDue) {
      this.checkInterfaces();
      this.interfaceCheckDue = false;
    }
    this.lastTransactionEnd = 'commit';
    if (this.sqlSavepoints.length) this.tx.releaseSavepoint(1);
    this.sqlSavepoints.length = 0;
    this.memSnapshots.length = 0;
    this.txnMem = null;
    this.recordCommit();
    this.tx.commit();
    this.autocommit = true;
    this.txnFromSavepoint = false;
  }

  /** The open transaction's author and message (ADR 0033, decision 17), recorded when it commits. */
  private commitInfo: { author?: string; message?: string } | null = null;

  /**
   * Record the commit about to happen in `smalt_commits`, when it changes something and carries an author or message:
   * its id and time as the pager will stamp them. In the transaction, so a failed commit records nothing.
   */
  private recordCommit(): void {
    const info = this.commitInfo;
    const history = this.historyTouched;
    this.commitInfo = null;
    this.historyTouched = false;
    if ((!info && !history) || !this.pager.inTransaction) return;
    if (!this.tables.has('smalt_commits')) this.createTable(systemTableOp('smalt_commits'), true);
    const t = this.tables.get('smalt_commits')!;
    const { id, time } = this.pager.nextCommit();
    new TableWriter(t, this.pager, (root) => this.tree(root)).writeRow([id, time, info?.author ?? null, info?.message ?? null], id);
  }

  /** The open transaction wrote a history table: its commit is recorded, so a time maps to it (`asOf`). */
  private historyTouched = false;

  private rollbackTransaction(): void {
    this.lastTransactionEnd = 'rollback';
    this.commitInfo = null;
    this.historyTouched = false;
    this.interfaceCheckDue = false;
    this.fk.deferred = 0;
    this.sqlSavepoints.length = 0;
    this.txnFromSavepoint = false;
    this.tx.rollback();
    if (this.txnMem) this.restoreMem(this.txnMem);
    this.txnMem = null;
    this.memSnapshots.length = 0;
    this.autocommit = true;
    // Reload the in-memory schema if DDL was rolled back.
    this.loadSchema();
    this.recoverPending();
  }

  /** @internal Run a write/utility program inside statement + (auto)transaction boundaries. */
  execute<T>(program: Program, body: () => T): T {
    if (program.language?.errorMessage) {
      const lang = program.language;
      try {
        return this.executeOuter(program, body);
      } catch (err) {
        throw wordError(err, lang);
      }
    }
    return this.executeOuter(program, body);
  }

  private executeOuter<T>(program: Program, body: () => T): T {
    if (program.readonly && this.executeDepth === 0) return this.executeInner(program, body);
    this.executeDepth++;
    try {
      return this.executeInner(program, body);
    } catch (e) {
      // A statement that writes brings the tables up to date before it reads one: it is not stopped at a table.
      if (e === PENDING_READ && !program.readonly) throw new SmaltError('SMALT_INTERNAL', 'a statement that writes read a table that is behind its property graph index');
      throw e;
    } finally {
      // The outermost statement is done: its row writers can serve the next statement.
      if (--this.executeDepth === 0 && this.writersBusy.size > 0) {
        this.writersBusy.clear();
        this.writersTaken.length = 0;
      }
    }
  }

  /** Nesting depth of `execute` (statements run from inside a statement, e.g. a refresh). */
  private executeDepth = 0;

  private executeInner<T>(program: Program, body: () => T): T {
    if (!program.readonly && this.activeCursors.size > 0) {
      throw new SmaltError('SMALT_BUSY', 'cannot modify the database while a query cursor is open; finish or close it first');
    }
    if (this.pendingRecover) {
      // A rollback while a cursor was open left rows of a property graph to write to its tables (ADR 0042, section
      // 2), and its index to build again from them: no statement runs before that.
      if (this.activeCursors.size > 0 && this.pending.any) {
        throw new SmaltError('SMALT_BUSY', 'a rollback left rows of a property graph to write to its tables, which waits for the open query cursors; finish or close them first');
      }
      this.recoverPending();
    }
    this.state.epoch++;
    this.stmtNow = undefined;
    if (program.readonly) return body();
    const pager = this.tx;
    // A statement journal is only needed inside an explicit transaction (autocommit failures roll
    // back the whole transaction) and only for statements that can fail after writing.
    const journal = !this.autocommit && !program.singleRowWrite;
    if (journal) pager.beginStatement();
    let result: T;
    // Temp DDL and memory-view refreshes are not in the pages alone: restore them on failure. (In
    // an in-memory database temp tables live in the main pager, but their maps still need this.)
    const memBefore = this.snapshotMem();
    this.memDirty = false;
    this.fk.sync(this.schemaVersion);
    this.fk.stmt = 0;
    const deferredBefore = this.fk.deferred;
    this.columnarTouched.clear();
    this.writing++;
    try {
      // Anything but a plan that writes a property graph may read or write any table: they are brought up to date
      // first (ADR 0042, section 2). Such a plan's own reads and writes of the tables do that when they come.
      if (this.pending.any && program.graphWrite !== true) this.settle();
      result = body();
      // An index over its limit with rows its tables have not: they are written, and it is held to its limit.
      if (program.graphWrite === true && this.pending.any && this.pendingOver()) this.settle();
      if (this.graphChecks) {
        // The check compares each index with its tables.
        this.settle();
        this.graphIndexes.check();
      }
      // Columnar tables written by this statement: move full row groups out of the delta store.
      // Needs a way to undo a failure part-way: a statement journal or the autocommit transaction.
      if (this.columnarTouched.size > 0 && (journal || this.autocommit)) this.compactTouched();
      this.fk.checkStatement();
      if (this.autocommit) this.fk.checkCommit();
    } catch (e) {
      this.fk.stmt = 0;
      this.fk.deferred = this.autocommit ? 0 : deferredBefore;
      // Writes never run while a read cursor is open, so no page may legitimately stay pinned: a
      // failure part-way through B+tree maintenance (an interrupt, an I/O error) can leave pins.
      pager.releaseAllPins();
      if (journal) pager.rollbackStatement();
      if (this.autocommit) {
        pager.rollback();
        this.historyTouched = false;
      }
      if (this.memDirty) {
        this.restoreMem(memBefore);
        this.memDirty = false;
        this.loadSchema();
      } else this.loadSchemaIfChanged();
      this.recoverPending();
      // A constraint failure under ROLLBACK (INSERT OR ROLLBACK, or ON CONFLICT ROLLBACK) also
      // rolls back the enclosing transaction, as in SQLite.
      if (e instanceof ConstraintError && e.rollback && !this.autocommit) this.rollbackTransaction();
      throw e;
    } finally {
      this.writing--;
    }
    if (journal) pager.commitStatement();
    if (this.autocommit) {
      this.recordCommit();
      pager.commit();
    }
    return result;
  }

  private loadedCookie = -1;
  private loadSchemaIfChanged(): void {
    // Cheap check: a rolled-back DDL statement changed the in-memory schema but not the stored one.
    if (this.loadedCookie !== this.pager.schemaCookie || this.dirtySchema) {
      this.loadSchema();
      this.loadedCookie = this.pager.schemaCookie;
      this.dirtySchema = false;
    }
  }
  private dirtySchema = false;

  // ---------------------------------------------------------------- statistics

  // ---------------------------------------------------------------- materialized views

  /**
   * CREATE MATERIALIZED VIEW: the result columns become a table (types from the query), filled by
   * running the query unless `WITH NO DATA`.
   */
  private createMatview(stmt: Extract<SchemaOp, { op: 'createView' }>): RunResult {
    const sql = stmt.source.text;
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    if (stmt.temp || stmt.schema?.toLowerCase() === 'temp') throw new SmaltError('SMALT_ERROR', 'materialized views cannot be temporary');
    if (stmt.ifNotExists && this.catalogEntries.get(stmt.name.toLowerCase())?.type === 'matview') return none;
    const tempDep = this.tempDependency(stmt.source);
    if (tempDep) throw new SmaltError('SMALT_ERROR', `materialized view ${stmt.name} cannot reference TEMP object ${tempDep}`);
    const opts = stmt.options ?? {};
    for (const k of Object.keys(opts)) if (!['storage', 'refresh', 'location', 'refresh_every', 'refresh_on_reconnect'].includes(k)) throw new SmaltError('SMALT_ERROR', `unknown materialized view option: ${k}`);
    if (opts.refresh_every !== undefined && opts.refresh_every !== null && !(Number(opts.refresh_every) > 0)) throw new SmaltError('SMALT_ERROR', 'refresh_every must be a positive number of seconds');
    const location = String(opts.location ?? 'file').toLowerCase();
    if (location !== 'file' && location !== 'memory') throw new SmaltError('SMALT_ERROR', `location must be 'file' or 'memory'`);
    const inMemory = location === 'memory' && this.mem !== null;
    const storage = String(opts.storage ?? 'row').toLowerCase();
    if (storage !== 'row' && storage !== 'columnar') throw new SmaltError('SMALT_ERROR', `storage must be 'row' or 'columnar'`);
    const refresh = String(opts.refresh ?? 'manual').toLowerCase();
    if (refresh !== 'manual') throw new SmaltError('SMALT_UNSUPPORTED', `refresh = '${refresh}' is not supported yet (only 'manual')`);
    this.checkNewName(stmt.name, 'materialized view');
    this.dirtySchema = true;
    const layout = this.matviewLayout(stmt.name, stmt.source, stmt.columns ? [...stmt.columns] : undefined);
    // Its interface (ADR 0027): it binds now, or the layout above has failed.
    const iface = this.boundInterface({ name: stmt.name, source: stmt.source, ...(stmt.columns ? { columns: [...stmt.columns] } : {}) });
    if (!this.tables.has('smalt_matview')) {
      this.createTable(systemTableOp('smalt_matview'), true);
    }
    const root = this.createTree(inMemory);
    const { table } = tableSchemaFromDef(layout, layoutText(layout), root);
    table.matview = { sql, language: stmt.source.language, storage, options: { ...opts }, populated: false, refreshedAt: null, ...(stmt.columns ? { columns: [...stmt.columns] } : {}), interface: iface };
    // A memory-resident view's root is assigned at runtime: the catalog records a marker.
    this.addCatalogRow('matview', table.name, table.name, inMemory ? MEM_BASE : root, sql, undefined, { kind: 'matview', language: stmt.source.language, ...(stmt.columns ? { columns: stmt.columns } : {}), options: stmt.options ?? {}, interface: iface });
    if (inMemory) {
      this.memViews.set(table.name.toLowerCase(), { root, indexRoots: new Map(), populated: false, refreshedAt: null, fresh: false });
      this.memDirty = true;
    }
    this.tables.set(table.name.toLowerCase(), table);
    this.writeMatviewMeta(table.name, { layout: encodeDef({ kind: 'table', table: layout }).def, populated: false, refreshedAt: null });
    let changes = 0;
    if (stmt.withData !== false) changes = this.fillMatview(table);
    this.schemaChanged();
    return { changes, lastInsertRowid: this.lastRowid };
  }

  /** REFRESH MATERIALIZED VIEW [CONCURRENTLY] name [WITH [NO] DATA]. */
  private refreshMatview(stmt: Extract<BoundStatement, { action: 'refresh' }>): RunResult {
    if (stmt.schema && stmt.schema.toLowerCase() !== 'main') throw new SmaltError('SMALT_ERROR', `unknown database ${stmt.schema}`);
    const mv = this.tables.get(stmt.view.toLowerCase());
    if (!mv?.matview) throw new SmaltError('SMALT_ERROR', `no such materialized view: ${stmt.view}`);
    if (stmt.concurrently && !stmt.withData) throw new SmaltError('SMALT_ERROR', 'REFRESH ... CONCURRENTLY cannot be used with WITH NO DATA');
    if (stmt.ifChanged) {
      const changed = this.refreshDecisions.get(mv.name.toLowerCase());
      if (changed === undefined) throw new SmaltError('SMALT_ASYNC_REQUIRED', `REFRESH … IF CHANGED checks the sources of ${mv.name}: run it asynchronously (execAsync, or queryPlanAsync for a plan), or through the worker client`);
      if (!changed) return { changes: 0, lastInsertRowid: this.lastRowid };
    }
    const memory = mv.rootPage >= MEM_BASE;
    // A memory-resident view changes no stored schema: the file (and its cookie) stay untouched.
    if (!memory) this.dirtySchema = true;
    let changes = 0;
    if (stmt.withData) changes = this.fillMatview(mv);
    else {
      this.swapMatviewTrees(mv, this.createTree(memory), mv.indexes.map(() => this.createTree(memory)));
      mv.matview.populated = false;
      mv.matview.fresh = false;
      this.writeMatviewMeta(mv.name, { populated: false, refreshedAt: mv.matview.refreshedAt });
    }
    if (memory) this.schemaVersion++;
    else this.schemaChanged();
    return { changes, lastInsertRowid: this.lastRowid };
  }

  /**
   * Recompute a materialized view into new trees, then swap them in (copy-on-write: the old rows
   * stay intact until the swap, which is what makes REFRESH ... CONCURRENTLY safe for readers).
   * Returns the number of rows.
   */
  private fillMatview(mv: TableSchema): number {
    const info = mv.matview!;
    this.touchTable(mv); // views over this view
    const memory = mv.rootPage >= MEM_BASE;
    const root = this.createTree(memory);
    const target: TableSchema = { ...mv, rootPage: root, indexes: [] };
    const cols = mv.columns;
    const ncols = cols.length;
    const types = cols.map((c) => c.type);
    // Rows go straight from the query's registers into column buffers (columnar) or a bottom-up
    // B+tree build (row): no per-row arrays, descents or splits.
    const columnar = info.storage === 'columnar' ? new ColumnStoreWriter(this.tree(root), ncols) : null;
    const loader = columnar ? null : this.tree(root).bulkLoader();
    const enc = columnar ? null : new RecordEncoder(mv.layout);
    const vals: SqlValue[] = new Array(ncols).fill(null);
    const key = new Uint8Array(ROWID_KEY_SIZE);
    let rowid = 0;
    let sources: ExternalSource[] = [];
    try {
      sources = this.runQuery({ language: info.language, text: info.sql }, info.interface, (r, outRegs) => {
        if (outRegs.length !== ncols) throw new SmaltError('SMALT_ERROR', `materialized view ${mv.name}: the query now returns ${outRegs.length} columns, the view has ${ncols}`);
        for (let i = 0; i < ncols; i++) {
          const v = r[outRegs[i]];
          if (v !== null && !fitsStorage(v, types[i])) {
            throw new SmaltError('SMALT_MISMATCH', `materialized view ${mv.name}: column ${cols[i].name} is ${types[i]} but the query produced ${describeValue(v)} (add a CAST to the view)`);
          }
          if (!columnar) vals[i] = v;
        }
        rowid++;
        if (columnar) columnar.addFrom(r, outRegs);
        else {
          writeRowidKey(key, 0, rowid);
          loader!.add(key, 0, ROWID_KEY_SIZE, enc!.encode(vals));
        }
      });
      if (columnar) columnar.finish();
      else loader!.finish();
    } catch (e) {
      // Release the page being filled; the rollback reclaims the rest.
      if (columnar) columnar.abort();
      else loader!.abort();
      throw e;
    }
    const indexRoots = mv.indexes.map((idx) => {
      const r = this.createTree(memory);
      const copy: IndexSchema = { ...idx, rootPage: r };
      this.populateIndex(target, copy, r);
      if (idx.unique) this.checkUniqueIndex(target, copy);
      return r;
    });
    this.swapMatviewTrees(mv, root, indexRoots);
    info.populated = true;
    info.fresh = true;
    info.refreshedAt = new Date().toISOString();
    this.writeMatviewMeta(mv.name, { populated: true, refreshedAt: info.refreshedAt, fresh: true });
    this.writeExternalCache(mv.name, sources);
    return rowid;
  }

  /**
   * Record what a materialized view's last refresh read from external sources and their validators
   * (for `REFRESH … IF CHANGED`); a view over local data only has no row. Memory views keep it at
   * runtime only (their rows are gone after reopening anyway).
   */
  private writeExternalCache(name: string, sources: ExternalSource[]): void {
    const unique = [...new Map(sources.map((s) => [s.key, s])).values()];
    const entries = unique.map((s) => ({
      label: s.label,
      location: s.location,
      format: s.format,
      options: s.options,
      connection: s.connection?.name ?? null,
      validator: this.external.data(s).validator,
    }));
    const lower = name.toLowerCase();
    if (this.memViews.has(lower)) {
      if (entries.length) this.memExtCache.set(lower, entries);
      else this.memExtCache.delete(lower);
      return;
    }
    let t = this.tables.get('smalt_extcache');
    if (!t) {
      if (entries.length === 0) return;
      this.createTable(systemTableOp('smalt_extcache'), true);
      t = this.tables.get('smalt_extcache')!;
    }
    this.upsertMetaRow(t, name, entries.length ? () => [name, JSON.stringify(entries)] : null);
  }

  private readonly memExtCache = new Map<string, ExternalCacheEntry[]>();

  /** The external sources of a materialized view's last refresh (empty for local-only views). */
  private externalCacheOf(name: string): ExternalCacheEntry[] {
    const lower = name.toLowerCase();
    const mem = this.memExtCache.get(lower);
    if (mem) return mem;
    const t = this.tables.get('smalt_extcache');
    if (!t) return [];
    const reader = new RecordReader(t.layout, t.recordDefaults);
    const c = this.tree(t.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        if (String(reader.column(0)).toLowerCase() === lower) return JSON.parse(String(reader.column(1))) as ExternalCacheEntry[];
      }
    } finally {
      c.close();
    }
    return [];
  }

  /**
   * Whether `REFRESH … IF CHANGED` must refresh: the view is unpopulated or stale (a base table
   * changed), or an external source it read has a different validator now (or has none, like a
   * registered Blob). Revalidating is a HEAD request or a stat, not a download.
   */
  private async matviewChanged(name: string, signal?: AbortSignal): Promise<boolean> {
    const mv = this.tables.get(name.toLowerCase());
    if (!mv?.matview) throw new SmaltError('SMALT_ERROR', `no such materialized view: ${name}`);
    if (!mv.matview.populated || !mv.matview.fresh) return true;
    const entries = this.externalCacheOf(mv.name);
    const checks = await Promise.all(
      entries.map(async (e) => {
        if (e.validator === null) return true;
        const conn = e.connection === null ? undefined : this.connections.get(e.connection.toLowerCase());
        if (e.connection !== null && !conn) return true; // gone: the refresh reports it
        const source: ExternalSource = { key: `check:${e.location}`, label: e.label, location: e.location, format: e.format, options: e.options, connection: conn && { name: conn.name, options: conn.options } };
        return (await this.external.currentValidator(source, signal)) !== e.validator;
      }),
    );
    return checks.some(Boolean);
  }

  /** Decisions of `REFRESH … IF CHANGED` statements about to run (set by execAsync after checking). */
  private readonly refreshDecisions = new Map<string, boolean>();

  /** @internal Refresh policy of a materialized view (`refresh_every`, `refresh_on_reconnect`). */
  matviewPolicy(info: NonNullable<TableSchema['matview']>): { every: number | null; onReconnect: boolean } {
    if (!info.policy) {
      const w = info.options ?? {};
      const every = w.refresh_every === undefined || w.refresh_every === null ? null : Number(w.refresh_every);
      const r = w.refresh_on_reconnect;
      info.policy = { every, onReconnect: r !== undefined && r !== null && ['1', 'true', 'yes', 'on'].includes(String(r).toLowerCase()) };
    }
    return info.policy;
  }

  /**
   * @internal Materialized views with an automatic refresh policy, for the engine worker's
   * scheduler: name, policy and the time of the last refresh (ms; 0 if never).
   */
  refreshPolicies(): { name: string; every: number | null; onReconnect: boolean; refreshedAt: number }[] {
    const out = [];
    for (const t of this.tables.values()) {
      if (!t.matview) continue;
      const p = this.matviewPolicy(t.matview);
      if (p.every === null && !p.onReconnect) continue;
      out.push({ name: t.name, ...p, refreshedAt: t.matview.refreshedAt ? Date.parse(t.matview.refreshedAt) : 0 });
    }
    return out;
  }

  /** @internal The outcome of an automatic refresh (shown in information_schema.materialized_views). */
  noteRefreshResult(name: string, error: string | null): void {
    const mv = this.tables.get(name.toLowerCase());
    if (mv?.matview) mv.matview.lastRefreshError = error;
  }

  /** Point a materialized view (and its indexes) at new trees and free the old ones. */
  private swapMatviewTrees(mv: TableSchema, root: number, indexRoots: number[]): void {
    mv.matview!.store = undefined; // cached chunks belong to the old segments
    const memView = root >= MEM_BASE ? this.memViews.get(mv.name.toLowerCase()) : undefined;
    this.freshTree(mv.rootPage).destroy();
    mv.rootPage = root;
    if (memView) {
      memView.root = root;
      this.memDirty = true;
    } else this.setCatalogRoot(mv.name, root);
    mv.indexes.forEach((idx, i) => {
      this.freshTree(idx.rootPage).destroy();
      idx.rootPage = indexRoots[i];
      if (memView) memView.indexRoots.set(idx.name.toLowerCase(), indexRoots[i]);
      else this.setCatalogRoot(idx.name, indexRoots[i]);
    });
  }

  private setCatalogRoot(name: string, root: number): void {
    const e = this.catalogEntries.get(name.toLowerCase())!;
    const w = this.catalogWriter();
    const row = w.readRow(e.rowid)!;
    row[3] = root;
    w.writeRow(row, e.rowid);
  }

  /** The storage table definition (CREATE TABLE text) for a materialized view's query. */
  /** The table a materialized view's rows are stored in: a column per result column of its query. */
  private matviewLayout(name: string, source: Source, names?: string[]): TableDef {
    const planner = new Planner(this.plannerDeps(), new Registers(0));
    planner.sqlText = source.text;
    const plan = this.planView(source, planner);
    if (names && names.length !== plan.columns.length) {
      throw new SmaltError('SMALT_ERROR', `materialized view ${name} has ${names.length} column names but its query returns ${plan.columns.length} columns`);
    }
    const seen = new Set<string>();
    const columns = plan.columns.map((c, i) => {
      const colName = names?.[i] ?? c.name;
      if (seen.has(colName.toLowerCase())) throw new SmaltError('SMALT_ERROR', `column "${colName}" specified more than once (name it with AS)`);
      seen.add(colName.toLowerCase());
      // A column copied from a table keeps its declared type; computed values get their static type.
      const st = (c.declType ? storageTypeFor(c.declType) : ({ int: 'INTEGER', real: 'REAL', text: 'TEXT', blob: 'BLOB' } as Record<string, string>)[c.type] ?? 'ANY') as ColumnDefinition['type'];
      const collation: CollationName = c.collation === Collation.NoCase ? 'nocase' : c.collation === Collation.RTrim ? 'rtrim' : 'binary';
      return { name: colName, declaredType: st, type: st, notNull: false, collation };
    });
    return { name, columns, keys: [], checks: [], foreignKeys: [], storage: 'row' };
  }



  /** Run a query to completion; `emit` reads each result row from the registers `r[outRegs[i]]`. */
  /** Run a view's query, passing each row to `emit`; returns the external sources it read (M8). */
  private runQuery(source: Source, iface: readonly ViewInterfaceColumn[] | undefined, emit: (r: SqlValue[], outRegs: number[]) => void): ExternalSource[] {
    const regs = new Registers(0);
    const planner = new Planner(this.plannerDeps(), regs);
    planner.sqlText = source.text;
    const plan = this.planView(source, planner, undefined, iface);
    const externals = planner.finishExternals();
    const r: SqlValue[] = new Array(regs.count).fill(null);
    const root = plan.root;
    try {
      root.open(r);
      const out = plan.outRegs;
      while (root.next()) emit(r, out);
    } finally {
      root.close();
    }
    return externals;
  }

  /** Upsert (or with `meta` null, delete) a view's row in smalt_matview. */
  private writeMatviewMeta(name: string, meta: { layout?: string; populated: boolean; refreshedAt: string | null; fresh?: boolean } | null): void {
    const t = this.tables.get('smalt_matview');
    if (!t) return;
    const mv = this.memViews.get(name.toLowerCase());
    if (mv && meta && meta.layout === undefined) {
      // Memory-resident: refresh state is runtime-only (the file is not written).
      mv.populated = meta.populated;
      mv.refreshedAt = meta.refreshedAt;
      mv.fresh = meta.fresh === true;
      this.memDirty = true;
      return;
    }
    // populated: 0 = no, 1 = yes, 2 = yes and fresh (no base table changed since the refresh).
    this.upsertMetaRow(t, name, meta && ((old) => [name, meta.layout ?? old?.[1] ?? null, meta.populated ? (meta.fresh ? 2 : 1) : 0, meta.refreshedAt]));
  }

  /**
   * Replace (or with `row` null, delete) the row named `name` (column 0, case-insensitive) of the
   * system table `t`, keeping its rowid. `row` gets the old row's values, if there was one.
   */
  private upsertMetaRow(t: TableSchema, name: string, row: ((old: SqlValue[] | null) => SqlValue[]) | null): void {
    const w = new TableWriter(t, this.pager, (root) => this.tree(root));
    const reader = new RecordReader(t.layout, t.recordDefaults);
    let found: { rowid: number | bigint; values: SqlValue[] } | null = null;
    const c = this.tree(t.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        if (String(reader.column(0)).toLowerCase() === name.toLowerCase()) {
          c.loadKey();
          found = { rowid: readRowidKey(c.keyBytes, c.keyOffset), values: t.columns.map((_, i) => reader.column(i)) };
          break;
        }
      }
    } finally {
      c.close();
    }
    if (found) w.deleteRow(found.rowid);
    if (row) w.writeRow(row(found?.values ?? null), found?.rowid ?? w.newRowid());
  }

  // ---------------------------------------------------------------- morsel parallelism (M7.4)

  /** `PRAGMA matview_rewrite`: answer queries from fresh materialized views (M7.5; off by default). */
  private matviewRewriteOn = false;

  /**
   * `plan` with the parts that a fresh materialized view answers read from that view (exec/plan-mv-match.ts), under
   * `PRAGMA matview_rewrite`. `exclude`: views over this table are not used (the statement writes it).
   */
  private matviewRewritePlan(plan: PlanOp, exclude: string | null = null): PlanOp {
    if (!this.matviewRewriteOn) return plan;
    const views: PlanMatview[] = [];
    for (const t of this.tables.values()) {
      const m = t.matview;
      if (!m?.populated || !m.fresh) continue;
      // A TEMP table or view shadowing something the view read: the query's names mean the temp object.
      const deps = this.matviewDeps(m);
      // Its language cannot say what it reads (not registered here): it cannot be matched.
      if (!deps) continue;
      if ([...deps].some((d) => this.tempTables.has(d) || this.tempViews.has(d))) continue;
      // A view over the table the statement writes (INSERT … SELECT into its base table).
      if (exclude !== null && deps.has(exclude)) continue;
      // External data changes without the database noticing: such a view is a cache, refreshed explicitly.
      if (this.externals.size > 0 && [...deps].some((d) => this.externals.has(d))) continue;
      // The view's definition as a plan, bound once per schema version.
      if (m.plan?.version !== this.schemaVersion) {
        let bound: PlanOp | null;
        try {
          bound = this.received(languagePart(this.languageOf(m.language), 'bindView')({ language: m.language, text: m.sql }, this.bindContext())).plan;
        } catch {
          bound = null;
        }
        m.plan = { version: this.schemaVersion, plan: bound };
      }
      if (!m.plan.plan) continue;
      views.push({
        name: t.name,
        plan: m.plan.plan,
        types: t.columns.map((c) => (c.rowidAlias ? 'int' : staticTypeOfStorage(c.type, c.declaredType))),
        collations: t.columns.map((c) => MATVIEW_COLLATIONS[c.collation ?? Collation.Binary]),
      });
    }
    return matchMatviews(plan, views);
  }

  private setMatviewRewrite(on: boolean): void {
    if (on !== this.matviewRewriteOn) {
      this.matviewRewriteOn = on;
      this.schemaVersion++; // re-plan statements compiled under the other setting
    }
  }

  /**
   * This connection's settings that parallel readers must use too (they are separate connections):
   * the server sends them with each query and morsel it hands to a reader.
   */
  get readerSettings(): ReaderSettings {
    return { workMem: this.spill.workMem, matviewRewrite: this.matviewRewriteOn };
  }

  /** A reader: take the owner's settings before running a query or morsel for it. */
  applyReaderSettings(s: ReaderSettings): void {
    this.spill.workMem = s.workMem;
    this.setMatviewRewrite(s.matviewRewrite);
  }

  /** `PRAGMA parallel_aggregates`: whether large aggregates may run as morsels on parallel readers. */
  private parallelAggregates = true;
  private morselCache = new Map<string, MorselEntry | null>();
  /** Partial rows being merged: the `smalt_partials()` source of the merge plan. */
  private morsel: { rows: SqlValue[][]; keys: number; width: number; types: StaticType[] } | null = null;

  /** A query as partial aggregates over rowid ranges and their merge, in any language or given as a plan; or null. */
  private morselOf(st: PreparedStatement | string): MorselEntry | null {
    if (typeof st === 'string') return this.morselQuery(st);
    // A text statement's morsels are found by its text, which is read as SQL: another language's has none.
    if (st instanceof Statement) return st.language.name === 'sql' ? this.morselQuery(st.sql) : null;
    if (!(st instanceof PlanStatement) || st.bound.kind !== 'query') return null;
    const hit = this.planMorsels.get(st);
    if (hit !== undefined && hit.version === this.schemaVersion) return hit.entry;
    let entry: MorselEntry | null = null;
    try {
      const bound = this.boundWithViews(st.bound);
      if (bound.kind === 'query') {
        const q = planMorsels(bound.plan, st.paramCount, (name, db) => this.morselTable(name, db));
        if (q) entry = { version: this.schemaVersion, parsed: { paramCount: st.paramCount, paramNames: new Map() }, plan: bound.plan, columns: bound.columns, q, partial: encodePlan(q.partial), key: `${this.schemaVersion}:plan:${++this.planMorselIds}` };
      }
    } catch {
      entry = null; // let the normal path report the error
    }
    this.planMorsels.set(st, { version: this.schemaVersion, entry });
    return entry;
  }

  private readonly planMorsels = new WeakMap<PlanStatement, { version: number; entry: MorselEntry | null }>();
  private planMorselIds = 0;

  /** Whether readers can scan `name` for a morsel: they open the file, so memory objects and system tables stay here. */
  private morselTable(name: string, db?: 'main' | 'temp'): boolean {
    const t = this.getTable(name, db);
    return !!t && !t.temp && !t.system && t.rootPage < MEM_BASE && !(t.matview && !t.matview.populated);
  }

  /** `sql` as partial aggregates over rowid ranges and their merge (exec/plan-morsel.ts), or null. */
  private morselQuery(sql: string): MorselEntry | null {
    const hit = this.morselCache.get(sql);
    if (hit !== undefined && (hit === null || hit.version === this.schemaVersion)) {
      // Least recently used goes first: move this one to the end.
      this.morselCache.delete(sql);
      this.morselCache.set(sql, hit);
      return hit;
    }
    let entry: MorselEntry | null = null;
    try {
      const parsed = this.parseOneSql(sql);
      const fe = this.receivedBound(parsed.bind(this.bindContext()) as BoundStatement);
      if (fe.kind === 'query') {
        const q = planMorsels(fe.plan, parsed.paramCount, (name, db) => this.morselTable(name, db));
        if (q) entry = { version: this.schemaVersion, parsed, plan: fe.plan, columns: fe.columns, q, partial: encodePlan(q.partial), key: `${this.schemaVersion}:${sql}` };
      }
    } catch {
      entry = null; // let the normal path report the error
    }
    this.morselCache.delete(sql);
    if (this.morselCache.size >= 64) this.morselCache.delete(this.morselCache.keys().next().value!);
    this.morselCache.set(sql, entry);
    return entry;
  }

  /** Smallest and largest rowid of a table (numbers only), or null. */
  private rowidBounds(t: TableSchema): { min: number; max: number } | null {
    if (t.matview?.storage === 'columnar') {
      const n = this.storeOf(t).rows;
      return n > 0 ? { min: 1, max: n } : null;
    }
    let min = Infinity;
    let max = -Infinity;
    const c = this.tree(t.rootPage).cursor();
    try {
      if (c.first()) {
        c.loadKey();
        min = Number(readRowidKey(c.keyBytes, c.keyOffset));
        c.last();
        c.loadKey();
        max = Number(readRowidKey(c.keyBytes, c.keyOffset));
      }
    } finally {
      c.close();
    }
    if (t.columnar) {
      const store = this.storeOf(t, true);
      const rc = t.columns.length;
      for (let rg = 0; rg < store.rowGroups; rg++) {
        const z = store.meta(rg).zones[rc];
        if (z.numMin === undefined || z.numMax === undefined) return null;
        min = Math.min(min, z.numMin);
        max = Math.max(max, z.numMax);
      }
    }
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return null;
    return { min, max };
  }


  /**
   * Morsel parallelism: when `sql` is an aggregate over one table of at least `minRows` rows whose
   * aggregates merge exactly, rowid ranges for `parts` partial plans ({@link partialTask});
   * otherwise null (run it normally).
   */
  parallelSplit(st: PreparedStatement | string, parts: number, minRows = 200_000): { lo: number; hi: number }[] | null {
    if (parts < 2 || !this.parallelAggregates) return null;
    const m = this.morselOf(st);
    if (!m) return null;
    // A fresh materialized view answers it more cheaply than any split of the base table.
    if (this.matviewRewriteOn && this.matviewRewritePlan(m.plan) !== m.plan) return null;
    const t = this.getTable(m.q.table)!;
    const rows = this.liveRows(t);
    if (rows < minRows) return null;
    const b = this.rowidBounds(t);
    if (!b) return null;
    const span = b.max - b.min + 1;
    const out: { lo: number; hi: number }[] = [];
    for (let i = 0; i < parts; i++) {
      const lo = b.min + Math.floor((span * i) / parts);
      const hi = i === parts - 1 ? b.max + 1 : b.min + Math.floor((span * (i + 1)) / parts);
      if (hi > lo) out.push({ lo, hi });
    }
    return out.length > 1 ? out : null;
  }

  /**
   * What a reader needs to aggregate rowids [lo, hi) of `sql`: the partial plan (encoded, the same for every range),
   * a key that names it, and its parameters (the query's, then lo and hi).
   */
  partialTask(st: PreparedStatement | string, params: BindParams | undefined, lo: number, hi: number): { plan: EncodedPlan; key: string; params: SqlValue[] } {
    const m = this.morselOf(st);
    if (!m) throw new SmaltError('SMALT_ERROR', 'statement cannot run as partial aggregates');
    const values: SqlValue[] = new Array(m.parsed.paramCount + 2).fill(null);
    // A plan statement binds its own: a parameter it reads as a list, struct or map is given as a JS array or object.
    if (st instanceof PlanStatement) st.bindInto(params, values);
    else bindParamValues(m.parsed, params, values);
    values[m.parsed.paramCount] = lo;
    values[m.parsed.paramCount + 1] = hi;
    return { plan: m.partial, key: m.key, params: values };
  }

  /**
   * A reader: the partial aggregates a {@link partialTask} describes (one row per group). The plan is decoded,
   * validated and planned once per `key` and schema, then run for each range.
   */
  runPartial(task: { plan: EncodedPlan; key: string; params: SqlValue[] }): SqlValue[][] {
    let hit = this.partialPrograms.get(task.key);
    if (!hit || hit.version !== this.schemaVersion) {
      const plan = decodePlan(task.plan);
      validatePlan(plan, this.validateCatalog);
      const types = plan.op === 'project' ? plan.exprs.map(typeOf) : [];
      hit = { version: this.schemaVersion, program: this.planProgram(plan, types.map((t, i) => ({ name: `c${i}`, type: t, collation: Collation.Binary, affinity: 'NONE' })), task.params.length) };
      if (this.partialPrograms.size >= 16) this.partialPrograms.delete(this.partialPrograms.keys().next().value!);
      this.partialPrograms.set(task.key, hit);
    }
    return this.runProgram(hit.program, task.params);
  }

  private readonly partialPrograms = new Map<string, { version: number; program: Program }>();

  /** Merge partial rows (from {@link runPartial} over every range) into the result of `sql`. */
  mergePartials(st: PreparedStatement | string, params: BindParams | undefined, partials: SqlValue[][]): QueryResult {
    const m = this.morselOf(st);
    if (!m) throw new SmaltError('SMALT_ERROR', 'statement cannot run as partial aggregates');
    this.morsel = { rows: partials, keys: m.q.keyCount, width: m.q.types.length, types: m.q.types };
    try {
      const values: SqlValue[] = new Array(m.parsed.paramCount).fill(null);
      if (st instanceof PlanStatement) st.bindInto(params, values);
      else bindParamValues(m.parsed, params, values);
      const p = (m.merge ??= this.planProgram(m.q.merge, m.columns, m.parsed.paramCount));
      return { columns: p.columns, rows: this.runProgram(p, values) };
    } finally {
      this.morsel = null;
    }
  }

  /** A read-only program for `plan` (validated), with `paramCount` parameters in its first registers. */
  private planProgram(plan: PlanOp, columns: ResultColumnInfo[], paramCount: number): Program {
    const regs = new Registers(paramCount);
    const planner = new Planner(this.plannerDeps(), regs);
    const qp = planner.planPlan(plan, columns);
    if (!qp) throw new SmaltError('SMALT_INTERNAL', 'the physical planner declined a plan');
    return programOf({ plan: qp, readonly: true, regCount: regs.count, columns: qp.columns.map((c) => c.name), columnTypes: qp.columns.map((c) => c.type) });
  }

  /** Run read-only program `p` with `params` in its first registers; its rows. */
  private runProgram(p: Program, params: SqlValue[]): SqlValue[][] {
    const regs: SqlValue[] = new Array(Math.max(p.regCount, params.length)).fill(null);
    for (let i = 0; i < params.length; i++) regs[i] = params[i];
    return this.execute(p, () => {
      const root = p.plan!.root;
      const out = p.plan!.outRegs;
      const rows: SqlValue[][] = [];
      try {
        root.open(regs);
        while (root.next()) rows.push(out.map((g) => regs[g]));
      } finally {
        root.close();
      }
      return rows;
    });
  }

  /**
   * Keep writes out (they fail with SMALT_BUSY, like during an open query cursor) until the
   * returned release function is called: morsels running on readers must all see one commit.
   */
  holdReads(): () => void {
    const token: OpenCursor = { place: -1, close: () => void this.activeCursors.delete(token) };
    this.activeCursors.add(token);
    return token.close;
  }

  /** {@link parallelSplit} + {@link partialTask} + {@link runPartial} + {@link mergePartials} in this thread (tests). */
  queryMorsels(sql: PreparedStatement | string, params?: BindParams, parts = 4, minRows = 0): QueryResult | null {
    const ranges = this.parallelSplit(sql, parts, minRows);
    if (!ranges) return null;
    const partials: SqlValue[][] = [];
    // Each task as a reader receives it: a structured clone.
    for (const r of ranges) partials.push(...this.runPartial(structuredClone(this.partialTask(sql, params, r.lo, r.hi))));
    return this.mergePartials(sql, params, partials);
  }

  // ---------------------------------------------------------------- columnar tables (M7.3)

  /** Columnar tables written by the running statement (compacted at its end). */
  private readonly columnarTouched = new Set<TableSchema>();

  /**
   * The segment reader of a columnar table or columnar materialized view. `fresh`: re-read the
   * header (a columnar table's compaction appends row groups; a view's segments only change by
   * refresh, which replaces the reader).
   */
  private storeOf(t: TableSchema, fresh = false): ColumnStore {
    const c = t.columnar;
    if (!c) return (t.matview!.store ??= new ColumnStore(this.tree(t.rootPage)));
    if (c.store === undefined) c.store = new ColumnStore(this.tree(c.segRoot));
    else if (fresh) c.store.refreshHeader();
    return c.store;
  }

  /** Estimated rows of a table (columnar: segment rows, plus the delta store for a columnar table). */
  private liveRows(t: TableSchema): number {
    if (t.matview?.storage === 'columnar') return this.storeOf(t).rows;
    const tree = this.rowsNow(t.rootPage);
    return t.columnar ? this.storeOf(t, true).rows + tree : tree;
  }

  /**
   * @internal Estimated rows of the row table with this root: its tree's, and the rows its graph's index holds that
   * it has not yet (ADR 0042, section 2).
   */
  rowsNow(root: number): number {
    return Math.max(0, this.tree(root).estimateCount() + this.pending.ahead(root));
  }

  /**
   * Decoded chunks may describe rolled-back row groups (their keys get reused): drop them. Segments
   * written by committed statements never change in place, so the caches survive everything else.
   */
  private dropColumnarCaches(): void {
    for (const t of [...this.tables.values(), ...this.shadowedMain.values()]) {
      if (t.columnar) {
        t.columnar.store = undefined;
        t.columnar.counts = undefined;
        t.columnar.deleted = undefined;
      }
    }
  }

  /**
   * The deleted rowids of a columnar table, cached until deletions change in this connection or a
   * new commit is visible (a reader's refresh, another connection's writes).
   */
  private deletedRowsOf(t: TableSchema): Set<number | bigint> | null {
    const c = t.columnar!;
    const key = `${this.pager.changeCounter}:${c.delVersion ?? 0}:${c.delRoot}`;
    if (c.deleted?.key !== key) c.deleted = { key, set: loadDeleted(this.tree(c.delRoot)) };
    return c.deleted.set;
  }

  /** Upsert (or with `info` null, delete) a table's row in smalt_columnar. */
  private writeColumnarMeta(name: string, info: { segRoot: number; delRoot: number } | null): void {
    this.upsertMetaRow(this.tables.get('smalt_columnar')!, name, info && (() => [name, info.segRoot, info.delRoot]));
  }

  /** Attach segment and deletion roots to columnar tables (from smalt_columnar). */
  private loadColumnar(columnarTables: ReadonlySet<string>): void {
    const meta = this.tables.get('smalt_columnar');
    const roots = new Map<string, { segRoot: number; delRoot: number }>();
    if (meta) {
      const reader = new RecordReader(meta.layout, meta.recordDefaults);
      const c = this.tree(meta.rootPage).cursor();
      try {
        for (let ok = c.first(); ok; ok = c.next()) {
          c.loadValue();
          reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
          roots.set(String(reader.column(0)).toLowerCase(), { segRoot: Number(reader.column(1)), delRoot: Number(reader.column(2)) });
        }
      } finally {
        c.close();
      }
    }
    for (const t of this.tables.values()) {
      if (!columnarTables.has(t.name.toLowerCase())) continue;
      const r = roots.get(t.name.toLowerCase());
      if (!r) throw new SmaltError('SMALT_CORRUPT', `columnar table ${t.name} has no segments`);
      t.columnar = { ...r };
    }
  }

  /** Values of every delta-store row of `t`, in rowid order, with the rowid appended. */
  private *deltaRows(t: TableSchema): Generator<{ rowid: number | bigint; row: SqlValue[] }> {
    const reader = new RecordReader(t.layout, t.recordDefaults);
    const ncols = t.columns.length;
    const c = this.tree(t.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadKey();
        const rowid = readRowidKey(c.keyBytes, c.keyOffset);
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        const row: SqlValue[] = new Array(ncols + 1);
        for (let i = 0; i < ncols; i++) row[i] = i === t.rowidAlias ? null : reader.column(i);
        row[ncols] = rowid;
        yield { rowid, row };
      }
    } finally {
      c.close();
    }
  }

  /**
   * End of a statement that wrote columnar tables: once the delta store holds a row group's worth
   * of rows, move whole row groups into the segments; rewrite the segments when deletions pile up.
   */
  private compactTouched(): void {
    for (const t of this.columnarTouched) {
      if (!t.columnar || this.getTable(t.name, 'main') !== t) continue; // dropped meanwhile
      const store = this.storeOf(t, true);
      // Running counts (kept by the writer); counted once when missing (after a rollback or reload).
      const counts = (t.columnar.counts ??= { delta: this.tree(t.rootPage).count(), deleted: this.tree(t.columnar.delRoot).count() });
      const deltaCount = counts.delta;
      const delCount = counts.deleted;
      if (delCount > Math.max(COMPACT_ROWS, store.rows / 4)) {
        this.rewriteColumnar(t, true);
        continue;
      }
      if (deltaCount < COMPACT_ROWS) continue;
      t.columnar.counts = undefined; // rows move out of the delta store: recount next time
      if (!this.appendDelta(t)) this.rewriteColumnar(t, true);
    }
    this.columnarTouched.clear();
  }

  /**
   * Move delta rows into new row groups, in whole row groups, oldest rowids first. Rows whose
   * rowid is also hidden in the segments (updated segment rows) stay: the deletion tree would hide
   * them too. Returns false when fewer than a row group's worth could move (rewrite instead).
   */
  private appendDelta(t: TableSchema): boolean {
    const c = t.columnar!;
    const ncols = t.columns.length + 1;
    const deleted = loadDeleted(this.tree(c.delRoot));
    const cols: SqlValue[][] = Array.from({ length: ncols }, () => new Array<SqlValue>(ROW_GROUP_ROWS));
    const moved: (number | bigint)[] = [];
    let batch: (number | bigint)[] = [];
    let n = 0;
    let appender: ColumnStoreAppender | null = null;
    for (const { rowid, row } of this.deltaRows(t)) {
      if (deleted?.has(rowid)) continue;
      for (let k = 0; k < ncols; k++) cols[k][n] = row[k];
      batch.push(rowid);
      if (++n === ROW_GROUP_ROWS) {
        (appender ??= new ColumnStoreAppender(this.tree(c.segRoot))).addRowGroup(cols, n);
        moved.push(...batch);
        batch = [];
        n = 0;
      }
    }
    if (appender === null) return false;
    appender.finish();
    const delta = this.tree(t.rootPage);
    if (n === 0 && deleted === null) delta.clear();
    else {
      const key = new Uint8Array(ROWID_KEY_SIZE);
      for (const id of moved) {
        writeRowidKey(key, 0, id);
        delta.delete(key);
      }
    }
    this.storeOf(t, true);
    return true;
  }

  /**
   * Rewrite a columnar table's segments: live segment rows and all delta rows go into a new column
   * store (`keep` false: an empty one, for DELETE without WHERE); the delta store and deletions are
   * emptied. A new segment root changes the schema (readers reload it). Returns the rows dropped
   * (`keep` false) or 0.
   */
  private rewriteColumnar(t: TableSchema, keep: boolean): number {
    const c = t.columnar!;
    const ncols = t.columns.length;
    const store = this.storeOf(t, true);
    const delTree = this.tree(c.delRoot);
    const delta = this.tree(t.rootPage);
    const deleted = loadDeleted(delTree);
    const segRoot = BTree.create(this.pager);
    let dropped = 0;
    if (keep) {
      const w = new ColumnStoreWriter(this.tree(segRoot), ncols + 1);
      const row: SqlValue[] = new Array(ncols + 1);
      try {
        for (let rg = 0; rg < store.rowGroups; rg++) {
          const rows = store.meta(rg).rows;
          const gone = deletedBitmap(store, rg, ncols, deleted);
          const chunks = Array.from({ length: ncols + 1 }, (_, k) => store.chunk(rg, k));
          for (let i = 0; i < rows; i++) {
            if (gone !== null && gone[i] === 1) continue;
            for (let k = 0; k <= ncols; k++) row[k] = chunkValue(chunks[k], i);
            w.add(row);
          }
        }
        for (const { row: r } of this.deltaRows(t)) w.add(r);
        w.finish();
      } catch (e) {
        w.abort();
        throw e;
      }
    } else {
      dropped = delta.count() + store.rows - delTree.count();
    }
    this.freshTree(c.segRoot).destroy();
    delTree.clear();
    delta.clear();
    c.segRoot = segRoot;
    c.store = undefined;
    c.counts = { delta: 0, deleted: 0 };
    c.delVersion = (c.delVersion ?? 0) + 1;
    c.deleted = undefined;
    this.writeColumnarMeta(t.name, c);
    this.dirtySchema = true;
    this.schemaChanged();
    return dropped;
  }

  /** Build materialized views' table schemas from catalog rows and smalt_matview. */
  private loadMatviews(rows: { name: string; rootpage: number; sql: string | null }[], defOf: (key: string) => Extract<StoredDef, { kind: 'matview' }>): void {
    if (rows.length === 0) return;
    const t = this.tables.get('smalt_matview');
    if (!t) throw new SmaltError('SMALT_CORRUPT', 'materialized views without smalt_matview');
    const meta = new Map<string, { layout: string; populated: boolean; fresh: boolean; refreshedAt: string | null }>();
    const reader = new RecordReader(t.layout, t.recordDefaults);
    const c = this.tree(t.rootPage).cursor();
    for (let ok = c.first(); ok; ok = c.next()) {
      c.loadValue();
      reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
      const p = reader.column(2);
      meta.set(String(reader.column(0)).toLowerCase(), { layout: String(reader.column(1)), populated: p === 1 || p === 2, fresh: p === 2, refreshedAt: reader.column(3) as string | null });
    }
    c.close();
    for (const r of rows) {
      const m = meta.get(r.name.toLowerCase());
      if (!m) throw new SmaltError('SMALT_CORRUPT', `missing metadata for materialized view ${r.name}`);
      const def = defOf(r.name.toLowerCase());
      let root = r.rootpage;
      let populated = m.populated;
      let fresh = m.fresh;
      let refreshedAt = m.refreshedAt;
      if (root === MEM_BASE) {
        // Memory-resident: the runtime root, or a new empty tree after reopening (rebuilt at open).
        let mv = this.memViews.get(r.name.toLowerCase());
        if (!mv) {
          mv = { root: this.createTree(true), indexRoots: new Map(), populated: false, refreshedAt: null, fresh: false };
          this.memViews.set(r.name.toLowerCase(), mv);
        }
        root = mv.root;
        populated = mv.populated;
        fresh = mv.fresh;
        refreshedAt = mv.refreshedAt;
      }
      const layout = decodeDef({ def: m.layout, exprs: null }, `${r.name} layout`);
      if (layout.kind !== 'table') throw new SmaltError('SMALT_CORRUPT', `layout of materialized view ${r.name} is not a table`);
      const { table } = tableSchemaFromDef(layout.table, layoutText(layout.table), root);
      const storage = String(def.options.storage ?? 'row').toLowerCase() as MatViewInfo['storage'];
      table.matview = { sql: r.sql!, language: def.language, options: { ...def.options }, storage, populated, refreshedAt, fresh, ...(def.columns ? { columns: [...def.columns] } : {}), ...(def.interface ? { interface: def.interface.map((c) => ({ ...c })) } : {}) };
      this.tables.set(table.name.toLowerCase(), table);
    }
  }

  /** Tables and views a view's query reads (lower-case names), through views: its language reads them from its source. */
  private sourceDeps(source: Source, seen = new Set<string>()): Set<string> {
    const out = new Set<string>();
    for (const r of languagePart(this.languageOf(source.language), 'viewReferences')(source)) {
      const n = r.name.toLowerCase();
      out.add(n);
      const view = this.getView(n);
      if (view && !seen.has(n)) {
        seen.add(n);
        for (const d of this.sourceDeps(view.source, seen)) out.add(d);
      }
    }
    return out;
  }

  /**
   * What a materialized view reads (cached until the names it reads change), or null when its language cannot say: the
   * language is not registered here, or reads no views' references. Nothing that every statement runs may fail on that.
   */
  private matviewDeps(m: MatViewInfo): Set<string> | null {
    if (m.deps) return m.deps;
    try {
      return (m.deps = this.sourceDeps({ language: m.language, text: m.sql }));
    } catch {
      return null; // not cached: the language may be registered later
    }
  }

  /** A registered language, by name (plan/language.ts `registerLanguage`). */
  private languageOf(name: string): SmaltLanguage {
    const l = registeredLanguage(name);
    if (!l) throw new SmaltError('SMALT_MISUSE', `this is written in ${name}, which is not registered`);
    return l;
  }

  /**
   * An object named `name` was created, dropped, renamed or redefined: materialized views that
   * read that name are no longer known to be fresh, and cached dependencies (which expand views)
   * are recomputed.
   */
  private objectChanged(name: string): void {
    for (const t of this.tables.values()) if (t.matview) t.matview.deps = undefined;
    this.touchName(name.toLowerCase());
  }

  /**
   * A write to `table` is about to happen: materialized views over it stop being fresh (in this
   * transaction, so a rollback makes them fresh again). Readers reload the schema to notice.
   */
  private touchTable(table: TableSchema): void {
    this.touchName(table.name.toLowerCase());
  }

  /** Mark fresh materialized views that read the object named `lower` stale. */
  /** Materialized views (cached per schema version: touchName runs for every DML statement). */
  private matviewTables(): TableSchema[] {
    if (this.mvList?.version !== this.schemaVersion) this.mvList = { version: this.schemaVersion, list: [...this.tables.values()].filter((t) => t.matview) };
    return this.mvList.list;
  }
  private mvList: { version: number; list: TableSchema[] } | null = null;

  private touchName(lower: string): void {
    if (this.rebuilding) return;
    let changed = false;
    for (const t of this.matviewTables()) {
      const m = t.matview!;
      if (!m.fresh) continue;
      // A view whose reads are unknown (its language is not registered here) may read anything: it goes stale.
      const deps = this.matviewDeps(m);
      if (deps && !deps.has(lower)) continue;
      m.fresh = false;
      this.writeMatviewMeta(t.name, { populated: m.populated, refreshedAt: m.refreshedAt, fresh: false });
      changed = true;
    }
    if (changed) {
      this.dirtySchema = true;
      this.schemaChanged();
    }
  }


  /** ANALYZE [schema | [schema.]table-or-index]: gather optimizer statistics and store them in smalt_stat. */
  private analyze(target: string | undefined, schema?: string): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    // Main tables only (shadowed ones included): statistics are stored in the file, keyed by name.
    const mainTables = [...this.tables.values(), ...this.shadowedMain.values()].filter((t) => !t.temp);
    let tables = mainTables.filter((t) => !t.system && t.name.toLowerCase() !== 'smalt_stat' && !isColumnar(t));
    const s = schema?.toLowerCase();
    if (s !== undefined && s !== 'main' && s !== 'temp') throw new SmaltError('SMALT_ERROR', `unknown database ${schema}`);
    // As in SQLite, a bare schema name analyzes that schema (TEMP tables are never analyzed).
    if (s === undefined && target?.toLowerCase() === 'temp') return none;
    if (s === undefined && target?.toLowerCase() === 'main') target = undefined;
    if (target) {
      const lower = target.toLowerCase();
      const t = s === 'temp' ? undefined : this.getTable(target, 'main');
      const idx = this.indexes.get(lower);
      const idxOwner = idx && this.tables.get(idx.table.toLowerCase());
      const tempTarget = this.tempTables.has(lower) || idxOwner?.temp === true;
      if (!t && tempTarget && s !== 'main') return none; // TEMP tables are not analyzed
      if (t) tables = isColumnar(t) ? [] : [t];
      else if (idxOwner && !idxOwner.temp && s !== 'temp') tables = [idxOwner];
      else throw new SmaltError('SMALT_ERROR', `no such table or index: ${s ? `${schema}.` : ''}${target}`);
    }
    if (!this.tables.has('smalt_stat')) {
      this.createTable(systemTableOp('smalt_stat'), true);
    }
    const stat = this.tables.get('smalt_stat')!;
    const w = new TableWriter(stat, this.pager, (root) => this.tree(root));
    // Remove old rows for these tables.
    const names = new Set(tables.map((t) => t.name.toLowerCase()));
    const reader = new RecordReader(stat.layout, stat.recordDefaults);
    const stale: (number | bigint)[] = [];
    const c = this.tree(stat.rootPage).cursor();
    for (let ok = c.first(); ok; ok = c.next()) {
      c.loadValue();
      reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
      if (names.has(String(reader.column(0)).toLowerCase())) {
        c.loadKey();
        stale.push(readRowidKey(c.keyBytes, c.keyOffset));
      }
    }
    c.close();
    for (const id of stale) w.deleteRow(id);
    for (const t of tables) {
      const ts = analyzeTable(this.tree(t.rootPage), t);
      w.writeRow([t.name, null, JSON.stringify(ts)], w.newRowid());
      t.stats = ts;
      for (const ix of t.indexes) {
        const is = analyzeIndex(this.tree(ix.rootPage), ix);
        w.writeRow([t.name, ix.name, JSON.stringify(is)], w.newRowid());
        ix.stats = is;
      }
    }
    this.schemaChanged();
    return none;
  }

  /** Sampled statistics per table schema object (a schema reload drops them with the old objects). */
  private readonly sampled = new WeakMap<TableSchema, { stats: TableStats | undefined; at: number }>();

  /**
   * Statistics for a table that has not been ANALYZEd, computed on first use by the planner and
   * recomputed when the table's size (estimated from the tree shape) has changed 4x or more.
   */
  private sampledStats(t: TableSchema): TableStats | undefined {
    if (t.name.toLowerCase().startsWith('smalt_') || isColumnar(t)) return undefined;
    const tree = this.tree(t.rootPage);
    const live = tree.estimateCount();
    const hit = this.sampled.get(t);
    if (hit && Math.max(live, 64) < Math.max(hit.at, 64) * 4 && Math.max(hit.at, 64) < Math.max(live, 64) * 4) return hit.stats;
    // A table that is behind its graph's index (ADR 0042, section 2) is sampled as it is: an estimate may be behind.
    const stats = tree.trusted(() => sampleTable(tree, t, live));
    this.sampled.set(t, { stats, at: live });
    return stats;
  }

  /** Attach persisted statistics (smalt_stat) to the in-memory schema. */
  private loadStats(): void {
    const stat = this.tables.get('smalt_stat');
    if (!stat) return;
    const reader = new RecordReader(stat.layout, stat.recordDefaults);
    const c = this.tree(stat.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        const tbl = this.getTable(String(reader.column(0)), 'main');
        const idxName = reader.column(1);
        const json = reader.column(2);
        if (!tbl || typeof json !== 'string') continue;
        try {
          const parsed = JSON.parse(json);
          if (idxName === null) tbl.stats = parsed;
          else {
            const ix = tbl.indexes.find((i) => i.name.toLowerCase() === String(idxName).toLowerCase());
            if (ix) ix.stats = parsed;
          }
        } catch {
          /* ignore malformed stats */
        }
      }
    } finally {
      c.close();
    }
  }

  // ---------------------------------------------------------------- DDL

  private checkNewName(name: string, kind: string): void {
    const lower = name.toLowerCase();
    if (lower.startsWith('smalt_') || lower.startsWith('sqlite_')) throw new SmaltError('SMALT_ERROR', `object name reserved for internal use: ${name}`);
    const existing = this.catalogEntries.get(lower);
    const label = (t: string): string => (t === 'external' ? 'external table' : t === 'matview' ? 'materialized view' : t);
    if (existing) throw new SmaltError('SMALT_ERROR', `${label(existing.type === kind ? kind : existing.type)} ${name} already exists`);
  }

  /** A TEMP table or view that a view's query reads (directly or through views), if any. */
  private tempDependency(source: Source): string | undefined {
    if (this.tempTables.size === 0 && this.tempViews.size === 0) return undefined;
    return [...this.sourceDeps(source)].find((d) => this.tempTables.has(d) || this.tempViews.has(d));
  }

  // ---------------------------------------------------------------- connections and external tables (M8)

  private createConnection(stmt: Extract<SchemaOp, { op: 'createConnection' }>): RunResult {
    // Its language, as other objects record theirs (SQL is the default), so ALTER TABLE asks the right one about its text.
    const stored: StoredDef = { kind: 'connection', options: stmt.options, ...(stmt.source ? (stmt.source.language !== 'sql' ? { language: stmt.source.language } : {}) : { described: true as const }) };
    const sql = stmt.source?.text ?? describeDefinition(stored);
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const lower = stmt.name.toLowerCase();
    if (this.connections.has(lower)) {
      if (stmt.ifNotExists) return none;
      throw new SmaltError('SMALT_ERROR', `connection ${stmt.name} already exists`);
    }
    // Types, their options and checks come from plugins (@smaltdb/external: http, s3, azure).
    this.external.plugins.checkConnection(stmt.name, stmt.options);
    this.dirtySchema = true;
    this.addCatalogRow('connection', stmt.name, stmt.name, 0, sql, connectionKey(stmt.name), stored);
    this.connections.set(lower, { name: stmt.name, options: stmt.options, sql, ...(stmt.source && stmt.source.language !== 'sql' ? { language: stmt.source.language } : {}), ...(stmt.source ? {} : { described: true }) });
    this.schemaChanged();
    return none;
  }

  // ---------------------------------------------------------------- property graphs (ADR 0033, G4)

  /** The property graph whose node or edge table `table` (lower case, main) is, or undefined. */
  private graphUsing(table: string): string | undefined {
    for (const g of this.graphs.values()) if ([...g.graph.nodes, ...g.graph.edges, ...(g.graph.labels ? [g.graph.labels] : [])].some((x) => x.table.toLowerCase() === table)) return g.graph.name;
    return undefined;
  }

  /** The columns of `table` (lower case) that graphs name: ids, endpoints and props. */
  private graphColumns(table: string): Set<string> {
    const out = new Set<string>();
    for (const g of this.graphs.values()) {
      for (const n of g.graph.nodes) if (n.table.toLowerCase() === table) [n.id, n.props].forEach((c) => c && out.add(c.toLowerCase()));
      for (const e of g.graph.edges) if (e.table.toLowerCase() === table) [e.start, e.end, e.props].forEach((c) => c && out.add(c.toLowerCase()));
      const l = g.graph.labels;
      if (l && l.table.toLowerCase() === table) [l.node, l.label].forEach((c) => out.add(c.toLowerCase()));
    }
    return out;
  }

  /**
   * A graph's definition checked against the catalog (ADR 0033, G4): its tables are row tables in main, each listed
   * once and in no other graph than `self`; node ids are INTEGER PRIMARY KEYs, endpoints INTEGER, props MAP. Normalized.
   */
  private checkGraph(g: PropertyGraphDef, self?: string): PropertyGraphDef {
    const fail = (message: string): never => {
      throw new SmaltError('SMALT_ERROR', `property graph ${g.name}: ${message}`);
    };
    if (g.nodes.length === 0) fail('a graph needs at least one node table');
    const seen = new Map<string, string>();
    // Labels and relationship types are case-sensitive unless the graph says not (`caseSensitive: false`); table names
    // never are.
    const unique = (what: string, name: string) => {
      const k = `${what}:${what === 'table' || g.caseSensitive === false ? name.toLowerCase() : name}`;
      if (seen.has(k)) fail(`${what} ${name} is listed twice`);
      seen.set(k, name);
    };
    const tableOf = (name: string) => {
      const t = this.catalog.table(name, 'main');
      if (!t) return fail(`no such table: ${name}`);
      // A graph that keeps history keeps it for all its tables, the same way.
      const kept = this.tables.get(name.toLowerCase())?.history;
      if (g.history !== undefined && kept !== g.history) fail(`table ${name} ${kept ? `keeps ${kept} history` : 'keeps no history'}: the graph's tables keep ${g.history} history (set when a table is created)`);
      if (t.kind !== 'table') fail(`${name} is not a table (a ${t.kind === 'materializedView' ? 'materialized view' : t.kind === 'external' ? 'external table' : 'system table'})`);
      if (t.storage !== 'row') fail(`table ${name} is columnar: a graph's tables are row tables`);
      const user = this.graphUsing(name.toLowerCase());
      if (user && user.toLowerCase() !== self) fail(`table ${name} is already used by property graph ${user}`);
      return t;
    };
    const column = (t: ReturnType<typeof tableOf>, name: string, role: string, want: 'INTEGER' | 'MAP' | 'TEXT') => {
      const c = t.columns.find((x) => x.name.toLowerCase() === name.toLowerCase());
      if (!c) return fail(`table ${t.name} has no column ${name}`);
      if (c.storageType !== want) fail(`the ${role} column ${t.name}.${c.name} is ${c.storageType}, not ${want === 'MAP' ? 'a MAP (map<text, …>)' : want}`);
      return c;
    };
    for (const n of g.nodes) {
      unique('label', n.label);
      unique('table', n.table);
      const t = tableOf(n.table);
      // The id is the rowid: unique in its table, and found by a B+tree seek when the graph checks it.
      if (!column(t, n.id, 'id', 'INTEGER').rowid) fail(`the id column ${t.name}.${n.id} must be the table's INTEGER PRIMARY KEY`);
      if (n.props !== undefined) column(t, n.props, 'props', 'MAP');
    }
    for (const e of g.edges) {
      unique('relationship type', e.type);
      unique('table', e.table);
      const t = tableOf(e.table);
      column(t, e.start, 'start', 'INTEGER');
      column(t, e.end, 'end', 'INTEGER');
      if (e.props !== undefined) column(t, e.props, 'props', 'MAP');
    }
    const l = g.labels;
    if (l) {
      unique('table', l.table);
      const t = tableOf(l.table);
      column(t, l.node, 'node', 'INTEGER');
      column(t, l.label, 'label', 'TEXT');
    }
    return {
      name: g.name,
      nodes: g.nodes.map((n) => ({ label: n.label, table: n.table, id: n.id, ...(n.props !== undefined ? { props: n.props } : {}), ...(n.copy ? { copy: true } : {}) })),
      edges: g.edges.map((e) => ({ type: e.type, table: e.table, start: e.start, end: e.end, ...(e.props !== undefined ? { props: e.props } : {}) })),
      ...(l ? { labels: { table: l.table, node: l.node, label: l.label } } : {}),
      ...(g.history !== undefined ? { history: g.history } : {}),
      ...(g.caseSensitive === false ? { caseSensitive: false } : {}),
    };
  }

  private createPropertyGraph(stmt: Extract<SchemaOp, { op: 'createPropertyGraph' }>): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const g = stmt.graph;
    const fail = (message: string): never => {
      throw new SmaltError('SMALT_ERROR', `property graph ${g.name}: ${message}`);
    };
    if (this.graphs.has(g.name.toLowerCase())) {
      if (stmt.ifNotExists) return none;
      throw new SmaltError('SMALT_ERROR', `property graph ${g.name} already exists`);
    }
    const def = this.checkGraph(g);
    const stored: StoredDef = { kind: 'graph', graph: def, ...(stmt.source ? (stmt.source.language !== 'sql' ? { language: stmt.source.language } : {}) : { described: true as const }) };
    const sql = stmt.source?.text ?? describeDefinition(stored);
    this.dirtySchema = true;
    // An engine that doesn't know property graphs must not read or write this file (ADR 0033 step 0).
    this.pager.requireFeatures(FEATURE_PROPERTY_GRAPHS);
    this.addCatalogRow('graph', g.name, g.name, 0, sql, graphKey(g.name), stored);
    this.graphs.set(g.name.toLowerCase(), { graph: def, sql, ...(stmt.source && stmt.source.language !== 'sql' ? { language: stmt.source.language } : {}), ...(stmt.source ? {} : { described: true }) });
    this.schemaChanged();
    return none;
  }

  /**
   * A label or relationship type added to a graph (ADR 0033, decision 11: made on first use). Its table, by default
   * named after it, is created when there is none: `id INTEGER PRIMARY KEY` and `props map<text, any>` for a label;
   * `start`, `end` and `props`, with indexes on `(start, end)` and on `(end, start)` for a type (ADR 0033: a hop from
   * a node to its other end reads the index alone, not the table). An existing table is checked as
   * createPropertyGraph checks one. One transaction: the table, its indexes and the graph's new record.
   */
  private alterPropertyGraph(stmt: Extract<SchemaOp, { op: 'alterPropertyGraph' }>): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const entry = this.graphs.get(stmt.name.toLowerCase());
    if (!entry) throw new SmaltError('SMALT_ERROR', `no such property graph: ${stmt.name}`);
    const g = entry.graph;
    const a = stmt.action;
    if (a.kind === 'addLabelIndex') return this.addLabelIndex(g, a.table, stmt.ifNotExists === true);
    const isLabel = a.kind === 'addLabel';
    const name = isLabel ? a.label : a.type;
    // Labels and types are case-sensitive (`Person` and `person` are two labels) unless the graph says not.
    const same = g.caseSensitive === false ? (x: string) => x.toLowerCase() === name.toLowerCase() : (x: string) => x === name;
    const have = isLabel ? g.nodes.some((n) => same(n.label)) : g.edges.some((e) => same(e.type));
    if (have) {
      if (stmt.ifNotExists) return none;
      throw new SmaltError('SMALT_ERROR', `property graph ${g.name} already has ${isLabel ? 'label' : 'relationship type'} ${name}`);
    }
    // Named after the label or type unless given; when that name is a table of this graph already (a label differing
    // only in case: table names ignore case), the first free `<name>_<n>`.
    let tableName = a.table ?? name;
    if (a.table === undefined && this.graphUsing(tableName.toLowerCase())?.toLowerCase() === g.name.toLowerCase()) {
      let n = 2;
      while (this.catalog.table(`${name}_${n}`, 'main')) n++;
      tableName = `${name}_${n}`;
    }
    const existing = this.catalog.table(tableName, 'main');
    let next: PropertyGraphDef;
    if (existing) {
      // Adopt it: the columns are the conventional ones, checked as any graph's are.
      next = isLabel ? { ...g, nodes: [...g.nodes, { label: name, table: existing.name, id: 'id', ...(existing.columns.some((c) => c.name.toLowerCase() === 'props') ? { props: 'props' } : {}), ...(a.copy ? { copy: true } : {}) }] } : { ...g, edges: [...g.edges, { type: name, table: existing.name, start: 'start', end: 'end', ...(existing.columns.some((c) => c.name.toLowerCase() === 'props') ? { props: 'props' } : {}) }] };
      next = this.checkGraph(next, g.name.toLowerCase());
    } else {
      const col = (n: string, type: 'INTEGER' | 'MAP', declaredType = type === 'MAP' ? 'map<text, any>' : 'INTEGER') => ({ name: n, declaredType, type, notNull: false, collation: 'binary' as const });
      const key = (column: number) => ({ column, desc: false, collation: 'binary' as const });
      const table: TableDef = isLabel
        ? { name: tableName, columns: [col('id', 'INTEGER'), col('props', 'MAP')], keys: [{ kind: 'primaryKey', columns: [key(0)], ofColumn: 0 }], checks: [], foreignKeys: [], storage: 'row', ...(g.history ? { history: g.history } : {}) }
        : { name: tableName, columns: [col('start', 'INTEGER'), col('end', 'INTEGER'), col('props', 'MAP')], keys: [], checks: [], foreignKeys: [], storage: 'row', ...(g.history ? { history: g.history } : {}) };
      next = isLabel ? { ...g, nodes: [...g.nodes, { label: name, table: tableName, id: 'id', props: 'props', ...(a.copy ? { copy: true } : {}) }] } : { ...g, edges: [...g.edges, { type: name, table: tableName, start: 'start', end: 'end', props: 'props' }] };
      this.createTable({ op: 'createTable', table, temp: false, ifNotExists: false });
      if (!isLabel) {
        for (const [i, c] of ['start', 'end'].entries()) this.createIndex({ op: 'createIndex', index: { name: `${tableName}_${c}`, table: tableName, columns: [key(i), key(1 - i)], unique: false }, ifNotExists: false });
      }
      next = this.checkGraph(next, g.name.toLowerCase());
    }
    this.replaceGraph(next);
    return none;
  }

  /**
   * A graph's label index (ADR 0033, decision 5), `<graph>_labels` unless named: `node INTEGER NOT NULL` and
   * `label TEXT NOT NULL`, a unique index on (label, node) that finds a label's nodes, and an index on node that finds a
   * node's labels. An existing table with those columns is adopted.
   */
  private addLabelIndex(g: PropertyGraphDef, table: string | undefined, ifNotExists: boolean): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    if (g.labels) {
      if (ifNotExists) return none;
      throw new SmaltError('SMALT_ERROR', `property graph ${g.name} already has a label index (${g.labels.table})`);
    }
    const tableName = table ?? `${g.name}_labels`;
    if (!this.catalog.table(tableName, 'main')) {
      const col = (name: string, type: 'INTEGER' | 'TEXT') => ({ name, declaredType: type, type, notNull: true, collation: 'binary' as const });
      const key = (column: number) => ({ column, desc: false, collation: 'binary' as const });
      this.createTable({ op: 'createTable', table: { name: tableName, columns: [col('node', 'INTEGER'), col('label', 'TEXT')], keys: [], checks: [], foreignKeys: [], storage: 'row', ...(g.history ? { history: g.history } : {}) }, temp: false, ifNotExists: false });
      this.createIndex({ op: 'createIndex', index: { name: `${tableName}_label`, table: tableName, columns: [key(1), key(0)], unique: true }, ifNotExists: false });
      this.createIndex({ op: 'createIndex', index: { name: `${tableName}_node`, table: tableName, columns: [key(0)], unique: false }, ifNotExists: false });
    }
    this.replaceGraph(this.checkGraph({ ...g, labels: { table: this.catalog.table(tableName, 'main')!.name, node: 'node', label: 'label' } }, g.name.toLowerCase()));
    return none;
  }

  /** A graph's record, replaced (alterPropertyGraph). Its source text no longer says what it is: it is described from now on. */
  private replaceGraph(next: PropertyGraphDef): void {
    const stored: StoredDef = { kind: 'graph', graph: next, described: true };
    const sql = describeDefinition(stored);
    this.dirtySchema = true;
    this.removeCatalogRow(next.name, graphKey(next.name));
    this.addCatalogRow('graph', next.name, next.name, 0, sql, graphKey(next.name), stored);
    this.graphs.set(next.name.toLowerCase(), { graph: next, sql, described: true });
    this.schemaChanged();
  }

  private dropPropertyGraph(stmt: Extract<SchemaOp, { op: 'drop' }>): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const g = this.graphs.get(stmt.name.toLowerCase());
    if (!g) {
      if (stmt.ifExists) return none;
      throw new SmaltError('SMALT_ERROR', `no such property graph: ${stmt.name}`);
    }
    // Its tables stay: they are ordinary tables. The file keeps its feature bit (format.ts: bits are never cleared).
    this.dirtySchema = true;
    this.removeCatalogRow(g.graph.name, graphKey(g.graph.name));
    this.graphs.delete(stmt.name.toLowerCase());
    this.graphIds.delete(stmt.name.toLowerCase());
    this.schemaChanged();
    return none;
  }

  private dropConnection(stmt: Extract<SchemaOp, { op: 'drop' }>): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const c = this.connections.get(stmt.name.toLowerCase());
    if (!c) {
      if (stmt.ifExists) return none;
      throw new SmaltError('SMALT_ERROR', `no such connection: ${stmt.name}`);
    }
    const user = [...this.externals.values()].find((x) => String(x.options.connection ?? '').toLowerCase() === c.name.toLowerCase());
    if (user) throw new SmaltError('SMALT_ERROR', `connection ${c.name} is used by external table ${user.name}`);
    this.dirtySchema = true;
    this.removeCatalogRow(c.name, connectionKey(c.name));
    this.connections.delete(c.name.toLowerCase());
    this.schemaChanged();
    return none;
  }

  /** The connection named by an external table's or table function's `connection` option. */
  private connectionOf(options: Record<string, SqlValue>, label: string): ConnectionInfo | undefined {
    const name = options.connection;
    if (name === undefined || name === null) return undefined;
    const c = this.connections.get(String(name).toLowerCase());
    if (!c) throw new SmaltError('SMALT_ERROR', `${label}: no such connection: ${name}`);
    return { name: c.name, options: c.options };
  }

  /** What to fetch for an external table (reader options without location / connection). */
  private externalSourceOf(def: Omit<ExternalTableDef, 'sql' | 'columns'>, columns: ExternalColumn[] | undefined): ExternalSource {
    const { location, connection: _c, ...options } = def.options;
    if (typeof location !== 'string' || location === '') throw new SmaltError('SMALT_ERROR', `external table ${def.name}: location is required`);
    const fmt = formatOf(location, def.options, def.name, this.external.plugins);
    return { key: `table:${def.name.toLowerCase()}`, label: def.name, location, format: fmt.name, pushdown: !!fmt.pushdown, options, connection: this.connectionOf(def.options, def.name), columns };
  }

  private createExternalTable(stmt: Extract<SchemaOp, { op: 'createExternalTable' }>): RunResult {
    const described = stmt.source ? (stmt.source.language !== 'sql' ? { language: stmt.source.language } : {}) : { described: true as const };
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const lower = stmt.name.toLowerCase();
    if (stmt.ifNotExists && this.externals.has(lower)) return none;
    this.checkNewName(stmt.name, 'external');
    // A format whose plugin is missing first: the error names the plugin rather than one of its
    // options (other format errors, such as an unknown extension, come after the options check).
    if (typeof stmt.options.location === 'string' && stmt.options.location !== '') {
      try {
        formatOf(stmt.options.location, stmt.options, stmt.name, this.external.plugins);
      } catch (e) {
        if (e instanceof SmaltError && e.code === 'SMALT_PLUGIN_MISSING') throw e;
      }
    }
    checkReaderOptions(stmt.options, new Set(['location', 'connection', ...this.external.plugins.readerOptions()]), stmt.name);
    const seen = new Set<string>();
    for (const c of stmt.columns) {
      if (c.constrained) throw new SmaltError('SMALT_ERROR', `external table ${stmt.name}: columns cannot have constraints`);
      if (seen.has(c.name.toLowerCase())) throw new SmaltError('SMALT_ERROR', `duplicate column name: ${c.name}`);
      seen.add(c.name.toLowerCase());
    }
    let columns: ExternalColumn[] = stmt.columns.map((c) => ({ name: c.name, declType: c.declaredType }));
    const source = this.externalSourceOf({ name: stmt.name, options: stmt.options }, columns.length ? columns : undefined);
    let text: string | undefined = stmt.source?.text;
    if (columns.length === 0) {
      // Columns inferred from the source now (fetched by the async API; Parquet: only its footer), and stored with the table.
      const data = this.external.data(schemaSourceOf(source));
      if (data.columns.length === 0) throw externalError(source, 'no columns found (the source is empty)');
      columns = data.columns.map((c) => ({ name: c.name, declType: c.declType || 'ANY', ...(isFormatType(c.type) ? { type: c.type } : {}) }));
      if (stmt.source) text = languagePart(this.languageOf(stmt.source.language), 'sourceEditor').externalTable(stmt.name, columns.map((c) => ({ name: c.name, declaredType: c.declType })), stmt.options);
    }
    const stored: StoredDef = { kind: 'external', columns: columns.map((c) => ({ name: c.name, declaredType: c.declType, ...(c.type ? { type: c.type } : {}) })), options: stmt.options, ...described };
    text ??= describeDefinition(stored);
    this.dirtySchema = true;
    this.addCatalogRow('external', stmt.name, stmt.name, 0, text, undefined, stored);
    this.externals.set(lower, { name: stmt.name, columns, options: stmt.options, sql: text, ...described });
    this.objectChanged(stmt.name);
    this.schemaChanged();
    return none;
  }

  /** @internal An external table as the planner scans it. */
  private externalTableScan(name: string): ExternalScan | undefined {
    const def = this.externals.get(name.toLowerCase());
    if (!def) return undefined;
    const source = this.externalSourceOf(def, def.columns);
    return {
      label: `${def.name} (${source.location})`,
      source,
      // Declared types are conversions, not guarantees (text that does not convert stays text); a date or time type
      // the format gave is a guarantee (its values were checked when read).
      columns: def.columns.map((c) => ({ name: c.name, declType: c.declType, type: (c.type ?? 'any') as StaticType })),
      rows: () => this.external.data(source).rows,
    };
  }

  /** @internal `read_csv(location, …)` / `read_json(location, …)`: columns come from the loaded data. */
  private externalFunctionScan(name: string, args: SqlValue[], named: Record<string, SqlValue>): ExternalScan | undefined {
    const source = this.externalFunctionSource(name, args, named);
    const data = this.external.data(schemaSourceOf(source));
    return { label: source.label, source, columns: data.columns, rows: () => this.external.data(source).rows };
  }

  /**
   * `read_csv` / `read_json` calls with literal arguments in `stmt` (not inside views): fetched up
   * front with the statement's other sources, instead of one by one as planning reaches them.
   */
  private literalExternalSources(stmt: LanguageStatement): ExternalSource[] {
    const out: ExternalSource[] = [];
    for (const f of stmt.externalCalls?.() ?? []) {
      if (!this.external.plugins.isExternalFunction(f.name)) continue;
      try {
        out.push(schemaSourceOf(this.externalFunctionSource(f.name, [...f.args], { ...f.named })));
      } catch {
        // Planning reports it.
      }
    }
    return out;
  }

  /** What a `read_csv` / `read_json` call reads. */
  private externalFunctionSource(name: string, args: SqlValue[], named: Record<string, SqlValue>): ExternalSource {
    if (args.length !== 1 || typeof args[0] !== 'string') throw new SmaltError('SMALT_ERROR', `${name}() takes a location (text) and named options`);
    const location = args[0];
    const label = `${name}('${location}')`;
    const { connection: _c, ...options } = named;
    if (options.format === undefined || options.format === null) options.format = this.external.plugins.functionFormat(name, location);
    const fmt = formatOf(location, options, label, this.external.plugins);
    checkReaderOptions(named, new Set(['connection', ...this.external.plugins.readerOptions()]), label);
    const key = `fn:${name}:${JSON.stringify([location, Object.entries(named).sort()], (_k, v) => (typeof v === 'bigint' ? `${v}n` : v))}`;
    return { key, label, location, format: fmt.name, pushdown: !!fmt.pushdown, options, connection: this.connectionOf(named, label) };
  }

  private createView(stmt: Extract<SchemaOp, { op: 'createView' }>): RunResult {
    const sql = stmt.source.text;
    const columns = stmt.columns ? [...stmt.columns] : undefined;
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    if (stmt.temp && stmt.schema?.toLowerCase() === 'main') throw new SmaltError('SMALT_ERROR', 'temporary table name must be unqualified');
    // A view over TEMP objects is itself TEMP (as in SQLite); asked for in main, it is an error.
    const tempDep = stmt.temp || stmt.schema?.toLowerCase() === 'temp' ? undefined : this.tempDependency(stmt.source);
    if (tempDep && stmt.schema?.toLowerCase() === 'main') throw new SmaltError('SMALT_ERROR', `view ${stmt.name} cannot reference TEMP object ${tempDep}`);
    if (stmt.temp || stmt.schema?.toLowerCase() === 'temp' || tempDep) {
      const lower = stmt.name.toLowerCase();
      if (this.tempViews.has(lower)) {
        if (stmt.ifNotExists) return none;
        throw new SmaltError('SMALT_ERROR', `view ${stmt.name} already exists`);
      }
      const view: ViewSchema = { name: stmt.name, source: stmt.source, ...(columns ? { columns } : {}) };
      this.captureInterface(view);
      this.tempViews.set(lower, view);
      this.tempSeq.set(view, this.nextTempSeq++);
      this.schemaVersion++; // re-plan statements; nothing is stored
      return none;
    }
    if (stmt.ifNotExists && this.catalogEntries.get(stmt.name.toLowerCase())?.type === 'view') return none;
    this.checkNewName(stmt.name, 'view');
    this.dirtySchema = true;
    // Like SQLite, the body is not resolved until the view is used (it may reference tables created later).
    const view: ViewSchema = { name: stmt.name, source: stmt.source, ...(columns ? { columns } : {}) };
    this.captureInterface(view);
    this.addCatalogRow('view', stmt.name, stmt.name, 0, sql, undefined, viewDef(view));
    this.views.set(stmt.name.toLowerCase(), view);
    this.objectChanged(stmt.name);
    this.schemaChanged();
    return none;
  }

  private createTable(stmt: Extract<SchemaOp, { op: 'createTable' }>, internal = false): RunResult {
    const stored: TableDefOf = { kind: 'table', table: stmt.table, ...sourceFields(stmt.source) };
    const sql = stmt.source?.text ?? describeDefinition(stored);
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const columnar = stmt.table.storage === 'columnar';
    const schema = stmt.schema?.toLowerCase();
    if (schema !== undefined && schema !== 'main' && schema !== 'temp') throw new SmaltError('SMALT_ERROR', `unknown database ${stmt.schema}`);
    if (stmt.temp && schema === 'main') throw new SmaltError('SMALT_ERROR', 'temporary table name must be unqualified');
    if (stmt.table.history !== undefined && (stmt.temp || schema === 'temp' || columnar)) {
      throw new SmaltError('SMALT_UNSUPPORTED', `table ${stmt.table.name}: history is kept for row tables in main, not ${columnar ? 'columnar' : 'TEMP'} tables`);
    }
    if (stmt.temp || schema === 'temp') {
      if (columnar) throw new SmaltError('SMALT_UNSUPPORTED', 'TEMP tables cannot be columnar');
      return this.createTempTable(stmt);
    }
    if (stmt.ifNotExists && this.catalogEntries.has(stmt.table.name.toLowerCase())) return none;
    if (!internal) this.checkNewName(stmt.table.name, 'table');
    this.dirtySchema = true;
    const root = BTree.create(this.pager);
    const { table, implicitIndexes, conflictingOnConflict } = tableSchemaFromDef(stmt.table, sql, root);
    if (conflictingOnConflict) throw new SmaltError('SMALT_ERROR', 'conflicting ON CONFLICT clauses specified');
    sourceOf(table, stmt.source);
    if (columnar) {
      // Columnar tables are scanned, not probed: no secondary structures to keep in step.
      if (implicitIndexes.length > 0) throw new SmaltError('SMALT_UNSUPPORTED', 'columnar tables support no UNIQUE or PRIMARY KEY constraints other than INTEGER PRIMARY KEY');
      if (table.foreignKeys.length > 0) throw new SmaltError('SMALT_UNSUPPORTED', 'columnar tables cannot have foreign keys');
      if (!this.tables.has('smalt_columnar')) {
        this.createTable(systemTableOp('smalt_columnar'), true);
      }
      table.columnar = { segRoot: BTree.create(this.pager), delRoot: BTree.create(this.pager) };
      this.writeColumnarMeta(table.name, table.columnar);
    }
    for (const fk of table.foreignKeys) {
      if (this.tables.get(fk.table.toLowerCase())?.columnar) throw new SmaltError('SMALT_UNSUPPORTED', `foreign keys cannot reference columnar table ${fk.table}`);
    }
    // The engine's own tables are defined in code; the ones it makes per table (history) store their definitions.
    this.addCatalogRow('table', table.name, table.name, root, sql, undefined, internal && isSystemTable(table.name) ? undefined : stored);
    implicitIndexes.forEach((spec, i) => {
      const name = autoIndexName(table.name, i + 1);
      const iroot = BTree.create(this.pager);
      const idx: IndexSchema = { name, table: table.name, rootPage: iroot, columns: spec.columns, unique: true, origin: spec.origin, constraintName: spec.constraintName, onConflict: spec.onConflict };
      table.indexes.push(idx);
      this.indexes.set(name.toLowerCase(), idx);
      this.addCatalogRow('index', name, table.name, iroot, null);
    });
    this.tables.set(table.name.toLowerCase(), table);
    if (table.history) this.createHistoryTables(table);
    this.schemaChanged();
    return none;
  }

  /**
   * A history table's companions (exec/history.ts): `smalt_since_<t>` (each current row's start commit) and
   * `smalt_versions_<t>` (closed versions: rowid, from, to, then the table's columns, indexed on to), and
   * `smalt_commits`, where every commit that writes history records its time. The file then needs an engine that keeps
   * history.
   */
  private createHistoryTables(table: TableSchema): void {
    const def = (name: string, columns: ColumnDefinition[]): Extract<SchemaOp, { op: 'createTable' }> => ({
      op: 'createTable',
      table: { name, columns, keys: [], checks: [], foreignKeys: [], storage: 'row' },
      temp: false,
      ifNotExists: false,
    });
    const int = (name: string): ColumnDefinition => ({ name, declaredType: 'INTEGER', type: 'INTEGER', notNull: false, collation: 'binary' });
    for (const c of table.columns) {
      if (HISTORY_COLUMN_NAMES.has(c.name.toLowerCase())) throw new SmaltError('SMALT_ERROR', `table ${table.name} keeps history: its column ${c.name} has a name history uses`);
    }
    const own: ColumnDefinition[] = table.columns.map((c) => ({ name: c.name, declaredType: c.declaredType, type: c.type, notNull: false, collation: collationName(c.collation) }));
    // Index names don't follow a table rename: take the first free one.
    const index = (on: string, suffix: string, column: number) => {
      let name = `${on}_${suffix}`;
      for (let n = 2; this.indexes.has(name.toLowerCase()) || this.catalogEntries.has(name.toLowerCase()); n++) name = `${on}_${suffix}_${n}`;
      this.createIndex({ op: 'createIndex', index: { name, table: on, columns: [{ column, desc: false, collation: 'binary' }], unique: false }, ifNotExists: false }, true);
    };
    if (table.history === 'log') {
      const log = logTableName(table.name);
      this.createTable(def(log, [...LOG_COLUMNS.map(int), ...own]), true);
      index(log, 'commit', 0);
      index(log, 'rowid', 2);
    } else {
      this.createTable(def(sinceTableName(table.name), [int('from')]), true);
      const versions = versionsTableName(table.name);
      this.createTable(def(versions, [...VERSION_COLUMNS.map(int), ...own]), true);
      index(versions, 'to', 2);
    }
    if (!this.tables.has('smalt_commits')) this.createTable(systemTableOp('smalt_commits'), true);
    this.pager.requireFeatures(FEATURE_HISTORY);
  }

  /**
   * A table created and filled with `rows` (CREATE TABLE … AS SELECT): the table, then an `append` of the plan's rows,
   * planned once the table exists. Both run in this statement, so a failure leaves no table. With `ifNotExists`, an
   * existing table is left as it is and nothing is appended.
   */
  private createTableAs(stmt: Extract<SchemaOp, { op: 'createTable' }>, rows: PlanOp, regs: SqlValue[], paramCount: number): RunResult {
    const temp = stmt.temp || stmt.schema?.toLowerCase() === 'temp';
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    if (stmt.ifNotExists && (temp ? this.tempTables.has(stmt.table.name.toLowerCase()) : this.catalogEntries.has(stmt.table.name.toLowerCase()))) return none;
    this.createTable(stmt);
    const columns = stmt.table.columns.map((_, i) => i);
    const append: PlanOp = { op: 'append', table: stmt.table.name, db: temp ? 'temp' : 'main', input: rows, columns, upserts: [] };
    const prog = this.compileBound({ kind: 'write', plan: append }, paramCount, stmt.source?.text ?? '');
    const inner: SqlValue[] = new Array(prog.regCount).fill(null);
    for (let i = 0; i < paramCount; i++) inner[i] = regs[i];
    return prog.exec!(inner);
  }

  /**
   * CREATE TEMP TABLE: lives in the memory store, outside the persisted catalog, for this
   * connection only (like SQLite's temp schema); it shadows a main table of the same name.
   */
  private createTempTable(stmt: Extract<SchemaOp, { op: 'createTable' }>): RunResult {
    const sql = stmt.source?.text ?? describeDefinition({ kind: 'table', table: stmt.table, described: true });
    const name = stmt.table.name;
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const lower = name.toLowerCase();
    if (this.tempTables.has(lower)) {
      if (stmt.ifNotExists) return none;
      throw new SmaltError('SMALT_ERROR', `table ${name} already exists`);
    }
    if (lower.startsWith('smalt_') || lower.startsWith('sqlite_')) throw new SmaltError('SMALT_ERROR', `object name reserved for internal use: ${name}`);
    const { table, implicitIndexes, conflictingOnConflict } = tableSchemaFromDef(stmt.table, sql, this.createTree(true));
    if (conflictingOnConflict) throw new SmaltError('SMALT_ERROR', 'conflicting ON CONFLICT clauses specified');
    table.temp = true;
    sourceOf(table, stmt.source);
    implicitIndexes.forEach((spec, i) => {
      const name = autoIndexName(table.name, i + 1);
      table.indexes.push({ name, table: table.name, rootPage: this.createTree(true), columns: spec.columns, unique: true, origin: spec.origin, constraintName: spec.constraintName, onConflict: spec.onConflict });
    });
    this.tempTables.set(lower, table);
    this.tempSeq.set(table, this.nextTempSeq++);
    for (const idx of table.indexes) this.tempSeq.set(idx, this.nextTempSeq++);
    this.memDirty = true;
    const main = this.tables.get(lower);
    if (main && !main.temp) this.shadowedMain.set(lower, main);
    this.tables.set(lower, table);
    for (const idx of table.indexes) this.indexes.set(idx.name.toLowerCase(), idx);
    this.schemaVersion++;
    return none;
  }

  /** The table CREATE INDEX indexes (BindContext.indexTarget): throws why there is none, or why it cannot be indexed. */
  private indexTarget(name: string, schemaName?: string): TableSchema {
    // The qualifier names the index's schema, which must be its table's (as in SQLite).
    const schema = schemaName?.toLowerCase();
    if (schema !== undefined && schema !== 'main' && schema !== 'temp') throw new SmaltError('SMALT_ERROR', `unknown database ${schemaName}`);
    const table = schema === undefined ? this.tables.get(name.toLowerCase()) : this.getTable(name, schema);
    if (!table) {
      if (schema === 'temp' && this.getTable(name, 'main')) throw new SmaltError('SMALT_ERROR', `cannot create a TEMP index on non-TEMP table "${name}"`);
      if (this.views.has(name.toLowerCase())) throw new SmaltError('SMALT_ERROR', 'views may not be indexed');
      if (schema !== 'temp' && this.externals.has(name.toLowerCase())) throw new SmaltError('SMALT_ERROR', `table ${name} may not be indexed`);
      throw new SmaltError('SMALT_ERROR', `no such table: ${schema === 'main' ? 'main.' : ''}${name}`);
    }
    if (table.matview?.storage === 'columnar') throw new SmaltError('SMALT_ERROR', `columnar materialized view ${table.name} cannot be indexed (zone maps prune its scans)`);
    if (table.columnar) throw new SmaltError('SMALT_UNSUPPORTED', `columnar table ${table.name} cannot be indexed (zone maps prune its scans)`);
    return table;
  }

  private createIndex(op: Extract<SchemaOp, { op: 'createIndex' }>, internal = false): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const stmt = op.index;
    const stored: StoredDef = { kind: 'index', index: stmt, ...sourceFields(op.source) };
    const sql = op.source?.text ?? describeDefinition(stored);
    if (op.ifNotExists && this.catalogEntries.has(stmt.name.toLowerCase())) return none;
    const table = this.indexTarget(stmt.table, op.schema);
    if (table.temp) {
      if (this.indexes.has(stmt.name.toLowerCase())) throw new SmaltError('SMALT_ERROR', `index ${stmt.name} already exists`);
    } else {
      if (!internal) this.checkNewName(stmt.name, 'index');
      // One namespace with TEMP indexes too (DROP INDEX resolves names through it).
      if (this.indexes.has(stmt.name.toLowerCase())) throw new SmaltError('SMALT_ERROR', `index ${stmt.name} already exists`);
    }
    this.dirtySchema = !table.temp;
    // A temp index changes in-memory schema only: if anything below fails (a UNIQUE violation), the
    // statement's failure path must restore the temp maps along with the rolled-back pages.
    if (table.temp) this.memDirty = true;
    const memory = table.rootPage >= MEM_BASE;
    const root = this.createTree(memory);
    const idx = indexSchemaFromDef(stmt, sql, table, root);
    this.prepareIndex(table, idx);
    this.populateIndex(table, idx, root);
    table.indexes.push(idx);
    this.indexes.set(idx.name.toLowerCase(), idx);
    if (idx.unique) this.checkUniqueIndex(table, idx); // existing rows may already collide
    if (table.temp) {
      this.tempSeq.set(idx, this.nextTempSeq++);
      this.schemaVersion++;
      return none;
    }
    const mv = memory ? this.memViews.get(table.name.toLowerCase()) : undefined;
    if (mv) {
      mv.indexRoots.set(idx.name.toLowerCase(), root);
      this.memDirty = true;
    }
    this.addCatalogRow('index', idx.name, table.name, memory ? MEM_BASE : root, sql, undefined, stored);
    this.schemaChanged();
    return none;
  }

  /**
   * Fill the empty index tree at `root` from the rows of `table` (expression values computed,
   * partial-index rows filtered): entries are packed, sorted and bulk-loaded.
   */
  private populateIndex(table: TableSchema, idx: IndexSchema, root: number): void {
    const tree = this.freshTree(table.rootPage);
    const itree = this.freshTree(root);
    const reader = new RecordReader(table.layout, table.recordDefaults);
    const w = new TableWriter(table, this.pager, (r) => this.tree(r));
    const enc = new KeyEncoder();
    // Entries packed into one buffer (entry i = keys[offs[i] .. offs[i + 1])): no object per entry.
    let keys = new Uint8Array(1 << 16);
    let offs = new Int32Array(1024);
    let count = 0;
    let used = 0;
    const push = (k: Uint8Array): void => {
      if (used + k.length > keys.length) {
        const next = new Uint8Array(Math.max(keys.length * 2, used + k.length));
        next.set(keys.subarray(0, used));
        keys = next;
      }
      if (count + 2 > offs.length) {
        const next = new Int32Array(offs.length * 2);
        next.set(offs);
        offs = next;
      }
      keys.set(k, used);
      offs[count] = used;
      used += k.length;
      count++;
      offs[count] = used;
    };
    const c = tree.cursor();
    const row: SqlValue[] = new Array(table.columns.length).fill(null);
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadKey();
        const rowid = readRowidKey(c.keyBytes, c.keyOffset);
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        if (idx.eval) {
          // Expression / partial index: decode only the columns it reads.
          for (const i of idx.eval.deps) row[i] = i === table.rowidAlias ? rowid : reader.column(i);
          const k = w.indexEntry(idx, row, rowid);
          if (k) push(k);
          continue;
        }
        // Plain columns: decode only the indexed ones.
        enc.reset();
        for (const ic of idx.columns) enc.add(ic.column === table.rowidAlias ? rowid : reader.column(ic.column), ic);
        enc.addRowid(rowid);
        push(enc.view());
      }
    } finally {
      c.close();
    }
    // Sort, then build the tree bottom-up from the sorted entries.
    itree.bulkLoadKeys(keys, offs, sortPackedKeys(keys, offs, count));
  }

  /**
   * Validate and compile an index's expression columns and partial-index WHERE (like SQLite: no
   * subqueries, parameters or non-deterministic functions) into evaluators over a row.
   */
  /**
   * Set up an index's evaluators (expression columns and partial WHERE). Opening a database compiles them where the
   * index is first used (`lazy`); CREATE INDEX and ALTER TABLE compile them at once, so an error is theirs.
   */
  private prepareIndex(table: TableSchema, idx: IndexSchema, lazy = false): void {
    if (!idx.where && !idx.columns.some((c) => c.expr)) {
      idx.eval = undefined;
      return;
    }
    if (!lazy) {
      Object.defineProperty(idx, 'eval', { value: this.indexEval(table, idx), writable: true, enumerable: true, configurable: true });
      return;
    }
    let ev: IndexEval | undefined;
    Object.defineProperty(idx, 'eval', {
      get: () => (ev ??= this.indexEval(table, idx)),
      set: (v: IndexEval | undefined) => Object.defineProperty(idx, 'eval', { value: v, writable: true, enumerable: true, configurable: true }),
      enumerable: true,
      configurable: true,
    });
  }

  private indexEval(table: TableSchema, idx: IndexSchema): IndexEval {
    const n = table.columns.length;
    const planner = new Planner({ getTable: (x) => this.getTable(x), openTree: (root) => this.tree(root), funcCtx: this, state: this.state }, new Registers(n + 1));
    // Bound by the language when the index was defined: plan expressions over the row (column i, the rowid at n).
    const bound = (e: { expr?: PlanExpr }): PlanExpr => {
      if (!e.expr) throw new SmaltError('SMALT_INTERNAL', `index ${idx.name} has an unbound expression`);
      return e.expr;
    };
    const plan = { cols: idx.columns.map((c) => (c.expr ? bound(c.expr) : null)), where: idx.where ? bound(idx.where) : undefined };
    // Date functions may appear, but fail if they read the clock or time zone (as in SQLite).
    const pure = pureFunctionContext(this, 'an index');
    const compile = (e: PlanExpr): Fn => planner.compileAt([e], (i) => i, pure)[0].fn;
    const cols = plan.cols.map((e) => (e ? compile(e) : null));
    const where = plan.where ? compile(plan.where) : undefined;
    const regs: SqlValue[] = new Array(Math.max(planner.regs.count, n + 1)).fill(null);
    const load = (row: readonly SqlValue[], rowid: number | bigint): SqlValue[] => {
      for (let i = 0; i < n; i++) regs[i] = row[i];
      regs[n] = rowid;
      return regs;
    };
    // Columns read by the index (plain columns, expression and WHERE references).
    const deps = new Set<number>();
    for (const c of idx.columns) if (!c.expr) deps.add(c.column);
    for (const e of [...plan.cols, plan.where]) if (e) forEachCol(e, (c) => c.index < n && deps.add(c.index));
    return {
      cols: cols.map((f) => (f ? (row: readonly SqlValue[], rowid: number | bigint) => f(load(row, rowid)) : null)),
      where: where ? (row, rowid) => truthy(where!(load(row, rowid))) === true : undefined,
      deps: [...deps],
      plan,
    };
  }

  private checkUniqueIndex(table: TableSchema, idx: IndexSchema): void {
    const itree = this.freshTree(idx.rootPage);
    const c = itree.cursor();
    let prev: Uint8Array | null = null;
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        const k = c.key();
        const prefix = k.subarray(0, rowidSuffixStart(k, k.length));
        if (prev && prefix.length === prev.length && prefix.every((b, i) => b === prev![i]) && !prefixHasNull(prefix, idx.columns)) {
          const exprIndex = idx.columns.some((ic) => ic.column < 0);
          const columns = exprIndex ? [] : idx.columns.map((ic) => table.columns[ic.column].name);
          const details = { constraint: 'unique' as const, table: table.name, columns, name: idx.name };
          throw new ConstraintError('SMALT_CONSTRAINT_UNIQUE', constraintMessage(exprIndex ? { ...details, columns: [] } : details), details);
        }
        prev = prefix.slice();
      }
    } finally {
      c.close();
    }
  }

  private drop(stmt: Extract<SchemaOp, { op: 'drop' }>): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    const lower = stmt.name.toLowerCase();
    const existing = this.catalogEntries.get(lower);
    const kindOf = (t: CatalogEntry['type']): string => (t === 'matview' ? 'materialized view' : t === 'external' ? 'external table' : t);
    if (stmt.objectType === 'connection') return this.dropConnection(stmt);
    if (stmt.objectType === 'property graph') return this.dropPropertyGraph(stmt);
    // The schema table and the engine's own objects (smalt_*, sqlite_*: names reserved at creation) are never dropped,
    // IF EXISTS or not: dropping one corrupts the database. As ALTER TABLE, and SQLite ('table sqlite_master may not be
    // dropped'). Here in the engine, so plans and every language are covered.
    if (CATALOG_NAMES.has(lower) || lower.startsWith('smalt_') || lower.startsWith('sqlite_')) {
      throw new SmaltError('SMALT_ERROR', `${stmt.objectType} ${CATALOG_NAMES.has(lower) ? 'sqlite_master' : stmt.name} may not be dropped`);
    }
    if (existing && stmt.objectType !== 'index' && existing.type !== 'index' && kindOf(existing.type) !== stmt.objectType) {
      throw new SmaltError('SMALT_ERROR', `use DROP ${kindOf(existing.type).toUpperCase()} to delete ${kindOf(existing.type)} ${existing.name}`);
    }
    if (stmt.objectType === 'table' && (stmt.schema === undefined || stmt.schema.toLowerCase() === 'main')) {
      const user = this.graphUsing(lower);
      if (user) throw new SmaltError('SMALT_ERROR', `table ${stmt.name} is used by property graph ${user}: drop the graph first`);
    }
    if (stmt.objectType === 'external table') {
      const x = this.externals.get(lower);
      if (!x) {
        if (stmt.ifExists) return none;
        throw new SmaltError('SMALT_ERROR', `no such external table: ${stmt.name}`);
      }
      this.dirtySchema = true;
      this.objectChanged(x.name);
      this.removeCatalogRow(x.name);
      this.externals.delete(lower);
      this.schemaChanged();
      return none;
    }
    if (stmt.objectType === 'materialized view') {
      const mv = this.tables.get(lower);
      if (!mv?.matview) {
        if (stmt.ifExists) return none;
        throw new SmaltError('SMALT_ERROR', `no such materialized view: ${stmt.name}`);
      }
      this.dirtySchema = true;
      for (const idx of mv.indexes) {
        this.freshTree(idx.rootPage).destroy();
        this.removeCatalogRow(idx.name);
        this.indexes.delete(idx.name.toLowerCase());
      }
      this.objectChanged(mv.name);
      this.freshTree(mv.rootPage).destroy();
      this.removeCatalogRow(mv.name);
      this.writeMatviewMeta(mv.name, null);
      this.writeExternalCache(mv.name, []);
      if (this.memViews.delete(lower)) this.memDirty = true;
      this.tables.delete(lower);
      this.schemaChanged();
      return none;
    }
    if (stmt.objectType === 'view' && this.tempViews.has(lower) && (!stmt.schema || stmt.schema.toLowerCase() === 'temp')) {
      this.tempViews.delete(lower);
      this.schemaVersion++;
      return none;
    }
    if (stmt.objectType === 'view') {
      const view = this.views.get(lower);
      if (!view) {
        if (stmt.ifExists) return none;
        throw new SmaltError('SMALT_ERROR', `no such view: ${stmt.name}`);
      }
      this.dirtySchema = true;
      this.objectChanged(view.name);
      this.removeCatalogRow(view.name);
      this.views.delete(lower);
      this.schemaChanged();
      return none;
    }
    if (stmt.objectType === 'table' && this.tempTables.has(lower) && stmt.schema?.toLowerCase() !== 'main') {
      const table = this.tempTables.get(lower)!;
      for (const idx of table.indexes) this.freshTree(idx.rootPage).destroy();
      this.freshTree(table.rootPage).destroy();
      this.tempTables.delete(lower);
      this.memDirty = true;
      this.loadSchema(); // un-shadow a main table of the same name
      return none;
    }
    if (stmt.objectType === 'table') {
      // Not a temp table (handled above): the main table, also when a TEMP table shadows it.
      const table = stmt.schema?.toLowerCase() === 'temp' ? undefined : this.getTable(lower, 'main');
      if (!table) {
        if (stmt.ifExists) return none;
        throw new SmaltError('SMALT_ERROR', `no such table: ${stmt.name}`);
      }
      // Like SQLite, dropping a parent table first deletes its rows (applying foreign-key actions).
      if (this.fk.enabled && this.tables.size > 1 && [...this.tables.values()].some((t) => t !== table && t.foreignKeys.some((f) => f.table.toLowerCase() === lower))) {
        this.fk.sync(this.schemaVersion);
        this.internalPlan({ op: 'delete', table: table.name, db: 'main', input: { op: 'scan', table: table.name, db: 'main', columns: [-1] }, rowid: 0 }, []);
      }
      this.dirtySchema = true;
      this.objectChanged(table.name);
      for (const idx of table.indexes) {
        this.freshTree(idx.rootPage).destroy();
        this.removeCatalogRow(idx.name);
        if (this.indexes.get(idx.name.toLowerCase()) === idx) this.indexes.delete(idx.name.toLowerCase());
      }
      this.freshTree(table.rootPage).destroy();
      if (table.columnar) {
        this.freshTree(table.columnar.segRoot).destroy();
        this.freshTree(table.columnar.delRoot).destroy();
        this.writeColumnarMeta(table.name, null);
      }
      this.removeCatalogRow(table.name);
      if (this.tables.get(lower) === table) this.tables.delete(lower);
      else this.shadowedMain.delete(lower); // a TEMP table of the same name stays
      // Its history goes with it.
      if (table.history) {
        for (const name of [sinceTableName(table.name), versionsTableName(table.name), logTableName(table.name)]) {
          const h = this.tables.get(name.toLowerCase());
          if (!h) continue;
          for (const idx of h.indexes) {
            this.freshTree(idx.rootPage).destroy();
            this.removeCatalogRow(idx.name);
            this.indexes.delete(idx.name.toLowerCase());
          }
          this.freshTree(h.rootPage).destroy();
          this.removeCatalogRow(h.name);
          this.tables.delete(name.toLowerCase());
        }
      }
      this.schemaChanged();
      return none;
    }
    if (stmt.objectType === 'index') {
      const idx = this.indexes.get(lower);
      if (!idx) {
        if (stmt.ifExists) return none;
        throw new SmaltError('SMALT_ERROR', `no such index: ${stmt.name}`);
      }
      if (idx.origin !== 'c') throw new SmaltError('SMALT_ERROR', 'index associated with UNIQUE or PRIMARY KEY constraint cannot be dropped');
      const owner = this.tables.get(idx.table.toLowerCase())!;
      if (owner.temp) {
        this.freshTree(idx.rootPage).destroy();
        owner.indexes = owner.indexes.filter((i) => i !== idx);
        this.indexes.delete(lower);
        this.memDirty = true;
        this.schemaVersion++;
        return none;
      }
      this.memViews.get(owner.name.toLowerCase())?.indexRoots.delete(lower);
      this.dirtySchema = true;
      this.freshTree(idx.rootPage).destroy();
      this.removeCatalogRow(idx.name);
      this.indexes.delete(lower);
      const table = this.tables.get(idx.table.toLowerCase())!;
      table.indexes = table.indexes.filter((i) => i !== idx);
      this.schemaChanged();
      return none;
    }
    throw new SmaltError('SMALT_UNSUPPORTED', `DROP ${stmt.objectType.toUpperCase()} is not supported yet`);
  }


  // ---------------------------------------------------------------- ALTER TABLE

  /**
   * ALTER TABLE (ADR 0015 step 7): the change is made to the stored definitions; the source texts shown beside them
   * (`sqlite_schema.sql`, expression texts) are edited by their language's {@link SourceEditor}, as SQLite edits its
   * stored statements. Views, kept as source, are checked again afterwards.
   */
  private alterTable(op: Extract<SchemaOp, { op: 'alterTable' }>, internal = false): RunResult {
    const none = { changes: 0, lastInsertRowid: this.lastRowid };
    if (op.schema && !['main', 'temp'].includes(op.schema.toLowerCase())) throw new SmaltError('SMALT_ERROR', `unknown database ${op.schema}`);
    const lower = op.table.toLowerCase();
    const a = op.action;
    if (!internal && (CATALOG_NAMES.has(lower) || lower.startsWith('smalt_') || lower.startsWith('sqlite_'))) {
      throw new SmaltError('SMALT_ERROR', `table ${CATALOG_NAMES.has(lower) ? 'sqlite_master' : op.table} may not be altered`);
    }
    if (this.views.has(lower)) {
      throw new SmaltError('SMALT_ERROR', a.kind === 'addColumn' ? 'Cannot add a column to a view' : `view ${op.table} may not be altered`);
    }
    const table = this.getTable(lower, op.schema);
    if (!table && op.schema?.toLowerCase() !== 'temp' && this.externals.has(lower)) throw new SmaltError('SMALT_ERROR', `table ${op.table} may not be altered`);
    if (!table) throw new SmaltError('SMALT_ERROR', `no such table: ${op.schema ? `${op.schema}.` : ''}${op.table}`);
    // TEMP tables have no stored definitions (main.t reaches a shadowed main table).
    if (table.temp) throw new SmaltError('SMALT_UNSUPPORTED', `ALTER TABLE is not supported for TEMP table ${table.name}`);
    if (table.matview) throw new SmaltError('SMALT_ERROR', `materialized view ${table.name} may not be altered`);
    // A graph names its tables and their id, endpoint and props columns: those can't be renamed or dropped under it.
    const graphUser = this.graphUsing(table.name.toLowerCase());
    if (graphUser) {
      const used = this.graphColumns(table.name.toLowerCase());
      if (a.kind === 'renameTable') throw new SmaltError('SMALT_ERROR', `table ${table.name} is used by property graph ${graphUser} and can't be renamed`);
      if ((a.kind === 'renameColumn' || a.kind === 'dropColumn') && used.has(a.column.toLowerCase())) {
        throw new SmaltError('SMALT_ERROR', `column ${a.column} of table ${table.name} is used by property graph ${graphUser}`);
      }
    }
    // A columnar table can be renamed (its segments move to the new name); its columns can't change yet.
    if (table.columnar && a.kind !== 'renameTable') throw new SmaltError('SMALT_UNSUPPORTED', `ALTER TABLE is not supported for columnar table ${table.name} yet, except RENAME TO`);
    const defs = this.storedDefinitions();
    const own = defs.get(table.name.toLowerCase());
    if (own?.kind !== 'table') throw new SmaltError('SMALT_CORRUPT', `missing definition of table ${table.name}`);
    const change: AlterChange = { defs: new Map(), rows: () => null };
    let viewSuffix = '';
    switch (a.kind) {
      case 'renameTable':
        this.renameTableDefs(table, a.newName, defs, change, internal);
        break;
      case 'renameColumn':
        this.renameColumnDefs(table, own, a.column, a.newName, defs, change);
        break;
      case 'addColumn':
        this.addColumnDefs(table, own, a, defs, change);
        break;
      case 'dropColumn':
        this.dropColumnDefs(table, own, a.column, defs, change);
        viewSuffix = ' after drop column';
        break;
    }
    this.objectChanged(table.name);
    if (a.kind === 'renameTable') this.objectChanged(a.newName);
    this.dirtySchema = true;
    this.noteValidViews();
    const rows = change.rows;
    this.rewriteCatalog((row) => {
      // System tables are defined in code: their text is not edited (files may hold an older engine's SQL text).
      if (row.type === 'table' && isSystemTable(row.name)) return null;
      const r = rows(row);
      // Objects defined without source text: their description, of their new definition.
      const d = change.defs.get(Database.rowKey({ type: row.type, name: r?.name ?? row.name })) ?? defs.get(Database.rowKey(row));
      if (!isDescribed(d ?? undefined)) return r;
      const sql = describeDefinition(d!);
      return sql === row.sql && !r ? null : { ...r, sql };
    });
    for (const [key, d] of change.defs) {
      if (d) this.writeDefinition(key, d);
      else this.deleteDefinition(key);
    }
    if (a.kind !== 'renameColumn') this.deleteStats(table.name);
    // A columnar table's segment and deletion roots are kept by its name (smalt_columnar): they move with it.
    if (a.kind === 'renameTable' && table.columnar) {
      const { segRoot, delRoot } = table.columnar;
      this.writeColumnarMeta(table.name, null);
      this.writeColumnarMeta(a.newName, { segRoot, delRoot });
    }
    const oldTable = table;
    this.loadSchema();
    // With `cascade`, the views whose interface the change breaks are dropped after it, not refused here.
    this.checkViewsAfterAlter(viewSuffix, op.cascade === true);
    if (a.kind === 'dropColumn') this.rewriteRowsWithout(oldTable, findColumn(oldTable, a.column));
    // ADD COLUMN: existing rows keep their shorter records, and readers fill in the new column's constant default.
    this.schemaChanged();
    if (oldTable.history) this.alterHistoryTables(oldTable, a);
    return none;
  }

  /**
   * A history table's companions follow its change (ADR 0033 step 6, part 4a): they are renamed with it, and its
   * versions or log gain, rename and lose the columns it does (after their own leading columns, so positions line up).
   * A dropped column's past values go with it. `smalt_since_<t>` holds no columns of `t`: it is only renamed.
   */
  private alterHistoryTables(table: TableSchema, a: AlterAction): void {
    const rows = table.history === 'log' ? logTableName : versionsTableName;
    const companions = table.history === 'log' ? [logTableName] : [versionsTableName, sinceTableName];
    const alter = (name: string, action: AlterAction) => this.alterTable({ op: 'alterTable', table: name, action }, true);
    switch (a.kind) {
      case 'renameTable':
        for (const n of companions) alter(n(table.name), { kind: 'renameTable', newName: n(a.newName) });
        this.renameHorizon(table.name, a.newName);
        return;
      case 'addColumn': {
        // Versions from before the column read NULL in it, whatever its default: it didn't exist then.
        const { default: _d, ...column } = a.column;
        alter(rows(table.name), { kind: 'addColumn', column: { ...column, notNull: false }, checks: [], foreignKeys: [], text: '' });
        return;
      }
      case 'renameColumn':
      case 'dropColumn':
        alter(rows(table.name), a);
        return;
    }
  }

  /** A renamed history table keeps its horizon (smalt_history). */
  private renameHorizon(from: string, to: string): void {
    const h = this.horizons.get(from.toLowerCase());
    const t = this.tables.get('smalt_history');
    if (h === undefined || !t) return;
    const reader = new RecordReader(t.layout, t.recordDefaults);
    const c = this.tree(t.rootPage).cursor();
    let rowid: number | bigint | null = null;
    for (let ok = c.first(); ok; ok = c.next()) {
      c.loadValue();
      reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
      if (String(reader.column(0)).toLowerCase() === from.toLowerCase()) {
        c.loadKey();
        rowid = readRowidKey(c.keyBytes, c.keyOffset);
      }
    }
    c.close();
    if (rowid !== null) new TableWriter(t, this.pager, (root) => this.tree(root)).writeRow([to, h], rowid);
    this.horizons.delete(from.toLowerCase());
    this.horizons.set(to.toLowerCase(), h);
  }

  /** Every stored definition, by catalog key. */
  private storedDefinitions(): Map<string, StoredDef> {
    const out = new Map<string, StoredDef>();
    for (const [key, text] of this.scanDefinitions()) out.set(key, decodeDef(text, key));
    return out;
  }

  /** The editor of an object's source text, by its language. */
  /**
   * The editor of a table's expression texts (CHECKs, defaults, its indexes' expressions) for a column rename. A table
   * defined without source text uses the language its definition names (`exprLanguage`), when that language is
   * registered and has an editor; otherwise its texts stay as they are.
   */
  private exprEditor(def: StoredDef | undefined): SourceEditor {
    if (isDescribed(def) && def?.kind === 'table' && def.table.exprLanguage !== undefined) {
      const editor = registeredLanguage(def.table.exprLanguage)?.sourceEditor;
      if (editor) return editor;
    }
    return this.sourceEditor(def);
  }

  private sourceEditor(def: StoredDef | undefined): SourceEditor {
    // An object defined without source text: its catalog text is described again from its new definition (alterTable).
    if (isDescribed(def)) return UNCHANGED_TEXT;
    const language = def && 'language' in def && def.language !== undefined ? def.language : 'sql';
    const l = registeredLanguage(language);
    if (!l) throw new SmaltError('SMALT_MISUSE', `ALTER TABLE needs the ${language} language to edit its objects' source text`);
    return languagePart(l, 'sourceEditor');
  }

  /**
   * The editor of an object's source text for a rename in `table`, or null when its text cannot mention `table`. A
   * language with an editor is always asked, as before. An object whose language has none (or is not registered here)
   * needs one only when it can mention the table: the table itself, a table whose foreign keys reference it, an index on
   * it, or a view whose language names it among the view's references. A rename elsewhere leaves such objects as they are.
   */
  private editorFor(def: StoredDef | undefined, key: string, text: string, table: string): SourceEditor | null {
    if (isDescribed(def)) return UNCHANGED_TEXT;
    const name = def && 'language' in def && def.language !== undefined ? def.language : 'sql';
    const language = registeredLanguage(name);
    if (language?.sourceEditor) return language.sourceEditor;
    const t = table.toLowerCase();
    const mentions = ((): boolean => {
      switch (def?.kind) {
        case 'table':
          return key === t || def.table.foreignKeys.some((f) => f.table.toLowerCase() === t);
        case 'index':
          return def.index.table.toLowerCase() === t;
        case 'connection':
        case 'external':
        // A graph's tables and columns can't be renamed while it exists (alterTable refuses), so its text can't mention them.
        case 'graph':
          return false;
        case 'view':
        case 'matview': {
          if (!language?.viewReferences) return true;
          try {
            return language.viewReferences({ language: name, text }).some((r) => r.name.toLowerCase() === t);
          } catch {
            return true;
          }
        }
        default:
          return true;
      }
    })();
    return mentions ? this.sourceEditor(def) : null;
  }

  /** Column names per table, for resolving references while editing source text. */
  private columnsOf = (name: string): ReadonlySet<string> | undefined => {
    const t = this.tables.get(name.toLowerCase());
    return t ? new Set(t.columns.map((c) => c.name.toLowerCase())) : undefined;
  };

  /** The catalog key of a catalog row. */
  private static rowKey(row: { type: string; name: string }): string {
    return row.type === 'connection' ? connectionKey(row.name) : row.type === 'graph' ? graphKey(row.name) : row.name.toLowerCase();
  }

  private renameTableDefs(table: TableSchema, newName: string, defs: Map<string, StoredDef>, change: AlterChange, internal = false): void {
    const lowerNew = newName.toLowerCase();
    if (!internal && (lowerNew.startsWith('smalt_') || lowerNew.startsWith('sqlite_'))) throw new SmaltError('SMALT_ERROR', `object name reserved for internal use: ${newName}`);
    if (this.catalogEntries.has(lowerNew) && lowerNew !== table.name.toLowerCase()) {
      throw new SmaltError('SMALT_ERROR', `there is already another table or index with this name: ${newName}`);
    }
    const old = table.name;
    const isOld = (n: string): boolean => n.toLowerCase() === old.toLowerCase();
    const autoPrefix = `smalt_autoindex_${old}_`.toLowerCase();
    const newKey = (key: string): string => (key === old.toLowerCase() ? lowerNew : key.startsWith(autoPrefix) ? autoIndexName(newName, Number(key.slice(autoPrefix.length))).toLowerCase() : key);
    // Definitions: the table's name, its indexes' table, foreign keys that reference it; automatic indexes move.
    for (const [key, d] of defs) {
      let next: StoredDef | null = null;
      if (d.kind === 'table') {
        const fks = d.table.foreignKeys.map((f) => (isOld(f.table) ? { ...f, table: newName } : f));
        if (key === old.toLowerCase() || fks.some((f, i) => f !== d.table.foreignKeys[i])) next = { ...d, table: { ...d.table, ...(key === old.toLowerCase() ? { name: newName } : {}), foreignKeys: fks } };
      } else if (d.kind === 'index' && isOld(d.index.table)) {
        next = { ...d, index: { ...d.index, table: newName, ...(key.startsWith(autoPrefix) ? { name: autoIndexName(newName, Number(key.slice(autoPrefix.length))) } : {}) } };
      }
      const k = newKey(key);
      if (k !== key) change.defs.set(key, null);
      if (next || k !== key) change.defs.set(k, next ?? d);
    }
    change.rows = (row) => {
      const ownRow = isOld(row.tbl_name);
      const editor = row.sql === null ? null : this.editorFor(defs.get(Database.rowKey(row)), Database.rowKey(row), row.sql, old);
      const sql = row.sql === null || !editor ? row.sql : editor.renameTable(row.sql, old, newName, this.columnsOf);
      const name = row.type === 'table' && ownRow ? newName : row.type === 'index' && row.name.toLowerCase().startsWith(autoPrefix) ? autoIndexName(newName, Number(row.name.slice(autoPrefix.length))) : undefined;
      if (sql === row.sql && !ownRow) return null;
      return { name, tbl_name: ownRow ? newName : undefined, sql };
    };
  }

  private renameColumnDefs(table: TableSchema, own: TableDefOf, column: string, newName: string, defs: Map<string, StoredDef>, change: AlterChange): void {
    const ci = findColumn(table, column);
    if (ci < 0) throw new SmaltError('SMALT_ERROR', `no such column: "${column}"`);
    const dup = findColumn(table, newName);
    if (dup >= 0 && dup !== ci) throw new SmaltError('SMALT_ERROR', `error in table ${table.name} after rename: duplicate column name: ${newName}`);
    const old = table.columns[ci].name;
    const editor = this.exprEditor(own);
    const isTable = (n: string): boolean => n.toLowerCase() === table.name.toLowerCase();
    const text = <E extends ExprDef>(e: E): E => withText(e, editor.renameColumnInExpr(e.text, table.name, old, newName));
    for (const [key, d] of defs) {
      if (d.kind === 'table') {
        const t = d.table;
        const mine = key === table.name.toLowerCase();
        const fks = t.foreignKeys.map((f) => (isTable(f.table) && f.refColumns?.some((c) => c.toLowerCase() === old.toLowerCase()) ? { ...f, refColumns: f.refColumns.map((c) => (c.toLowerCase() === old.toLowerCase() ? newName : c)) } : f));
        if (!mine && fks.every((f, i) => f === t.foreignKeys[i])) continue;
        change.defs.set(key, { ...d, table: { ...t, foreignKeys: fks, ...(mine ? { columns: t.columns.map((c, i) => (i === ci ? { ...c, name: newName } : c)), checks: t.checks.map(text) } : {}) } });
      } else if (d.kind === 'index' && isTable(d.index.table)) {
        const i = d.index;
        if (!i.where && !i.columns.some((c) => c.expr)) continue;
        change.defs.set(key, { ...d, index: { ...i, columns: i.columns.map((c) => (c.expr ? { ...c, expr: text(c.expr) } : c)), ...(i.where ? { where: text(i.where) } : {}) } });
      }
    }
    change.rows = (row) => {
      const editor = row.sql === null ? null : this.editorFor(defs.get(Database.rowKey(row)), Database.rowKey(row), row.sql, table.name);
      return row.sql === null || !editor ? null : { sql: editor.renameColumn(row.sql, table.name, old, newName, this.columnsOf) };
    };
  }

  private hasRows(table: TableSchema): boolean {
    const c = this.tree(table.rootPage).cursor();
    try {
      return c.first();
    } finally {
      c.close();
    }
  }

  private addColumnDefs(table: TableSchema, own: TableDefOf, a: Extract<AlterAction, { kind: 'addColumn' }>, defs: Map<string, StoredDef>, change: AlterChange): void {
    if (findColumn(table, a.column.name) >= 0) throw new SmaltError('SMALT_ERROR', `duplicate column name: ${a.column.name}`);
    if (a.invalid) throw new SmaltError(a.invalid.code, a.invalid.message);
    if (isDescribed(own) && ((a.column.default && !a.column.default.expr) || a.checks.some((c) => !c.expr))) {
      throw new SmaltError('SMALT_ERROR', `table ${table.name} was defined without source text: a column added to it needs its bound expressions`);
    }
    // As in SQLite: with foreign keys on, existing rows would get a default that may reference nothing.
    if (this.fk.enabled && a.foreignKeys.length > 0 && a.column.default !== undefined && a.column.default.value !== null && this.hasRows(table)) {
      throw new SmaltError('SMALT_ERROR', 'Cannot add a REFERENCES column with non-NULL default value');
    }
    const t = own.table;
    const n = t.columns.length;
    // The rowid follows the columns: expressions that read it move one place.
    const m = (i: number): number => (i === n ? n + 1 : i);
    const key = table.name.toLowerCase();
    change.defs.set(key, { ...own, table: { ...t, columns: [...t.columns, a.column], checks: [...t.checks.map((c) => remapExpr(c, m)), ...a.checks], foreignKeys: [...t.foreignKeys, ...a.foreignKeys] } });
    for (const idx of table.indexes) remapIndexDef(idx.name, m, defs, change);
    const sql = this.sourceEditor(own).addColumn(table.sql, a.text);
    change.rows = (row) => (row.type === 'table' && row.name.toLowerCase() === key ? { sql } : null);
  }

  private dropColumnDefs(table: TableSchema, own: TableDefOf, column: string, defs: Map<string, StoredDef>, change: AlterChange): void {
    const ci = findColumn(table, column);
    if (ci < 0) throw new SmaltError('SMALT_ERROR', `no such column: "${column}"`);
    const t = own.table;
    const col = t.columns[ci];
    if (table.columns[ci].primaryKey) throw new SmaltError('SMALT_ERROR', `cannot drop PRIMARY KEY column: "${col.name}"`);
    if (t.keys.some((k) => k.kind === 'unique' && k.ofColumn === ci)) throw new SmaltError('SMALT_ERROR', `cannot drop UNIQUE column: "${col.name}"`);
    if (t.columns.length === 1) throw new SmaltError('SMALT_ERROR', `cannot drop column "${col.name}": no other columns exist`);
    // What still names the column is an error, as SQLite finds it checking the edited schema: the table's own
    // constraints (those of the column itself go with it), then indexes on the table.
    const inTable = (msg: string): SmaltError => new SmaltError('SMALT_ERROR', `error in table ${table.name} after drop column: ${msg}`);
    if (t.keys.some((k) => k.ofColumn !== ci && k.columns.some((c) => c.column === ci))) throw inTable(`no such column: ${col.name}`);
    if (t.foreignKeys.some((f) => f.ofColumn !== ci && f.columns.includes(ci))) throw inTable(`unknown column "${col.name}" in foreign key definition`);
    if (t.checks.some((c) => c.ofColumn !== ci && c.expr && readsColumn(c.expr, ci))) throw inTable(`no such column: ${col.name}`);
    for (const row of this.scanCatalog()) {
      if (row.type !== 'index' || row.tbl_name.toLowerCase() !== table.name.toLowerCase()) continue;
      const d = defs.get(row.name.toLowerCase());
      if (d?.kind !== 'index') continue;
      const i = d.index;
      if (i.columns.some((c) => c.column === ci || (c.expr?.expr && readsColumn(c.expr.expr, ci))) || (i.where?.expr && readsColumn(i.where.expr, ci))) {
        throw new SmaltError('SMALT_ERROR', `error in index ${i.name} after drop column: no such column: ${col.name}`);
      }
    }
    // The column's own constraints go with it; later columns (and the rowid) move one place.
    const m = (i: number): number => (i > ci ? i - 1 : i);
    const ofColumn = <C extends { ofColumn?: number }>(c: C): C => (c.ofColumn === undefined ? c : { ...c, ofColumn: m(c.ofColumn) });
    const key = table.name.toLowerCase();
    change.defs.set(key, {
      ...own,
      table: {
        ...t,
        columns: t.columns.filter((_, i) => i !== ci),
        keys: t.keys.map((k) => ofColumn({ ...k, columns: k.columns.map((c) => ({ ...c, column: m(c.column) })) })),
        checks: t.checks.filter((c) => c.ofColumn !== ci).map((c) => ofColumn(remapExpr(c, m))),
        foreignKeys: t.foreignKeys.filter((f) => f.ofColumn !== ci).map((f) => ofColumn({ ...f, columns: f.columns.map(m) })),
      },
    });
    for (const idx of table.indexes) remapIndexDef(idx.name, m, defs, change);
    const sql = this.sourceEditor(own).dropColumn(table.sql, ci);
    change.rows = (row) => (row.type === 'table' && row.name.toLowerCase() === key ? { sql } : null);
  }

  /** Rewrite every row of `oldTable` without column `ci`, in the table's new layout (index entries keep their keys). */
  private rewriteRowsWithout(oldTable: TableSchema, ci: number): void {
    const newTable = this.tables.get(oldTable.name.toLowerCase())!;
    const reader = new RecordReader(oldTable.layout, oldTable.recordDefaults);
    const rows: { rowid: number | bigint; row: SqlValue[] }[] = [];
    const c = this.tree(oldTable.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        const row: SqlValue[] = [];
        for (let i = 0; i < oldTable.columns.length; i++) if (i !== ci) row.push(reader.column(i));
        c.loadKey();
        rows.push({ rowid: readRowidKey(c.keyBytes, c.keyOffset), row });
      }
    } finally {
      c.close();
    }
    const w = new TableWriter(newTable, this.pager, (root) => this.tree(root));
    for (const r of rows) {
      if (newTable.rowidAlias >= 0) r.row[newTable.rowidAlias] = r.rowid;
      w.rewriteRecord(r.row, r.rowid);
    }
  }

  /** Rewrite catalog rows; `f` returns the new (name, tbl_name, sql) or null to keep a row. */
  private rewriteCatalog(f: AlterChange['rows']): void {
    const w = this.catalogWriter();
    for (const row of this.scanCatalog()) {
      const change = f(row);
      if (!change) continue;
      const next = [row.type, change.name ?? row.name, change.tbl_name ?? row.tbl_name, row.rootpage, change.sql === undefined ? row.sql : change.sql];
      w.deleteRow(row.rowid);
      w.writeRow(next, row.rowid);
    }
  }

  /**
   * Capture `view`'s interface (ADR 0027) if it binds and plans now: the columns it gives, by name (the view's own
   * names first), plan type and whether they are proven never NULL. Otherwise it is marked pending, and captured after
   * a later schema operation lets it bind.
   */
  private captureInterface(view: ViewSchema): boolean {
    try {
      view.interface = this.boundInterface(view);
      delete view.pending;
      return true;
    } catch {
      view.pending = true;
      return false;
    }
  }

  /**
   * Check every view with an interface against what it gives now (ADR 0027, decision 2), after a schema operation:
   * the operation is refused (the statement rolls back) when a view no longer binds, gives another number of columns,
   * a column whose type changed other than losslessly, or one that can now be NULL where its interface says it can't.
   * A view whose language isn't registered in this database is not checked.
   */
  private checkInterfaces(): void {
    for (const { view, iface, kind } of this.interfaceObjects()) {
      const problem = this.interfaceProblem(view, iface);
      if (problem) throw new SmaltError('SMALT_ERROR', `schema change breaks the interface of ${kind} ${view.name}: ${problem}`);
    }
  }

  /**
   * Drop every view whose interface no longer holds (ADR 0027, decision 4: an operation with `cascade`), and the views
   * that dropping it breaks in turn; their names, in the order dropped.
   */
  private dropBrokenInterfaces(): string[] {
    const dropped: string[] = [];
    for (;;) {
      const broken = this.interfaceObjects().filter((o) => this.interfaceProblem(o.view, o.iface) !== null);
      if (broken.length === 0) return dropped;
      for (const { view, kind, temp } of broken) {
        this.drop({ op: 'drop', objectType: kind, name: view.name, schema: temp ? 'temp' : 'main', ifExists: true });
        dropped.push(view.name);
      }
    }
  }

  /**
   * The views and materialized views with an interface (ADR 0027) whose language is registered here: a view in another
   * language can't be bound here, or read, and is checked where it is.
   */
  private interfaceObjects(): { view: ViewSchema; iface: readonly ViewInterfaceColumn[]; kind: 'view' | 'materialized view'; temp: boolean }[] {
    const out: { view: ViewSchema; iface: readonly ViewInterfaceColumn[]; kind: 'view' | 'materialized view'; temp: boolean }[] = [];
    for (const v of this.tempViews.values()) if (v.interface && registeredLanguage(v.source.language)) out.push({ view: v, iface: v.interface, kind: 'view', temp: true });
    for (const v of this.views.values()) if (v.interface && registeredLanguage(v.source.language)) out.push({ view: v, iface: v.interface, kind: 'view', temp: false });
    for (const t of this.tables.values()) {
      const m = t.matview;
      if (!m?.interface || !registeredLanguage(m.language)) continue;
      out.push({ view: { name: t.name, source: { language: m.language, text: m.sql }, ...(m.columns ? { columns: m.columns } : {}) }, iface: m.interface, kind: 'materialized view', temp: false });
    }
    return out;
  }

  /** What breaks `iface`, the interface of `view`, as the view binds now; null when nothing does. */
  private interfaceProblem(view: ViewSchema, iface: readonly ViewInterfaceColumn[]): string | null {
    let got: ViewInterfaceColumn[];
    try {
      got = this.boundInterface(view);
    } catch (e) {
      // A view over external data that isn't loaded can't be bound now: its shape is the data's, checked where read.
      if (e instanceof AsyncRequiredError) return null;
      return `it no longer binds (${(e as Error).message})`;
    }
    // A view without a column list over `*` gives a column added to what it reads: it keeps the columns it had.
    if (got.length < iface.length || (got.length > iface.length && view.columns)) return `it gives ${got.length} columns, not ${iface.length}`;
    for (let i = 0; i < iface.length; i++) {
      const want = iface[i]!;
      const now = got[i]!;
      if (now.type !== want.type && !isLossless(now.type, want.type)) return `column ${want.name}: ${want.type} → ${now.type} is not lossless`;
      if (want.notNull && !now.notNull) return `column ${want.name} can now be NULL`;
    }
    return null;
  }

  /** The columns `view` gives as it binds and plans now, by its own names; throws when it doesn't bind or plan. */
  private boundInterface(view: ViewSchema): ViewInterfaceColumn[] {
    const { env, catalog } = this.viewCheckEnv();
    const fe = this.received(languagePart(this.languageOf(view.source.language), 'bindView')(view.source, catalog));
    if (view.columns && view.columns.length !== fe.columns.length) throw new SmaltError('SMALT_ERROR', `expected ${view.columns.length} columns for '${view.name}' but got ${fe.columns.length}`);
    const planner = new Planner(env, new Registers(0));
    planner.sqlText = view.source.text;
    this.planView(view.source, planner, catalog);
    const nn = notNullColumns(fe.plan, (name, db) => {
      const t = db === 'temp' ? this.tempTables.get(name.toLowerCase()) : this.getTable(name, db);
      return t?.columns.map((c, i) => c.notNull || i === t.rowidAlias);
    });
    return fe.columns.map((c, i) => ({ name: view.columns?.[i] ?? c.name, type: c.type, notNull: nn[i] === true }));
  }

  /** Capture the interfaces of views still pending; a stored view's definition is written again with its interface. */
  private capturePendingInterfaces(): void {
    for (const v of this.tempViews.values()) if (v.pending) this.captureInterface(v);
    for (const v of this.views.values()) {
      if (!v.pending || !this.captureInterface(v)) continue;
      this.dirtySchema = true;
      this.writeDefinition(v.name.toLowerCase(), viewDef(v));
      this.schemaVersion++;
    }
  }

  /** Views that plan successfully right now (only those must keep working after an ALTER). */
  private viewWasValid = new Set<string>();
  private noteValidViews(): void {
    this.viewWasValid = new Set();
    for (const v of this.views.values()) {
      try {
        const { env, catalog } = this.viewCheckEnv();
        const planner = new Planner(env, new Registers(0));
        planner.sqlText = v.source.text;
        this.planView(v.source, planner, catalog);
        this.viewWasValid.add(v.name.toLowerCase());
      } catch {
        /* already broken */
      }
    }
  }

  /** Views that planned before the ALTER must still plan, reported the way SQLite does ("error in view v …"). */
  private checkViewsAfterAlter(suffix: string, skipInterfaces = false): void {
    for (const v of this.views.values()) {
      if (skipInterfaces && v.interface) continue;
      try {
        const { env, catalog } = this.viewCheckEnv();
        const planner = new Planner(env, new Registers(0));
        planner.sqlText = v.source.text;
        this.planView(v.source, planner, catalog);
      } catch (e) {
        // A view that was already broken (e.g. dangling) stays as it was, like SQLite.
        if (!this.viewWasValid.has(v.name.toLowerCase())) continue;
        throw new SmaltError('SMALT_ERROR', `error in view ${v.name}${suffix}: ${(e as Error).message}`);
      }
    }
  }

  /** Drop ANALYZE statistics of a table (they describe the old shape). */
  private deleteStats(tableName: string): void {
    const stat = this.tables.get('smalt_stat');
    if (!stat) return;
    const reader = new RecordReader(stat.layout, stat.recordDefaults);
    const stale: (number | bigint)[] = [];
    const c = this.tree(stat.rootPage).cursor();
    try {
      for (let ok = c.first(); ok; ok = c.next()) {
        c.loadValue();
        reader.reset(c.valueBytes, c.valueOffset, c.valueLength);
        if (String(reader.column(0)).toLowerCase() === tableName.toLowerCase()) {
          c.loadKey();
          stale.push(readRowidKey(c.keyBytes, c.keyOffset));
        }
      }
    } finally {
      c.close();
    }
    const w = new TableWriter(stat, this.pager, (root) => this.tree(root));
    for (const id of stale) w.deleteRow(id);
  }

  // ---------------------------------------------------------------- DML

  private targetTable(name: string, schema?: string): TableSchema {
    if (schema && !['main', 'temp'].includes(schema.toLowerCase())) throw new SmaltError('SMALT_ERROR', `unknown database ${schema}`);
    const lower = name.toLowerCase();
    if (CATALOG_NAMES.has(lower) || lower === 'smalt_stat' || lower === 'smalt_matview' || lower === 'smalt_columnar' || lower === 'smalt_extcache' || lower === 'smalt_commits' || lower === 'smalt_history' || lower.startsWith('smalt_since_') || lower.startsWith('smalt_versions_') || lower.startsWith('smalt_log_')) throw new SmaltError('SMALT_ERROR', `table ${name} may not be modified`);
    const t = this.getTable(lower, schema);
    if (!t) {
      if (this.views.has(lower)) throw new SmaltError('SMALT_ERROR', `cannot modify ${name} because it is a view`);
      // External tables are read-only (SQLite's wording for tables that cannot be written).
      if (schema?.toLowerCase() !== 'temp' && this.externals.has(lower)) throw new SmaltError('SMALT_ERROR', `table ${name} may not be modified`);
      throw new SmaltError('SMALT_ERROR', `no such table: ${name}`);
    }
    if (t.matview) throw new SmaltError('SMALT_ERROR', `cannot change materialized view "${t.name}" (use REFRESH MATERIALIZED VIEW)`);
    return t;
  }

  private validateRow(
    table: TableSchema,
    row: SqlValue[],
    real: boolean[],
    checks: { fn: Fn; name: string }[],
    regs: SqlValue[],
    base: number,
    override: ConflictMode | undefined,
    defaults: (Fn | null)[],
  ): boolean {
    for (let i = 0; i < table.columns.length; i++) {
      const col = table.columns[i];
      if (col.rowidAlias) continue;
      let v = coerceForColumn(row[i], col, table.name, real[i]);
      if (v === null && col.notNull) {
        // The statement's OR action, else the column's NOT NULL ON CONFLICT action.
        const mode = override ?? col.notNullConflict ?? 'ABORT';
        if (mode === 'IGNORE') return false;
        if (mode === 'REPLACE' && defaults[i]) v = coerceForColumn(defaults[i]!(regs), col, table.name);
        if (v === null) {
          const details = { constraint: 'notNull' as const, table: table.name, columns: [col.name] };
          throw constraintError('SMALT_CONSTRAINT_NOTNULL', constraintMessage(details), mode, details);
        }
      }
      row[i] = v;
    }
    if (checks.length) {
      // CHECK constraints have no ON CONFLICT action of their own; REPLACE acts as ABORT.
      const mode = override ?? 'ABORT';
      for (let i = 0; i < row.length; i++) regs[base + i] = row[i];
      for (const c of checks) {
        const v = c.fn(regs);
        if (v !== null && truthy(v) === false) {
          if (mode === 'IGNORE') return false;
          const details = { constraint: 'check' as const, table: table.name, name: c.name };
          throw constraintError('SMALT_CONSTRAINT_CHECK', constraintMessage(details), mode, details);
        }
      }
    }
    return true;
  }

  /**
   * The table's CHECK constraints and column DEFAULTs as plan expressions, once per schema version: CHECKs over the table's row (column `i` is `#0.i`, the rowid `#0.n`), DEFAULTs reading no columns.
   */
  private tableExprs(table: TableSchema): { checks: { expr: PlanExpr; name: string }[]; defaults: (PlanExpr | null)[] } {
    const hit = this.tableExprCache.get(table);
    if (hit && hit.version === this.schemaVersion) return hit;
    let checks = table.checks;
    let defaults = table.columns.map((c) => c.default);
    // Stored definitions hold bound expressions; a DEFAULT naming a function that did not exist when the table was
    // made is bound where first used, from the table's source. A failure is the binder's error.
    if (checks.some((c) => !c.expr) || defaults.some((d) => d && !d.expr)) {
      const lang = this.languageOf(table.language ?? 'sql');
      const b = languagePart(lang, 'bindTableExprs')(this.described(table)!, this.bindContext());
      checks = checks.map((c, i) => (c.expr ? c : { ...c, expr: b.checks[i] }));
      defaults = defaults.map((d, i) => (d && !d.expr ? { ...d, expr: b.defaults[i]! } : d));
    }
    const r = {
      version: this.schemaVersion,
      checks: checks.map((c) => ({ expr: c.expr!, name: c.name ?? c.text })),
      defaults: defaults.map((d) => d?.expr ?? null),
    };
    this.tableExprCache.set(table, r);
    return r;
  }

  private readonly tableExprCache = new WeakMap<TableSchema, { version: number; checks: { expr: PlanExpr; name: string }[]; defaults: (PlanExpr | null)[] }>();

  /** The table's CHECK constraints over a row in registers (`base + i`, the rowid in `rowidReg`). */
  private compileChecks(table: TableSchema, base: number, rowidReg: number, planner: Planner): { fn: Fn; name: string }[] {
    if (!table.checks.length) return [];
    const n = table.columns.length;
    const pure = pureFunctionContext(this, 'a CHECK constraint');
    const regOf = (i: number): number => (i < n ? base + i : rowidReg);
    return this.tableExprs(table).checks.map((c) => ({ fn: planner.compileAt([c.expr], regOf, pure)[0].fn, name: c.name }));
  }

  /** The table's column DEFAULTs (null where none). */
  private compileDefaults(table: TableSchema, planner: Planner): (Compiled | null)[] {
    if (!table.columns.some((c) => c.default)) return table.columns.map(() => null);
    return this.tableExprs(table).defaults.map((e) => (e ? planner.compileAt([e], () => -1)[0] : null));
  }

  /** Whether an INSERT may delete rows to resolve conflicts (OR REPLACE, or a constraint's ON CONFLICT REPLACE). */
  private mayReplace(op: AppendOp, table: TableSchema): boolean {
    if (op.onConflict !== undefined) return op.onConflict === 'replace';
    return table.pkConflict === 'REPLACE' || table.indexes.some((i) => i.onConflict === 'REPLACE') || table.columns.some((c) => c.notNullConflict === 'REPLACE');
  }

  /**
   * A write plan's program (INSERT, UPDATE, DELETE), from the plan alone. An operation with an `origin` gives it to the
   * errors that arise while it runs (its constraint failures among them) that no inner node gave one.
   */
  private compileWrite(fe: BoundWrite, planner: Planner): Omit<Program, 'regCount'> {
    const p = this.compileWriteOp(fe, planner);
    const origin = fe.plan.origin;
    if (origin === undefined) return p;
    const details = { origin };
    const guard = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => {
      try {
        return f(...a);
      } catch (err) {
        throw withDetails(err, details);
      }
    };
    return { ...p, ...(p.exec ? { exec: guard(p.exec) } : {}), ...(p.rows ? { rows: guard(p.rows) } : {}) };
  }

  private compileWriteOp(fe: BoundWrite, planner: Planner): Omit<Program, 'regCount'> {
    const op = fe.plan;
    // A plan that writes a property graph, wherever in it the write is: run in stages, which refuse what they can't run.
    if (writesGraph(op)) return this.graphWriteProgram(fe);
    switch (op.op) {
      case 'append': {
        const table = this.targetTable(op.table, op.db);
        // A single row with no conflict handling or foreign keys writes once, after every check: no statement journal.
        const single = op.input?.op === 'values' && op.input.rows.length === 1 && !this.mayReplace(op, table) && op.upserts.length === 0 && !this.fkInvolvedNow(op.table);
        return this.dmlProgram(this.compileInsert(op, fe, table, planner), single);
      }
      case 'update':
        return this.dmlProgram(this.compileUpdate(op, fe, this.targetTable(op.table, op.db), planner));
      case 'delete':
        return this.dmlProgram(this.compileDelete(op, fe, this.targetTable(op.table, op.db), planner));
      default:
        throw new SmaltError('SMALT_PLAN', `a write statement's plan is an append, an update, a delete or a plan that writes a property graph, not ${op.op}`);
    }
  }

  /**
   * A plan that writes a property graph (ADR 0042, section 1): run in stages (exec/graph-write.ts). Its rows are the
   * statement's, all of them read before it returns, and what it wrote is kept for the statement's result.
   */
  private graphWriteProgram(fe: BoundWrite): Omit<Program, 'regCount'> {
    const params = paramCount(fe);
    const write = new GraphWrite(fe.plan, params, this.graphWriteHost);
    const columns = fe.returning ?? [];
    return {
      readonly: false,
      graphWrite: true,
      rows: (r) => {
        const outer = this.stageOwner;
        this.stageOwner = write;
        try {
          const { rows, counts } = write.run(r.slice(0, params));
          const changes = counts.nodesCreated + counts.nodesDeleted + counts.relationshipsCreated + counts.relationshipsDeleted + counts.propertiesSet + counts.labelsAdded + counts.labelsRemoved;
          this.lastChanges = changes;
          this.total += changes;
          this.graphWritten = counts;
          return rows;
        } finally {
          this.stageOwner = outer;
        }
      },
      columns: columns.map((c) => c.name),
      columnTypes: columns.map((c) => c.type),
    };
  }

  /** The plan that writes a graph whose stages are being compiled or run: its stages' rows are read through it (`virtualTable`). */
  private stageOwner: GraphWrite | null = null;
  /** What the last plan that wrote a graph did, until its statement's result takes it. */
  private graphWritten: GraphWriteCounts | null = null;

  /** @internal What the statement just run wrote of a graph, once. */
  takeGraphWritten(): GraphWriteCounts | undefined {
    const g = this.graphWritten ?? undefined;
    this.graphWritten = null;
    return g;
  }

  private readonly graphWriteHost: GraphWriteHost = {
    layout: (name) => this.graphLayout(name),
    schemaVersion: () => this.schemaVersion,
    types: (plan, more) => outputTypes(plan, more ? (t, db) => this.tableTypes(t, db) ?? (db === 'temp' ? undefined : more(t)) : this.tableTypes),
    run: (plan, params) => {
      // A stage reads the graph as it is now: what was asked once for the statement so far is asked again.
      this.state.epoch++;
      return this.internalPlan(plan, params as SqlValue[]);
    },
    changes: () => this.internalChanges,
    deleteRows: (table, rowids) => this.deleteRowids(this.targetTable(table), rowids),
    ids: (graph, of) => this.graphIdsOf(graph, of),
    direct: (graph) => this.directGraph(graph),
    compute: (exprs, params, width) => {
      // As an index's expressions are compiled over its table's row (`indexEval`): the row's columns are registers.
      const planner = new Planner({ getTable: (x) => this.getTable(x), openTree: (root) => this.tree(root), funcCtx: this, state: this.state }, new Registers(params + width));
      const fns = planner.compileAt(exprs, (i) => params + i).map((c) => c.fn);
      return { registers: planner.regs.count, fns };
    },
    addLabel: (graph, label, table) => {
      // The graph is another from here on: what its index holds ahead of its tables is written first.
      this.settle();
      this.newGraphTable(graph, table);
      this.alterPropertyGraph({ op: 'alterPropertyGraph', name: graph, action: { kind: 'addLabel', label, ...(table !== undefined ? { table } : {}) } });
    },
    addType: (graph, type, table) => {
      this.settle();
      this.newGraphTable(graph, table);
      this.alterPropertyGraph({ op: 'alterPropertyGraph', name: graph, action: { kind: 'addType', type, ...(table !== undefined ? { table } : {}) } });
    },
  };

  /**
   * Deletes the rows of `table` with these rowids inside the running statement, as a DELETE of them does once it
   * has read which rows it deletes (`compileDelete`): each through the table's writer. How many were there; a value
   * that is no rowid names no row.
   */
  private deleteRowids(table: TableSchema, rowids: readonly SqlValue[]): number {
    // A table is written: what the graph indexes hold ahead of the tables is written first.
    this.settle();
    // The writers taken are free again when this ends, as after an internal plan.
    const taken = this.writersTaken.length;
    try {
      const writer = this.writerFor(table);
      let n = 0;
      for (const rowid of rowids) {
        if (typeof rowid !== 'bigint' && !(typeof rowid === 'number' && Number.isInteger(rowid))) continue;
        if (writer.deleteRow(rowid)) n++;
      }
      return n;
    } finally {
      while (this.writersTaken.length > taken) this.writersBusy.delete(this.writersTaken.pop()!);
    }
  }

  private readonly graphLayouts = new WeakMap<PropertyGraphDef, GraphLayout>();

  /** A table a plan names for a label or type it adds to a graph is a new one: an existing table is not taken for it. */
  private newGraphTable(graph: string, table: string | undefined): void {
    if (table !== undefined && this.catalog.table(table, 'main')) throw new SmaltError('SMALT_ERROR', `property graph ${graph}: table ${table} exists already`);
  }

  /** A graph's tables as a plan that writes it needs them (a graph changed is another definition). */
  private graphLayout(name: string): GraphLayout {
    const g = this.graphs.get(name.toLowerCase())?.graph;
    if (!g) throw new SmaltError('SMALT_ERROR', `no such property graph: ${name}`);
    let layout = this.graphLayouts.get(g);
    if (layout) return layout;
    const home = g.nodes.find((n) => n.props !== undefined);
    if (!home || !g.labels) throw new SmaltError('SMALT_ERROR', `property graph ${g.name} can't be written by a plan: it needs a node table with a props column and a label index`);
    const table = (n: string): TableSchema => {
      const t = this.tables.get(n.toLowerCase());
      if (!t) throw new SmaltError('SMALT_ERROR', `property graph ${g.name}: no such table: ${n}`);
      return t;
    };
    const fold = g.caseSensitive === false ? (s: string) => s.toLowerCase() : (s: string) => s;
    const labels = new Map(g.nodes.map((n) => [fold(n.label), n.label]));
    const edges = new Map(
      g.edges.map((e) => {
        const t = table(e.table);
        return [fold(e.type), { table: t.name, start: findColumn(t, e.start), end: findColumn(t, e.end), props: e.props === undefined ? -1 : findColumn(t, e.props) }] as const;
      }),
    );
    const nodes = table(home.table);
    const index = table(g.labels.table);
    layout = {
      name: g.name,
      nodes: { table: nodes.name, id: findColumn(nodes, home.id), props: findColumn(nodes, home.props!), label: home.label },
      labels: { table: index.name, node: findColumn(index, g.labels.node), label: findColumn(index, g.labels.label) },
      nodeTables: g.nodes.map((n) => table(n.table).name),
      edgeTables: g.edges.map((e) => table(e.table).name),
      label: (l) => labels.get(fold(l)),
      edge: (t) => edges.get(fold(t)),
      history: g.history !== undefined,
    };
    this.graphLayouts.set(g, layout);
    return layout;
  }

  private readonly pastIdPlans = new Map<string, PlanOp>();

  /**
   * A graph's next ids (`GraphWriteHost.ids`), `of` brought up to the graph's tables as they are now. A table's past
   * versions are read the first time the table is asked of: after that every id it has had was either in its rows,
   * or given through these ids.
   *
   * The tables' ends are read again only when a page was changed since they were read. A row comes to a table, and a
   * table to a graph, by a change of a page of the database, and every such change is counted (`Pager.writes`): while
   * the count stands, the graph's tables are the same ones and end where they did. A graph whose writes land in its
   * index changes no page for a new node or relationship (ADR 0042, section 2), so its statements read no table for
   * their ids.
   */
  private graphIdsOf(name: string, of: 'node' | 'relationship'): GraphIds {
    // Every statement that writes a graph asks. While the count stands the graph is the one it was (a graph is
    // changed, and dropped, by a change of a page), so for the name asked with last its layout is not looked up: what
    // was kept for a graph that is dropped since is never read, because the count moved with the drop.
    const last = this.graphIdsLast;
    if (last !== null && last.name === name && last.kept.read[of] === this.pager.writes) return last.kept.ids;
    const g = this.graphLayout(name);
    const key = g.name.toLowerCase();
    let kept = this.graphIds.get(key);
    if (!kept) this.graphIds.set(key, (kept = { ids: { node: 0, relationship: 0 }, past: new Set(), read: { node: -1, relationship: -1 } }));
    this.graphIdsLast = { name, kept };
    if (kept.read[of] === this.pager.writes) return kept.ids;
    for (const table of of === 'node' ? g.nodeTables : g.edgeTables) {
      const first = !kept.past.has(table);
      if (first) kept.past.add(table);
      kept.ids[of] = Math.max(kept.ids[of], this.nextIdOf(table, first));
    }
    // The count as it is after the read: where the read brought the tables up to date on its way (a table's past
    // versions are read by a plan), the rows that wrote have ids that were given through these.
    kept.read[of] = this.pager.writes;
    return kept.ids;
  }

  /**
   * The graphs' next ids, by the graph's name in lower case, with the tables whose past versions were read for them
   * and, for nodes and for relationships, the count of page changes (`Pager.writes`) at which their tables' ends were
   * last read (-1: never).
   */
  private readonly graphIds = new Map<string, { ids: GraphIds; past: Set<string>; read: { node: number; relationship: number } }>();
  /** The name `graphIdsOf` was asked with last, and that graph's entry of `graphIds`. */
  private graphIdsLast: { name: string; kept: { ids: GraphIds; past: Set<string>; read: { node: number; relationship: number } } } | null = null;

  /** One more than the largest rowid of a table; with `past`, of its past versions too where it keeps history. */
  private nextIdOf(name: string, past: boolean): number {
    const t = this.tables.get(name.toLowerCase());
    if (!t) throw new SmaltError('SMALT_ERROR', `no such table: ${name}`);
    let max = -1;
    const c = this.tree(t.rootPage).cursor();
    // A table that is behind its graph's index is read all the same: the ids given since are counted here, not there.
    c.trusted = true;
    try {
      if (c.last()) {
        c.loadKey();
        max = Number(readRowidKey(c.keyBytes, c.keyOffset));
      }
    } finally {
      c.close();
    }
    if (t.history && past) {
      // A past version holds its row's rowid as a column: an id is not given again while a version has it.
      const past = t.history === 'log' ? logTableName(t.name) : versionsTableName(t.name);
      const column = t.history === 'log' ? LOG_COLUMNS.indexOf('$rowid') : VERSION_COLUMNS.indexOf('$rowid');
      let plan = this.pastIdPlans.get(past);
      if (!plan) {
        plan = { op: 'aggregate', input: { op: 'scan', table: past, columns: [column] }, keys: [], aggs: [{ fn: 'max', args: [{ k: 'col', input: 0, index: 0, depth: 0, type: 'int', collation: 'binary' }], star: false, distinct: false, collation: 'binary', type: 'int' }], carry: [] };
        this.pastIdPlans.set(past, plan);
      }
      const m = this.internalPlan(plan, [])?.[0]?.[0];
      if (typeof m === 'number' && m > max) max = m;
      else if (typeof m === 'bigint' && Number(m) > max) max = Number(m);
    }
    return max + 1;
  }

  /** Normalize a rowid value (INTEGER PRIMARY KEY must hold an integer). */
  private toRowid(v: SqlValue, table: TableSchema): number | bigint {
    if (typeof v === 'number' && Number.isInteger(v)) return v;
    if (typeof v === 'bigint') return v;
    if (typeof v === 'string') {
      const n = coerceForColumn(v, { ...table.columns[table.rowidAlias], type: 'INTEGER' }, table.name);
      if (typeof n === 'number' || typeof n === 'bigint') return n;
    }
    throw new SmaltError('SMALT_MISMATCH', 'datatype mismatch');
  }

  private compileInsert(op: AppendOp, fe: BoundWrite, table: TableSchema, planner: Planner): { exec: (r: SqlValue[], out?: SqlValue[][]) => RunResult; returning?: { columns: string[]; types: StaticType[] } } {
    const ncols = table.columns.length;
    // Where each value goes: a column, or -2 for the rowid of a table without an alias.
    const targets = op.columns.map((c) => (c === -1 ? -2 : c));
    // The statement's OR action; without one, each constraint's ON CONFLICT action applies.
    const mode = conflictMode(op.onConflict);
    const { defaults, defaultReal, base, rowidReg, checks, ret, upserts, rows } = this.insertParts(op, fe, table, planner);

    // Row source: each produces values for `targets`.
    let rowsFn: (r: SqlValue[], emit: (vals: SqlValue[], real: boolean[]) => void) => void;
    if (rows.kind === 'default') {
      rowsFn = (_r, emit) => emit([], []);
    } else if (rows.kind === 'values') {
      const values = rows.rows;
      rowsFn = (r, emit) => {
        for (const row of values) emit(row.map((c) => c.fn(r)), row.map((c) => c.type === 'real'));
      };
    } else {
      const plan = rows.plan;
      const reals = plan.columns.map((c) => c.type === 'real');
      // The SELECT reads the table it writes (in a subquery or a view, too).
      const selfRef = scansTable(op.input, table.name);
      rowsFn = (r, emit) => {
        const root = plan.root;
        if (selfRef) {
          // Read everything first: the SELECT reads the table being written.
          const buf: SqlValue[][] = [];
          try {
            root.open(r);
            while (root.next()) buf.push(plan.outRegs.map((g) => r[g]));
          } finally {
            root.close();
          }
          for (const v of buf) emit(v, reals);
        } else {
          try {
            root.open(r);
            while (root.next()) emit(plan.outRegs.map((g) => r[g]), reals);
          } finally {
            root.close();
          }
        }
      };
    }

    let writer: TableWriter | null = null;
    const emitReturning = (r: SqlValue[], out: SqlValue[][] | undefined, row: SqlValue[], rowid: number | bigint): void => {
      if (!ret || !out) return;
      for (let i = 0; i < ncols; i++) r[base + i] = row[i];
      r[rowidReg] = rowid;
      out.push(ret.fns.map((f) => f(r)));
    };
    const exec = (r: SqlValue[], out?: SqlValue[][]): RunResult => {
      writer ??= this.writerFor(table);
      writer.resetStatement();
      // Kept across runs: busy for this run too, so a nested write to the table takes another writer.
      if (this.executeDepth > 0) this.take(writer);
      const w = writer;
      let changes = 0;
      let last = this.lastRowid;
      rowsFn(r, (vals, reals) => {
        const row: SqlValue[] = new Array(ncols).fill(null);
        const real: boolean[] = new Array(ncols).fill(false);
        const given = new Array(ncols).fill(false);
        let explicitRowid: SqlValue = null;
        for (let i = 0; i < targets.length; i++) {
          const t = targets[i];
          if (t === -2) {
            explicitRowid = vals[i];
            continue;
          }
          row[t] = vals[i];
          real[t] = reals[i];
          given[t] = true;
        }
        for (let i = 0; i < ncols; i++) {
          if (!given[i] && defaults[i]) {
            row[i] = defaults[i]!(r);
            real[i] = defaultReal[i];
          }
        }
        let rowid: number | bigint;
        if (table.rowidAlias >= 0 && row[table.rowidAlias] !== null) rowid = this.toRowid(row[table.rowidAlias], table);
        else if (explicitRowid !== null) rowid = this.toRowid(explicitRowid, table);
        // A graph's node without an id gets the next one across the graph's node tables.
        else rowid = (this.graphRules.involved(table) ? this.graphRules.nextNodeId(table) : null) ?? w.newRowid();
        if (table.rowidAlias >= 0) row[table.rowidAlias] = rowid;
        r[rowidReg] = rowid;
        if (this.graphRules.involved(table)) this.graphRules.prepare(table, row);
        if (!this.validateRow(table, row, real, checks, r, base, mode, defaults)) return;
        if (upserts.length) {
          const done = this.applyUpsert(upserts, w, table, row, rowid, r, base, rowidReg, checks, defaults);
          if (done !== undefined) {
            if (done) {
              changes++;
              emitReturning(r, out, done.row, done.rowid);
            }
            return;
          }
        }
        if (!w.resolveConflicts(row, rowid, null, mode)) return;
        w.writeRow(row, rowid);
        if (this.fk.involved(table)) this.fk.afterInsert(table, row);
        if (this.graphRules.involved(table)) this.graphRules.afterWrite(table, row);
        changes++;
        last = rowid;
        emitReturning(r, out, row, rowid);
      });
      this.lastRowid = last;
      this.lastChanges = changes;
      this.total += changes;
      return { changes, lastInsertRowid: last };
    };
    return { exec, returning: ret && { columns: ret.columns, types: ret.types } };
  }

  /**
   * INSERT's parts besides the column mapping, planned through the plan layer (step 8c): what belongs to the table
   * (defaults, CHECK) over the new row's registers, RETURNING, the ON CONFLICT clauses, and the rows (VALUES, or the
   * SELECT through the SELECT pipeline).
   */
  private insertParts(appended: AppendOp, fe: BoundWrite, table: TableSchema, planner: Planner): InsertParts {
    const ncols = table.columns.length;
    const prefix = () => {
      const compiled = this.compileDefaults(table, planner);
      const defaults: (Fn | null)[] = compiled.map((c) => c?.fn ?? null);
      const defaultReal = compiled.map((c) => c?.type === 'real');
      const base = planner.regs.alloc(ncols);
      const rowidReg = planner.regs.alloc();
      const checks = this.compileChecks(table, base, rowidReg, planner);
      return { defaults, defaultReal, base, rowidReg, checks };
    };
    const physical = (): InsertParts | null => {
      const p = prefix();
      // Materialized-view matching may answer the SELECT source (under the statement's policy).
      const rewrite = planner.env.rewritePlan;
      const op = rewrite ? rewrite(appended) : appended;
      if (op.op !== 'append') return null;
      const ret = fe.returning && op.returning ? { columns: fe.returning.map((c) => c.name), types: fe.returning.map((c) => c.type), fns: planner.compileRowExprs(op.returning, ncols, p.base, p.rowidReg) } : undefined;
      const upserts: Upsert[] = op.upserts.map((u) => {
        if (!u.update) return { target: u.target, update: null };
        const oldBase = planner.regs.alloc(ncols);
        const oldRowid = planner.regs.alloc();
        // The existing row's columns and rowid, then the proposed row's (`excluded`).
        const regOf = (i: number): number => (i < ncols ? oldBase + i : i === ncols ? oldRowid : i <= 2 * ncols ? p.base + i - ncols - 1 : p.rowidReg);
        const sets = planner.compileAt(u.update.sets.map((x) => x.value), regOf).map((c, k) => ({ col: u.update!.sets[k].column, c }));
        const where = u.update.where ? planner.compileAt([u.update.where], regOf)[0].fn : null;
        return { target: u.target, update: { sets, where, oldBase, oldRowid } };
      });
      let rows: InsertParts['rows'] = { kind: 'default' };
      // VALUES rows are compiled one by one; values given as columns are read as a query is.
      if (op.input?.op === 'values' && !op.input.columns) rows = { kind: 'values', rows: op.input.rows.map((row) => planner.compileAt(row, () => -1)) };
      else if (op.input) {
        const plan = planner.planPlan(op.input, fe.source!);
        if (!plan) return null;
        rows = { kind: 'select', plan };
      }
      return { defaults: p.defaults, defaultReal: p.defaultReal, base: p.base, rowidReg: p.rowidReg, checks: p.checks, ret, upserts, rows };
    };
    return this.planWrite(planner, physical);
  }

  /**
   * Apply the first ON CONFLICT clause whose constraint the proposed row violates. Returns
   * undefined when no clause applies (insert normally), null when the row was skipped (DO NOTHING
   * or a false DO UPDATE ... WHERE), or the updated row.
   */
  private applyUpsert(
    upserts: Upsert[],
    w: TableWriter,
    table: TableSchema,
    row: SqlValue[],
    rowid: number | bigint,
    r: SqlValue[],
    base: number,
    rowidReg: number,
    checks: { fn: Fn; name: string }[],
    defaults: (Fn | null)[],
  ): { row: SqlValue[]; rowid: number | bigint } | null | undefined {
    for (const u of upserts) {
      let other: number | bigint | null;
      if (u.target === null) other = w.firstConflict(row, rowid, null)?.rowid ?? null;
      else other = w.conflictOn(u.target, row, rowid, null);
      if (other === null) continue;
      if (!u.update) return null;
      const ncols = table.columns.length;
      const old = w.readRow(other)!;
      const { sets, where, oldBase, oldRowid } = u.update;
      for (let i = 0; i < ncols; i++) {
        r[oldBase + i] = old[i];
        r[base + i] = row[i];
      }
      r[oldRowid] = other;
      r[rowidReg] = rowid;
      if (where && !truthy(where(r))) return null;
      const next = old.slice();
      const real: boolean[] = new Array(ncols).fill(false);
      for (const sc of sets) {
        next[sc.col] = sc.c.fn(r);
        real[sc.col] = sc.c.type === 'real';
      }
      let newRowid: number | bigint = other;
      if (table.rowidAlias >= 0) {
        if (next[table.rowidAlias] === null) throw new SmaltError('SMALT_MISMATCH', 'datatype mismatch');
        newRowid = this.toRowid(next[table.rowidAlias], table);
        next[table.rowidAlias] = newRowid;
      }
      r[rowidReg] = newRowid;
      if (this.graphRules.involved(table)) this.graphRules.prepare(table, next);
      this.validateRow(table, next, real, checks, r, base, 'ABORT', defaults);
      w.resolveConflicts(next, newRowid, other, 'ABORT');
      w.updateRow(old, other, next, newRowid);
      if (this.fk.involved(table)) this.fk.afterUpdate(table, old, next);
      if (this.graphRules.involved(table)) this.graphRules.afterWrite(table, next, old);
      return { row: next, rowid: newRowid };
    }
    return undefined;
  }

  private compileUpdate(op: UpdateOp, fe: BoundWrite, table: TableSchema, planner: Planner): { exec: (r: SqlValue[], out?: SqlValue[][]) => RunResult; returning?: { columns: string[]; types: StaticType[] } } {
    const { root, colRegs, rowidReg, sets, defaults, base, checkRowid, checks, ret } = this.updateParts(op, fe, table, planner);
    // The statement's OR action; without one, each constraint's ON CONFLICT action applies.
    const mode = conflictMode(op.onConflict);
    const ncols = table.columns.length;
    const withFrom = op.from;

    const exec = (r: SqlValue[], out?: SqlValue[][]): RunResult => {
      // Two passes, like SQLite: collect target rowids first (Halloween-safe), then update them in
      // ascending rowid order, computing new values from each row's *current* contents. With FROM,
      // values are computed during the join (from the first matching FROM row, as SQLite does).
      const rowids: (number | bigint)[] = [];
      const fromValues = new Map<number | bigint, SqlValue[]>();
      try {
        root.open(r);
        while (root.next()) {
          const id = r[rowidReg] as number | bigint;
          if (withFrom) {
            if (fromValues.has(id)) continue;
            fromValues.set(id, sets.map((s) => s.c.fn(r)));
          }
          rowids.push(id);
        }
      } finally {
        root.close();
      }
      rowids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const writer = this.writerFor(table);
      let changes = 0;
      for (const rowid of rowids) {
        const old = writer.readRow(rowid);
        if (old === null) continue; // removed by an earlier REPLACE in this statement
        for (let i = 0; i < ncols; i++) r[colRegs[i]] = old[i];
        r[rowidReg] = rowid;
        const next = old.slice();
        const real: boolean[] = new Array(ncols).fill(false);
        let newRowidV: SqlValue = rowid;
        const pre = withFrom ? fromValues.get(rowid)! : null;
        sets.forEach((s, k) => {
          const v = pre ? pre[k] : s.c.fn(r);
          if (s.col === -2) newRowidV = v;
          else {
            next[s.col] = v;
            real[s.col] = s.c.type === 'real';
            if (s.col === table.rowidAlias) newRowidV = v;
          }
        });
        // Like SQLite: an UPDATE cannot set the rowid (or INTEGER PRIMARY KEY) to NULL.
        if (newRowidV === null) throw new SmaltError('SMALT_MISMATCH', 'datatype mismatch');
        const newRowid = this.toRowid(newRowidV, table);
        if (table.rowidAlias >= 0) next[table.rowidAlias] = newRowid;
        r[checkRowid] = newRowid;
        if (this.graphRules.involved(table)) this.graphRules.prepare(table, next);
        if (!this.validateRow(table, next, real, checks, r, base, mode, defaults)) continue;
        if (!writer.resolveConflicts(next, newRowid, rowid, mode)) continue;
        writer.updateRow(old, rowid, next, newRowid);
        if (this.fk.involved(table)) this.fk.afterUpdate(table, old, next);
        if (this.graphRules.involved(table)) this.graphRules.afterWrite(table, next, old);
        changes++;
        if (ret && out) {
          for (let i = 0; i < ncols; i++) r[base + i] = next[i];
          r[checkRowid] = newRowid;
          out.push(ret.fns.map((f) => f(r)));
        }
      }
      this.lastChanges = changes;
      this.total += changes;
      return { changes, lastInsertRowid: this.lastRowid };
    };
    return { exec, returning: ret && { columns: ret.columns, types: ret.types } };
  }

  private compileDelete(op: DeleteOp, fe: BoundWrite, table: TableSchema, planner: Planner): { exec: (r: SqlValue[], out?: SqlValue[][]) => RunResult; returning?: { columns: string[]; types: StaticType[] } } {
    const { root, rowidReg, oldBase, oldRowid, ret } = this.deleteParts(op, fe, planner);
    // Deleting every row without RETURNING truncates, unless foreign keys need to see every row.
    const truncate = !op.returning && wholeTable(op.input);
    const ncols = table.columns.length;
    const exec = (r: SqlValue[], out?: SqlValue[][]): RunResult => {
      if (truncate && !this.fk.involved(table) && !this.graphRules.involved(table) && !table.history) {
        this.touchTable(table);
        const n = table.columnar ? this.rewriteColumnar(table, false) : new TableWriter(table, this.pager, (root) => this.tree(root)).truncate();
        this.lastChanges = n;
        this.total += n;
        return { changes: n, lastInsertRowid: this.lastRowid };
      }
      const pending: (number | bigint)[] = [];
      try {
        root.open(r);
        while (root.next()) pending.push(r[rowidReg] as number | bigint);
      } finally {
        root.close();
      }
      const writer = this.writerFor(table);
      let changes = 0;
      for (const rowid of pending) {
        const row = writer.readRow(rowid);
        if (row === null || !writer.deleteRow(rowid, row)) continue;
        changes++;
        if (ret && out) {
          for (let i = 0; i < ncols; i++) r[oldBase + i] = row[i];
          r[oldRowid] = rowid;
          out.push(ret.fns.map((f) => f(r)));
        }
      }
      this.lastChanges = changes;
      this.total += changes;
      return { changes, lastInsertRowid: this.lastRowid };
    };
    return { exec, returning: ret && { columns: ret.columns, types: ret.types } };
  }

  /**
   * UPDATE's target rows (the target joined with the FROM sources, with its WHERE, reading the rowid), its SET values,
   * then what belongs to the table (defaults and CHECK over the new row's registers) and RETURNING, planned
   * through the plan layer (step 8b).
   */
  private updateParts(op: UpdateOp, fe: BoundWrite, table: TableSchema, planner: Planner): UpdateParts {
    type Target = Pick<UpdateParts, 'root' | 'colRegs' | 'rowidReg' | 'sets'>;
    type Returning = (base: number, checkRowid: number) => UpdateParts['ret'];
    const finish = (t: Target, returning: Returning): UpdateParts => {
      const defaults: (Fn | null)[] = this.compileDefaults(table, planner).map((c) => c?.fn ?? null);
      const base = planner.regs.alloc(table.columns.length);
      const checkRowid = planner.regs.alloc();
      const checks = this.compileChecks(table, base, checkRowid, planner);
      return { ...t, defaults, base, checkRowid, checks, ret: returning(base, checkRowid) };
    };
    const physical = (): UpdateParts | null => {
      const p = planner.planUpdate(op);
      if (!p) return null;
      // The writer's rowid assignment is column -2.
      const sets = p.sets.map((x) => ({ col: x.column < 0 ? -2 : x.column, c: x.c }));
      return finish({ root: p.root, colRegs: p.colRegs, rowidReg: p.rowidReg, sets }, (base, checkRowid) =>
        fe.returning && op.returning
          ? { columns: fe.returning.map((c) => c.name), types: fe.returning.map((c) => c.type), fns: planner.compileRowExprs(op.returning, table.columns.length, base, checkRowid) }
          : undefined,
      );
    };
    return this.planWrite(planner, physical);
  }

  /** A write's parts from the plan layer (ADR 0014), which plans every write. */
  private planWrite<T>(planner: Planner, physical: () => T | null): T {
    const p = physical();
    if (!p) throw new SmaltError('SMALT_INTERNAL', `the physical planner declined a write\n  in: ${planner.sqlText}`);
    return p;
  }

  /**
   * DELETE's target rows (the scan with its WHERE, reading the rowid) and its RETURNING over registers for the
   * deleted row, planned through the plan layer (step 8a).
   */
  private deleteParts(op: DeleteOp, fe: BoundWrite, planner: Planner): DeleteParts {
    const physical = (): DeleteParts | null => {
      const p = planner.planDelete(op);
      if (!p) return null;
      const ret = fe.returning && { columns: fe.returning.map((c) => c.name), types: fe.returning.map((c) => c.type), fns: p.returning! };
      return { root: p.root, rowidReg: p.rowidReg, oldBase: p.oldBase, oldRowid: p.oldRowid, ret };
    };
    return this.planWrite(planner, physical);
  }

  // ---------------------------------------------------------------- PRAGMA

  /**
   * Schema pragmas usable both as `PRAGMA name(arg)` and as table-valued functions
   * (`pragma_name(arg)`): column names and a row producer.
   */
  pragmaTable(name: string, arg: () => string | undefined): { columns: string[]; rows: () => SqlValue[][] } | undefined {
    const tableArg = (): TableSchema => {
      const n = arg();
      const t = n ? this.getTable(n) : undefined;
      if (!t) throw new SmaltError('SMALT_ERROR', `no such table: ${n}`);
      return t;
    };
    const ro = (columns: string[], rows: () => SqlValue[][]): { columns: string[]; rows: () => SqlValue[][] } => ({ columns, rows });
    /** An external table named by the argument (it has columns, but no indexes or foreign keys). */
    const externalArg = (): ExternalTableDef | undefined => {
      const n = arg();
      return n && !this.getTable(n) ? this.externals.get(n.toLowerCase()) : undefined;
    };
    switch (name) {
      case 'table_info':
      case 'table_xinfo': {
        // table_xinfo adds `hidden`: always 0 (normal column), as smaltdb has no hidden or generated columns.
        const xinfo = name === 'table_xinfo';
        return ro(['cid', 'name', 'type', 'notnull', 'dflt_value', 'pk', ...(xinfo ? ['hidden'] : [])], () => {
          const ext = externalArg();
          if (ext) return ext.columns.map((c, i) => [i, c.name, c.declType, 0, null, 0, ...(xinfo ? [0] : [])]);
          const t = tableArg();
          let pkn = 0;
          const pkOrder = new Map<number, number>();
          const pkIdx = t.indexes.find((i) => i.origin === 'pk');
          if (t.rowidAlias >= 0) pkOrder.set(t.rowidAlias, 1);
          else pkIdx?.columns.forEach((c) => pkOrder.set(c.column, ++pkn));
          return t.columns.map((c, i) => [
            i,
            c.name,
            c.declaredType,
            c.declaredNotNull ? 1 : 0,
            c.default ? c.default.text : null,
            pkOrder.get(i) ?? 0,
            ...(xinfo ? [0] : []),
          ]);
        });
      }
      case 'index_list':
        return ro(['seq', 'name', 'unique', 'origin', 'partial'], () => {
          if (externalArg()) return [];
          const t = tableArg();
          return t.indexes.map((idx, i) => [i, idx.name, idx.unique ? 1 : 0, idx.origin, idx.where ? 1 : 0]);
        });
      case 'index_info':
        return ro(['seqno', 'cid', 'name'], () => {
          const name = arg() ?? '';
          const idx = this.indexes.get(name.toLowerCase());
          if (!idx) return [];
          const t = this.tables.get(idx.table.toLowerCase())!;
          return idx.columns.map((c, i) => (c.column < 0 ? [i, -2, null] : [i, c.column, t.columns[c.column].name]));
        });
      case 'index_xinfo':
        return ro(['seqno', 'cid', 'name', 'desc', 'coll', 'key'], () => {
          const idx = this.indexes.get((arg() ?? '').toLowerCase());
          if (!idx) return [];
          const t = this.tables.get(idx.table.toLowerCase())!;
          const keys = idx.columns.map((c, i) => [i, c.column < 0 ? -2 : c.column, c.column < 0 ? null : t.columns[c.column].name, c.desc ? 1 : 0, ['BINARY', 'NOCASE', 'RTRIM'][c.collation], 1]);
          return [...keys, [idx.columns.length, -1, null, 0, 'BINARY', 0]];
        });
      case 'foreign_key_list':
        return ro(['id', 'seq', 'table', 'from', 'to', 'on_update', 'on_delete', 'match'], () => {
          if (externalArg()) return [];
          const t = tableArg();
          // SQLite lists the last-declared foreign key first.
          return t.foreignKeys
            .map((fk, id) => ({ fk, id: t.foreignKeys.length - 1 - id }))
            .reverse()
            .flatMap(({ fk, id }) => fk.columns.map((c, seq) => [id, seq, fk.table, t.columns[c].name, fk.refColumns?.[seq] ?? null, fk.onUpdate, fk.onDelete, 'NONE']));
        });
      default:
        return undefined;
    }
  }

  private compilePragma(stmt: Extract<BoundStatement, { kind: 'setting' }>, planner: Planner): Omit<Program, 'regCount'> {
    const arg = (): string | undefined => {
      if (!stmt.value) return undefined;
      const v = planner.compileAt([stmt.value], () => -1)[0].fn([]);
      return v === null ? undefined : String(v);
    };
    /** A boolean setting's value, SQLite's spellings: 1 / on / true / yes (anything else is off). */
    const pragmaBool = (): boolean => ['1', 'on', 'true', 'yes'].includes(arg()?.toLowerCase() ?? '');
    /** A setting change: runs `apply` when executed, returns no rows. */
    const setter = (apply: () => void): Omit<Program, 'regCount'> => ({
      readonly: true,
      columns: [],
      columnTypes: [],
      exec: () => {
        apply();
        return { changes: 0, lastInsertRowid: this.lastRowid };
      },
    });
    const tableArg = (): TableSchema => {
      const name = arg();
      const t = name ? this.getTable(name) : undefined;
      if (!t) throw new SmaltError('SMALT_ERROR', `no such table: ${name}`);
      return t;
    };
    const ro = (columns: string[], rows: () => SqlValue[][]): Omit<Program, 'regCount'> => ({
      readonly: true,
      columns,
      columnTypes: columns.map(() => 'any' as StaticType),
      rows,
    });
    switch (stmt.name) {
      case 'table_info':
      case 'table_xinfo':
      case 'index_list':
      case 'index_info':
      case 'index_xinfo':
      case 'foreign_key_list': {
        const name = stmt.name;
        const p = this.pragmaTable(name, () => arg());
        return ro(p!.columns, p!.rows);
      }
      case 'foreign_keys': {
        if (stmt.value) {
          const on = pragmaBool();
          return setter(() => {
            // Like SQLite, the setting cannot change inside a transaction.
            if (this.autocommit && on !== this.fk.enabled) {
              this.fk.enabled = on;
              this.schemaVersion++; // re-plan statements compiled under the other setting
            }
          });
        }
        return ro(['foreign_keys'], () => [[this.fk.enabled ? 1 : 0]]);
      }
      case 'work_mem': {
        if (stmt.value) {
          const v = Number(arg());
          if (!Number.isInteger(v) || v < 0) throw new SmaltError('SMALT_ERROR', 'work_mem must be a non-negative number of bytes');
          return setter(() => void (this.spill.workMem = v));
        }
        return ro(['work_mem'], () => [[this.spill.workMem]]);
      }
      case 'matview_rewrite': {
        if (stmt.value) {
          const on = pragmaBool();
          return setter(() => this.setMatviewRewrite(on));
        }
        return ro(['matview_rewrite'], () => [[this.matviewRewriteOn ? 1 : 0]]);
      }
      case 'parallel_aggregates': {
        if (stmt.value) {
          const on = pragmaBool();
          return setter(() => void (this.parallelAggregates = on));
        }
        return ro(['parallel_aggregates'], () => [[this.parallelAggregates ? 1 : 0]]);
      }
      case 'spill_bytes':
        // Bytes written to the scratch file since the database was opened.
        return ro(['spill_bytes'], () => [[this.spill.bytesWritten]]);
      case 'page_size':
        return ro(['page_size'], () => [[this.pager.pageSize]]);
      case 'page_count':
        return ro(['page_count'], () => [[this.pager.pageCount]]);
      case 'freelist_count':
        return ro(['freelist_count'], () => [[this.pager.freelistCount]]);
      case 'schema_version':
        return ro(['schema_version'], () => [[this.pager.schemaCookie]]);
      case 'integrity_check':
        return ro(['integrity_check'], () => {
          const errors: string[] = [];
          const check = (root: number, what: string): number => {
            try {
              const pages = this.freshTree(root).checkIntegrity().pages;
              // Memory-store trees are checked, but their pages are not the file's.
              return root >= MEM_BASE ? 0 : pages;
            } catch (e) {
              errors.push(`${what}: ${(e as Error).message}`);
              return 0;
            }
          };
          let pages = 1 + check(this.pager.catalogRoot, 'smalt_schema') + check(this.pager.definitionRoot, 'smalt_definition');
          // Main tables shadowed by a TEMP table of the same name still own their pages.
          for (const t of [...this.tables.values(), ...this.shadowedMain.values()]) {
            pages += check(t.rootPage, `table ${t.name}`);
            if (t.columnar) {
              pages += check(t.columnar.segRoot, `segments of ${t.name}`);
              pages += check(t.columnar.delRoot, `deletions of ${t.name}`);
            }
            const n = this.freshTree(t.rootPage).count();
            for (const i of t.indexes) {
              pages += check(i.rootPage, `index ${i.name}`);
              const m = this.freshTree(i.rootPage).count();
              if (m !== n && !i.where) errors.push(`index ${i.name} has ${m} entries, table ${t.name} has ${n} rows`);
            }
          }
          if (pages + this.pager.freelistCount !== this.pager.pageCount) {
            errors.push(`page accounting: ${pages} in use + ${this.pager.freelistCount} free != ${this.pager.pageCount} total`);
          }
          return errors.length ? errors.map((e) => [e]) : [['ok']];
        });
      case 'compact': {
        // Columnar table: rewrite its segments with every live row (delta included), dropping deletions.
        const name = arg();
        const t = name ? this.tables.get(name.toLowerCase()) : undefined;
        if (!t?.columnar) throw new SmaltError('SMALT_ERROR', `PRAGMA compact needs a columnar table${name ? `, not ${name}` : ''}`);
        return { readonly: false, columns: [], columnTypes: [], exec: () => (this.rewriteColumnar(t, true), { changes: 0, lastInsertRowid: this.lastRowid }) };
      }
      case 'journal_mode':
        return ro(['journal_mode'], () => [[this.pager.walStats ? 'wal' : 'off']]);
      case 'wal_checkpoint':
        return {
          readonly: true,
          columns: ['busy', 'log', 'checkpointed'],
          columnTypes: ['int', 'int', 'int'],
          rows: () => {
            if (!this.autocommit) return [[1, -1, -1]];
            const frames = Math.round(this.pager.walSize / (this.pager.pageSize + 24));
            this.pager.checkpoint();
            return [[0, frames, frames]];
          },
        };
      default:
        throw new SmaltError('SMALT_UNSUPPORTED', `PRAGMA ${stmt.name} is not supported yet`);
    }
  }
}

/**
 * Order of packed keys (key i = keys[offs[i] .. offs[i + 1])). Radix-sorts by each key's first 4
 * bytes, then fixes runs that share the 4-byte prefix with a byte comparison (entries arrive in
 * rowid order, so runs are often sorted already).
 */
function sortPackedKeys(keys: Uint8Array, offs: Int32Array, count: number): Int32Array {
  const order = new Int32Array(count);
  const cmp = (x: number, y: number): number => compareRanges(keys, offs[x], offs[x + 1] - offs[x], keys, offs[y], offs[y + 1] - offs[y]);
  const prefix = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const o = offs[i];
    const n = offs[i + 1] - o;
    prefix[i] = ((n > 0 ? keys[o] << 24 : 0) | (n > 1 ? keys[o + 1] << 16 : 0) | (n > 2 ? keys[o + 2] << 8 : 0) | (n > 3 ? keys[o + 3] : 0)) >>> 0;
  }
  // Stable LSD radix sort on the prefix, one byte per pass (ties keep insertion order).
  let src = order;
  for (let i = 0; i < count; i++) src[i] = i;
  let dst = new Int32Array(count);
  const counts = new Int32Array(256);
  for (let shift = 0; shift < 32; shift += 8) {
    counts.fill(0);
    for (let i = 0; i < count; i++) counts[(prefix[i] >>> shift) & 255]++;
    if (counts[(prefix[0] >>> shift) & 255] === count) continue; // all in one bucket
    let sum = 0;
    for (let k = 0; k < 256; k++) {
      const c = counts[k];
      counts[k] = sum;
      sum += c;
    }
    for (let i = 0; i < count; i++) {
      const e = src[i];
      dst[counts[(prefix[e] >>> shift) & 255]++] = e;
    }
    const t = src;
    src = dst;
    dst = t;
  }
  if (src !== order) order.set(src);
  // Runs with an equal prefix: check, and sort them by full key when needed.
  let a = 0;
  while (a < count) {
    let b = a + 1;
    while (b < count && prefix[order[b]] === prefix[order[a]]) b++;
    if (b - a > 1) {
      // Inline byte comparison of neighbours (entries usually arrive sorted within a run).
      let sorted = true;
      for (let i = a + 1; i < b && sorted; i++) {
        const x = order[i - 1];
        const y = order[i];
        let px = offs[x] + 4;
        let py = offs[y] + 4;
        const ex = offs[x + 1];
        const ey = offs[y + 1];
        while (px < ex && py < ey && keys[px] === keys[py]) {
          px++;
          py++;
        }
        if (px < ex && (py === ey || keys[px] > keys[py])) sorted = false;
      }
      if (!sorted) order.subarray(a, b).sort(cmp);
    }
    a = b;
  }
  return order;
}

function prefixHasNull(prefix: Uint8Array, cols: readonly KeyColumn[]): boolean {
  try {
    return decodeKey(prefix, cols).some((v) => v === null);
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ statements & cursors

/** A prepared statement. Recompiles automatically after schema changes. */
/**
 * A compiled statement: recompiled when the schema changes or the tables it costed change size a lot. {@link Statement}
 * holds SQL; {@link PlanStatement} a statement a language bound, given as plan data (`Database.preparePlan`).
 */
export abstract class PreparedStatement {
  private program: Program | null = null;
  private version = -1;

  constructor(readonly db: Database) {}

  /** The change counters (the file's, and the memory store's) the plan's row counts were last checked at. */
  private checkedAt = -1;
  private checkedMemAt = -1;

  /** The program for the current schema. */
  protected abstract compileProgram(): Program;

  /** Parameter values into the first registers of `p`, the program they are bound for. */
  protected abstract bindParams(params: BindParams | undefined, regs: SqlValue[], p: Program): void;

  /** @internal The program to run with these values: the statement's one, but for a language's statement that binds by its values. */
  progFor(_params: BindParams | undefined): Program {
    return this.prog();
  }

  /** Whether it reads memory-resident objects, for the current schema. */
  protected abstract readsMemoryObjects(): boolean;

  abstract get paramCount(): number;

  /** @internal */
  prog(): Program {
    if (this.program === null || this.version !== this.db.schemaVersion || this.statsDrifted(this.program)) {
      try {
        this.program = this.compileProgram();
      } catch (e) {
        // Planning read a table that is behind its graph's index (ADR 0042, section 2): once the tables are
        // written, it plans again.
        if (e !== PENDING_READ) throw e;
        this.db.settleNow();
        this.program = this.compileProgram();
      }
      this.version = this.db.schemaVersion;
      this.checkedAt = this.db.changeCount();
      this.checkedMemAt = this.db.memChangeCount();
    }
    return this.program;
  }

  /** Its program, if it has one that stands for the current schema and its tables' sizes: nothing is compiled. */
  protected progIfCurrent(): Program | null {
    const p = this.program;
    if (p === null || this.version !== this.db.schemaVersion) return null;
    if (this.statsDrifted(p)) {
      this.program = null;
      return null;
    }
    return p;
  }

  /**
   * After data changes (checked at most once per commit), re-plan if any table the plan costed has
   * grown or shrunk 4x or more: a plan made for an empty table should not survive it filling up.
   */
  private statsDrifted(p: Program): boolean {
    const cc = this.db.changeCount();
    const mc = this.db.memChangeCount();
    if ((cc === this.checkedAt && mc === this.checkedMemAt) || !p.rowAssumptions || p.rowAssumptions.size === 0) return false;
    this.checkedAt = cc;
    this.checkedMemAt = mc;
    for (const [root, assumed] of p.rowAssumptions) {
      const now = this.db.rowsNow(root);
      if (Math.max(now, 64) >= Math.max(assumed, 64) * 4 || Math.max(assumed, 64) >= Math.max(now, 64) * 4) return true;
    }
    return false;
  }

  get columns(): string[] {
    return this.prog().columns;
  }

  /**
   * External sources this statement reads (M8). Throws SMALT_ASYNC_REQUIRED when planning itself
   * needs external data (a `read_csv` call, whose columns come from the file).
   */
  get externalSources(): ExternalSource[] {
    return this.prog().externals ?? [];
  }

  /** Static result types ('int', 'real', 'text', ... or 'any' when unknown). */
  get columnTypes(): StaticType[] {
    return this.prog().columnTypes;
  }

  get readonly(): boolean {
    return this.prog().readonly;
  }

  /** The kind of statement it binds to (`query`, `write`, `transaction`, …). */
  get kind(): BoundStatement['kind'] | undefined {
    return this.prog().bound?.kind;
  }

  /** Reads a property graph's index in memory (ADR 0040): parallel readers hold none, so it runs on this engine. */
  get usesGraphIndex(): boolean {
    return this.prog().graphIndex === true;
  }

  /**
   * SMALT_GRAPH_INDEX_CHECK (tests): a query that read a graph index gives the same rows, in order, without it. Not an
   * EXPLAIN: its rows are the plan and what one run of it counted and took.
   */
  private checkGraphIndex(rows: SqlValue[][], params: BindParams | undefined): void {
    if (!this.db.graphChecks) return;
    const p = this.progFor(params);
    const ix = this.db.graphIndexState;
    if (!p.readonly || p.graphIndex !== true || ix.suspended || p.bound?.kind === 'explain') return;
    ix.suspended = true;
    const without: SqlValue[][] = [];
    try {
      const c = this.open(p, params);
      try {
        for (let row = c.next(); row !== null; row = c.next()) without.push(row);
      } finally {
        c.close();
      }
    } finally {
      ix.suspended = false;
    }
    if (!sameValue(rows, without)) throw new SmaltError('SMALT_CORRUPT', `a query gave ${rows.length} rows with a graph index and ${without.length} without it, or rows that differ`);
  }

  /** Reads TEMP tables or memory-resident views (parallel readers cannot see them). */
  get usesMemoryObjects(): boolean {
    // Memory objects come and go with DDL, which bumps the schema version.
    if (this.memoryUse?.version !== this.db.schemaVersion) this.memoryUse = { version: this.db.schemaVersion, value: this.readsMemoryObjects() };
    return this.memoryUse.value;
  }
  private memoryUse: { version: number; value: boolean } | null = null;

  private registers(p: Program, params: BindParams | undefined): SqlValue[] {
    const regs: SqlValue[] = new Array(p.regCount).fill(null);
    this.bindParams(params, regs, p);
    return regs;
  }

  /**
   * Runs `f`, a run of this statement, with the program it runs. Where the statement only reads, and a table it
   * reads is behind its graph's index (ADR 0042, section 2), it is stopped there: the tables are written, and it runs
   * again. It is remembered as one that reads the tables, which are then brought up to date before it runs.
   */
  private reading<T>(params: BindParams | undefined, f: (p: Program) => T): T {
    const db = this.db;
    const p = this.progFor(params);
    if (!db.behind || !p.readonly) return f(p);
    if (settlesFirst(p)) db.settleNow();
    try {
      // The tables may have been written since: the program is asked for again, as one compiled for them.
      return f(this.progFor(params));
    } catch (e) {
      if (e !== PENDING_READ) throw e;
      stoppedAt(p, PENDING_READ.search);
      db.settleNow();
      return f(this.progFor(params));
    }
  }

  /** Execute for side effects. */
  run(params?: BindParams): RunResult {
    return this.reading(params, (p) => this.runOnce(p, params));
  }

  private runOnce(p: Program, params?: BindParams): RunResult {
    const regs = this.registers(p, params);
    if (p.exec) return this.db.execute(p, () => p.exec!(regs));
    // A query run for side effects: drain it.
    this.db.execute(p, () => {
      if (p.rows) return p.rows(regs);
      const root = p.plan!.root;
      try {
        root.open(regs);
        while (root.next());
      } finally {
        root.close();
      }
      return null;
    });
    const graph = this.db.takeGraphWritten();
    return graph ? { changes: this.db.changes(), lastInsertRowid: this.db.lastInsertRowid(), graph } : { changes: 0, lastInsertRowid: this.db.lastInsertRowid() };
  }

  /** Execute and return every row as an array of values. */
  all(params?: BindParams): SqlValue[][] {
    return this.reading(params, (p) => {
      const c = this.open(p, params);
      try {
        const out: SqlValue[][] = [];
        for (let row = c.next(); row !== null; row = c.next()) out.push(row);
        this.checkGraphIndex(out, params);
        return out;
      } finally {
        c.close();
      }
    });
  }

  /**
   * Execute and return every row with the column names and types; a write also gives its `changes` and
   * `lastInsertRowid`.
   */
  result(params?: BindParams): QueryResult {
    return this.reading(params, (p) => {
      if (p.exec || p.rows) return this.made(p, params);
      const c = this.open(p, params);
      try {
        const rows: SqlValue[][] = [];
        for (let row = c.next(); row !== null; row = c.next()) rows.push(row);
        this.checkGraphIndex(rows, params);
        const run = c.run;
        return run === null ? { columns: c.columns, columnTypes: c.columnTypes, rows } : { columns: c.columns, columnTypes: c.columnTypes, rows, ...run };
      } finally {
        c.close();
      }
    });
  }

  /**
   * The result of a run of `p` whose rows are all made before the first is given (`exec`, `rows`: a write, a
   * setting, an EXPLAIN), as reading `open`'s cursor to its end gives it. No cursor is made for them. None of them
   * is a query whose rows are compared with what it gives without a graph index (`checkGraphIndex`): a write is not
   * read-only, and of those that are, only an EXPLAIN reads a graph, and its rows are its plan.
   */
  private made(p: Program, params: BindParams | undefined): QueryResult {
    const regs = this.registers(p, params);
    const form = (p.form ??= resultForm(p.columnTypes));
    if (p.exec) {
      const run = this.db.execute(p, () => p.exec!(regs));
      return p.readonly ? { columns: p.columns, columnTypes: p.columnTypes, rows: [] } : { columns: p.columns, columnTypes: p.columnTypes, rows: [], ...run };
    }
    const made = this.db.execute(p, () => p.rows!(regs));
    const graph = this.db.takeGraphWritten();
    // Its rows are the result's own, in the form of their columns, as a cursor gives them.
    const rows = form.plain ? made.slice() : made.map((row) => rowInForm(form, row.slice()));
    if (p.readonly) return { columns: p.columns, columnTypes: p.columnTypes, rows };
    // A write with RETURNING: its counts, as `run` would give them.
    const changes = this.db.changes();
    const lastInsertRowid = this.db.lastInsertRowid();
    return graph
      ? { columns: p.columns, columnTypes: p.columnTypes, rows, changes, lastInsertRowid, graph }
      : { columns: p.columns, columnTypes: p.columnTypes, rows, changes, lastInsertRowid };
  }

  /**
   * Execute and return a cursor over the result rows. Nothing is written while a cursor is open, so the tables are
   * brought up to date with the graph indexes before one that reads opens (ADR 0042, section 2): it is not stopped
   * at a table half way.
   */
  cursor(params?: BindParams): RowCursor {
    if (this.db.behind && this.progFor(params).readonly) this.db.settleNow();
    return this.open(this.progFor(params), params);
  }

  /** A cursor over the result rows of a run of `p`, for a caller that reads them all before it returns (`reading`). */
  private open(p: Program, params?: BindParams): RowCursor {
    const regs = this.registers(p, params);
    // How its rows are given, worked out once for the program (a cursor is made for every run).
    const form = (p.form ??= resultForm(p.columnTypes));
    if (p.exec) {
      const run = this.db.execute(p, () => p.exec!(regs));
      return new RowCursor(this.db, null, [], regs, p.columns, p.columnTypes, p.readonly ? null : run, form);
    }
    if (p.rows) {
      const rows = this.db.execute(p, () => p.rows!(regs));
      // A write with RETURNING: its counts, as `run` would give them.
      const graph = this.db.takeGraphWritten();
      const run = p.readonly ? null : { changes: this.db.changes(), lastInsertRowid: this.db.lastInsertRowid(), ...(graph ? { graph } : {}) };
      return new RowCursor(this.db, null, rows, regs, p.columns, p.columnTypes, run, form);
    }
    this.db.execute(p, () => undefined); // bump epoch
    return new RowCursor(this.db, p.plan!, null, regs, p.columns, p.columnTypes, null, form);
  }
}

/** The most variants kept for one statement (`LanguageStatement.variant`); the oldest goes first. */
const VARIANTS_PER_STATEMENT = 16;
/** The shapes kept for a database, as a multiple of its statement cache's size. */
const SHAPE_CACHE_FACTOR = 4;

/** A text statement's parameters may hold arrays and objects, for the parameters it reads as lists, structs or maps (`TextParams`). */
export interface Statement {
  run(params?: TextParams): RunResult;
  all(params?: TextParams): SqlValue[][];
  result(params?: TextParams): QueryResult;
  cursor(params?: TextParams): RowCursor;
}

/**
 * What a statement binds to for one variant of its values (`LanguageStatement.variant`): a program, compiled again as
 * any statement's is. It is bound with the values of the run at hand, which have its key: it keeps no values, so
 * what a caller does to them later is nothing to it.
 */
class Variant extends PreparedStatement {
  /** The values it is being bound with: set while `progWith` runs. */
  private values: BindParams | undefined;

  constructor(
    db: Database,
    private readonly of: Statement,
  ) {
    super(db);
  }

  /** Its program, bound with `params` where it has to be bound now. */
  progWith(params: BindParams | undefined): Program {
    this.values = params ?? [];
    try {
      return this.prog();
    } finally {
      this.values = undefined;
    }
  }

  /** Its program while that stands; null where it would have to be bound again, which takes values. */
  current(): Program | null {
    return this.progIfCurrent();
  }

  protected compileProgram(): Program {
    return this.db.compile(this.of.parsed, this.of.language, this.values);
  }

  // It is run by its statement, never by itself.
  protected bindParams(): void {}

  protected readsMemoryObjects(): boolean {
    return false;
  }

  get paramCount(): number {
    return this.of.parsed.paramCount;
  }
}

/** A statement given as text: SQL, or another registered language's (ADR 0042, section 4). */
export class Statement extends PreparedStatement {
  /** @internal The language it is written in. */
  readonly language: SmaltLanguage;
  /** What it bound to for each variant of its values (`LanguageStatement.variant`), by the variant's key. */
  private variants: Map<string | number, Variant> | null = null;
  /** The variant it ran last. */
  private lastVariant: Variant | null = null;

  constructor(
    db: Database,
    readonly parsed: LanguageStatement,
    readonly sql: string,
    language: SmaltLanguage,
    /** The statement kept for its shape (`LanguageStatement.shape`): it runs what that one bound to, with its own values. */
    private readonly like?: Statement,
  ) {
    super(db);
    this.language = language;
  }

  /** @internal Whether it runs what another statement of its shape bound to. */
  get runsKept(): boolean {
    return this.like !== undefined;
  }

  protected compileProgram(): Program {
    return this.db.compile(this.parsed, this.language);
  }

  /**
   * @internal What it says of itself (its columns, whether it writes): what the variant it ran last says, while that
   * one stands, and otherwise what it binds to without values.
   */
  override prog(): Program {
    if (this.like !== undefined) return this.like.prog();
    return this.lastVariant?.current() ?? super.prog();
  }

  /** @internal */
  override progFor(params: BindParams | undefined): Program {
    if (this.like !== undefined) return this.like.progFor(params);
    const parsed = this.parsed;
    // One program, but for a statement whose language binds it by its values: one for each variant of them.
    if (parsed.variant === undefined) return super.prog();
    const key = parsed.variant(params);
    const variants = (this.variants ??= new Map());
    let v = variants.get(key);
    if (v === undefined) {
      v = new Variant(this.db, this);
      variants.set(key, v);
      if (variants.size > VARIANTS_PER_STATEMENT) variants.delete(variants.keys().next().value!);
    }
    this.lastVariant = v;
    return v.progWith(params);
  }

  protected bindParams(params: BindParams | undefined, regs: SqlValue[], p: Program): void {
    const parsed = this.parsed;
    const n = parsed.paramCount;
    bindParamValues(parsed, params, regs, p.nested ?? null);
    // The statement's language converts its parameters as it means them (ADR 0018: SQL binds NaN as NULL).
    const convert = this.language.parameter;
    if (convert) for (let i = 0; i < n; i++) regs[i] = convert(regs[i]!);
    // The values its language took out of it follow its parameters.
    const values = parsed.shape?.values;
    if (values !== undefined) for (let i = 0; i < values.length; i++) regs[n + i] = values[i]!;
  }

  protected readsMemoryObjects(): boolean {
    try {
      return this.prog().memory === true;
    } catch {
      return this.db.bindsMemoryObjects(this.parsed);
    }
  }

  get paramCount(): number {
    return this.parsed.paramCount;
  }
}

/**
 * A plan statement's parameters: an array, whose values for the parameters the plan reads as a list, struct or map
 * are JS arrays, objects or `Map`s (`PlanParams`).
 */
export interface PlanStatement {
  run(params?: BindParams | PlanParams): RunResult;
  all(params?: BindParams | PlanParams): SqlValue[][];
  result(params?: BindParams | PlanParams): QueryResult;
  cursor(params?: BindParams | PlanParams): RowCursor;
}

/** A statement given as plan data (`Database.preparePlan`): parameters are positional. */
export class PlanStatement extends PreparedStatement {
  /** The parameters the plan reads as a list, struct or map, by index (`nestedParams`); null when it reads none as one. */
  private readonly nestedParams: readonly (NestedTypeName | undefined)[] | null;

  /** @internal */
  constructor(
    db: Database,
    /** The statement, validated and in the engine's terms. */
    readonly bound: BoundStatement,
    readonly paramCount: number,
  ) {
    super(db);
    this.nestedParams = nestedParams(bound, paramCount);
  }

  protected compileProgram(): Program {
    return this.db.compileBound(this.bound, this.paramCount, '');
  }

  protected bindParams(params: BindParams | undefined, regs: SqlValue[]): void {
    const n = this.paramCount;
    if (params !== undefined && !Array.isArray(params)) throw new SmaltError('SMALT_RANGE', "a plan's parameters are positional: bind them with an array");
    const values = (params ?? []) as readonly (SqlValue | boolean | undefined)[];
    if (values.length !== n) throw new SmaltError('SMALT_RANGE', `statement expects ${n} parameter(s), got ${values.length}`);
    const nested = this.nestedParams;
    if (nested === null) {
      for (let i = 0; i < n; i++) regs[i] = normalizeParam(values[i], i + 1);
      return;
    }
    for (let i = 0; i < n; i++) {
      const t = nested[i];
      regs[i] = t === undefined ? normalizeParam(values[i], i + 1) : nestedParam(t, values[i], i + 1);
    }
  }

  /** @internal The statement's parameters as it binds them, in `regs[0..paramCount)`: for a morsel task's values. */
  bindInto(params: BindParams | undefined, regs: SqlValue[]): void {
    this.bindParams(params, regs);
  }

  protected readsMemoryObjects(): boolean {
    return this.db.planUsesMemoryObjects(this.bound);
  }
}

/**
 * The value bound to a parameter a plan reads as the list, struct or map type `t` (ADR 0020, "Parameters"): NULL, or
 * a JS array or object as a column of `values` of that type takes one, as the bytes the type holds. Nothing else is
 * one: the plan reads the parameter as a `t`, so bytes that are no `t` would be read as one.
 */
function nestedParam(t: NestedTypeName, v: unknown, slot: number): SqlValue {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'object' || ArrayBuffer.isView(v) || v instanceof Date) {
    const what = typeof v === 'object' ? (v instanceof Date ? 'a Date' : 'a blob') : typeof v === 'string' ? JSON.stringify(v) : String(v);
    const takes = t.startsWith('list<') ? 'an array' : t.startsWith('map<') ? 'an object or a Map' : 'an object or an array';
    throw new SmaltError('SMALT_MISMATCH', `parameter ?${slot}: a ${t} is bound with ${takes}, not ${what}`);
  }
  try {
    return encodeNested(t, v, `parameter ?${slot}`);
  } catch (e) {
    if (e instanceof TypeError) throw new SmaltError('SMALT_MISMATCH', e.message);
    throw e;
  }
}

/** Write `params` for `parsed` into `regs[0..paramCount)` (positional, or by name). */
function bindParamValues(
  parsed: Pick<LanguageStatement, 'paramCount' | 'paramNames'>,
  params: BindParams | undefined,
  regs: SqlValue[],
  /** The parameters the statement reads as a list, struct or map, by index: each takes a JS array or object. */
  nested: readonly (NestedTypeName | undefined)[] | null = null,
): void {
  const n = parsed.paramCount;
  if (params === undefined) {
    if (n > 0) throw new SmaltError('SMALT_RANGE', `statement expects ${n} parameter(s)`);
    return;
  }
  if (Array.isArray(params)) {
    if (params.length !== n) throw new SmaltError('SMALT_RANGE', `statement expects ${n} parameter(s), got ${params.length}`);
    if (nested === null) {
      for (let i = 0; i < n; i++) regs[i] = normalizeParam(params[i], i + 1);
      return;
    }
    for (let i = 0; i < n; i++) {
      const t = nested[i];
      regs[i] = t === undefined ? normalizeParam(params[i], i + 1) : nestedParam(t, params[i], i + 1);
    }
    return;
  }
  const names = parsed.paramNames;
  // `?` and `?NNN` slots have no name to look up: an object cannot bind them.
  if (names.size !== n) throw new SmaltError('SMALT_RANGE', 'statement has positional parameters (? or ?NNN): bind them with an array, not an object');
  const named = params as Record<string, SqlValue>;
  for (const [name, slot] of names) {
    const bare = name.slice(1);
    const v = Object.prototype.hasOwnProperty.call(named, name) ? named[name] : named[bare];
    if (v === undefined) throw new SmaltError('SMALT_RANGE', `missing value for parameter ${name}`);
    const t = nested === null ? undefined : nested[slot - 1];
    regs[slot - 1] = t === undefined ? normalizeParam(v, name) : nestedParam(t, v, slot);
  }
}

const INT64_MIN = -(BigInt(2) ** BigInt(63));
const INT64_MAX = BigInt(2) ** BigInt(63) - BigInt(1);

/**
 * A bound value as stored: booleans 1/0, undefined NULL, bigints in 64-bit range. NaN stays NaN, a value of `real`
 * (ADR 0018); a language converts its own statements' parameters (`SmaltLanguage.parameter`).
 */
function normalizeParam(v: SqlValue | boolean | undefined, slot: number | string): SqlValue {
  if (typeof v === 'number') return v;
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  // A JS Date binds as a datetime: its ms as µs (ADR 0019).
  if (v instanceof Date) return datetimeFromDate(v);
  if (typeof v === 'bigint') {
    if (v < INT64_MIN || v > INT64_MAX) throw new SmaltError('SMALT_RANGE', `parameter ${typeof slot === 'number' ? '?' + slot : slot}: integer ${v} is out of range (INTEGER values are 64-bit signed)`);
    return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v;
  }
  if (v !== null && typeof v === 'object' && !(v instanceof Uint8Array)) {
    if (ArrayBuffer.isView(v)) return new Uint8Array((v as ArrayBufferView).buffer, (v as ArrayBufferView).byteOffset, (v as ArrayBufferView).byteLength);
    throw new SmaltError('SMALT_MISMATCH', 'unsupported parameter type');
  }
  return v as SqlValue;
}

/** Iterates result rows. Holds b-tree pins until exhausted or closed. */
export class RowCursor implements OpenCursor {
  private open = false;
  private done = false;
  private i = 0;
  /** @internal Its place among the database's open cursors (`OpenCursors`), -1 when it is not one. */
  place = -1;
  /** How a row's columns are given (`resultForm`). */
  private readonly form: ResultForm;

  constructor(
    readonly db: Database,
    readonly plan: QueryPlan | null,
    readonly fixedRows: SqlValue[][] | null,
    readonly regs: SqlValue[],
    readonly columns: string[],
    /** Each column's plan type ('any' where unknown). */
    readonly columnTypes: StaticType[] = columns.map(() => 'any'),
    /** A write's counts (null for a query). */
    readonly run: RunResult | null = null,
    /** @internal `resultForm(columnTypes)`, where the caller keeps it. */
    form?: ResultForm,
  ) {
    this.form = form ?? resultForm(columnTypes);
    if (plan) {
      try {
        plan.root.open(regs);
      } catch (e) {
        // Operators that work in open() (sorts, hash builds) may hold pages: release them.
        plan.root.close();
        throw e;
      }
      this.open = true;
      db.activeCursors.add(this);
    }
  }

  /** Next row as a fresh array, or null at the end. */
  next(): SqlValue[] | null {
    if (this.done) return null;
    if (this.fixedRows) {
      if (this.i < this.fixedRows.length) {
        const row = this.fixedRows[this.i++];
        return this.form.plain ? row : this.converted(row.slice());
      }
      this.done = true;
      return null;
    }
    if (!this.plan) {
      this.done = true;
      return null;
    }
    let ok: boolean;
    try {
      ok = this.plan.root.next();
    } catch (e) {
      this.close();
      throw e;
    }
    if (!ok) {
      this.close();
      return null;
    }
    const out = this.plan.outRegs;
    const r = this.regs;
    const row = new Array(out.length);
    for (let j = 0; j < out.length; j++) row[j] = r[out[j]];
    return this.form.plain ? row : this.converted(row);
  }

  /** `row` with its bool and temporal columns as results give them. */
  private converted(row: SqlValue[]): SqlValue[] {
    return rowInForm(this.form, row);
  }

  /**
   * Fill column arrays with up to `max` rows (columnar output for the worker wire format).
   * Returns the number of rows written (0 at the end).
   */
  nextBatch(max: number, cols: SqlValue[][]): number {
    let n = 0;
    if (this.fixedRows || !this.plan) {
      // The wire carries bool columns as numbers (0 / 1), as it does a plan's; the client gives them as booleans.
      const rows = this.fixedRows;
      while (!this.done && n < max) {
        if (!rows || this.i >= rows.length) {
          this.done = true;
          break;
        }
        const row = rows[this.i++];
        for (let j = 0; j < row.length; j++) cols[j].push(row[j]);
        n++;
      }
      return n;
    }
    if (this.done) return 0;
    const out = this.plan.outRegs;
    const r = this.regs;
    const root = this.plan.root;
    try {
      while (n < max) {
        if (!root.next()) {
          this.close();
          break;
        }
        for (let j = 0; j < out.length; j++) cols[j].push(r[out[j]]);
        n++;
      }
    } catch (e) {
      this.close();
      throw e;
    }
    return n;
  }

  close(): void {
    this.done = true;
    if (this.open) {
      this.open = false;
      this.plan!.root.close();
      this.db.activeCursors.delete(this);
    }
  }
}


/**
 * How a result's rows are given, from its columns' types. Columns typed `bool` (ADR 0018) or a temporal type (ADR
 * 0019): the first's 0 / 1 as `false` / `true`, the others' days or µs as text. The list and struct columns (ADR
 * 0020): as JS arrays and objects. The columns typed `any`: a typed value in one (ADR 0039) as its JavaScript value.
 * `plain`: no column is any of those, so a row is given as it is.
 */
interface ResultForm {
  readonly bools: readonly number[];
  readonly temporals: readonly [number, TemporalType][];
  readonly nested: readonly [number, NestedTypeName][];
  readonly anys: readonly number[];
  readonly plain: boolean;
}

/** `row` with its columns as a result of form `f` gives them: changed in place. */
function rowInForm(f: ResultForm, row: SqlValue[]): SqlValue[] {
  if (f.bools.length) asBooleans(row, f.bools);
  for (const [c, t] of f.temporals) row[c] = temporalText(t, row[c]);
  for (const [c, t] of f.nested) row[c] = nestedResult(t, row[c]) as SqlValue;
  for (const c of f.anys) row[c] = anyResult(row[c]) as SqlValue;
  return row;
}

function resultForm(types: readonly StaticType[]): ResultForm {
  const bools = boolColumns(types);
  const temporals = temporalColumns(types);
  const nested: [number, NestedTypeName][] = [];
  const anys: number[] = [];
  for (let i = 0; i < types.length; i++) {
    const t = types[i];
    if (isNestedType(t)) nested.push([i, t]);
    if (t === 'any') anys.push(i);
  }
  return { bools, temporals, nested, anys, plain: bools.length === 0 && temporals.length === 0 && nested.length === 0 && anys.length === 0 };
}

/** What the list of open cursors holds: a cursor, or a hold on writes (`Database.holdReads`). */
interface OpenCursor {
  /** Its place in the list, -1 when it is not in it. */
  place: number;
  close(): void;
}

/**
 * The cursors that are open, each holding its place in the list: adding and removing one are an array's push and
 * pop. (A `Set`'s add and delete were a tenth of a small query's time.)
 */
class OpenCursors {
  private readonly list: OpenCursor[] = [];

  get size(): number {
    return this.list.length;
  }

  add(c: OpenCursor): void {
    if (c.place >= 0) return;
    c.place = this.list.length;
    this.list.push(c);
  }

  delete(c: OpenCursor): void {
    const at = c.place;
    if (at < 0) return;
    const last = this.list.pop()!;
    if (last !== c) {
      this.list[at] = last;
      last.place = at;
    }
    c.place = -1;
  }

  /** The open cursors, as a list of its own (closing one removes it). */
  all(): OpenCursor[] {
    return this.list.slice();
  }
}

/** `r` with its temporal columns in `form` (text when left out). */
function inForm(r: QueryResult, form: TemporalForm | undefined): QueryResult {
  if (form && form !== 'text' && r.columnTypes) rowsInForm(r.rows, r.columnTypes, form);
  return r;
}

/** The indexes and types of the temporal columns (ADR 0019). */
function temporalColumns(types: readonly StaticType[]): [number, TemporalType][] {
  const out: [number, TemporalType][] = [];
  for (let i = 0; i < types.length; i++) {
    const t = types[i];
    if (isTemporal(t)) out.push([i, t]);
  }
  return out;
}

/** The indexes of the columns typed `bool`. */
function boolColumns(types: readonly StaticType[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < types.length; i++) if (types[i] === 'bool') out.push(i);
  return out;
}

/** `row` with its `bool` columns' 0 / 1 given as `false` / `true` (ADR 0018); NULL stays NULL. */
function asBooleans(row: SqlValue[], cols: readonly number[]): SqlValue[] {
  for (const c of cols) {
    const v = row[c];
    if (v !== null) (row as unknown[])[c] = v !== 0 && v !== 0n;
  }
  return row;
}

/** A value can be stored in a column of this type without conversion (materialized views keep query results exact). */
function fitsStorage(v: SqlValue, t: string): boolean {
  if (v === null) return true;
  switch (t) {
    case 'INTEGER':
      return typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
    case 'BOOLEAN':
      return v === 0 || v === 1;
    case 'DATE':
    case 'DATETIME':
    case 'DURATION':
      return typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
    case 'TIME':
      return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 86_400_000_000;
    case 'REAL':
      return typeof v === 'number';
    case 'TEXT':
      return typeof v === 'string';
    case 'BLOB':
    case 'LIST':
    case 'STRUCT':
    case 'MAP':
      return v instanceof Uint8Array;
    default:
      return true;
  }
}

function describeValue(v: SqlValue): string {
  if (typeof v === 'string') return 'TEXT';
  if (v instanceof Uint8Array) return 'BLOB';
  return typeof v === 'number' && !Number.isInteger(v) ? 'REAL' : 'INTEGER';
}

/** Runtime state of a memory-resident materialized view. */
interface MemView {
  root: number;
  /** Index name (lower case) -> root. */
  indexRoots: Map<string, number>;
  populated: boolean;
  refreshedAt: string | null;
  fresh: boolean;
}

/** Memory-object state at a transaction / savepoint / statement boundary. */
interface MemSnapshot {
  temps: [string, TableSchema, IndexSchema[]][];
  views: [string, MemView][];
}

/** Snapshot of no memory objects (shared: restoring it creates fresh maps). */
const EMPTY_MEM_SNAPSHOT: MemSnapshot = { temps: [], views: [] };

/** A query analyzed for morsel execution, with its compiled merge statement (per schema version). */
interface MorselEntry {
  version: number;
  /** How the query's parameters are bound: positionally, or (a language's text) by name. */
  parsed: Pick<LanguageStatement, 'paramCount' | 'paramNames'>;
  /** The query's plan and result columns. */
  plan: PlanOp;
  columns: ResultColumnInfo[];
  q: PlanMorsels;
  /** The partial plan as readers receive it, and the key they cache its program by. */
  partial: EncodedPlan;
  key: string;
  merge?: Program;
}

/** See `Database.insertParts`. */
interface InsertParts {
  defaults: (Fn | null)[];
  defaultReal: boolean[];
  base: number;
  rowidReg: number;
  checks: { fn: Fn; name: string }[];
  ret: { columns: string[]; types: StaticType[]; fns: Fn[] } | undefined;
  upserts: Upsert[];
  rows: { kind: 'default' } | { kind: 'values'; rows: Compiled[][] } | { kind: 'select'; plan: QueryPlan };
}

/** See `Database.updateParts`. */
interface UpdateParts {
  root: Operator;
  colRegs: number[];
  rowidReg: number;
  sets: { col: number; c: Compiled }[];
  defaults: (Fn | null)[];
  base: number;
  checkRowid: number;
  checks: { fn: Fn; name: string }[];
  ret: { columns: string[]; types: StaticType[]; fns: Fn[] } | undefined;
}

/** See `Database.deleteParts`. */
interface DeleteParts {
  root: Operator;
  rowidReg: number;
  oldBase: number;
  oldRowid: number;
  ret: { columns: string[]; types: StaticType[]; fns: Fn[] } | undefined;
}

/** Collation names by `Collation` (materialized-view matching reads a view's columns as plan columns). */
const MATVIEW_COLLATIONS: readonly CollationName[] = ['binary', 'nocase', 'rtrim'];

type AppendOp = Extract<PlanOp, { op: 'append' }>;
type UpdateOp = Extract<PlanOp, { op: 'update' }>;
type DeleteOp = Extract<PlanOp, { op: 'delete' }>;

/** A plan's conflict action as the writer's mode (undefined: each constraint's own). */
function conflictMode(a: ConflictAction | undefined): ConflictMode | undefined {
  return a === undefined ? undefined : (a.toUpperCase() as ConflictMode);
}

/** Whether `plan` (or a subquery or nested plan in it) scans table `name`. */
function scansTable(plan: unknown, name: string): boolean {
  const lower = name.toLowerCase();
  const seen = (x: unknown): boolean => {
    if (Array.isArray(x)) return x.some(seen);
    if (!x || typeof x !== 'object' || x instanceof Uint8Array) return false;
    const o = x as Record<string, unknown>;
    if (o.op === 'scan' && typeof o.table === 'string' && o.table.toLowerCase() === lower) return true;
    return Object.values(o).some(seen);
  };
  return seen(plan);
}

/** Whether a delete's input is every row of its table (a scan, under projections only). */
function wholeTable(op: PlanOp): boolean {
  return op.op === 'scan' || (op.op === 'project' && wholeTable(op.input));
}

/** A system table's creation as the schema operation the engine runs: its definition, in code, with no source text. */
/** A transaction statement's author and message, checked: null when it gives neither. */
function commitInfoOf(stmt: { author?: unknown; message?: unknown }): { author?: string; message?: string } | null {
  for (const k of ['author', 'message'] as const) {
    if (stmt[k] !== undefined && typeof stmt[k] !== 'string') throw new SmaltError('SMALT_PLAN', `a transaction's ${k} must be text`);
  }
  if (stmt.author === undefined && stmt.message === undefined) return null;
  return { ...(stmt.author !== undefined ? { author: stmt.author as string } : {}), ...(stmt.message !== undefined ? { message: stmt.message as string } : {}) };
}

function systemTableOp(name: SystemTableName): Extract<SchemaOp, { op: 'createTable' }> {
  return { op: 'createTable', table: SYSTEM_TABLES[name], temp: false, ifNotExists: false };
}

/** The text of a materialized view's storage table: the engine's description of its layout, in no language. */
function layoutText(def: TableDef): string {
  return describeDefinition({ kind: 'table', table: def, described: true });
}

/** A definition's language, or that it has no source text (ADR 0016 section 6). */
function sourceFields(source: Source | undefined): { language?: string; described?: true } {
  return source ? { language: source.language } : { described: true };
}

/** Records on `table` its source's language (SQL is the default), or that it has none. */
function sourceOf(table: TableSchema, source: Source | undefined): void {
  if (!source) table.described = true;
  else if (source.language !== 'sql') table.language = source.language;
}

/** The editor of an object defined without source text: it has none to edit (alterTable describes it again). */
const UNCHANGED_TEXT: SourceEditor = {
  renameTable: (text) => text,
  renameColumn: (text) => text,
  renameColumnInExpr: (text) => text,
  addColumn: (text) => text,
  dropColumn: (text) => text,
  externalTable: () => '',
};

/** What an ALTER TABLE changes: definitions by catalog key (null: removed), and catalog rows. */
interface AlterChange {
  defs: Map<string, StoredDef | null>;
  rows: (row: { type: string; name: string; tbl_name: string; rootpage: number; sql: string | null }) => { name?: string; tbl_name?: string; sql?: string | null } | null;
}

type TableDefOf = Extract<StoredDef, { kind: 'table' }>;

/** Whether a row expression (column `i` is `#0.i`) reads column `ci`. */
function readsColumn(e: PlanExpr, ci: number): boolean {
  let found = false;
  forEachCol(e, (c) => {
    if (c.input === 0 && c.depth === 0 && c.index === ci) found = true;
  });
  return found;
}

/** `e` with its row's columns renumbered by `m` (expressions over a table's row: CHECK, index keys and WHERE). */
function remapExpr<E extends ExprDef>(e: E, m: (i: number) => number): E {
  if (!e.expr) return e;
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (!x || typeof x !== 'object' || x instanceof Uint8Array) return x;
    const o = x as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k in o) out[k] = walk(o[k]);
    if (o.k === 'col' && o.input === 0 && o.depth === 0) out.index = m(o.index as number);
    return out;
  };
  return { ...e, expr: decodeData(walk(encodeData(e.expr))) as PlanExpr };
}

function withText<E extends ExprDef>(e: E, text: string): E {
  return text === e.text ? e : { ...e, text };
}

/** An index's definition with its table's columns renumbered by `m`. */
function remapIndexDef(name: string, m: (i: number) => number, defs: Map<string, StoredDef>, change: AlterChange): void {
  const key = name.toLowerCase();
  const d = defs.get(key);
  if (d?.kind !== 'index') return;
  const i = d.index;
  change.defs.set(key, { ...d, index: { ...i, columns: i.columns.map((c) => ({ ...c, column: c.column < 0 ? c.column : m(c.column), ...(c.expr ? { expr: remapExpr(c.expr, m) } : {}) })), ...(i.where ? { where: remapExpr(i.where, m) } : {}) } });
}

/** A plan statement's plans in the layering the physical planner reads (exec/plan-normalize.ts). */
function normalizeBound(b: BoundStatement, types?: NormalizeCatalog): BoundStatement {
  switch (b.kind) {
    case 'query':
      return { ...b, plan: normalizePlan(b.plan, types) };
    case 'explain':
      return { ...b, query: { ...b.query, plan: normalizePlan(b.query.plan, types) } };
    case 'write':
      // A plan that writes a graph is run in stages, each normalized when it is compiled (exec/graph-write.ts).
      return writesGraph(b.plan) ? b : { ...b, plan: normalizeWrite(b.plan, types) };
    default:
      return b;
  }
}

/** The materialized view a `REFRESH … IF CHANGED` statement refreshes, or null for any other statement. */
function refreshIfChanged(st: PreparedStatement): string | null {
  let b: BoundStatement | undefined;
  try {
    b = st.prog().bound;
  } catch {
    return null; // not a refresh: running it reports the error
  }
  return b?.kind === 'maintenance' && b.action === 'refresh' && b.ifChanged ? b.view : null;
}

/**
 * Which operations normalizePlan rewrites into others: always (true), never (false), or when a test of the operation
 * holds. Keyed by every operation, so a new one fails to compile until it is listed (ADR 0033 step 0).
 */
const REWRITES: { readonly [K in PlanOp['op']]: boolean | ((o: Record<string, unknown>) => boolean) } = {
  scan: (o) => o.asOf !== undefined,
  relationships: (o) => o.asOf !== undefined,
  source: false,
  iterate: false,
  working: false,
  values: false,
  project: false,
  filter: false,
  sort: false,
  limit: (o) => !!o.fromEnd,
  distinct: (o) => o.on !== undefined || o.keep !== undefined,
  aggregate: false,
  window: false,
  setop: false,
  join: (o) => o.kind === 'asof',
  sample: true,
  pivot: true,
  unpivot: true,
  explode: true,
  paths: true,
  append: false,
  update: false,
  delete: false,
  graphCreate: false,
  graphSet: false,
  graphDelete: false,
  graphMerge: false,
  // In a plan that writes no graph: dropped.
  eager: true,
};

/** Whether `v` (a plan, or any part of one) holds an operation that normalizePlan rewrites into others. */
function needsRewrite(v: unknown): boolean {
  if (v === null || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.some(needsRewrite);
  const o = v as Record<string, unknown>;
  const rule = typeof o.op === 'string' && Object.hasOwn(REWRITES, o.op) ? REWRITES[o.op as PlanOp['op']] : false;
  if (rule === true || (typeof rule === 'function' && rule(o))) return true;
  for (const k in o) if (needsRewrite(o[k])) return true;
  return false;
}

/** A view's stored definition. */
function viewDef(v: ViewSchema): StoredDef {
  return { kind: 'view', language: v.source.language, ...(v.columns ? { columns: v.columns } : {}), ...(v.interface ? { interface: v.interface } : v.pending ? { pending: true } : {}) };
}

/** A stored view's interface fields, as `ViewSchema` keeps them. */
function viewInterfaceFields(def: { readonly interface?: readonly ViewInterfaceColumn[]; readonly pending?: true }): Pick<ViewSchema, 'interface' | 'pending'> {
  return def.interface ? { interface: def.interface.map((c) => ({ ...c })) } : def.pending ? { pending: true } : {};
}

/**
 * A view's bound query read as its interface says (ADR 0027): only the interface's columns (a view over `*` keeps the
 * ones it had), each converted to the interface's type where the query now gives another.
 */
function asInterface(q: BoundQuery, iface: readonly ViewInterfaceColumn[]): BoundQuery {
  const cols = q.columns.slice(0, iface.length);
  if (cols.length === q.columns.length && cols.every((c, i) => c.type === iface[i]!.type)) return q;
  const exprs = cols.map((c, i): PlanExpr => {
    const col: PlanExpr = { k: 'col', input: 0, index: i, depth: 0, type: c.type, collation: 'binary' };
    const want = iface[i]!.type;
    const fn = c.type === want ? undefined : conversion(c.type, want)?.fn;
    return fn ? { k: 'call', fn, args: [col], type: want } : col;
  });
  return { ...q, plan: { op: 'project', input: q.plan, exprs }, columns: cols.map((c, i) => (c.type === iface[i]!.type ? c : { ...c, type: iface[i]!.type, declType: undefined })) };
}
