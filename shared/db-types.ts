// Wire format between the query builder (browser or server) and the Redis query engine (server/db/engine.ts).
// It mirrors the parts of PostgREST that the app uses, so call sites written for supabase-js keep working.
export type Row = Record<string, unknown>;

export type FilterOp =
  | "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "like" | "ilike" | "is" | "in"
  | "contains" | "containedBy" | "overlaps";

export type Filter =
  | { col: string; op: FilterOp; value: unknown; not?: boolean }
  | { or: string }
  | { and: string };

export interface Query {
  table: string;
  action: "select" | "insert" | "update" | "upsert" | "delete";
  columns?: string;
  filters?: Filter[];
  order?: { col: string; ascending: boolean; nullsFirst?: boolean }[];
  limit?: number;
  range?: [number, number];
  single?: boolean;
  maybeSingle?: boolean;
  count?: "exact" | "planned" | "estimated";
  head?: boolean;
  values?: Row | Row[];
  onConflict?: string;
  ignoreDuplicates?: boolean;
  /** .select() chained after a write: return the affected rows. */
  returning?: boolean;
}

export interface DbError {
  message: string;
  code: string;
  details: string | null;
  hint: string | null;
}

export interface QueryResult<T = unknown> {
  data: T | null;
  error: DbError | null;
  count: number | null;
  status: number;
  statusText: string;
}

export interface RpcCall {
  rpc: string;
  args: Record<string, unknown>;
}
