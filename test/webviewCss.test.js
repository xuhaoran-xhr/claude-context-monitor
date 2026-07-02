const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'extension.ts'),
  'utf8',
);

test('webview progress bar has Cursor-safe fallback colors and visible fill', () => {
  assert.match(extensionSource, /--ctx-bar-bg:\s*[^;]+;/);
  assert.match(extensionSource, /--ctx-bar-fill:\s*[^;]+;/);
  assert.match(extensionSource, /--ctx-bar-width:\s*0;/);
  assert.match(extensionSource, /width:\s*var\(--ctx-bar-width,\s*0\);/);
  assert.match(extensionSource, /\.fill\s*\{[\s\S]*min-width:\s*2px;/);
});
