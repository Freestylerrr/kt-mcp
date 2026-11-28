/**
 * Tests that exercise KtClient against a local fake of kaloricketabulky.cz, so
 * the request-timeout and default-unit behaviour is checked without a real
 * account. The fake only mimics the shapes the client reads.
 */

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { GRAM_UNIT, KtClient, KtError, baseUnitOf, parseUnits } from './client.js';

type Handler = (req: IncomingMessage, res: ServerResponse, body: string, pathname: string) => void;

interface Fake {
  url: string;
  close: () => Promise<void>;
}

async function startFake(handler: Handler): Promise<Fake> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8'), new URL(req.url ?? '/', 'http://fake').pathname));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function json(res: ServerResponse, data: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(200, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ code: 0, data }));
}

const SOLID_UNITS = [
  { id: GRAM_UNIT, title: 'g', multiplier: null },
  { id: 'unit-kus', title: 'kus (55 g)', multiplier: '55' },
];
const LIQUID_UNITS = [
  { id: 'unit-ml', title: 'ml', multiplier: null },
  { id: 'unit-sklenice', title: 'sklenice (250 ml)', multiplier: '250' },
];

/** A fake site with a working login and a food form per id, recording diary writes. */
function siteWith(forms: Record<string, { title: string; units: unknown[]; defaultUnit: string }>, writes: unknown[]): Handler {
  return (req, res, body, pathname) => {
    if (pathname === '/login/create') {
      return json(res, null, { 'Set-Cookie': 'JSESSIONID=test-session; Path=/' });
    }
    const form = /^\/foodstuff\/detail\/form\/(.+)$/.exec(pathname);
    if (form) {
      const food = forms[decodeURIComponent(form[1] ?? '')];
      if (!food) return json(res, { guid: 'unknown', unitOptions: [] });
      return json(res, {
        guid: decodeURIComponent(form[1] ?? ''),
        title: food.title,
        unitOptions: food.units,
        unitGuid: food.defaultUnit,
        multiplier: 1,
      });
    }
    if (pathname === '/user/foodstuff/add' && req.method === 'POST') {
      writes.push(JSON.parse(body));
      return json(res, null);
    }
    res.writeHead(404).end();
  };
}

const CREDENTIALS = { email: 'test@example.invalid', password: 'not-a-real-password' };

test('baseUnitOf picks the unit with no multiplier, per food', () => {
  assert.equal(baseUnitOf(parseUnits({ unitOptions: SOLID_UNITS })), GRAM_UNIT);
  assert.equal(baseUnitOf(parseUnits({ unitOptions: LIQUID_UNITS })), 'unit-ml');
  assert.equal(baseUnitOf([]), GRAM_UNIT);
});

test('parseUnits tolerates a missing or malformed unit list', () => {
  assert.deepEqual(parseUnits({}), []);
  assert.deepEqual(parseUnits({ unitOptions: 'nope' }), []);
  assert.deepEqual(parseUnits({ unitOptions: [null, 7, { id: 'a', title: 'A', multiplier: '1 000,5' }] }), [
    { id: 'a', title: 'A', grams: 1000.5 },
  ]);
});

test('logFood without a unit uses grams for a solid food', async () => {
  const writes: unknown[] = [];
  const fake = await startFake(siteWith({ sunka: { title: 'Šunka', units: SOLID_UNITS, defaultUnit: 'unit-kus' } }, writes));
  try {
    const kt = new KtClient(CREDENTIALS, { baseUrl: fake.url });
    const result = await kt.logFood({ foodId: 'sunka', amount: 60, meal: '1', date: '28.11.2026' });
    assert.equal(result.unitId, GRAM_UNIT);
    assert.equal(writes.length, 1);
    assert.deepEqual(
      { unit: (writes[0] as Record<string, unknown>)['unitGuid'], amount: (writes[0] as Record<string, unknown>)['multiplier'] },
      { unit: GRAM_UNIT, amount: 60 },
    );
  } finally {
    await fake.close();
  }
});

