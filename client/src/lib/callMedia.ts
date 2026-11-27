/**
 * Camera and microphone streams opened for calls.
 *
 * A call opens media in several places (the call context, then the group call screen opens its own
 * stream), and each kept a copy in state that its cleanup could no longer see. A camera left
 * running stays "in use": the browser keeps the camera light on, and the next call asking for the
 * camera fails (on Windows a webcam often serves one stream only), so a group audio call after a
 * group video call broke. Every call stream is opened through here, and ending a call stops all of
 * them.
 */

const openStreams = new Set<MediaStream>();

/** getUserMedia for a call; the stream is stopped by releaseAllCallMedia when the call ends. */
export async function acquireCallMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  openStreams.add(stream);
  return stream;
}

/** Stops one call stream (camera and microphone off). */
export function releaseCallMedia(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // already stopped
    }
  }
  openStreams.delete(stream);
}

/** Stops every stream opened for calls. Called when a call ends, however it ends. */
export function releaseAllCallMedia(): void {
  for (const stream of Array.from(openStreams)) releaseCallMedia(stream);
}

/** Audio-only calls never ask for the camera. */
export function callMediaConstraints(callType: 'audio' | 'video'): MediaStreamConstraints {
  return {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
      sampleRate: 48000,
      channelCount: 1,
    },
    video: callType === 'video'
      ? {
          width: { ideal: 640, max: 1280 },
          height: { ideal: 480, max: 720 },
          frameRate: { ideal: 24, max: 30 },
          facingMode: 'user',
        }
      : false,
  };
}
