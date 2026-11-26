import { readConfig } from './config.mjs';
import { createSignaling } from './signaling.mjs';

let config;
try {
  config = readConfig();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

if (config) {
  const { http, shutdown } = createSignaling(config);
  http.on('error', error => {
    console.error(`无法启动信令服务（${error.code ?? '监听失败'}）。`);
    process.exitCode = 1;
  });
  http.listen(config.port, config.host, () => {
    console.log(`闪控信令服务已监听 ${config.host}:${config.port}/ws`);
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
