const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { createClient } = require('@supabase/supabase-js');
const routes = require('../routes/api');
const db = require('../services/dbService');

const inbox = { id: 'inbox', name: '收集箱', is_default_inbox: true };
const startAt = '2026-12-20T16:00:00.000Z';
const endAt = '2026-12-21T15:59:59.999Z';
const range = { startAt, endAt };

// Exercise the real query builder without a connection or credentials.
async function setup(t, rows) {
  const calls = [];
  const client = createClient('https://planner.invalid', 'test', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      async fetch(input, init) {
        const url = new URL(input);
        const table = url.pathname.split('/').at(-1);
        calls.push({ table, params: url.searchParams, method: init.method });
        return Response.json(rows(table, url.searchParams, init.method));
      },
    },
  });
  db.__setSupabaseClientForTests(client);
  t.after(() => db.__setSupabaseClientForTests(null));
  const app = Fastify({ logger: false });
  t.after(() => app.close());
  await app.register(routes);
  return { app, calls };
}

test('first view returns inbox tasks and overdue tasks with three scoped reads', async (t) => {
  const { app, calls } = await setup(t, (table, query) => {
    if (table === 'planner_lists') return [inbox];
    return [{ id: query.get('status') === 'eq.open' ? 'past' : 'current' }];
  });
  const result = await app.inject({ url: '/planner/view/u', query: { ...range, dueBefore: startAt } });
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json(), { lists: [inbox], tasks: [{ id: 'current' }], overdue: [{ id: 'past' }] });
  assert.deepEqual(calls.map(call => call.table), ['planner_lists', 'planner_items', 'planner_items']);
  for (const { params } of calls) assert.equal(params.get('user_id'), 'eq.u');
  for (const { params } of calls.slice(1)) {
    assert.equal(params.get('list_id'), 'eq.inbox');
    assert.equal(params.get('type'), 'eq.task');
    assert.equal(params.get('select'), 'id,type,title,due_at,status,list_id,created_at');
  }
  const current = calls.find(({ params }) => params.get('status') === 'neq.archived');
  const overdue = calls.find(({ params }) => params.get('status') === 'eq.open');
  assert.deepEqual(current.params.getAll('due_at'), [`gte.${startAt}`, `lte.${endAt}`]);
  assert.deepEqual(overdue.params.getAll('due_at'), [`lte.${startAt}`]);
});

test('selected list without overdue costs one read and rejects invalid dates', async (t) => {
  const { app, calls } = await setup(t, () => []);
  const result = await app.inject({ url: '/planner/view/u', query: { ...range, listId: 'work' } });
  assert.deepEqual(result.json(), { tasks: [], overdue: [] });
  assert.equal(calls[0].params.get('list_id'), 'eq.work');
  const invalid = await app.inject({ url: '/planner/view/u', query: { startAt: 'invalid', endAt } });
  assert.equal(invalid.statusCode, 400);
  assert.equal(calls.length, 1);
});

test('an empty account creates the inbox before choosing the task list', async (t) => {
  let created = false;
  const { app, calls } = await setup(t, (table, _query, method) => {
    if (table !== 'planner_lists') return [];
    if (method === 'POST') { created = true; return inbox; }
    return created ? [inbox] : [];
  });
  const result = await app.inject({ url: '/planner/view/u', query: range });
  assert.deepEqual(result.json().lists, [inbox]);
  assert.equal(calls.at(-1).params.get('list_id'), 'eq.inbox');
});

test('birthdays require just one narrow read for 100 people', async (t) => {
  const { app, calls } = await setup(t, () => Array.from({ length: 100 }, (_, id) => ({ id, name: '朋友', birthday: '2000-12-20' })));
  const result = await app.inject({ url: '/planner/birthdays/u' });
  assert.equal(result.json().length, 100);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].table, 'people_profiles');
  assert.equal(calls[0].params.get('select'), 'id,name,birthday');
  assert.equal(calls[0].params.get('user_id'), 'eq.u');
  assert.equal(calls[0].params.get('birthday'), 'not.is.null');
});
