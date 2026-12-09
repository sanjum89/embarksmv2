import { useEffect, useState } from "react";
import { db } from "@/integrations/db/client";
import { useAccount } from "@/contexts/AccountContext";
import { useUser } from "@/contexts/UserContext";
import { getMentorById, getMentorFor } from "@/data/rathbonesMentors";
import type { CapabilityRow, RoleRequirementRow } from "@/lib/my360v2/bucketing";
export type { CapabilityRow, RoleRequirementRow } from "@/lib/my360v2/bucketing";

export interface HrisData {
  hireDate?: string;
  tenureMonths?: number;
  location?: string;
  priorEmployer?: string;
  priorIndustry?: string;
  workPattern?: string;
  performanceBand?: string;
  engagementScore?: number;
  attritionRiskFlag?: string;
  personaNarrative?: string;
  yearsExperience?: number;
  certifications?: Array<{ name: string; status: string; awardedDate?: string; targetDate?: string }>;
  education?: string[];
}

export interface EmployeeRecord {
  id: string;
  name: string;
  title?: string;
  email?: string;
  reportsTo?: string;
  hris?: HrisData;
}

export interface CompetencyRow {
  competency_id: string;
  track_code: string;
  competency_name: string;
  display_order: number;
  supporting_skills: string[];
}

export interface PersonaCompetency {
  competency_id: string;
  current_level: number;
  confidence?: string;
  validation_needed?: boolean;
  short_rationale?: string | null;
}

export interface RoleCompetencyReq {
  competency_id: string;
  required_level: number;
}

export interface CohortInfo {
  id: string;
  cohort_code: string;
  cohort_title: string;
  role_cohort_code: string;
  start_date?: string;
  due_date?: string;
  common_assessment_date?: string;
}

export interface ModuleRow {
  module_code: string;
  module_title: string;
  module_summary?: string | null;
  progression_stage?: string | null;
  display_order: number;
  difficulty_level?: string;
}

export interface AdaptationRow {
  module_code: string;
  adaptation_type: string;
  reason?: string | null;
  manager_note?: string | null;
  visible_to_learner?: boolean;
}

export interface LearnerProgressRow {
  module_code: string;
  chapter_code?: string | null;
  status: string;
  is_locked: boolean;
  completed_at?: string | null;
}

export interface PersonaBasicsData {
  location?: string;
  office?: string;
  work_pattern?: string;
  languages?: string[];
  pronouns?: string;
  joined_team_months_ago?: number;
  manager_label?: string;
  prior_employer?: string;
  prior_industry?: string;
  years_experience?: number;
  education?: string[];
  certifications?: Array<{ name: string; status: string; target?: string }>;
}

export interface PersonaCareerHereData {
  current_role?: string;
  team?: string;
  tenure_label?: string;
  timeline?: Array<{ role: string; since?: string; from?: string; to?: string }>;
}

export interface PersonaAspirationData {
  north_star?: string;
  next_move?: string;
  horizon_months?: number;
  interests?: string[];
}

export interface PersonaSuccessionData {
  closed_loop_summary?: string;
  engagement_score?: number;
  human_ai_fit?: string;
  workforce_of_the_future?: string;
  successor_for?: string[];
  potential_successors?: string[];
}

export interface PersonaFeedbackRow {
  feedback_at: string;
  author_label: string;
  sentiment: string;
  body: string;
}
export interface PersonaStretchRow {
  title: string;
  detail?: string;
  status: string;
}
export interface PersonaRoleRow {
  role_title: string;
  fit_percent: number;
  horizon_months?: number;
  rationale?: string;
}

export interface MentorInfo {
  employeeId: string;
  name: string;
  title?: string;
}

export interface My360Data {
  loading: boolean;
  error?: string;
  eligible: boolean;
  employee?: EmployeeRecord;
  mentor?: MentorInfo;
  personaCode?: string;
  roleCohortCode: string;
  proficiency: CapabilityRow[];
  requirements: RoleRequirementRow[];
  competencyCatalog: CompetencyRow[];
  personaCompetencies: PersonaCompetency[];
  roleCompetencyReqs: RoleCompetencyReq[];
  cohort?: CohortInfo;
  modules: ModuleRow[];
  adaptations: AdaptationRow[];
  progress: LearnerProgressRow[];
  // Persona content
  basics?: PersonaBasicsData;
  careerHere?: PersonaCareerHereData;
  aspiration?: PersonaAspirationData;
  succession?: PersonaSuccessionData;
  managerFeedback: PersonaFeedbackRow[];
  stretchTasks: PersonaStretchRow[];
  potentialRoles: PersonaRoleRow[];
}

const empty: My360Data = {
  loading: true,
  eligible: false,
  roleCohortCode: "assoc_im",
  proficiency: [],
  requirements: [],
  competencyCatalog: [],
  personaCompetencies: [],
  roleCompetencyReqs: [],
  modules: [],
  adaptations: [],
  progress: [],
  managerFeedback: [],
  stretchTasks: [],
  potentialRoles: [],
};


