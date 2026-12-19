import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');

function startMockCollectServer(readData) {
  return new Promise((resolveServer) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/read.json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(readData));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveServer({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
    } catch {
      // server not ready yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

describe('/read SSR URL scheme validation', () => {
  it('blocks unsafe link schemes across all 3 book lists and keeps valid https links', async () => {
    const marker = 'javascript:void(0)/*inert-deeplink-marker*/';
    const baseData = JSON.parse(readFileSync(resolve(ROOT, 'src/data/read.json'), 'utf8'));
    const poisoned = structuredClone(baseData);

    // Inject unsafe schemes into all 3 link lists while leaving at least one valid link in each
    const validLongestLink = poisoned.longest[1].link;
    const validNotebookLink = poisoned.notebooks.top[4].link;
    const validRecentLink = poisoned.shelf.recent[2].link;

    poisoned.longest[0].link = marker;
    poisoned.notebooks.top[0].link = marker;
    poisoned.notebooks.top[1].link = 'JAVASCRIPT:alert(1)';
    poisoned.notebooks.top[2].link = '   javascript: alert(1) ';
    poisoned.notebooks.top[3].link = 'data:text/html,<script>alert(1)</script>';
    poisoned.shelf.recent[0].link = marker;
    poisoned.shelf.recent[1].link = 'vbscript:msgbox(1)';

    const { server, url: collectUrl } = await startMockCollectServer(poisoned);
    const port = 4391;
    const astro = spawn(
      process.execPath,
      [resolve(ROOT, 'node_modules/astro/astro.js'), 'dev', '--host', '127.0.0.1', '--port', String(port)],
      {
        cwd: ROOT,
        env: { ...process.env, COLLECT_URL: collectUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    try {
      const res = await waitForServer(`http://127.0.0.1:${port}/read`);
      assert.equal(res.status, 200);
      const html = await res.text();

      const expectedHref = `href="${marker}"`;
      assert.equal(html.split(expectedHref).length - 1, 0, 'marker href must not appear in rendered /read HTML');
      assert.doesNotMatch(html, /href="\s*(javascript|data|vbscript):/i);

      // Poisoned entries fall back to WeRead search URL
      const expectedFallback = `https://weread.qq.com/web/search/books?keyword=${encodeURIComponent(poisoned.longest[0].title)}`;
      assert.equal(html.includes(`href="${expectedFallback}"`), true);

      // Valid https://weread.qq.com/... links remain intact
      assert.equal(html.includes(`href="${validLongestLink}"`), true);
      assert.equal(html.includes(`href="${validNotebookLink}"`), true);
      assert.equal(html.includes(`href="${validRecentLink}"`), true);

      // External book links include rel="noopener noreferrer"
      assert.equal(html.includes('rel="noopener noreferrer"'), true);
    } finally {
      astro.kill('SIGTERM');
      await new Promise((r) => server.close(r));
    }
  });
});
