import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TIKTOK_URL, X_URL, YOUTUBE_URL } from '../lib/copy.ts';

const ROOT = join(import.meta.dirname, '..');

test('social links point at the RAP accounts, and YouTube at the RAP playlist, not the shared channel', () => {
  assert.equal(X_URL, 'https://x.com/reddiagent');
  assert.equal(TIKTOK_URL, 'https://www.tiktok.com/@reddiagent');
  assert.match(YOUTUBE_URL, /^https:\/\/www\.youtube\.com\/playlist\?list=PL[\w-]+$/);
});

test('the footer and the app footer both link X, TikTok and YouTube', () => {
  const layout = readFileSync(join(ROOT, 'app', 'layout.tsx'), 'utf8');
  for (const name of ['X_URL', 'TIKTOK_URL', 'YOUTUBE_URL']) assert.match(layout, new RegExp(`href=\\{${name}\\}`));
  const appFooter = readFileSync(join(ROOT, '..', '..', 'components', 'Footer.tsx'), 'utf8');
  for (const url of [X_URL, TIKTOK_URL, YOUTUBE_URL]) assert.ok(appFooter.includes(`"${url}"`), url);
});
