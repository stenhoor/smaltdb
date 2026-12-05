# Query Engine

> Status: section 1 describes the pipeline as built, and the plan layer that [ADR 0014](adr/0014-shared-plan-layer.md)
> adds. Sections 2–4 began as design targets: §6–§8 say what each milestone built. Vectorized execution (§4) is not
> built as described: operators return one row per `next()`, and only fused and columnar pipelines loop over chunks.

## 1. Pipeline

**As built.** A SELECT goes through the plan layer ([ADR 0014](adr/0014-shared-plan-layer.md), step 6):

```
SQL text
  → Lexer (single-pass scanner over the string, no regex)            sql/lexer.ts
  → Parser (recursive descent + Pratt for expressions) → AST          sql/parser.ts
  → SQL front end: name resolution, typing, SQL's collation and       sql/frontend/select.ts
    affinity rules made explicit → plan (positional columns)          plan/
  → Physical planner: registers, projection pushdown, decorrelation,  exec/planner.ts (planPlan)
    costing, join ordering, access paths, operator construction
  → Pipeline fusion: scan → filter → aggregate chains compiled        exec/codegen.ts
    to generated code from plan expressions
  → Operators: a pull model over a shared register file, one row      exec/operators.ts
    per next() call
```

Every statement is bound before the engine compiles it (`sql/frontend/bind.ts`, ADR 0015 step 6): queries and
writes become plans, and transactions, settings (PRAGMA) and maintenance (ANALYZE, VACUUM, REFRESH) become bound
statements in the engine's terms (`plan/bound.ts`), which `Database.compile` dispatches on. DDL becomes schema
operations (`plan/schema.ts`, `sql/frontend/ddl.ts`): tables and indexes as language-neutral definitions whose CHECK,
DEFAULT and index expressions are plan expressions, views and materialized views as their language's source.
The catalog stores these definitions, versioned, beside each object's source text (ADR 0015 step 7,
`catalog/stored.ts`), so opening a database parses nothing; views are parsed where they are read. ALTER TABLE is a
schema operation too: the engine changes the stored definitions, and the language edits the source texts shown beside
them (`SourceEditor`; SQL's is `sql/frontend/source-edit.ts`), as SQLite edits its stored statements. Views, kept as
source, are checked again after the change.

Plans can also come from outside a language: `Database.preparePlan` / `queryPlan` take a statement as plan data
(`plan/statement.ts`; the `plan` namespace of `smaltdb/engine` has the format's types and builders, ADR 0015 step 8).
The engine validates them as it validates SQL's, then puts each query block in the layering the physical planner reads
(`exec/plan-normalize.ts`): identity projections where a builder left a layer out, and any other operation as a nested
FROM item.

Before binding, the front end merges simple views and FROM subqueries into the query (`sql/frontend/flatten.ts`, an AST
rewrite). Materialized-view matching works on the bound plan (`exec/plan-mv-match.ts`), at any depth, including the
inner sides the planner builds when it decorrelates a subquery. Languages bind against the logical catalog
(`plan/bind-context.ts` `BindContext`); the planner plans against its physical environment (`PhysicalEnv`). A table's
own expressions (CHECK, DEFAULT, index keys and partial-index WHERE) are bound by the front end too, as plan
expressions over the table's row (`toRowExpr`, `toValueExpr`), and compiled like every other plan expression: the
engine has one expression compiler (`compileBoundExpr`). Morsel parallelism splits an aggregate's plan into partial
aggregates over rowid ranges and their merge (`exec/plan-morsel.ts`); reader workers receive the partial plan, encoded
(`plan/codec.ts`), validate it (`plan/validate.ts`, as every plan is) and plan it once per query. Every SELECT, INSERT, UPDATE and DELETE goes through the plan layer, and so do the queries
the engine plans for itself (materialized-view layout and refresh, view checks after DDL). The planner's AST path
(`Planner.planSelect` and the write compile functions in `database.ts`) has been deleted.

The steps after the parser depend on SQL text or AST in several places:
- operators keep parts of the AST (`Filter.ast`, `AggSpec.argAsts`) for fusion;
- output column names come from the query text;
- compiled statements are cached by their SQL text.

**Planned.** [ADR 0014](adr/0014-shared-plan-layer.md) adds a typed, positional plan layer
(`src/engine/plan/`) between the front ends and the physical planner. SQL and smaltdf both produce plans, and the
optimizations and physical planning move onto the plan:

```
smaltdf ───────────────→ plan builder ─┐
                                       ├→ plan → optimizer → physical planner → operators
SQL → parser → SQL front end ──────────┘
```

The ADR's section 5 gives the order of work, and [research/plan-layer-implementation.md](research/plan-layer-implementation.md) works it out against the code. Until those steps land, the description above is the code.

**Plan caching:** the database caches prepared statements by SQL text. A cached statement compiles again when the
schema version changes (any DDL, or a setting that changes planning). A statement of another registered language is
cached by its text too, and where its language says so by its shape (the statement with the values written in it
taken out) and by the kinds of the values it runs with (ADR 0042, section 4;
[reference/engine/languages.md](reference/engine/languages.md#statements-the-engine-keeps)). A statement that runs
what another of its shape bound to is cached by its text the second time that text comes: one whose text never comes
again costs no entry, and puts none out.

## 2. Logical rewrites (rule-based)

- Constant folding and expression simplification
- Predicate pushdown (through projections, joins, and aggregates where valid)
- Projection pushdown, which pairs with the column-addressable record format
- Subquery decorrelation (`EXISTS`/`IN`/scalar subqueries become semi/anti/outer joins)
- Outer-to-inner join conversion when null-rejecting predicates allow it
- View and CTE inlining (non-recursive, single-reference CTEs)
- **Subquery/view flattening** (implemented in M4, `src/engine/sql/frontend/flatten.ts`): a view or FROM subquery whose body is a plain
  projection/filter/join over tables is merged into the outer query. Its tables are renamed to unique aliases, its WHERE
  is ANDed in (into the ON clause for a single-table LEFT JOIN source), and outer references are replaced by its column
  expressions. Anything else, or anything ambiguous, is planned as a sub-plan. `SMALT_NO_FLATTEN=1` disables it for tests.
- Transitive predicate inference (`a=b AND b=5` ⇒ `a=5`)
- `LIMIT` pushdown and Top-N conversion (`ORDER BY … LIMIT k` becomes a heap)
- **Materialized-view matching**: rewrite queries to read from a matching MV (post-v1)

## 3. Cost-based optimization

> **Status (M3):** statistics, a cost model, join ordering and per-step join methods are implemented; see §7
> and [ADR 0005](adr/0005-cost-based-optimizer.md). Histograms, most-common values, DPccp, merge join, covering
> scans, multi-index OR and skip-scan are not implemented yet. The bullets below describe the target design.

- **Cardinality estimation** uses per-column statistics: row count, NDV (HyperLogLog), equi-depth histograms,
  most-common values, and null fraction. It assumes independence and applies a correlation dampening factor.
- **Cost model** components: page I/O (cached vs. OPFS), CPU per tuple per operator, and memory and spill cost.
  Constants are calibrated by a micro-benchmark suite on reference hardware.
- **Join ordering**:
  - ≤ 10 relations: DPccp (exhaustive dynamic programming over connected subgraphs).
  - > 10 relations: greedy (GOO) followed by local improvement.
- **Access path selection**: full scan, index range scan, index-only (covering) scan, rowid lookup, multi-index OR-union, and skip-scan.
- **Physical operator choice**: hash join vs. merge join vs. index nested loop. Hash aggregate vs. sort/stream aggregate.
  Sort elimination via interesting orders.

## 4. Execution model

- **Vectorized pull model**: `next(): Batch | null`. A `Batch` holds up to 1024 rows (tunable):
  - one vector per column: `Float64Array`, `Int32Array`, `BigInt64Array`, string arenas (offsets into a `Uint8Array`), and a validity bitmap
  - a selection vector (`Uint16Array`), so filters avoid copying data
- **Expression evaluation**: expressions compile to tight loops over vectors.
  - Preferred: generate JS source and call `new Function` (the JIT can inline it fully).
  - Fallback when CSP forbids eval: pre-built closure trees specialized by type **[Q-9]**.
- **Operators**: TableScan, IndexScan, Filter, Project, HashJoin (build/probe with a typed-array open-addressing table),
  MergeJoin, IndexNLJoin, HashAggregate, StreamAggregate, Sort (radix sort for fixed-width keys, otherwise a normalized-key comparator sort),
  TopN, Limit, Window, Union/Intersect/Except, RecursiveCTE, Values, Insert/Update/Delete.
- **Memory budgets**: every blocking operator gets a budget. Above it, the operator spills to OPFS temp files (grace hash join, external merge sort).
- **Parallelism** (when the reader pool exists **[Q-4]**): morsel-driven. Scans are split into page ranges,
  and an exchange operator combines partial aggregates, sorts, or join builds.
- **Result streaming**: results go to the client as columnar batches with transferable buffers. The client can
  materialize rows lazily (`row.get('col')`) or eagerly as objects or arrays.

## 5. EXPLAIN

- `EXPLAIN <stmt>`: the physical plan tree with estimated rows and cost.
- `EXPLAIN ANALYZE <stmt>`: the same tree with actual rows, time per operator, pages read, and cache hits.
  *Implemented in M3 (SELECT only):* columns `id, parent, detail, est_rows, loops, rows, time_ms`. Pages read and
  cache hits are not reported yet.
- `EXPLAIN QUERY PLAN`: SQLite-compatible summary output.
- Plans are also available as JSON for tooling.

## 6. What M1 implements

Source: `src/engine/exec/` — `planner.ts`, `operators.ts`, `expr.ts`, `functions.ts`, `write.ts`.

- **Execution:** pull-based iterators (`open` / `next` / `close`) over a shared register file. Expressions compile to closures
  over registers, with constant folding and a fast path for statically numeric comparisons.
- **Expression code generation** (`codegen.ts`): when the CSP allows `new Function`, arithmetic, numeric comparisons and AND/OR/NOT
  roots are emitted as straight-line JavaScript. Register reads and constants are inlined, and fast paths are chosen from static
  types (INTEGER: exact safe-integer ops with overflow fallback; REAL: plain float ops). Each expression gets its own V8 type feedback,
  which closures cannot have because instances of a closure literal share feedback. Other nodes, and every slow path, call the closure
  compiler, which defines the semantics. Differential tests run in both modes (`SMALT_NO_CODEGEN=1` forces closures). Zero allocation per row in scans,
  filters, and joins. See [ADR 0003](adr/0003-m1-executor-and-transactions.md).
- **Access paths** (M1: heuristic; since M3 costed, see §7), from conjuncts that reference only that table and earlier ones: rowid
  equality / `IN` / range; index equality prefix plus a range on the next ASC column, used only when collation and affinity make
  the index order match the comparison; otherwise a full scan. `x BETWEEN a AND b` is split into two bounds.
- **Joins** (M1: in FROM order; since M3 cost-based, see §7):
  - index or rowid nested loop when the inner side can be probed with values from outer rows;
  - otherwise a hash join on equality conjuncts, built once per execution, with affinity and collation applied to both key sides;
  - otherwise a nested loop, with uncorrelated derived tables materialized.

  LEFT JOIN is supported for all three.
- **A nested plan's unread outputs:** where a FROM item is a plan with a projection at its top, the projection computes
  only the outputs the plan around it reads (`Project.reads`, filled in as the expressions that read them are
  compiled, and looked at when the projection first opens). Only an output that cannot fail is left out: a column, a
  constant, a parameter, or logic and CASE over those. A function call, a conversion or a subquery is computed whether
  or not it is read, so no error is hidden.
- **A column nothing reads is not decoded** (ADR 0041, section 3). An expression marks the columns it reads as it
  is compiled (`TableAccess.use`), and a table's row is decoded for the readers its columns have when its scan first
  opens. Two kinds of reader can be gone by then: an output a projection leaves out (above), and a conjunct that a
  generated scan decides in its own code, on the row's bytes where it can (`TableAccess.decides`). A row loader
  decodes the columns that still have a reader, and a generated scan gives the plan only those: for
  `SELECT id FROM t WHERE i = 3 AND r > 10` it hands on the id, where it also copied `i` and `r` out of the page for
  every row that passed. What a generated pipeline's own code reads it still decodes, whoever else reads it.
- **A projection over a projection is one projection** in a plan statement (`composed` in `exec/plan-normalize.ts`):
  the outer one's columns are replaced by the inner one's expressions, so one operator copies the row where two did,
  and the planner sees the inner one's input (a join region) rather than a nested plan. Only where that changes
  nothing: no inner expression that could fail is left out, none but a column or a constant is computed twice, there
  is no subquery, the inner one is not over a sort, a limit or a DISTINCT, and a column keeps the type its reader
  declares. Measured on smaltcy's benchmark statements, prepared, against the engine without it: group by city 36.9
  to 32.2 ms, a variable-length pattern 7.16 to 6.16 ms, hops 0.89x to 0.99x of their time, nothing slower.
- **Predicate placement:** every conjunct is evaluated at the earliest join level where its tables are available. Filters
  on the inner side of a LEFT JOIN stay in the join condition.
- **Aggregation:** hash aggregation; GROUP BY expressions, aggregate calls, and bare columns are mapped to registers.
- **Groups in the order of their first row** (an `aggregate` with `ordered: 'first'` over a sort): the rows are not
  sorted. Each row carries its sort keys and its position as columns, the aggregate takes each group's least with
  `min_list`, and the groups are sorted by it (`orderedGroups` in `exec/plan-normalize.ts`). `min_list` keeps the
  least keys as they are and makes one list for each group, where the rewrite made a list for every row and took
  `min` over them. Where the sort reads a projection, the rows are numbered under it, which leaves it straight
  under the projections that read the sort: one projection where there were two.
- **Sorting:** in-memory stable sort with a top-N cap when `LIMIT` is known. `ORDER BY rowid` on a single-table scan uses the
  table order, scanning in reverse for DESC.
- **`count(*)` fast path:** summing leaf cell counts, as SQLite's `OP_Count` does.
- **Subqueries:** uncorrelated ones are evaluated once per execution. Since M4, correlated `[NOT] EXISTS` and
  scalar-aggregate subqueries whose correlation is a set of equalities (`inner = outer`) are **decorrelated**.
  The inner side runs once per execution, as a hash semi-join (EXISTS) or one GROUP BY on the correlation keys
  (scalar aggregates, with the empty-set value such as `count` = 0 for missing keys). Hashing uses the comparison's
  collation and affinity, so it is exactly `=`. Conjuncts over the outer row alone act as per-row guards. Anything
  else (non-equality correlation, correlated IN, LIMIT/ORDER BY in a scalar subquery, views or derived tables
  inside) re-runs per outer row as before. `SMALT_NO_DECORRELATE=1` disables it for tests.
- **Fused pipelines** (generated per query when code generation is allowed). Single-table full scans with WHERE compile into one function
  that walks leaf pages, decodes the needed columns into per-row locals (numeric values with separate NULL flags, so they stay unboxed) and
  evaluates the conjuncts. Three consumers are fused: ungrouped aggregates (`FusedScanAggregate`), GROUP BY with an inline hash aggregate
  (`FusedGroupAggregate`), and anything else via row batches (`FusedScanFilter`). Range/index scans, joins, DISTINCT aggregates,
  predicates with subqueries and bare columns in aggregates keep the operator-at-a-time plan.

## 7. What M3 implements

Sources: `src/engine/exec/planner.ts` (cost model, join order), `src/engine/exec/stats.ts` (ANALYZE, sampling),
`src/engine/database.ts` (`smalt_stat`, plan drift), `src/engine/exec/operators.ts` (`explainAnalyze`).
Decisions and their rationale: [ADR 0005](adr/0005-cost-based-optimizer.md).

- **Statistics.** `ANALYZE [table]` stores per-table row count, distinct values (HyperLogLog) and NULL counts,
  and per-index rows per key prefix, as JSON in `smalt_stat`. Tables without them get sampled statistics on
  first use: an exact scan up to 4096 rows, otherwise about 1.5k rows from jittered runs with the Duj1
  distinct-value estimator. Sampled statistics are cached until the table's size changes 4×.
- **Cardinality.** Row counts come from the B+tree shape. Selectivity is 1/NDV for equality (1/max NDV for
  equi-joins), fixed fractions for ranges, `!=` and LIKE, k/NDV for IN, and the NULL fraction for IS NULL.
- **Access paths** are costed alternatives: full scan, rowid `=`/IN/range, and index equality prefix plus
  range. An index costs a probe plus a fetch per matching row, so a scan wins when the filter is not selective.
- **Join order.** Runs of INNER/comma/CROSS sources are ordered by dynamic programming over subsets (up to 8
  sources; greedy beyond). LEFT JOIN sources keep their position. Joins without a join conjunct are
  penalized, so cross products come last.
- **Join method per step**: index nested loop, hash join, or nested loop over a materialized inner side,
  whichever is cheapest for the estimated outer rows.
- **`ORDER BY` read in order** (`orderedJoin`). Where a query is ordered by one column of one of its tables,
  ascending, with a literal LIMIT or with none, the planner also costs reading it in that order: a table whose rows
  come in the order wanted first (a scan by rowid, or an index after its equalities), every other table by an index
  lookup per row, and no sort. With a LIMIT the join stops there; without one every row is read, and the sort alone
  is saved. The table read first is the one the ORDER BY names, or one with a column the plan's conditions make equal
  to that column: the other side of an equality between two plain columns that hold one kind of value by their tables
  (numbers, the rowid being one; text; or values as they are given) and are compared as they are stored, under the
  ORDER BY's collation. So `SELECT … FROM node JOIN lab ON lab.id = node.id WHERE label = 'B' ORDER BY node.id LIMIT
  10` reads the B entries of an index on `lab(label, id)`, which come by id, and looks each node up, where it scanned
  `node` and looked each row up in `lab`; and `SELECT id FROM orders WHERE day = 4 ORDER BY status` reads an index on
  `orders(day, status)` and sorts nothing. The nodes of a label in a property graph are read so from the graph's
  index in memory, which reads no table (ADR 0042, "After step 4"). The plan is taken where it costs less than the
  usual join and a sort of all its rows. An index gives its NULLs first and its values from the lowest, so `NULLS
  LAST` on a column that may be NULL, `DESC`, another collation than the index's, and several values of the column
  before (`IN`, a range) are sorted as before.
- **Plan drift.** Cached plans record the table sizes they assumed and are re-planned when a table grows
  or shrinks 4×. A run looks at the sizes only when the file's or the memory store's change counter has moved.
- **What a run costs besides its plan** (#289). A run checks those two counters (two numbers, once), makes its
  registers and a cursor, and puts the cursor among the database's open cursors, which keep writes out: an array in
  which each cursor holds its place (`OpenCursors`), so opening and closing one are a push and a pop. How its rows
  are given (booleans, dates as text, lists, typed values under `any`) is worked out once for a compiled statement
  (`ResultForm`), not for each cursor. Measured on a seek that gives one row: 2.6 µs a run before #289, 2.1 after.
- **Writers, and the plans a statement runs inside itself.** A row table keeps one `TableWriter`, taken by the
  statement that writes it and busy until that statement ends (`Database.writerFor`); a write to a table whose
  writer is busy makes a writer of its own. A foreign key's actions and a property graph's rules are plans the
  engine runs inside the statement (`Database.internalPlan`), once for each row that needs them. The writers such a
  plan takes are free again when it ends, so its next run takes the same ones: a statement that deletes 1,000 rows
  whose children go with them writes through two writers, where it made one for each row. A plan that writes the
  table a statement or a plan that has not ended is writing (a foreign key from a table to itself) still makes its
  own. A table that keeps history can so have several writers at once; they all report to one writer for each of
  its history tables (`Database.historyWriter`), since a writer remembers its table's last rowid and two of them
  would give a history row the same one.
- **`EXPLAIN ANALYZE`** shows, per operator, the planner's estimate (rows per loop), loops, actual rows and
  inclusive time. Operators without an EXPLAIN QUERY PLAN line appear under their class name (FILTER, PROJECT, …).
- **Generated code in joins.** Standalone scans of join sources run as fused scan + filter pipelines. Text
  `=`/`!=` under BINARY collation is generated code. `textcol = 'literal'` in a fused scan is checked on the raw
  UTF-8 bytes before the row is decoded.
- **A key of a map column in a fused scan.** A conjunct that needs `map_get(m, 'k')` (compared with anything, or
  `IS NOT NULL`) is checked on the map's stored bytes before the row is decoded: the key must be there, and where
  its value is compared with a number or with text under BINARY, a literal or a parameter, the comparison must hold
  for a value of that kind. A parameter's bytes are made once a run, so a statement kept and run with another value
  filters as fast as one written with the value in it.
- **A comparison within one kind is decided on those bytes.** `cmp_lt_kind` and the three like it are NULL unless
  both operands are numbers or both are text, which is what the stored bytes of the two give. So where a conjunct
  is `cmp_gt_kind(map_get(m, 'k'), x)`, written either way round with `x` a literal or a parameter, the check on the
  bytes is the conjunct: it is not run for the rows the check saw, and the map is not decoded for it. Measured on
  20,000 rows of which 19 in 20 pass, counted: 6.85 ms as a CASE that tests the value's kind and then compares it
  (the conjunct reads the key three times for each row that passes the check), 0.64 ms as the one operation.
- **Literals in generated code.** Per-row expression functions read text and numeric literals from their
  constants (`K`), so statements that differ only in their literals share one compiled function: a new point query
  or projection costs no `new Function`. Integer divisors of `/` and `%` stay in the source, where V8 turns the
  division into a multiplication. Pipelines (fused scans and aggregates) keep numeric literals in the source: they
  scan whole tables, where V8 specializing on the constant is worth a compile. Rowid seeks and rowid ranges enforce
  their conditions exactly, so those conditions get no filter.
- **Verification.** The differential test `test/differential-joins.test.ts` runs random 2–4 table
  INNER/LEFT/CROSS/comma joins over tables of very different sizes against SQLite, with and without `ANALYZE`,
  in both code generation modes.

## 8. What M5 adds: columnar scans

- **Access path.** A `storage = 'columnar'` materialized view has one access path, `ColumnScan`. It decodes only
  the referenced columns of each 8,192-row group. Comparisons of a column with a constant or parameter
  (`=`, `<`, `<=`, `>`, `>=`) become zone-map tests that skip whole row groups. TEXT comparisons prune only under
  BINARY collation. The filters above the scan still apply every predicate; zone maps only prune.
- **Generated pipelines.** `Filter* → ColumnScan` under an aggregate or GROUP BY is fused into generated code
  (`PipelineSource` `columns` in `codegen.ts`). Each row group binds its chunk arrays once, and rows read values
  by index. A dense variant runs when every numeric chunk of the row group has no NULLs. Non-aggregate queries
  use `ColumnScan` row by row.
- **No row-store shortcuts.** The `count(*)` shortcut, statistics sampling and ANALYZE skip columnar views. Their
  row count comes from the store header.
- **EXPLAIN** shows `SCAN t (columnar[, fused scan + filter + …][, zone maps: col op ? …])`.

See [ADR 0008](adr/0008-materialized-views-and-columnar-segments.md).

## 9. Graph indexes

- **Access path.** An edge table of a property graph, read by one endpoint (`start = x` or `end = x`), has one more
  access path beside its endpoint index: `GraphIndexScan` (`exec/graph-scan.ts`) reads the node's relationships from
  the graph's index in memory (`exec/graph-index.ts`, `exec/graph-lists.ts`), in the endpoint index's order, with no
  B+tree descent. The other endpoint and the rowid come from the index; other columns are fetched by rowid. It costs
  less than the endpoint index (`COST.graphOpen`, `COST.graphEntry`), and stands for it where a plan names the index.
- **Chosen when the scan opens.** The scan asks for the graph's index once per execution, which builds it if it isn't
  built. When the graph isn't indexed (a reader, ids or a size the index can't hold), the scan runs the endpoint
  index's scan it carries, so a prepared statement stays valid as the index comes and goes.
- **Kept by writers.** An edge table's `TableWriter` reports every row written, changed and deleted to the index
  (`GraphHooks`, `exec/write.ts`). A rollback drops an index that may hold what it undid; a commit confirms it at the
  pager's new change counter.
- **Asked by the graph's rules.** Before a node is deleted, or its id changed, the engine asks whether a relationship
  starts or ends at it (`GraphRules.refuseIfConnected`, `exec/graph-rules.ts`). The graph's index answers
  (`GraphIndexes.connected`: a seek in the node's list for the edge table's type), built if it isn't. Where the graph
  isn't indexed, and for an id the index holds no node for, the endpoint index is searched by a plan, as before the
  index answered. Either way the node is refused for the first edge table and end, in the graph's order, that has a
  relationship of it.
- **Tests.** With `SMALT_GRAPH_INDEX_CHECK=1` (set for every test, `test/setup-sql.ts`) the engine compares each index
  with its tables after every statement that writes, and runs every query that read one again without it: the rows
  must be the same, in order.
- **Path searches.** A `paths` operation that keeps one path per node over a property graph's edge tables is rewritten
  to a lateral call of the table function `smalt_paths` (`exec/plan-normalize.ts`), a breadth-first search
  (`exec/graph-paths.ts`) that reads each node's relationships from the graph's index, or from the endpoint indexes
  when the graph isn't indexed: the same relationships in the same order, so the same rows. With a `target` it stops
  when it reaches it. Other `paths` are rewritten to `iterate`, whose steps read edge tables through the access path
  above.
- **Labels.** A graph's label index table, asked whether one node has one label through its unique index on both
  columns, has one more access path too: `GraphLabelScan` (`exec/graph-scan.ts`) answers from the graph's label sets
  in memory (`exec/graph-labels.ts`: a bitmap of node ids per label), which are built, kept and dropped with the
  relationship lists. It gives the row's node and label; a plan that reads the rowid or another column, and a graph
  that isn't indexed, run the unique index's scan it carries. Costed at `COST.graphOpen`, it also makes a scan of the
  nodes with a label check for each cheaper than the label's entries with a row fetch for each.
- **A label's nodes.** The same table asked for one label's entries (`label = x`, where the unique index has the
  label first), by a plan whose scan names no column but the node and the label, has an access path beside that
  index's: `GraphLabelEntries` (`exec/graph-scan.ts`) reads the label's set, node by node in id order, which is the
  index's order. It costs `COST.graphOpen`, and `COST.graphEntry` an entry. A plan that reads an entry's rowid, and
  a graph that isn't indexed, run the index's scan it carries. A label given as text is costed with the count its
  set keeps, however many nodes it has (an index's entries are counted only up to `COUNT_CAP`). The rows the planner
  expects of the label are that count where it is under what the table's statistics give for a label, and the
  statistics' number otherwise, as with a count of entries.
- **A label's nodes and their rows, read in one walk.** Where an inner join then finds each of those nodes in its
  node table by `rowid = node`, through `GraphNodeScan`, the two scans run as one operator: `GraphLabelRows`
  (`exec/graph-scan.ts`; `Planner.labelRows`). The planner gives the node's scan the conditions the conjuncts on
  its row need of the props (`mapKeyDeciders`, `exec/codegen.ts`: what a generated scan checks on a stored map
  before it decodes a row, section 7; a condition on another map, one of an enclosing query's row, is not one of
  them), and finds whether each conjunct is decided by its one condition: a conjunct that is exactly a condition,
  or a comparison of `map_get(m, 'k')` with a number or text, a literal or a parameter. The operator walks the
  label's set and asks the property maps about each node's row (`GraphProps.verdict`: `mapVerdict` on the row's map
  where it lies in the maps' buffer, with no copy; a parameter's bytes are made when it opens). A row a condition
  rules out is passed over. A row whose conditions all hold, where they decide every conjunct, is given with no
  conjunct asked, and its props are copied out of the maps only where something else in the plan reads them. Any
  other row the maps know (one whose value is of another kind than the one a comparison is with, and every row
  where a conjunct has no such condition) is given its props, and the conjuncts' filters decide it. A row the maps
  don't know is read from the table by the node scan's lookup, decided by the filters, and known from then on, so
  the first read of a label costs a row lookup for each of its nodes. Where the index holds no maps or no label
  sets when the operator opens, and while `EXPLAIN ANALYZE` counts the scans, it runs as the nested loop of the
  two: the label's scan asks whether the maps rule a row out (`GraphProps.rulesOut`) and gives only the other
  nodes, and the filters decide each row given. The rows are the same. An outer join, and a node found by anything
  but the entry's node, always run as the nested loop.
- **Relationships.** A `relationships` operation is a source of a join region, like a table (`Source.rel` in
  `exec/planner.ts`), with four access paths (`relationshipOptions`): every relationship; those at the node a
  condition gives for `node`, or for `other`; those between the two nodes when conditions give both. The conditions
  are consumed, as an index's are. Its estimates come from the types' tables (their rows, and the distinct values of
  their endpoints), so a plan is the same whether or not the graph is indexed. `RelationshipsScan`
  (`exec/graph-relationships.ts`) reads a node's lists by start and by end from the graph's index; without it, each
  type's endpoint index scan in turn, which gives the same order; read whole, each type's table. It writes only the
  columns the plan reads. `props` comes from the index's property maps (below) for a row they know, else from the
  relationship's row, fetched by rowid, which they know from then on. With `asOf` the operation is rewritten
  to a union of the types' tables as of then (`relationshipsAsOf`, `exec/plan-normalize.ts`).
- **Properties.** The index also remembers property maps of the graph's node and edge tables that name a `props`
  column (`GraphProps`, `exec/graph-props.ts`): the map of each row that was read by its rowid, as the table stores
  it, a table's maps in one buffer with where each row's begins and ends, by rowid. Nothing is read in ahead: a scan
  that reads a row it doesn't know reads the table and tells the maps (`GraphIndexes.propsOf` gives a scan the
  table's maps, empty at first). The table's `TableWriter` reports writes through the same hooks as the lists: a
  known row whose props change is copied again, at the buffer's end; a row deleted, or written new, is forgotten.
  A buffer that needs room and is half bytes no row points at is written again without them. A rollback makes the
  maps know no row (`GraphIndex.unlearn`) where they may know what it undid (`propsDirty`: a table of theirs was
  written, or a scan asked for them, inside the transaction); they keep their memory for the rows read next. An
  index over `graphIndexMem` with them lets them go and keeps its lists and labels (`GraphIndex.shed`).
- **A row by its rowid.** A node or edge table whose maps the index may hold, read by `rowid = x` for its `props` and
  nothing else but its rowid (the columns its scan names are all a plan may read), has one more access path beside
  the rowid lookup: `GraphNodeScan` (`exec/graph-scan.ts`), costed at `COST.graphOpen`. A row the maps know is given
  from memory: its `props` is a copy of the stored bytes, as a row decoded from a page gives, so every map operation
  reads it as it reads a row's. Any other row is found by the rowid lookup the scan carries, and known from then on.
  So is every row where the index holds no maps when the scan opens.
- **EXPLAIN** shows `SEARCH t USING GRAPH INDEX (start=?)`, `SEARCH t USING GRAPH INDEX (rowid=?)`,
  `SEARCH t USING GRAPH INDEX (label=? AND node=?)`, `SEARCH t USING GRAPH INDEX (label=?)` and, where the label's
  nodes are checked, `SEARCH t USING GRAPH INDEX (label=?) CHECKING <node table>`,
  `SCAN smalt_paths() VIRTUAL TABLE` for a path search, and `SEARCH RELATIONSHIPS OF g (node=?)`, `(other=?)`,
  `(node=? AND other=?)` or `SCAN RELATIONSHIPS OF g`. Under `EXPLAIN ANALYZE` the rows of a checked label's scan
  are the nodes it gave: those the maps did not rule out.

See [ADR 0040](adr/0040-graph-index-and-relationships.md) and [ADR 0041](adr/0041-properties-in-the-graph-index.md).

## 10. Plans that write a property graph

A plan that holds a `graphCreate`, `graphSet`, `graphDelete` or `graphMerge`
([the plan format](reference/plan/graph-writes.md); [ADR 0042](adr/0042-graph-writes.md), section 1) is not
one physical plan. `GraphWrite` (`exec/graph-write.ts`) runs it in stages, so that a write handles its rows in order
and what reads the graph above a write reads it as it is then.

- **Stages.** The plan is cut where it writes. A part that writes nothing is one physical plan, run inside the
  statement (`Database.internalPlan`) with all its rows read at once; operations at its top that read the graph for
  each row run as a plan over one row, for each row of the plan below them. A write takes its input's rows one at a
  time. Operations above a write that pass rows on are one plan over a row; those that need all their rows are a
  plan over the rows held. The stages are made when the statement first runs, and again when the schema version has
  moved since: a label or a type the statement added itself moves it.
- **A read gives what is read of it.** Each stage is told which columns of its rows are read above it: a write's
  own expressions read some, and so do the operations above it that pick or compute from its rows; a limit and an
  `eager` pass on what is asked of them. Any other operation reads its rows whole, and the statement reads its
  top's. The query under a write is then given with a NULL of the column's type where one of its projections only
  picks a column that nothing reads: the projection at its top, and those under a limit or a sort (whose keys are
  read), which pass rows on as they are. A node is its id and its props to a plan, and a write names it by its
  id: a statement that sets a key of a label's nodes, or deletes them, reads their ids and none of their props,
  which a read that gives them copies out of the graph's index for each row. An expression that computes is left
  in place, so one that fails still fails.
- **A stage's rows are a relation.** A plan over rows the statement holds reads them through a table function,
  `smalt_stage_rows_<k>`, that the database serves from the `GraphWrite` that is running
  (`Database.virtualTable`). A plan over one row reads it as parameters after the statement's own.
- **The writes are the tables' writes.** A node's row, a label's entry, a relationship's row and a change of
  properties are appends and updates the engine runs inside the statement, each kept as a plan and compiled once;
  a delete names its rows by their rowids and goes through the table's writer as a `delete` does once it has read
  which rows it deletes (`Database.deleteRowids`). The graph's rules, foreign keys, history and the graph index are
  kept by the code that keeps them for any write.
- **All a write's rows at once.** Where nothing above a write, up to an operation that reads all its rows, reads the
  graph, writes or stops early, and what the write computes reads only its row, its rows are written together:
  one append a table for a `graphCreate`; for a property a `graphSet` sets, one update a table joined with the rows
  held (`map_merge`, or `map_remove` for a NULL), where the graph keeps history only of the rows it changes; label
  entries read by one join and appended or deleted together; a `graphDelete`'s rows deleted table by table. Steps
  above the write that read only their rows then run once over all of them. Some rows still go one by one, where
  all at once would not give the same: a `graphSet` that would write one key of one node or relationship twice, or
  one node's labels twice (one item in two rows, or two items), or that sets a whole map; a `graphCreate` one of
  whose rows names, for a relationship, a node a later row makes. `test/graph-write.test.ts` runs random plans both
  ways and compares the rows, the counts and the graph.
- **A deleted node's relationships** are read at the node, one search a node (`SEARCH RELATIONSHIPS OF g (node=?)`),
  and deleted by their rowids. A join of the nodes held with the graph's relationships is not used for it: the
  planner estimates the relationships at a node as the average over the nodes that have any at that end, which is
  high for a type that ends at few nodes, and plans such a join as a read of every relationship.
- **A merge's match** is the plan the statement gives, with its `working` leaf replaced: by the row, numbered 0,
  when rows are matched one at a time, and by the rows held, each numbered, when the plan gives a `key` and the rows
  can be matched in one query. The numbers say whose a match is.
- **Into the index first, in memory.** In a database in memory, for a graph whose index is held and whose tables
  are the plain ones a graph is made with, those writes change the graph's index and not its tables
  ([ADR 0042](adr/0042-graph-writes.md), section 2; `exec/graph-pending.ts`, `Database.directGraph`): a node's
  properties in the property maps, its labels in the label sets, a relationship in the lists of its two ends, each
  with the graph's rules kept against the index and the errors the tables' writers give. Each change also goes in a
  log, with its values. The tables are written behind: a table with rows in the log has its B+trees guarded
  (`BTree.guard`), and a search of one stops the statement (`PENDING_READ`), which then has the log written to the
  tables (`Database.settle`: what is left of each row's entries, through the tables' writers, with the index and the
  rules not told) and runs again. A statement that was stopped once has the tables written before it runs from then
  on. A statement of any other kind than a query or a plan that writes a graph has them written before it starts,
  and so has a cursor before it opens. What reads the graph through its index stops nowhere: a node by its id,
  whether a node has a label, the relationships at a node, a relationship's properties. Nor does a search for a
  value of an index on one key of the node table's `props` (`map_get(props, 'k') = ?`; `IndexScanSpec.ahead`),
  while every node in the log has under that key what its row in the table has (`DirectGraph.keyClear`): no new
  node has the key, no change gave a node another value under it, and no node of the table was deleted. The
  index's entries for values are then all there and right, so the index is read as it is, and a row it leads to is
  given with the props the property maps hold for it, where they hold them (`IndexScanSpec.held`). A statement
  stopped at such a search is remembered by the search, and has the tables written before a later run only when
  the search could not read its index then either. A node or a relationship deleted while its table still has its
  row is marked gone in the property maps (`GraphProps.setGone`): no reader of the maps is given it, or reads it
  from the table for them. A row made and deleted
  again before a table is read is never written; a commit sweeps such rows out of the log, and makes the log what
  is left of it once it has grown to twice that. A rollback takes what it undid from the log, the index is dropped
  as after any rollback, and the rows of earlier commits still in the log are written before it is built again.
  With a file, with history, with copies, with a foreign key or a unique index on a graph's table, with a
  materialized view in the database, and wherever the index is not held, the tables are written as each statement
  runs, as above. `test/graph-write-behind.test.ts` runs random statements on both and compares rows, errors and
  tables.
- **Ids** are kept for the connection (`Database.graphIdsOf`): the next node id and relationship rowid of each
  graph, brought up to the tables as they are when a statement first asks, and moved on as it makes nodes and
  relationships. A table's past versions are read for them once.

Measured with smaltcy's `bench/writes.ts` on 20,008 nodes and 60,025 relationships (2026-11-22; smaltdb's time in ms
for the same Cypher through smaltcy's runner on `5388845`, one smaltdb statement for each thing a write does, and
through one plan; in turns, three turns):

| Write | Through the runner | Through one plan |
|---|---|---|
| Create 1 node | 0.026, 0.024, 0.024 | 0.019, 0.019, 0.025 |
| Create 1,000 nodes | 8.00, 7.63, 7.95 | 7.36, 7.78, 7.76 |
| Create 1 relationship | 0.041, 0.042, 0.040 | 0.030, 0.031, 0.031 |
| Create 1,000 relationships | 11.81, 11.58, 11.64 | 10.47, 10.98, 10.58 |
| Set 1 property by name | 0.026, 0.026, 0.027 | 0.018, 0.018, 0.018 |
| Set 1,000 properties | 7.16, 7.00, 6.99 | 5.42, 5.86, 5.41 |
| Merge an existing node | 0.012, 0.012, 0.012 | 0.011, 0.011, 0.010 |
| Merge 1,000 new nodes | 9.40, 9.24, 9.26 | 8.98, 8.65, 8.04 |
| Delete 1,000 nodes | 8.39, 8.28, 8.50 | 6.78, 6.72, 6.83 |
