import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class MissingMasterKey extends Error {
  constructor() { super('请先设置 APP_MASTER_KEY 环境变量'); }
}

export function maskSecret(value: string) {
  return value.length > 8 && !value.includes('://') ? '••••' + value.slice(-4) : '••••';
}

export function createVault(raw = process.env.APP_MASTER_KEY) {
  const key = !raw ? undefined : /^[a-f\d]{64}$/i.test(raw) ? Buffer.from(raw, 'hex')
    : /^[A-Za-z0-9+/]{43}=$/.test(raw) ? Buffer.from(raw, 'base64') : Buffer.from(raw);
  if (key && key.length !== 32) throw new Error('APP_MASTER_KEY 需为 32 字节、64 位 hex 或 32 字节的 Base64');
  return {
    masterKeyConfigured: Boolean(raw),
    encrypt(value: string, context: string) {
      if (!key) throw new MissingMasterKey();
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(context));
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return 'v1.' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
    },
    decrypt(value: string, context: string) {
      if (!key) throw new MissingMasterKey();
      try {
        const bytes = Buffer.from(value.slice(3), 'base64url');
        if (!value.startsWith('v1.') || bytes.length < 28) throw new Error();
        const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12), { authTagLength: 16 });
        cipher.setAAD(Buffer.from(context));
        cipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8');
      } catch {
        throw new Error('密钥不可用，请检查主密钥或重新录入');
      }
    },
  };
}
export type Vault = ReturnType<typeof createVault>;
