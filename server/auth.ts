import express, { Request, Response, NextFunction } from 'express';
import session from 'express-session';
import bcrypt from 'bcryptjs';
import connectPg from 'connect-pg-simple';
import crypto from 'crypto';
import { storage } from './storage';
import { pool } from './db';
import { loginSchema, registerUserSchema } from '@shared/schema';
import { gotifyService } from './services/gotify.service';

declare module 'express-session' {
  interface SessionData {
    user?: {
      id: number;
      callsign: string;
      rank?: string;
      branch?: string;
    };
  }
}

export interface AuthRequest extends Request {
  session: session.Session & Partial<session.SessionData>;
}

const SESSION_SECRET = process.env.SESSION_SECRET || 'vcomm-military-secret-key';
const SESSION_COOKIE_NAME = 'connect.sid';

// Sessions live in Postgres so a restart does not log every device out: a device belongs to one
// personnel and must stay logged in. SESSION_STORE=memory restores the old in-memory store.
// Exported so the WebSocket server can validate the same session tokens the REST API issues.
const USE_MEMORY_STORE = process.env.SESSION_STORE === 'memory';
const PgStore = connectPg(session);
export const sessionStore: session.Store = USE_MEMORY_STORE
  ? new session.MemoryStore()
  : new PgStore({ pool, tableName: 'sessions', createTableIfMissing: true });

export type SessionUser = NonNullable<session.SessionData['user']>;

/**
 * Ends every REST session of a personnel (all devices). The caller closes their WebSockets.
 * Used when an admin disables or deletes an account; later also when a login elsewhere wins.
 */
export async function revokeUserSessions(userId: number): Promise<void> {
  if (!USE_MEMORY_STORE) {
    await pool.query(`DELETE FROM sessions WHERE (sess #>> '{user,id}') = $1`, [String(userId)]);
    return;
  }
  const store = sessionStore as session.MemoryStore;
  await new Promise<void>((resolve) => {
    store.all?.((err, all) => {
      if (err || !all) return resolve();
      const sids = Object.entries(all)
        .filter(([, sess]) => (sess as session.SessionData)?.user?.id === userId)
        .map(([sid]) => sid);
      let pending = sids.length;
      if (pending === 0) return resolve();
      for (const sid of sids) store.destroy(sid, () => { if (--pending === 0) resolve(); });
    });
  });
}

/**
 * Look up the logged-in user for an (unsigned) session id, i.e. the X-Session-Token value.
 * Resolves null when the session does not exist; rejects when the store cannot be read, so a
 * database hiccup is not mistaken for an ended session.
 */
export function getSessionUser(sessionId: string): Promise<SessionUser | null> {
  return new Promise((resolve, reject) => {
    sessionStore.get(sessionId, (err, sess) => {
      if (err) return reject(err);
      resolve(sess?.user ?? null);
    });
  });
}

/**
 * Extract the unsigned session id from a Cookie header (connect.sid=s:<sid>.<signature>).
 * Returns null when the cookie is missing or its signature does not match SESSION_SECRET.
 */
export function getSessionIdFromCookieHeader(cookieHeader: string | undefined): string | null {
  if (!cookieHeader) return null;

  const raw = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE_NAME}=`));
  if (!raw) return null;

  const value = decodeURIComponent(raw.slice(SESSION_COOKIE_NAME.length + 1));
  if (!value.startsWith('s:')) return null;

  const signed = value.slice(2);
  const dot = signed.lastIndexOf('.');
  if (dot <= 0) return null;

  const sid = signed.slice(0, dot);
  const expected = Buffer.from(signSessionId(sid));
  const actual = Buffer.from(signed.slice(dot + 1));
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  return sid;
}

// Same signature express-session (cookie-signature) puts after the session id
function signSessionId(sessionId: string): string {
  return crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(sessionId)
    .digest('base64')
    .replace(/=+$/, '');
}

export function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1000; // 1 week

  console.log(USE_MEMORY_STORE ? "Using MemoryStore for sessions" : "Using PostgreSQL for sessions");

  return session({
    secret: SESSION_SECRET,
    store: sessionStore,
    // The store's touch() keeps an active session alive; no write per request, and no row for
    // requests that never log in
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: sessionTtl,
      // Disable secure for development
      secure: false,
      sameSite: 'lax',
      path: '/'
    },
  });
}

/**
 * Middleware to handle X-Session-Token header for mobile apps
 * This allows mobile clients to use session tokens without cookie support
 */
export const sessionTokenMiddleware = (req: Request, res: Response, next: NextFunction) => {
  const sessionToken = req.headers['x-session-token'] as string;

  if (sessionToken && !req.headers.cookie) {
    // Construct a signed cookie that express-session can validate
    // The sessionToken is the unsignedSid, we need to add the signature
    const cookieValue = `s:${sessionToken}.${signSessionId(sessionToken)}`;

    // Set the cookie header so express-session can use it
    req.headers.cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookieValue)}`;
    console.log('[Auth] Using X-Session-Token header:', sessionToken.substring(0, 10) + '...');
  }

  next();
};

