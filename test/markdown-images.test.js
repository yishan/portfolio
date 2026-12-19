import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const CONTENT_DIR = resolve(ROOT, 'src/content');

function collectMarkdownFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('Markdown image asset pipeline guardrails', () => {
  it('does not link directly to /assets/ in any src/content Markdown file', () => {
    const mdFiles = collectMarkdownFiles(CONTENT_DIR);
    assert.ok(mdFiles.length > 0, 'Expected Markdown files under src/content/');

    const violations = [];
    const mdImagePattern = /!\[[^\]]*\]\(\s*\/assets\/[^)]+\)/g;
    const htmlImagePattern = /<img\b[^>]*\bsrc=["']\/assets\/[^"']+["']/gi;

    for (const file of mdFiles) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(mdImagePattern)) {
        violations.push(`${relative(ROOT, file)}: ${match[0]}`);
      }
      for (const match of content.matchAll(htmlImagePattern)) {
        violations.push(`${relative(ROOT, file)}: ${match[0]}`);
      }
    }

    assert.deepEqual(
      violations,
      [],
      `Found direct /assets/ image references in Markdown (move images to src/assets/ and use relative paths):\n${violations.join('\n')}`,
    );
  });

  it('resolves all relative Markdown image paths in src/content/ to existing files', () => {
    const mdFiles = collectMarkdownFiles(CONTENT_DIR);
    const missing = [];
    const relativeImagePattern = /!\[[^\]]*\]\(\s*(\.\.?\/[^)\s]+)\s*\)/g;
    let totalChecked = 0;

    for (const file of mdFiles) {
      const content = readFileSync(file, 'utf8');
      for (const match of content.matchAll(relativeImagePattern)) {
        totalChecked += 1;
        const target = resolve(dirname(file), match[1]);
        if (!existsSync(target)) {
          missing.push(`${relative(ROOT, file)} -> ${match[1]}`);
        }
      }
    }

    assert.ok(totalChecked >= 27, `Expected at least 27 relative Markdown images, found ${totalChecked}`);
    assert.deepEqual(missing, [], `Missing Markdown image targets:\n${missing.join('\n')}`);
  });
});
