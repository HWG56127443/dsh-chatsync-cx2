// [CX2-PATCH:LARGE-RELEASE] 超大文件经 GitHub Releases 传输
// 背景：GitHub git 单文件上限 100MB；超过的文件原本只记录 skippedLarge 并留在本地，
//       换设备后无法恢复。本模块把这类文件传到同一私有仓库的专用 Release，
//       清单随 git 同步，取回时按清单从 Release 下载恢复。
// Release asset 单文件上限 2GB，超出者仍标记为无法同步。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseSyncRemote } from './remote.js';

const MANIFEST = '.chatsync-large.json';
const TAG = 'chatsync-large';
const RELEASE_ASSET_LIMIT = 2 * 1024 * 1024 * 1024; // GitHub Release asset 上限 2GB
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/** 把同步远端解析为 gh 可识别的 owner/repo，非 GitHub 返回 null。 */
function ghRepo(remote) {
  const parsed = remote ? parseSyncRemote(remote) : null;
  if (!parsed || !/github\.com/i.test(parsed.host || '')) return null;
  const match = /(?:^|\/)([^/]+)\/([^/]+?)(?:\.git)?$/.exec((parsed.fullName || parsed.repo || '').replace(/\\/g, '/'));
  if (match) return `${match[1]}/${match[2]}`;
  // 兜底：从 remote 路径取
  const m2 = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(String(remote));
  return m2 ? `${m2[1]}/${m2[2]}` : null;
}

/** asset 名：路径+大小的 sha256，避免特殊字符与跨平台路径差异。 */
function assetName(entry) {
  return crypto.createHash('sha256').update(entry.path + '\u0000' + entry.size).digest('hex') + '.bin';
}

/** 计算文件 sha256（流式，避免大文件占内存）。 */
async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(file);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

/** 读取清单。不存在或格式错误返回空列表。 */
export function readLargeManifest(realPath) {
  const file = path.join(realPath, MANIFEST);
  try {
    if (!fs.existsSync(file)) return { version: 1, files: [] };
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || !Array.isArray(data.files)) return { version: 1, files: [] };
    return { version: 1, files: data.files };
  } catch {
    return { version: 1, files: [] };
  }
}

/** 清单中已由 Release 覆盖的文件路径集合。 */
export function readReleaseFileNames(realPath) {
  return new Set(readLargeManifest(realPath).files.map(f => f.path));
}

/** 写清单（原子替换）。 */
function writeLargeManifest(realPath, files) {
  const file = path.join(realPath, MANIFEST);
  const data = JSON.stringify({ version: 1, files }, null, 2) + '\n';
  const tmp = file + '.cx2-tmp';
  fs.writeFileSync(tmp, data, 'utf8');
  fs.renameSync(tmp, file);
}

/** 解析 gh release view 的 assets JSON 为 name -> {size,digest}。 */
function parseAssets(out) {
  try {
    const parsed = typeof out === 'string' ? JSON.parse(out) : out;
    const assets = Array.isArray(parsed) ? parsed : parsed?.assets || [];
    const map = new Map();
    for (const a of assets) if (a && a.name) map.set(a.name, { size: a.size, digest: a.digest || '' });
    return map;
  } catch {
    return new Map();
  }
}

/**
 * 上传超大文件到 GitHub Release，并更新清单。
 * @param {object} engine SyncEngine 实例（需有 gh / log / step / liveTransfer）
 * @param {string} realPath 工作区真实目录
 * @param {string} cfgRemote 同步远端
 * @param {Array<{file:string,size:number}>} oversized checkWorkspaceSnapshotSizes 的结果
 * @param {string} workspaceId 工作区 id（用于日志）
 * @returns {Promise<{uploaded:number, failed:Array, tooLarge:Array, manifest:boolean}>}
 */
