/**
 * Lifecycle automation only. Editing and old interval preferences never sync.
 * Exit upload is owned by the host shutdown worker.
 * @param {{ loadConfig: () => any, sync: (reason: string) => Promise<any>, afterSync?: (result: any, reason: string) => unknown,
 *   log?: (level: string, message: string) => void, clock?: any }} options
 */
// [CX2-PATCH:STARTUP-ONLY-GATE] 进程级启动同步闸门：同一 DSH 进程内插件被重新 apply 也只同步一次。
// 用 Symbol.for 跨模块实例共享；进程退出后自动失效，下次启动仍会同步。
const CX2_STARTUP_GATE = Symbol.for('dsh-chatsync.cx2.startupGate');
export function createSyncScheduler({ loadConfig, sync, afterSync = () => {}, log = () => {}, clock = globalThis }) {
  let stopped = false,
    startupAttempted = false,
    running = null,
    retry = null,
    failures = 0;
  const enabled = () => !stopped && loadConfig().enabled !== false;
  // [CX2-PATCH:STARTUP-ONLY-RETRY] 禁止失败后定时重试：自动同步只允许「首次启动」+「退出」两个时机。
  // 启动同步失败时只记录结果，不再 15/30/60 秒反复重试；用户可手动点「立即同步」或等待下次启动/退出。
  const retryLater = () => {
    return;
  };
  const runStartup = () => {
    if (running) return running;
    running = Promise.resolve()
      .then(async () => {
        const c = loadConfig();
        if (!enabled() || c.autoPullOnStart === false) return;
        const result = await sync('startup');
        if (!stopped) await afterSync(result, 'startup');
        if (
          result &&
          !result.cancelled &&
          !result.privacy &&
          (result.error || result.deferred || result.downloadPending || result.workspaces?.errors?.length)
        )
          retryLater();
        else failures = 0;
        return result;
      })
      .catch(e => {
        log('warn', `启动同步失败: ${e?.message || e}`);
        retryLater();
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  function refresh({ startup = false } = {}) {
    // [CX2-PATCH:STARTUP-ONLY-ONCE] 进程级一次性启动闸门：
    // 同一进程内插件被重新 apply（ scheduler 实例重建 ）时不再重复触发启动同步。
    // 手动「立即同步」按钮和退出上传不受影响（走 runStartup / startExitSync，不经过 refresh 的 startup 分支）。
    if (startup && !globalThis[CX2_STARTUP_GATE]) {
      globalThis[CX2_STARTUP_GATE] = true;
      startupAttempted = true;
      runStartup();
    }
    return enabled();
  }
  return {
    refresh,
    get active() {
      return enabled();
    },
    // Compatibility for older callers; activity is deliberately inert.
    onActivity() {},
    stop() {
      stopped = true;
      if (retry) clock.clearTimeout(retry);
      retry = null;
    },
  };
}
