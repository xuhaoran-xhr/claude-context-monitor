const test = require('node:test');
const assert = require('node:assert/strict');

const { nextResetMs, weekUsd, buildWeeklyVM, deviceQuotaFor } = require('../out/reclaude');

const DAY = 86400000;
const WEEK = 7 * DAY;

// ---------- nextResetMs：账单周重置点按 7 天周期滚动 ----------

test('nextResetMs 未来的重置点原样返回', () => {
  const now = 1000 * DAY;
  assert.equal(nextResetMs(now + 3 * DAY, now), now + 3 * DAY);
});

test('nextResetMs 过期的重置点滚整周到未来（保持周期相位）', () => {
  const now = 1000 * DAY;
  // 过期 1 天 → +1 周
  assert.equal(nextResetMs(now - DAY, now), now - DAY + WEEK);
  // 过期很久（离线数周）→ 滚多轮，仍落在 (now, now+7天]
  const rolled = nextResetMs(now - 10 * WEEK - 2 * DAY, now);
  assert.ok(rolled > now && rolled <= now + WEEK);
  assert.equal((rolled - (now - 10 * WEEK - 2 * DAY)) % WEEK, 0);
});

test('nextResetMs 恰好等于 now 时视为已过期（额度已重置），滚到下一周期', () => {
  const now = 1000 * DAY;
  assert.equal(nextResetMs(now, now), now + WEEK);
});

test('nextResetMs 非法输入回退为 now（= 最近 7 天滚动窗口）', () => {
  const now = 1000 * DAY;
  assert.equal(nextResetMs(0, now), now);
  assert.equal(nextResetMs(NaN, now), now);
  assert.equal(nextResetMs(-5, now), now);
});

// ---------- weekUsd：只累计账单周窗口内的花费 ----------

function statsOf(points) {
  return { models: { timeseries: points } };
}

test('weekUsd 累计 ts >= sinceMs 的各模型花费', () => {
  const since = 100 * DAY;
  const stats = statsOf([
    { ts: since - DAY, per_model_usd: { opus: 999 } }, // 窗口外，不算
    { ts: since, per_model_usd: { opus: 1.5, sonnet: 0.5 } },
    { ts: since + 2 * DAY, per_model_usd: { opus: 3 } },
  ]);
  assert.equal(weekUsd(stats, since), 5);
});

test('weekUsd 容忍缺字段/空数据', () => {
  assert.equal(weekUsd({}, 0), 0);
  assert.equal(weekUsd(statsOf([{ ts: 1 }]), 0), 0);
  assert.equal(weekUsd(statsOf([{ per_model_usd: { opus: 1 } }]), 0), 0); // 无 ts 不算
});

// ---------- deviceQuotaFor / buildWeeklyVM ----------

test('deviceQuotaFor：4人车 $500，双人车 $1000，非法值按 4 人', () => {
  assert.equal(deviceQuotaFor(4), 500);
  assert.equal(deviceQuotaFor(2), 1000);
  assert.equal(deviceQuotaFor(0), 500);
});

test('buildWeeklyVM 基本口径：百分比 = 已用/配额，重置天数向上取整', () => {
  const now = 1000 * DAY;
  const vm = buildWeeklyVM({
    usedUsd: 500,
    quota: 2000,
    deviceQuota: 500,
    carpoolSize: 4,
    devices: [],
    selectedDeviceId: 0,
    resetsAtMs: now + 2.2 * DAY,
    nowMs: now,
    deviceUsage: [
      { id: 1, name: 'A', usd: 50 },
      { id: 2, name: 'B', usd: 250 },
    ],
  });
  assert.equal(vm.weekly.percent, 25);
  assert.equal(vm.weekly.usedLabel, '$500.00');
  assert.equal(vm.resetLabel, '3 天后重置');
  // 设备按花费降序，百分比按单台上限
  assert.deepEqual(vm.deviceUsage.map((d) => d.id), [2, 1]);
  assert.equal(vm.deviceUsage[0].percentLabel, '50%');
});

test('buildWeeklyVM 重置点已到/已过 → "即将重置"，配额为 0 不除零', () => {
  const now = 1000 * DAY;
  const vm = buildWeeklyVM({
    usedUsd: 10,
    quota: 0,
    deviceQuota: 0,
    carpoolSize: 2,
    devices: [],
    selectedDeviceId: 0,
    resetsAtMs: now,
    nowMs: now,
  });
  assert.equal(vm.weekly.percent, 0);
  assert.equal(vm.resetLabel, '即将重置');
  assert.equal(vm.carpoolSize, 2);
});
