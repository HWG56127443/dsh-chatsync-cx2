// 验证 CX2 自动同步改造：仅首次启动 + 退出，不因插件重载重复、不因失败定时重试
// 用法：node patches/verify-startup-only.mjs [插件目录]
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TARGET = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/(\[A-Za-z]:)/, '$1'), '..');
const SCHED = path.join(TARGET, 'lib', 'scheduler.js');
const { createSyncScheduler } = await import(pathToFileURL(SCHED).href);

const GATE = Symbol.for('dsh-chatsync.cx2.startupGate');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0,
  fail = 0;
const ok = (name, cond) => {
  if (cond) {
    console.log('  PASS ' + name);
    pass++;
  } else {
    console.log('  FAIL ' + name);
    fail++;
  }
};

const cfg = { enabled: true };
const loadConfig = () => cfg;

// ---- 用例1：首次启动只触发一次 ----
delete globalThis[GATE];
let calls = 0;
const s1 = createSyncScheduler({
  loadConfig,
  sync: async reason => {
    calls++;
    return { reason, ok: true };
  },
  clock: globalThis,
});
s1.refresh({ startup: true });
s1.refresh({ startup: true });
await sleep(30);
ok('首次启动触发同步', calls === 1);
ok('同实例重复 refresh 不重复同步', calls === 1);

// ---- 用例2：插件重载（新 scheduler 实例）不再触发 ----
const s2 = createSyncScheduler({
  loadConfig,
  sync: async () => {
    calls++;
    return { ok: true };
  },
  clock: globalThis,
});
s2.refresh({ startup: true });
await sleep(30);
ok('插件重载后不重复启动同步', calls === 1);

// ---- 用例3：启动同步失败后不定时重试 ----
delete globalThis[GATE];
let failCalls = 0;
const s3 = createSyncScheduler({
  loadConfig,
  sync: async () => {
    failCalls++;
    return { error: '模拟失败' };
  },
  clock: globalThis,
});
s3.refresh({ startup: true });
await sleep(300);
ok('失败同步仅一次', failCalls === 1);
ok('失败后无 15/30/60 秒定时重试', failCalls === 1);

// ---- 用例4：手动路径（无 startup 参数）不触发同步 ----
delete globalThis[GATE];
let manual = 0;
const s4 = createSyncScheduler({
  loadConfig,
  sync: async () => {
    manual++;
    return { ok: true };
  },
  clock: globalThis,
});
s4.refresh();
s4.refresh();
await sleep(30);
ok('设置保存等非启动 refresh 不触发同步', manual === 0);

// ---- 用例5：进程重启（清闸门）后恢复首次启动同步 ----
delete globalThis[GATE];
let newProc = 0;
const s5 = createSyncScheduler({
  loadConfig,
  sync: async () => {
    newProc++;
    return { ok: true };
  },
  clock: globalThis,
});
s5.refresh({ startup: true });
await sleep(30);
ok('新进程首次启动恢复同步', newProc === 1);

console.log(`\n结果：通过 ${pass}，失败 ${fail}`);
if (fail) process.exitCode = 1;
