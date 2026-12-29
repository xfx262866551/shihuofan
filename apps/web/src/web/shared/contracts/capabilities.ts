import type { AuthCapabilities, ProductCapabilities } from '../../types.js';
import { isRecord } from '../../format.js';

// Absent or malformed grants are never permissions.
export function productCapabilities(input: unknown): ProductCapabilities {
  const c = isRecord(input) ? input : {};
  return {
    canExport: c.canExport === true,
    canPublish: c.canPublish === true,
    canApproveMedia: c.canApproveMedia === true,
    canOverrideCrossShop: c.canOverrideCrossShop === true,
    canEditQuote: c.canEditQuote === true,
    canArchive: c.canArchive === true,
  };
}

export function authCapabilities(input?: unknown): AuthCapabilities {
  const c = isRecord(input) ? input : {};
  return {
    ...productCapabilities(c),
    canManageProviders: c.canManageProviders === true,
    canManageUsers: c.canManageUsers === true,
    canViewAuditLogs: c.canViewAuditLogs === true,
  };
}
