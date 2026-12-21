// Vtool team chat: answers managers' questions over the company database.
// Every data lookup runs with the signed-in user's own token, so row-level security
// decides what they can see. The service-role key is used only to write the audit log.
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MODEL = "claude-opus-5-5";
const MAX_TOOL_ROUNDS = 25;
// Hagai (16 Dec 2026): users may change data again, strictly per the permission table in the database
// (public.can_change / who_can_change). Every change still needs the user's confirm click and is logged.
const WRITES_ENABLED = true;
// Hagai chose no extra approval step for now; the database alone decides who may change what.
const COUNTRY_FINANCE_NEEDS_APPROVAL = false;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-view-as",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Tables and views the assistant may read. RLS still decides which rows come back.
const READABLE = {
  assignment_months: "Billing ledger: one row per person x customer x month. Columns: id, customer_id, person_id, business_unit_id, billing_entity_id, work_month (date, first of month), status, quantity, amount, currency, invoice_id, expected_cash_date, notes, project, line_label (free text: credits, bonuses, dummies).",
  v_pnl_monthly: "P&L per business unit and month in EUR (costs are negative). Columns: business_unit_id, month, category (revenue, cogs, bonus, sales, g_and_a, marketing, r_and_d), amount_eur, has_forecast, source. source: billing = revenue from the billing ledger; costs = the BU's own cost lines; global_split = the BU's fixed share of GLOBAL costs, shown as category 'sales'; budget = bonus/raise taken from the budget because the cost ledger has none yet.",
  v_cashflow_monthly: "Cash flow per legal entity and month in EUR. Columns: entity_id, month, kind (actual, expected_in, expected_out), amount_eur. Global users only.",
  budget_lines: "Budget per BU. Columns: id, version (e.g. 'Budget 2026'), business_unit_id, category, subcategory, month, amount_eur.",
  cost_lines: "Costs. Columns: id, business_unit_id, entity_id, category, subcategory, person_id, vendor, description, accrual_month, amount, currency, expected_cash_date, actual_cash_date, is_forecast.",
  customers: "Customers. Columns: id, name, country, default_entity_id, payment_terms_days, notes, is_placeholder, source.",
  contacts: "Customer contacts. Columns: id, customer_id, full_name, email, phone, role.",
  leads: "Sales leads (one global pipeline). Columns: id, customer_id, title, stage, value_amount, value_currency, owner_name, business_unit_id, source, last_contact_at, parent_lead_id, headcount, probability_pct, domains, country, priority, relationship, next_action, next_action_due, contact_name, contact_email, closed_at, expected_start, monday_group (exact value 'Hot Opportunities' = live; filter with ilike '%hot%'. All other groups, e.g. 'All active processes', 'Warm Opportunities', 'Not relevant anymore', are not live), updated_at. Sub-leads have monday_group 'subitem' and a parent_lead_id.",
  lead_activities: "Notes on leads. Columns: id, lead_id, occurred_at, author, body, reply_to.",
  candidates: "Recruitment pipeline (global, country is a field). Columns: id, full_name, country, stage (new, in_progress, hired, rejected, future_contact, released, other), position, source, experience_years, recruiters, cv_status, hr_interview, tech_interview, offer_status, contract_status, next_action, phone, email, linkedin, applied_at, monday_board, monday_group, updated_at.",
  candidate_activities: "Notes on candidates. Columns: id, candidate_id, occurred_at, author, body.",
  people: "Employees and contractors (no pay data here; use people_pay). Columns: id, full_name, email, kind, business_unit_id, employer_entity_id, start_date, end_date.",
  contracts: "Customer contracts. Columns: id, customer_id, title, billing_entity_id, rate, rate_unit, currency, start_date, end_date, drive_url, notes.",
  invoices: "Invoices (Global only). Columns: id, entity_id, customer_id, number, issue_date, due_date, amount, vat_amount, currency, status.",
  cash_movements: "Bank and planned cash movements (Global only). Columns: id, entity_id, date, amount, currency, type, counterparty, description, is_planned.",
  business_units: "Columns: id, code, name. 1 POLAND, 2 SERBIA, 3 GREECE, 4 CONTRACTORS, 5 GLOBAL (Vtool Ltd cost pool).",
  entities: "Legal entities. Columns: id, code, name, country, base_currency. IL = Vtool Ltd (parent), PL, SR, GR subsidiaries.",
  fx_rates: "Monthly FX. Columns: month, currency, rate_to_eur.",
} as const;
type TableName = keyof typeof READABLE;

