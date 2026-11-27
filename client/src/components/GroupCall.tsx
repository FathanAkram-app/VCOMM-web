import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Button } from '@/components/ui/button';
import { Mic, MicOff, PhoneOff, Users, Radio, Shield, Zap, Headphones, Speaker, Volume2 } from 'lucide-react';
import { useCall } from '@/hooks/useCall';
import { useLocation } from 'wouter';
import { useQuery } from '@tanstack/react-query';
import { getIceServerConfig } from '../lib/webrtcConfig';
import { acquireCallMedia, releaseCallMedia } from '../lib/callMedia';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { audioManager, setPreferredAudioOutput, isEarphoneConnected, getCurrentAudioOutput } from '@/utils/audioManager';

interface GroupCallProps {
  groupId: number;
  groupName: string;
  callType?: 'audio' | 'video';
}

/**
 * GroupCall - Sistem group audio call yang menggunakan proven logic dari GroupVideoCallSimple
 * 
 * Pendekatan yang telah terbukti:
 * 1. Audio aktif dari awal dengan retry mechanisms
 * 2. Stream management yang clean dan reliable  
 * 3. Error handling yang robust
 * 4. State management yang clear
 * 5. Proper cleanup dan connection management
 */
export default function GroupCall({ groupId, groupName, callType = 'audio' }: GroupCallProps) {
  const { activeCall, hangupCall, toggleCallAudio, ws } = useCall();
  const [, setLocation] = useLocation();
  
  // Get current user ID for filtering
  const { data: currentUser } = useQuery<any>({
    queryKey: ['/api/auth/user'],
    retry: false,
  });
  
  // Local audio state
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [isAudioEnabled, setIsAudioEnabled] = useState(true);
  // The stream and mount state for cleanups, which only see the first render's state
  const localStreamRef = useRef<MediaStream | null>(null);
  const mountedRef = useRef(true);
  
  // Audio output management state
  const [currentAudioOutput, setCurrentAudioOutput] = useState<'earpiece' | 'speaker' | 'earphone'>('speaker');
  const [isEarphoneDetected, setIsEarphoneDetected] = useState(false);
  const [audioVolume, setAudioVolume] = useState(1.0);
  
  // Remote participants state dengan audio-only focus
  const [participants, setParticipants] = useState<Array<{
    userId: number;
    userName: string;
    stream: MediaStream | null;
    audioRef: React.RefObject<HTMLAudioElement>;
    audioEnabled: boolean;
  }>>([]);
  
  // Use useRef for persistent data to avoid setState timing issues
  const peerConnectionsRef = useRef(new Map<number, RTCPeerConnection>());
  const pendingICECandidatesRef = useRef(new Map<number, RTCIceCandidate[]>());
  const remoteStreamsRef = useRef(new Map<string, MediaStream>());
  
  // State untuk trigger re-renders
  const [remoteStreams, setRemoteStreams] = useState<Map<string, MediaStream>>(new Map());
  const [peerConnections, setPeerConnections] = useState<Map<number, RTCPeerConnection>>(new Map());
  const [pendingICECandidates, setPendingICECandidates] = useState<Map<number, RTCIceCandidate[]>>(new Map());
  
  // Track offer creation state to prevent duplicates
  const offerCreationStateRef = useRef(new Map<number, 'creating' | 'created' | 'idle'>());
  
  // Connection timeout tracking for auto-recovery
  const connectionTimeouts = useRef(new Map<number, NodeJS.Timeout>());
  
  // Reconnection state tracking to prevent loops
  const reconnectionState = useRef(new Map<number, { 
    isReconnecting: boolean, 
    lastAttempt: number, 
    attemptCount: number 
  }>());
  
  // Refresh tracking untuk prevent bidirectional refresh loops
  const refreshTracker = useRef(new Map<number, { 
    lastRefresh: number, 
    isRefreshing: boolean,
    refreshSource: 'manual' | 'bidirectional' | 'auto'
  }>());

  // Audio device detection pada mount
  useEffect(() => {
    const detectAudioDevices = async () => {
      const hasEarphones = isEarphoneConnected();
      const currentOutput = getCurrentAudioOutput() as 'earpiece' | 'speaker' | 'earphone';
      
      setIsEarphoneDetected(hasEarphones);
      setCurrentAudioOutput(hasEarphones ? 'earphone' : currentOutput);
      
      console.log('[GroupCall] 🎧 Audio device detection:', {
        hasEarphones,
        currentOutput: hasEarphones ? 'earphone' : currentOutput
      });
      
      // Set optimal output untuk device yang terdeteksi
      if (hasEarphones) {
        setPreferredAudioOutput('earphone');
      }
    };
    
    detectAudioDevices();
  }, []);


  // Function untuk switch audio output
  const switchAudioOutput = useCallback(() => {
    const newOutput = currentAudioOutput === 'speaker' ? 'earphone' : 'speaker';
    setCurrentAudioOutput(newOutput);
    setPreferredAudioOutput(newOutput);
    
    console.log(`[GroupCall] 🔊 Switched audio output to: ${newOutput}`);
    
    // Update volume untuk device yang berbeda
    if (newOutput === 'earphone') {
      setAudioVolume(0.9); // Higher volume for earphones
    } else {
      setAudioVolume(1.0); // Full volume for speakers
    }
  }, [currentAudioOutput]);

  // Function untuk increase volume
  const increaseVolume = useCallback(() => {
    const newVolume = Math.min(1.0, audioVolume + 0.2);
    setAudioVolume(newVolume);
    
    // Apply ke semua audio elements
    participants.forEach(participant => {
      if (participant.audioRef.current) {
        participant.audioRef.current.volume = newVolume;
      }
    });
    
    console.log(`[GroupCall] 🔊 Volume increased to: ${newVolume}`);
  }, [audioVolume, participants]);

  // 🎯 EXACT SAME AUDIO LOGIC AS WORKING AUDIOCALL - No custom functions
  const attachAudioStreamExact = (audioElement: HTMLAudioElement, stream: MediaStream, label: string) => {
    console.log(`[GroupCall] ✅ Setting ${label} stream to audio element - EXACT SAME AS AUDIOCALL`);
    console.log(`[GroupCall] ${label} stream details:`, {
      id: stream.id,
      active: stream.active,
      audioTracks: stream.getAudioTracks().length
    });
    
    // Log track details - EXACT SAME AS AUDIOCALL
    stream.getTracks().forEach((track, index) => {
      console.log(`[GroupCall] ${label} Track ${index}:`, {
        kind: track.kind,
        enabled: track.enabled,
        muted: track.muted,
        readyState: track.readyState,
        id: track.id
      });
    });
    
    // EXACT SAME AS WORKING AUDIOCALL - Direct assignment
    audioElement.srcObject = stream;
    
    // EXACT SAME AS WORKING AUDIOCALL - Enable autoplay and set volume
    audioElement.autoplay = true;
    audioElement.muted = false; // Don't mute - we want audio!
    audioElement.volume = 1.0;
    
    // EXACT SAME AS WORKING AUDIOCALL - Attempt to play the audio
    audioElement.play().then(() => {
      console.log(`[GroupCall] ✅ ${label} audio playing successfully`);
    }).catch(error => {
      console.error(`[GroupCall] ❌ ${label} audio play failed:`, error);
      // EXACT SAME AS WORKING AUDIOCALL - Try muted autoplay as fallback
      audioElement.muted = true;
      audioElement.play().then(() => {
        console.log(`[GroupCall] ✅ ${label} audio playing (muted fallback)`);
        // EXACT SAME AS WORKING AUDIOCALL - Unmute after starting
        setTimeout(() => {
          audioElement.muted = false;
          console.log(`[GroupCall] 🔊 Unmuted ${label} audio after autoplay`);
        }, 100);
      }).catch(err => {
        console.error(`[GroupCall] ❌ Even muted autoplay failed for ${label}:`, err);
      });
    });
  };

  /** The call is over for this screen: every peer connection closed, microphone off. */
  const releaseCallResources = () => {
    peerConnectionsRef.current.forEach((pc) => {
      try { pc.close(); } catch { /* already closed */ }
    });
    peerConnectionsRef.current.clear();
    releaseCallMedia(localStreamRef.current);
    localStreamRef.current = null;
    connectionTimeouts.current.forEach(timeout => clearTimeout(timeout));
    connectionTimeouts.current.clear();
  };

  // Media initialization function untuk audio-only calls
  const initializeMediaStream = async () => {
    try {
      console.log('[GroupCall] Initializing media with audio-only from start...');
      
      // Detect mobile device
      const isMobile = /Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
      console.log(`[GroupCall] Initializing media for ${isMobile ? 'mobile' : 'desktop'} device`);
      
      const constraints = {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          // Mobile-optimized audio settings
          sampleRate: isMobile ? 16000 : 48000,
          channelCount: 1,
          latency: isMobile ? 0.02 : 0.01
        },
        video: false // Audio-only untuk group calls
      };

      const stream = await acquireCallMedia(constraints);
      // The screen closed (call ended) while the browser was still opening the microphone
      if (!mountedRef.current) {
        releaseCallMedia(stream);
        return stream;
      }
      releaseCallMedia(localStreamRef.current);
      localStreamRef.current = stream;

      console.log('[GroupCall] ✅ Got media stream:', {
        id: stream.id,
        active: stream.active,
        audioTracks: stream.getAudioTracks().length
      });

      // Ensure audio track is enabled
      const audioTrack = stream.getAudioTracks()[0];
      if (audioTrack) {
        audioTrack.enabled = true;
        setIsAudioEnabled(true);
        console.log('[GroupCall] ✅ Audio enabled from start');
      }

      setLocalStream(stream);
      setStreamInitialized(true);
      console.log('[GroupCall] 📊 Media stream set in state and marked as initialized');
      return stream;

    } catch (error) {
      console.error('[GroupCall] ❌ Failed to get media:', error);
      alert('Gagal mengakses mikrofon untuk panggilan grup. Pastikan izin sudah diberikan.');
      throw error;
    }
  };

  // Initialize local media stream saat component mount dengan enhanced stability
  useEffect(() => {
    mountedRef.current = true;
    let retryCount = 0;

    const initWithRetry = async () => {
      while (mountedRef.current && retryCount < 3) {
        try {
          await initializeMediaStream();
          break; // Success
        } catch (error) {
          retryCount++;
          console.warn(`[GroupCall] ⚠️ Media initialization attempt ${retryCount} failed:`, error);

          if (retryCount < 3) {
            await new Promise(resolve => setTimeout(resolve, 1000 * retryCount)); // Exponential backoff
          } else {
            console.error('[GroupCall] ❌ Media initialization failed after 3 attempts');
          }
        }
      }
    };

    initWithRetry();

    // Call ended (by the server or a hang-up): close the connections and the microphone now
    const handleCallEnded = () => releaseCallResources();
    window.addEventListener('group-call-ended', handleCallEnded);

    // Cleanup saat component unmount
    return () => {
      mountedRef.current = false;
      window.removeEventListener('group-call-ended', handleCallEnded);
      releaseCallResources();
      console.log('[GroupCall] 🧹 Local stream and peer connections cleaned up');

      // Clear reconnection state
      reconnectionState.current.clear();
      
      // Clear refresh tracking
      refreshTracker.current.clear();
      
      console.log('[GroupCall] 🧹 Connection timeouts, reconnection state, and refresh tracking cleaned up');
    };
  }, []);

  // Enhanced stream state tracking untuk better timing
  const [streamInitialized, setStreamInitialized] = useState(false);
  
  useEffect(() => {
    if (localStream && localStream.active) {
      setStreamInitialized(true);
      console.log('[GroupCall] 📊 Stream initialized and ready for WebRTC');
    }
  }, [localStream]);

  // Get current user ID for filtering (removed - using from useCall now)

  // 🎯 PARTICIPANT NAME CACHE: In-memory cache to prevent repeated fetches
  const participantNameCache = useRef<Map<number, string>>(new Map());
  
  // 🎯 ROBUST NAME RESOLUTION: React Query-based with caching and retry
  const fetchUserName = useCallback(async (userId: number): Promise<string> => {
    // Check cache first
    const cached = participantNameCache.current.get(userId);
    if (cached && !cached.startsWith('User ')) {
      console.log(`[GroupCall] 🎯 CACHE HIT: Using cached name for ${userId}: ${cached}`);
      return cached;
    }
    
    try {
      console.log(`[GroupCall] 🎯 FETCH NAME: Getting real name for user ${userId}`);
      const response = await fetch(`/api/users/${userId}`);
      if (response.ok) {
        const userData = await response.json();
        // Priority: callsign first, then fullName, then fallback to CALLSIGN-ID
        const realName = userData.callsign || userData.fullName || `CALLSIGN-${userId}`;

        // Cache successful result
        participantNameCache.current.set(userId, realName);
        console.log(`[GroupCall] 🎯 FETCH SUCCESS: ${userId} = ${realName}`);
        return realName;
      } else {
        console.log(`[GroupCall] 🎯 FETCH FAILED: API failed for user ${userId}, status: ${response.status}`);
        const fallback = `CALLSIGN-${userId}`;
        // Don't cache failures to allow retry later
        return fallback;
      }
    } catch (error) {
      console.error(`[GroupCall] 🎯 FETCH ERROR: Network error for user ${userId}:`, error);
      const fallback = `CALLSIGN-${userId}`;
      // Don't cache network errors to allow retry later
      return fallback;
    }
  }, []);

  // 🎯 ENHANCED NAME RESOLUTION: Process participants with smart caching
  const enhanceParticipantNames = useCallback(async (participants: any[]): Promise<any[]> => {
    console.log(`[GroupCall] 🎯 ENHANCE: Processing ${participants.length} participants for name resolution`);
    
    // Identify participants that need name resolution
    const participantsNeedingNames = participants.filter(p => {
      const currentName = p.userName;
      const isGenericOrMissing = !currentName || currentName.startsWith('User ') || currentName.startsWith('CALLSIGN-');
      const hasCachedName = participantNameCache.current.has(p.userId);

      console.log(`[GroupCall] 🎯 ENHANCE: User ${p.userId} - current: "${currentName}", generic: ${isGenericOrMissing}, cached: ${hasCachedName}`);

      return isGenericOrMissing && !hasCachedName;
    });
    
    console.log(`[GroupCall] 🎯 ENHANCE: ${participantsNeedingNames.length} participants need name fetching`);
    
    // Batch fetch names for participants that need them (but limit concurrent requests)
    if (participantsNeedingNames.length > 0) {
      const batchSize = 3; // Limit concurrent API calls
      for (let i = 0; i < participantsNeedingNames.length; i += batchSize) {
        const batch = participantsNeedingNames.slice(i, i + batchSize);
        await Promise.all(batch.map(p => fetchUserName(p.userId)));
      }
    }
    
    // Apply names from cache or existing data
    const enhancedParticipants = participants.map(p => {
      const cachedName = participantNameCache.current.get(p.userId);
      const currentName = p.userName;

      // Priority: Cached real name > Current name (if not generic) > Fallback
      let finalName = currentName;

      if (cachedName && !cachedName.startsWith('User ') && !cachedName.startsWith('CALLSIGN-')) {
        finalName = cachedName;
      } else if (!currentName || currentName.startsWith('User ') || currentName.startsWith('CALLSIGN-')) {
        finalName = cachedName || `CALLSIGN-${p.userId}`;
      }

      console.log(`[GroupCall] 🎯 ENHANCE: User ${p.userId} final name: "${finalName}"`);

      return {
        ...p,
        userName: finalName
      };
    });
    
    return enhancedParticipants;
  }, [fetchUserName]);

  // 🎯 AUTHORITATIVE PARTICIPANT MANAGEMENT: Single source of truth (activeCall.participants + remoteStreams)
  const updateParticipantsFromState = useCallback(async () => {
    if (!activeCall?.participants || !currentUser) {
      console.log(`[GroupCall] 🎯 AUTHORITATIVE: Missing activeCall or currentUser`);
      setParticipants([]);
      return;
    }
    
    console.log(`[GroupCall] 🎯 AUTHORITATIVE: Updating from state - activeCall has ${activeCall.participants.length} total participants`);
    
    // 🎯 SINGLE SOURCE OF TRUTH: Always use activeCall.participants as authoritative source
    const rawParticipants = activeCall.participants || [];
    
    // 🎯 ALWAYS filter out current user for consistency
    const remoteParticipants = rawParticipants.filter(p => {
      const participantId = p.userId;
      return participantId !== currentUser.id;
    });
    
    console.log(`[GroupCall] 🎯 AUTHORITATIVE: Raw: ${rawParticipants.length}, Remote: ${remoteParticipants.length}, Current user: ${currentUser.id}`);
    
    if (!remoteParticipants.length) {
      console.log(`[GroupCall] 🎯 AUTHORITATIVE: No remote participants`);
      setParticipants([]);
      return;
    }
    
    // 🎯 DEDUPLICATION: Remove duplicates by userId
    const uniqueParticipants = remoteParticipants.filter((p, index, arr) => {
      const participantId = p.userId;
      return arr.findIndex(other => other.userId === participantId) === index;
    });
    
    // 🎯 ENHANCE NAMES: Ensure all participants have real names
    const enhancedParticipants = await enhanceParticipantNames(uniqueParticipants);
    
    const finalParticipants = enhancedParticipants.map((p: any) => {
      const participantId = p.userId;
      const participantName = p.userName;
      
      // Check for existing streams
      const streamKey = `user_${participantId}`;
      const userStream = remoteStreams.get(streamKey) || null;
      const audioEnabled = !!userStream;
      
      console.log(`[GroupCall] 🎯 AUTHORITATIVE: Processing ${participantName} (${participantId}):`, {
        hasStream: !!userStream,
        audioEnabled
      });
      
      return {
        userId: participantId,
        userName: participantName,
        stream: userStream,
        audioRef: React.createRef<HTMLAudioElement>(),
        audioEnabled
      };
    });
    
    // 🎯 CONSISTENT ORDERING: Always sort by userId
    finalParticipants.sort((a, b) => a.userId - b.userId);
    
    console.log(`[GroupCall] 🎯 AUTHORITATIVE: Final participant list:`, {
      count: finalParticipants.length,
      participants: finalParticipants.map(p => `${p.userName}(${p.userId})`),
      currentUser: currentUser.id
    });
    
    setParticipants(finalParticipants);
  }, [activeCall?.participants, currentUser, remoteStreams, enhanceParticipantNames]);

  // Event listener - ONLY triggers state refresh (no direct participant updates)
  useEffect(() => {
    const handleParticipantDataUpdate = (event: CustomEvent) => {
      console.log('[GroupCall] 🔥 Event trigger received - triggering state refresh:', event.detail);
      // 🎯 EVENTS ONLY TRIGGER REFRESH: No direct state updates from events
      updateParticipantsFromState();
    };
    
    window.addEventListener('participant-data-updated', handleParticipantDataUpdate as EventListener);
    
    return () => {
      window.removeEventListener('participant-data-updated', handleParticipantDataUpdate as EventListener);
    };
  }, [updateParticipantsFromState]);

  // Main state-based participant updates - SINGLE AUTHORITATIVE SOURCE
  useEffect(() => {
    if (activeCall?.participants && currentUser) {
      console.log('[GroupCall] 🔥 State change detected - updating participants from authoritative source:', {
        totalInCall: activeCall.participants.length,
        currentUser: currentUser.id,
        remoteStreamCount: remoteStreams.size
      });
      updateParticipantsFromState();
    }
  }, [activeCall?.participants, currentUser, remoteStreams, updateParticipantsFromState]);

  // WebRTC connection utilities
  const getOrCreatePeerConnection = useCallback((userId: number): RTCPeerConnection => {
    let pc = peerConnectionsRef.current.get(userId);
    
    if (!pc || pc.connectionState === 'closed' || pc.connectionState === 'failed') {
      console.log(`[GroupCall] Creating new peer connection for user ${userId}`);
      
      pc = new RTCPeerConnection({
        ...getIceServerConfig(),
        iceCandidatePoolSize: 10
      });

      // 🎯 TRANSCEIVER FIX: Add audio + video transceivers for consistent SDP structure with mobile
      console.log(`[GroupCall] 🔧 TRANSCEIVER FIX: Adding audio+video transceivers for user ${userId}`);
      const audioTransceiver = pc.addTransceiver('audio', {
        direction: localStream ? 'sendrecv' : 'recvonly'
      });
      pc.addTransceiver('video', { direction: 'recvonly' });
      
      console.log(`[GroupCall] 🔧 TRANSCEIVER FIX: Audio transceiver created:`, {
        userId,
        direction: audioTransceiver.direction,
        hasLocalStream: !!localStream,
        transceiverMid: audioTransceiver.mid
      });

      // 🎯 LOCAL TRACK FIX: Use replaceTrack on pre-created transceiver — avoids duplicate m-lines
      if (localStream && localStream.getAudioTracks().length > 0) {
        const audioTrack = localStream.getAudioTracks()[0];
        try {
          audioTransceiver.sender.replaceTrack(audioTrack).then((val)=>{
            audioTransceiver.direction = 'sendrecv';
            console.log(`[GroupCall] 🔧 LOCAL TRACK FIX: Replaced audio track via transceiver for user ${userId}:`, {
              trackId: audioTrack.id,
              trackEnabled: audioTrack.enabled,
              direction: audioTransceiver.direction
            });
          });
          
        } catch (error) {
          console.error(`[GroupCall] ❌ Failed to replace audio track for user ${userId}:`, error);
        }
      }

      // 🎯 INSTRUMENTATION: Log transceivers/senders/receivers after setup
      console.log(`[GroupCall] 🔍 INSTRUMENTATION: Peer connection setup complete for user ${userId}:`, {
        transceivers: pc.getTransceivers().map(t => ({
          mid: t.mid,
          direction: t.direction,
          receiver: !!t.receiver,
          sender: !!t.sender,
          hasTrack: !!t.receiver?.track
        })),
        senders: pc.getSenders().map(s => ({
          track: s.track?.kind,
          trackEnabled: s.track?.enabled
        })),
        receivers: pc.getReceivers().map(r => ({
          track: r.track?.kind,
          trackEnabled: r.track?.enabled
        }))
      });

      // 🎯 INSTRUMENTATION: Log negotiation needed events  
      pc.onnegotiationneeded = () => {
        console.log(`[GroupCall] 🔍 INSTRUMENTATION: Negotiation needed for user ${userId}`);
      };

      // Set up event handlers
      pc.onicecandidate = (event) => {
        if (event.candidate && ws && ws.readyState === WebSocket.OPEN) {
          console.log(`[GroupCall] Sending ICE candidate to user ${userId}`);
          ws.send(JSON.stringify({
            type: 'group_webrtc_ice_candidate',
            payload: {
              candidate: event.candidate,
              targetUserId: userId,
              fromUserId: currentUser?.id,
              callId: activeCall?.callId
            }
          }));
        }
      };

      pc.ontrack = (event) => {
        console.log(`[GroupCall] 🎥 RECEIVED REMOTE TRACK from user ${userId}:`, event.track.kind);
        console.log('[GroupCall] 🎥 Event streams:', event.streams);
        
        // 🎯 ROBUST FIX: Handle both cases - when event.streams exists and when it's empty
        let remoteStream = event.streams[0];
        const streamKey = `user_${userId}`;
        
        if (!remoteStream) {
          console.log(`[GroupCall] 🔧 ROBUST FIX: No stream in event, creating/reusing MediaStream for user ${userId}`);
          // Create or reuse existing MediaStream for this user
          remoteStream = remoteStreamsRef.current.get(streamKey) || new MediaStream();
          
          // Add the track to the stream
          remoteStream.addTrack(event.track);
          console.log(`[GroupCall] 🔧 ROBUST FIX: Added track to synthesized stream for user ${userId}:`, {
            trackKind: event.track.kind,
            streamId: remoteStream.id,
            trackCount: remoteStream.getTracks().length
          });
        }
        
        console.log(`[GroupCall] 📦 STORING REMOTE STREAM for user ${userId}:`, {
          streamId: remoteStream.id,
          active: remoteStream.active,
          audioTracks: remoteStream.getAudioTracks().length,
          videoTracks: remoteStream.getVideoTracks().length,
          totalTracks: remoteStream.getTracks().length
        });
        
        // Update remote streams both in ref and state
        remoteStreamsRef.current.set(streamKey, remoteStream);
        setRemoteStreams(prev => {
          const newMap = new Map(prev);
          newMap.set(streamKey, remoteStream);
          console.log('[GroupCall] 📦 Updated remoteStreams map, total streams:', newMap.size);
          return newMap;
        });
        
        // Force re-render dengan delay untuk memastikan state sudah update
        setTimeout(() => {
          setParticipants(prevParticipants => {
            console.log(`[GroupCall] 🔄 FORCE RE-RENDER participants for user ${userId}`);
            return [...prevParticipants];
          });
        }, 100);
      };

      pc.onconnectionstatechange = () => {
        const currentPc = peerConnectionsRef.current.get(userId);
        if (!currentPc) return;
        
        console.log(`[GroupCall] Connection state changed for user ${userId}:`, currentPc.connectionState);
        
        if (currentPc.connectionState === 'connected') {
          console.log(`[GroupCall] ✅ Successfully connected to user ${userId}`);
        } else if (currentPc.connectionState === 'failed' || currentPc.connectionState === 'disconnected') {
          console.log(`[GroupCall] ❌ Connection failed/disconnected for user ${userId}`);
          // Auto-recovery logic could go here
        }
      };

      peerConnectionsRef.current.set(userId, pc);
      setPeerConnections(new Map(peerConnectionsRef.current));
      
      // 🎯 INSTRUMENTATION: Start periodic getStats monitoring
      const statsInterval = setInterval(async () => {
        try {
          // Get current peer connection (may have changed since interval creation)
          const currentPc = peerConnectionsRef.current.get(userId);
          if (!currentPc || currentPc.connectionState === 'closed') {
            return;
          }
          
          const stats = await currentPc.getStats();
          let hasRemoteAudio = false;
          let bytesReceived = 0;
          
          stats.forEach(report => {
            if (report.type === 'inbound-rtp' && report.kind === 'audio') {
              hasRemoteAudio = true;
              bytesReceived = report.bytesReceived || 0;
            }
          });
          
          if (hasRemoteAudio) {
            console.log(`[GroupCall] 🔍 STATS: User ${userId} audio reception:`, {
              bytesReceived,
              connectionState: currentPc.connectionState,
              iceConnectionState: currentPc.iceConnectionState
            });
          }
        } catch (error) {
          console.error(`[GroupCall] ❌ Stats error for user ${userId}:`, error);
        }
      }, 5000); // Check every 5 seconds
      
      // Store interval for cleanup (reuse connectionTimeouts map)
      if (!connectionTimeouts.current.has(userId)) {
        connectionTimeouts.current.set(userId, statsInterval);
      }
    }
    
    return pc;
  }, [currentUser, activeCall, ws]);

  // Process pending ICE candidates
  const processPendingICECandidates = async (userId: number, pc: RTCPeerConnection) => {
    const candidates = pendingICECandidatesRef.current.get(userId) || [];
    
    if (candidates.length > 0) {
      console.log(`[GroupCall] Processing ${candidates.length} pending ICE candidates for user ${userId}`);
      
      for (const candidate of candidates) {
        try {
          await pc.addIceCandidate(candidate);
          console.log(`[GroupCall] ✅ Added pending ICE candidate for user ${userId}`);
        } catch (error) {
          console.error(`[GroupCall] ❌ Failed to add pending ICE candidate for user ${userId}:`, error);
        }
      }
      
      pendingICECandidatesRef.current.delete(userId);
      setPendingICECandidates(new Map(pendingICECandidatesRef.current));
    }
  };

  // Add WebRTC event listeners for group calls
  useEffect(() => {
    const handleGroupWebRTCOffer = (event: CustomEvent) => {
      console.log('[GroupCall] Received group WebRTC offer:', event.detail);
      handleIncomingWebRTCOffer(event.detail);
    };

    const handleGroupWebRTCAnswer = (event: CustomEvent) => {
      console.log('[GroupCall] Received group WebRTC answer:', event.detail);
      handleIncomingWebRTCAnswer(event.detail);
    };

    const handleGroupWebRTCIceCandidate = (event: CustomEvent) => {
      console.log('[GroupCall] Received group WebRTC ICE candidate:', event.detail);
      handleIncomingICECandidate(event.detail);
    };

    const handleInitiateWebRTC = (event: CustomEvent) => {
      console.log('[GroupCall] Initiating WebRTC for group call:', event.detail);
      initiateWebRTCConnections(event.detail);
    };

    const handleGroupParticipantsUpdate = (event: CustomEvent) => {
      console.log('[GroupCall] Participants update received, triggerWebRTC:', event.detail.triggerWebRTC);
      if (event.detail.triggerWebRTC) {
        setTimeout(() => {
          initiateWebRTCConnections(event.detail);
        }, 1000);
      }
    };

    const handleParticipantRefresh = (event: CustomEvent) => {
      const data = event.detail;
      console.log(`[GroupCall] Received participant refresh request:`, data);
      
      if (data.targetUserId === currentUser?.id) {
        console.log(`[GroupCall] 🔄 Responding to refresh request from user ${data.fromUserId}`);
        refreshParticipantConnection(data.fromUserId, 'bidirectional');
      }
    };

    const handleForceWebRTCReconnect = (event: CustomEvent) => {
      const data = event.detail;
      console.log(`[GroupCall] 🔄 Force WebRTC reconnect triggered for new member:`, data);
      
      if (data.newMember && data.newMember !== currentUser?.id) {
        console.log(`[GroupCall] 🚀 Forcing WebRTC connection to new member ${data.newMember}`);
        
        setTimeout(() => {
          initiateWebRTCConnections(data);
        }, 200);
        
        setTimeout(() => {
          console.log(`[GroupCall] 🔄 Secondary WebRTC trigger for new member visibility`);
          initiateWebRTCConnections({
            ...data,
            forceInit: true,
            timestamp: Date.now()
          });
        }, 1000);
      }
    };

    window.addEventListener('group-webrtc-offer', handleGroupWebRTCOffer as EventListener);
    window.addEventListener('group-webrtc-answer', handleGroupWebRTCAnswer as EventListener);
    window.addEventListener('group-webrtc-ice-candidate', handleGroupWebRTCIceCandidate as EventListener);
    window.addEventListener('auto-initiate-webrtc', handleInitiateWebRTC as EventListener);
    window.addEventListener('group-participants-update', handleGroupParticipantsUpdate as EventListener);
    window.addEventListener('group-participant-refresh', handleParticipantRefresh as EventListener);
    window.addEventListener('force-webrtc-reconnect', handleForceWebRTCReconnect as EventListener);

    return () => {
      window.removeEventListener('group-webrtc-offer', handleGroupWebRTCOffer as EventListener);
      window.removeEventListener('group-webrtc-answer', handleGroupWebRTCAnswer as EventListener);
      window.removeEventListener('group-webrtc-ice-candidate', handleGroupWebRTCIceCandidate as EventListener);
      window.removeEventListener('auto-initiate-webrtc', handleInitiateWebRTC as EventListener);
      window.removeEventListener('group-participants-update', handleGroupParticipantsUpdate as EventListener);
      window.removeEventListener('group-participant-refresh', handleParticipantRefresh as EventListener);
      window.removeEventListener('force-webrtc-reconnect', handleForceWebRTCReconnect as EventListener);
    };
  }, [activeCall]);

  // WebRTC Handler Functions (Adapted from GroupVideoCallSimple)
  const handleIncomingWebRTCOffer = async (offerData: any) => {
    console.log('[GroupCall] 📥 PROCESSING WEBRTC OFFER from user:', offerData.fromUserId);
    
    if (!currentUser) {
      console.log('[GroupCall] ❌ No current user available');
      return;
    }

    const pc = getOrCreatePeerConnection(offerData.fromUserId);
    
    // 🎯 ROBUST STATE CHECK: Prevent SDP conflicts
    const signalingState = pc.signalingState;
    const connectionState = pc.connectionState;
    
    console.log(`[GroupCall] 🔍 Offer state check for user ${offerData.fromUserId}:`, {
      signaling: signalingState,
      connection: connectionState
    });
    
    // Reject if not in proper state for receiving offer
    // Glare handling: both sides sent an offer simultaneously
    if (signalingState === 'have-local-offer') {
      const isPolite = (currentUser.id < offerData.fromUserId);
      if (!isPolite) {
        console.log(`[GroupCall] ⏭️ Glare: impolite peer, ignoring offer from ${offerData.fromUserId}`);
        return;
      }
      console.log(`[GroupCall] 🔄 Glare: polite peer, rolling back local offer for ${offerData.fromUserId}`);
      await pc.setLocalDescription({ type: 'rollback' });
    } else if (signalingState !== 'stable') {
      console.log(`[GroupCall] ❌ Rejecting offer from user ${offerData.fromUserId}: PC in ${signalingState} state`);
      return;
    }
    
    // If connection failed, create fresh connection
    if (connectionState === 'failed' || connectionState === 'closed') {
      console.log(`[GroupCall] 🔄 Connection ${connectionState} for user ${offerData.fromUserId}, creating fresh connection`);
      
      // Close and recreate peer connection
      pc.close();
      peerConnectionsRef.current.delete(offerData.fromUserId);
      const freshPc = getOrCreatePeerConnection(offerData.fromUserId);
      
      // Retry with fresh connection
      setTimeout(() => handleIncomingWebRTCOffer(offerData), 500);
      return;
    }

    // Enhanced stream availability check
    let streamToUse = localStream;
    let streamWaitAttempts = 0;
    
    while (!streamToUse && streamWaitAttempts < 5) {
      streamWaitAttempts++;
      console.log(`[GroupCall] ⏳ Waiting for existing stream... (attempt ${streamWaitAttempts}/5)`);
      await new Promise(resolve => setTimeout(resolve, 100));
      streamToUse = localStream;
    }
    
    if (!streamToUse) {
      console.log('[GroupCall] ⚠️ Local stream not ready, initializing...');
      try {
        streamToUse = await initializeMediaStream();
        await new Promise(resolve => setTimeout(resolve, 300));
      } catch (error) {
        console.error('[GroupCall] ❌ Failed to initialize media for incoming offer:', error);
        return;
      }
    }

    const finalStream = localStream || streamToUse;
    if (!finalStream) {
      console.log('[GroupCall] ❌ Still no stream available after initialization');
      return;
    }

    try {
      // 🎯 SDP FIX: Ensure consistent track order BEFORE any SDP operations
      // 🎯 SDP SEQUENCE: Set remote description FIRST so offer m-lines define transceiver structure
      await pc.setRemoteDescription(new RTCSessionDescription(offerData.offer));
      
      // 🎯 TRACK ORDER: Add tracks AFTER setRemoteDescription — engine matches to existing transceivers
      if (finalStream) {
        const senders = pc.getSenders();
        console.log(`[GroupCall] 📊 Current senders after setRemote for user ${offerData.fromUserId}:`, senders.length);
        
        if (senders.filter(s => s.track).length === 0) {
          const audioTrack = finalStream.getAudioTracks()[0];
          const videoTrack = finalStream.getVideoTracks()[0];
          
          if (audioTrack) {
            pc.addTrack(audioTrack, finalStream);
            console.log(`[GroupCall] ✅ Added audio track for answer to user ${offerData.fromUserId}`);
          }
          if (videoTrack) {
            pc.addTrack(videoTrack, finalStream);
            console.log(`[GroupCall] ✅ Added video track for answer to user ${offerData.fromUserId}`);
          }
        }
      }
      console.log('[GroupCall] ✅ Set remote description for offer from user:', offerData.fromUserId);

      await processPendingICECandidates(offerData.fromUserId, pc);

      // 🎯 CONSISTENT ANSWER: Create answer with proper m-line order
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      console.log('[GroupCall] ✅ Created and set local answer for user:', offerData.fromUserId);

      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'group_webrtc_answer',
          payload: {
            answer: answer,
            targetUserId: offerData.fromUserId,
            fromUserId: currentUser.id,
            callId: activeCall?.callId
          }
        }));
        console.log('[GroupCall] ✅ Sent WebRTC answer to user:', offerData.fromUserId);
      }

    } catch (error) {
      console.error(`[GroupCall] ❌ Error handling incoming offer from user ${offerData.fromUserId}:`, error);
    }
  };

  const handleIncomingWebRTCAnswer = async (answerData: any) => {
    console.log('[GroupCall] 📥 PROCESSING WEBRTC ANSWER from user:', answerData.fromUserId);
    
    const pc = peerConnectionsRef.current.get(answerData.fromUserId);
    if (!pc) {
      console.log(`[GroupCall] ❌ No peer connection found for user ${answerData.fromUserId}`);
      return;
    }

    try {
      await pc.setRemoteDescription(new RTCSessionDescription(answerData.answer));
      console.log('[GroupCall] ✅ Set remote description for answer from user:', answerData.fromUserId);
      
      await processPendingICECandidates(answerData.fromUserId, pc);
      
    } catch (error) {
      console.error(`[GroupCall] ❌ Error handling incoming answer from user ${answerData.fromUserId}:`, error);
    }
  };

  const handleIncomingICECandidate = async (candidateData: any) => {
    console.log('[GroupCall] 📥 PROCESSING ICE CANDIDATE from user:', candidateData.fromUserId);
    
    const pc = peerConnectionsRef.current.get(candidateData.fromUserId);
    if (!pc || !pc.remoteDescription) {
      console.log(`[GroupCall] ⚠️ No PC or remoteDescription for user ${candidateData.fromUserId}, queueing ICE candidate`);
      const candidates = pendingICECandidatesRef.current.get(candidateData.fromUserId) || [];
      candidates.push(candidateData.candidate);
      pendingICECandidatesRef.current.set(candidateData.fromUserId, candidates);
      setPendingICECandidates(new Map(pendingICECandidatesRef.current));
      return;
    }

    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidateData.candidate));
      console.log('[GroupCall] ✅ Added ICE candidate for user:', candidateData.fromUserId);
    } catch (error) {
      console.error(`[GroupCall] ❌ Error adding ICE candidate for user ${candidateData.fromUserId}:`, error);
    }
  };

  const initiateWebRTCConnections = async (data: any) => {
    if (!activeCall?.participants || !currentUser || !streamInitialized) {
      console.log('[GroupCall] ❌ Cannot initiate WebRTC: missing requirements');
      return;
    }

    console.log('[GroupCall] 🚀 Initiating WebRTC connections for participants');
    
    // Filter participants to exclude current user
    const otherParticipants = activeCall.participants.filter(p => p.userId !== currentUser.id);
    
    for (const participant of otherParticipants) {
      const userId = participant.userId;
      
      // 🎯 ROBUST STATE CHECKS: Multiple protection layers
      const currentState = offerCreationStateRef.current.get(userId);
      const existingPc = peerConnectionsRef.current.get(userId);
      
      // Skip if already creating offer
      if (currentState === 'creating') {
        console.log(`[GroupCall] ⏭️ Skipping user ${userId}, offer already being created`);
        continue;
      }
      
      // 🎯 NEW: Check peer connection state to prevent SDP conflicts
      if (existingPc) {
        const signalingState = existingPc.signalingState;
        const connectionState = existingPc.connectionState;
        
        console.log(`[GroupCall] 🔍 User ${userId} PC state check:`, {
          signaling: signalingState,
          connection: connectionState
        });
        
        // Skip if peer connection is in incompatible state for new offer
        if (signalingState === 'have-remote-offer' || signalingState === 'have-local-offer') {
          console.log(`[GroupCall] ⏭️ Skipping user ${userId}, PC in ${signalingState} state`);
          continue;
        }
        
        // Skip if connection is currently establishing
        if (connectionState === 'connecting') {
          console.log(`[GroupCall] ⏭️ Skipping user ${userId}, connection still establishing`);
          continue;
        }
      }
      
      offerCreationStateRef.current.set(userId, 'creating');
      
      try {
        console.log(`[GroupCall] 🎯 Creating WebRTC connection for participant: ${participant.userName} (${userId})`);
        
        const pc = getOrCreatePeerConnection(userId);
        
        // 🎯 FINAL STATE CHECK: Ensure PC is ready for offer
        if (pc.signalingState !== 'stable' && pc.signalingState !== 'closed') {
          console.log(`[GroupCall] ⚠️ User ${userId} PC not in stable state: ${pc.signalingState}, skipping`);
          offerCreationStateRef.current.set(userId, 'idle');
          continue;
        }
        
        // Add local stream tracks
        if (localStream && pc.getSenders().length === 0) {
          localStream.getTracks().forEach(track => {
            pc.addTrack(track, localStream);
            console.log(`[GroupCall] ✅ Added local ${track.kind} track for user ${userId}`);
          });
        }

        // Create and send offer — explicit constraints ensure video m-line is always included
        const offer = await pc.createOffer({
          offerToReceiveAudio: true,
          offerToReceiveVideo: true,
        });
        await pc.setLocalDescription(offer);
        
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({
            type: 'group_webrtc_offer',
            payload: {
              offer: offer,
              targetUserId: userId,
              fromUserId: currentUser.id,
              callId: activeCall.callId
            }
          }));
          console.log(`[GroupCall] ✅ Sent WebRTC offer to user ${userId}`);
        }
        
        offerCreationStateRef.current.set(userId, 'created');
        
      } catch (error) {
        console.error(`[GroupCall] ❌ Failed to create WebRTC connection for user ${userId}:`, error);
        offerCreationStateRef.current.set(userId, 'idle');
      }
      
      // Small delay between offers to prevent overwhelming
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  };

  const refreshParticipantConnection = async (userId: number, source: 'manual' | 'bidirectional' | 'auto' = 'manual') => {
    const now = Date.now();
    const tracker = refreshTracker.current.get(userId);
    
    // Anti-loop protection
    if (tracker && (now - tracker.lastRefresh < 2000)) {
      console.log(`[GroupCall] ⏭️ Skipping refresh for user ${userId}, too recent (${now - tracker.lastRefresh}ms ago)`);
      return;
    }
    
    // Set refresh tracking
    refreshTracker.current.set(userId, {
      lastRefresh: now,
      isRefreshing: true,
      refreshSource: source
    });
    
    console.log(`[GroupCall] 🔄 Refreshing connection for user ${userId} (source: ${source})`);
    
    try {
      // Close existing connection
      const existingPc = peerConnectionsRef.current.get(userId);
      if (existingPc) {
        existingPc.close();
        peerConnectionsRef.current.delete(userId);
      }
      
      // Create new connection and initiate offer
      const pc = getOrCreatePeerConnection(userId);
      
      if (localStream) {
        localStream.getTracks().forEach(track => {
          pc.addTrack(track, localStream);
        });
      }
      
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'group_webrtc_offer',
          payload: {
            offer: offer,
            targetUserId: userId,
            fromUserId: currentUser?.id,
            callId: activeCall?.callId,
            isRefresh: true
          }
        }));
      }
      
      console.log(`[GroupCall] ✅ Connection refreshed for user ${userId}`);
      
    } catch (error) {
      console.error(`[GroupCall] ❌ Failed to refresh connection for user ${userId}:`, error);
    } finally {
      // Clear refresh tracking after a delay
      setTimeout(() => {
        const currentTracker = refreshTracker.current.get(userId);
        if (currentTracker && currentTracker.lastRefresh === now) {
          refreshTracker.current.set(userId, {
            ...currentTracker,
            isRefreshing: false
          });
        }
      }, 3000);
    }
  };

  // 🎯 FIXED: Use EXACT AudioCall pattern via attachAudioStreamExact function
  useEffect(() => {
    console.log(`[GroupCall] 🎯 Audio attachment useEffect triggered - participants count: ${participants.length}`);
    
    participants.forEach((participant) => {
      if (participant.stream && participant.audioRef.current) {
        console.log(`[GroupCall] 🎯 CALLING attachAudioStreamExact for ${participant.userName} (UserID: ${participant.userId})`);
        
        // 🎯 USE THE EXACT AUDIOCALL PATTERN VIA OUR FUNCTION
        attachAudioStreamExact(
          participant.audioRef.current, 
          participant.stream, 
          `${participant.userName}(${participant.userId})`
        );
      } else {
        console.log(`[GroupCall] ⏳ Waiting for ${participant.userName} - stream: ${!!participant.stream}, audioRef: ${!!participant.audioRef.current}`);
      }
    });
  }, [participants]);

  // Toggle audio
  const toggleAudio = () => {
    if (!localStream) return;
    
    const audioTrack = localStream.getAudioTracks()[0];
    if (audioTrack) {
      audioTrack.enabled = !audioTrack.enabled;
      setIsAudioEnabled(audioTrack.enabled);
    }
  };

  // Leave group call
  const leaveCall = () => {
    console.log('[GroupCall] Leaving group call...');
    
    // Cleanup all peer connections
    peerConnectionsRef.current.forEach((pc, userId) => {
      console.log(`[GroupCall] Closing peer connection for user ${userId}`);
      pc.close();
    });
    peerConnectionsRef.current.clear();
    
    // Stop local stream
    releaseCallResources();

    // Call the hangup function
    hangupCall();
    
    // Navigate back to chat
    setLocation('/chat');
  };

  if (!activeCall) {
    return (
      <div className="flex items-center justify-center h-screen">
        <div className="text-center">
          <p className="text-muted-foreground">Panggilan grup tidak ditemukan</p>
          <Button onClick={() => setLocation('/chat')} className="mt-4">
            Kembali ke Chat
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-screen bg-background" data-testid="group-call-container">
      {/* Header */}
      <div className="flex items-center justify-between p-4 border-b bg-card">
        <div className="flex items-center space-x-3">
          <div className="flex items-center justify-center w-10 h-10 rounded-full bg-primary/20">
            <Users className="w-5 h-5 text-primary" />
          </div>
          <div>
            <h1 className="text-lg font-semibold" data-testid="group-name">
              {groupName || activeCall.groupName || 'Panggilan Grup'}
            </h1>
            <p className="text-sm text-muted-foreground" data-testid="participants-count">
              {participants.length + 1} peserta
            </p>
          </div>
        </div>
        <div className="flex items-center space-x-2">
          <div className="flex items-center space-x-1 px-2 py-1 rounded-full bg-green-100 dark:bg-green-900/30">
            <Radio className="w-3 h-3 text-green-600 animate-pulse" />
            <span className="text-xs text-green-600 font-medium">LIVE</span>
          </div>
        </div>
      </div>

      {/* Participants Grid */}
      <div className="flex-1 p-6">
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 max-w-6xl mx-auto">
          {/* Current User */}
          <div className="flex flex-col items-center p-4 rounded-lg bg-card border" data-testid="local-participant">
            <Avatar className="w-16 h-16 mb-3">
              <AvatarFallback className="bg-primary text-primary-foreground text-lg">
                {currentUser?.callsign?.[0] || currentUser?.fullName?.[0] || 'A'}
              </AvatarFallback>
            </Avatar>
            <p className="text-sm font-medium text-center mb-2" data-testid="local-participant-name">
              {currentUser?.callsign || currentUser?.fullName || 'Anda'}
            </p>
            <div className="flex items-center space-x-2">
              {isAudioEnabled ? (
                <div className="flex items-center justify-center w-6 h-6 rounded-full bg-green-100 dark:bg-green-900/30">
                  <Mic className="w-3 h-3 text-green-600" />
                </div>
              ) : (
                <div className="flex items-center justify-center w-6 h-6 rounded-full bg-red-100 dark:bg-red-900/30">
                  <MicOff className="w-3 h-3 text-red-600" />
                </div>
              )}
              <span className="text-xs text-muted-foreground">(Anda)</span>
            </div>
          </div>

          {/* Remote Participants */}
          {participants.map((participant) => (
            <div key={participant.userId} className="flex flex-col items-center p-4 rounded-lg bg-card border" data-testid={`participant-${participant.userId}`}>
              <Avatar className="w-16 h-16 mb-3">
                <AvatarFallback className="bg-secondary text-secondary-foreground text-lg">
                  {participant.userName[0]?.toUpperCase() || 'U'}
                </AvatarFallback>
              </Avatar>
              <p className="text-sm font-medium text-center mb-2" data-testid={`participant-name-${participant.userId}`}>
                {participant.userName}
              </p>
              <div className="flex items-center space-x-2">
                {participant.audioEnabled ? (
                  <div className="flex items-center justify-center w-6 h-6 rounded-full bg-green-100 dark:bg-green-900/30">
                    <Mic className="w-3 h-3 text-green-600" />
                  </div>
                ) : (
                  <div className="flex items-center justify-center w-6 h-6 rounded-full bg-red-100 dark:bg-red-900/30">
                    <MicOff className="w-3 h-3 text-red-600" />
                  </div>
                )}
                <span className="text-xs text-muted-foreground">
                  {participant.stream ? 'Terhubung' : 'Menghubungkan...'}
                </span>
              </div>
              
              {/* Audio element untuk participant (hidden) - EXACT SAME AS WORKING AUDIOCALL */}
              <audio
                ref={participant.audioRef}
                autoPlay
                playsInline
                className="hidden"
                data-testid={`participant-audio-${participant.userId}`}
              />
            </div>
          ))}
        </div>


        {/* Connection Status */}
        <div className="mt-6 text-center">
          <div className="inline-flex items-center space-x-2 px-3 py-1 rounded-full bg-muted text-muted-foreground text-sm">
            <Shield className="w-3 h-3" />
            <span>Audio terenkrip end-to-end</span>
          </div>
        </div>
      </div>

      {/* Controls */}
      <div className="p-6 bg-card border-t">
        <div className="flex items-center justify-center space-x-4 max-w-md mx-auto">
          <Button
            onClick={toggleAudio}
            variant={isAudioEnabled ? "default" : "destructive"}
            size="lg"
            className="rounded-full w-14 h-14"
            data-testid="button-toggle-audio"
          >
            {isAudioEnabled ? (
              <Mic className="w-6 h-6" />
            ) : (
              <MicOff className="w-6 h-6" />
            )}
          </Button>

          {/* Audio Output Switch */}
          <Button
            onClick={switchAudioOutput}
            variant="outline"
            size="lg"
            className="rounded-full w-14 h-14"
            data-testid="button-switch-audio-output"
            title={`Switch to ${currentAudioOutput === 'speaker' ? 'headphone' : 'speaker'}`}
          >
            {currentAudioOutput === 'speaker' ? (
              <Speaker className="w-6 h-6" />
            ) : (
              <Headphones className="w-6 h-6" />
            )}
          </Button>

          {/* Volume Control */}
          <Button
            onClick={increaseVolume}
            variant="outline"
            size="lg"
            className="rounded-full w-14 h-14"
            data-testid="button-increase-volume"
            title={`Volume: ${Math.round(audioVolume * 100)}%`}
          >
            <Volume2 className="w-6 h-6" />
          </Button>

          <Button
            onClick={leaveCall}
            variant="destructive"
            size="lg"
            className="rounded-full w-14 h-14"
            data-testid="button-hangup"
          >
            <PhoneOff className="w-6 h-6" />
          </Button>
        </div>

        {/* Audio Status Display */}
        <div className="mt-4 text-center text-xs text-muted-foreground">
          <div className="flex items-center justify-center space-x-3 mb-2">
            <span className="flex items-center space-x-1">
              {currentAudioOutput === 'speaker' ? (
                <Speaker className="w-3 h-3" />
              ) : (
                <Headphones className="w-3 h-3" />
              )}
              <span>{currentAudioOutput === 'speaker' ? 'Speaker' : 'Headphones'}</span>
            </span>
            <span>•</span>
            <span>Volume: {Math.round(audioVolume * 100)}%</span>
            {isEarphoneDetected && (
              <>
                <span>•</span>
                <span className="text-green-600">🎧 Headset Detected</span>
              </>
            )}
          </div>
        </div>
        
        {/* Additional Info */}
        <div className="mt-2 text-center text-xs text-muted-foreground">
          <div className="flex items-center justify-center space-x-4">
            <span>Kualitas: HD Audio</span>
            <span>•</span>
            <span>Enkripsi: E2E</span>
            <span>•</span>
            <span className="flex items-center space-x-1">
              <Zap className="w-3 h-3" />
              <span>Real-time</span>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}