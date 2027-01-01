const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.reload();

let targetPort = 45678;

function unavailable() {
  status.textContent = `暂时无法连接本机 Magpie Dubias 服务（端口 ${targetPort}）。请确认插件已在 Magpie 中启用、端口未被其他程序占用，然后点击重试。`;
  retry.hidden = false;
}

const timer = setTimeout(unavailable, 8000);

async function connect() {
  await window.magpie?.ready;
  const service = window.magpie?.service;
  if (typeof service === 'string' && /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//i.test(service)) {
    clearTimeout(timer);
    location.replace(service);
    return;
  }
  const saved = await window.magpie?.options?.get?.();
  const customPort = Number(saved?.port);
  const port = Number.isInteger(customPort) && customPort >= 1024 && customPort <= 65535 ? customPort : 45678;
  targetPort = port;
  status.textContent = `正在连接本机 Magpie Dubias 服务 (127.0.0.1:${port})…`;
  clearTimeout(timer);
  location.replace(`http://127.0.0.1:${port}/`);
}

connect().catch(() => {
  clearTimeout(timer);
  unavailable();
});
