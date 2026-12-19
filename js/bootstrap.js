// PWA 启动：初始化浏览器端后端（sql.js + zhizi），拦截 /api/* 的 fetch，再加载原 app.js。

import { createRuntime } from './api.js';

const runtimeReady = createRuntime();
const originalFetch = window.fetch.bind(window);

window.fetch = async (input, init = {}) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const url = new URL(req.url, location.href);
  if (url.origin !== location.origin || !url.pathname.startsWith('/api/') || url.pathname === '/api/fox-proxy') {
    return originalFetch(input, init);
  }
  try {
    const runtime = await runtimeReady;
    const method = (req.method || 'GET').toUpperCase();
    let body;
    if (method !== 'GET' && method !== 'HEAD') {
      const text = await req.text();
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          return new Response(JSON.stringify({ error: 'JSON 解析失败' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
          });
        }
      }
    }
    const data = await runtime.handleApi(method, url.pathname, url, body);
    if (method !== 'GET' && method !== 'HEAD') {
      await runtime.flush();
    }
    return new Response(JSON.stringify(data ?? {}), {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  } catch (e) {
    const status = e?.status || 500;
    return new Response(JSON.stringify({ error: e?.message || String(e) }), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }
};

function loadAppScript() {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = './app.js';
    s.onload = resolve;
    s.onerror = () => reject(new Error('加载 app.js 失败'));
    document.body.appendChild(s);
  });
}

runtimeReady
  .then(async (runtime) => {
    window.__GBT_RUNTIME__ = runtime;
    await loadAppScript();
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
      navigator.serviceWorker.register('./service-worker.js').catch(() => {});
    }
  })
  .catch((e) => {
    console.error(e);
    document.body.insertAdjacentHTML(
      'beforeend',
      `<pre style="color:#b3261e;padding:20px;white-space:pre-wrap">PWA 初始化失败：${String(e?.message || e).replace(/</g, '&lt;')}</pre>`
    );
  });
