// ============================================================
// CX2 补丁总控：把所有改良应用到指定插件目录
// 用法：node patches/apply-all.mjs [目标目录]
//   目标目录默认 = 本仓库根（即把仓库内源码打好补丁）
//   也可指向已安装插件目录：node patches/apply-all.mjs "C:\Users\X\.dsh\profiles\desktop\node_modules\@dpskk2\dsh-chatsync"
//
// 幂等：每处补丁带唯一标记，已应用则跳过；重复运行安全。
// 上游更新后：sync-upstream.ps1 会复制新源码再调用本脚本自动重打补丁。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const TARGET = process.argv[2] ? path.resolve(process.argv[2]) : REPO;
const RUN = path.join(TARGET, 'lib/engine/run.js');
const GIT = path.join(TARGET, 'lib/engine/git-runner.js');
const GUARD = path.join(TARGET, 'lib/send-guard.js');
const SCHED = path.join(TARGET, 'lib/scheduler.js');
const WS = path.join(TARGET, 'lib/engine/workspace-sync.js');
const LARGE = path.join(TARGET, 'lib/large-files-release.js');

const edits = [
  // ---------- A1 进程锁超时常量 ----------
  {
    name: 'A1 进程锁超时常量',
    file: RUN,
    marker: '[CX2-PATCH:A]',
    from: `    const lockPath = path.join(this.home, '.dsh-sync.process.lock');
    for (let attempt = 0; attempt < 2; attempt++) {`,
    to: `    const lockPath = path.join(this.home, '.dsh-sync.process.lock');
    // [CX2-PATCH:A] 陈旧进程锁阈值 3 分钟：强杀/崩溃残留的锁无需手动退出清理
    const CX2_STALE_MS = 3 * 60 * 1000;
    for (let attempt = 0; attempt < 2; attempt++) {`,
  },
  // ---------- A2 无 owner 按超时回收 ----------
  {
    name: 'A2 无owner按超时回收',
    file: RUN,
    marker: 'CX2_STALE_MS) return null',
    from: `        if (!owner) {
          try {
            if (Date.now() - fs.statSync(lockPath).mtimeMs < 60_000) return null;
          } catch {
            return null;
          }
        }`,
    to: `        if (!owner) {
          try {
            if (Date.now() - fs.statSync(lockPath).mtimeMs < CX2_STALE_MS) return null;
          } catch {
            return null;
          }
        }`,
  },
  // ---------- A3 PID 复用/卡死强制回收 ----------
  {
    name: 'A3 PID复用强制回收',
    file: RUN,
    marker: '[CX2-PATCH:A2]',
    from: `        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
          try {
            process.kill(owner.pid, 0);
            return null;
          } catch (checkError) {
            if (checkError?.code === 'EPERM') return null;
          }
        }
        // The owner is gone; a later attempt creates a new atomic lock.
        try {
          fs.unlinkSync(lockPath);
        } catch {
          return null;
        }`,
    to: `        // [CX2-PATCH:A2] PID 复用/卡死保护：锁超过阈值即视为陈旧，强制回收
        const ownerStarted = Number.isFinite(owner?.startedAt) ? owner.startedAt : null;
        const lockAge = ownerStarted ? Date.now() - ownerStarted : Infinity;
        const stale = lockAge > CX2_STALE_MS;
        if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && !stale) {
          try {
            process.kill(owner.pid, 0);
            return null;
          } catch (checkError) {
            if (checkError?.code === 'EPERM') return null;
          }
        }
        // The owner is gone (or stale); a later attempt creates a new atomic lock.
        try {
          fs.unlinkSync(lockPath);
        } catch {
          return null;
        }`,
  },
  // ---------- B1 同步前清理工作区锁 ----------
  {
    name: 'B1 同步前清理工作区锁',
    file: RUN,
    marker: '[CX2-PATCH:B]',
    from: `      if (!release) return { error: '另一 DSH 进程正在同步，请稍后再试。' };
      try {`,
    to: `      if (!release) return { error: '另一 DSH 进程正在同步，请稍后再试。' };
      // [CX2-PATCH:B] 同步前主动清理陈旧的 workspace index.lock
      try {
        this.clearStaleWorkLocks();
      } catch (e) {
        this.log('warn', '清理陈旧工作区锁失败(不影响同步): ' + e.message);
      }
      try {`,
  },
  // ---------- B2 clearStaleWorkLocks 方法 ----------
  {
    name: 'B2 clearStaleWorkLocks方法',
    file: RUN,
    marker: '[CX2-PATCH:B2]',
    from: `  /** 对外同步入口:同一进程和不同 DSH 宿主都只允许一轮同步 */
  syncOnce(reason = 'manual', opts = {}) {`,
    to: `  /** [CX2-PATCH:B2] 清理 workspace-repos 下陈旧的 git index.lock（超过 2 分钟视为陈旧） */
  clearStaleWorkLocks() {
    const dir = path.join(this.home, 'workspace-repos');
    if (!fs.existsSync(dir)) return 0;
    const STALE_MS = 2 * 60 * 1000;
    const now = Date.now();
    let cleared = 0;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
    for (const entry of entries) {
      const lockPath = path.join(dir, entry.name, 'index.lock');
      try {
        if (!fs.existsSync(lockPath)) continue;
        if (now - fs.statSync(lockPath).mtimeMs <= STALE_MS) continue;
        fs.unlinkSync(lockPath);
        cleared++;
        this.log('info', '已清理陈旧工作区锁: ' + entry.name);
      } catch {}
    }
    return cleared;
  },

  /** 对外同步入口:同一进程和不同 DSH 宿主都只允许一轮同步 */
  syncOnce(reason = 'manual', opts = {}) {`,
  },
  // ---------- C1 git-runner 引入 fs ----------
  {
    name: 'C1 git-runner引入fs',
    file: GIT,
    marker: '[CX2-PATCH:C1]',
    from: `import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';`,
    to: `import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs'; // [CX2-PATCH:C1]`,
  },
  // ---------- C2 gitSync 冲突清理重试 ----------
  {
    name: 'C2 gitSync冲突清理重试',
    file: GIT,
    marker: '[CX2-PATCH:C2]',
    from: `  gitSync(args, timeoutMs = 15000, { input, maxOutputBytes = 1024 * 1024 } = {}) {
    if (this._transport) return this._transport.gitSync(args, timeoutMs, { input, maxOutputBytes });
    try {
      const r = spawnSync('git', args, {
        cwd: this.home,
        windowsHide: true,
        timeout: timeoutMs,
        encoding: 'utf8',
        env: this._gitEnv,
        input,
        maxBuffer: maxOutputBytes,
      });
      if (r.error) {
        const msg = String(r.error?.message || r.error);
        if (msg.includes('ENOENT')) this.gitMissing = true;
        return { code: -1, out: r.stdout || '', err: msg };
      }
      return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' };
    } catch (e) {
      return { code: -1, out: '', err: String(e) };
    }
  },`,
    to: `  gitSync(args, timeoutMs = 15000, { input, maxOutputBytes = 1024 * 1024 } = {}) {
    // [CX2-PATCH:C2] 遇到 index.lock 冲突时清理陈旧锁并自动重试一次
    const runOnce = () => {
      if (this._transport) return this._transport.gitSync(args, timeoutMs, { input, maxOutputBytes });
      try {
        const r = spawnSync('git', args, {
          cwd: this.home,
          windowsHide: true,
          timeout: timeoutMs,
          encoding: 'utf8',
          env: this._gitEnv,
          input,
          maxBuffer: maxOutputBytes,
        });
        if (r.error) {
          const msg = String(r.error?.message || r.error);
          if (msg.includes('ENOENT')) this.gitMissing = true;
          return { code: -1, out: r.stdout || '', err: msg };
        }
        return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || '' };
      } catch (e) {
        return { code: -1, out: '', err: String(e) };
      }
    };
    let r = runOnce();
    if (r.code !== 0 && /index\\.lock/i.test(r.err || '') && /exists|Unable to create/i.test(r.err || '')) {
      if (this._clearStaleIndexLockFromArgs(args)) r = runOnce();
    }
    return r;
  },

  /** [CX2-PATCH:C3] 从参数解析 --git-dir，删除其超过 2 分钟的 index.lock */
  _clearStaleIndexLockFromArgs(args) {
    let gitdir = null;
    for (const a of args) {
      if (typeof a === 'string' && a.startsWith('--git-dir=')) { gitdir = a.slice('--git-dir='.length); break; }
    }
    if (!gitdir) gitdir = path.join(this.home, '.git');
    const lockPath = path.join(gitdir, 'index.lock');
    try {
      if (!fs.existsSync(lockPath)) return false;
      if (Date.now() - fs.statSync(lockPath).mtimeMs <= 2 * 60 * 1000) return false;
      fs.unlinkSync(lockPath);
      this.log('info', '已清理陈旧 index.lock: ' + lockPath);
      return true;
    } catch {
      return false;
    }
  },`,
  },
  // ---------- E git 硬超时 ----------
  {
    name: 'E git硬超时',
    file: GIT,
    marker: '[CX2-PATCH:HARD-TIMEOUT]',
    from: `const PROGRESS_MAX_MS = 4 * 60 * 60 * 1000;`,
    to: `const PROGRESS_MAX_MS = 4 * 60 * 60 * 1000;
// [CX2-PATCH:HARD-TIMEOUT] 带进度的 git 操作硬总时长上限：避免 --progress 无限重置 stall 计时器
const CX2_HARD_TIMEOUT_MS = (ms) => Math.min(8 * 60 * 1000, Math.max(60 * 1000, ms * 2));`,
  },
  {
    name: 'E2 git硬超时注入deadline',
    file: GIT,
    marker: 'CX2_HARD_TIMEOUT_MS(timeoutMs)',
    from: `            Math.max(timeoutMs, PROGRESS_MAX_MS),`,
    to: `            Math.min(CX2_HARD_TIMEOUT_MS(timeoutMs), PROGRESS_MAX_MS),`,
  },
  // ---------- D 会话守卫 fail-safe ----------
  {
    name: 'D 会话守卫fail-safe',
    file: GUARD,
    marker: '[CX2-PATCH:D]',
    from: `    check(id) {
      if (typeof id !== 'string' || !sessionIdPattern.test(id))
        return { allowed: false, message: '无法识别会话，消息未发送。' };
      if (!refresh() || !old.has(id) || checked.has(id) || excluded(id)) return { allowed: true };
      return {
        allowed: false,
        sessionId: id,
        message: '这条旧会话尚未完成启动同步，消息未发送。输入内容和附件已保留；同步完成后请查看最新对话，再次发送。',
      };
    },`,
    to: `    check(id) {
      if (typeof id !== 'string' || !sessionIdPattern.test(id))
        return { allowed: false, message: '无法识别会话，消息未发送。' };
      if (!refresh() || !old.has(id) || checked.has(id) || excluded(id)) return { allowed: true };
      // [CX2-PATCH:D] fail-safe：守卫只在同步实际进行中生效。同步未在运行时放行旧会话，
      // 避免同步失败/deferred 后旧会话被永久锁死导致无法产生消息。放行后标记已处理，防止重复拦截。
      const syncing = Boolean(engine.inFlight) || Boolean(engine.progress?.running);
      if (!syncing) {
        checked.add(id);
        return { allowed: true };
      }
      return { allowed: false, sessionId: id, message: '这条旧会话尚未完成启动同步，消息未发送。输入内容和附件已保留；同步完成后请查看最新对话，再次发送。' };
    },`,
  },
  // ---------- D2 守卫 30 秒超时放行 ----------
  {
    name: 'D2 守卫30秒超时',
    file: GUARD,
    marker: '[CX2-PATCH:WAIT30]',
    from: `    old = new Set(),
    checked = new Set();`,
    to: `    old = new Set(),
    checked = new Set(),
    oldAt = new Map(); // [CX2-PATCH:WAIT30] 会话进入守卫的时间`,
  },
  {
    name: 'D3 守卫30秒-初始化时戳',
    file: GUARD,
    marker: 'for (const id of old) oldAt.set(id, Date.now())',
    from: `      old = new Set(engine.localSessionIds());
      checked = new Set();
    }`,
    to: `      old = new Set(engine.localSessionIds());
      checked = new Set();
      oldAt.clear();
      for (const id of old) oldAt.set(id, Date.now());
    }`,
  },
  {
    name: 'D4 守卫30秒-require记时',
    file: GUARD,
    marker: 'if (!oldAt.has(id)) oldAt.set',
    from: `      for (const id of ids) {
        old.add(id);
        checked.delete(id);
      }`,
    to: `      for (const id of ids) {
        old.add(id);
        if (!oldAt.has(id)) oldAt.set(id, Date.now());
        checked.delete(id);
      }`,
  },
  {
    name: 'D5 守卫30秒-超时放行',
    file: GUARD,
    marker: 'waited > 30_000',
    from: `      if (!syncing) {
        checked.add(id);
        return { allowed: true };
      }`,
    to: `      // [CX2-PATCH:WAIT30] 最长等待 30 秒：即使同步仍在进行，超时也放行，避免永久卡死无法发消息
      const waited = Date.now() - (oldAt.get(id) || Date.now());
      if (!syncing || waited > 30_000) {
        checked.add(id);
        return { allowed: true };
      }`,
  },
  // ---------- H 自动同步仅首次启动+退出 ----------
  {
    name: 'H1 进程级启动闸门常量',
    file: SCHED,
    marker: '[CX2-PATCH:STARTUP-ONLY-GATE]',
    from: `export function createSyncScheduler({ loadConfig, sync, afterSync = () => {}, log = () => {}, clock = globalThis }) {`,
    to: `// [CX2-PATCH:STARTUP-ONLY-GATE] 进程级启动同步闸门：同一 DSH 进程内插件被重新 apply 也只同步一次。
// 用 Symbol.for 跨模块实例共享；进程退出后自动失效，下次启动仍会同步。
const CX2_STARTUP_GATE = Symbol.for('dsh-chatsync.cx2.startupGate');
export function createSyncScheduler({ loadConfig, sync, afterSync = () => {}, log = () => {}, clock = globalThis }) {`,
  },
  {
    name: 'H2 禁用启动失败定时重试',
    file: SCHED,
    marker: '[CX2-PATCH:STARTUP-ONLY-RETRY]',
    from: `  const retryLater = () => {
    if (!enabled() || loadConfig().autoPullOnStart === false || retry) return;
    retry = clock.setTimeout(
      () => {
        retry = null;
        runStartup();
      },
      Math.min(60000, 15000 * 2 ** Math.min(failures++, 2)),
    );
    retry?.unref?.();
  };`,
    to: `  // [CX2-PATCH:STARTUP-ONLY-RETRY] 禁止失败后定时重试：自动同步只允许「首次启动」+「退出」两个时机。
  // 启动同步失败时只记录结果，不再 15/30/60 秒反复重试；用户可手动点「立即同步」或等待下次启动/退出。
  const retryLater = () => {
    return;
  };`,
  },
  {
    name: 'H3 一次性启动闸门',
    file: SCHED,
    marker: '[CX2-PATCH:STARTUP-ONLY-ONCE]',
    from: `  function refresh({ startup = false } = {}) {
    if (startup && !startupAttempted) {
      startupAttempted = true;
      runStartup();
    }
    return enabled();
  }`,
    to: `  function refresh({ startup = false } = {}) {
    // [CX2-PATCH:STARTUP-ONLY-ONCE] 进程级一次性启动闸门：
    // 同一进程内插件被重新 apply（ scheduler 实例重建 ）时不再重复触发启动同步。
    // 手动「立即同步」按钮和退出上传不受影响（走 runStartup / startExitSync，不经过 refresh 的 startup 分支）。
    if (startup && !globalThis[CX2_STARTUP_GATE]) {
      globalThis[CX2_STARTUP_GATE] = true;
      startupAttempted = true;
      runStartup();
    }
    return enabled();
  }`,
  },
];

