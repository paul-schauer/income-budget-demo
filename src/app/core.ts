/*
 * Core app: pay inputs, take-home results, budget items, tabs, persistence.
 * With a spouse or other income, the results card switches between the combined household and just
 * your paycheck (a per-browser choice, like the open tab).
 *
 * Feature modules (calendar, goals, spending, sync, ...) plug in through
 * App.register(). See the "Module API" section below. main.ts registers them, then calls start().
 * Nothing here touches the page until start(): tests import feature modules, which import this.
 */
import * as Tax from "../tax/tax";
import * as StateTax from "../tax/state-tax";
import type { IncomeType, LocalChoice, Period, Person, StateLocal, TaxInput, TaxResult } from "../tax/types";
import type {
  AppApi, AppContext, AppEvent, AppModule, AppState, BaseContext, BudgetItem, BudgetLine,
  Category, CategoryId, ExtraIncome, Income, Spouse, Tab,
} from "./types";

/** What each event's listeners receive. */
interface EventArg { save: AppState; render: AppContext }

const { PERIODS, PAY_PERIODS, CITIES, FILING_STATUSES } = Tax;
const STORAGE_KEY = "incomebudget:v1";
const TAB_KEY = "incomebudget:tab";
const PAY_VIEW_KEY = "incomebudget:payview";
const RECURRENCES: Period[] = ["weekly", "biweekly", "semimonthly", "monthly", "quarterly", "annual"];
const VIEW_PERIODS: Period[] = ["weekly", "biweekly", "semimonthly", "monthly", "annual"];
const TABS: Tab[] = ["paycheck", "budget", "calendar", "goals", "spending"];

const CATEGORIES: Category[] = [
  { id: "housing", name: "Housing", color: "#3b7dd8" },
  { id: "transport", name: "Transportation", color: "#d99a2b" },
  { id: "food", name: "Food", color: "#2f9e6e" },
  { id: "utilities", name: "Utilities", color: "#16a3b5" },
  { id: "debt", name: "Debt", color: "#d0685a" },
  { id: "savings", name: "Savings & investing", color: "#1f6f54" },
  { id: "subscriptions", name: "Subscriptions", color: "#8a63c9" },
  { id: "personal", name: "Personal & fun", color: "#d45c9a" },
  { id: "other", name: "Other", color: "#8b9690" },
];

const uid = () => Math.random().toString(36).slice(2, 10);

// A brand-new visitor starts blank. Real data lives in the browser (and the server when signed in).
const DEFAULT_INCOME: Income = {
  mode: "salary",
  salary: 0,
  hourlyRate: 0,
  hoursPerWeek: 40,
  filingStatus: "single",
  payPeriod: "biweekly",
  nextPayday: "",
  k401Percent: 0,
  k401Type: "traditional",
  k401Max: false,     // contribute the limit for your age instead of k401Percent
  birthYear: 0,       // 0 until entered; sets the 401(k) catch-up
  preTaxBenefits: 0,
  dependents: 0,
  otherDependents: 0,
  extraWithholding: 0,
  state: "",          // two-letter code; "" until chosen
  localId: "none",    // a local tax from the state's list, "custom", or "none"
  localResident: true,
  localRate: 0,       // percent, for localId "custom"
  withholdShortfall: false, // extra withholding = what employers' withholding misses (the switch beside that box)
};

// A spouse's pay only counts on a joint return.
const DEFAULT_SPOUSE: Spouse = {
  mode: "salary",
  salary: 0,
  hourlyRate: 0,
  hoursPerWeek: 40,
  payPeriod: "biweekly",
  k401Percent: 0,
  k401Type: "traditional",
  k401Max: false,
  birthYear: 0,
  preTaxBenefits: 0,
};

// Kinds of other income, and how each is taxed (see Tax.calculate).
const INCOME_KINDS: { id: IncomeType; name: string; hint: string }[] = [
  { id: "self", name: "Self-employment / 1099", hint: "Freelance, gig or business profit. Adds self-employment tax, and no tax is withheld." },
  { id: "w2", name: "Second job (W-2)", hint: "Wages from another employer, who withholds tax from it." },
  { id: "taxable", name: "Other taxable income", hint: "Interest, rental profit, unemployment and the like. Taxed as ordinary income, and usually not withheld." },
  { id: "nontaxable", name: "Not taxed", hint: "Child support, gifts, some disability benefits. Added to take-home as is." },
];

// One-tap starters on the Budget tab: they fill the add form, never add amounts on their own.
const BILL_IDEAS: { name: string; category: CategoryId; recurrence: Period }[] = [
  { name: "Rent", category: "housing", recurrence: "monthly" },
  { name: "Mortgage", category: "housing", recurrence: "monthly" },
  { name: "Groceries", category: "food", recurrence: "weekly" },
  { name: "Car payment", category: "transport", recurrence: "monthly" },
  { name: "Gas", category: "transport", recurrence: "weekly" },
  { name: "Car insurance", category: "transport", recurrence: "monthly" },
  { name: "Electric", category: "utilities", recurrence: "monthly" },
  { name: "Phone", category: "utilities", recurrence: "monthly" },
  { name: "Internet", category: "utilities", recurrence: "monthly" },
  { name: "Student loan", category: "debt", recurrence: "monthly" },
  { name: "Credit card", category: "debt", recurrence: "monthly" },
  { name: "Streaming", category: "subscriptions", recurrence: "monthly" },
  { name: "Savings", category: "savings", recurrence: "monthly" },
];

// ---------- Module API ----------
//
// App.register({
//   id: "goals",                    // unique; also the tab name if it owns a tab
//   stateKey: "goals",              // optional top-level key in state this module owns
//   defaults: () => [],             // initial (empty) value for state[stateKey]
//   sanitize: (raw) => clean,       // validate state[stateKey] from storage / import / server
//   init: (ctx) => {},              // once, after state loads; attach event listeners here
//   render: (ctx) => {},            // on every change; ctx described in buildContext()
//   budgetLines: (ctx) => [],       // optional read-only budget rows:
//                                   //   [{ id, name, annual, category, tab, note }]
// });
//
// App.state()           current state object (mutate, then App.commit())
// App.commit()          save + re-render after mutating state
// App.replaceState(obj, { markDirty }) load a whole state (used by sync/import)
// App.on(event, fn)     events: "save" (state), "render" (ctx)
// App.util              helpers: money, pct, esc, parseNum, uid, options, category, ...

const modules: AppModule[] = [];
const listeners: { [E in AppEvent]: ((arg: EventArg[E]) => void)[] } = { save: [], render: [] };
// null until init() loads it; nothing reads it before then (render() waits for `ready`).
let state = null as unknown as AppState;
let ready = false;

function emit<E extends AppEvent>(event: E, arg: EventArg[E]): void {
  for (const fn of listeners[event]) {
    try { fn(arg); } catch (err) { console.error(`[${event} listener]`, err); }
  }
}

function defaultState(): AppState {
  const s: AppState = {
    updatedAt: 0,
    income: { ...DEFAULT_INCOME },
    view: null, // budget view period; null = follow pay frequency
    sort: { key: null, dir: "asc" },
    items: [],
    spouse: { ...DEFAULT_SPOUSE },
    extraIncome: [],
  };
  for (const m of modules) if (m.stateKey) s[m.stateKey] = m.defaults ? m.defaults() : null;
  return s;
}

// ---------- State & persistence ----------

function load(): AppState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) return sanitize(JSON.parse(raw));
  } catch (_) { /* storage unavailable or corrupt */ }
  return defaultState();
}

/** A day of the month, 1-31, or null. */
function clampDay(v: unknown): number | null {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n >= 1 && n <= 31 ? n : null;
}

/**
 * Check a whole saved document (storage, import, server sync) and fill in anything missing.
 * @param input  unvalidated JSON
 */
