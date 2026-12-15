// Vtool team chat: answers managers' questions over the company database.
// Every data lookup runs with the signed-in user's own token, so row-level security
// decides what they can see. The service-role key is used only to write the audit log.
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";
import Anthropic from "npm:@anthropic-ai/sdk";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MODEL = "claude-opus-5-5";
const MAX_TOOL_ROUNDS = 12;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Tables and views the assistant may read. RLS still decides which rows come back.
const READABLE = {
  assignment_months: "Billing ledger: one row per person x customer x month. Columns: id, customer_id, person_id, business_unit_id, billing_entity_id, work_month (date, first of month), status, quantity, amount, currency, invoice_id, expected_cash_date, notes, project, line_label (free text: credits, bonuses, dummies).",
  v_pnl_monthly: "P&L per business unit and month in EUR. Columns: business_unit_id, month, category (revenue, cost categories, 'sales' = allocated global cost), amount_eur, has_forecast.",
  v_cashflow_monthly: "Cash flow per legal entity and month in EUR. Columns: entity_id, month, kind (actual, expected_in, expected_out), amount_eur. Global users only.",
  budget_lines: "Budget per BU. Columns: id, version (e.g. 'Budget 2026'), business_unit_id, category, subcategory, month, amount_eur.",
  cost_lines: "Costs. Columns: id, business_unit_id, entity_id, category, subcategory, person_id, vendor, description, accrual_month, amount, currency, expected_cash_date, actual_cash_date, is_forecast.",
  customers: "Customers. Columns: id, name, country, default_entity_id, payment_terms_days, notes, is_placeholder, source.",
  contacts: "Customer contacts. Columns: id, customer_id, full_name, email, phone, role.",
  leads: "Sales leads (one global pipeline). Columns: id, customer_id, title, stage, value_amount, value_currency, owner_name, business_unit_id, source, last_contact_at, parent_lead_id, headcount, probability_pct, domains, country, priority, relationship, next_action, next_action_due, contact_name, contact_email, closed_at, expected_start, monday_group ('Hot opportunities' = live; other groups are lost/closed), updated_at.",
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

const tools: any[] = [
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
    name: "people_pay",
    description: "Monthly cost, cost currency and bonus plan per person. Returns only people whose pay this user may see (Global: all; Country/HR: own business unit).",
    input_schema: { type: "object", properties: { name_contains: { type: "string" } } },
  },
];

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
  if (name === "people_pay") {
    const { data, error } = await db.rpc("people_pay");
    if (error) return { result: { error: error.message }, rows: 0 };
    const needle = (input?.name_contains ?? "").toLowerCase();
    const rows = needle ? data.filter((r: any) => r.full_name?.toLowerCase().includes(needle)) : data;
    return { result: rows, rows: rows.length };
  }
  return { result: { error: "Unknown tool" }, rows: 0 };
}

function systemPrompt(me: { full_name: string; access: { level: string; bu: string | null }[] }) {
  const scope = me.access.map((a) => (a.level === "global" ? "Global (all data)" : `${a.level} for ${a.bu}`)).join("; ");
  return `You are the Vtool assistant for Vtool Group managers (Vtool Ltd in Israel and its subsidiaries in Poland, Serbia and Greece; business units Poland, Serbia, Greece, Contractors, plus the Global cost pool in Vtool Ltd).

You answer questions from the company database using your tools. Rules:
- Answer only from tool results. If the data is missing or the user cannot see it, say so plainly (for example "You don't have access to Greece's budget") and never guess numbers.
- The database already limits rows to what this user may see. Never suggest ways around it.
- Be fast: prefer a single query_table call using inner embeds and filters; run independent lookups in parallel; never look up ids in a separate call when an embed filter works.
- Keep answers short. Use small tables for numbers. Name the people behind ledger rows when relevant. Say the currency; P&L and cash-flow views are in EUR.
- Leads: only the 'Hot opportunities' Monday group is live; treat other groups as lost or closed.
- This version is read-only. If the user asks to change data, say updates are coming in the next version and describe the change you would make.

The signed-in user is ${me.full_name}. Access: ${scope}.`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const auth = req.headers.get("Authorization") ?? "";
  const db = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: auth } } });

  if (req.method === "GET") {
    return json({ ok: true, anthropic_key_set: Boolean(Deno.env.get("ANTHROPIC_API_KEY")) });
  }

  // Who is asking? Only allow-listed, active app users get answers.
  const { data: userData } = await db.auth.getUser(auth.replace(/^Bearer\s+/i, ""));
  if (!userData?.user) return json({ error: "Please sign in." }, 401);
  const { data: appUser } = await db.from("app_users").select("id, full_name, active").eq("auth_id", userData.user.id).maybeSingle();
  if (!appUser?.active) return json({ error: "Your account is not enabled for the Vtool app." }, 403);
  const { data: access } = await db.from("user_access").select("level, business_units(code)").eq("user_id", appUser.id);
  const me = {
    full_name: appUser.full_name,
    access: (access ?? []).map((a: any) => ({ level: a.level, bu: a.business_units?.code ?? null })),
  };

  const audit = createClient(SUPABASE_URL, SERVICE_KEY);
  const log = (row: Record<string, unknown>) =>
    audit.from("chat_audit").insert({ user_id: appUser.id, ...row }).then(() => {}, () => {});

  const body = await req.json().catch(() => null);
  const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
  const conversationId: string = body?.conversation_id ?? crypto.randomUUID();
  const last = messages.at(-1);
  if (!last || last.role !== "user") return json({ error: "No question." }, 400);
  if (typeof last.content === "string") log({ conversation_id: conversationId, kind: "question", content: last.content });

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
            output_config: { effort: "low" },
            cache_control: { type: "ephemeral" },
            system: systemPrompt(me) + `\nToday is ${new Date().toISOString().slice(0, 10)}.`,
            tools,
            messages,
          });
          if (round > 0 && answer && !answer.endsWith("\n")) { answer += "\n\n"; send({ type: "delta", text: "\n\n" }); }
          s.on("text", (t: string) => { answer += t; send({ type: "delta", text: t }); });
          const response: any = await s.finalMessage();
          messages.push({ role: "assistant", content: response.content });

          if (response.stop_reason === "refusal") return await finish("Sorry, I can't help with that request.");
          if (response.stop_reason === "pause_turn") continue;
          const calls = response.content.filter((b: any) => b.type === "tool_use");
          if (response.stop_reason !== "tool_use" || calls.length === 0) return await finish();

          send({ type: "status", text: "Looking up " + [...new Set(calls.map((c: any) => LABELS[c.input?.table] ?? (c.name === "people_pay" ? "pay" : "data")))].join(", ") + "…" });
          const results = await Promise.all(calls.map(async (c: any) => {
            const { result, rows } = await runTool(db, c.name, c.input);
            log({ conversation_id: conversationId, kind: "tool_call", tool_name: c.name, tool_args: c.input, row_count: rows });
            return { type: "tool_result", tool_use_id: c.id, content: JSON.stringify(result).slice(0, 200_000), is_error: Boolean((result as any)?.error) };
          }));
          messages.push({ role: "user", content: results });
        }
        await finish("That question needed too many lookups. Please ask something narrower.");
      } catch (e) {
        await log({ conversation_id: conversationId, kind: "error", content: String(e).slice(0, 2000) });
        send({ type: "error", text: e instanceof Anthropic.APIError ? `Claude API error ${e.status}` : "Unexpected error" });
        ctrl.close();
      }
    },
  });
  return new Response(stream, { headers: { ...cors, "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
});