// ---------- 文件级替换（workspace-sync 的大文件接线 + add 超时） ----------
const wsEdits = [
  {
    name: 'G1 workspace引入大文件模块',
    marker: '[CX2-PATCH:LARGE-RELEASE] 超大文件经 GitHub Releases 传输',
    from: `import { hostFileLimit } from '../host-limits.js';`,
    to: `import { hostFileLimit } from '../host-limits.js';
// [CX2-PATCH:LARGE-RELEASE] 超大文件经 GitHub Releases 传输
import { uploadOversizedToRelease, restoreOversizedFromRelease, readReleaseFileNames } from '../large-files-release.js';`,
  },
  {
    name: 'F1 git add 超时(commit)',
    marker: "[CX2-PATCH:ADD-TIMEOUT]",
    from: `    const added = await this.gitW(gitdir, realPath, ['add', '-A']);
    if (!this.ok(added)) throw workspaceGitFailure('add', added);`,
    to: `    // [CX2-PATCH:ADD-TIMEOUT] 大工作区 git add -A 可能超过默认 120s，放宽到 5 分钟
    const added = await this.gitW(gitdir, realPath, ['add', '-A'], 300000);
    if (!this.ok(added)) throw workspaceGitFailure('add', added);`,
  },
  {
    name: 'F2 git add 超时(merge)',
    marker: "['add', '-A'], 300000); // [CX2-PATCH:ADD-TIMEOUT]",
    from: `    const done = await this.gitW(gitdir, realPath, ['add', '-A']);
    const cm = this.ok(done) ? await this.gitW(gitdir, realPath, ['commit', '--no-edit']) : { code: 1 };`,
    to: `    const done = await this.gitW(gitdir, realPath, ['add', '-A'], 300000); // [CX2-PATCH:ADD-TIMEOUT]
    const cm = this.ok(done) ? await this.gitW(gitdir, realPath, ['commit', '--no-edit']) : { code: 1 };`,
  },
  {
    name: 'G2 上传超大文件到Release',
    marker: 'uploadOversizedToRelease(this',
    from: `      if (oversized.length) {
        // New files the site would reject stay on this computer; the rest of the snapshot goes ahead.
        const unstaged = await this.gitW(gitdir, realPath, [
          'rm',
          '--cached',
          '--quiet',
          '--',
          ...oversized.map(f => f.file),
        ]);
        if (!this.ok(unstaged)) throw workspaceGitFailure('rm', unstaged);
        for (const { file, size } of oversized)
          (this._skippedLarge ||= []).push({ file: path.basename(realPath) + '/' + file, size, limit: limit.label });
        const staged = await this.gitW(gitdir, realPath, ['diff', '--cached', '--quiet']);
        if (staged.code === 0) return 'clean';
      }`,
    to: `      if (oversized.length) {
        // [CX2-PATCH:LARGE-RELEASE] 先尝试把超大文件传到 GitHub Release。
        // 成功的文件写入清单（清单随 git 同步），不再记入 skippedLarge；
        // 失败或超过 Release 2GB 上限的仍按原逻辑留在本地。
        let released = { uploaded: 0, failed: [], tooLarge: [], manifest: false };
        try {
          released = await uploadOversizedToRelease(this, realPath, cfg.remote, oversized, id);
          if (released.uploaded) this.log('info', '大文件已通过 Release 传输: ' + released.uploaded + ' 个');
        } catch (e) {
          this.log('warn', 'Release 大文件传输失败，回退为本地保留: ' + e.message);
        }
        const covered = released.uploaded ? readReleaseFileNames(realPath) : new Set();
        // 全部 oversized 都必须从 git 索引移除（含已上传 Release 的），否则 push 仍会打包大文件卡死。
        // 区别只在：已上传的不记 skippedLarge（可从 Release 恢复），未上传的记 skippedLarge（本机保留）。
        const unstaged = await this.gitW(gitdir, realPath, [
          'rm',
          '--cached',
          '--quiet',
          '--',
          ...oversized.map(f => f.file),
        ]);
        if (!this.ok(unstaged)) throw workspaceGitFailure('rm', unstaged);
        // [CX2-PATCH:LARGE-RELEASE] 已走 Release 的文件写入影子仓库 exclude，
        // 避免下次 git add -A 又把它们加回索引导致重复上传/打包卡死。
        if (covered.size) {
          try {
            const excl = path.join(gitdir, 'info', 'exclude');
            fs.mkdirSync(path.dirname(excl), { recursive: true });
            const cur = fs.existsSync(excl) ? fs.readFileSync(excl, 'utf8') : '';
            const lines = cur.split('\\n').filter(Boolean);
            for (const f of covered) {
              const rule = '/' + String(f).replace(/\\\\/g, '/');
              if (!lines.includes(rule)) lines.push(rule);
            }
            fs.writeFileSync(excl, lines.join('\\n') + '\\n', 'utf8');
          } catch {}
        }
        for (const { file, size } of oversized) {
          if (covered.has(file)) continue;
          (this._skippedLarge ||= []).push({ file: path.basename(realPath) + '/' + file, size, limit: limit.label });
        }
        if (released.manifest) await this.gitW(gitdir, realPath, ['add', '--', '.chatsync-large.json']);
        const staged = await this.gitW(gitdir, realPath, ['diff', '--cached', '--quiet']);
        if (staged.code === 0) return 'clean';
      }`,
  },
  {
    name: 'G3 下载后从Release恢复',
    marker: 'restoreOversizedFromRelease(this',
    from: `    if (!cfg.remote) return { id, committed, pushed: false, pulled: false, path: realPath };
    return this._reconcileWorkspace(
      { id, gitdir, branch, label, realPath },
      cfg,
      reason,
      commitRes,
      committed,
      remoteHead,
    );
  },`,
    to: `    if (!cfg.remote) return { id, committed, pushed: false, pulled: false, path: realPath };
    const outcome = await this._reconcileWorkspace(
      { id, gitdir, branch, label, realPath },
      cfg,
      reason,
      commitRes,
      committed,
      remoteHead,
    );
    // [CX2-PATCH:LARGE-RELEASE] 远端内容落地后，按清单从 Release 恢复超大文件。
    if (!outcome?.error && cfg.remote) {
      try {
        const restored = await restoreOversizedFromRelease(this, realPath, cfg.remote, id);
        if (restored.restored) {
          this.log('info', '已从 Release 恢复大文件: ' + restored.restored + ' 个 (' + (label || id) + ')');
          outcome.largeRestored = restored.restored;
        }
        if (restored.failed?.length)
          this.log('warn', 'Release 大文件恢复失败 ' + restored.failed.length + ' 个 (' + (label || id) + '): ' + restored.failed[0].error);
      } catch (e) {
        this.log('warn', 'Release 大文件恢复异常: ' + e.message);
      }
    }
    return outcome;
  },`,
  },
];