function sanitize(input: unknown): AppState {
  const s = defaultState();
  const data = input && typeof input === "object" ? (input as Record<string, unknown>) : null;
  if (data) {
    Object.assign(s.income, pick(data.income, Object.keys(s.income)));
    // Data saved before states existed was Michigan-only, with a Michigan city.
    if (data.income && typeof data.income === "object") {
      const inc = data.income as Record<string, unknown>;
      if (!("state" in inc)) s.income.state = "MI";
      if ("cityId" in inc && !("localId" in inc)) {
        s.income.localId = (inc.cityId || "none") as string; // a non-string is reset below
        s.income.localResident = inc.cityResident !== false;
      }
    }
    Object.assign(s.spouse, pick(data.spouse, Object.keys(s.spouse)));
    if (Array.isArray(data.extraIncome)) {
      s.extraIncome = data.extraIncome
        .filter((x) => x && typeof x.name === "string")
        .slice(0, 50)
        .map((x) => ({
          id: String(x.id || uid()),
          name: x.name.slice(0, 60),
          amount: Math.max(0, Number(x.amount) || 0),
          recurrence: RECURRENCES.includes(x.recurrence) ? x.recurrence : "monthly",
          type: INCOME_KINDS.some((k) => k.id === x.type) ? x.type : "taxable",
          owner: x.owner === "spouse" ? "spouse" : "you",
        }));
    }
    if (Number.isFinite(Number(data.updatedAt))) s.updatedAt = Number(data.updatedAt);
    if (isOneOf(VIEW_PERIODS, data.view)) s.view = data.view;
    if (data.sort && typeof data.sort === "object") {
      const sort = data.sort as Record<string, unknown>;
      // sortedItems() ignores a key it doesn't know.
      s.sort = { key: (sort.key || null) as string | null, dir: sort.dir === "desc" ? "desc" : "asc" };
    }
    if (Array.isArray(data.items)) {
      s.items = data.items
        .filter((i) => i && typeof i.name === "string")
        .map((i) => ({
          id: String(i.id || uid()),
          name: i.name.slice(0, 60),
          amount: Math.max(0, Number(i.amount) || 0),
          recurrence: RECURRENCES.includes(i.recurrence) ? i.recurrence : "monthly",
          category: CATEGORIES.some((c) => c.id === i.category) ? i.category : "other",
          dueDay: clampDay(i.dueDay),
        }));
    }
    for (const m of modules) {
      if (!m.stateKey || !(m.stateKey in data)) continue;
      try { s[m.stateKey] = m.sanitize ? m.sanitize(data[m.stateKey]) : data[m.stateKey]; }
      catch (err) { console.error(`[${m.id} sanitize]`, err); }
    }
  }
  if (!PAY_PERIODS.includes(s.income.payPeriod)) s.income.payPeriod = "biweekly";
  if (typeof s.income.state !== "string" || (s.income.state && !StateTax.get(s.income.state))) s.income.state = "";
  if (typeof s.income.localId !== "string") s.income.localId = "none";
  s.income.localResident = s.income.localResident !== false;
  s.income.withholdShortfall = s.income.withholdShortfall === true;
  for (const who of [s.income, s.spouse]) {
    who.k401Max = who.k401Max === true;
    who.birthYear = ageOf(who.birthYear) === undefined ? 0 : Number(who.birthYear);
  }
  if (!PAY_PERIODS.includes(s.spouse.payPeriod)) s.spouse.payPeriod = "biweekly";
  if (!["salary", "hourly"].includes(s.spouse.mode)) s.spouse.mode = "salary";
  if (!["traditional", "roth"].includes(s.spouse.k401Type)) s.spouse.k401Type = "traditional";
  if (typeof s.income.nextPayday !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s.income.nextPayday)) s.income.nextPayday = "";
  return s;
}

/** The listed keys obj has, copied to a new object. */
function pick(obj: unknown, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (obj && typeof obj === "object") for (const k of keys) if (k in obj) out[k] = (obj as Record<string, unknown>)[k];
  return out;
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;
function persistLocal() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (_) { /* ignore */ }
}
function save() {
  state.updatedAt = Date.now();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(persistLocal, 150);
  emit("save", state);
}

// ---------- Helpers ----------

/** querySelector for elements the page is known to contain. */
const $ = <E extends Element = HTMLElement>(sel: string, el: ParentNode = document): E => el.querySelector(sel) as E;
const $$ = <E extends Element = HTMLElement>(sel: string, el: ParentNode = document): E[] => Array.from(el.querySelectorAll(sel)) as E[];
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const money = (n: number) => usd.format(Math.abs(n) < 0.005 ? 0 : n);
/**
 * @param n  a fraction: 0.25 is "25.0%"
 * @param d  decimal places
 */
const pct = (n: number, d = 1) => `${(n * 100).toFixed(d)}%`;
/** NaN when it isn't a number */
const parseNum = (v: unknown) => {
  const n = parseFloat(String(v).replace(/[$,\s]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" } as Record<string, string>)[c]);
/** A missing or unknown id gets "Other". */
const category = (id?: string | null) => CATEGORIES.find((c) => c.id === id) || CATEGORIES[CATEGORIES.length - 1];
const viewPeriod = () => state.view || state.income.payPeriod;
const annualOf = (item: { amount: number; recurrence: Period }) => item.amount * PERIODS[item.recurrence].perYear;
const ordinal = (n: number) => {
  const s = ["th", "st", "nd", "rd"], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

/** `list.includes(v)`, and tells the type checker v is one of list's values. */
function isOneOf<T>(list: readonly T[], v: unknown): v is T {
  return (list as readonly unknown[]).includes(v);
}

/**
 * state.income or state.spouse as a plain record: inputs name their field in data-field /
 * data-sfield, so those reads and writes go by a name from the page.
 */
const fields = (obj: Income | Spouse): Record<string, unknown> => (obj as object) as Record<string, unknown>;

function grossAnnual() {
  const inc = state.income;
  return inc.mode === "hourly" ? (Number(inc.hourlyRate) || 0) * (Number(inc.hoursPerWeek) || 0) * 52 : Number(inc.salary) || 0;
}

function spouseGross() {
  const sp = state.spouse;
  return sp.mode === "hourly" ? (Number(sp.hourlyRate) || 0) * (Number(sp.hoursPerWeek) || 0) * 52 : Number(sp.salary) || 0;
}

const isJoint = () => state.income.filingStatus === "mfj";

/** Age at the end of the tax year, which is what the 401(k) catch-up goes by; undefined for a missing or unlikely year. */
function ageOf(birthYear: unknown): number | undefined {
  const y = Number(birthYear);
  return Number.isInteger(y) && y >= 1900 && y <= Tax.TAX_YEAR ? Tax.TAX_YEAR - y : undefined;
}

/** A state's local tax entry by id, or null (for "none", "custom" or an id the state doesn't have). */
function findLocal(stateCode: string, localId: string): StateLocal | null {
  const d = StateTax.get(stateCode);
  return (d && (d.locals || []).find((l) => l.id === localId)) || null;
}

/**
 * Your local tax as the engine takes it. The resident / nonresident switch shows only where it changes
 * the tax, so a "nonresident" left over from an earlier city counts only where you can see it.
 */
export function localChoice(inc: Pick<Income, "state" | "localId" | "localResident" | "localRate">): LocalChoice {
  const asks = StateTax.asksResidency(findLocal(inc.state, inc.localId));
  return { id: inc.localId, resident: !asks || inc.localResident !== false, customRate: Number(inc.localRate) || 0 };
}

function taxInput(): TaxInput {
  const inc = state.income;
  const sp = state.spouse;
  return {
    grossAnnual: grossAnnual(),
    filingStatus: inc.filingStatus,
    k401Percent: Number(inc.k401Percent) || 0,
    k401Type: inc.k401Type,
    k401Max: inc.k401Max,
    age: ageOf(inc.birthYear),
    preTaxBenefits: Number(inc.preTaxBenefits) || 0,
    dependents: Number(inc.dependents) || 0,
    otherDependents: Number(inc.otherDependents) || 0,
    extraWithholdingAnnual: (Number(inc.extraWithholding) || 0) * PERIODS[inc.payPeriod].perYear,
    withholdShortfall: inc.withholdShortfall,
    state: inc.state,
    local: localChoice(inc),
    spouse: isJoint() ? {
      grossAnnual: spouseGross(),
      k401Percent: Number(sp.k401Percent) || 0,
      k401Type: sp.k401Type,
      k401Max: sp.k401Max,
      age: ageOf(sp.birthYear),
      preTaxBenefits: Number(sp.preTaxBenefits) || 0,
    } : null,
    otherIncome: state.extraIncome.map((x) => ({
      type: x.type,
      annual: x.amount * PERIODS[x.recurrence].perYear,
      owner: isJoint() ? x.owner : "you",
    })),
  };
}

const ICONS = {
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  del: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
  ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
};

/** <option> tags for [value, label] pairs. */
function options(list: [string | number, string][], selected?: string | number | null) {
  return list.map(([v, label]) => `<option value="${esc(v)}"${String(v) === String(selected) ? " selected" : ""}>${esc(label)}</option>`).join("");
}

// ---------- Tabs ----------

let activeTab: Tab = "paycheck";
/** @param tab  anything but a tab name opens "paycheck" */
function switchTab(tab: string | undefined, { focus = false }: { focus?: boolean } = {}) {
  if (!isOneOf(TABS, tab)) tab = "paycheck";
  activeTab = tab as Tab;
  for (const b of $$(".tabs [data-tab]")) {
    const on = b.dataset.tab === tab;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  }
  for (const p of $$("[data-panel]")) p.hidden = p.dataset.panel !== tab;
  try { localStorage.setItem(TAB_KEY, tab); } catch (_) { /* ignore */ }
  if (location.hash.slice(1) !== tab) history.replaceState(null, "", `#${tab}`);
}

function setupTabs() {
  const nav = $(".tabs");
  nav.addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const b: HTMLElement | null = e.target.closest("[data-tab]");
    if (b) switchTab(b.dataset.tab);
  });
  nav.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    const i = TABS.indexOf(activeTab) + (e.key === "ArrowRight" ? 1 : -1);
    switchTab(TABS[(i + TABS.length) % TABS.length], { focus: true });
  });
  document.addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const link: HTMLElement | null = e.target.closest("[data-goto]");
    if (!link) return;
    e.preventDefault();
    switchTab(link.dataset.goto);
    window.scrollTo({ top: 0 });
    // data-goto-focus="<selector>" puts the cursor where the user needs to type next, opening a
    // collapsed section (More W-4 options) and scrolling down to it if it's below the fold.
    const target = link.dataset.gotoFocus && (document.querySelector(link.dataset.gotoFocus) as HTMLElement | null);
    if (target) {
      const section = target.closest("details");
      if (section) section.open = true;
      target.focus({ preventScroll: true });
      if (target.getBoundingClientRect().bottom > window.innerHeight) target.scrollIntoView({ block: "center" });
    }
  });
  window.addEventListener("hashchange", () => switchTab(location.hash.slice(1)));
  let initial = location.hash.slice(1);
  if (!isOneOf(TABS, initial)) { try { initial = localStorage.getItem(TAB_KEY) || ""; } catch (_) { initial = ""; } }
  switchTab(initial);
}