export const isAuthenticated = (req: Request, res: Response, next: NextFunction) => {
  console.log("Checking authentication:", req.session?.user ? "User found" : "No user in session");
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: "Unauthorized" });
  }
  next();
};

// In-memory user storage for when database is unavailable
export const inMemoryUsers = new Map<number, any>();
export let nextUserId = 1;

// In-memory conversation storage for when database is unavailable
export const inMemoryConversations = new Map<number, any>();
export const inMemoryConversationMembers = new Map<number, number[]>(); // conversationId -> userId[]
export let nextConversationId = 1;

// In-memory message storage for when database is unavailable
export const inMemoryMessages = new Map<number, any>();
export const inMemoryConversationMessages = new Map<number, number[]>(); // conversationId -> messageId[]
export let nextMessageId = 1;

export async function setupAuth(app: express.Express) {
  // Convert X-Session-Token header to cookie format for mobile apps
  app.use(sessionTokenMiddleware);

  // Use session middleware
  app.use(getSession());

  // Register route
  app.post('/api/auth/register', async (req, res) => {
    try {
      const parseResult = registerUserSchema.safeParse(req.body);

      if (!parseResult.success) {
        return res.status(400).json({
          message: "Invalid registration data",
          errors: parseResult.error.format()
        });
      }

      let user;
      try {
        // Try database storage first
        // NRP is the unique identifier - check for duplicates
        const existingUserByNrp = await storage.getUserByNrp(parseResult.data.nrp);
        if (existingUserByNrp) {
          return res.status(400).json({ message: "NRP/ID already registered" });
        }

        const hashedPassword = await bcrypt.hash(parseResult.data.password, 10);
        const userData = {
          ...parseResult.data,
          password: hashedPassword,
          status: 'offline'
        };

        user = await storage.createUser(userData);
      } catch (dbError) {
        console.log('Database unavailable, using in-memory storage for registration');

        // Fallback to in-memory storage
        // Check if NRP already exists in memory (NRP is the unique identifier)
        const existingByNrp = Array.from(inMemoryUsers.values()).find(
          u => u.nrp === parseResult.data.nrp
        );
        if (existingByNrp) {
          return res.status(400).json({ message: "NRP/ID already registered" });
        }

        // Hash password
        const hashedPassword = await bcrypt.hash(parseResult.data.password, 10);

        // Create user in memory
        const userId = nextUserId++;
        user = {
          id: userId,
          ...parseResult.data,
          password: hashedPassword,
          status: 'offline',
          role: 'user',
          profileImageUrl: null,
          createdAt: new Date(),
          updatedAt: new Date()
        };

        inMemoryUsers.set(userId, user);
        console.log(`Created in-memory user: ${user.callsign} (ID: ${userId})`);
      }

      // Auto-provision Gotify client token for push notifications
      try {
        await gotifyService.ensureUserHasToken(user.id, user.callsign);
      } catch (error) {
        console.warn('[Auth] Failed to provision Gotify token for new user:', error);
        // Non-critical, continue with registration
      }

      // Store user in session (auto login)
      req.session.user = {
        id: user.id,
        callsign: user.callsign,
        rank: user.rank,
        branch: user.branch
      };

      // Save session to ensure session ID is generated
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      // Send session ID as X-Session-Token header for mobile app
      res.setHeader('X-Session-Token', req.sessionID);

      // Return user without password
      const { password, ...userWithoutPassword } = user;
      res.status(201).json(userWithoutPassword);
    } catch (error) {
      console.error('Registration error:', error);
      res.status(500).json({ message: "Failed to register" });
    }
  });

  // Login route
  app.post('/api/auth/login', async (req, res) => {
    try {
      const parseResult = loginSchema.safeParse(req.body);

      if (!parseResult.success) {
        return res.status(400).json({
          message: "Invalid login data",
          errors: parseResult.error.format()
        });
      }

      const { nrp, password, hardwareId, deviceName, appVersion, platform } = parseResult.data;
      let user;

      try {
        // Try database first - login by NRP (unique identifier)
        user = await storage.getUserByNrp(nrp);
      } catch (dbError) {
        // Fallback to in-memory storage
        console.log('Database unavailable, checking in-memory users for login');
        user = Array.from(inMemoryUsers.values()).find(u => u.nrp === nrp);
      }

      // Shadow users mirror accounts from other sites; they must log in on their home server
      if (!user || user.homeSite) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      // Verify password
      const passwordMatch = await bcrypt.compare(password, user.password);
      if (!passwordMatch) {
        return res.status(401).json({ message: "Invalid credentials" });
      }

      // Disabled by an admin of this site (checked after the password, so it reveals nothing)
      if (user.status === 'disabled') {
        return res.status(403).json({ code: 'account_disabled', message: "Akun dinonaktifkan oleh admin site" });
      }

      // Store user in session
      req.session.user = {
        id: user.id,
        callsign: user.callsign,
        rank: user.rank,
        branch: user.branch
      };

      // Auto-provision Gotify client token for push notifications
      try {
        await gotifyService.ensureUserHasToken(user.id, user.callsign);
      } catch (error) {
        console.warn('[Auth] Failed to provision Gotify token on login:', error);
        // Non-critical, continue with login
      }

      // Record which device logged in (hardware ID). Non-critical: never block a login on it.
      if (hardwareId) {
        try {
          await storage.recordUserDevice({
            userId: user.id,
            hardwareId,
            deviceName: deviceName ?? null,
            appVersion: appVersion ?? null,
            platform: platform ?? null,
            lastIp: req.ip ?? null,
          });
        } catch (error) {
          console.warn('[Auth] Failed to record device on login:', error);
        }
      }

      // Update user status to online (try database, ignore if fails)
      try {
        await storage.updateUserStatus(user.id, 'online');
      } catch (error) {
        // Update in-memory user status
        if (inMemoryUsers.has(user.id)) {
          const memUser = inMemoryUsers.get(user.id);
          memUser.status = 'online';
          inMemoryUsers.set(user.id, memUser);
        }
      }

      // Save session to ensure session ID is generated
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => {
          if (err) reject(err);
          else resolve();
        });
      });

      // Send session ID as X-Session-Token header for mobile app
      res.setHeader('X-Session-Token', req.sessionID);

      // Return user without password
      const { password: _, ...userWithoutPassword } = user;

      // Check if user is super admin for redirect
      if (user.role === 'super_admin') {
        res.json({
          ...userWithoutPassword,
          redirectTo: '/superadmin'
        });
      } else {
        res.json(userWithoutPassword);
      }
    } catch (error) {
      console.error('Login error:', error);
      res.status(500).json({ message: "Failed to login" });
    }
  });

  // Get current user
  app.get('/api/auth/user', isAuthenticated, async (req, res) => {
    try {
      const user = await storage.getUser(req.session.user.id);
      if (!user) {
        req.session.destroy(() => { });
        return res.status(401).json({ message: "User not found" });
      }

      // Return user without password
      const { password, ...userWithoutPassword } = user;
      res.json(userWithoutPassword);
    } catch (error) {
      console.error('Get user error:', error);
      res.status(500).json({ message: "Failed to get user" });
    }
  });

  // Logout route
  app.post('/api/auth/logout', isAuthenticated, async (req, res) => {
    try {
      // Update user status to offline
      await storage.updateUserStatus(req.session.user.id, 'offline');

      // Destroy session
      req.session.destroy(() => {
        res.json({ message: "Logged out successfully" });
      });
    } catch (error) {
      console.error('Logout error:', error);
      res.status(500).json({ message: "Failed to logout" });
    }
  });
}