/**
 * Client for the private JSON API behind www.kaloricketabulky.cz.
 *
 * The site is a Spring MVC app where any route accepts `?format=json` and
 * replies with a `{code, data, message}` envelope (`code: 0` means success).
 * Auth is a JSESSIONID cookie obtained by posting an md5 of the password.
 *
 * None of this is documented or guaranteed by Dine4Fit. Every call that
 * deviates from the shape we expect throws rather than guessing, so a
 * frontend change surfaces as a loud error instead of a wrong calorie count.
 */

import { createHash } from 'node:crypto';

const BASE = 'https://www.kaloricketabulky.cz';
/** Upper bound for one upstream request, so a hung site can't hang a tool call forever. */
const DEFAULT_TIMEOUT_MS = 15_000;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

/** unitGuid for plain grams — accepted by every solid food. */
export const GRAM_UNIT = '0000000000000001';

/**
 * Pseudo-unit meaning "one portion of this recipe", offered only by the
 * meal-add form (alongside `0000000000000003` for percent).
 */
export const PORTION_UNIT = '0000000000000004';

/** Diary time slots, keyed by the `diaryTimeGuid` the site expects. */
export const MEALS = {
  '1': 'Snídaně',
  '2': 'Dopolední svačina',
  '3': 'Oběd',
  '4': 'Odpolední svačina',
  '5': 'Večeře',
  '6': 'Druhá večeře',
} as const;

export type MealId = keyof typeof MEALS;

export interface FoodHit {
  id: string;
  title: string;
  /** Energy per 100 g / 100 ml, as the site reports it in search results. */
  energyPer100: number | null;
  energyUnit: string;
  baseUnit: string;
  brand: string | null;
}

export interface UnitOption {
  id: string;
  title: string;
  /** Grams (or ml) that one of this unit corresponds to. */
  grams: number;
}

export interface FoodDetail {
  id: string;
  title: string;
  units: UnitOption[];
  /** The site's own default portion for this food. */
  defaultUnitId: string;
  defaultAmount: number;
}

export interface Nutrition {
  title: string;
  energy: number | null;
  energyUnit: string;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  sugar: number | null;
  fibre: number | null;
  saturatedFat: number | null;
  salt: number | null;
}

export interface MealSummary {
  id: string;
  title: string;
  /** Energy for the whole recipe, not per portion. */
  energy: number | null;
  energyUnit: string;
  portions: number;
}

export class KtError extends Error {}

/**
 * A food's base unit — the one whose multiplier is 1 (the site sends `null`
 * for it). Grams for solids, millilitres for liquids, and a liquid's unit list
 * does not contain the gram unit at all, so this must be read per food rather
 * than assumed.
 */
export function baseUnitOf(units: UnitOption[]): string {
  return units.find(u => u.grams === 0 || u.grams === 1)?.id ?? GRAM_UNIT;
}

/**
 * Czech number formatting: decimal comma, thin/regular space as the thousands
 * separator ("1 043", "20,43"). Returns null for absent or unparseable values
 * rather than a misleading 0.
 */
export function parseCzechNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const normalised = value.replace(/[\s  ]/g, '').replace(',', '.');
  if (normalised === '') return null;
  const n = Number(normalised);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Diary

/** Entry ids in the diary are 32 hex characters; one ends up in a URL path. */
const DIARY_ENTRY_ID = /^[0-9a-f]{32}$/i;

export interface DiaryEntry {
  id: string;
  /** "foodstuff" for a plain food; anything else (recipe, ...) is not deletable here. */
  type: string;
  title: string;
  /** Quantity as the site prints it, e.g. "60 x 1 g" or "250 x 1 ml". */
  portion: string;
  /** Values are for the whole entry, not per 100 g. null = the site has no data. */
  kcal: number | null;
  protein: number | null;
  carbs: number | null;
  fat: number | null;
  fibre: number | null;
  sugar: number | null;
  salt: number | null;
  deletable: boolean;
}

export interface DiaryMeal {
  meal_id: string;
  meal: string;
  kcal: number;
  entries: DiaryEntry[];
}

export interface DiaryActivity {
  title: string;
  kcal: number | null;
}

export interface DiaryTotals {
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  fibre: number;
  sugar: number;
  salt: number;
}