// ---------- Inputs ----------

/**
 * Whether a number field's value is out of range: a 401(k) % over 100, or an unlikely birth year once all
 * four digits are in (fewer digits are still being typed).
 */
function outOfRange(field: string, raw: string, n: number) {
  if (field === "k401Percent") return n > 100;
  if (field === "birthYear") return raw.trim().length >= 4 && ageOf(n) === undefined;
  return false;
}

function setupInputs() {
  $("#taxYearBadge").textContent = `Tax year ${Tax.TAX_YEAR}`;
  $("#filingStatus").innerHTML = options(FILING_STATUSES.map((f) => [f.id, f.name]));
  $("#payPeriod").innerHTML = options(PAY_PERIODS.map((p) => [p, `${PERIODS[p].label} (${PERIODS[p].perYear}/yr)`]));
  $("#stateCode").innerHTML = `<option value="">Choose your state</option>` + options(StateTax.list().map((st) => [st.code, st.name]));
  $("#spousePayPeriod").innerHTML = options(PAY_PERIODS.map((p) => [p, `${PERIODS[p].label} (${PERIODS[p].perYear}/yr)`]));
  renderLocalOptions();
  $("#newRecurrence").innerHTML = options(RECURRENCES.map((r) => [r, PERIODS[r].label]), "monthly");
  $("#newCategory").innerHTML = options(CATEGORIES.map((c) => [c.id, c.name]), "other");
  $("#viewSeg").innerHTML = VIEW_PERIODS.map((p) => `<button type="button" data-value="${p}">${PERIODS[p].label}</button>`).join("");

  refreshInputs();

  for (const el of $$("input[data-field], select[data-field]") as (HTMLInputElement | HTMLSelectElement)[]) {
    el.addEventListener("input", () => {
      const f = el.dataset.field as string;
      if (el.tagName === "SELECT") {
        fields(state.income)[f] = el.value;
        if (f === "payPeriod") state.view = null;
        if (f === "state") { state.income.localId = "none"; state.income.localResident = true; renderLocalOptions(); }
      } else if (el.type === "date") {
        fields(state.income)[f] = el.value || "";
      } else {
        const n = parseNum(el.value);
        const bad = el.value.trim() !== "" && (!Number.isFinite(n) || n < 0 || outOfRange(f, el.value, n));
        el.classList.toggle("invalid", bad);
        if (bad) return;
        fields(state.income)[f] = el.value.trim() === "" ? 0 : n;
      }
      commit();
    });
  }

  for (const seg of $$(".seg[data-field]")) {
    seg.addEventListener("click", (e) => {
      if (!(e.target instanceof Element)) return;
      const btn: HTMLElement | null = e.target.closest("button[data-value]");
      if (!btn) return;
      const f = seg.dataset.field as string;
      fields(state.income)[f] = f === "localResident" ? btn.dataset.value === "true" : btn.dataset.value;
      commit();
    });
  }

  // Spouse's pay (data-sfield="...").
  for (const el of $$("input[data-sfield], select[data-sfield]") as (HTMLInputElement | HTMLSelectElement)[]) {
    el.addEventListener("input", () => {
      const f = el.dataset.sfield as string;
      if (el.tagName === "SELECT") { fields(state.spouse)[f] = el.value; commit(); return; }
      const n = parseNum(el.value);
      const bad = el.value.trim() !== "" && (!Number.isFinite(n) || n < 0 || outOfRange(f, el.value, n));
      el.classList.toggle("invalid", bad);
      if (bad) return;
      fields(state.spouse)[f] = el.value.trim() === "" ? 0 : n;
      commit();
    });
  }
  for (const seg of $$(".seg[data-sfield]")) {
    seg.addEventListener("click", (e) => {
      if (!(e.target instanceof Element)) return;
      const btn: HTMLElement | null = e.target.closest("button[data-value]");
      if (!btn) return;
      fields(state.spouse)[seg.dataset.sfield as string] = btn.dataset.value;
      commit();
    });
  }

  $("#viewSeg").addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const btn: HTMLElement | null = e.target.closest("button[data-value]");
    if (!btn) return;
    // The buttons are VIEW_PERIODS.
    state.view = btn.dataset.value === state.income.payPeriod ? null : (btn.dataset.value as Period);
    commit();
  });

  $("#withholdShortfall").addEventListener("change", (e) => {
    state.income.withholdShortfall = (e.target as HTMLInputElement).checked;
    commit();
  });
  $("#k401Max").addEventListener("change", (e) => {
    state.income.k401Max = (e.target as HTMLInputElement).checked;
    commit();
  });
  $("#spouseK401Max").addEventListener("change", (e) => {
    state.spouse.k401Max = (e.target as HTMLInputElement).checked;
    commit();
  });

  try { if (localStorage.getItem(PAY_VIEW_KEY) === "mine") payView = "mine"; } catch (_) { /* ignore */ }
  $("#payViewSeg").addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const btn: HTMLElement | null = e.target.closest("button[data-value]");
    if (!btn) return;
    payView = btn.dataset.value === "mine" ? "mine" : "combined";
    try { localStorage.setItem(PAY_VIEW_KEY, payView); } catch (_) { /* ignore */ }
    render(); // a display choice: nothing to save or sync
  });

  $("#periodChips").addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const chip: HTMLElement | null = e.target.closest("[data-period]");
    if (!chip) return;
    const p = chip.dataset.period;
    if (isOneOf(PAY_PERIODS, p)) {
      state.income.payPeriod = p;
      state.view = null;
      ($("#payPeriod") as HTMLSelectElement).value = p;
    } else {
      state.view = p as Period; // the chips are VIEW_PERIODS
    }
    commit();
  });
}

function syncSegments() {
  for (const seg of $$(".seg[data-field]")) {
    const val = String(fields(state.income)[seg.dataset.field as string]);
    for (const b of $$("button", seg)) {
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(b.dataset.value === val));
    }
  }
  for (const el of $$("[data-show]")) el.hidden = el.dataset.show !== state.income.mode;
  for (const seg of $$(".seg[data-sfield]")) {
    const val = String(fields(state.spouse)[seg.dataset.sfield as string]);
    for (const b of $$("button", seg)) {
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(b.dataset.value === val));
    }
  }
  for (const el of $$("[data-sshow]")) el.hidden = el.dataset.sshow !== state.spouse.mode;
  $("#spouseBox").hidden = !isJoint();
  $("#incOwnerField").hidden = !isJoint();

  // Local tax: the rate box for "Other", and the residency switch where the rate depends on it.
  const local = currentLocal();
  $("#localRateField").hidden = state.income.localId !== "custom";
  $("#residencySeg").hidden = !StateTax.asksResidency(local);
}

/** The selected local tax entry from the state's list, or null. */
function currentLocal(): StateLocal | null {
  return findLocal(state.income.state, state.income.localId);
}