export async function uploadOversizedToRelease(engine, realPath, cfgRemote, oversized, workspaceId = '') {
  const repo = ghRepo(cfgRemote);
  const result = { uploaded: 0, failed: [], tooLarge: [], manifest: false };
  if (!repo || !oversized.length) return result;

  // 确认 release 存在；不存在则创建（需要先有一个 asset，gh release create 可带空 notes）
  let view = await engine.gh(['release', 'view', TAG, '-R', repo, '--json', 'assets']);
  if (!engine.ok(view)) {
    const created = await engine.gh(['release', 'create', TAG, '-R', repo, '--title', 'ChatSync large files', '--notes', 'Managed by ChatSync. Do not delete manually.'], 120000);
    if (!engine.ok(created)) {
      result.failed = oversized.map(f => ({ file: f.file, error: '无法创建 Release' }));
      return result;
    }
    view = await engine.gh(['release', 'view', TAG, '-R', repo, '--json', 'assets']);
  }
  const existing = parseAssets(view.out);

  const manifest = readLargeManifest(realPath);
  const byPath = new Map(manifest.files.map(f => [f.path, f]));

  for (const { file, size } of oversized) {
    if (size > RELEASE_ASSET_LIMIT) {
      result.tooLarge.push({ file, size });
      continue;
    }
    const local = path.join(realPath, file);
    if (!fs.existsSync(local)) {
      result.failed.push({ file, error: '本机文件不存在' });
      continue;
    }
    const entry = { path: file, size, sha256: '', asset: '' };
    entry.asset = assetName(entry);
    const remote = existing.get(entry.asset);

    // 远端已有同尺寸资产 → 直接复用，重新计算 sha256 写清单
    if (remote && Number(remote.size) === size) {
      try { entry.sha256 = await sha256File(local); } catch { entry.sha256 = ''; }
      byPath.set(file, entry);
      result.uploaded++;
      continue;
    }

    engine.step?.('large', `上传大文件到 Release: ${path.basename(file)} (${Math.round(size / 1048576)} MB)`);
    // gh release upload 用文件名作为 asset 名且不支持 --name；建硬链接以 asset 名上传，
    // 避免复制大文件（同盘硬链接几乎零成本），失败再退回软复制。
    // 暂存目录放在系统临时目录，避免污染被 git add -A 扫描的工作区
    const stageDir = path.join(os.tmpdir(), 'cx2-release-stage-' + process.pid);
    try { fs.mkdirSync(stageDir, { recursive: true }); } catch {}
    const staged = path.join(stageDir, entry.asset);
    let linked = false;
    try { fs.linkSync(local, staged); linked = true; } catch {
      try { fs.copyFileSync(local, staged); linked = true; } catch {}
    }
    if (!linked) {
      result.failed.push({ file, error: '无法准备上传暂存文件' });
      continue;
    }
    const up = await engine.gh(
      ['release', 'upload', TAG, staged, '-R', repo, '--clobber'],
      Math.max(UPLOAD_TIMEOUT_MS, size / (1024 * 1024) * 2000), // 约 0.5MB/s 保底
    );
    try { fs.unlinkSync(staged); } catch {}
    try { if (fs.readdirSync(stageDir).length === 0) fs.rmdirSync(stageDir); } catch {}
    if (!engine.ok(up)) {
      result.failed.push({ file, error: String(up.err || '').slice(0, 200) });
      continue;
    }
    try { entry.sha256 = await sha256File(local); } catch { entry.sha256 = ''; }
    byPath.set(file, entry);
    result.uploaded++;
    engine.log?.('info', `大文件已上传到 Release: ${file}`);
  }

  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  writeLargeManifest(realPath, files);
  result.manifest = true;
  return result;
}

/**
 * 从 GitHub Release 恢复清单中记录的大文件（仅恢复本机缺失或校验失败的）。
 * @returns {Promise<{restored:number, failed:Array, skipped:number}>}
 */
export async function restoreOversizedFromRelease(engine, realPath, cfgRemote, workspaceId = '') {
  const repo = ghRepo(cfgRemote);
  const result = { restored: 0, failed: [], skipped: 0 };
  if (!repo) return result;

  const manifest = readLargeManifest(realPath);
  if (!manifest.files.length) return result;

  for (const entry of manifest.files) {
    const local = path.join(realPath, entry.path);
    // 本机已有且尺寸一致 → 跳过
    try {
      if (fs.existsSync(local) && fs.statSync(local).size === entry.size) {
        result.skipped++;
        continue;
      }
    } catch {}
    const dir = path.dirname(local);
    try { fs.mkdirSync(dir, { recursive: true }); } catch {}

    engine.step?.('large', `从 Release 恢复大文件: ${path.basename(entry.path)} (${Math.round(entry.size / 1048576)} MB)`);
    const dl = await engine.gh(
      ['release', 'download', TAG, '-R', repo, '-p', entry.asset, '-D', dir, '--clobber'],
      Math.max(DOWNLOAD_TIMEOUT_MS, entry.size / (1024 * 1024) * 2000),
    );
    if (!engine.ok(dl)) {
      result.failed.push({ file: entry.path, error: String(dl.err || '').slice(0, 200) });
      continue;
    }
    // gh release download 用 asset 名保存 → 重命名为目标路径
    try {
      const downloaded = path.join(dir, entry.asset);
      if (fs.existsSync(downloaded)) fs.renameSync(downloaded, local);
      if (entry.sha256) {
        const actual = await sha256File(local);
        if (actual !== entry.sha256) throw new Error('sha256 校验失败');
      }
      result.restored++;
      engine.log?.('info', `大文件已从 Release 恢复: ${entry.path}`);
    } catch (e) {
      result.failed.push({ file: entry.path, error: e.message });
    }
  }
  return result;
}