test('logFood without a unit uses millilitres for a liquid, not the missing gram unit', async () => {
  const writes: unknown[] = [];
  const fake = await startFake(siteWith({ mleko: { title: 'Mléko', units: LIQUID_UNITS, defaultUnit: 'unit-sklenice' } }, writes));
  try {
    const kt = new KtClient(CREDENTIALS, { baseUrl: fake.url });
    const result = await kt.logFood({ foodId: 'mleko', amount: 200, meal: '2', date: '28.11.2026' });
    assert.equal(result.unitId, 'unit-ml');
    assert.equal((writes[0] as Record<string, unknown>)['unitGuid'], 'unit-ml');
  } finally {
    await fake.close();
  }
});

test('logFood passes an explicitly chosen unit through unchanged', async () => {
  const writes: unknown[] = [];
  const fake = await startFake(siteWith({ sunka: { title: 'Šunka', units: SOLID_UNITS, defaultUnit: 'unit-kus' } }, writes));
  try {
    const kt = new KtClient(CREDENTIALS, { baseUrl: fake.url });
    const result = await kt.logFood({ foodId: 'sunka', amount: 3, unitId: 'unit-kus', meal: '3', date: '28.11.2026' });
    assert.equal(result.unitId, 'unit-kus');
    assert.equal((writes[0] as Record<string, unknown>)['unitGuid'], 'unit-kus');
  } finally {
    await fake.close();
  }
});

test('resolveUnit returns a named unit without a request, and the base unit otherwise', async () => {
  const requests: string[] = [];
  const inner = siteWith({ mleko: { title: 'Mléko', units: LIQUID_UNITS, defaultUnit: 'unit-sklenice' } }, []);
  const fake = await startFake((req, res, body, pathname) => {
    requests.push(pathname);
    inner(req, res, body, pathname);
  });
  try {
    const kt = new KtClient(CREDENTIALS, { baseUrl: fake.url });
    assert.equal(await kt.resolveUnit('mleko', 'unit-sklenice'), 'unit-sklenice');
    assert.equal(requests.length, 0);
    assert.equal(await kt.resolveUnit('mleko'), 'unit-ml');
    assert.equal(requests.length, 1);
  } finally {
    await fake.close();
  }
});

test('a read that gets no answer fails with a timeout, and says nothing about writes', async () => {
  const fake = await startFake(() => {
    // Never answer.
  });
  try {
    const kt = new KtClient(CREDENTIALS, { baseUrl: fake.url, timeoutMs: 150 });
    const started = Date.now();
    await assert.rejects(kt.search('sunka'), (error: unknown) => {
      assert.ok(error instanceof KtError);
      assert.match(error.message, /did not answer within/);
      assert.doesNotMatch(error.message, /may or may not/);
      return true;
    });
    assert.ok(Date.now() - started < 3000, 'should give up quickly');
  } finally {
    await fake.close();
  }
});

test('a write that gets no answer warns that it may have been applied', async () => {
  const inner = siteWith({ sunka: { title: 'Šunka', units: SOLID_UNITS, defaultUnit: 'unit-kus' } }, []);
  const fake = await startFake((req, res, body, pathname) => {
    if (pathname === '/user/foodstuff/add') return; // hang the write only
    inner(req, res, body, pathname);
  });
  try {
    const kt = new KtClient(CREDENTIALS, { baseUrl: fake.url, timeoutMs: 300 });
    await assert.rejects(kt.logFood({ foodId: 'sunka', amount: 60, meal: '1', date: '28.11.2026' }), (error: unknown) => {
      assert.ok(error instanceof KtError);
      assert.match(error.message, /did not answer within/);
      assert.match(error.message, /may or may not have been applied/);
      assert.match(error.message, /get_day_summary/);
      return true;
    });
  } finally {
    await fake.close();
  }
});