function renderLocalOptions() {
  const d = StateTax.get(state.income.state);
  const locals = ((d && d.locals) || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  const pctOf = (v: number | undefined) => `${+(Number(v) * 100).toFixed(3)}%`;
  const label = (l: StateLocal) => {
    if (l.type === "mi-city" || l.type === "rate-on-wages") return `${l.name} (${pctOf(l.resident ?? l.rate)}${l.nonresident != null ? ` / ${pctOf(l.nonresident)}` : ""})`;
    if (l.type === "rate-on-state-taxable") return `${l.name} (${pctOf(l.rate ?? l.resident)})`;
    return l.name;
  };
  const valid = state.income.localId === "custom" || locals.some((l) => l.id === state.income.localId);
  if (!valid) state.income.localId = "none";
  $("#localId").innerHTML = options([["none", "None"], ...locals.map((l) => [l.id, label(l)] satisfies [string, string]), ["custom", "Other (enter a rate)"]], state.income.localId);
}

function refreshInputs() {
  for (const el of $$("input[data-field], select[data-field]") as (HTMLInputElement | HTMLSelectElement)[]) {
    if (document.activeElement === el) continue;
    const v = fields(state.income)[el.dataset.field as string];
    // Blank instead of "0" so a new visitor sees empty fields with a 0 placeholder.
    el.value = v === 0 && el.dataset.field !== "hoursPerWeek" ? "" : String(v ?? "");
    el.classList.remove("invalid");
  }
  for (const el of $$("input[data-sfield], select[data-sfield]") as (HTMLInputElement | HTMLSelectElement)[]) {
    if (document.activeElement === el) continue;
    const v = fields(state.spouse)[el.dataset.sfield as string];
    el.value = v === 0 && el.dataset.sfield !== "hoursPerWeek" ? "" : String(v ?? "");
    el.classList.remove("invalid");
  }
  renderLocalOptions();
  const adv = $("#moreOptions") as HTMLDetailsElement | null;
  if (adv && (state.income.extraWithholding > 0 || state.income.otherDependents > 0 || state.income.withholdShortfall)) adv.open = true;
  syncSegments();
}

// ---------- Rendering ----------

function buildContext(): AppContext {
  const r = Tax.calculate(taxInput());
  const pay = state.income.payPeriod;
  const base: BaseContext & Partial<AppContext> = {
    state,
    result: r,
    taxInput: taxInput(),
    payPeriod: pay,
    perYear: PERIODS[pay].perYear,
    viewPeriod: viewPeriod(),
    viewPerYear: PERIODS[viewPeriod()].perYear,
    netAnnual: r.net,
    itemsAnnual: state.items.reduce((s, i) => s + annualOf(i), 0),
    activeTab,
  };
  const extras: BudgetLine[] = [];
  for (const m of modules) {
    if (!m.budgetLines) continue;
    try {
      for (const line of m.budgetLines(base) || []) {
        if (line && Number.isFinite(line.annual) && line.annual > 0) extras.push({ source: m.id, ...line });
      }
    } catch (err) { console.error(`[${m.id} budgetLines]`, err); }
  }
  base.extras = extras;
  base.extrasAnnual = extras.reduce((s, l) => s + l.annual, 0);
  base.budgetAnnual = base.itemsAnnual + base.extrasAnnual;
  base.leftAnnual = r.net - base.budgetAnnual;
  return base as AppContext; // complete now
}

function render() {
  if (!ready) return;
  syncSegments();
  const ctx = buildContext();
  renderPaycheck(ctx);
  renderIncome();
  renderBudget(ctx);
  for (const m of modules) {
    if (!m.render) continue;
    try { m.render(ctx); } catch (err) { console.error(`[${m.id} render]`, err); }
  }
  emit("render", ctx);
}

type PayView = "combined" | "mine";
/** The results card with a spouse or other income: the household's, or just your paycheck. */
let payView: PayView = "combined";

/** The amounts a results card shows: the household's, or one paycheck's. */
interface PayFigures {
  gross: number; benefits: number; k401: number; net: number;
  /** what's owed for the year */
  taxes: number;
  /** what paychecks take, extra withholding included */
  paycheckTaxes: number;
  federal: number; extraWithholding: number; socialSecurity: number; medicare: number; seTax: number;
  stateTax: number; localTax: number;
  payrollItems: { name: string; amount: number }[];
}

function householdFigures(r: TaxResult): PayFigures {
  return {
    gross: r.gross, benefits: r.benefits, k401: r.k401, net: r.net, taxes: r.taxes, paycheckTaxes: r.withholding.taxes,
    federal: r.withholding.federal, extraWithholding: r.extraWithholding, socialSecurity: r.socialSecurity,
    medicare: r.withholding.medicare, seTax: r.seTax, stateTax: r.stateTax, localTax: r.localTax, payrollItems: r.payrollItems,
  };
}

/** One person's paycheck: federal tax and Medicare as their employer withholds them. */
function paycheckFigures(p: Person): PayFigures {
  return {
    gross: p.gross, benefits: p.benefits, k401: p.k401, net: p.net, taxes: p.taxes,
    paycheckTaxes: p.gross - p.benefits - p.k401 - p.net,
    federal: p.withheld.federal, extraWithholding: p.extraWithholding, socialSecurity: p.socialSecurity,
    medicare: p.withheld.medicare, seTax: 0, stateTax: p.state, localTax: p.local, payrollItems: p.payrollItems,
  };
}

function renderPaycheck(ctx: AppContext) {
  const r = ctx.result;
  const you = r.people[0];
  const partner = r.people[1] || null;
  const pay = ctx.payPeriod;
  const per = ctx.perYear;
  const spPer = PERIODS[state.spouse.payPeriod].perYear;

  // No pay entered yet: show the getting-started panel instead of a page of $0.00.
  const empty = r.gross <= 0;
  $("#welcome").hidden = !empty;
  $("#resultsBody").hidden = empty;
  $("#bonusRoot").hidden = empty || you.gross <= 0;
  renderStateHint(r);
  renderWithholding(r);
  renderK401(you, "you");
  renderK401(partner, "spouse");
  if (empty) return;

  // Just your paycheck: show it per paycheck. A spouse or other income: show the household per month,
  // unless you've switched to just your paycheck.
  const household = !!partner || r.extras.gross > 0;
  const canSplit = household && you.gross > 0;
  const mine = canSplit && payView === "mine";
  const combined = household && !mine;
  const seg = $("#payViewSeg");
  seg.hidden = !canSplit;
  for (const b of $$("button", seg)) {
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(b.dataset.value === (mine ? "mine" : "combined")));
  }
  const v = mine ? paycheckFigures(you) : householdFigures(r);
  const colPer = combined ? 12 : per;
  const p = (annual: number) => annual / colPer;

  if (combined) {
    $("#takeHomeLabel").textContent = "Household take-home per month";
    $("#takeHome").textContent = money(r.net / 12);
    const parts = [];
    if (you.gross > 0) parts.push(`Your ${PERIODS[pay].label.toLowerCase()} paycheck ${money(you.net / per)}`);
    if (partner) parts.push(`Spouse's ${PERIODS[state.spouse.payPeriod].label.toLowerCase()} paycheck ${money(partner.net / spPer)}`);
    if (r.extras.gross > 0) parts.push(`Other income ${money(r.extras.net / 12)}/mo after tax`);
    $("#paychecksNote").textContent = parts.join(" · ");
  } else {
    $("#takeHomeLabel").textContent = mine ? `Your ${PERIODS[pay].label.toLowerCase()} take-home` : `${PERIODS[pay].label} take-home`;
    $("#takeHome").textContent = money(v.net / per);
    $("#paychecksNote").textContent = `${per} paychecks a year · ${money(you.gross / per)} gross each`;
  }

  const raiseNote = $("#raiseNote");
  raiseNote.hidden = you.gross <= 0;
  if (you.gross > 0) {
    const raise = Tax.raiseImpact(ctx.taxInput, 1000);
    raiseNote.innerHTML = `A <strong>$1,000</strong> raise adds <strong>${money(raise)}</strong>/yr to take-home, or <strong>${money(raise / per)}</strong> per paycheck.`;
  }

  const stats = [
    [combined ? "Household take-home / yr" : mine ? "Your take-home / yr" : "Annual take-home", money(v.net)],
    [mine ? "Your taxes / yr" : "Annual taxes", money(v.taxes)],
    ["Effective tax rate", pct(v.gross > 0 ? v.taxes / v.gross : 0)],
    ["Federal bracket", pct(r.federalMarginal, 0)],
  ];
  $("#stats").innerHTML = stats.map(([k, val]) => `<div class="stat"><div class="k">${k}</div><div class="v">${val}</div></div>`).join("");

  const stateNote = $("#stateNote");
  stateNote.hidden = !!state.income.state;
  if (!state.income.state) {
    stateNote.innerHTML = `State income tax isn't included yet. <button type="button" class="linklike" data-goto="paycheck" data-goto-focus="#stateCode">Choose your state</button>`;
  }
  const setAside = $("#setAsideNote");
  setAside.hidden = !(r.extras.setAside >= 1);
  if (!setAside.hidden) {
    setAside.innerHTML = `No tax is withheld from your self-employment or other taxable income. Set aside about <b>${money(r.extras.setAside / 12)}</b> a month (${money(r.extras.setAside)} a year), or pay quarterly estimated taxes.`;
  }

  // The budget is the household's, so just your paycheck ends at take-home.
  type Slice = [label: string, annual: number, color: string];
  const rest: Slice[] = mine ? [["Take-home", Math.max(0, v.net), "var(--c-left)"]] : [
    ["Budget", Math.min(ctx.budgetAnnual, Math.max(0, r.net)), "var(--c-bud)"],
    ["Left over", Math.max(0, ctx.leftAnnual), "var(--c-left)"],
  ];
  const flow = ([
    ["Taxes", v.paycheckTaxes, "var(--c-tax)"],
    ["401(k)", v.k401, "var(--c-ret)"],
    ["Benefits", v.benefits, "var(--c-ben)"],
    ...rest,
  ] satisfies Slice[]).filter(([, amt]) => amt > 0.005);
  const total = v.gross || 1;
  $("#flowHead").textContent = combined ? "Where the household's money goes" : "Where each paycheck goes";
  $("#flowBar").innerHTML = flow.map(([k, amt, c]) => `<span style="width:${(amt / total) * 100}%;background:${c}" title="${k}: ${money(p(amt))}"></span>`).join("");
  $("#flowBar").setAttribute("aria-label", flow.map(([k, amt]) => `${k} ${pct(amt / total, 0)}`).join(", "));
  $("#flowLegend").innerHTML = flow.map(([k, amt, c]) => `<li><span class="dot" style="background:${c}"></span>${k} <b>${money(p(amt))}</b> <span>${pct(amt / total, 0)}</span></li>`).join("");

  $("#bdTitleHead").textContent = combined ? "Household" : "Per paycheck";
  $("#bdPeriodHead").textContent = combined ? "Monthly" : PERIODS[pay].label;
  const shown = mine ? [you] : r.people;
  const k401Label = !(combined && partner) && you.isRoth ? "Roth 401(k)" : "401(k)";
  const k401Notes = [
    shown.some((x) => x.k401Capped) && "capped at limit",
    shown.every((x) => (x.role === "you" ? state.income : state.spouse).k401Max) && "max",
    shown.some((x) => !x.isRoth && x.k401Roth > 0.005) && "incl. Roth catch-up",
  ].filter((x): x is string => !!x);
  const sd = StateTax.get(r.state.code);
  const stateNoteText = !sd ? "" : sd.kind === "none" ? "no income tax" : sd.kind === "flat" ? `${+(Number(sd.rate) * 100).toFixed(3)}%` : "graduated";
  // On a joint return your paycheck carries a share of the state and local tax, split by wages.
  const share = mine && partner ? "your share" : null;
  const rows: [label: string, amount: number, minus: boolean, note?: string | null][] = [];
  if (combined) {
    if (you.gross > 0) rows.push(["Your pay", you.gross, false]);
    if (partner) rows.push(["Spouse's pay", partner.gross, false]);
    if (r.extras.gross > 0) rows.push(["Other income", r.extras.gross, false]);
  } else {
    rows.push(["Gross pay", v.gross, false]);
  }
  if (v.benefits > 0) rows.push(["Pre-tax benefits", -v.benefits, true]);
  if (v.k401 > 0) rows.push([k401Label, -v.k401, true, k401Notes.join(" · ") || null]);
  // Federal tax and Medicare as paychecks take them; the withholding note says what's left to settle.
  const owedFederal = mine ? you.federal : r.federal;
  const fedNotes = [!mine && r.childCredit > 0 && `after ${money(r.childCredit)} in credits`, Math.abs(v.federal - owedFederal) >= 1 && "as withheld"]
    .filter((x): x is string => !!x);
  rows.push(["Federal income tax", -v.federal, true, fedNotes.join(" · ") || null]);
  if (v.extraWithholding > 0.005) rows.push(["Extra federal withholding", -v.extraWithholding, true, "W-4 4(c)"]);
  rows.push(["Social Security", -v.socialSecurity, true, "6.2%"]);
  rows.push(["Medicare", -v.medicare, true, "1.45%"]);
  if (v.seTax > 0) rows.push(["Self-employment tax", -v.seTax, true, "15.3%"]);
  if (r.state.code) rows.push([`${esc(r.state.name)} income tax`, -v.stateTax, true, [stateNoteText, share].filter(Boolean).join(" · ")]);
  const localRate = r.local.rate != null && r.local.rate > 0 ? `${+(r.local.rate * 100).toFixed(3)}%` : null;
  if (r.local.id !== "none") rows.push([`${esc(r.local.name || "Local")} tax`, -v.localTax, true, [localRate, share].filter(Boolean).join(" · ") || null]);
  for (const item of v.payrollItems) if (item.amount > 0.005) rows.push([esc(item.name), -item.amount, true]);
  $("#breakdown tbody").innerHTML = rows.map(([label, amt, minus, note]) =>
    `<tr class="${minus ? "minus" : ""}"><td>${label}${note ? `<span class="rate">${note}</span>` : ""}</td><td class="num">${money(p(amt))}</td><td class="num">${money(amt)}</td></tr>`
  ).join("");
  $("#breakdown tfoot").innerHTML = `<tr><td>Take-home pay</td><td class="num">${money(p(v.net))}</td><td class="num">${money(v.net)}</td></tr>`;

  const chipPeriods: Period[] = ["weekly", "biweekly", "semimonthly", "monthly", "annual"];
  $("#periodChips").innerHTML = chipPeriods.map((cp) =>
    `<button type="button" class="chip" data-period="${cp}" aria-pressed="${cp === ctx.viewPeriod}"><div class="k">${PERIODS[cp].label}</div><div class="v">${money(v.net / PERIODS[cp].perYear)}</div></button>`
  ).join("");

  const notes = (r.state.notes || []).map(esc).join(" ");
  const rough = r.state.unverified ? ` ${esc(r.state.name)}'s figures haven't been checked against official 2026 sources yet.` : "";
  const yours = mine
    ? ` This is your paycheck alone${partner && (r.state.code || r.local.id !== "none") ? ", with a share of the household's state and local tax split by wages" : ""}. The Budget tab uses the combined take-home.`
    : "";
  $("#resultsFine").innerHTML = `Estimate only, not tax advice. Uses ${Tax.TAX_YEAR} federal${r.state.name ? ` and ${esc(r.state.name)}` : ""} rates with the standard deduction.${yours}${notes ? ` ${notes}` : ""}${rough}`;
}