export interface Diary {
  date: string;
  meals: DiaryMeal[];
  activities: DiaryActivity[];
  totals: DiaryTotals;
  /** How many entries had no value for a nutrient (they count as 0 in totals). */
  entriesMissing: Partial<Record<keyof DiaryTotals, number>>;
  /** Progress against the user's daily goals, as the site's own dashboard shows it. null if unavailable. */
  progress: Progress | null;
}

export interface NutrientProgress {
  unit: string;
  actual: number | null;
  goal: number | null;
  /** goal - actual; negative means the goal is exceeded. */
  remaining: number | null;
  percent: number | null;
}

export type Progress = Record<string, NutrientProgress>;

const round1 = (n: number): number => Math.round(n * 10) / 10;

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Turns the site's diary payload into a compact, summed structure. */
export function parseDiary(date: string, data: unknown): Diary {
  const root = asRecord(data);
  const totals: DiaryTotals = { kcal: 0, protein: 0, carbs: 0, fat: 0, fibre: 0, sugar: 0, salt: 0 };
  const missing: Partial<Record<keyof DiaryTotals, number>> = {};
  const keys = Object.keys(totals) as (keyof DiaryTotals)[];

  const meals: DiaryMeal[] = [];
  for (const rawTime of asArray(root['times'])) {
    const time = asRecord(rawTime);
    const entries: DiaryEntry[] = [];
    for (const rawFood of asArray(time['foodstuff'])) {
      const f = asRecord(rawFood);
      const type = typeof f['type'] === 'string' ? f['type'] : 'unknown';
      const entry: DiaryEntry = {
        id: String(f['id'] ?? ''),
        type,
        title: String(f['title'] ?? ''),
        portion: String(f['unit'] ?? ''),
        kcal: parseCzechNumber(f['energy']),
        protein: parseCzechNumber(f['protein']),
        carbs: parseCzechNumber(f['carbohydrate']),
        fat: parseCzechNumber(f['fat']),
        fibre: parseCzechNumber(f['fiber']),
        sugar: parseCzechNumber(f['sugar']),
        salt: parseCzechNumber(f['salt']),
        deletable: type === 'foodstuff' && DIARY_ENTRY_ID.test(String(f['id'] ?? '')),
      };
      for (const k of keys) {
        const v = entry[k];
        if (v === null) missing[k] = (missing[k] ?? 0) + 1;
        else totals[k] += v;
      }
      entries.push(entry);
    }
    if (entries.length === 0) continue;
    const mealId = String(time['id'] ?? '');
    meals.push({
      meal_id: mealId,
      meal: typeof time['title'] === 'string' ? time['title'] : (MEALS as Record<string, string>)[mealId] ?? mealId,
      kcal: round1(entries.reduce((sum, e) => sum + (e.kcal ?? 0), 0)),
      entries,
    });
  }

  const activities = asArray(root['activities']).map(raw => {
    const a = asRecord(raw);
    return { title: String(a['title'] ?? ''), kcal: parseCzechNumber(a['energy']) };
  });

  for (const k of keys) totals[k] = round1(totals[k]);
  return { date, meals, activities, totals, entriesMissing: missing, progress: null };
}

const PROGRESS_KEYS: Record<string, string> = { total: 'kcal', protein: 'protein', carbohydrate: 'carbs', fat: 'fat', fiber: 'fibre' };

/**
 * Reads the site's "progress against goals" payload: calories under `items`
 * (code "total") and macros under `itemsDynamic`. The site's own `actualValue`
 * is used where present because it is more precise than the rounded `actual`.
 */
export function parseProgress(data: unknown): Progress | null {
  const root = asRecord(data);
  const rows = [...asArray(root['items']), ...asArray(root['itemsDynamic']).flatMap(asArray)].map(asRecord);
  const progress: Progress = {};
  for (const row of rows) {
    const code = typeof row['code'] === 'string' ? row['code'] : '';
    const key = PROGRESS_KEYS[code];
    if (!key) continue;
    const goal = parseCzechNumber(row['goal']);
    let actual: number | null;
    if (code === 'total') actual = parseCzechNumber(root['foodstuffEnergyTotal']) ?? parseCzechNumber(row['actual']);
    else actual = typeof row['actualValue'] === 'number' ? row['actualValue'] : parseCzechNumber(row['actual']);
    progress[key] = {
      unit: typeof row['unit'] === 'string' ? row['unit'] : '',
      actual: actual === null ? null : round1(actual),
      goal,
      remaining: goal !== null && actual !== null ? round1(goal - actual) : null,
      percent: parseCzechNumber(row['percent']),
    };
  }
  return Object.keys(progress).length > 0 ? progress : null;
}