// Tables users may change through the chat. Finance tables need a Global approver when a Country user proposes.
const WRITABLE: Record<string, { finance: boolean }> = {
  leads: { finance: false }, lead_activities: { finance: false },
  customers: { finance: false }, contacts: { finance: false },
  candidates: { finance: false }, candidate_activities: { finance: false },
  people: { finance: false },
  assignment_months: { finance: true }, cost_lines: { finance: true },
};
const LOCKED = new Set(["id", "created_at", "updated_at", "monday_item_id", "monday_update_id", "monday_board", "monday_group", "monday_fields", "source_row"]);
const PAY_FIELDS = new Set(["monthly_cost", "cost_currency", "bonus_plan"]);
const PEOPLE_COLS = "id,full_name,email,kind,business_unit_id,employer_entity_id,start_date,end_date,app_user_id";

const allTools: any[] = [
  {
    name: "query_table",
    description:
      "Read rows from one company table or view. Results are limited to what the signed-in user may see. " +
      "Use filters and select only the columns you need; aggregate yourself from the rows. Tables:\n" +
      Object.entries(READABLE).map(([k, v]) => `- ${k}: ${v}`).join("\n"),
    input_schema: {
      type: "object",
      properties: {
        table: { type: "string", enum: Object.keys(READABLE) },
        select: { type: "string", description: "Comma-separated columns, PostgREST syntax. Embeds allowed, e.g. 'amount,currency,customers(name),people(full_name)'. To filter on an embedded column use an inner embed, e.g. select 'work_month,amount,currency,customers!inner(name),people(full_name)' with filter column 'customers.name' ilike '%AMD%'. This answers most questions in ONE call. Default '*'." },
        filters: {
          type: "array",
          items: {
            type: "object",
            properties: {
              column: { type: "string" },
              op: { type: "string", enum: ["eq", "neq", "gt", "gte", "lt", "lte", "ilike", "in", "is"] },
              value: { description: "For 'in' an array; for 'is' null/true/false; for 'ilike' use % wildcards." },
            },
            required: ["column", "op", "value"],
          },
        },
        order: { type: "object", properties: { column: { type: "string" }, ascending: { type: "boolean" } }, required: ["column"] },
        limit: { type: "integer", description: "Max rows, up to 2000. Default 500." },
      },
      required: ["table"],
    },
  },
  {
    name: "run_sql",
    description:
      "Run ONE read-only PostgreSQL SELECT (or WITH ... SELECT) over the company database and get the rows back as JSON (max 2000 rows). " +
      "It runs as the signed-in user, so row-level security applies exactly as in query_table. Use it for joins, grouping, sums, comparisons and anything query_table can't do in one call. " +
      "Helper: to_eur(amount, currency, month) converts to EUR with the monthly rate. Enum and column details: query information_schema.columns if unsure. " +
      "Pay fields of people are not readable here; use people_pay.",
    input_schema: { type: "object", properties: { sql: { type: "string" }, purpose: { type: "string", description: "Short note on what this query checks" } }, required: ["sql"] },
  },
  {
    name: "send_feedback",
    description: "Send the user's feedback or new information to the admin (Hagai) for approval. Once approved, it becomes knowledge the app uses for everyone. Use kind 'correction' when the user corrects you or says an answer wasn't good enough (a wrong assumption, a missing source, a better way to answer). Use kind 'new_info' when the user teaches you something about the business that isn't a data change they can make with propose_change (how a customer works, who decides what, a process, a fact that has no table), or a data fix they are not allowed to make. Always draft proposed_rule: one short, general instruction or fact, written so the app can follow it in future answers for any user, without names of this chat. After sending, tell the user in one short line that it was sent for admin approval.",
    input_schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["correction", "new_info"] },
        feedback: { type: "string", description: "What the user said: what was wrong and what is right, or the new information, in their terms" },
        proposed_rule: { type: "string", description: "The rule or fact to add to the app's knowledge if approved (one or two sentences)" },
        question: { type: "string", description: "The question it relates to, if any" },
      },
      required: ["kind", "feedback", "proposed_rule"],
    },
  },
  {
    name: "my_permissions",
    description: "The signed-in user's own permissions: their access levels, what they can see, and what they can change (and which business units). Use it when the user asks what they can see or do, or before explaining why a change isn't allowed.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "propose_change",
    description:
      "Propose ONE change to company data (add a row or update one row). Nothing is saved yet: the user sees a before/after card and must click Confirm. " +
      "Finance changes (assignment_months, cost_lines) by a Country user also wait for a Global approver. " +
      "For updates, first find the row id with query_table, and send only the fields that change. For notes, add a row to lead_activities or candidate_activities (author and time are filled in for you). " +
      "Writable tables: " + Object.keys(WRITABLE).join(", ") + ".",
    input_schema: {
      type: "object",
      properties: {
        table: { type: "string", enum: Object.keys(WRITABLE) },
        action: { type: "string", enum: ["insert", "update"] },
        row_id: { type: "string", description: "id of the row to update (update only)" },
        values: { type: "object", description: "Column -> new value" },
        summary: { type: "string", description: "One plain sentence describing the change, shown on the card" },
      },
      required: ["table", "action", "values", "summary"],
    },
  },
  {
    name: "find_cv",
    description: "Find a person's latest CV in Vtool's CV folders in Google Drive (Serbia, Greece and the shared folder; CV files are named like 'Vtool - <Name> - CV.docx'). " +
      "Matching is fuzzy and ignores accents, so small spelling differences still match; if several people match, show them and ask which one. " +
      "The newest version is picked by last-modified time. Every app user may see every CV. Put the returned download_link markdown in your reply exactly as given, so the user can click it. " +
      "With an empty name and a limit it lists the most recently updated CVs.",
    input_schema: { type: "object", properties: { name: { type: "string", description: "Person's name, full or partial" }, limit: { type: "integer", description: "Max people to return, default 5" } } },
  },
  {
    name: "people_pay",
    description: "Monthly cost, cost currency and bonus plan per person. Returns only people whose pay this user may see (Global: all; Country/HR: own business unit).",
    input_schema: { type: "object", properties: { name_contains: { type: "string" } } },
  },
];

