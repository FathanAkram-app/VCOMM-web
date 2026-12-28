import { Router, type Request, type Response } from 'express';
import { isAuthenticated } from '../auth';
import type { CMSStorage } from '../storage-cms';

/** Endpoints every logged-in user needs: menu configuration. */
export function createAppRoutes(cms: CMSStorage): Router {
  const router = Router();

  router.get('/config/menu', isAuthenticated, async (_req: Request, res: Response) => {
    try {
      const configs = new Map((await cms.getAllConfigs()).map((c) => [c.configKey, c.configValue]));
      const flag = (key: string, fallback: boolean) => (configs.has(key) ? configs.get(key) === 'true' : fallback);
      res.json({
        menu_chat_enabled: flag('menu_chat_enabled', true),
        menu_calls_enabled: flag('menu_calls_enabled', true),
        menu_personnel_enabled: flag('menu_personnel_enabled', true),
        menu_settings_enabled: flag('menu_settings_enabled', true),
        menu_lapsit_enabled: flag('menu_lapsit_enabled', false),
        app_name: configs.get('app_name') || 'NXZZ-VComm',
      });
    } catch (error) {
      console.error('[Config] Failed to load menu config:', error);
      res.status(500).json({ message: 'Failed to load menu configuration' });
    }
  });

  return router;
}