/** Keys of the dashboard summary that are weekly chart series or empty placeholders. */
const SUMMARY_NOISE = new Set(['weekEnergy', 'weekDrink', 'weekActivity', 'weekDate', 'todayDiaryTimes']);

export function trimSummary(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !SUMMARY_NOISE.has(k)));
}

/** The site formats dates as dd.MM.yyyy everywhere. */
export function formatCzechDate(date: Date): string {
  const dd = String(date.getDate()).padStart(2, '0');
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  return `${dd}.${mm}.${date.getFullYear()}`;
}

export function todayCzech(): string {
  // The diary runs on Czech wall-clock time; the server usually doesn't
  // (containers default to UTC, which would flip the date around midnight).
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Prague',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(new Date());
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '';
  return `${get('day')}.${get('month')}.${get('year')}`;
}

/**
 * Dates come from the model, and one of them ends up in a URL path, so accept
 * nothing but the site's own dd.MM.yyyy shape.
 */
export function assertCzechDate(date: string): string {
  if (!/^\d{2}\.\d{2}\.\d{4}$/.test(date)) {
    throw new Error(`Invalid date "${date}" — expected dd.MM.yyyy, e.g. ${todayCzech()}`);
  }
  return date;
}

/**
 * The unit options the site's add-entry form offers for a food. The base unit
 * (multiplier 1) arrives with a null multiplier, which parses to 0.
 */
export function parseUnits(form: Record<string, unknown>): UnitOption[] {
  const rawUnits = Array.isArray(form['unitOptions']) ? form['unitOptions'] : [];
  return rawUnits
    .filter((u): u is Record<string, unknown> => !!u && typeof u === 'object')
    .map(u => ({
      id: String(u['id']),
      title: String(u['title']),
      grams: parseCzechNumber(u['multiplier']) ?? 0,
    }));
}

export interface KtCredentials {
  email: string;
  password: string;
}

export interface KtClientOptions {
  /** Override the site origin. Only the tests do this. */
  baseUrl?: string;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
}

