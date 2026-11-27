import express, { type Express, Request, Response, NextFunction } from "express";
import { createServer, type Server } from "http";
import { type Server as HttpsServer } from "https";
import { storage } from "./storage";
import { cmsStorage } from "./storage-cms";
import { setupAuth, isAuthenticated, inMemoryUsers, inMemoryConversations, inMemoryConversationMembers, nextConversationId, inMemoryMessages, inMemoryConversationMessages, nextMessageId, AuthRequest, revokeUserSessions } from "./auth";
import {
  WebSocketMessage,
  insertMessageSchema,
  insertConversationSchema,
  insertConversationMemberSchema
} from "@shared/schema";
import { upload, getAttachmentType, handleUploadError, compressUploadedMedia } from "./uploads";
import path from "path";
import * as fs from "fs";

// Clean Architecture Imports
import { AuthService } from "./services/auth.service";
import { AuthController } from "./controllers/auth.controller";
import { createAuthRoutes } from "./routes/auth.routes";
import { UsersService } from "./services/users.service";
import { UsersController } from "./controllers/users.controller";
import { createUsersRoutes } from "./routes/users.routes";
import { ConversationsService } from "./services/conversations.service";
import { ConversationsController } from "./controllers/conversations.controller";
import { createConversationsRoutes } from "./routes/conversations.routes";
import { MessagesService } from "./services/messages.service";
import { MessagesController } from "./controllers/messages.controller";
import { createMessagesRoutes } from "./routes/messages.routes";
import { PublicService } from "./services/public.service";
import { PublicController } from "./controllers/public.controller";
import { createPublicRoutes } from "./routes/public.routes";
import { AttachmentsService } from "./services/attachments.service";
import { AttachmentsController } from "./controllers/attachments.controller";
import { createAttachmentsRoutes } from "./routes/attachments.routes";
import { CallHistoryService } from "./services/call-history.service";
import { CallHistoryController } from "./controllers/call-history.controller";
import { createCallHistoryRoutes } from "./routes/call-history.routes";
import { AdminService } from "./services/admin.service";
import { AdminController } from "./controllers/admin.controller";
import { createAdminRoutes } from "./routes/admin.routes";
import { LapsitService } from "./services/lapsit.service";
import { LapsitController } from "./controllers/lapsit.controller";
import { createLapsitRoutes } from "./routes/lapsit.routes";
import { createIsAdminMiddleware, createIsSuperAdminMiddleware } from "./middleware/admin.middleware";
import { GroupsService } from "./services/groups.service";
import { GroupsController } from "./controllers/groups.controller";
import { createGroupsRoutes } from "./routes/groups.routes";
import { WebRTCService } from "./services/webrtc.service";
import { WebRTCController } from "./controllers/webrtc.controller";
import { createWebRTCRoutes } from "./routes/webrtc.routes";
import { FCMController } from "./controllers/fcm.controller";
import { setupWebSocketServer, type WebSocketServerHooks } from "./websocket/websocket-server";
import { notificationService } from "./services/notification.service";
import gotifyRoutes from "./routes/gotify.routes";
import userGotifyRoutes from "./routes/user-gotify.routes";
import { MessageStatusService } from "./services/message-status.service";
import { loadFederationConfig } from "./federation/config";
import { federationStorage } from "./federation/federation.storage";
import { FederationService, type RealtimeBridge } from "./federation/federation.service";
import { createClientRoutes, createFederationAdminRoutes, createPairingRoutes, createPeerRoutes } from "./federation/federation.routes";
import { PairingService } from "./federation/pairing";
import { IntroductionService } from "./federation/introduction";
import { FEDERATION_API_PREFIX } from "./federation/types";
import { networkSim } from "./federation/network-sim";