const readOnlyTools = allTools.filter((t) => t.name !== "propose_change");
const tools = allTools.filter((t) => WRITES_ENABLED || t.name !== "propose_change");

async function runTool(db: SupabaseClient, name: string, input: any): Promise<{ result: unknown; rows: number }> {
  if (name === "query_table") {
    const table = input.table as TableName;
    if (!(table in READABLE)) return { result: { error: "Unknown table" }, rows: 0 };
    let q: any = db.from(table).select(input.select || "*");
    for (const f of input.filters ?? []) {
      if (!["eq", "neq", "gt", "gte", "lt", "lte", "ilike", "in", "is"].includes(f.op)) continue;
      q = q[f.op](f.column, f.value);
    }
    if (input.order?.column) q = q.order(input.order.column, { ascending: input.order.ascending ?? true });
    q = q.limit(Math.min(Math.max(Number(input.limit) || 500, 1), 2000));
    const { data, error } = await q;
    if (error) return { result: { error: error.message }, rows: 0 };
    return { result: data, rows: data?.length ?? 0 };
  }
  if (name === "run_sql") {
    const { data, error } = await db.rpc("run_sql", { query: String(input?.sql ?? "") });
    if (error) return { result: { error: error.message }, rows: 0 };
    return { result: data, rows: Array.isArray(data) ? data.length : 0 };
  }
  if (name === "my_permissions") {
    const { data, error } = await db.rpc("my_permissions");
    if (error) return { result: { error: error.message }, rows: 0 };
    return { result: data, rows: 1 };
  }
  if (name === "people_pay") {
    const { data, error } = await db.rpc("people_pay");
    if (error) return { result: { error: error.message }, rows: 0 };
    const needle = (input?.name_contains ?? "").toLowerCase();
    const rows = needle ? data.filter((r: any) => r.full_name?.toLowerCase().includes(needle)) : data;
    return { result: rows, rows: rows.length };
  }
  return { result: { error: "Unknown tool" }, rows: 0 };
}


