// 浏览器版野狐公开接口：列表/SGF 接口允许跨域；昵称查询接口不支持跨域，
// 可直接输入 UID，或在设置里提供 fox.proxyUrl（一个支持 ?username= 的转发接口）。

const H5 = 'https://h5.foxwq.com';
const NEWFRAME = 'https://newframe.foxwq.com';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, { timeout = 20000, retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeout);
      const res = await fetch(url, { signal: ctrl.signal, credentials: 'omit' });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      return JSON.parse(text);
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

export async function resolveUser(query, proxyUrl = '') {
  const q = String(query || '').trim();
  if (!q) throw new Error('请输入野狐昵称或 UID');
  if (/^\d+$/.test(q)) {
    return { uid: q, username: q, dan: null };
  }
  const directUrl = `${NEWFRAME}/cgi/QueryUserInfoPanel?srcuid=0&username=${encodeURIComponent(q)}`;
  let url = directUrl;
  if (proxyUrl) {
    url = `${proxyUrl}${proxyUrl.includes('?') ? '&' : '?'}username=${encodeURIComponent(q)}`;
  }
  let j;
  try {
    j = await getJson(url);
  } catch (e) {
    if (!proxyUrl) {
      throw new Error('浏览器无法直接查询野狐昵称（跨域限制）。请直接填写野狐 UID；或在设置里填写“野狐昵称查询代理地址”。');
    }
    throw new Error(`查询野狐用户失败: ${e?.message || e}`);
  }
  if (j.result !== 0 || !j.uid) {
    throw new Error(`查询野狐用户失败: ${j.resultstr || j.result || '未找到用户'}`);
  }
  return {
    uid: String(j.uid),
    username: j.username,
    dan: j.dan,
    totalwin: j.totalwin,
    totallost: j.totallost
  };
}

export async function listGames(uid, limit = 100) {
  const url = `${H5}/yehuDiamond/chessbook_local/YHWQFetchChessList?dstuid=${encodeURIComponent(uid)}&type=1&lastcode=0`;
  const j = await getJson(url);
  if (j.result !== 0) throw new Error(`获取野狐棋谱列表失败: ${j.resultstr || j.result}`);
  const list = Array.isArray(j.chesslist) ? j.chesslist : [];
  return list.slice(0, Math.max(1, Math.min(100, limit)));
}

export async function fetchSgf(chessid) {
  const url = `${H5}/yehuDiamond/chessbook_local/YHWQFetchChess?chessid=${encodeURIComponent(chessid)}`;
  const j = await getJson(url);
  if (j.result !== 0 || !j.chess) {
    throw new Error(`下载棋谱失败(${j.result}): ${j.resultstr || '无棋谱数据'}`);
  }
  return j.chess;
}

export { sleep };
