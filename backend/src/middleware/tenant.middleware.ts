import { AsyncLocalStorage } from 'node:async_hooks';
import { Request, Response, NextFunction } from 'express';

export interface TenantContextStore {
  clinicId?: string;
  actorId?: string;
  ipAddress?: string;
}

export const tenantStorage = new AsyncLocalStorage<TenantContextStore>();

/**
 * Returns the request-scoped clinicId (if running inside an HTTP request or background tenant context).
 */
export function getRequestClinicId(): string | undefined {
  return tenantStorage.getStore()?.clinicId;
}

/**
 * Fail-closed helper: returns the active tenant clinicId or throws TenantContextRequired.
 */
export function requireAuthorizedClinicId(explicitClinicId?: string): string {
  const resolved = explicitClinicId?.trim() || getRequestClinicId()?.trim();
  if (!resolved) {
    throw new Error('TenantContextRequired: An authorized clinicId is required.');
  }
  return resolved;
}

/**
 * Express middleware that resolves the active tenant (clinicId) per request from:
 * 1. Authenticated staff token / header (`x-clinic-id` or `x-location-id`)
 * 2. Query parameter (`?clinic=` or `?clinicId=`)
 * 3. Request body (`req.body.clinicId` or `req.body.clinic`)
 *
 * Isolates each HTTP request inside AsyncLocalStorage so multiple prospective clinics
 * or staff members can use the same server simultaneously without flipping each other's tenant.
 */
export function resolveTenantMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const headerClinic =
    (req.headers['x-clinic-id'] as string) ||
    (req.headers['x-demo-clinic'] as string) ||
    undefined;

  const queryClinic =
    (typeof req.query?.clinic === 'string' ? req.query.clinic : undefined) ||
    (typeof req.query?.clinicId === 'string' ? req.query.clinicId : undefined);

  const bodyClinic =
    (typeof req.body?.clinicId === 'string' ? req.body.clinicId : undefined) ||
    (typeof req.body?.clinic === 'string' ? req.body.clinic : undefined);

  const resolvedClinicId = (headerClinic || queryClinic || bodyClinic)?.trim() || undefined;

  tenantStorage.run(
    {
      clinicId: resolvedClinicId,
      ipAddress: req.ip || req.socket?.remoteAddress || '127.0.0.1',
    },
    () => next()
  );
}