/**
 * The 401(k) fields for you or your spouse. With "Max it out" checked, the % box is locked and shows the
 * share of pay the max comes to (the % entered comes back when it's unchecked), and the hint says what
 * the max is: the pre-tax limit for your age (see Tax.calculate).
 * @param p  that person's paycheck, or null when they have no pay entered
 */
function renderK401(p: Person | null, who: "you" | "spouse") {
  const src = who === "you" ? state.income : state.spouse;
  const pctEl = $(who === "you" ? "#k401Percent" : "#spouseK401") as HTMLInputElement;
  const hint = $(who === "you" ? "#k401Hint" : "#spouseHint");
  const on = src.k401Max;
  ($(who === "you" ? "#k401Max" : "#spouseK401Max") as HTMLInputElement).checked = on;
  if (on) {
    pctEl.value = p && p.gross > 0 ? String(+((p.k401 / p.gross) * 100).toFixed(2)) : "";
    pctEl.classList.remove("invalid");
  } else if (pctEl.disabled) {
    pctEl.value = src.k401Percent ? String(src.k401Percent) : "";
  }
  pctEl.disabled = on;

  hint.classList.remove("warn");
  if (!p || p.gross <= 0) { hint.textContent = ""; return; }
  const per = PERIODS[src.payPeriod].perYear;
  const age = ageOf(src.birthYear);
  const parts: string[] = [];
  if (p.k401 > 0) {
    let text = `${who === "spouse" ? "401(k): " : ""}${money(p.k401)}/yr · ${money(p.k401 / per)} per paycheck`;
    const catchUp = p.k401Limit - Tax.FEDERAL.k401Limit;
    const forAge = age !== undefined && age >= 60 && age <= 63 ? "ages 60 to 63" : "50 and older";
    const preTaxOnly = p.k401MaxLimit < p.k401Limit;
    if (on && p.k401 < p.k401MaxLimit - 0.005) text += " · all of the pay left after benefits";
    else if (on && preTaxOnly) text += " · the most you can put in pre-tax";
    else if (on) text += ` · the ${Tax.TAX_YEAR} limit${catchUp > 0 ? `, with the ${usd0.format(catchUp)} catch-up for ${forAge}` : ""}`;
    else if (p.k401Capped) text += ` · capped at the ${usd0.format(p.k401Limit)} limit`;
    parts.push(`${text}.`);
    if (on && preTaxOnly && p.k401 >= p.k401MaxLimit - 0.005) {
      parts.push(`With pay over ${usd0.format(Tax.FEDERAL.k401RothCatchUpWages)}, the ${usd0.format(catchUp)} catch-up for ${forAge} can only go in as Roth, so it's left out.`);
    }
  }
  if (!p.isRoth && p.k401Roth > 0.005) {
    parts.push(`${usd0.format(p.k401Roth)} of it goes in as Roth: with pay over ${usd0.format(Tax.FEDERAL.k401RothCatchUpWages)}, catch-up contributions have to be Roth.`);
  }
  if (age === undefined && (on || p.k401Capped)) parts.push("50 or older? Add the year you were born to raise the limit with catch-up contributions.");
  hint.textContent = parts.join(" ");
  hint.classList.toggle("warn", p.k401Capped);
}

