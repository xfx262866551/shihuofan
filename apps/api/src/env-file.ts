import { lstatSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultEnvFile = fileURLToPath(new URL('../../../.env', import.meta.url));

export function checkedEnvFile(explicit = process.env.ENV_FILE) {
  const path = explicit === undefined ? defaultEnvFile : resolve(explicit);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat && explicit === undefined) return;
  if (!stat?.isFile() || stat.isSymbolicLink() || relative(path, realpathSync.native(path)) !== '') {
    throw new Error('环境配置必须是存在且不含符号链接的普通文件');
  }
  return path;
}
