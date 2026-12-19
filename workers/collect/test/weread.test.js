import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildRead, safeBookUrl } from '../src/weread.js';
import worker from '../src/index.js';

const FALLBACK = (title) => `https://weread.qq.com/web/search/books?keyword=${encodeURIComponent(title)}`;

describe('safeBookUrl', () => {
  it('allows valid https and http URLs', () => {
    const weread = 'https://weread.qq.com/book-detail?type=1&v=d67323d05e0c3cd67b3b688';
    assert.equal(safeBookUrl(weread, '三体'), weread);

    const httpUrl = 'http://weread.qq.com/book-detail?type=1&v=123';
    assert.equal(safeBookUrl(httpUrl, '三体'), httpUrl);
  });

  it('rejects unsafe schemes, mixed-case, whitespace-prefixed, control chars, relative, malformed, and non-string values', () => {
    const unsafeCases = [
      'javascript:void(0)/*inert-deeplink-marker*/',
      'JAVASCRIPT:alert(1)',
      '   javascript: alert(1) ',
      '\tjava\nscript:alert(1)',
      '\x01javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'DATA:text/plain,hello',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      '/book-detail?v=123',
      '//evil.example/book',
      'not a url',
      '',
      null,
      undefined,
      123,
      { href: 'https://weread.qq.com/book-detail' },
    ];

    for (const bad of unsafeCases) {
      assert.equal(
        safeBookUrl(bad, '测试书名'),
        FALLBACK('测试书名'),
        `expected fallback for ${JSON.stringify(bad)}`,
      );
    }
  });
});

function createMockDb() {
  const kv = new Map();
  const runs = [];
  return {
    kv,
    runs,
    prepare(sql) {
      return {
        args: [],
        bind(...args) {
          this.args = args;
          return this;
        },
        async first() {
          if (sql.includes('SELECT value FROM kv')) {
            const key = this.args[0];
            return kv.has(key) ? { value: kv.get(key) } : null;
          }
          return null;
        },
        async run() {
          if (sql.includes('INSERT INTO kv')) {
            kv.set(this.args[0], this.args[1]);
          } else if (sql.includes('INSERT INTO runs')) {
            runs.push(this.args);
          }
          return { success: true };
        },
      };
    },
    async batch(stmts) {
      for (const s of stmts) await s.run();
      return [];
    },
  };
}

describe('buildRead and worker /run/weread-daily', () => {
  it('sanitizes unsafe deepLink values across longest, notebooks.top, and shelf.recent while preserving valid https links', async () => {
    const marker = 'javascript:void(0)/*inert-deeplink-marker*/';
    const validLink = 'https://weread.qq.com/book-detail?type=1&v=valid123';
    const nowSec = Math.floor(Date.now() / 1000);

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      let payload;
      if (body.api_name === '/readdata/detail' && body.mode === 'overall') {
        payload = {
          registTime: nowSec,
          totalReadTime: 7200,
          readDays: 5,
          preferTime: Array(24).fill(100),
          readLongest: [
            { book: { bookId: '1', title: '恶意最长', author: '作者A', deepLink: marker }, readTime: 3600, tags: [] },
            { book: { bookId: '2', title: '正常最长', author: '作者B', deepLink: validLink }, readTime: 1800, tags: [] },
          ],
          readStat: [
            { stat: '读过', counts: '2' },
            { stat: '读完', counts: '1' },
            { stat: '笔记', counts: '3' },
          ],
          preferCategory: [],
          preferAuthor: [],
          preferPublisher: [],
        };
      } else if (body.api_name === '/readdata/detail') {
        payload = { totalReadTime: 7200, readDays: 5, readTimes: { [nowSec]: 3600 } };
      } else if (body.api_name === '/shelf/sync') {
        payload = {
          books: [
            {
              bookId: '1',
              title: '恶意最近',
              author: '作者A',
              deepLink: marker,
              readUpdateTime: nowSec,
              finishReading: 0,
              secret: 0,
            },
            {
              bookId: '2',
              title: '正常最近',
              author: '作者B',
              deepLink: validLink,
              readUpdateTime: nowSec - 60,
              finishReading: 1,
              secret: 0,
            },
          ],
        };
      } else if (body.api_name === '/user/notebooks') {
        payload = {
          totalBookCount: 2,
          totalNoteCount: 3,
          hasMore: false,
          books: [
            {
              book: { bookId: '1', title: '恶意笔记', author: '作者A', deepLink: marker },
              noteCount: 2,
              reviewCount: 1,
              bookmarkCount: 0,
              readingProgress: 50,
            },
            {
              book: { bookId: '2', title: '正常笔记', author: '作者B', deepLink: validLink },
              noteCount: 1,
              reviewCount: 0,
              bookmarkCount: 0,
              readingProgress: 100,
            },
          ],
        };
      } else {
        throw new Error(`unexpected api_name: ${body.api_name}`);
      }
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    try {
      const db = createMockDb();
      const env = { WEREAD_API_KEY: 'test-key', ADMIN_TOKEN: 'secret-token', DB: db };

      const direct = await buildRead(env);
      assert.equal(direct.longest[0].link, FALLBACK('恶意最长'));
      assert.equal(direct.longest[1].link, validLink);
      assert.equal(direct.notebooks.top[0].link, FALLBACK('恶意笔记'));
      assert.equal(direct.notebooks.top[1].link, validLink);
      assert.equal(direct.shelf.recent[0].link, FALLBACK('恶意最近'));
      assert.equal(direct.shelf.recent[1].link, validLink);

      // Also exercise the worker HTTP routes POST /run/weread-daily -> GET /read.json
      const runRes = await worker.fetch(
        new Request('https://worker.test/run/weread-daily', {
          method: 'POST',
          headers: { Authorization: 'Bearer secret-token' },
        }),
        env,
      );
      assert.equal(runRes.status, 200);

      const readRes = await worker.fetch(new Request('https://worker.test/read.json'), env);
      assert.equal(readRes.status, 200);
      const readJsonText = await readRes.text();
      assert.equal(readJsonText.includes(marker), false);
      assert.equal(readJsonText.includes('javascript:'), false);
      assert.equal(readJsonText.includes(validLink), true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
