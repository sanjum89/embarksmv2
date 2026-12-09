// @vitest-environment node
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

let db: ReturnType<typeof import("../../server/db/server").createServerDb>;
let guard: typeof import("../../server/db/kv").guard;
const A = "6c49ca7c-fecb-4b34-a690-7e4e28bb2194";
const B = "08b9c4d5-f4ec-44bb-8bc2-099d9848f465";

beforeAll(async () => {
  process.env.EMBARK_DEV_STORE = join(mkdtempSync(join(tmpdir(), "embark-")), "store.json");
  delete process.env.KV_REST_API_URL;
  delete process.env.VERCEL;
  db = (await import("../../server/db/server")).createServerDb();
  guard = (await import("../../server/db/kv")).guard;
});

describe("engine", () => {
  it("applies defaults, returns rows only with .select(), and enforces uniques", async () => {
    const ins = await db.from("accounts").insert({ id: A, name: "Rathbones" }).select().single();
    expect(ins.error).toBeNull();
    expect(ins.data.created_at).toMatch(/\+00:00$/);
    expect((await db.from("accounts").insert({ id: B, name: "Pinnacle" })).data).toBeNull();
    const dup = await db.from("accounts").insert({ id: A, name: "again" });
    expect(dup.error?.code).toBe("23505");
    const bad = await db.from("accounts").insert({ id: "x", nope: 1 });
    expect(bad.error?.code).toBe("PGRST204");
  });

  it("filters, orders (nulls last on asc), counts and paginates like PostgREST", async () => {
    const cohort = await db.from("cohorts").insert({ account_id: A, cohort_code: "C1", cohort_title: "One", domain_code: "wm", role_cohort_code: "im" }).select("id").single();
    expect(cohort.error).toBeNull();
    const cid = cohort.data.id;
    const rows = [
      { account_id: A, cohort_id: cid, employee_id: "e1", module_code: "m1", chapter_code: "c1", status: "completed" },
      { account_id: A, cohort_id: cid, employee_id: "e1", module_code: "m1", chapter_code: "c2", status: "in_progress" },
      { account_id: A, cohort_id: cid, employee_id: "e1", module_code: "m1", chapter_code: null, status: "in_progress" },
    ];
    const ins = await db.from("learner_progress").insert(rows).select();
    expect(ins.error).toBeNull();
    // partial unique index: a second module-level row (chapter_code null) conflicts, a new chapter does not
    expect((await db.from("learner_progress").insert({ ...rows[2] })).error?.code).toBe("23505");
    const notNull = await db.from("learner_progress").select("chapter_code").eq("employee_id", "e1").not("chapter_code", "is", null).order("chapter_code");
    expect(notNull.data.map((r: any) => r.chapter_code)).toEqual(["c1", "c2"]);
    const ordered = await db.from("learner_progress").select("chapter_code").order("chapter_code", { ascending: true });
    expect(ordered.data.at(-1).chapter_code).toBeNull();
    const either = await db.from("learner_progress").select("id").or("status.eq.completed,chapter_code.is.null");
    expect(either.data).toHaveLength(2);
    const head = await db.from("learner_progress").select("*", { count: "exact", head: true }).in("status", ["in_progress"]);
    expect(head.count).toBe(2);
    expect(head.data).toBeNull();
    expect((await db.from("learner_progress").select("id").range(1, 1)).data).toHaveLength(1);
    expect((await db.from("learner_progress").select("id").single()).error?.code).toBe("PGRST116");
    expect((await db.from("learner_progress").select("id").eq("status", "nope").maybeSingle()).data).toBeNull();
    expect((await db.from("learner_progress").select("bogus")).error?.code).toBe("42703");
  });

  it("upserts on a conflict target and maintains updated_at", async () => {
    const first = await db.from("persona_profile_basics").upsert({ account_id: A, persona_code: "p1" }, { onConflict: "account_id,persona_code" }).select().single();
    expect(first.error).toBeNull();
    const again = await db.from("persona_profile_basics").upsert({ account_id: A, persona_code: "p1" }, { onConflict: "account_id,persona_code" }).select().single();
    expect(again.data.id).toBe(first.data.id);
    const all = await db.from("persona_profile_basics").select("id");
    expect(all.data).toHaveLength(1);
  });

  it("cascades deletes through foreign keys", async () => {
    const before = await db.from("learner_progress").select("id", { count: "exact", head: true });
    expect(before.count).toBeGreaterThan(0);
    await db.from("cohorts").delete().eq("cohort_code", "C1");
    const after = await db.from("learner_progress").select("id", { count: "exact", head: true });
    expect(after.count).toBe(0);
  });

  it("mirrors account content with deterministic ids", async () => {
    await db.from("cohorts").insert({ account_id: A, cohort_code: "C2", cohort_title: "Two", domain_code: "wm", role_cohort_code: "im" });
    const r = await db.rpc("mirror_account_content", { p_source: A, p_target: B });
    expect(r.error).toBeNull();
    expect(r.data.cohorts).toBe(1);
    const copy = await db.from("cohorts").select("*").eq("account_id", B).single();
    expect(copy.data.cohort_code).toBe("C2");
    const again = await db.rpc("mirror_account_content", { p_source: A, p_target: B });
    expect(again.data.cohorts).toBe(1);
    expect((await db.from("cohorts").select("id").eq("account_id", B)).data).toHaveLength(1);
  });

  it("stores files in chunks and lists folders", async () => {
    const bytes = new Uint8Array(2_000_000).map((_, i) => i % 251);
    expect((await db.storage.from("logos").upload(`${A}/logo.png`, bytes, { contentType: "image/png" })).error).toBeNull();
    expect((await db.storage.from("logos").upload(`${A}/logo.png`, bytes)).error?.statusCode).toBe("409");
    const dl = await db.storage.from("logos").download(`${A}/logo.png`);
    expect(new Uint8Array(await dl.data!.arrayBuffer())).toEqual(bytes);
    expect((await db.storage.from("logos").list(A)).data?.[0]).toMatchObject({ name: "logo.png" });
    expect(db.storage.from("logos").getPublicUrl(`${A}/logo.png`).data.publicUrl).toBe(`/api/storage/logos/${A}/logo.png`);
  });

  it("refuses keys outside the embarksmv2 namespace and whole-database commands", () => {
    expect(() => guard(["GET", "acme:ai:settings"])).toThrow();
    expect(() => guard(["KEYS", "*"])).toThrow();
    expect(() => guard(["FLUSHDB"])).toThrow();
    expect(guard(["HGETALL", "embarksmv2:t:accounts"])).toEqual(["HGETALL", "embarksmv2:t:accounts"]);
  });
});
