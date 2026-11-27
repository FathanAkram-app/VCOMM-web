import { Router, type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { isAuthenticated } from '../auth';
import { RelayError, type FederationService } from './federation.service';
import { SITE_CODE_PATTERN } from './config';
import { PairingError, type PairingService } from './pairing';
import { HEADER_FROM, HEADER_SIGNATURE, HEADER_TIMESTAMP, HEADER_TO, verify } from './signing';
import { eventBatchSchema, relayEnvelopeSchema, type HelloResponse } from './types';

const UPLOADS_DIR = path.join(process.cwd(), 'uploads');

export interface FederatedRequest extends Request {
  rawBody?: Buffer;
  peerSite?: string;
}

/** Rejects anything that is not a correctly signed, fresh request from a configured peer. */
function requirePeerSignature(federation: FederationService) {
  return (req: FederatedRequest, res: Response, next: NextFunction) => {
    const from = req.header(HEADER_FROM) ?? '';
    const to = req.header(HEADER_TO) ?? '';
    const timestamp = Number(req.header(HEADER_TIMESTAMP));
    const signature = req.header(HEADER_SIGNATURE) ?? '';
    const secret = federation.links.getSecret(from);

    if (!secret || to !== federation.siteCode || !signature) {
      return res.status(401).json({ message: 'Unknown peer' });
    }
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > federation.config.maxClockSkewMs) {
      return res.status(401).json({ message: 'Request expired or clocks out of sync' });
    }

    const valid = verify(secret, {
      from,
      to,
      timestamp,
      method: req.method,
      path: req.originalUrl,
      body: req.rawBody ?? '',
    }, signature);
    if (!valid) return res.status(401).json({ message: 'Bad signature' });

    req.peerSite = from;
    next();
  };
}

/** Server-to-server API, mounted at /federation/v1 (outside the session middleware). */
export function createPeerRoutes(federation: FederationService): Router {
  const router = Router();
  router.use(requirePeerSignature(federation));

  router.get('/hello', async (req: FederatedRequest, res) => {
    try {
      const hello: HelloResponse = {
        siteCode: federation.siteCode,
        siteName: federation.config.siteName,
        serverTime: Date.now(),
        directoryVersion: await federation.getDirectoryVersion(),
        routes: federation.routesFor(req.peerSite!),
      };
      res.json(hello);
    } catch (error) {
      console.error('[Federation] Failed to answer hello:', error);
      res.status(500).json({ message: 'Unavailable' });
    }
  });

  // The peer removed this site on its admin page: forget it here too
  router.post('/unpair', async (req: FederatedRequest, res) => {
    try {
      const removed = await federation.removePairedPeer(req.peerSite!);
      res.json({ removed });
    } catch (error) {
      console.error(`[Federation] Failed to unpair ${req.peerSite}:`, error);
      res.status(500).json({ message: 'Failed to unpair' });
    }
  });

  // ?site=X: the users of site X as this site knows them (for a peer not paired with X)
  router.get('/users', async (req, res) => {
    const site = typeof req.query.site === 'string' ? req.query.site : undefined;
    if (site !== undefined && !SITE_CODE_PATTERN.test(site)) return res.status(400).json({ message: 'Invalid site' });
    try {
      res.json(await federation.getDirectoryOf(site));
    } catch (error) {
      console.error('[Federation] Failed to build directory:', error);
      res.status(500).json({ message: 'Failed to load directory' });
    }
  });

  router.post('/events', async (req: FederatedRequest, res) => {
    const parsed = eventBatchSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: 'Invalid event batch' });
    try {
      const results = await federation.handleEvents(req.peerSite!, parsed.data.events);
      res.json({ results });
    } catch (error) {
      // Unexpected failure (e.g. database down): the peer keeps the batch and retries
      console.error(`[Federation] Failed to process events from ${req.peerSite}:`, error);
      res.status(500).json({ message: 'Failed to process events' });
    }
  });

  // Events for a site the sender is not paired with, passed on hop by hop (see FederationService.relay)
  router.post('/relay', async (req: FederatedRequest, res) => {
    const parsed = relayEnvelopeSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: 'Invalid relay envelope' });
    try {
      res.json({ results: await federation.relay(req.peerSite!, parsed.data) });
    } catch (error) {
      if (error instanceof RelayError) return res.status(error.status).json({ message: error.message });
      console.error(`[Federation] Failed to relay events from ${req.peerSite}:`, error);
      res.status(500).json({ message: 'Failed to process events' });
    }
  });

  // Attachment download for a peer's file proxy. Only files inside uploads/ are served.
  // ?site=X&ttl=N: the file lives on site X; fetch it one hop further.
  router.get('/files', async (req: FederatedRequest, res) => {
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    if (!requested.startsWith('/uploads/') || requested.includes('..')) return res.status(400).json({ message: 'Invalid path' });

    const site = typeof req.query.site === 'string' ? req.query.site : undefined;
    if (site && site !== federation.siteCode) {
      const ttl = Number(req.query.ttl);
      if (!SITE_CODE_PATTERN.test(site) || !Number.isInteger(ttl)) return res.status(400).json({ message: 'Invalid relay' });
      if (ttl <= 1) return res.status(508).json({ message: 'Hop limit reached' });
      const { via } = federation.reachability(site);
      if (!federation.isReachable(site) || (via ?? site) === req.peerSite) {
        return res.status(503).json({ message: `Site ${site} is not reachable` });
      }
      try {
        const upstream = await federation.fetchRemoteFile(site, requested, ttl - 1);
        pipeFile(upstream, res);
      } catch (error) {
        res.status(502).json({ message: `Failed to fetch file from ${site}: ${(error as Error).message}` });
      }
      return;
    }

    const filePath = path.resolve(UPLOADS_DIR, requested.slice('/uploads/'.length));
    if (!filePath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(filePath)) {
      return res.status(404).json({ message: 'Not found' });
    }
    res.sendFile(filePath);
  });

  return router;
}