let applied = 0, skipped = 0, failed = 0;
const all = [...edits.map(e => ({ ...e, file: e.file })), ...wsEdits.map(e => ({ ...e, file: WS }))];

for (const e of all) {
  let src;
  try { src = fs.readFileSync(e.file, 'utf8'); }
  catch { console.log(`[缺失] ${e.name}: ${e.file}`); failed++; continue; }
  if (src.includes(e.marker)) { console.log(`[已应用] ${e.name}`); skipped++; continue; }
  const count = src.split(e.from).length - 1;
  if (count !== 1) { console.log(`[失败] ${e.name}: 匹配 ${count} 处（应为 1）`); failed++; continue; }
  const out = src.replace(e.from, e.to);
  const tmp = e.file + '.cx2-tmp';
  fs.writeFileSync(tmp, out, 'utf8');
  fs.renameSync(tmp, e.file);
  console.log(`[已应用] ${e.name}`);
  applied++;
}

// ---------- 大文件模块缺失时从仓库拷贝 ----------
if (!fs.existsSync(LARGE)) {
  const srcModule = path.join(REPO, 'lib/large-files-release.js');
  if (fs.existsSync(srcModule) && path.resolve(srcModule) !== path.resolve(LARGE)) {
    fs.copyFileSync(srcModule, LARGE);
    console.log('[已安装] large-files-release.js');
  } else {
    console.log('[警告] 缺少 large-files-release.js，超大文件通道不可用');
    failed++;
  }
} else {
  console.log('[已存在] large-files-release.js');
}

console.log(`\n目标目录: ${TARGET}`);
console.log(`结果：应用 ${applied}，跳过 ${skipped}，失败 ${failed}`);
if (failed) process.exitCode = 1;