export class KtClient {
  private cookie: string | null = null;
  private loginInFlight: Promise<void> | null = null;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly credentials: KtCredentials,
    options: KtClientOptions = {},
  ) {
    this.baseUrl = options.baseUrl ?? BASE;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; redirectedToLogin: boolean; text: string }> {
    const headers: Record<string, string> = {
      'User-Agent': UA,
      Accept: 'application/json',
    };
    if (this.cookie) headers['Cookie'] = this.cookie;
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';

    const method = init.method ?? 'GET';
    let response: Response;
    let text: string;
    try {
      response = await fetch(this.baseUrl + path, {
        method,
        headers,
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        redirect: 'manual',
        // Covers the response body as well as the headers.
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      text = await response.text();
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        const where = path.split('?')[0];
        const seconds = this.timeoutMs / 1000;
        // A write that times out may still have landed. Say so, because the
        // model's natural reaction to a failure is to retry, and a retry would
        // log the food twice.
        throw new KtError(
          method === 'GET'
            ? `${where}: kaloricketabulky.cz did not answer within ${seconds} s.`
            : `${where}: kaloricketabulky.cz did not answer within ${seconds} s. The write may or may not have been applied - check the diary with get_day_summary before retrying.`,
        );
      }
      throw error;
    }

    // Capture a rotated session cookie whenever the site issues one.
    const setCookie = response.headers.getSetCookie?.() ?? [];
    const jsession = setCookie.find(c => c.startsWith('JSESSIONID='));
    if (jsession) this.cookie = jsession.split(';')[0] ?? null;

    // Spring Security answers unauthenticated /user/** with a 302 to /login.
    const location = response.headers.get('location') ?? '';
    const redirectedToLogin = response.status >= 300 && response.status < 400 && location.includes('/login');

    return { status: response.status, redirectedToLogin, text };
  }

  private parseEnvelope(text: string, context: string): unknown {
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new KtError(`${context}: expected JSON, got ${text.slice(0, 120)}`);
    }
    // Two envelope shapes exist: most routes send {code, message, data}, but
    // some list endpoints send {requestId, count, data} with no code at all.
    // Unwrap `data` whenever it is present, and only enforce `code` when it is.
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const envelope = body as { code?: number; message?: string; data?: unknown };
      if (typeof envelope.code === 'number' && envelope.code !== 0) {
        throw new KtError(`${context}: ${envelope.message ?? `code ${envelope.code}`}`);
      }
      if ('data' in envelope && envelope.data !== null) return envelope.data;
    }
    return body;
  }

  /** Logs in, reusing an in-flight attempt so concurrent tool calls don't stampede. */
  private async login(): Promise<void> {
    if (this.loginInFlight) return this.loginInFlight;
    this.loginInFlight = (async () => {
      this.cookie = null;
      const passwordHash = createHash('md5').update(this.credentials.password).digest('hex');
      const { text } = await this.request('/login/create?format=json', {
        method: 'POST',
        body: { email: this.credentials.email, password: passwordHash },
      });
      this.parseEnvelope(text, 'login');
      if (!this.cookie) throw new KtError('login succeeded but no session cookie was issued');
    })().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  /** Runs an authenticated call, logging in on first use and once on session expiry. */
  private async authed(
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<unknown> {
    if (!this.cookie) await this.login();
    let result = await this.request(path, init);
    if (result.redirectedToLogin) {
      await this.login();
      result = await this.request(path, init);
      if (result.redirectedToLogin) throw new KtError(`${path}: still unauthenticated after re-login`);
    }
    return this.parseEnvelope(result.text, path);
  }

  /**
   * Full-text or EAN search. Works anonymously, so no login is forced here.
   * A 13-digit barcode resolves to the matching product.
   */
  async search(query: string, limit = 10): Promise<FoodHit[]> {
    const { text } = await this.request(
      `/autocomplete/foodstuff-activity-meal?format=json&query=${encodeURIComponent(query)}`,
    );
    const data = this.parseEnvelope(text, 'search');
    if (!Array.isArray(data)) throw new KtError('search: expected an array of results');

    return data
      .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && (row as Record<string, unknown>)['clazz'] === 'foodstuff')
      .slice(0, limit)
      .map(row => ({
        id: String(row['id']),
        title: String(row['title']),
        energyPer100: parseCzechNumber(row['value']),
        energyUnit: typeof row['energyUnit'] === 'string' ? row['energyUnit'] : 'kcal',
        baseUnit: typeof row['unit'] === 'string' ? row['unit'] : 'g',
        brand: typeof row['brandName'] === 'string' ? row['brandName'] : null,
      }));
  }

  /**
   * The site's own add-entry form for a food. This is the source of truth for
   * which portion units exist ("kus (55 g)"), so "3 eggs" maps onto the site's
   * model instead of us guessing gram weights.
   */
  async getFoodDetail(foodId: string): Promise<FoodDetail> {
    const { text } = await this.request(
      `/foodstuff/detail/form/${encodeURIComponent(foodId)}?format=json&default=true`,
    );
    const form = this.parseEnvelope(text, 'food detail') as Record<string, unknown>;
    if (typeof form['guid'] !== 'string') throw new KtError(`food detail: unknown food id ${foodId}`);

    const units = parseUnits(form);
    // The site echoes back whatever guid is requested, even for foods that do
    // not exist, so the guid check above no longer catches bad ids. A real
    // food always offers at least its base unit; an empty list means the id
    // is unknown.
    if (units.length === 0) throw new KtError(`food detail: unknown food id ${foodId}`);

    return {
      id: form['guid'],
      title: String(form['title'] ?? ''),
      units,
      defaultUnitId: typeof form['unitGuid'] === 'string' ? form['unitGuid'] : GRAM_UNIT,
      defaultAmount: parseCzechNumber(form['multiplier']) ?? 100,
    };
  }

  /**
   * The unit to use when the caller names none: the food's base unit, which is
   * grams for solids and millilitres for liquids. A liquid's unit list has no
   * gram unit at all, so defaulting to GRAM_UNIT blindly breaks "200 ml milk".
   */
  async resolveUnit(foodId: string, unitId?: string): Promise<string> {
    if (unitId !== undefined) return unitId;
    return baseUnitOf((await this.getFoodDetail(foodId)).units);
  }

  /** Nutrition for a given quantity, scaled server-side by the site itself. */
  async getNutrition(foodId: string, amount: number, unitId: string): Promise<Nutrition> {
    const { text } = await this.request(
      `/foodstuff/detail/${encodeURIComponent(foodId)}/${amount}/${encodeURIComponent(unitId)}?format=json`,
    );
    const data = this.parseEnvelope(text, 'nutrition') as Record<string, unknown>;
    const food = data['foodstuff'];
    if (!food || typeof food !== 'object') throw new KtError('nutrition: response had no foodstuff block');
    const f = food as Record<string, unknown>;

    return {
      title: String(f['title'] ?? ''),
      energy: parseCzechNumber(f['energy']),
      energyUnit: typeof data['energyUnit'] === 'string' ? data['energyUnit'] : 'kcal',
      protein: parseCzechNumber(f['protein']),
      carbs: parseCzechNumber(f['carbohydrate']),
      fat: parseCzechNumber(f['fat']),
      sugar: parseCzechNumber(f['sugar']),
      fibre: parseCzechNumber(f['fiber']),
      saturatedFat: parseCzechNumber(f['saturatedFattyAcid']),
      salt: parseCzechNumber(f['salt']),
    };
  }

  /**
   * Creates a diary entry. We fetch the site's own form first and override only
   * the four fields that describe this portion, so any field we don't know
   * about keeps whatever value the site considers correct.
   *
   * The trailing `&=` is the site's (empty) CSRF token pair — its own frontend
   * appends it the same way.
   */
  async logFood(args: {
    foodId: string;
    amount: number;
    unitId?: string;
    meal: MealId;
    date?: string;
  }): Promise<{ unitId: string }> {
    // Fetch the form with a session established, exactly as the site's own
    // frontend does: it carries user-specific fields (favourite, preferred
    // unit) that we must post back unchanged.
    const form = (await this.authed(
      `/foodstuff/detail/form/${encodeURIComponent(args.foodId)}?format=json&default=true`,
    )) as Record<string, unknown>;
    if (typeof form['guid'] !== 'string') throw new KtError(`log food: unknown food id ${args.foodId}`);

    // With no unit named, `amount` means the food's base unit (grams for
    // solids, millilitres for liquids). The form's own `unitGuid` is the
    // site's default *portion*, which would silently turn "60" into 60 slices.
    const unitId = args.unitId ?? baseUnitOf(parseUnits(form));

    // The site's own frontend posts the fetched form back whole, option
    // arrays included — deviate from that and the server may reject the write
    // ("Potravinu se nepodařilo zapsat do deníku").
    const payload: Record<string, unknown> = { ...form };
    payload['multiplier'] = args.amount;
    payload['unitGuid'] = unitId;
    payload['diaryTimeGuid'] = args.meal;
    payload['date'] = args.date === undefined ? todayCzech() : assertCzechDate(args.date);

    await this.authed('/user/foodstuff/add?format=json&=', { method: 'POST', body: payload });
    return { unitId };
  }

  /**
   * Dashboard summary for a day: energy, drink, activity and weight. It has no
   * macros and no individual entries (use getDiary for those), and it carries
   * weekly chart series that only waste tokens, so those are dropped.
   */
  async getDaySummary(date?: string): Promise<unknown> {
    const raw = await this.authed(
      `/statistic/summary/${date === undefined ? todayCzech() : assertCzechDate(date)}/get?format=json`,
    );
    return trimSummary(raw);
  }

  /**
   * The full diary for one day: every entry grouped by meal, with the macros
   * the site stores per entry. The site's own day totals for macros are always
   * 0, so totals are summed here from the entries; progress against the daily
   * goals comes from the site's separate summary call.
   */
  async getDiary(date?: string, options: { withProgress?: boolean } = {}): Promise<Diary> {
    const day = date === undefined ? todayCzech() : assertCzechDate(date);
    const diary = parseDiary(day, await this.authed(`/user/diary/${day}/get?format=json`));
    if (options.withProgress === false) return diary;
    try {
      diary.progress = parseProgress(await this.authed(`/user/diary/summary/${day}/get?format=json`));
    } catch {
      // The entries are the important part; goals are a bonus.
    }
    return diary;
  }

  /**
   * Removes one food entry from the diary. Only plain food entries are
   * supported — recipes and activities use other endpoints on the site.
   */
  async deleteDiaryEntry(entryId: string): Promise<void> {
    if (!DIARY_ENTRY_ID.test(entryId)) {
      throw new Error('Invalid diary entry id — use an id from get_diary.');
    }
    await this.authed(`/user/diary/foodstuff/delete/${encodeURIComponent(entryId)}?format=json`);
  }

  // ---------------------------------------------------------------------
  // Meals (the site's word for a saved recipe)
  // ---------------------------------------------------------------------

  /** The user's saved recipes. */
  async listMeals(): Promise<MealSummary[]> {
    const data = await this.authed('/user/settings/meal/list?format=json&limit=100');
    if (!Array.isArray(data)) throw new KtError('meal list: expected an array');
    return data
      .filter((m): m is Record<string, unknown> => !!m && typeof m === 'object')
      .map(m => ({
        id: String(m['guid']),
        title: String(m['title'] ?? ''),
        energy: parseCzechNumber(m['energy']),
        energyUnit: typeof m['energyUnit'] === 'string' ? m['energyUnit'] : 'kcal',
        portions: parseCzechNumber(m['portions']) ?? 1,
      }));
  }

  /**
   * Builds one ingredient entry for a recipe payload.
   *
   * The site expects each ingredient to carry its own full unit list, so we
   * fetch the food's form and copy it. `count` is a multiple of the chosen
   * unit, not a weight: 2 × "porce (250 ml)" is 500 ml. Defaulting to the
   * food's base unit (multiplier 1) makes `amount` mean grams for solids and
   * millilitres for liquids, which is what a recipe author expects.
   */
  private async buildMealItem(
    index: number,
    ingredient: { foodId: string; amount: number; unitId?: string },
  ): Promise<Record<string, unknown>> {
    const detail = await this.getFoodDetail(ingredient.foodId);
    const unitId = ingredient.unitId ?? baseUnitOf(detail.units);
    if (!detail.units.some(u => u.id === unitId)) {
      throw new KtError(
        `${detail.title}: unit ${unitId} is not valid for this food. Available: ` +
          detail.units.map(u => `${u.title} (${u.id})`).join(', '),
      );
    }
    return {
      selected: true,
      guid: String(index),
      foodstuffGuid: detail.id,
      title: detail.title,
      count: ingredient.amount,
      countOriginal: ingredient.amount,
      // Display-only; the site recomputes the recipe's energy server-side.
      energy: 0,
      energyUnit: 'kcal',
      selectedUnitGuid: unitId,
      selectedUnitGuidOriginal: unitId,
      units: detail.units.map(u => ({ id: u.id, title: u.title, multiplier: u.grams })),
      weight: null,
      time: null,
      favorite: null,
      isLiquid: null,
    };
  }

  /** Creates a saved recipe. Returns the new meal's id. */
  async createMeal(args: {
    title: string;
    ingredients: Array<{ foodId: string; amount: number; unitId?: string }>;
  }): Promise<string> {
    if (args.ingredients.length === 0) throw new KtError('a recipe needs at least one ingredient');

    const foodstuff = [];
    for (const [i, ingredient] of args.ingredients.entries()) {
      foodstuff.push(await this.buildMealItem(i, ingredient));
    }

    const created = await this.authed('/user/meal/create?format=json&=', {
      method: 'POST',
      body: {
        guid: null,
        title: args.title,
        diaryTimeGuid: null,
        diaryTimeOptions: null,
        date: null,
        timeUser: null,
        time: null,
        foodstuff,
      },
    });
    if (typeof created !== 'string') throw new KtError('meal create: no id returned');
    return created;
  }

  /**
   * Logs a whole saved recipe into the diary.
   *
   * Partial portions are deliberately not offered. The meal-add form exposes
   * `count` against portion/percent/gram pseudo-units, but the server ignores
   * it and logs the entire recipe whichever unit is used — measured against a
   * 249 kcal recipe, `count` of 0.5 portions and of half the total weight both
   * added the full 249. Rather than accept a `portions` argument that silently
   * does nothing, log the whole recipe and let the caller log ingredients
   * individually when they ate part of one.
   */
  async logMeal(args: { mealId: string; meal: MealId; date?: string }): Promise<void> {
    const form = (await this.authed(
      `/user/meal/add/form/${encodeURIComponent(args.mealId)}?format=json`,
    )) as Record<string, unknown>;

    // As in logFood: post the form back whole, as the site's frontend does.
    const payload: Record<string, unknown> = { ...form };
    payload['diaryTimeGuid'] = args.meal;
    payload['date'] = args.date === undefined ? todayCzech() : assertCzechDate(args.date);
    payload['selectedUnitGuid'] = PORTION_UNIT;
    payload['count'] = 1;

    await this.authed('/user/meal/add?format=json&=', { method: 'POST', body: payload });
  }

  /** Permanently deletes a saved recipe. */
  async deleteMeal(mealId: string): Promise<void> {
    await this.authed(`/user/settings/meal/delete/${encodeURIComponent(mealId)}?format=json`);
  }
}
