const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.reload();

function unavailable() {
  status.textContent = '暂时无法连接 ModelDial × Dubias × ModelTrace 模型指纹批检服务（默认端口 45678）。请确认插件已启用后点击重试。';
  retry.hidden = false;
}

const timer = setTimeout(unavailable, 8000);

async function connect() {
  await window.magpie?.ready;
  const service = window.magpie?.service;
  if (typeof service === 'string' && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(service)) {
    location.replace(service);
    return;
  }
  const saved = await window.magpie?.options?.get?.();
  const customPort = Number(saved?.port);
  const port = Number.isInteger(customPort) && customPort >= 1024 && customPort <= 65535 ? customPort : 45678;
  status.textContent = `正在连接本机模型指纹批检服务 (127.0.0.1:${port})…`;
  location.replace(`http://127.0.0.1:${port}/`);
}

connect().catch(() => {
  clearTimeout(timer);
  unavailable();
});
