import { Router } from 'express';
import { WebRTCController } from '../controllers/webrtc.controller';
import { validateOffer, validateAnswer, validateIceCandidate } from '../validators/webrtc.validator';
import { isAuthenticated } from '../auth';
import { iceServersFor } from '../services/turn-credentials';

export function createWebRTCRoutes(webrtcController: WebRTCController): Router {
  const router = Router();

  // These relay signaling to arbitrary target users, so they MUST be authenticated — otherwise
  // anyone on the network can POST an offer/answer/ICE at any user and break their call. The only
  // in-repo caller is the web client's HTTP fallback, which runs with a session cookie.
  router.post('/webrtc/offer', isAuthenticated, validateOffer, webrtcController.sendOffer);
  router.post('/webrtc/answer', isAuthenticated, validateAnswer, webrtcController.sendAnswer);
  router.post('/webrtc/ice-candidate', isAuthenticated, validateIceCandidate, webrtcController.sendIceCandidate);

  // STUN/TURN of this site's coturn, with a short-lived TURN credential for this user
  router.get('/webrtc/ice-servers', isAuthenticated, (req, res) => {
    const userId = (req as any).session?.user?.id;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    res.setHeader('Cache-Control', 'no-store');
    res.json(iceServersFor(req.hostname, userId));
  });

  return router;
}