/** Stream a file fetched from another site to the client (or to the previous hop). */
function pipeFile(upstream: globalThis.Response, res: Response): void {
  for (const header of ['content-type', 'content-length', 'last-modified']) {
    const value = upstream.headers.get(header);
    if (value) res.setHeader(header, value);
  }
  if (!upstream.body) {
    res.end();
    return;
  }
  Readable.fromWeb(upstream.body as any).pipe(res);
}

function sendPairingError(res: Response, error: unknown, context: string): void {
  if (error instanceof PairingError) {
    res.status(error.status).json({ reason: error.reason, message: error.message });
    return;
  }
  console.error(`[Federation] ${context}:`, error);
  res.status(500).json({ reason: 'error', message: 'Terjadi kesalahan di server.' });
}

/**
 * Pairing endpoints, mounted at /federation/v1/pair before the signed peer API: the site asking
 * to pair has no shared secret yet. They only answer with the one-time code (see pairing.ts).
 */
export function createPairingRoutes(pairing: PairingService): Router {
  const router = Router();

  router.get('/info', (_req, res) => {
    try {
      res.json(pairing.info());
    } catch (error) {
      sendPairingError(res, error, 'Pairing info failed');
    }
  });

  router.post('/', async (req, res) => {
    try {
      res.json(await pairing.accept(req.body, req.ip ?? req.socket.remoteAddress ?? 'unknown'));
    } catch (error) {
      sendPairingError(res, error, 'Pairing request failed');
    }
  });

  // Another site asks to connect: this site's admins are notified and decide
  router.post('/request', (req, res) => {
    try {
      res.status(202).json(pairing.receiveRequest(req.body, req.ip ?? req.socket.remoteAddress ?? 'unknown'));
    } catch (error) {
      sendPairingError(res, error, 'Request to connect failed');
    }
  });

  // Where that request stands (the requesting site checks it while its admin waits)
  router.get('/request/:id', (req, res) => {
    try {
      res.json(pairing.requestStatus(String(req.params.id)));
    } catch (error) {
      sendPairingError(res, error, 'Request status failed');
    }
  });

  return router;
}