/**
 * How far employers' federal withholding falls short of the tax owed: a note on the results card, and
 * a switch beside the extra withholding box that withholds the difference. While it's on, the box
 * shows the recommended amount and is locked, like the 401(k) % box with "Max it out".
 */
function renderWithholding(r: TaxResult) {
  const w = r.withholding;
  const on = state.income.withholdShortfall;
  const extraEl = $("#extraWithholding") as HTMLInputElement;
  if (on) extraEl.value = (r.people[0].extraWithholding / PERIODS[state.income.payPeriod].perYear).toFixed(2);
  else if (extraEl.disabled) extraEl.value = state.income.extraWithholding ? String(state.income.extraWithholding) : "";
  extraEl.disabled = on;

  // Per paycheck of whoever's W-4 the extra goes on. Under $1 a paycheck isn't worth a W-4 change.
  const per = PERIODS[w.payer === "spouse" ? state.spouse.payPeriod : state.income.payPeriod].perYear;
  const short = w.shortfall / per >= 1;
  const perCheck = money(w.shortfall / per);
  const w4 = w.payer === "spouse" ? "your spouse's W-4" : "your W-4";

  // The switch: offered while there's a shortfall to withhold, and kept while it's on so it can be turned off.
  $("#withholdField").hidden = !short && !on;
  ($("#withholdShortfall") as HTMLInputElement).checked = on;
  $("#withholdLabel").textContent = `Use ${perCheck}`;
  $("#extraHint").textContent = "Extra withholding is W-4 step 4(c)." + (!on ? ""
    : ` It's set to what your employers would miss${w.payer === "spouse" ? ", on your spouse's W-4 since you have no wages" : ""}. Turn the switch off to enter your own.`);

  const note = $("#withholdNote");
  note.hidden = !short && !on;
  if (note.hidden) return;

  const owe = w.due / per >= 1;
  note.classList.toggle("short", owe);
  const why = r.people.length > 1 || state.extraIncome.some((x) => x.type === "w2" && x.amount > 0)
    ? " Each employer withholds as if its job were your only income." : "";
  const current = r.people[w.payer === "spouse" ? 1 : 0].extraWithholding / per;
  if (!short) {
    note.textContent = "Your employers' withholding should cover your federal income tax, so you don't need any extra.";
  } else if (owe) {
    note.innerHTML = `<b>Your federal withholding is about ${usd0.format(w.due)} a year short</b>, so you'd owe that when you file.${why} ` +
      `Withholding <b>${perCheck}</b> extra per paycheck${current >= 1 ? ` instead of ${money(current)}` : ""} (step 4(c) of ${w4}) covers it. ` +
      "Take-home here is what your paychecks pay, so it doesn't set that aside. " +
      `<button type="button" class="linklike" data-goto="paycheck" data-goto-focus="#withholdShortfall">Set your extra withholding</button>`;
  } else if (on) {
    note.innerHTML = `<b>Withholding ${perCheck} extra per paycheck</b> covers the ${usd0.format(w.shortfall)} a year your employers would miss.${why} ` +
      `Put it in step 4(c) of ${w4}. Take-home here already takes it out.`;
  } else {
    note.textContent = `Your extra withholding covers the ${usd0.format(w.shortfall)} a year your employers would miss.${why}`;
  }
}

function renderStateHint(r: TaxResult) {
  const d = StateTax.get(state.income.state);
  const el = $("#stateHint");
  if (!d) { el.textContent = "Your state and local taxes depend on where you live."; return; }
  const payroll = (d.payroll || []).map((x) => x.name);
  const what = d.kind === "none" ? `${d.name} has no income tax on wages.`
    : d.kind === "flat" ? `${d.name} has a flat ${+(Number(d.rate) * 100).toFixed(3)}% income tax.`
    : `${d.name} has graduated income tax rates.`;
  el.textContent = what + (payroll.length ? ` Also deducted from pay: ${payroll.join(", ")}.` : "") +
    (d.unverified ? ` ${d.name}'s 2026 figures haven't been checked against official sources yet, so treat them as rough.` : "");
}

// ---------- Other income ----------

let editingIncomeId: string | null = null;
const incomeKind = (id: string) => INCOME_KINDS.find((k) => k.id === id) || INCOME_KINDS[2];

function renderIncome() {
  const joint = isJoint();
  $("#incomeList").innerHTML = state.extraIncome.map((x) => `
    <li data-id="${esc(x.id)}" class="${x.id === editingIncomeId ? "editing" : ""}">
      <div class="inc-main"><b>${esc(x.name)}</b><span class="tag">${esc(incomeKind(x.type).name)}${joint && x.owner === "spouse" ? " · spouse" : ""}</span></div>
      <div class="inc-amt">${money(x.amount)}<small>/${esc(PERIODS[x.recurrence].noun)}</small></div>
      <div class="row-actions">
        <button type="button" class="icon-btn" data-inc="edit" title="Edit" aria-label="Edit ${esc(x.name)}">${ICONS.edit}</button>
        <button type="button" class="icon-btn danger" data-inc="delete" title="Delete" aria-label="Delete ${esc(x.name)}">${ICONS.del}</button>
      </div>
    </li>`).join("");
  $("#incomeList").hidden = !state.extraIncome.length;
  $("#incTypeHint").textContent = incomeKind(($("#incType") as HTMLSelectElement).value).hint;
  $("#incSubmit").textContent = editingIncomeId ? "Save income" : "Add income";
  $("#incCancel").hidden = !editingIncomeId;
}

function resetIncomeForm() {
  editingIncomeId = null;
  ($("#incName") as HTMLInputElement).value = "";
  ($("#incAmount") as HTMLInputElement).value = "";
  ($("#incRecurrence") as HTMLSelectElement).value = "monthly";
  ($("#incType") as HTMLSelectElement).value = "self";
  ($("#incOwner") as HTMLSelectElement).value = "you";
  for (const el of [$("#incName"), $("#incAmount")]) el.classList.remove("invalid");
}

function setupIncome() {
  $("#incRecurrence").innerHTML = options(RECURRENCES.map((r) => [r, PERIODS[r].label]), "monthly");
  $("#incType").innerHTML = options(INCOME_KINDS.map((k) => [k.id, k.name]), "self");
  $("#incType").addEventListener("change", renderIncome);
  for (const el of [$("#incName"), $("#incAmount")]) el.addEventListener("input", () => el.classList.remove("invalid"));

  $("#incomeForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = ($("#incName") as HTMLInputElement).value.trim();
    const amount = parseNum(($("#incAmount") as HTMLInputElement).value);
    const badAmt = !Number.isFinite(amount) || amount < 0;
    $("#incName").classList.toggle("invalid", !name);
    $("#incAmount").classList.toggle("invalid", badAmt);
    if (!name || badAmt) return;
    // The selects' options are RECURRENCES, INCOME_KINDS and "you" / "spouse".
    const entry = {
      name: name.slice(0, 60), amount,
      recurrence: ($("#incRecurrence") as HTMLSelectElement).value,
      type: ($("#incType") as HTMLSelectElement).value,
      owner: isJoint() ? ($("#incOwner") as HTMLSelectElement).value : "you",
    } as Omit<ExtraIncome, "id">;
    const existing = editingIncomeId && state.extraIncome.find((x) => x.id === editingIncomeId);
    if (existing) Object.assign(existing, entry);
    else state.extraIncome.push({ id: uid(), ...entry });
    resetIncomeForm();
    commit();
  });

  $("#incCancel").addEventListener("click", () => { resetIncomeForm(); renderIncome(); });

  $("#incomeList").addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const btn: HTMLElement | null = e.target.closest("[data-inc]");
    if (!btn) return;
    const id = (btn.closest("li") as HTMLLIElement).dataset.id as string;
    const idx = state.extraIncome.findIndex((x) => x.id === id);
    if (idx < 0) return;
    const item = state.extraIncome[idx];
    if (btn.dataset.inc === "edit") {
      editingIncomeId = id;
      ($("#incName") as HTMLInputElement).value = item.name;
      ($("#incAmount") as HTMLInputElement).value = String(item.amount);
      ($("#incRecurrence") as HTMLSelectElement).value = item.recurrence;
      ($("#incType") as HTMLSelectElement).value = item.type;
      ($("#incOwner") as HTMLSelectElement).value = item.owner;
      renderIncome();
      $("#incAmount").focus();
      return;
    }
    state.extraIncome.splice(idx, 1);
    if (editingIncomeId === id) resetIncomeForm();
    commit();
    showToast(`Removed “${item.name}”`, () => {
      state.extraIncome.splice(Math.min(idx, state.extraIncome.length), 0, item);
      commit();
    });
  });
}

