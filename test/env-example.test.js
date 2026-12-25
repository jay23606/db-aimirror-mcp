import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const read = (name) => readFile(new URL(`../${name}`, import.meta.url), 'utf8');

test('.env.example has every setting in the README', async () => {
  const section = (await read('README.md')).split(/^## /m).find((s) => s.startsWith('Environment variables'));
  assert.ok(section, 'the README has a section called "Environment variables"');
  const documented = [...section.matchAll(/^\| `([A-Z][A-Z0-9_]*)` \|/gm)].map((m) => m[1]);
  assert.ok(documented.length, 'the README table lists settings');

  const example = new Set([...(await read('.env.example')).matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]));
  assert.deepEqual(documented.filter((name) => !example.has(name)), [], 'settings missing from .env.example');
});