/** Admin page "Federasi": this site, its peers, pairing codes, pairing and unpairing. */
export function createFederationAdminRoutes(
  federation: FederationService,
  pairing: PairingService,
  isAdmin: (req: Request, res: Response, next: NextFunction) => unknown,
): Router {
  const router = Router();
  const adminId = (req: Request) => (req as any).session?.user?.id ?? null;

  // Requests to connect, both ways. Sent ones are refreshed from the other site first.
  const requestsOverview = async () => {
    await pairing.refreshOutgoing();
    const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
    return {
      incoming: pairing.listIncoming().map((r) => ({
        id: r.id,
        siteCode: r.siteCode,
        siteName: r.siteName,
        publicUrl: r.publicUrl,
        registryMatch: r.registryMatch,
        status: r.status,
        createdAt: iso(r.createdAt),
        expiresAt: iso(r.expiresAt),
        code: r.status === 'approved' ? r.code : null,
        codeExpiresAt: r.status === 'approved' ? iso(r.codeExpiresAt) : null,
        codeLocked: r.codeLocked,
      })),
      outgoing: pairing.listOutgoing().map((r) => ({
        id: r.id,
        siteCode: r.siteCode,
        siteName: r.siteName,
        baseUrl: r.baseUrl,
        status: r.status,
        createdAt: iso(r.createdAt),
        expiresAt: iso(r.expiresAt),
        lastError: r.lastError,
      })),
    };
  };

  router.get('/admin/federation', isAuthenticated, isAdmin, async (_req, res) => {
    try {
      const overview = await federation.getSitesOverview();
      res.json({
        ...overview,
        self: overview.self && { ...overview.self, publicUrl: federation.config.publicUrl },
        peers: overview.peers.map((peer) => ({
          ...peer,
          // relay = not paired with this site, reached through another site
          source: peer.linkStatus === null ? 'relay' : federation.isConfiguredPeer(peer.siteCode) ? 'config' : 'pairing',
        })),
        // Sites listed in the master IP registry (null when FEDERATION_REGISTRY_URL is not set);
        // the page matches them with `peers` by site code
        registry: federation.registryStatus,
        requests: await requestsOverview(),
      });
    } catch (error) {
      sendPairingError(res, error, 'Failed to load federation overview');
    }
  });

  // Read the master IP registry now instead of waiting for the next round
  router.post('/admin/federation/registry/sync', isAuthenticated, isAdmin, async (_req, res) => {
    if (!federation.registryStatus) {
      return res.status(400).json({ message: 'Master data IP belum diatur (FEDERATION_REGISTRY_URL).' });
    }
    res.json(await federation.syncRegistryNow());
  });

  // Test a site of the registry before connecting it: reachable, a VCOMM server, the right site code,
  // clock in sync. Only addresses listed in the registry can be tested (no probing of any address).
  router.post('/admin/federation/registry/:siteCode/test', isAuthenticated, isAdmin, async (req, res) => {
    const siteCode = String(req.params.siteCode || '').toUpperCase();
    const baseUrl = federation.registryAddressOf(siteCode);
    if (!baseUrl) {
      return res.status(404).json({ message: `Site ${siteCode} tidak ada di daftar master data IP.` });
    }
    try {
      res.json({ siteCode, baseUrl, ...(await pairing.probe(baseUrl, siteCode)) });
    } catch (error) {
      sendPairingError(res, error, 'Connection test failed');
    }
  });

  // Ask another site to connect: by its code in the master IP registry, or by address
  router.post('/admin/federation/requests', isAuthenticated, isAdmin, async (req, res) => {
    const { siteCode, baseUrl } = req.body ?? {};
    const listed = typeof siteCode === 'string' ? federation.registryAddressOf(siteCode.toUpperCase()) : undefined;
    const address = listed ?? (typeof baseUrl === 'string' ? baseUrl : undefined);
    if (!address) {
      return res.status(400).json({ reason: 'invalid_request', message: 'Pilih site dari daftar master data IP, atau isi alamat servernya.' });
    }
    try {
      const sent = await pairing.requestPairing(address, listed ? siteCode.toUpperCase() : null);
      res.status(201).json({ ...sent, createdAt: new Date(sent.createdAt).toISOString(), expiresAt: new Date(sent.expiresAt).toISOString() });
    } catch (error) {
      sendPairingError(res, error, 'Request to connect failed');
    }
  });

  router.delete('/admin/federation/requests/outgoing/:siteCode', isAuthenticated, isAdmin, (req, res) => {
    res.json({ cancelled: pairing.cancelOutgoing(String(req.params.siteCode).toUpperCase()) });
  });

  router.post('/admin/federation/requests/:id/approve', isAuthenticated, isAdmin, (req, res) => {
    try {
      res.json(pairing.approveRequest(String(req.params.id), adminId(req)));
    } catch (error) {
      sendPairingError(res, error, 'Approving the request failed');
    }
  });

  router.post('/admin/federation/requests/:id/decline', isAuthenticated, isAdmin, (req, res) => {
    try {
      pairing.declineRequest(String(req.params.id));
      res.json({ declined: true });
    } catch (error) {
      sendPairingError(res, error, 'Declining the request failed');
    }
  });

  // Badge on the admin menu: requests from other sites waiting for an answer
  router.get('/admin/federation/requests/pending-count', isAuthenticated, isAdmin, (_req, res) => {
    res.json({ incoming: federation.enabled ? pairing.pendingIncomingCount() : 0 });
  });

  router.post('/admin/federation/pairing-codes', isAuthenticated, isAdmin, (req, res) => {
    try {
      res.status(201).json(pairing.createCode(adminId(req)));
    } catch (error) {
      sendPairingError(res, error, 'Failed to create pairing code');
    }
  });

  router.post('/admin/federation/peers', isAuthenticated, isAdmin, async (req, res) => {
    const { baseUrl, code } = req.body ?? {};
    if (typeof baseUrl !== 'string' || typeof code !== 'string') {
      return res.status(400).json({ reason: 'invalid_request', message: 'Isi alamat server dan kode pairing.' });
    }
    try {
      res.status(201).json(await pairing.pairWith(baseUrl, code, adminId(req)));
    } catch (error) {
      sendPairingError(res, error, 'Pairing failed');
    }
  });

  router.delete('/admin/federation/peers/:siteCode', isAuthenticated, isAdmin, async (req, res) => {
    try {
      const result = await pairing.unpair(req.params.siteCode);
      if (!result.removed) return res.status(404).json({ reason: 'not_found', message: 'Site itu tidak terhubung dengan server ini.' });
      res.json(result);
    } catch (error) {
      sendPairingError(res, error, 'Unpairing failed');
    }
  });

  return router;
}

