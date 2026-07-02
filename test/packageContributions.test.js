const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const extensionSource = fs.readFileSync(path.join(root, 'src', 'extension.ts'), 'utf8');

test('monitor view is available outside the activity bar in Cursor', () => {
  assert.ok(pkg.contributes.viewsContainers.activitybar.some((v) => v.id === 'claudeMonitor'));
  assert.ok(pkg.contributes.views.claudeMonitor.some((v) => v.id === 'claudeMonitor.panel'));
  assert.ok(pkg.contributes.views.explorer.some((v) => v.id === 'claudeMonitor.explorerPanel'));
  assert.ok(pkg.activationEvents.includes('onView:claudeMonitor.panel'));
  assert.ok(pkg.activationEvents.includes('onView:claudeMonitor.explorerPanel'));
});

test('open command can focus the explorer fallback panel', () => {
  assert.match(extensionSource, /claudeMonitor\.explorerPanel/);
  assert.match(extensionSource, /claudeMonitor\.explorerPanel\.focus/);
});
