/**
 * WebRTC Configuration
 * Shared configuration for all WebRTC connections in the Web Client
 */

// Configurable TURN server defaults
// These should match the values in the turnserver.conf file
const TURN_USERNAME = 'test';
const TURN_CREDENTIAL = 'test123';

/**
 * Returns the standard ICE server configuration, including public STUN servers
 * and the local TURN server for cross-network (NAT traversal) capabilities.
 */
export const getIceServerConfig = (): RTCConfiguration => {
  // Use the current server host dynamically (sites have no public internet, fallback to chat.id)
  let host = 'chat.id';
  if (typeof window !== 'undefined' && window.location.hostname && window.location.hostname !== 'localhost') {
    host = window.location.hostname;
  }

  const turnServer = `${host}:3478`;

  return {
    iceServers: [
      // Local site STUN server
      { urls: `stun:${turnServer}` },
      // TURN server (local network cross-routing)
      { urls: `turn:${turnServer}`, username: TURN_USERNAME, credential: TURN_CREDENTIAL },
      { urls: `turn:${turnServer}?transport=udp`, username: TURN_USERNAME, credential: TURN_CREDENTIAL },
      { urls: `turn:${turnServer}?transport=tcp`, username: TURN_USERNAME, credential: TURN_CREDENTIAL },
    ],
    iceTransportPolicy: 'all',
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require'
  };
};