export function useMy360Data(): My360Data & { refresh: () => void } {
  const { activeAccount, normalizedAccount } = useAccount();
  const { user } = useUser();
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<My360Data>(empty);

  useEffect(() => {
    let cancelled = false;
    const accountId = (activeAccount as any)?.id as string | undefined;
    const employeeId = user.id;
    if (!accountId || !employeeId) {
      setState({ ...empty, loading: false });
      return;
    }

    (async () => {
      setState((s) => ({ ...s, loading: true }));

      // Pull employee record from account jsonb; fall back to normalized account
      const employees = ((activeAccount as any)?.data?.employees ?? []) as EmployeeRecord[];
      let employee = employees.find((e) => e.id === employeeId);
      if (!employee) {
        const normEmp = (normalizedAccount as any)?.employeesById?.[employeeId];
        if (normEmp) {
          employee = {
            id: normEmp.id,
            name: normEmp.name,
            title: normEmp.title,
            email: normEmp.email,
            reportsTo: normEmp.reportsTo ?? undefined,
          };
        }
      }

      // Independent lookups run together (each sequential round trip to the data API costs latency):
      // persona assignment, capability proficiency and active enrollment.
      const [{ data: persona }, { data: prof }, { data: enroll }] = await Promise.all([
        db
          .from("employee_persona_assignments")
          .select("persona_code, role_progression_code")
          .eq("account_id", accountId)
          .eq("employee_id", employeeId)
          .maybeSingle(),
        db
          .from("employee_capability_proficiency")
          .select("capability_code,current_level,source,confidence,validation_needed,short_rationale")
          .eq("account_id", accountId)
          .eq("employee_id", employeeId),
        db
          .from("cohort_enrollments")
          .select("cohort_id")
          .eq("account_id", accountId)
          .eq("employee_id", employeeId)
          .eq("status", "active")
          .maybeSingle(),
      ]);

      const personaCode = (persona as any)?.persona_code as string | undefined;
      const personaRoleProgression = (persona as any)?.role_progression_code as string | undefined;
      const eligible = !!prof && prof.length > 0;

      if (!eligible) {
        if (!cancelled) {
          setState({
            ...empty,
            loading: false,
            eligible: false,
            employee,
            personaCode,
          });
        }
        return;
      }

      const cohortId = (enroll as any)?.cohort_id as string | undefined;

      // Persona's default role progression (fallback) and the cohort, together.
      const [personaRowRes, cohortRes] = await Promise.all([
        personaCode
          ? db
              .from("employee_personas")
              .select("default_role_progression_code")
              .eq("account_id", accountId)
              .eq("code", personaCode)
              .maybeSingle()
          : Promise.resolve({ data: null } as any),
        cohortId
          ? db
              .from("cohorts")
              .select("id,cohort_code,cohort_title,role_cohort_code,start_date,due_date,common_assessment_date")
              .eq("id", cohortId)
              .maybeSingle()
          : Promise.resolve({ data: null } as any),
      ]);
      const personaDefaultRole: string | undefined = (personaRowRes as any)?.data?.default_role_progression_code ?? undefined;

      const cohort = (cohortRes as any).data as CohortInfo | null;
      const roleCohortCode =
        cohort?.role_cohort_code ?? personaRoleProgression ?? personaDefaultRole ?? "assoc_im";

      const [reqRes, ccRes, pcpRes, rcrRes] = await Promise.all([
        db
          .from("role_capability_requirements")
          .select("capability_code,required_level,criticality,source_module_codes")
          .eq("account_id", accountId)
          .eq("role_cohort_code", roleCohortCode),
        db
          .from("competency_catalog")
          .select("competency_id,track_code,competency_name,display_order,supporting_skills")
          .eq("account_id", accountId)
          .order("display_order"),
        personaCode
          ? db
              .from("persona_competency_profiles")
              .select("competency_id,current_level,confidence,validation_needed,short_rationale")
              .eq("account_id", accountId)
              .eq("persona_code", personaCode)
          : Promise.resolve({ data: [] } as any),
        db
          .from("role_competency_requirements")
          .select("competency_id,required_level")
          .eq("account_id", accountId)
          .eq("role_cohort_code", roleCohortCode),
      ]);

      const [modulesRes, adaptRes, progressRes, mentorRes] = await Promise.all([
        db
          .from("catalog_modules")
          .select("module_code,module_title,module_summary,progression_stage,display_order,difficulty_level")
          .eq("account_id", accountId)
          .eq("role_cohort_code", roleCohortCode)
          .order("display_order"),
        personaCode
          ? db
              .from("persona_module_adaptations")
              .select("module_code,adaptation_type,reason,manager_note,visible_to_learner")
              .eq("account_id", accountId)
              .eq("persona_code", personaCode)
          : Promise.resolve({ data: [] } as any),
        cohortId
          ? db
              .from("learner_progress")
              .select("module_code,chapter_code,status,is_locked,completed_at")
              .eq("account_id", accountId)
              .eq("employee_id", employeeId)
              .eq("cohort_id", cohortId)
          : Promise.resolve({ data: [] } as any),
        db
          .from("mentor_assignments")
          .select("mentor_employee_id")
          .eq("account_id", accountId)
          .eq("mentee_employee_id", employeeId)
          .eq("status", "active")
          .maybeSingle(),
      ]);

      // Resolve mentor display info: prefer DB assignment, fall back to canonical roster.
      const mentorEmployeeId = ((mentorRes as any)?.data?.mentor_employee_id as string | undefined)
        ?? getMentorFor(employeeId)?.id;
      let mentor: MentorInfo | undefined;
      if (mentorEmployeeId) {
        const rosterEntry = getMentorById(mentorEmployeeId);
        const empMatch = employees.find((e) => e.id === mentorEmployeeId);
        const name = rosterEntry?.name ?? empMatch?.name;
        if (name) {
          mentor = {
            employeeId: mentorEmployeeId,
            name,
            title: rosterEntry?.title ?? (empMatch as any)?.title,
          };
        }
      }

      const personaContent = personaCode
        ? await Promise.all([
            db.from("persona_profile_basics").select("data").eq("account_id", accountId).eq("persona_code", personaCode).maybeSingle(),
            db.from("persona_career_here").select("data").eq("account_id", accountId).eq("persona_code", personaCode).maybeSingle(),
            db.from("persona_aspiration").select("data").eq("account_id", accountId).eq("persona_code", personaCode).maybeSingle(),
            db.from("persona_succession_notes").select("data").eq("account_id", accountId).eq("persona_code", personaCode).maybeSingle(),
            db.from("persona_manager_feedback").select("feedback_at,author_label,sentiment,body").eq("account_id", accountId).eq("persona_code", personaCode).order("display_order"),
            db.from("persona_stretch_tasks").select("title,detail,status").eq("account_id", accountId).eq("persona_code", personaCode).order("display_order"),
            db.from("persona_potential_roles").select("role_title,fit_percent,horizon_months,rationale").eq("account_id", accountId).eq("persona_code", personaCode).order("display_order"),
          ])
        : null;

      if (cancelled) return;

      // Enrich employee with hris data from persona_profile_basics when hris is absent
      const basicData = (personaContent?.[0] as any)?.data?.data as Record<string, any> | undefined;
      const enrichedEmployee: EmployeeRecord | undefined = employee
        ? {
            ...employee,
            hris: employee.hris || (basicData
              ? {
                  location: basicData.location,
                  workPattern: basicData.work_pattern,
                  tenureMonths: basicData.tenure_months,
                  performanceBand: basicData.performance_band,
                  engagementScore: basicData.engagement_score,
                  personaNarrative: basicData.persona_narrative,
                  priorEmployer: basicData.prior_employer,
                  priorIndustry: basicData.prior_industry,
                  yearsExperience: basicData.years_experience,
                  education: basicData.education,
                  certifications: basicData.certifications,
                }
              : undefined),
          }
        : undefined;

      setState({
        loading: false,
        eligible: true,
        employee: enrichedEmployee,
        mentor,
        personaCode,
        roleCohortCode,
        proficiency: (prof ?? []) as CapabilityRow[],
        requirements: ((reqRes as any).data ?? []) as RoleRequirementRow[],
        competencyCatalog: ((ccRes as any).data ?? []) as CompetencyRow[],
        personaCompetencies: ((pcpRes as any).data ?? []) as PersonaCompetency[],
        roleCompetencyReqs: ((rcrRes as any).data ?? []) as RoleCompetencyReq[],
        cohort: cohort ?? undefined,
        modules: ((modulesRes as any).data ?? []) as ModuleRow[],
        adaptations: ((adaptRes as any).data ?? []) as AdaptationRow[],
        progress: ((progressRes as any).data ?? []) as LearnerProgressRow[],
        basics: (personaContent?.[0] as any)?.data?.data ?? undefined,
        careerHere: (personaContent?.[1] as any)?.data?.data ?? undefined,
        aspiration: (personaContent?.[2] as any)?.data?.data ?? undefined,
        succession: (personaContent?.[3] as any)?.data?.data ?? undefined,
        managerFeedback: ((personaContent?.[4] as any)?.data ?? []) as PersonaFeedbackRow[],
        stretchTasks: ((personaContent?.[5] as any)?.data ?? []) as PersonaStretchRow[],
        potentialRoles: ((personaContent?.[6] as any)?.data ?? []) as PersonaRoleRow[],
      });

    })();

    return () => {
      cancelled = true;
    };
  }, [activeAccount, user.id, tick]);

  return { ...state, refresh: () => setTick((t) => t + 1) };
}
