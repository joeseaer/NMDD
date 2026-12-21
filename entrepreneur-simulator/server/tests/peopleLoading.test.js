const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { createClient } = require('@supabase/supabase-js');
const db = require('../services/dbService');
const documents = require('../services/documentContextService');

// Exercise the installed PostgREST builder without a network or an AI key.
test.mock.method(require('../services/llmConfig'), 'getLlmApiKey', () => '');
const { getSecretaryDaily } = require('../services/secretaryService');
test.after(() => test.mock.restoreAll());

function setupPeople(t, length, cap = 1000, legacy = false) {
  const calls = [];
  const people = Array.from({ length }, (_, id) => ({
    id,
    name: '用户' + id,
    identity: '同事',
    birthday: '2001-01-01',
    private_info: id === 0 ? JSON.stringify({ ai_followup_suggestion: '旧建议' }) : 'invalid json',
    ai_followup_suggestion: id === 1 ? '新建议' : null,
    interaction_logs: id === 1 ? [] : [{ event_context: '最近' + id, event_date: '2026-11-09' }],
  }));
  const client = createClient('https://people.invalid', 'test', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      async fetch(input, init) {
        const url = new URL(input);
        const params = url.searchParams;
        calls.push({ path: url.pathname, params, prefer: init.headers.get('Prefer') });
        const fields = params.get('select');
        if (legacy && fields.includes('interaction_logs(')) {
          return Response.json({ code: 'PGRST200', message: 'Missing relationship' }, { status: 400 });
        }
        if (url.pathname.endsWith('/interaction_logs')) {
          const filter = params.get('person_id');
          const logs = [
            { person_id: 0, event_context: '最新', event_date: '2026-11-11' },
            { person_id: 0, event_context: '旧的', event_date: '2026-11-09' },
            { person_id: 2, event_context: '另一人', event_date: '2026-11-08' },
          ];
          return Response.json(logs.filter(row => filter.includes(String(row.person_id))).slice(0, cap));
        }
        const offset = Number(params.get('offset'));
        const size = Math.min(cap, Number(params.get('limit')));
        const rows = people.slice(offset, offset + size).map(({ interaction_logs, ...person }) => {
          if (fields === '*') return person;
          if (fields.includes('interaction_logs(')) return { ...person, interaction_logs };
          return Object.fromEntries(fields.split(',').map(key => [key, person[key]]));
        });
        return Response.json(rows, {
          headers: { 'Content-Range': `${offset}-${offset + rows.length - 1}/${length}` },
        });
      },
    },
  });
  db.__setSupabaseClientForTests(client);
  t.after(() => db.__setSupabaseClientForTests(null));
  return calls;
}

test('100 people and their individual latest interactions use one scoped request', async (t) => {
  const calls = setupPeople(t, 100);
  const people = await db.getPeopleProfiles('u1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/rest/v1/people_profiles');
  const { params } = calls[0];
  assert.equal(params.get('user_id'), 'eq.u1');
  assert.equal(params.get('select'), '*,interaction_logs(event_context,event_date)');
  assert.equal(params.get('interaction_logs.order'), 'event_date.desc');
  assert.equal(params.get('interaction_logs.limit'), '1');
  assert.equal(people.length, 100);
  assert.equal(people[0].ai_followup_suggestion, '旧建议');
  assert.equal(people[1].ai_followup_suggestion, '新建议');
  assert.equal(people[2].ai_followup_suggestion, null);
  assert.equal(people[1].last_interaction, null);
  assert.equal(people[1].last_interaction_date, null);
  assert.equal(people[99].last_interaction, '最近99');
  assert.equal(people[99].last_interaction_date, '2026-11-09');
  assert.ok(!('interaction_logs' in people[0]));
});