// ---------- Budget ----------

let editingId: string | null = null;

function sortedItems(): BudgetItem[] {
  const items = state.items.slice();
  const { key, dir } = state.sort;
  if (!key) return items;
  const cmp = ({
    name: (a, b) => a.name.localeCompare(b.name),
    recurrence: (a, b) => RECURRENCES.indexOf(a.recurrence) - RECURRENCES.indexOf(b.recurrence),
    amount: (a, b) => a.amount - b.amount,
    per: (a, b) => annualOf(a) - annualOf(b),
  } as Record<string, (a: BudgetItem, b: BudgetItem) => number>)[key];
  if (!cmp) return items;
  items.sort(cmp);
  if (dir === "desc") items.reverse();
  return items;
}

function renderBudget(ctx: AppContext) {
  const r = ctx.result;
  const vp = ctx.viewPeriod;
  const vper = ctx.viewPerYear;
  const netV = r.net / vper;
  const budgetV = ctx.budgetAnnual / vper;
  const leftV = netV - budgetV;
  const used = r.net > 0 ? ctx.budgetAnnual / r.net : 0;

  for (const b of $$("#viewSeg button")) {
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(b.dataset.value === vp));
  }

  const hasPay = r.net > 0;
  $("#budgetPayNotice").hidden = hasPay;
  $("#budgetSummary").innerHTML = hasPay ? `
    <div class="stat"><div class="k">Take-home / ${PERIODS[vp].noun}</div><div class="v">${money(netV)}</div></div>
    <div class="stat"><div class="k">Budgeted / ${PERIODS[vp].noun}</div><div class="v">${money(budgetV)}</div></div>
    <div class="stat"><div class="k">${leftV >= 0 ? "Left over" : "Over budget"}</div><div class="v ${leftV >= 0 ? "good" : "bad"}">${money(Math.abs(leftV))}</div></div>`
    : `<div class="stat"><div class="k">Budgeted / ${PERIODS[vp].noun}</div><div class="v">${money(budgetV)}</div></div>`;

  const meter = $("#budgetMeter");
  meter.hidden = !hasPay;
  meter.classList.toggle("over", used > 1);
  $(".meter-fill", meter).style.width = `${Math.min(100, used * 100)}%`;
  meter.title = `${pct(used, 0)} of take-home budgeted`;

  const byCat: Map<string, number> = new Map();
  for (const i of state.items) byCat.set(i.category, (byCat.get(i.category) || 0) + annualOf(i));
  for (const l of ctx.extras) byCat.set(l.category || "other", (byCat.get(l.category || "other") || 0) + l.annual);
  $("#categoryBreakdown").innerHTML = [...byCat.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id, annual]) => {
      const c = category(id);
      return `<span class="cat-pill"><span class="dot" style="background:${c.color}"></span>${esc(c.name)} <b>${money(annual / vper)}</b><span class="pct">${r.net > 0 ? pct(annual / r.net, 0) : ""}</span></span>`;
    }).join("");

  const have = new Set(state.items.map((i) => i.name.trim().toLowerCase()));
  const ideas = state.items.length < 8 ? BILL_IDEAS.filter((b) => !have.has(b.name.toLowerCase())) : [];
  $("#billIdeas").hidden = !ideas.length;
  $("#billIdeas .ideas").innerHTML = ideas.map((b) =>
    `<button type="button" class="idea" data-idea="${esc(b.name)}"><span class="dot" style="background:${category(b.category).color}"></span>${esc(b.name)}</button>`).join("");

  $("#perHead").textContent = `Per ${PERIODS[vp].noun}`;
  for (const b of $$(".sort")) {
    if (b.dataset.sort === state.sort.key) b.dataset.dir = state.sort.dir;
    else delete b.dataset.dir;
  }

  const shares = [...state.items.map(annualOf), ...ctx.extras.map((l) => l.annual)].map((a) => a / (r.net || 1));
  const maxShare = Math.max(0.0001, ...shares);
  const bar = (share: number) => `<span class="pctbar"><i style="width:${Math.round((share / maxShare) * 48)}px"></i>${pct(share)}</span>`;

  const itemRows = sortedItems().map((i) => {
    const annual = annualOf(i);
    const share = r.net > 0 ? annual / r.net : 0;
    const c = category(i.category);
    if (i.id === editingId) {
      return `<tr data-id="${esc(i.id)}" class="editing">
        <td><input data-edit="name" value="${esc(i.name)}" maxlength="60" aria-label="Item name">
            <select data-edit="category" aria-label="Category" class="mt">${options(CATEGORIES.map((x) => [x.id, x.name]), i.category)}</select></td>
        <td class="hide-sm"><select data-edit="recurrence" aria-label="Recurrence">${options(RECURRENCES.map((x) => [x, PERIODS[x].label]), i.recurrence)}</select>
            <input data-edit="dueDay" value="${i.dueDay ?? ""}" inputmode="numeric" placeholder="Due day" aria-label="Due day of month" class="mt"></td>
        <td class="num hide-sm"><input data-edit="amount" value="${i.amount}" inputmode="decimal" aria-label="Amount" class="right"></td>
        <td class="num">${money(annual / vper)}</td>
        <td class="num hide-sm">${pct(share)}</td>
        <td><div class="row-actions">
          <button type="button" class="icon-btn" data-act="save" title="Save" aria-label="Save">${ICONS.ok}</button>
          <button type="button" class="icon-btn" data-act="cancel" title="Cancel" aria-label="Cancel">${ICONS.x}</button>
        </div></td></tr>`;
    }
    const due = i.dueDay ? ` · due ${ordinal(i.dueDay)}` : "";
    return `<tr data-id="${esc(i.id)}">
      <td><div class="item-name"><span class="dot" style="background:${c.color}"></span><span class="txt">${esc(i.name)}<span class="tag">${esc(c.name)}${due}</span></span></div></td>
      <td class="hide-sm">${PERIODS[i.recurrence].label}</td>
      <td class="num hide-sm">${money(i.amount)}</td>
      <td class="num">${money(annual / vper)}</td>
      <td class="num hide-sm">${bar(share)}</td>
      <td><div class="row-actions">
        <button type="button" class="icon-btn" data-act="edit" title="Edit" aria-label="Edit ${esc(i.name)}">${ICONS.edit}</button>
        <button type="button" class="icon-btn danger" data-act="delete" title="Delete" aria-label="Delete ${esc(i.name)}">${ICONS.del}</button>
      </div></td></tr>`;
  });

  const extraRows = ctx.extras.map((l) => {
    const c = category(l.category);
    const share = r.net > 0 ? l.annual / r.net : 0;
    return `<tr class="extra">
      <td><div class="item-name"><span class="dot" style="background:${c.color}"></span><span class="txt">${esc(l.name)}<span class="tag">${esc(l.note || c.name)}</span></span></div></td>
      <td class="hide-sm">${esc(PERIODS[ctx.payPeriod].label)}</td>
      <td class="num hide-sm">${money(l.annual / ctx.perYear)}</td>
      <td class="num">${money(l.annual / vper)}</td>
      <td class="num hide-sm">${bar(share)}</td>
      <td><div class="row-actions">${l.tab ? `<button type="button" class="icon-btn" data-goto="${esc(l.tab)}" title="Open ${esc(l.tab)}" aria-label="Open ${esc(l.tab)}">${ICONS.arrow}</button>` : ""}</div></td></tr>`;
  });

  $("#itemsTable tbody").innerHTML = itemRows.join("") + extraRows.join("");

  const count = state.items.length + ctx.extras.length;
  $("#itemsTable").hidden = count === 0;
  $("#itemsTable tfoot").innerHTML = count
    ? `<tr><td>Total budget</td><td class="hide-sm"></td><td class="hide-sm"></td><td class="num">${money(budgetV)}</td><td class="num hide-sm">${pct(used)}</td><td></td></tr>`
    : "";
  $("#emptyState").hidden = count > 0;

  if (editingId) {
    const first = $(`#itemsTable tr.editing input[data-edit="name"]`) as HTMLInputElement | null;
    if (first && !first.dataset.focused) { first.dataset.focused = "1"; first.focus(); first.select(); }
  }
}

