const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const extensionSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'extension.ts'),
  'utf8',
);

test('skill note editor clicks do not toggle card expansion', () => {
  assert.match(extensionSource, /const interactiveSkillTarget = e\.target\.closest\(/);
  assert.match(extensionSource, /\.skill-note-editor/);
  assert.match(extensionSource, /if \(interactiveSkillTarget\) \{\s*return;\s*\}/);
});