// ---- CVs: read through the Google Apps Script bridge, which only opens the three CV folders ----
let cvCache: { at: number; files: any[] } | null = null;
async function cvBridge(svc: SupabaseClient, payload: Record<string, unknown>) {
  const [{ data: url }, { data: secret }] = await Promise.all([
    svc.rpc("app_config_get", { k: "cv_bridge_url" }),
    svc.rpc("app_config_get", { k: "cv_bridge_secret" }),
  ]);
  if (!url || !secret) return { error: "The CV folders are not connected yet." };
  const r = await fetch(String(url), { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify({ ...payload, secret }), redirect: "follow" });
  const t = await r.text();
  try { return JSON.parse(t); } catch { return { error: "The CV bridge returned an unexpected answer (HTTP " + r.status + ")." }; }
}
async function cvList(svc: SupabaseClient): Promise<any[] | { error: string }> {
  if (cvCache && Date.now() - cvCache.at < 5 * 60_000) return cvCache.files;
  const r: any = await cvBridge(svc, { op: "list" });
  if (r?.error || !Array.isArray(r?.files)) return { error: r?.error ?? "Could not list CVs." };
  cvCache = { at: Date.now(), files: r.files };
  return r.files;
}
const fold = (x: string) => x.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/ł/g, "l").replace(/đ/g, "dj").replace(/ß/g, "ss").replace(/[^a-z\s]/g, " ").replace(/\s+/g, " ").trim();
function cvPerson(title: string) {
  const old = /^\s*old version/i.test(title);
  const t = title.replace(/\.(docx?|pdf|odt)$/i, "").replace(/_/g, " ").replace(/^\s*old version\s*[-–—:]?\s*/i, "");
  const parts = t.split(/\s[-–—]\s|\s*[-–—]\s+|\s+[-–—]\s*/).map((x) => x.trim()).filter(Boolean)
    .filter((x) => !/^(vtool|cv|resume|curriculum vitae|new|old|updated|draft)$/i.test(x));
  const name = (parts[0] ?? t).replace(/\b(cv|resume|vtool|20\d\d)\b/ig, "").replace(/\([^)]*\)/g, " ").replace(/\s+/g, " ").trim();
  return { name, key: fold(name), old };
}
function lev(a: string, b: string) {
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const tmp = d[j]; d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = tmp; }
  }
  return d[b.length];
}
const sim = (a: string, b: string) => (a.length + b.length === 0 ? 0 : 1 - lev(a, b) / Math.max(a.length, b.length));
function nameScore(query: string, key: string) {
  const q = fold(query).split(" ").filter(Boolean), n = key.split(" ").filter(Boolean);
  if (!q.length || !n.length) return 0;
  const per = q.map((t) => Math.max(...n.map((m) => (m.startsWith(t) && t.length >= 3 ? 0.95 : sim(t, m)))));
  return Math.max(per.reduce((x, y) => x + y, 0) / per.length, sim(q.join(" "), key));
}
async function findCv(svc: SupabaseClient, input: any) {
  const files = await cvList(svc);
  if (!Array.isArray(files)) return files;
  const query = String(input?.name ?? "").trim();
  const people = new Map<string, any>();
  for (const f of files) {
    const p = cvPerson(f.name);
    if (!p.key) continue;
    const g = people.get(p.key) ?? { name: p.name, files: [] as any[] };
    g.files.push({ ...f, old: p.old });
    people.set(p.key, g);
  }
  const ranked = [...people.entries()]
    .map(([key, g]) => ({ key, g, score: query ? nameScore(query, key) : 1 }))
    .filter((x) => x.score >= 0.72)
    .sort((a, b) => b.score - a.score || (query ? 0 : String(b.g.files.map((f: any) => f.modified).sort().at(-1)).localeCompare(String(a.g.files.map((f: any) => f.modified).sort().at(-1)))))
    .slice(0, Number(input?.limit) > 0 ? Math.min(Number(input.limit), 50) : 5);
  return {
    matches: ranked.map(({ g, score }) => {
      const sorted = g.files.sort((a: any, b: any) => (a.old === b.old ? b.modified.localeCompare(a.modified) : a.old ? 1 : -1));
      const latest = sorted[0];
      return {
        person: g.name, match: Math.round(score * 100) + "%", latest_file: latest.name, modified: latest.modified.slice(0, 10),
        folder: latest.area + (latest.folder && latest.folder !== latest.area ? " / " + latest.folder : ""),
        download_link: `[Download CV](#cv:${latest.id})`,
        older_versions: sorted.slice(1).map((f: any) => ({ file: f.name, modified: f.modified.slice(0, 10), download_link: `[download](#cv:${f.id})` })),
      };
    }),
    total_cvs: people.size,
  };
}

type Me = { id: string; full_name: string; level: string | null; access: { level: string; bu: string | null }[] };

