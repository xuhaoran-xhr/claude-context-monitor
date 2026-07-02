const test = require('node:test');
const assert = require('node:assert/strict');

const { extractLatestPlan } = require('../out/planProgress');

test('extractLatestPlan returns only the latest ExitPlanMode plan', () => {
  const lines = [
    JSON.stringify({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'ExitPlanMode',
            input: {
              plan: '# 旧计划\n\n旧内容',
            },
          },
        ],
      },
    }),
    JSON.stringify({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'ExitPlanMode',
            input: {
              allowedPrompts: [{ tool: 'Bash', prompt: 'run compile' }],
              plan: '# 新计划\n\n## Context\n\n第一步\n\n第二步',
              planFilePath: 'C:\\Users\\su_dev\\.claude\\plans\\new-plan.md',
            },
          },
        ],
      },
    }),
  ];

  assert.deepEqual(extractLatestPlan(lines), {
    title: '新计划',
    body: '# 新计划\n\n## Context\n\n第一步\n\n第二步',
    chars: 27,
    planFilePath: 'C:\\Users\\su_dev\\.claude\\plans\\new-plan.md',
    source: { line: 2 },
  });
});

test('extractLatestPlan ignores text mentions and EnterPlanMode without plan', () => {
  const lines = [
    JSON.stringify({
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: '# 普通正文计划\n\n这不是结构化计划' },
          { type: 'tool_use', name: 'EnterPlanMode', input: {} },
        ],
      },
    }),
  ];

  assert.equal(extractLatestPlan(lines), undefined);
});
