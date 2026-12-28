import { Response, NextFunction } from 'express';
import { IStorage } from '../storage';

/**
 * Admin or super admin. The role is read from the database on every request, so a change applies
 * at once. The caller's row is kept on req.adminUser for the finer rules in AdminService.
 */
export function createIsAdminMiddleware(storage: IStorage) {
  return async (req: any, res: Response, next: NextFunction) => {
    try {
      // Login stores the user in session.user (server/auth.ts)
      const sessionUser = req.session?.user;
      if (!sessionUser?.id) {
        return res.status(401).json({ message: 'Unauthorized - Session required' });
      }

      const user = await storage.getUser(sessionUser.id);
      if (!user || user.deletedAt || user.status === 'disabled') {
        return res.status(401).json({ message: 'Unauthorized - Account not active' });
      }

      if (user.role !== 'admin' && user.role !== 'super_admin') {
        console.log(`[ADMIN ACCESS] Refused for ${user.callsign} (role ${user.role})`);
        return res.status(403).json({ message: 'Admin access required' });
      }

      req.adminUser = user;
      next();
    } catch (error) {
      console.error('Error checking admin status:', error);
      res.status(500).json({ message: 'Failed to verify admin status' });
    }
  };
}