test('people choices return only names, identities and ids, preserving the full route', async (t) => {
  const calls = setupPeople(t, 3, 2);
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await app.register(require('../routes/api'));
  const choices = await app.inject({ url: '/people/u5?view=choices' });
  assert.equal(choices.statusCode, 200);
  assert.equal(choices.json().length, 3);
  assert.deepEqual(choices.json()[2], { id: 2, name: '用户2', identity: '同事' });
  assert.equal(calls.length, 2);
  for (const { params } of calls) {
    assert.equal(params.get('select'), 'id,name,identity');
    assert.equal(params.get('user_id'), 'eq.u5');
    assert.equal(params.has('interaction_logs.limit'), false);
  }
  const full = await app.inject({ url: '/people/u5' });
  assert.equal(full.json()[0].last_interaction, '最近0');
});

test('legacy profiles survive a missing foreign key and histories exceeding the server cap', async (t) => {
  const calls = setupPeople(t, 3, 2, true);
  const people = await db.getPeopleProfiles('u6');
  assert.deepEqual(people.map(p => p.last_interaction), ['最新', null, '另一人']);
  assert.equal(people[0].ai_followup_suggestion, '旧建议');
  const logCalls = calls.filter(c => c.path.endsWith('/interaction_logs'));
  assert.equal(logCalls[0].params.get('order'), 'event_date.desc');
  assert.deepEqual(logCalls.map(c => c.params.get('person_id')), ['in.(0,1,2)', 'in.(1,2)', 'in.(1)']);
  assert.ok(calls.filter(c => c.path.endsWith('/people_profiles')).every(c => c.params.get('user_id') === 'eq.u6'));
});

test('profile and birthday reads cover every page even below the requested page size', async (t) => {
  const calls = setupPeople(t, 1001, 400);
  for (const read of [db.getPeopleProfiles, db.getPlannerBirthdays]) {
    const rows = await read('u2');
    assert.equal(rows.length, 1001);
    assert.equal(rows[1000].id, 1000);
    assert.deepEqual(calls.map(c => c.params.get('offset')), ['0', '400', '800']);
    for (const { params, prefer } of calls) {
      assert.equal(params.get('user_id'), 'eq.u2');
      assert.equal(params.get('order'), 'updated_at.desc,id.asc');
      assert.match(prefer, /count=exact/);
    }
    calls.length = 0;
  }
});

test('daily secretary shares overlapping reads and limits contact fields and rows at source', async (t) => {
  const calls = setupPeople(t, 200);
  const planner = t.mock.method(db, 'listPlannerItems', async () => []);
  const context = t.mock.method(documents, 'buildDecisionDocumentContext', async () => ({ references: [] }));
  const daily = (refresh = false) => getSecretaryDaily({ userId: 'u3', refresh });
  const [first, second] = await Promise.all([daily(), daily()]);
  assert.deepEqual(first, second);
  assert.equal(first.cached, false);
  assert.equal((await daily()).cached, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.get('limit'), '30');
  assert.equal(calls[0].params.get('select'), 'id,name,identity,relationship_strength,private_info,interaction_logs(event_context,event_date)');
  assert.equal(planner.mock.callCount(), 2);
  assert.equal(context.mock.callCount(), 1);
  assert.match(context.mock.calls[0].arguments[0].query, /最近29/);
  assert.doesNotMatch(context.mock.calls[0].arguments[0].query, /最近30/);
  assert.equal((await daily(true)).cached, false);
  assert.equal(calls.length, 2);
});

test('a failed daily load can retry and a late response cannot overwrite a manual refresh', async (t) => {
  t.mock.method(db, 'getPeopleProfiles', async () => []);
  t.mock.method(db, 'listPlannerItems', async () => []);
  let release;
  let attempts = 0;
  t.mock.method(documents, 'buildDecisionDocumentContext', async () => {
    if (++attempts === 1) throw new Error('offline');
    if (attempts === 2) return new Promise(resolve => { release = resolve; });
    return { references: ['fresh'] };
  });
  const daily = (refresh = false) => getSecretaryDaily({ userId: 'u4', refresh });
  await assert.rejects(daily(), /offline/);
  const previous = daily();
  await daily(true);
  release({ references: ['old'] });
  await previous;
  assert.deepEqual((await daily()).document_context.references, ['fresh']);
});
