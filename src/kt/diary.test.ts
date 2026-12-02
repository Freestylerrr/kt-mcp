/**
 * Diary tests against a local fake of kaloricketabulky.cz. All data here is
 * synthetic; the shapes mirror what the site returns.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KtClient, parseDiary, parseProgress, trimSummary } from './client.js';

const ID_HAM = 'a'.repeat(32);
const ID_MILK = 'b'.repeat(32);
const ID_RECIPE = 'c'.repeat(32);

const DIARY = {
  date: 1796169600000,
  energyUnit: 'kcal',
  times: [
    {
      id: '1',
      title: 'Snídaně',
      foodstuff: [
        { id: ID_HAM, type: 'foodstuff', title: 'Test šunka', unit: '60 x 1 g', energy: '88,1', protein: 11.1, carbohydrate: 0.3, fat: 4.74, fiber: null, sugar: 0.2, salt: 1.5 },
        { id: ID_MILK, type: 'foodstuff', title: 'Test mléko', unit: '250 x 1 ml', energy: '1 043,5', protein: 8, carbohydrate: 12, fat: 3.5, fiber: 0, sugar: 12, salt: 0.2 },
      ],
      notes: [],
    },
    { id: '2', title: 'Dopolední svačina', foodstuff: [], notes: [] },
    {
      id: '3',
      title: 'Oběd',
      foodstuff: [{ id: ID_RECIPE, type: 'meal', title: 'Test polévka', unit: '1 x 1 porce', energy: '200', protein: 5, carbohydrate: 20, fat: 8 }],
    },
  ],
  activities: [{ type: 'activity', title: 'Chůze', energy: '165', steps: 3732 }],
  proteinTotal: 0,
  carbohydrateTotal: 0,
  fatTotal: 0,
};

test('parseDiary groups by meal, skips empty meals and sums macros itself', () => {
  const d = parseDiary('02.12.2026', DIARY);
  assert.deepEqual(d.meals.map(m => m.meal_id), ['1', '3']);
  assert.equal(d.meals[0]?.entries.length, 2);
  assert.equal(d.meals[0]?.kcal, 1131.6);
  assert.equal(d.totals.kcal, 1331.6);
  assert.equal(d.totals.protein, 24.1);
  assert.equal(d.totals.carbs, 32.3);
  assert.equal(d.totals.fat, 16.2);
  assert.equal(d.activities[0]?.kcal, 165);
});

test('parseDiary parses Czech numbers and flags entries lacking data', () => {
  const d = parseDiary('02.12.2026', DIARY);
  assert.equal(d.meals[0]?.entries[1]?.kcal, 1043.5);
  assert.equal(d.meals[0]?.entries[0]?.fibre, null);
  assert.equal(d.entriesMissing.fibre, 2); // ham null + recipe absent
  assert.equal(d.entriesMissing.kcal, undefined);
});

test('only plain foodstuff entries with a valid id are deletable', () => {
  const d = parseDiary('02.12.2026', DIARY);
  const all = d.meals.flatMap(m => m.entries);
  assert.equal(all.find(e => e.id === ID_HAM)?.deletable, true);
  assert.equal(all.find(e => e.id === ID_RECIPE)?.deletable, false);
  const bad = parseDiary('x', { times: [{ id: '1', foodstuff: [{ id: '../x', type: 'foodstuff', energy: '1' }] }] });
  assert.equal(bad.meals[0]?.entries[0]?.deletable, false);
});

test('parseDiary survives garbage and empty days', () => {
  for (const junk of [null, undefined, 'x', 5, [], {}, { times: 'nope' }, { times: [null, 3, { foodstuff: 'x' }] }]) {
    const d = parseDiary('02.12.2026', junk);
    assert.deepEqual(d.meals, []);
    assert.equal(d.totals.kcal, 0);
  }
});

test('trimSummary drops weekly series but keeps the rest', () => {
  const out = trimSummary({ energy: 1200, weekEnergy: [1, 2], weekDrink: [], weekActivity: [], weekDate: [], todayDiaryTimes: null, weight: 80 });
  assert.deepEqual(out, { energy: 1200, weight: 80 });
  assert.equal(trimSummary(null), null);
});

const PROGRESS = {
  code: 0,
  items: [
    { title: null, unit: 'kcal', goal: '2 100', actual: '1 331', percent: 63, actualValue: 0.0, code: 'total' },
    { title: 'Pitný režim', unit: 'l', goal: '2', actual: '0,36', percent: 18, actualValue: 0.0, code: null },
  ],
  itemsDynamic: [
    [
      { unit: 'g', goal: '140', actual: '24', percent: 17, actualValue: 24.0891, code: 'protein' },
      { unit: 'g', goal: '210', actual: '32', percent: 15, actualValue: 32.3, code: 'carbohydrate' },
      { unit: 'g', goal: '80', actual: '16,2', percent: 20, actualValue: 16.24, code: 'fat' },
      { unit: 'g', goal: '27,5', actual: '40', percent: 145, actualValue: 40.04, code: 'fiber' },
    ],
  ],
  foodstuffEnergyTotal: 1331.6,
};

test('parseProgress reads goals, precise actuals and computes what is left', () => {
  const p = parseProgress(PROGRESS);
  assert.deepEqual(Object.keys(p ?? {}).sort(), ['carbs', 'fat', 'fibre', 'kcal', 'protein']);
  assert.deepEqual(p?.['kcal'], { unit: 'kcal', actual: 1331.6, goal: 2100, remaining: 768.4, percent: 63 });
  assert.equal(p?.['protein']?.actual, 24.1);
  assert.equal(p?.['protein']?.remaining, 115.9);
  assert.equal(p?.['fibre']?.goal, 27.5);
  assert.equal(p?.['fibre']?.remaining, -12.5); // exceeded
});

test('parseProgress returns null for garbage instead of throwing', () => {
  for (const junk of [null, undefined, 'x', [], {}, { items: 'x', itemsDynamic: [null, 'x'] }]) {
    assert.equal(parseProgress(junk), null);
  }
});

interface Fake { url: string; close: () => Promise<void>; }

async function startFake(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Fake> {
  const server = createServer(handler);
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

function reply(res: ServerResponse, data: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ code: 0, data }));
}

test('getDiary and deleteDiaryEntry hit the expected paths over HTTP', async () => {
  const seen: string[] = [];
  const fake = await startFake((req, res) => {
    const url = req.url ?? '';
    seen.push(`${req.method} ${url}`);
    if (url.startsWith('/login/create')) return reply(res, null, { 'Set-Cookie': 'JSESSIONID=t; Path=/' });
    if (url === '/user/diary/02.12.2026/get?format=json') return reply(res, DIARY);
    if (url === `/user/diary/foodstuff/delete/${ID_HAM}?format=json`) return reply(res, null);
    res.writeHead(404).end();
  });
  try {
    const kt = new KtClient({ email: 'a@example.invalid', password: 'x' }, { baseUrl: fake.url });
    const diary = await kt.getDiary('02.12.2026');
    assert.equal(diary.totals.kcal, 1331.6);
    await kt.deleteDiaryEntry(ID_HAM);
    assert.ok(seen.includes(`GET /user/diary/foodstuff/delete/${ID_HAM}?format=json`));
  } finally {
    await fake.close();
  }
});

test('invalid dates and entry ids never reach the network', async () => {
  const seen: string[] = [];
  const fake = await startFake((req, res) => { seen.push(req.url ?? ''); reply(res, null); });
  try {
    const kt = new KtClient({ email: 'a@example.invalid', password: 'x' }, { baseUrl: fake.url });
    await assert.rejects(kt.getDiary('2026-12-02'), /Invalid date/);
    await assert.rejects(kt.getDiary('../../x'), /Invalid date/);
    for (const bad of ['', 'abc', '../../user/delete', `${ID_HAM}/../x`, `${ID_HAM}?x=1`, 'g'.repeat(32)]) {
      await assert.rejects(kt.deleteDiaryEntry(bad), /Invalid diary entry id/);
    }
    assert.deepEqual(seen, []);
  } finally {
    await fake.close();
  }
});

test('getDiary adds progress from the summary call; its failure does not break the diary', async () => {
  let summaryOk = true;
  const seen: string[] = [];
  const fake = await startFake((req, res) => {
    const url = req.url ?? '';
    seen.push(url);
    if (url.startsWith('/login/create')) return reply(res, null, { 'Set-Cookie': 'JSESSIONID=t; Path=/' });
    if (url === '/user/diary/02.12.2026/get?format=json') return reply(res, DIARY);
    if (url === '/user/diary/summary/02.12.2026/get?format=json') {
      if (!summaryOk) return void res.writeHead(500).end('boom');
      return reply(res, PROGRESS);
    }
    res.writeHead(404).end();
  });
  try {
    const kt = new KtClient({ email: 'a@example.invalid', password: 'x' }, { baseUrl: fake.url });
    const withGoals = await kt.getDiary('02.12.2026');
    assert.equal(withGoals.progress?.['kcal']?.remaining, 768.4);
    assert.equal(withGoals.totals.kcal, 1331.6);

    summaryOk = false;
    const without = await kt.getDiary('02.12.2026');
    assert.equal(without.progress, null);
    assert.equal(without.meals.length, 2);

    seen.length = 0;
    await kt.getDiary('02.12.2026', { withProgress: false });
    assert.deepEqual(seen, ['/user/diary/02.12.2026/get?format=json']);
  } finally {
    await fake.close();
  }
});
