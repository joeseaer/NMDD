import { expect, test } from '@playwright/test';

for (const [domain, url] of [
  ['life', '/notes?view=notes'],
  ['research', '/research?type=document'],
]) {
  test(`${domain} list opens without the editor and shows the selected document while code loads`, async ({ page }) => {
    const record = {
      id: 'example', title: '本地测试文档', content: '文档正文', content_revision: 1,
      category: 'note', domain, research_type: domain === 'research' ? 'document' : null,
    };
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/auth/session') return route.fulfill({ json: { authenticated: true } });
      if (path.startsWith('/api/sop/')) return route.fulfill({ json: [record] });
      if (path.startsWith('/api/people/')) return route.fulfill({ json: [] });
      return route.fulfill({ status: 404, json: {} });
    });

    let release!: () => void;
    const loadGate = new Promise<void>(resolve => { release = resolve; });
    let editorRequested = false;
    let mapRequested = false;
    page.on('request', request => {
      if (request.url().includes('/MindMapExtension')) mapRequested = true;
    });
    await page.route('**/SmartDocumentEditor*', async route => {
      editorRequested = true;
      await loadGate;
      return route.continue();
    });
    try {
      await page.goto(url);
      const item = page.getByRole('treeitem').getByTitle(record.title, { exact: true });
      await expect(item).toBeVisible();
      expect(editorRequested).toBe(false);
      await item.click();
      await expect(page.getByText('正在加载编辑器…')).toBeVisible();
      await expect(page.getByRole('textbox', { name: /标题/ }).first()).toHaveValue(record.title);
    } finally {
      release();
    }
    await expect(page.locator('.ProseMirror')).toContainText(record.content);
    expect(editorRequested).toBe(true);
    expect(mapRequested).toBe(false);
  });
}
