#!/usr/bin/env node
/**
 * AI 状态目录（.state/ai 与 .state/shadow）滚动清理（配合 CI ai-state artifact）。
 * - .state/ai/receipts-YYYYMM.json：默认保留最近 3 个月（store.get 查当月+上月，留 1 个月缓冲）
 * - .state/ai/*.tmp：清理 1 小时前残留的原子写临时文件
 * - .state/shadow/*-YYYY-MM-DD.json：默认保留最近 30 天（与 samples/raw 对齐）
 *
 * 用法: node scripts/prune-ai-state.mjs [--keep-months=3] [--keep-shadow-days=30] [--dir=.state]
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { monthOf } from './lib/ai-receipts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_STATE_ROOT = path.join(ROOT, '.state');
const STALE_TMP_MS = 3600e3;

/** 纯函数：给定回执文件名列表与保留月数（含当月），返回应删除的分片文件名。 */
export function expiredReceiptShards(fileNames, keepMonths = 3, todayIso = new Date().toISOString()) {
  const keep = Math.max(2, Number(keepMonths) || 3);
  const keepSet = new Set();
  for (let i = 0; i < keep; i++) keepSet.add(monthOf(todayIso, -i));
  return fileNames
    .filter(f => {
      const m = /^receipts-(\d{6})\.json$/.exec(f);
      return m && !keepSet.has(m[1]);
    })
    .sort();
}

/** 纯函数：给定影子报告文件名列表与保留天数，返回应删除的文件名。 */
export function expiredShadowFiles(fileNames, keepDays = 30, todayStr = new Date().toISOString().slice(0, 10)) {
  const keep = Math.max(1, Number(keepDays) || 30);
  const today = new Date(`${todayStr}T00:00:00Z`).getTime();
  return fileNames
    .filter(f => {
      const m = /-(\d{4}-\d{2}-\d{2})\.json$/.exec(f);
      if (!m) return false;
      const diff = Math.round((today - new Date(`${m[1]}T00:00:00Z`).getTime()) / 86400e3);
      return Number.isFinite(diff) && diff >= keep;
    })
    .sort();
}

export async function pruneAiState({
  stateDir = DEFAULT_STATE_ROOT,
  keepMonths = 3,
  keepShadowDays = 30,
  todayIso = new Date().toISOString(),
  nowMs = Date.now(),
} = {}) {
  const aiDir = path.join(stateDir, 'ai');
  const shadowDir = path.join(stateDir, 'shadow');
  const removedShards = [];
  const removedTmp = [];
  const removedShadow = [];

  try {
    const files = await fs.readdir(aiDir);
    for (const f of expiredReceiptShards(files, keepMonths, todayIso)) {
      await fs.unlink(path.join(aiDir, f)).catch(() => {});
      removedShards.push(f);
    }
    for (const f of files.filter(x => x.endsWith('.tmp'))) {
      const full = path.join(aiDir, f);
      const st = await fs.stat(full).catch(() => null);
      if (st && nowMs - st.mtimeMs >= STALE_TMP_MS) {
        await fs.unlink(full).catch(() => {});
        removedTmp.push(f);
      }
    }
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }

  try {
    const files = await fs.readdir(shadowDir);
    const todayStr = todayIso.slice(0, 10);
    for (const f of expiredShadowFiles(files, keepShadowDays, todayStr)) {
      await fs.unlink(path.join(shadowDir, f)).catch(() => {});
      removedShadow.push(f);
    }
  } catch (e) {
    if (e?.code !== 'ENOENT') throw e;
  }

  return { removedShards, removedTmp, removedShadow };
}

async function main() {
  const args = process.argv.slice(2);
  const val = (prefix) => args.find(a => a.startsWith(prefix))?.slice(prefix.length);
  const keepMonths = Number(val('--keep-months=')) || 3;
  const keepShadowDays = Number(val('--keep-shadow-days=')) || 30;
  const stateDir = val('--dir=') ? path.resolve(val('--dir=')) : DEFAULT_STATE_ROOT;
  const { removedShards, removedTmp, removedShadow } = await pruneAiState({
    stateDir,
    keepMonths,
    keepShadowDays,
  });
  console.log(
    `AI 状态清理: 回执保留 ${keepMonths} 个月（删 ${removedShards.length} 个分片` +
    `${removedTmp.length ? `、${removedTmp.length} 个残留 tmp` : ''}），` +
    `影子报告保留 ${keepShadowDays} 天（删 ${removedShadow.length} 个文件）`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
