const test = require('node:test');
const assert = require('node:assert/strict');

const {
  weekUsd,
  buildWeeklyVM,
  deviceQuotaFor,
  mapDevices,
  deviceOptions,
  orgIdFromDevices,
} = require('../out/reclaude');

const DAY = 86400000;

// /api/app/devices 的真实返回样例（截断字段）
const DEVICES = [
  { id: 32898, name: 'reclaude on MSI·windows-amd64', client_platform: 'windows/amd64', org_id: 8779, last_used_at: 1783487090277, revoked_at: null },
  { id: 32835, name: 'reclaude on MSI·windows-amd64', client_platform: 'windows/amd64', org_id: 8779, last_used_at: 1783479004131, revoked_at: null },
  { id: 30182, name: 'reclaude on louzy·windows-amd64', client_platform: 'windows/amd64', org_id: 8779, last_used_at: 1783263052797, revoked_at: null },
  { id: 29018, name: 'reclaude on rockaideMacBook-Pro.local·darwin-arm64', client_platform: 'darwin/arm64', org_id: 8779, last_used_at: 1783404865266, revoked_at: null },
];

// 30 天 timeseries：只累计账单周窗口内（ts >= sinceMs）的每日花费
test('weekUsd：只累计账单周窗口内的每日花费', () => {
  const resets = Date.parse('2026-07-11T07:59:59+00:00');
  const since = resets - 7 * DAY; // 07-04 起
  const stats = {
    models: {
      timeseries: [
        { ts: Date.parse('2026-07-02T00:00:00Z'), per_model_usd: { 'claude-opus-4-8': 99 } }, // 窗口外
        { ts: Date.parse('2026-07-05T00:00:00Z'), per_model_usd: { 'claude-opus-4-8': 20, 'claude-haiku-4-5-20251001': 1 } },
        { ts: Date.parse('2026-07-08T00:00:00Z'), per_model_usd: { 'claude-opus-4-8': 30 } },
      ],
    },
  };
  assert.equal(weekUsd(stats, since), 51); // 20+1+30，排除窗口外的 99
});

test('weekUsd：空 / 缺字段安全返回 0', () => {
  assert.equal(weekUsd({}, 0), 0);
  assert.equal(weekUsd({ models: { timeseries: [] } }, 0), 0);
});

test('deviceQuotaFor：4人车=$500，双人车=$1000', () => {
  assert.equal(deviceQuotaFor(4), 500);
  assert.equal(deviceQuotaFor(2), 1000);
  assert.equal(deviceQuotaFor(0), 500); // 非法值兜底 4 人车
});

test('buildWeeklyVM：全部视图头部按 $2000 + 重置倒计时', () => {
  const now = Date.parse('2026-07-08T00:00:00Z');
  const resets = Date.parse('2026-07-11T07:59:59Z');
  const vm = buildWeeklyVM({
    usedUsd: 51.7, quota: 2000, deviceQuota: 500, carpoolSize: 4,
    devices: [], selectedDeviceId: 0, resetsAtMs: resets, nowMs: now,
  });
  assert.equal(vm.weekly.usedLabel, '$51.70');
  assert.equal(vm.weekly.quotaLabel, '$2000');
  assert.equal(vm.weekly.percentLabel, '2.6%'); // 51.7/2000 = 2.585% → 2.6%
  assert.equal(vm.carpoolSize, 4);
  assert.match(vm.resetLabel, /天后重置/);
});

test('buildWeeklyVM：单台头部按每台上限（双人车 $1000）', () => {
  const now = Date.parse('2026-07-08T00:00:00Z');
  const resets = Date.parse('2026-07-11T07:59:59Z');
  const vm = buildWeeklyVM({
    usedUsd: 51.7, quota: 1000, deviceQuota: 1000, carpoolSize: 2,
    devices: [], selectedDeviceId: 32898, resetsAtMs: resets, nowMs: now,
  });
  assert.equal(vm.weekly.quotaLabel, '$1000');
  assert.equal(vm.weekly.percentLabel, '5.2%'); // 51.7/1000 = 5.17% → 5.2%
  assert.equal(vm.carpoolSize, 2);
});

test('buildWeeklyVM：每台设备按每台上限算% ($500)，带 id、按花费降序', () => {
  const now = Date.parse('2026-07-08T00:00:00Z');
  const resets = Date.parse('2026-07-11T07:59:59Z');
  const vm = buildWeeklyVM({
    usedUsd: 53.8, quota: 2000, deviceQuota: 500, carpoolSize: 4,
    devices: [{ id: 32898, label: 'MSI · #32898' }], selectedDeviceId: 0,
    resetsAtMs: resets, nowMs: now,
    deviceUsage: [
      { id: 30182, name: 'louzy · #30182', usd: 2.1 },
      { id: 32898, name: 'MSI · #32898', usd: 51.7 },
    ],
  });
  assert.deepEqual(
    vm.deviceUsage.map((d) => [d.id, d.usd, d.percentLabel]),
    [
      [32898, '$51.70', '10%'], // 51.7/500 = 10.34% → ≥10 取整
      [30182, '$2.10', '0.42%'], // 2.1/500 = 0.42%
    ]
  );
  assert.ok(vm.deviceUsage[0].barPct > 0);
});

test('设备接口：org_id / 下拉项 / 过滤吊销', () => {
  const devs = mapDevices(DEVICES);
  assert.equal(orgIdFromDevices(devs, 0), 8779);
  const opts = deviceOptions(devs);
  assert.deepEqual(opts.map((o) => o.id), [32898, 32835, 29018, 30182]); // 按最近使用降序
  assert.equal(opts[0].label, 'MSI·windows-amd64 · #32898');
  const withRevoked = mapDevices([...DEVICES, { id: 999, name: 'x', org_id: 8779, last_used_at: 9e12, revoked_at: 1 }]);
  assert.ok(!deviceOptions(withRevoked).some((o) => o.id === 999));
});