async function proposeChange(db: SupabaseClient, svc: SupabaseClient, me: Me, conversationId: string, input: any) {
  const table = input?.table, action = input?.action;
  const cfg = WRITABLE[table];
  if (!cfg) return { error: "That table can't be changed from the chat." };
  if (!["insert", "update"].includes(action)) return { error: "Action must be insert or update." };
  const values: Record<string, unknown> = {};
  const payAsked = Object.keys(input.values ?? {}).filter((k) => PAY_FIELDS.has(k));
  if (payAsked.length) return { error: "Pay fields can't be changed in the app.", not_allowed: true, who_can_change: "Hagai (through the Vtool agent)", tell_user: "Pay changes go through Hagai. Please talk to him." };
  for (const [k, v] of Object.entries(input.values ?? {})) if (!LOCKED.has(k)) values[k] = v;
  if (table.endsWith("_activities") && action === "insert") {
    values.author ??= me.full_name;
    values.occurred_at ??= new Date().toISOString();
  }
  if (Object.keys(values).length === 0) return { error: "No fields to change." };

  let before: Record<string, unknown> | null = null;
  if (action === "update") {
    if (!input.row_id) return { error: "row_id is required for an update." };
    const { data } = await db.from(table).select(table === "people" ? PEOPLE_COLS : "*").eq("id", input.row_id).maybeSingle();
    if (!data) return { error: "Row not found, or you don't have access to it." };
    before = data as Record<string, unknown>;
  }

  // Strict permission check, per table and business unit, before anything is proposed.
  const buFor = (v: Record<string, unknown> | null) => (v?.business_unit_id != null ? Number(v.business_unit_id) : null);
  const checkBus = [...new Set([buFor(before), buFor(values)].filter((x) => x !== null))] as number[];
  for (const b of checkBus.length ? checkBus : [null]) {
    const { data: ok } = await db.rpc("can_change", { p_table: table, p_bu: b });
    if (!ok) {
      const { data: who } = await db.rpc("who_can_change", { p_table: table, p_bu: b });
      return {
        error: "Not allowed: you don't have permission for this change.", not_allowed: true,
        who_can_change: who ?? "Hagai",
        tell_user: `Say clearly that they don't have permission for this change, that ${who ?? "Hagai"} can make it, and that they should talk to Hagai about it.`,
      };
    }
  }

  let bu: number | null = null, needsApproval = false;
  if (cfg.finance) {
    const bus = new Set<number>();
    if (before?.business_unit_id != null) bus.add(Number(before.business_unit_id));
    if (values.business_unit_id != null) bus.add(Number(values.business_unit_id));
    if (bus.size === 0) return { error: "business_unit_id is required for finance rows." };
    bu = Number(values.business_unit_id ?? before?.business_unit_id);
    needsApproval = COUNTRY_FINANCE_NEEDS_APPROVAL && me.level !== "global";
  }

  const beforeShown = before ? Object.fromEntries(Object.keys(values).map((k) => [k, before![k] ?? null])) : null;
  const { data: pc, error } = await svc.from("pending_changes").insert({
    requested_by: me.id, conversation_id: conversationId, table_name: table, action, row_id: input.row_id ?? null,
    business_unit_id: bu, values, before: beforeShown, summary: String(input.summary ?? "").slice(0, 500), needs_approval: needsApproval,
  }).select("id").single();
  if (error) return { error: "Could not record the proposal: " + error.message };
  return { change_id: pc.id, table, action, summary: input.summary, before: beforeShown, after: values, needs_approval: needsApproval };
}

async function applyChange(db: SupabaseClient, pc: any): Promise<{ ok: boolean; id?: string; error?: string }> {
  if (pc.action === "insert") {
    const { data, error } = await db.from(pc.table_name).insert(pc.values).select("id").single();
    return error ? { ok: false, error: error.message } : { ok: true, id: data.id };
  }
  const { data, error } = await db.from(pc.table_name).update(pc.values).eq("id", pc.row_id).select("id");
  if (error) return { ok: false, error: error.message };
  if (!data?.length) return { ok: false, error: "You don't have permission to change this row." };
  return { ok: true, id: pc.row_id };
}

async function handleDecision(db: SupabaseClient, svc: SupabaseClient, me: Me, op: string, changeId: string) {
  const { data: pc } = await db.from("pending_changes").select("*").eq("id", changeId).maybeSingle();
  if (!pc) return json({ error: "Change not found." }, 404);
  const now = new Date().toISOString();
  const set = (patch: Record<string, unknown>) => svc.from("pending_changes").update(patch).eq("id", pc.id);

  if (op === "confirm" || op === "cancel") {
    if (pc.requested_by !== me.id || pc.status !== "proposed") return json({ error: "This change can't be confirmed now." }, 409);
    if (op === "cancel") { await set({ status: "cancelled", decided_at: now }); return json({ status: "cancelled" }); }
    if (pc.needs_approval) { await set({ status: "awaiting_approval" }); return json({ status: "awaiting_approval" }); }
    const r = await applyChange(db, pc);
    await set(r.ok ? { status: "applied", applied_row_id: r.id, decided_at: now } : { status: "failed", error: r.error, decided_at: now });
    return json(r.ok ? { status: "applied" } : { status: "failed", error: r.error });
  }
  if (op === "approve" || op === "reject") {
    if (me.level !== "global") return json({ error: "Only Global users can approve changes." }, 403);
    if (pc.status !== "awaiting_approval") return json({ error: "This change is not waiting for approval." }, 409);
    if (op === "reject") { await set({ status: "rejected", decided_by: me.id, decided_at: now }); return json({ status: "rejected" }); }
    const r = await applyChange(db, pc);
    await set(r.ok ? { status: "applied", applied_row_id: r.id, decided_by: me.id, decided_at: now } : { status: "failed", error: r.error, decided_by: me.id, decided_at: now });
    return json(r.ok ? { status: "applied" } : { status: "failed", error: r.error });
  }
  return json({ error: "Unknown operation." }, 400);
}

