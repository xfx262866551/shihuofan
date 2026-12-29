import { bootstrapAdminFromEnv, openDatabase } from '@selection/db';
import { assertAuthFailClosed, createApi, masterKeyWarning } from './server.js';
import { checkedEnvFile } from './env-file.js';

// Node preserves existing environment variables, including explicitly empty values.
try {
  const file = checkedEnvFile();
  if (file) process.loadEnvFile(file);
} catch {
  throw new Error('无法读取本地环境配置，请检查文件类型及路径');
}

const host = process.env.HOST?.trim() || '127.0.0.1';
assertAuthFailClosed(host);
const store = await openDatabase();
try {
  await bootstrapAdminFromEnv(store);
} catch (e) {
  await store.close().catch(() => undefined);
  throw new Error(e instanceof Error ? e.message : '无法创建初始管理员账号');
}
const api = createApi(store);
const port = Number(process.env.PORT || 3001);
api.server.on('error', async () => {
  console.error('无法启动 selection-api，请检查本机端口');
  process.exitCode = 1;
  await api.close();
});
api.server.listen(port, host, () => {
  console.log('selection-api 已启动');
  const warning = masterKeyWarning(store.vault.masterKeyConfigured);
  if (warning) console.warn(warning);
});
let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  // Close HTTP, BullMQ queue/worker connections and Redis sockets before exiting.
  void api.close().catch(() => { process.exitCode = 1; });
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
process.once('message', message => { if (message === 'shutdown') shutdown(); });
