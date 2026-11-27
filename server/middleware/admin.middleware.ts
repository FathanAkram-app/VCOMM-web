import { Response, NextFunction } from 'express';
import { IStorage } from '../storage';

export const ADMIN_ROLES = ['admin', 'super_admin'] as const;

/**
 * Lets the request through when the caller's role (read fresh from the database, so a change
 * applies at once) is one of `roles`. The caller's row is kept on req.adminUser for later checks.
 */
function createRoleMiddleware(storage: IStorage, roles: readonly string[], label: string) {
  return async (req: any, res: Response, next: NextFunction) => {
    try {
      // Login stores the user in session.user (server/auth.ts)
      const user = req.user?.claims || req.session?.user;
      if (!user || !user.id) {
        return res.status(401).json({ message: 'Unauthorized - User ID required' });
      }

      const userRecord = await storage.getUser(user.id);
      if (!userRecord) {
        return res.status(401).json({ message: 'Unauthorized - User not found' });
      }

      if (!userRecord.role || !roles.includes(userRecord.role)) {
        console.log(`[ADMIN ACCESS] ${label} required, refused for ${userRecord.callsign} (role ${userRecord.role})`);
        return res.status(403).json({ message: `Hanya ${label} yang boleh melakukan ini` });
      }

      req.adminUser = userRecord;
      next();
    } catch (error) {
      console.error('Error checking admin status:', error);
      res.status(500).json({ message: 'Failed to verify admin status' });
    }
  };
}

/** Admin or super admin. */
export function createIsAdminMiddleware(storage: IStorage) {
  return createRoleMiddleware(storage, ADMIN_ROLES, 'Admin');
}

/** Super admin only: roles of other personnel, and pairing this server with other sites. */
export function createIsSuperAdminMiddleware(storage: IStorage) {
  return createRoleMiddleware(storage, ['super_admin'], 'Super Admin');
}
