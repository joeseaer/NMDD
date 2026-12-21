import { expect, test } from '@playwright/test';

const day = (url: URL) => ({
  lists: [{ id: 'inbox', name: '收集箱', is_default_inbox: true }],
  tasks: [{ id: 'today', type: 'task', title: '当日待办', status: 'open', due_at: url.searchParams.get('startAt') }],
  overdue: [],
});
const verified = { 'X-NMDD-Authenticated': '1' };

test('the protected view replaces the session round trip and loads before the app starts', async ({ page }) => {
  const reads: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(/\/(?:assets\/index-[\w-]+\.js|src\/main\.tsx)(?:\?.*)?$/, async route => {
    await gate;
    return route.continue();
  });
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    reads.push(url.pathname);
    if (url.pathname.startsWith('/api/planner/view/')) {
      return route.fulfill({ headers: verified, json: day(url) });
    }
    return route.fulfill({ json: [] });
  });
  try {
    await page.goto('/', { waitUntil: 'commit' });
    await expect.poll(() => reads).toEqual([expect.stringMatching(/^\/api\/planner\/view\//)]);
    await expect(page.locator('#root')).toBeEmpty();
  } finally {
    release();
  }
  await expect(page.locator('input[value="当日待办"]')).toBeVisible();
  await expect(page).toHaveURL(/\/planner$/);
  expect(reads.filter(path => path.startsWith('/api/planner/view/'))).toHaveLength(1);
  expect(reads).not.toContain('/api/auth/session');
});

test('an expired session never mounts the planner, and login starts a fresh read', async ({ page }) => {
  const reads: string[] = [];
  let signedIn = false;
  await page.addInitScript(() => localStorage.setItem('sidebar_collapsed', 'false'));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url());
    reads.push(url.pathname);
    if (url.pathname === '/api/auth/login') {
      signedIn = true;
      return route.fulfill({ json: { authenticated: true } });
    }
    if (!signedIn) return route.fulfill({ status: 401, json: { error: '请先登录' } });
    if (url.pathname.startsWith('/api/planner/view/')) return route.fulfill({ headers: verified, json: day(url) });
    return route.fulfill({ json: [] });
  });
  await page.goto('/planner');
  await expect(page.getByRole('heading', { name: '身份验证' })).toBeVisible();
  expect(reads).toEqual([expect.stringMatching(/^\/api\/planner\/view\//)]);
  await expect(page.locator('nav, main main')).toHaveCount(0);
  await page.getByLabel('账号').fill('test');
  await page.getByLabel('密码').fill('test');
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.locator('input[value="当日待办"]')).toBeVisible();
  expect(reads.filter(path => path.startsWith('/api/planner/view/'))).toHaveLength(2);
});

for (const status of [200, 500]) {
  test('unverified home response ' + status + ' requires a separate valid session', async ({ page }) => {
    const reads: string[] = [];
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      reads.push(url.pathname);
      if (url.pathname === '/api/auth/session') return route.fulfill({ status: 401, json: { authenticated: false } });
      return route.fulfill({ status, json: day(url) });
    });
    await page.goto('/planner');
    await expect(page.getByRole('heading', { name: '身份验证' })).toBeVisible();
    expect(reads).toEqual([expect.stringMatching(/^\/api\/planner\/view\//), '/api/auth/session']);
    await expect(page.locator('nav, main main')).toHaveCount(0);
  });
}

test('a slow database does not lock navigation and its eventual response is used once', async ({ page }) => {
  const reads: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    reads.push(url.pathname);
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: { authenticated: true } });
    if (url.pathname.startsWith('/api/planner/view/')) {
      await gate;
      return route.fulfill({ headers: verified, json: day(url) });
    }
    return route.fulfill({ json: [] });
  });
  try {
    await page.goto('/');
    await expect(page.getByRole('link', { name: '日程待办' })).toBeVisible();
    expect(reads).toContain('/api/auth/session');
  } finally {
    release();
  }
  await expect(page.locator('input[value="当日待办"]')).toBeVisible();
  expect(reads.filter(path => path.startsWith('/api/planner/view/'))).toHaveLength(1);
});

test('research documents open before optional people finish and survive a people lookup failure', async ({ page }) => {
  const document = {
    id: 'performance-document', title: '性能验收文档', category: 'note',
    domain: 'research', research_type: 'document', tags: [], version: 'V1.0',
    created_at: '2026-11-09T00:00:00Z', updated_at: '2026-11-09T00:00:00Z',
    content: '这段正文无需等待人物列表。',
    content_json: {
      type: 'doc', content: [{
        type: 'paragraph', attrs: { blockId: 'performance-paragraph' },
        content: [{ type: 'text', text: '这段正文无需等待人物列表。' }],
      }],
    },
    content_schema_version: 2, content_revision: 1,
    related: { scenes: [], people: [], sops: [] }, history: [], validation: [],
  };
  let releasePeople!: () => void;
  let peopleFinished = false;
  const peopleGate = new Promise<void>(resolve => { releasePeople = resolve; });
  const runtimeErrors: string[] = [];
  page.on('pageerror', error => runtimeErrors.push(error.message));
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/session') return route.fulfill({ json: { authenticated: true } });
    if (path.startsWith('/api/sop/')) return route.fulfill({ json: [document] });
    if (path.startsWith('/api/people/')) {
      await peopleGate;
      await route.fulfill({ status: 503, json: { error: '人物查询暂时不可用' } });
      peopleFinished = true;
      return;
    }
    return route.fulfill({ status: 404, json: { error: 'unmocked' } });
  });
  try {
    await page.goto('/research?type=document&doc=performance-document');
    await expect(page.getByPlaceholder('科研记录标题')).toHaveValue('性能验收文档', { timeout: 30000 });
    await expect(page.locator('.ProseMirror')).toContainText('这段正文无需等待人物列表。');
    expect(peopleFinished).toBe(false);
    releasePeople();
    await expect.poll(() => peopleFinished).toBe(true);
    await expect(page.getByPlaceholder('科研记录标题')).toHaveValue('性能验收文档');
    await expect(page.getByText('无法载入科研记录')).toHaveCount(0);
    expect(runtimeErrors).toEqual([]);
  } finally {
    releasePeople();
  }
});