function setupBudget() {
  const form = $("#addForm");
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const nameEl: HTMLInputElement = $("#newName");
    const amtEl: HTMLInputElement = $("#newAmount");
    const dueEl: HTMLInputElement = $("#newDueDay");
    const name = nameEl.value.trim();
    const amount = parseNum(amtEl.value);
    const badAmt = !Number.isFinite(amount) || amount < 0;
    const badDue = dueEl.value.trim() !== "" && clampDay(dueEl.value) === null;
    amtEl.classList.toggle("invalid", badAmt);
    nameEl.classList.toggle("invalid", !name);
    dueEl.classList.toggle("invalid", badDue);
    if (!name || badAmt || badDue) return;
    // The selects' options are RECURRENCES and CATEGORIES.
    state.items.push({
      id: uid(), name: name.slice(0, 60), amount,
      recurrence: ($("#newRecurrence") as HTMLSelectElement).value,
      category: ($("#newCategory") as HTMLSelectElement).value,
      dueDay: clampDay(dueEl.value),
    } as BudgetItem);
    nameEl.value = "";
    amtEl.value = "";
    dueEl.value = "";
    nameEl.focus();
    commit();
  });
  for (const el of [$("#newName"), $("#newAmount"), $("#newDueDay")]) el.addEventListener("input", () => el.classList.remove("invalid"));

  $("#billIdeas").addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const btn: HTMLElement | null = e.target.closest("[data-idea]");
    const idea = btn && BILL_IDEAS.find((b) => b.name === btn.dataset.idea);
    if (!idea) return;
    ($("#newName") as HTMLInputElement).value = idea.name;
    ($("#newRecurrence") as HTMLSelectElement).value = idea.recurrence;
    ($("#newCategory") as HTMLSelectElement).value = idea.category;
    $("#newAmount").focus();
  });

  const tbody = $("#itemsTable tbody");
  tbody.addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const btn: HTMLElement | null = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = (btn.closest("tr") as HTMLTableRowElement).dataset.id as string;
    const act = btn.dataset.act;
    if (act === "edit") { editingId = id; render(); }
    else if (act === "cancel") { editingId = null; render(); }
    else if (act === "save") commitEdit(id);
    else if (act === "delete") removeItem(id);
  });
  tbody.addEventListener("keydown", (e) => {
    if (!(e.target instanceof Element)) return;
    const tr: HTMLTableRowElement | null = e.target.closest("tr.editing");
    if (!tr) return;
    if (e.key === "Enter") { e.preventDefault(); commitEdit(tr.dataset.id as string); }
    if (e.key === "Escape") { editingId = null; render(); }
  });

  $("#itemsTable thead").addEventListener("click", (e) => {
    if (!(e.target instanceof Element)) return;
    const b: HTMLElement | null = e.target.closest(".sort");
    if (!b) return;
    const key = b.dataset.sort as string; // every .sort button has data-sort
    const textual = key === "name" || key === "recurrence";
    if (state.sort.key !== key) state.sort = { key, dir: textual ? "asc" : "desc" };
    else if ((state.sort.dir === "asc") === textual) state.sort.dir = state.sort.dir === "asc" ? "desc" : "asc";
    else state.sort = { key: null, dir: "asc" };
    commit();
  });
}

function commitEdit(id: string) {
  const tr = $(`#itemsTable tr[data-id="${CSS.escape(id)}"]`);
  const item = state.items.find((i) => i.id === id);
  if (!tr || !item) return;
  const nameEl: HTMLInputElement = $('[data-edit="name"]', tr);
  const amtEl: HTMLInputElement = $('[data-edit="amount"]', tr);
  const dueEl: HTMLInputElement = $('[data-edit="dueDay"]', tr);
  const name = nameEl.value.trim();
  const amount = parseNum(amtEl.value);
  const badAmt = !Number.isFinite(amount) || amount < 0;
  const badDue = dueEl.value.trim() !== "" && clampDay(dueEl.value) === null;
  nameEl.classList.toggle("invalid", !name);
  amtEl.classList.toggle("invalid", badAmt);
  dueEl.classList.toggle("invalid", badDue);
  if (!name || badAmt || badDue) return;
  Object.assign(item, {
    name: name.slice(0, 60),
    amount,
    recurrence: ($('[data-edit="recurrence"]', tr) as HTMLSelectElement).value,
    category: ($('[data-edit="category"]', tr) as HTMLSelectElement).value,
    dueDay: clampDay(dueEl.value),
  });
  editingId = null;
  commit();
}

function removeItem(id: string) {
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx < 0) return;
  const [item] = state.items.splice(idx, 1);
  if (editingId === id) editingId = null;
  commit();
  showToast(`Removed “${item.name}”`, () => {
    state.items.splice(Math.min(idx, state.items.length), 0, item);
    commit();
  });
}

// ---------- Toast ----------

let undo: (() => void) | null = null;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** @param onUndo  shows an Undo button */
function showToast(text: string, onUndo?: (() => void) | null) {
  undo = onUndo || null;
  $("#toastText").textContent = text;
  $("#toastUndo").hidden = !onUndo;
  $("#toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("#toast").hidden = true; undo = null; }, 6000);
}

// ---------- Header actions ----------

function setupHeader() {
  $("#toastUndo").addEventListener("click", () => {
    if (undo) undo();
    undo = null;
    $("#toast").hidden = true;
  });

  $("#exportBtn").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `incomebudget-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  $("#importBtn").addEventListener("click", () => $("#importFile").click());
  $("#importFile").addEventListener("change", async (e) => {
    if (!(e.target instanceof HTMLInputElement)) return;
    const file = (e.target.files as FileList)[0];
    e.target.value = "";
    if (!file) return;
    try {
      const prev = state;
      const data = JSON.parse(await file.text());
      replaceState(data, { markDirty: true });
      showToast("Data imported", () => replaceState(prev, { markDirty: true }));
    } catch (_) {
      showToast("That file couldn't be read as an export.");
    }
  });

  $("#resetBtn").addEventListener("click", () => {
    const prev = state;
    replaceState(defaultState(), { markDirty: true });
    showToast("Everything reset", () => replaceState(prev, { markDirty: true }));
  });

  const THEME_KEY = "incomebudget:theme";
  const applyTheme = (t: string | null) => { if (t) document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme; };
  try { applyTheme(localStorage.getItem(THEME_KEY)); } catch (_) { /* ignore */ }
  $("#themeBtn").addEventListener("click", () => {
    const current = document.documentElement.dataset.theme ||
      (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = current === "dark" ? "light" : "dark";
    applyTheme(next);
    try { localStorage.setItem(THEME_KEY, next); } catch (_) { /* ignore */ }
  });
}

// ---------- Public API ----------

function commit() {
  save();
  render();
}

/**
 * Swap in a whole state object (import, reset, server sync).
 * markDirty: true bumps updatedAt and fires "save" (so sync pushes it);
 * false keeps the incoming updatedAt and only persists locally.
 */
function replaceState(data: unknown, { markDirty = false }: { markDirty?: boolean } = {}) {
  state = sanitize(data);
  editingId = null;
  editingIncomeId = null;
  if (markDirty) save();
  else { clearTimeout(saveTimer); persistLocal(); }
  refreshInputs();
  render();
}

function register<S>(mod: AppModule<S>) {
  if (!mod || !mod.id) throw new Error("App.register: module needs an id");
  if (modules.some((m) => m.id === mod.id)) throw new Error(`App.register: duplicate module ${mod.id}`);
  modules.push(mod);
  if (ready) {
    if (mod.stateKey && !(mod.stateKey in state)) state[mod.stateKey] = mod.defaults ? mod.defaults() : null;
    if (mod.init) mod.init(buildContext());
    render();
  }
}

function init() {
  state = load();
  setupTabs();
  setupInputs();
  setupIncome();
  setupBudget();
  setupHeader();
  ready = true;
  // Flush a pending local save if the tab closes inside the debounce window.
  window.addEventListener("pagehide", () => { clearTimeout(saveTimer); persistLocal(); });
  const ctx = buildContext();
  for (const m of modules) {
    if (!m.init) continue;
    try { m.init(ctx); } catch (err) { console.error(`[${m.id} init]`, err); }
  }
  render();
  if (!state.updatedAt && activeTab === "paycheck" && matchMedia("(min-width: 881px)").matches) {
    $(state.income.mode === "hourly" ? "#hourlyRate" : "#salary").focus();
  }
}

export const App: AppApi = {
  register,
  state: () => state,
  commit,
  render,
  replaceState,
  on: <E extends AppEvent>(event: E, fn: (arg: EventArg[E]) => void) => { (listeners[event] || (listeners[event] = [])).push(fn); },
  context: () => buildContext(),
  switchTab,
  showToast,
  util: {
    $, $$, money, usd0, pct, esc, parseNum, uid, options, category, annualOf, ordinal, clampDay,
    CATEGORIES, RECURRENCES, VIEW_PERIODS, PERIODS, PAY_PERIODS, ICONS,
  },
};

/** Starts the app once the page is ready. main.ts calls it after registering every module. */
export function start(): void {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else setTimeout(init, 0);
}
