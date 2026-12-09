// Server only. Ports of the Postgres functions the app calls through .rpc() (supabase/migrations/
// 20260919073723_*.sql). Only service-side callers may use mirror_account_content (it was GRANTed to
// service_role only); mirror_id was available to signed-in users.
import { Tx, mirrorId, schema } from "./engine.js";
import type { QueryResult, Row } from "../../shared/db-types.js";

const MIRROR_TABLES = [
  "domains", "learning_tracks", "role_progressions", "employee_personas",
  "competency_catalog", "module_competency_tags",
  "role_capability_requirements", "role_competency_requirements",
  "catalog_modules", "catalog_chapters", "catalog_assessment_blueprints",
  "catalog_evidence_tasks", "catalog_readiness_gates", "catalog_gate_requirements",
  "persona_profile_basics", "persona_aspiration", "persona_career_here",
  "persona_competency_profiles", "persona_manager_feedback", "persona_module_adaptations",
  "persona_potential_roles", "persona_stretch_tasks", "persona_succession_notes",
  "employee_capability_proficiency", "employee_persona_assignments", "mentor_assignments",
  "cohorts", "cohort_enrollments", "cohort_sessions", "cohort_session_attendees",
  "cohort_announcements", "cohort_study_groups",
  "learner_progress", "learner_analytics",
  "assessment_instances", "micro_learnings", "chapter_lock_events",
  "readiness_gate_results", "promotion_signals", "reflections",
  "workforce_group_compliance_rules", "workforce_groups",
  "workforce_group_members", "workforce_group_links",
];
const MIRROR_FKS: Record<string, string[]> = {
  cohort_enrollments: ["cohort_id"], cohort_sessions: ["cohort_id"], cohort_session_attendees: ["session_id"],
  cohort_announcements: ["cohort_id"], cohort_study_groups: ["cohort_id"], learner_progress: ["cohort_id"],
  learner_analytics: ["cohort_id"], assessment_instances: ["cohort_id"],
  micro_learnings: ["cohort_id", "source_assessment_id"], chapter_lock_events: ["cohort_id", "triggered_by_assessment_id"],
  readiness_gate_results: ["cohort_id"], promotion_signals: ["cohort_id", "next_cohort_id"],
  workforce_group_members: ["group_id"], workforce_group_links: ["group_id"],
};
const MIRROR_SELFREFS: Record<string, string[]> = { cohorts: ["next_cohort_id"], workforce_groups: ["parent_id"] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const err = (message: string, code = "P0001"): QueryResult => ({ data: null, error: { message, code, details: null, hint: null }, count: null, status: 400, statusText: "Error" });
const ok = (data: unknown): QueryResult => ({ data, error: null, count: null, status: 200, statusText: "OK" });

// Copies every account-scoped row from source to target with deterministic ids (mirror_id), after clearing
// the target's rows — one atomic write, like the single-transaction plpgsql original.
async function mirrorAccountContent(source: string, target: string, tx: Tx): Promise<QueryResult> {
  if (!source || !target || source === target || !UUID_RE.test(source) || !UUID_RE.test(target))
    return err("source and target accounts must be distinct and non-null");
  const s = source.toLowerCase(), t = target.toLowerCase();
  await tx.preload(MIRROR_TABLES);
  const counts: Record<string, number> = {};
  const changes: { table: string; put: Row[]; del: string[] }[] = [];
  for (const name of MIRROR_TABLES) {
    if (!schema[name]) continue;
    const rows = [...(await tx.table(name)).values()];
    const del = rows.filter((r) => r.account_id === t).map((r) => String(r.id));
    const selfrefs = MIRROR_SELFREFS[name] ?? [];
    const put = rows.filter((r) => r.account_id === s).map((r) => {
      const copy: Row = { ...r, account_id: t, id: mirrorId(t, String(r.id)) };
      for (const c of MIRROR_FKS[name] ?? []) copy[c] = mirrorId(t, (r[c] as string) ?? null);
      // Self references point at the mirrored row (the original nulls them, then fills them in afterwards).
      for (const c of selfrefs) copy[c] = r[c] == null ? null : mirrorId(t, String(r[c]));
      return copy;
    });
    counts[name] = put.length;
    changes.push({ table: name, put, del: del.filter((id) => !put.some((p) => p.id === id)) });
  }
  await tx.write(changes);
  return ok(counts);
}

export async function callRpc(name: string, args: Record<string, unknown>, opts: { service: boolean }, tx = new Tx()): Promise<QueryResult> {
  switch (name) {
    case "mirror_id":
      return ok(mirrorId(String(args.p_target), args.p_id == null ? null : String(args.p_id)));
    case "mirror_account_content":
      if (!opts.service) return { ...err("permission denied for function mirror_account_content", "42501"), status: 403 };
      return mirrorAccountContent(String(args.p_source ?? ""), String(args.p_target ?? ""), tx);
    default:
      return { ...err(`Could not find the function embarksmv2.${name} in the schema cache`, "PGRST202"), status: 404 };
  }
}