export async function registerRoutes(app: Express, httpServer: Server | HttpsServer): Promise<Server | HttpsServer> {
  // Add global request logging
  app.use((req, res, next) => {
    if (req.method === 'DELETE' && req.path.includes('/api/conversations/')) {
      console.log(`[GLOBAL MIDDLEWARE] ${req.method} ${req.path}`);
      console.log('[GLOBAL MIDDLEWARE] Session exists:', !!req.session);
      console.log('[GLOBAL MIDDLEWARE] Session user:', req.session?.user);
    }
    next();
  });

  // Site-to-site federation. The realtime bridge is attached once the WebSocket server exists.
  let realtime: RealtimeBridge | null = null;
  const messageStatus = new MessageStatusService(federationStorage, {
    sendToUser: (userId, message) => realtime?.sendToUser(userId, message) ?? false,
    isUserConnected: (userId) => !!realtime?.getClients().get(userId)?.size,
  });
  const federation = new FederationService(loadFederationConfig(), federationStorage, storage, messageStatus);
  const pairing = new PairingService(federation);
  // Sites reached through another site connect directly on their own (federation/introduction.ts)
  const introductions = new IntroductionService(federation, pairing);

  // Peer API is mounted before the session middleware: peers authenticate by signature, and a
  // heartbeat every few seconds must not create a session each time. Pairing comes first: a site
  // that asks to pair has no shared secret yet.
  if (federation.enabled) {
    if (networkSim.enabled) app.use(FEDERATION_API_PREFIX, networkSim.middleware());
    app.use(`${FEDERATION_API_PREFIX}/pair`, createPairingRoutes(pairing));
    app.use(FEDERATION_API_PREFIX, createPeerRoutes(federation));
  }

  // Auth middleware
  await setupAuth(app);

  // Initialize services and controllers (Clean Architecture)
  const authService = new AuthService(storage);
  const authController = new AuthController(authService);

  const usersService = new UsersService(storage);
  usersService.setRemotePresenceProvider((user) => federation.getRemotePresence(user));
  // Note: broadcastToAll will be available later in the file
  const usersController = new UsersController(usersService);

  const conversationsService = new ConversationsService(storage, federation);
  const conversationsController = new ConversationsController(conversationsService, federation, messageStatus);

  const messagesService = new MessagesService(storage);
  // Note: messagesController will be initialized after WebSocket setup to get broadcastToConversation

  const publicService = new PublicService();
  const publicController = new PublicController(publicService);

  const attachmentsService = new AttachmentsService(storage);
  const attachmentsController = new AttachmentsController(attachmentsService);

  const callHistoryService = new CallHistoryService(storage);
  const callHistoryController = new CallHistoryController(callHistoryService);

  const adminService = new AdminService(cmsStorage);
  // Admin -> Config lists system_config: create the default entries once (existing ones are kept)
  cmsStorage.initializeDefaultConfigs().catch((error) => {
    console.error('[Admin] Could not create default system config:', error);
  });
  // First super admin of this server, from the deploy settings (no SQL needed)
  adminService.ensureBootstrapSuperAdmin(process.env.BOOTSTRAP_SUPER_ADMIN_NRP).catch((error) => {
    console.error('[Admin] Could not apply BOOTSTRAP_SUPER_ADMIN_NRP:', error);
  });
  const adminController = new AdminController(adminService);

  const lapsitService = new LapsitService(storage);
  const lapsitController = new LapsitController(lapsitService);

  const fcmController = new FCMController();

  // Create isAdmin middleware
  const isAdmin = createIsAdminMiddleware(storage);
  const isSuperAdmin = createIsSuperAdminMiddleware(storage);

  // Mount routes (Messages routes will be mounted after WebSocket setup)
  app.use('/api/auth', createAuthRoutes(authController));
  app.use('/api', createUsersRoutes(usersController));
  app.use('/api', createConversationsRoutes(conversationsController));
  app.use('/api', createPublicRoutes(publicController));
  app.use('/api', createAttachmentsRoutes(attachmentsController));
  app.use('/api', createCallHistoryRoutes(callHistoryController));
  app.use('/api', createAdminRoutes(adminController, isAdmin, isSuperAdmin));
  // Pairing decides which servers this site trusts: super admin only
  app.use('/api', createFederationAdminRoutes(federation, pairing, isSuperAdmin));
  app.use('/api', createLapsitRoutes(lapsitController));
  app.use('/api/federation', createClientRoutes(federation));

  // FCM routes
  app.post('/api/fcm/register', isAuthenticated, fcmController.registerToken.bind(fcmController));
  app.post('/api/fcm/unregister', isAuthenticated, fcmController.unregisterToken.bind(fcmController));

  // Gotify routes
  app.use('/api/gotify', isAuthenticated, gotifyRoutes);

  // User Gotify token management routes
  app.use('/api/user', isAuthenticated, userGotifyRoutes);

  // Serve static uploads with cache headers (#12) - UUID filenames are immutable
  app.use('/uploads', isAuthenticated, express.static(path.join(process.cwd(), 'uploads'), {
    maxAge: '1d',
    immutable: true,
  }));

  // Attachments routes moved to clean architecture (see routes/attachments.routes.ts)

  // Get all users (for personnel list)
  // Users routes moved to clean architecture (see routes/users.routes.ts)

  // Conversations, Messages, and Public routes moved to clean architecture
  // See routes/conversations.routes.ts, routes/messages.routes.ts, and routes/public.routes.ts


  // Call history routes moved to clean architecture (see routes/call-history.routes.ts)

  // Users route
  // User routes moved to clean architecture (see routes/users.routes.ts)

  // Admin and LAPSIT routes moved to clean architecture (see routes/admin.routes.ts and routes/lapsit.routes.ts)


  // The HTTP/HTTPS server is created by the caller (index.ts) so the SAME server object both hosts
  // the /ws upgrade handler AND calls .listen(). Previously this function created its own plain
  // http server for the WSS while index.ts listened on a separate https server in HTTPS mode, so
  // every wss:// upgrade was destroyed and all call signaling was dead over HTTPS.

  // Setup WebSocket server with modular handlers
  const wsHooks: WebSocketServerHooks = {};
  const {
    clients, sendToUser, broadcastToConversation, broadcastGroupUpdate, broadcastToAll, getActiveGroupCall,
    receiveRemoteCallSignal, failRingingCallsWith, receiveRemoteGroupCommand, receiveRemoteGroupSignal, dropGroupCallsWithSite,
  } = setupWebSocketServer(httpServer, storage, wsHooks);

  realtime = {
    getClients: () => clients,
    sendToUser,
    broadcastToConversation,
    broadcastToAll,
    broadcastGroupUpdate,
    receiveCallSignal: receiveRemoteCallSignal,
    failRingingCallsWith,
    receiveGroupCommand: receiveRemoteGroupCommand,
    receiveGroupSignal: receiveRemoteGroupSignal,
    dropGroupCallsWithSite,
  };
  federation.attachRealtime(realtime);

  wsHooks.onUserConnected = (userId) => {
    messageStatus.onUserConnected(userId).catch((error) => {
      console.error(`[MessageStatus] Failed to mark deliveries for user ${userId}:`, error);
    });
    federation.publishPresence(userId, 'online');
  };
  wsHooks.onUserDisconnected = (userId) => federation.publishPresence(userId, 'offline');
  wsHooks.remoteOnlineUsers = () => federation.onlineRemoteUserIds();
  wsHooks.relayCallSignal = (toUserId, fromUserId, message) => federation.relayCallSignal(toUserId, fromUserId, message);
  // Group calls: the site that owns the group runs the room (see server/federation/group-call-signals.ts)
  wsHooks.groupCalls = {
    ownerSiteOf: (conversationId) => federation.ownerSiteOf(conversationId),
    forwardGroupCommand: (ownerSite, conversationId, fromUserId, message) =>
      federation.forwardGroupCommand(ownerSite, conversationId, fromUserId, message),
    relayGroupSignal: (toUserId, message, conversationId) => federation.relayGroupSignal(toUserId, message, conversationId),
    isRemoteUserOnline: (userId) => federation.isRemoteUserOnline(userId),
  };
  wsHooks.onTyping = (userId, conversationId, isTyping) => {
    federation.publishTyping(conversationId, userId, isTyping).catch((error) => {
      console.error('[Federation] Failed to publish typing:', error);
    });
  };

  // Group changes also go to the other sites that have members in the group
  const broadcastAndFederateGroupUpdate = async (groupId: number, updateType: string, data: any) => {
    await broadcastGroupUpdate(groupId, updateType, data);
    try {
      const removedSite = typeof data?.removedMemberId === 'number' ? await federation.siteOfUser(data.removedMemberId) : null;
      await federation.publishConversation(groupId, removedSite ? [removedSite] : []);
    } catch (error) {
      console.error(`[Federation] Failed to publish group ${groupId} update:`, error);
    }
  };

  // Set clients provider in users service for dynamic status management
  usersService.setClientsProvider(() => clients);
  // Another site asks to connect: tell this site's super admins (they approve in Admin -> Federasi)
  pairing.onIncomingRequest = (request) => {
    void storage.getAllUsers().then((users) => {
      for (const admin of users) {
        if (admin.role !== 'super_admin' || admin.homeSite || admin.status === 'disabled') continue;
        sendToUser(admin.id, {
          type: 'federation_pair_request',
          payload: {
            requestId: request.id,
            siteCode: request.siteCode,
            siteName: request.siteName,
            registryMatch: request.registryMatch,
            expiresAt: new Date(request.expiresAt).toISOString(),
          },
        } as any);
      }
    }).catch((error) => console.warn('[Federation] Could not notify super admins:', error));
  };

  // Disabling or deleting an account logs it out everywhere: REST sessions and open sockets
  adminService.setSessionRevoker(async (userId) => {
    await revokeUserSessions(userId);
    const sockets = clients.get(userId);
    if (!sockets) return;
    for (const ws of Array.from(sockets.values()) as any[]) {
      try {
        ws.closedByServer = true;
        ws.send(JSON.stringify({
          type: 'session_terminated',
          payload: { reason: 'account_disabled', message: 'Akun Anda dinonaktifkan oleh admin site' },
        }));
        ws.close();
      } catch {
        // already closed
      }
    }
  });
  adminService.setLiveStatusProvider((user) =>
    federation.getRemotePresence(user)?.status ?? ((clients.get(user.id)?.size ?? 0) > 0 ? 'online' : 'offline'),
  );

  // Initialize NotificationService with live clients map for connectivity checks
  notificationService.initialize(clients, storage);

  // Initialize Messages controller with broadcast function (requires broadcastToConversation)
  const messagesController = new MessagesController(messagesService, broadcastToConversation, federation, messageStatus);
  app.use('/api', createMessagesRoutes(messagesController));

  // Initialize Groups service and controller (requires clients and broadcastGroupUpdate)
  const groupsService = new GroupsService(storage, () => clients);
  const groupsController = new GroupsController(groupsService, broadcastAndFederateGroupUpdate);
  app.use('/api', createGroupsRoutes(groupsController));

  // Initialize WebRTC service and controller (requires sendToUser)
  const webrtcService = new WebRTCService(sendToUser);
  const webrtcController = new WebRTCController(webrtcService);
  app.use('/api', createWebRTCRoutes(webrtcController));

  // WebRTC routes moved to clean architecture (see routes/webrtc.routes.ts)

  // Active call endpoint for rejoin feature (also calls run by the group's owner site)
  app.get('/api/conversations/:id/active-call', isAuthenticated, (req: Request, res: Response) => {
    const conversationId = parseInt(req.params.id);
    if (isNaN(conversationId)) {
      return res.status(400).json({ error: 'Invalid conversation ID' });
    }
    const activeCall = getActiveGroupCall(conversationId);
    if (activeCall) {
      return res.json(activeCall);
    }
    return res.json(null);
  });

  federation.start();
  introductions.start();

  return httpServer;
}
