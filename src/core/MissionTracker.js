/**
 * 局内任务目标追踪
 *
 * 从 Game.js 抽出：挑出一条"进度最高的进行中任务"显示在 HUD 顶部。
 * 进度 = 存档累计战绩 + 本局实时战绩，因此对局过程中会随击杀 / 波次推进。
 */
import { MISSIONS, missionProgress } from '../config/economy.js';

/** 能在一局内推进的任务指标（优先展示） */
const IN_RUN_METRICS = new Set(['kills', 'bestWave']);

/**
 * 刷新 HUD 任务目标；没有可展示任务时隐藏。
 * @param {{hud:object, save:object, stats:object}} ctx
 */
export function refreshMissionObjective({ hud, save, stats }) {
  if (!hud || !save) return;
  const claimed = save.data.meta.claimedMissions || [];
  const base = save.data.stats;
  const merged = {
    runs: base.runs,
    kills: base.kills + (stats.kills || 0),
    bestWave: Math.max(base.bestWave, stats.wavesCleared || 0),
    bestLevel: base.bestLevel,
  };

  const pending = [];
  for (const m of MISSIONS) {
    if (claimed.includes(m.id)) continue;
    const progress = missionProgress(m, merged);
    if (progress >= m.target) continue;   // 已达成待领取的不占 HUD
    pending.push({ m, progress });
  }
  if (!pending.length) {
    hud.hideMissionObjective();
    return;
  }

  const inRun = pending.filter(({ m }) => IN_RUN_METRICS.has(m.metric));
  const list = inRun.length ? inRun : pending;
  let best = list[0];
  for (const item of list) {
    if (item.progress / item.m.target > best.progress / best.m.target) best = item;
  }
  hud.setMissionObjective(best.m.name, best.progress, best.m.target);
}
