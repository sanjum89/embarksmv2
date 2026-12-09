// A supabase-js–compatible query builder (the subset the app uses). It only *describes* a query; an executor
// runs it — over HTTP to /api/db in the browser, or directly against Redis on the server. Awaiting a builder
// resolves to { data, error, count, status, statusText }, like supabase-js.
import type { Filter, FilterOp, Query, QueryResult, Row } from "./db-types.js";

export type Executor = (q: Query) => Promise<QueryResult>;

/* eslint-disable @typescript-eslint/no-explicit-any */
export class QueryBuilder<T = any> implements PromiseLike<QueryResult<T>> {
  constructor(private q: Query, private exec: Executor) {}

  private with(patch: Partial<Query>): QueryBuilder<T> {
    Object.assign(this.q, patch);
    return this;
  }
  private add(f: Filter): QueryBuilder<T> {
    (this.q.filters ??= []).push(f);
    return this;
  }

  // ----- actions -----
  select(columns = "*", opts: { count?: Query["count"]; head?: boolean } = {}): QueryBuilder<T> {
    const cols = columns.replace(/\s+/g, " ").trim();
    if (this.q.action === "select") return this.with({ columns: cols, count: opts.count, head: opts.head });
    return this.with({ columns: cols, returning: true, count: opts.count ?? this.q.count });
  }
  insert(values: Row | Row[], opts: { count?: Query["count"] } = {}): QueryBuilder<T> {
    return this.with({ action: "insert", values, count: opts.count });
  }
  upsert(values: Row | Row[], opts: { onConflict?: string; ignoreDuplicates?: boolean; count?: Query["count"] } = {}): QueryBuilder<T> {
    return this.with({ action: "upsert", values, onConflict: opts.onConflict, ignoreDuplicates: opts.ignoreDuplicates, count: opts.count });
  }
  update(values: Row, opts: { count?: Query["count"] } = {}): QueryBuilder<T> {
    return this.with({ action: "update", values, count: opts.count });
  }
  delete(opts: { count?: Query["count"] } = {}): QueryBuilder<T> {
    return this.with({ action: "delete", count: opts.count });
  }

  // ----- filters -----
  eq(col: string, value: unknown) { return this.add({ col, op: "eq", value }); }
  neq(col: string, value: unknown) { return this.add({ col, op: "neq", value }); }
  gt(col: string, value: unknown) { return this.add({ col, op: "gt", value }); }
  gte(col: string, value: unknown) { return this.add({ col, op: "gte", value }); }
  lt(col: string, value: unknown) { return this.add({ col, op: "lt", value }); }
  lte(col: string, value: unknown) { return this.add({ col, op: "lte", value }); }
  like(col: string, value: string) { return this.add({ col, op: "like", value }); }
  ilike(col: string, value: string) { return this.add({ col, op: "ilike", value }); }
  is(col: string, value: null | boolean) { return this.add({ col, op: "is", value }); }
  in(col: string, values: readonly unknown[]) { return this.add({ col, op: "in", value: [...values] }); }
  contains(col: string, value: unknown) { return this.add({ col, op: "contains", value }); }
  containedBy(col: string, value: unknown) { return this.add({ col, op: "containedBy", value }); }
  overlaps(col: string, value: unknown) { return this.add({ col, op: "overlaps", value }); }
  match(query: Row) {
    for (const [col, value] of Object.entries(query)) this.add({ col, op: "eq", value });
    return this;
  }
  not(col: string, op: string, value: unknown) { return this.add({ col, op: op as FilterOp, value, not: true }); }
  or(filters: string, _opts?: { foreignTable?: string; referencedTable?: string }) { return this.add({ or: filters }); }
  filter(col: string, op: string, value: unknown) {
    const not = op.startsWith("not.");
    return this.add({ col, op: (not ? op.slice(4) : op) as FilterOp, value, not });
  }

  // ----- modifiers -----
  order(col: string, opts: { ascending?: boolean; nullsFirst?: boolean; foreignTable?: string; referencedTable?: string } = {}) {
    (this.q.order ??= []).push({ col, ascending: opts.ascending ?? true, nullsFirst: opts.nullsFirst });
    return this;
  }
  limit(n: number, _opts?: { foreignTable?: string }) { return this.with({ limit: n }); }
  range(from: number, to: number) { return this.with({ range: [from, to] }); }
  single(): QueryBuilder<T> { return this.with({ single: true }); }
  maybeSingle(): QueryBuilder<T> { return this.with({ maybeSingle: true }); }
  abortSignal(_s: AbortSignal) { return this; }
  returns<U>() { return this as unknown as QueryBuilder<U>; }
  throwOnError() {
    const exec = this.exec;
    this.exec = async (q) => { const r = await exec(q); if (r.error) throw Object.assign(new Error(r.error.message), r.error); return r; };
    return this;
  }

  then<A = QueryResult<T>, B = never>(
    onfulfilled?: ((value: QueryResult<T>) => A | PromiseLike<A>) | null,
    onrejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return (this.exec({ ...this.q }) as Promise<QueryResult<T>>).then(onfulfilled, onrejected);
  }
}

export const fromTable = (exec: Executor) => (table: string) =>
  new QueryBuilder({ table, action: "select", columns: "*" }, exec);
