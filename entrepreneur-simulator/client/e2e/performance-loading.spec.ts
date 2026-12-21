import { expect, test } from '@playwright/test';

test('login gates private reads and the planner consumes its initial request once', async ({ page }) => {
  const reads: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  let plannerRequested = false;
  let releasePlanner!: () => void;
  const chunk = new Promise<void>(resolve => { releasePlanner = resolve; });
  await page.route('**/Planner*', async route => {
    plannerRequested = true;
    await chunk;
    return route.continue();
  });
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    reads.push(url.pathname);
    if (url.pathname === '/api/auth/session') return route.fulfill({ status: 401, json: { authenticated: false } });
    if (url.pathname === '/api/auth/login') return route.fulfill({ json: { authenticated: true } });
    if (url.pathname.startsWith('/api/planner/view/')) {
      return route.fulfill({ json: {
        lists: [{ id: 'inbox', name: '收集箱', is_default_inbox: true }],
        tasks: [{ id: 'today', type: 'task', title: '当日待办', status: 'open', due_at: url.searchParams.get('startAt') }],
        overdue: [],
      } });
    }
    return route.fulfill({ json: [] });
  });
  const plannerReads = () => reads.filter(path => path.startsWith('/api/planner/view/')).length;
  try {
    await page.goto('/planner');
    await expect(page.getByRole('heading', { name: '身份验证' })).toBeVisible();
    expect(reads).toEqual(['/api/auth/session']);
    expect(plannerRequested).toBe(false);
    await page.getByLabel('账号').fill('test');
    await page.getByLabel('密码').fill('test');
    await page.getByRole('button', { name: '登录' }).click();
    await expect.poll(() => plannerRequested).toBe(true);
    await expect.poll(plannerReads).toBe(1);
  } finally {
    releasePlanner();
  }
  await expect(page.locator('input[value="当日待办"]')).toBeVisible();
  expect(plannerReads()).toBe(1);
  expect(errors).toEqual([]);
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
