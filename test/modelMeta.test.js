const test = require('node:test');
const assert = require('node:assert/strict');

const {
  defaultContextLimitForModelFamily,
  modelFamilyFromModel,
  prettyModel,
} = require('../out/modelMeta');

test('claude-fable-5 uses the fable model family and a 1M default context', () => {
  assert.equal(modelFamilyFromModel('claude-fable-5'), 'fable');
  assert.equal(defaultContextLimitForModelFamily('fable'), 1000000);
});

test('known non-1M default families still use 200k', () => {
  assert.equal(modelFamilyFromModel('claude-sonnet-4-5'), 'sonnet');
  assert.equal(defaultContextLimitForModelFamily('sonnet'), 200000);
  assert.equal(defaultContextLimitForModelFamily('haiku'), 200000);
});

test('prettyModel formats fable model ids with a single numeric version', () => {
  assert.equal(prettyModel('claude-fable-5'), 'Fable 5');
});
