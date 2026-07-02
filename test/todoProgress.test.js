const test = require('node:test');
const assert = require('node:assert/strict');

const { extractLatestTodoProgress } = require('../out/todoProgress');

test('extractLatestTodoProgress returns only the latest TodoWrite state', () => {
  const lines = [
    JSON.stringify({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            name: 'TodoWrite',
            input: {
              todos: [
                { content: '旧任务', status: 'in_progress', activeForm: '执行旧任务' },
              ],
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
            name: 'TodoWrite',
            input: {
              todos: [
                { content: '后端 VO 调整', status: 'completed', activeForm: '调整 VO' },
                { content: '前端组件注册', status: 'in_progress', activeForm: '注册组件' },
                { content: '执行验证', status: 'pending', activeForm: '执行验证' },
              ],
            },
          },
        ],
      },
    }),
  ];

  assert.deepEqual(extractLatestTodoProgress(lines), {
    total: 3,
    completed: 1,
    inProgress: 1,
    pending: 1,
    todos: [
      { content: '后端 VO 调整', status: 'completed', activeForm: '调整 VO' },
      { content: '前端组件注册', status: 'in_progress', activeForm: '注册组件' },
      { content: '执行验证', status: 'pending', activeForm: '执行验证' },
    ],
  });
});

test('extractLatestTodoProgress ignores tool listings and malformed lines', () => {
  const lines = [
    '{not json',
    JSON.stringify({
      message: {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'Available tools: TodoWrite',
          },
        ],
      },
    }),
  ];

  assert.equal(extractLatestTodoProgress(lines), undefined);
});
