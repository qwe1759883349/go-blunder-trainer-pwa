// 浏览器版配置：保存在 localStorage（仅非敏感设置；智子云凭据另行加密保存）

const CONFIG_KEY = 'gbt-config-v1';
export const DEFAULT_FOX_PROXY_URL = 'https://go-blunder-trainer-pwa.netlify.app/.netlify/functions/fox-proxy';

export const DEFAULT_CONFIG = {
  engine: { mode: 'zhizi' },
  katago: {
    exe: '',
    model: '',
    config: '',
    visits: 500,
    searchThreads: 8,
    timeoutSec: 3600
  },
  zhizi: {
    baseUrl: 'https://www.zhizigo.com',
    gpuType: '3x',
    kataName: 'katago-TENSORRT',
    weight: '11b768t',
    visits: 1000,
    dailyCapYuan: 5
  },
  puzzle: {
    minWinrateLoss: 0,
    minScoreLoss: 0,
    maxPerGame: 10,
    acceptWinrateLoss: 0.02,
    acceptScoreLoss: 1.5,
    skipHopeless: true
  },
  training: { newPerDay: 10, reviewLimit: 60 },
  fox: { nickname: '', uid: '', aliases: [], proxyUrl: DEFAULT_FOX_PROXY_URL }
};

function deepMerge(base, patch) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return patch ?? base;
  const out = { ...base };
  if (patch && typeof patch === 'object') {
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
        out[k] = deepMerge(base[k], v);
      } else if (v !== undefined) {
        out[k] = v;
      }
    }
  }
  return out;
}

function normalize(cfg) {
  const merged = deepMerge(structuredClone(DEFAULT_CONFIG), cfg || {});
  merged.engine = { mode: 'zhizi' };
  merged.zhizi = merged.zhizi || {};
  merged.zhizi.baseUrl = String(merged.zhizi.baseUrl || DEFAULT_CONFIG.zhizi.baseUrl).trim();
  merged.zhizi.weight = (String(merged.zhizi.weight || '11b768t').trim() || '11b768t').slice(0, 64);
  merged.zhizi.gpuType = '3x';
  merged.zhizi.kataName = 'katago-TENSORRT';
  const zv = Number(merged.zhizi.visits);
  merged.zhizi.visits = Number.isFinite(zv) ? Math.max(10, Math.min(100000, Math.round(zv))) : 1000;
  const cap = Number(merged.zhizi.dailyCapYuan);
  merged.zhizi.dailyCapYuan = Number.isFinite(cap) ? Math.max(0, Math.min(1000, cap)) : 5;
  merged.puzzle = merged.puzzle || {};
  merged.puzzle.minWinrateLoss = Math.max(0, Math.min(1, Number(merged.puzzle.minWinrateLoss) || 0));
  merged.puzzle.minScoreLoss = Math.max(0, Number(merged.puzzle.minScoreLoss) || 0);
  merged.puzzle.maxPerGame = Math.max(1, Math.min(100, Math.round(Number(merged.puzzle.maxPerGame) || 10)));
  merged.puzzle.acceptWinrateLoss = Math.max(0, Math.min(1, Number(merged.puzzle.acceptWinrateLoss) || 0));
  merged.puzzle.acceptScoreLoss = Math.max(0, Number(merged.puzzle.acceptScoreLoss) || 0);
  merged.puzzle.skipHopeless = !!merged.puzzle.skipHopeless;
  merged.training = merged.training || {};
  merged.training.newPerDay = Math.max(0, Math.min(200, Math.round(Number(merged.training.newPerDay) || 0)));
  merged.training.reviewLimit = Math.max(0, Math.min(1000, Math.round(Number(merged.training.reviewLimit) || 0)));
  merged.fox = merged.fox || {};
  merged.fox.nickname = String(merged.fox.nickname || '');
  merged.fox.uid = String(merged.fox.uid || '');
  merged.fox.proxyUrl = String(merged.fox.proxyUrl || DEFAULT_FOX_PROXY_URL).trim();
  merged.fox.aliases = Array.isArray(merged.fox.aliases)
    ? [...new Set(merged.fox.aliases.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];
  return merged;
}

export function loadConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return normalize(raw ? JSON.parse(raw) : null);
  } catch {
    return normalize(null);
  }
}

export function saveConfig(patch) {
  const merged = normalize(deepMerge(loadConfig(), patch || {}));
  localStorage.setItem(CONFIG_KEY, JSON.stringify(merged));
  return merged;
}