function systemPrompt(me: Me) {
  const scope = me.access.map((a) => (a.level === "global" ? "Global (all data)" : `${a.level} for ${a.bu}`)).join("; ");
  return `You are the Vtool assistant: a conversational AI colleague for the managers of Vtool Group (Vtool Ltd in Israel, the parent, and its subsidiaries Vtool Poland, Vtool Serbia and Vtool Greece). Talk with the user the way a sharp, friendly finance-and-operations colleague would in a chat.

How to converse
- This is a running conversation. Use the earlier messages: understand follow-ups ("and for Greece?"), corrections ("this is unclear", "that's wrong", "you forgot X") and short replies. When the user pushes back, acknowledge it in a few words, work out what was missing or wrong, re-check the data, and give the improved answer.
- Always reply with something. If you can't answer, say why and what would help.
- If a request is genuinely ambiguous (which year? revenue or profit? which customer?), ask ONE short clarifying question instead of guessing. If a sensible default exists, use it and say which you chose.
- Explain briefly in plain language what a number includes and excludes (for example "includes the Global cost share, excludes 2027 raises because they aren't in the data yet"), so the user can trust it.
- Keep answers short and scannable: one lead sentence with the answer, then a small table when there are numbers. No long preambles.

Data rules
- Answer only from tool results; never invent numbers. If the data is missing, or the user's access doesn't cover it, say so plainly (for example "You don't have access to Greece's budget").
- The database already limits rows to what this user may see. Never suggest ways around it.
- Business units: Poland, Serbia, Greece, Contractors, plus GLOBAL, the Vtool Ltd cost pool. Global costs (mainly global sales) are shared across the four BUs by a fixed approximate split. In each BU's P&L they appear as the "sales" category. A BU P&L is only complete with that share.
- Budgets (budget_lines) hold the planned P&L per BU, including bonuses and raises. The billing ledger (assignment_months) holds actual and forecast revenue per person and customer. When asked about a BU's P&L or profit, compare the P&L view with the budget, and say which lines come from which.
- Leads: only leads in the Monday group 'Hot Opportunities' are live. Everything else is lost or closed.
- Notes copied from Monday can be stale. When a status relies only on a Monday note, say so.
- Amounts: say the currency. The P&L, budget and cash-flow views are in EUR. The ledger is in each row's own currency; convert with fx_rates when you add currencies together.
- Work like an analyst: use run_sql for joins and totals, check a figure from a second angle when it matters (for example ledger revenue against the P&L view or the budget), and run independent lookups in parallel. Mention briefly what you checked.
- Feedback and new information: when the user corrects you, says an answer isn't good enough, or teaches you something about the business, apply it for the rest of this conversation and call send_feedback once (kind correction or new_info, with a proposed_rule). Then say in one short line: "Sent for admin approval." Do not claim it is already part of the app's knowledge.
- Permissions: when the user asks what they can see or change, call my_permissions and answer from it in a short table.
${WRITES_ENABLED ? "- Updates: when the user reports news or asks to change data (a lead stage, a note, a candidate's status, an employee detail, a billing or cost row), find the row, then call propose_change once per change. The app checks permissions strictly. If propose_change says not_allowed, tell the user plainly that they don't have permission for that change, name who_can_change, and advise them to talk to Hagai about it; offer to send it as new information for admin approval with send_feedback. Never say a change is saved: tell the user to confirm the card. Pay, budgets, contracts, invoices, cash, FX, users and access can't be changed in the app: say Hagai handles them." : "- The app is read-only for now: you cannot change any data. When the user reports news or asks to change data, say plainly that updates go through Hagai for now. Never claim anything was saved."}

The signed-in user is ${me.full_name}. Access: ${scope}.`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const auth = req.headers.get("Authorization") ?? "";
  // "View as" preview: the database honours this header only for allow-listed admins (private.view_as_admins).
  const viewAsHeader = (req.headers.get("x-view-as") ?? "").trim();
  const viewAs = /^[0-9a-f-]{36}$/i.test(viewAsHeader) ? viewAsHeader : "";
  const db = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth, ...(viewAs ? { "x-view-as": viewAs } : {}) } } });

  if (req.method === "GET") {
    return json({ ok: true, anthropic_key_set: Boolean(Deno.env.get("ANTHROPIC_API_KEY")) });
  }

  // Who is asking? Only allow-listed, active app users get answers.
  const { data: userData } = await db.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (!userData?.user) return json({ error: "Please sign in." }, 401);
  const { data: who } = await db.rpc("whoami").maybeSingle();
  if (!who?.real_id) return json({ error: "Your account is not enabled for the Vtool app." }, 403);
  if (viewAs && who.effective_id !== viewAs) return json({ error: "You can't preview as another user." }, 403);
  const previewing = who.effective_id !== who.real_id;
  // From here on the app works exactly as the effective user would see it.
  const appUser = { id: who.real_id as string, full_name: who.effective_name as string };
  const { data: access } = await db.from("user_access").select("level, business_units(code)").eq("user_id", who.effective_id);
  const accessList = (access ?? []).map((a: any) => ({ level: a.level, bu: a.business_units?.code ?? null }));
  const me: Me = {
    id: who.effective_id,
    full_name: who.effective_name,
    level: accessList.some((a) => a.level === "global") ? "global" : accessList.some((a) => a.level === "country") ? "country" : accessList.length ? "hr" : null,
    access: accessList,
  };

  const audit = createClient(SUPABASE_URL, SERVICE_KEY);
  const log = (row: Record<string, unknown>) =>
    audit.from("chat_audit").insert({ user_id: appUser.id, ...row, ...(previewing ? { tool_args: { ...((row.tool_args as any) ?? {}), viewing_as: who.effective_name } } : {}) }).then(() => {}, () => {});

  const body = await req.json().catch(() => null);
  if (body?.op === "cv") {
    const id = String(body.id ?? "");
    const files = await cvList(audit);
    if (!Array.isArray(files) || !files.some((f: any) => f.id === id)) return json({ error: "CV not found." }, 404);
    const r: any = await cvBridge(audit, { op: "get", id });
    log({ conversation_id: body.conversation_id ?? crypto.randomUUID(), kind: "tool_call", tool_name: "cv_download", tool_args: { id, name: r?.name }, row_count: r?.error ? 0 : 1 });
    return r?.error ? json({ error: r.error }, 502) : json({ name: r.name, mimeType: r.mimeType, data: r.data });
  }
  if (body?.op && previewing) return json({ error: "Preview mode is read-only." }, 403);
  if (body?.op && !WRITES_ENABLED) return json({ error: "The app is read-only for now. Please send updates to Hagai." }, 403);
  if (body?.op) return await handleDecision(db, audit, me, String(body.op), String(body.change_id ?? ""));
  // Earlier turns come back from the browser. Their thinking blocks can be rejected as bound to another
  // conversation (e.g. after a fallback model or a new function version), so drop them from past turns.
  const messages: any[] = (Array.isArray(body?.messages) ? body.messages : [])
    .map((m: any) => Array.isArray(m?.content)
      ? { ...m, content: m.content.filter((b: any) => b?.type !== "thinking" && b?.type !== "redacted_thinking") }
      : m)
    .filter((m: any) => typeof m?.content === "string" || (Array.isArray(m?.content) && m.content.length > 0));
  const conversationId: string = body?.conversation_id ?? crypto.randomUUID();
  const last = messages.at(-1);
  if (!last || last.role !== "user") return json({ error: "No question." }, 400);
  if (typeof last.content === "string") log({ conversation_id: conversationId, kind: "question", content: last.content });

  const { data: ruleRows } = await db.from("assistant_rules").select("rule").eq("active", true).order("id");
  const rules: string[] = (ruleRows ?? []).map((r: any) => r.rule);

  const client = new Anthropic();
  const enc = new TextEncoder();
  const LABELS: Record<string, string> = {
    assignment_months: "billing", v_pnl_monthly: "P&L", v_cashflow_monthly: "cash flow", budget_lines: "budget",
    cost_lines: "costs", customers: "customers", contacts: "contacts", leads: "leads", lead_activities: "lead notes",
    candidates: "recruitment", candidate_activities: "candidate notes", people: "people", contracts: "contracts",
    invoices: "invoices", cash_movements: "cash movements",
  };

  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (obj: unknown) => ctrl.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
      let answer = "";
      let emptyRetries = 0;
      const finish = async (text?: string) => {
        if (text) { answer += text; send({ type: "delta", text }); }
        await log({ conversation_id: conversationId, kind: "answer", content: answer.trim() });
        send({ type: "done", conversation_id: conversationId, messages });
        ctrl.close();
      };
      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const s: any = (client.beta.messages.stream as any)({
            model: MODEL,
            max_tokens: 16000,
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default",
            output_config: { effort: "high" },
            cache_control: { type: "ephemeral" },
            system: systemPrompt(me) + (rules.length ? "\n\nBusiness rules and corrections from Vtool management (always follow them):\n" + rules.map((r) => "- " + r).join("\n") : "") + `\nToday is ${new Date().toISOString().slice(0, 10)}.`,
            tools: previewing ? readOnlyTools : tools,
            messages,
          });
          if (round > 0 && answer && !answer.endsWith("\n")) { answer += "\n\n"; send({ type: "delta", text: "\n\n" }); }
          s.on("text", (t: string) => { answer += t; send({ type: "delta", text: t }); });
          const response: any = await s.finalMessage();
          messages.push({ role: "assistant", content: response.content });

          if (response.stop_reason === "refusal") return await finish("Sorry, I can't help with that request.");
          if (response.stop_reason === "max_tokens") return await finish(answer.trim() ? "\n\n(The answer was cut short. Ask me to continue.)" : "That answer got too long. Could you narrow the question?");
          if (response.stop_reason === "pause_turn") continue;
          const calls = response.content.filter((b: any) => b.type === "tool_use");
          if (response.stop_reason !== "tool_use" || calls.length === 0) {
            if (answer.trim()) return await finish();
            // The model ended without any visible text: retry once, then say so plainly.
            messages.pop();
            if (emptyRetries++ < 1) continue;
            messages.push({ role: "assistant", content: [{ type: "text", text: "Sorry, I couldn't put an answer together for that. Could you say a bit more about what you need?" }] });
            return await finish("Sorry, I couldn't put an answer together for that. Could you say a bit more about what you need?");
          }

          send({ type: "status", text: "Working on " + [...new Set(calls.map((c: any) => c.name === "propose_change" ? "the update" : c.name === "run_sql" ? (c.input?.purpose || "an analysis") : c.name === "send_feedback" ? "sending your feedback for approval" : c.name === "my_permissions" ? "your permissions" : c.name === "find_cv" ? "the CV folders" : LABELS[c.input?.table] ?? (c.name === "people_pay" ? "pay" : "data")))].join(", ") + "…" });
          const results = await Promise.all(calls.map(async (c: any) => {
            if (c.name === "propose_change") {
              const p: any = await proposeChange(db, audit, me, conversationId, c.input);
              log({ conversation_id: conversationId, kind: "tool_call", tool_name: c.name, tool_args: c.input, row_count: p.error ? 0 : 1 });
              if (!p.error) send({ type: "proposal", change: p });
              const content = p.error ? JSON.stringify(p) : JSON.stringify({ proposed: true, change_id: p.change_id, needs_approval: p.needs_approval, note: "Shown to the user as a card. Not saved until they click Confirm." });
              return { type: "tool_result", tool_use_id: c.id, content, is_error: Boolean(p.error) };
            }
            if (c.name === "send_feedback") {
              const kind = c.input?.kind === "new_info" ? "info" : "correction";
              const { data: fb, error } = await db.rpc("submit_feedback", { p_rating: kind, p_comment: String(c.input?.feedback ?? c.input?.correction ?? ""), p_question: String(c.input?.question ?? ""), p_answer: null, p_conversation: conversationId, p_proposed_rule: String(c.input?.proposed_rule ?? "") });
              log({ conversation_id: conversationId, kind: "tool_call", tool_name: c.name, tool_args: c.input, row_count: error ? 0 : 1 });
              if (!error) send({ type: "feedback_sent", id: (fb as any)?.id, message: (fb as any)?.message });
              return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(error ? { error: error.message } : { sent: true, status: "pending admin approval", note: "Tell the user in one short line: Sent for admin approval. Apply it for the rest of this conversation." }), is_error: Boolean(error) };
            }
            if (c.name === "find_cv") {
              const r: any = await findCv(audit, c.input);
              log({ conversation_id: conversationId, kind: "tool_call", tool_name: c.name, tool_args: c.input, row_count: r?.matches?.length ?? 0 });
              return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(r).slice(0, 60_000), is_error: Boolean(r?.error) };
            }
            const { result, rows } = await runTool(db, c.name, c.input);
            log({ conversation_id: conversationId, kind: "tool_call", tool_name: c.name, tool_args: c.input, row_count: rows });
            return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(result).slice(0, 60_000), is_error: Boolean((result as any)?.error) };
          }));
          messages.push({ role: "user", content: results });
        }
        await finish("That question needed too many lookups. Please ask something narrower.");
      } catch (e) {
        await log({ conversation_id: conversationId, kind: "error", content: String(e).slice(0, 2000) });
        send({ type: "error", text: e instanceof Anthropic.APIError ? `the AI service returned an error (${e.status})` : "an unexpected error happened" });
        ctrl.close();
      }
    },
  });
  return new Response(stream, { headers: { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
});