/** API for this site's own clients, mounted at /api/federation. */
export function createClientRoutes(federation: FederationService): Router {
  const router = Router();

  router.get('/sites', isAuthenticated, async (_req, res) => {
    try {
      res.json(await federation.getSitesOverview());
    } catch (error) {
      console.error('[Federation] Failed to list sites:', error);
      res.status(500).json({ message: 'Failed to list sites' });
    }
  });

  // Attachments of messages written on another site: /api/federation/files/<SITE>/uploads/<file>
  router.get(/^\/files\/([A-Z0-9_-]{1,32})(\/uploads\/[^?#]+)$/, isAuthenticated, async (req, res) => {
    const site = req.params[0];
    const uploadPath = req.params[1];
    if (!federation.enabled || site === federation.siteCode || uploadPath.includes('..')) {
      return res.status(404).json({ message: 'Not found' });
    }
    if (!federation.isReachable(site)) {
      return res.status(503).json({ message: `Site ${site} is not connected` });
    }

    try {
      const upstream = await federation.fetchRemoteFile(site, uploadPath);
      res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
      pipeFile(upstream, res);
    } catch (error) {
      console.warn(`[Federation] File proxy ${site}${uploadPath} failed: ${(error as Error).message}`);
      res.status(502).json({ message: 'Failed to fetch file from origin site' });
    }
  });

  return router;
}
