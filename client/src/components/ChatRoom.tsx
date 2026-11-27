import { useState, useEffect, useRef, useMemo } from 'react';
import { Send, Shield, Trash, Reply, Forward, X, User, Users, ArrowLeft, Mic, Volume2, Play, Pause, CornerDownRight, Phone, Video } from 'lucide-react';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAuth } from '@/hooks/useAuth';
import { useCall } from '@/hooks/useCall';
import { useQuery, useMutation } from '@tanstack/react-query';
import { queryClient, apiRequest } from '@/lib/queryClient';

import { type Conversation, type Message } from '@shared/schema';
import AttachmentUploader from './AttachmentUploader';
import MessageAttachment from './MessageAttachment';
import VoiceRecorder from './VoiceRecorder';
import AudioPlayerInline from './AudioPlayerInline';
import SimpleAudioPlayer from './SimpleAudioPlayer';
import GroupManagementMobile from './GroupManagementMobile';
import SiteBadge from './SiteBadge';
import MessageStatusIcon from './MessageStatusIcon';
import { useSiteStatus, useUserPresence } from '@/hooks/useFederation';
import { getMessageStatus, laterDeliveryStatus, presenceLabel, resolvePresence, type PresenceStatus } from '@/lib/federation';

import { 
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle 
} from "@/components/ui/dialog";

// Interface untuk data chat
interface ChatData {
  id: number;
  name: string;
  isGroup: boolean;
}

// Interface untuk pesan chat
interface ChatMessage {
  id: number;
  senderId: number;
  senderName: string;
  content: string;
  timestamp: string;
  isRead: boolean;
  /** pending | sent | delivered (see server MessageStatusService) */
  deliveryStatus?: string;
  classification?: string;
  // Attachment fields
  hasAttachment?: boolean;
  attachmentType?: string;
  attachmentUrl?: string;
  attachmentName?: string;
  attachmentSize?: number;
  // Reply functionality
  replyToId?: number;
  // Reply info yang ditambahkan dari server
  replyInfo?: {
    content: string;
    senderName: string;
    hasAttachment?: boolean;
    attachmentName?: string;
  };
}

const PRESENCE_TEXT_COLORS: Record<PresenceStatus, string> = {
  online: 'text-green-400',
  offline: 'text-gray-400',
  connecting: 'text-yellow-400',
  site_unreachable: 'text-red-400',
};

const MARK_READ_DELAY_MS = 500;

/**
 * Applies a `message_status` event ({ messageIds, deliveryStatus?, isRead? }) to the cached
 * messages of a conversation. Returns false when one of the messages is not cached yet.
 */
function applyMessageStatus(
  chatId: number,
  payload: { messageIds?: unknown; deliveryStatus?: string; isRead?: boolean },
): boolean {
  const ids = new Set((Array.isArray(payload.messageIds) ? payload.messageIds : []).map(Number));
  const found = new Set<number>();
  const patch = (msg: any) => {
    const id = Number(msg?.id);
    if (!ids.has(id)) return msg;
    found.add(id);
    return {
      ...msg,
      ...(payload.deliveryStatus ? { deliveryStatus: laterDeliveryStatus(msg.deliveryStatus, payload.deliveryStatus) } : {}),
      ...(payload.isRead ? { isRead: true } : {}),
    };
  };

  queryClient.setQueryData([`/api/conversations/${chatId}/messages`], (cached: any) => {
    if (Array.isArray(cached)) return cached.map(patch);
    if (cached && Array.isArray(cached.messages)) return { ...cached, messages: cached.messages.map(patch) };
    return cached;
  });
  return found.size === ids.size;
}

interface ChatRoomProps {
  chatId: number;
  isGroup: boolean;
  onBack: () => void;
}

export default function ChatRoom({ chatId, isGroup, onBack }: ChatRoomProps) {
  const { user } = useAuth();
  const { startCall, startGroupCall, joinGroupCall, activeCall, ws } = useCall();
  // A group call still running in this group (for "Gabung kembali" after leaving it)
  const { data: runningGroupCall } = useQuery<{ callId: string; participants: number[]; callType: 'audio' | 'video' } | null>({
    queryKey: [`/api/conversations/${chatId}/active-call`],
    enabled: isGroup && !!chatId,
    refetchInterval: 5000,
  });
  const inThisGroupCall = !!activeCall?.isGroupCall && Number(activeCall.groupId) === Number(chatId);
  const canRejoinGroupCall = isGroup && !inThisGroupCall && !!runningGroupCall && runningGroupCall.participants.length > 0;
  /** The call buttons join the call that is already running in the group instead of starting a second one. */
  const startOrJoinGroupCall = (callType: 'audio' | 'video') => {
    if (!chatData || !isGroup) return;
    if (canRejoinGroupCall && runningGroupCall) {
      void joinGroupCall(runningGroupCall.callId, chatId, chatData.name, runningGroupCall.callType);
    } else {
      startGroupCall(chatId, chatData.name, callType);
    }
  };
  const [message, setMessage] = useState('');
  const [chatData, setChatData] = useState<ChatData | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [selectedMessage, setSelectedMessage] = useState<ChatMessage | null>(null);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [deleteForEveryone, setDeleteForEveryone] = useState(false);
  const [isForwardDialogOpen, setIsForwardDialogOpen] = useState(false);
  const [isGroupManagementOpen, setIsGroupManagementOpen] = useState(false);
  const [replyToMessage, setReplyToMessage] = useState<ChatMessage | null>(null);
  const [selectedImageModal, setSelectedImageModal] = useState<string | null>(null);
  const [conversations, setConversations] = useState<{id: number, name: string, isGroup?: boolean}[]>([]);
  
  // State untuk voice recording
  const [isVoiceRecording, setIsVoiceRecording] = useState(false);
  const [voiceAttachment, setVoiceAttachment] = useState<{
    blob: Blob;
    url: string;
    duration?: number;
  } | null>(null);
  
  // Fetch chat data
  const { data: chat } = useQuery({
    queryKey: [`/api/conversations/${chatId}`],
    enabled: !!chatId && !!user,
  });

  // Fetch chat members
  const { data: chatMembers } = useQuery({
    queryKey: [`/api/conversations/${chatId}/members`],
    enabled: !!chatId && !!user && !isGroup,
  });
  
  // Fetch messages - with aggressive caching and WebSocket updates
  const { data: messagesData, refetch: refetchMessages, isError, error } = useQuery({
    queryKey: [`/api/conversations/${chatId}/messages`],
    enabled: !!chatId && !!user,
    // Remove stale time to always get fresh data
    staleTime: 0,
    // Use gcTime instead of deprecated cacheTime
    gcTime: 30 * 1000, // 30 seconds
    retry: 3,
    // Refetch on window focus to ensure fresh data
    refetchOnWindowFocus: true,
  });

  // Extract messages from response - handle both array and object with messages property
  const messages = useMemo(() => {
    console.log("📨 Processing messages data:", messagesData);
    console.log("📨 Is array?", Array.isArray(messagesData));
    console.log("📨 Data type:", typeof messagesData);

    if (!messagesData) {
      console.log("📨 No data received");
      return [];
    }

    // Handle array response (legacy format)
    let rawMessages: any[] = [];
    if (Array.isArray(messagesData)) {
      console.log("📨 Direct array format with", messagesData.length, "messages");
      rawMessages = messagesData;
    } else if (typeof messagesData === 'object' && 'messages' in messagesData) {
      // Handle object response with messages property (current format)
      rawMessages = (messagesData as any).messages || [];
      console.log("📨 Object format with 'messages' property, found", rawMessages.length, "messages");
    } else {
      console.log("📨 Unknown format, returning empty array");
      return [];
    }

    // Dedupe by id so a message never renders twice (mirrors the mobile chatStore
    // guard). The WebSocket layer echoes new_message back to the sender across
    // several redundant channels, so the same id can arrive more than once.
    const seenIds = new Set<number>();
    return rawMessages.filter((msg: any) => {
      if (msg?.id == null) return true;
      if (seenIds.has(msg.id)) return false;
      seenIds.add(msg.id);
      return true;
    });
  }, [messagesData]);

  // Log when messages change
  useEffect(() => {
    console.log("📨 Messages state updated. Count:", messages.length);
    if (messages.length > 0) {
      console.log("📨 First message:", messages[0]);
      console.log("📨 Last message:", messages[messages.length - 1]);
    }
    // Scroll to bottom when new messages are loaded
    setTimeout(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }, 100);
  }, [messages]);

  // Log errors
  useEffect(() => {
    if (isError) {
      console.error("📨 Error fetching messages:", error);
    }
  }, [isError, error]);
  
  // Memastikan pesan dimuat ulang saat chat diubah dan mark as read
  useEffect(() => {
    if (chatId) {
      refetchMessages();
      // Mark messages as read when opening chat
      markMessagesAsRead();
    }
  }, [chatId, refetchMessages]);

  // Function to mark messages as read
  const markMessagesAsRead = async () => {
    try {
      const response = await fetch(`/api/conversations/${chatId}/mark-read`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });
      
      if (response.ok) {
        console.log(`Messages marked as read for conversation ${chatId}`);
        // Refresh the conversations list to update unread counts
        queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
      }
    } catch (error) {
      console.error('Error marking messages as read:', error);
    }
  };

  // Messages that arrive while this chat is open are marked read right away (batched), so their
  // sender sees "read" without either side reopening the chat. While the tab is hidden they wait
  // until it is visible again.
  const markReadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unreadWhileHidden = useRef(false);
  const scheduleMarkRead = () => {
    if (document.visibilityState !== 'visible') {
      unreadWhileHidden.current = true;
      return;
    }
    if (markReadTimer.current) clearTimeout(markReadTimer.current);
    markReadTimer.current = setTimeout(() => {
      markReadTimer.current = null;
      markMessagesAsRead();
    }, MARK_READ_DELAY_MS);
  };

  useEffect(() => {
    unreadWhileHidden.current = false;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && unreadWhileHidden.current) {
        unreadWhileHidden.current = false;
        markMessagesAsRead();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (markReadTimer.current) clearTimeout(markReadTimer.current);
      markReadTimer.current = null;
    };
  }, [chatId]);

  // Listen for real-time updates via custom events (more reliable than direct WebSocket)
  useEffect(() => {
    console.log('🔥 CHATROOM: Setting up WebSocket message listener for chatId:', chatId);
    
    const handleWebSocketMessage = (event: CustomEvent) => {
      try {
        const message = event.detail;
        console.log('🔥 CHATROOM: Received WebSocket message via custom event:', message);
        console.log('🔥 CHATROOM: Message type:', message.type);
        console.log('🔥 CHATROOM: Message payload:', message.payload);
        
        // Handle group updates
        if (message.type === 'group_update' && message.payload?.groupId === chatId) {
          const { updateType, data } = message.payload;
          
          if (updateType === 'name_updated') {
            // Invalidate queries to refresh chat data and conversations list
            queryClient.invalidateQueries({ queryKey: [`/api/conversations/${chatId}`] });
            queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
            queryClient.invalidateQueries({ queryKey: ['/api/rooms'] });
          } else if (updateType === 'member_removed' || updateType === 'members_added') {
            // Refresh member list when members change
            queryClient.invalidateQueries({ queryKey: [`/api/conversations/${chatId}/members`] });
          }
        }
        
        // Status of the user's own messages changed (pending -> sent -> delivered, or read)
        if (message.type === 'message_status' && Number(message.payload?.conversationId) === chatId) {
          // Not in the cache yet (the status beat the message): load it with its current status
          if (!applyMessageStatus(chatId, message.payload)) refetchMessages();
          return;
        }

        // Handle new messages - real-time notification
        if (message.type === 'new_message') {
          console.log('🔥 CHATROOM REAL-TIME: New message received!');
          console.log('🔥 Message payload:', message.payload);
          console.log('🔥 Current chatId:', chatId, 'Message conversationId:', message.payload?.conversationId);
          console.log('🔥 Are we in the right conversation?', message.payload?.conversationId === chatId);
          
          // Check if this is a delete action
          if (message.payload?.action === 'delete_for_everyone') {
            console.log('🗑️ CHATROOM REAL-TIME DELETE: Message deleted for everyone!');
            console.log('🗑️ Deleted message ID:', message.payload?.id);
            
            // Refresh messages immediately to show deleted message
            if (message.payload?.conversationId) {
              queryClient.invalidateQueries({ queryKey: [`/api/conversations/${message.payload.conversationId}/messages`] });
              console.log('🗑️ Invalidated queries for real-time delete in conversation:', message.payload.conversationId);
              
              // Force immediate refresh if this is the current conversation
              if (message.payload.conversationId === chatId) {
                console.log('🗑️ Force refetching current conversation for delete');
                refetchMessages();
              }
            }
            
            // Also refresh conversations list to update last message if needed
            queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
            queryClient.invalidateQueries({ queryKey: ['/api/direct-chats'] });
            queryClient.invalidateQueries({ queryKey: ['/api/rooms'] });
            
            return; // Skip notification for deleted messages
          }
          
          // Show browser notification if supported (only for new messages, not deletes)
          if (Notification.permission === 'granted' && message.payload?.content && !message.payload?.action) {
            new Notification(`New message from ${message.payload.senderName || 'Unknown'}`, {
              body: message.payload.content.substring(0, 100),
              icon: '/icon-192x192.png'
            });
          }
          
          // Refresh messages for any conversation to see immediate updates
          if (message.payload?.conversationId) {
            console.log('🔥 CHATROOM: Invalidating queries for conversation:', message.payload.conversationId);
            console.log('🔥 Current chatId:', chatId);
            
            // Force immediate refresh for the current conversation
            queryClient.invalidateQueries({ queryKey: [`/api/conversations/${message.payload.conversationId}/messages`] });
            
            // If this is the current conversation, also force refetch
            if (message.payload.conversationId === chatId) {
              console.log('🔥 CHATROOM: Force refetching current conversation messages');
              refetchMessages();
              if (Number(message.payload.senderId) !== user?.id) scheduleMarkRead();
            }
          }
          
          // Also refresh conversations list to update unread counts
          queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
          queryClient.invalidateQueries({ queryKey: ['/api/direct-chats'] });
          queryClient.invalidateQueries({ queryKey: ['/api/rooms'] });
        }
        
      } catch (error) {
        console.error('Error processing WebSocket message in ChatRoom:', error);
      }
    };

    // Listen for multiple custom WebSocket events for maximum reliability
    console.log('🔥 CHATROOM: Adding multiple WebSocket message event listeners');
    
    // Primary event listener
    window.addEventListener('websocket-message', handleWebSocketMessage as EventListener);
    
    // Secondary event listener (fallback)
    window.addEventListener('new-message-realtime', handleWebSocketMessage as EventListener);
    
    // Force refresh listener
    const handleForceRefresh = (event: CustomEvent) => {
      const message = event.detail;
      if (message.type === 'new_message' && message.payload?.conversationId === chatId) {
        console.log('🔥 CHATROOM: Force refresh triggered for current conversation');
        queryClient.invalidateQueries({ queryKey: [`/api/conversations/${chatId}/messages`] });
        refetchMessages();
      }
    };
    window.addEventListener('force-message-refresh', handleForceRefresh as EventListener);
    
    // Also keep the old WebSocket listener as fallback
    if (ws) {
      console.log('🔥 CHATROOM: Adding direct WebSocket message listener as fallback');
      const handleDirectMessage = (event: MessageEvent) => {
        try {
          const message = JSON.parse(event.data);
          console.log('🔥 CHATROOM: Direct WebSocket message (fallback):', message);
          
          // Handle the same way as custom event
          if (message.type === 'new_message') {
            console.log('🔥 CHATROOM: Processing fallback new_message');
            handleWebSocketMessage({ detail: message } as CustomEvent);
          }
        } catch (error) {
          console.error('Error processing direct WebSocket message:', error);
        }
      };
      
      ws.addEventListener('message', handleDirectMessage);
      
      return () => {
        console.log('🔥 CHATROOM: Removing all event listeners');
        window.removeEventListener('websocket-message', handleWebSocketMessage as EventListener);
        window.removeEventListener('new-message-realtime', handleWebSocketMessage as EventListener);
        window.removeEventListener('force-message-refresh', handleForceRefresh as EventListener);
        ws.removeEventListener('message', handleDirectMessage);
      };
    }
    
    return () => {
      console.log('🔥 CHATROOM: Removing WebSocket message event listeners');
      window.removeEventListener('websocket-message', handleWebSocketMessage as EventListener);
      window.removeEventListener('new-message-realtime', handleWebSocketMessage as EventListener);
      window.removeEventListener('force-message-refresh', handleForceRefresh as EventListener);
    };
  }, [ws, chatId, queryClient, refetchMessages, user?.id]);
  
  // Add console log to debug message data
  useEffect(() => {
    console.log("Messages data received:", messages);
    if (Array.isArray(messages)) {
      console.log(`Fetched ${messages.length} messages for chat ${chatId}`);
    }
  }, [messages, chatId]);

  // Debug replyToMessage state changes
  useEffect(() => {
    console.log("ReplyToMessage state changed:", replyToMessage);
  }, [replyToMessage]);
  
  // Fungsi untuk handle voice recording
  const handleStartVoiceRecording = () => {
    setIsVoiceRecording(true);
  };
  
  const handleVoiceRecordingComplete = (audioBlob: Blob, audioUrl: string, duration?: number) => {
    console.log("Voice recording complete. Blob:", audioBlob, "URL:", audioUrl, "Duration:", duration);
    
    // Pastikan durasi adalah angka valid
    let safeDuration = 0;
    
    if (duration !== undefined && isFinite(duration)) {
      safeDuration = duration;
    } else if (audioBlob && audioBlob.size) {
      // Estimasi durasi berdasarkan ukuran file jika tidak ada durasi yang valid
      // Asumsi rata-rata bitrate WebM Opus ~12KB per detik
      safeDuration = Math.ceil(audioBlob.size / 12000);
      console.log(`Estimated duration from blob size: ${safeDuration}s`);
    }
    
    // Format durasi untuk ditampilkan di pesan
    const minutes = Math.floor(safeDuration / 60);
    const seconds = Math.floor(safeDuration % 60);
    const durationText = ` (${minutes}:${seconds.toString().padStart(2, '0')})`;
    
    // Kirim pesan suara dengan mengirimkan langsung payload tanpa melalui voiceAttachment
    const sendDirectVoiceMessage = async () => {
      console.log("Uploading and sending voice message directly...");
      try {
        // Upload file audio
        const formData = new FormData();
        const audioType = audioBlob.type || 'audio/webm';
        const fileExt = audioType.includes('webm') ? 'webm' : 
                      audioType.includes('ogg') ? 'ogg' : 
                      audioType.includes('mp4') ? 'm4a' : 'mp3';
        
        // Buat nama file yang unik dengan timestamp
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const fileName = `voice_note_${timestamp}.${fileExt}`;
        
        const audioFile = new File([audioBlob], fileName, { type: audioType });
        formData.append('file', audioFile);
        
        // Upload file
        const response = await fetch('/api/attachments/upload', {
          method: 'POST',
          body: formData,
          credentials: 'include'
        });
        
        if (!response.ok) {
          throw new Error('Failed to upload voice attachment');
        }
        
        const data = await response.json();
        
        // Langsung kirim pesan dengan file yang sudah diupload
        const payload = {
          conversationId: chatId,
          content: `🔊 Pesan Suara${durationText}`,
          classification: 'UNCLASSIFIED',
          hasAttachment: true,
          attachmentType: 'audio',
          attachmentUrl: data.file.url,
          attachmentName: data.file.name,
          attachmentSize: data.file.size,
          replyToId: replyToMessage ? replyToMessage.id : undefined
        };
        
        console.log("Sending voice message with payload:", payload);
        
        // Gunakan fetch langsung untuk mengirim pesan
        const messageResponse = await fetch('/api/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(payload),
          credentials: 'include'
        });
        
        if (!messageResponse.ok) {
          throw new Error('Failed to send voice message');
        }
        
        // Refresh messages setelah berhasil kirim
        refetchMessages();
        setReplyToMessage(null);
      } catch (error) {
        console.error("Error sending voice message:", error);
      }
    };
    
    // Eksekusi pengiriman pesan langsung
    sendDirectVoiceMessage();
    
    // Reset state
    setIsVoiceRecording(false);
    setVoiceAttachment(null); // Pastikan voiceAttachment null agar tidak terjadi double upload
  };
  
  const handleCancelVoiceRecording = () => {
    setIsVoiceRecording(false);
    setVoiceAttachment(null);
  };
  
  // Upload voice attachment
  const uploadVoiceAttachment = async (blob: Blob): Promise<{ name: string; url: string; type: string; size: number } | null> => {
    const formData = new FormData();
    // Deteksi MIME type yang lebih umum diterima oleh server
    const audioType = blob.type || 'audio/webm';
    console.log("Detected audio blob type:", audioType);
    
    // Gunakan ekstensi file yang sesuai dengan tipe MIME
    const fileExt = audioType.includes('webm') ? 'webm' : 
                   audioType.includes('ogg') ? 'ogg' : 
                   audioType.includes('mp4') ? 'm4a' : 'mp3';
    
    // Mendapatkan timestamp untuk nama file
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    
    // Ambil data user dari session yang aktif
    // Format: NRP_Callsign_Timestamp.ext
    const fileName = `personel_${timestamp}.${fileExt}`;
                   
    const audioFile = new File(
      [blob], 
      fileName, 
      { type: audioType }
    );
    
    console.log("Creating audio file with name:", audioFile.name, "and type:", audioFile.type);
    formData.append('file', audioFile);
    
    try {
      const response = await fetch('/api/attachments/upload', {
        method: 'POST',
        body: formData,
        credentials: 'include'
      });
      
      if (!response.ok) {
        throw new Error('Failed to upload voice attachment');
      }
      
      const data = await response.json();
      return {
        name: data.filename,
        url: data.path,
        type: 'audio',
        size: audioFile.size
      };
      
    } catch (error) {
      console.error('Error uploading voice attachment:', error);
      return null;
    }
  };

  // Send message mutation
  const sendMessageMutation = useMutation({
    mutationFn: async (content: string | Record<string, any>) => {
      // Handle voice attachment first if present
      let audioAttachment = null;
      if (voiceAttachment?.blob) {
        audioAttachment = await uploadVoiceAttachment(voiceAttachment.blob);
      }
      
      let payload;
      
      if (audioAttachment) {
        // Voice message
        payload = {
          conversationId: chatId,
          content: "🔊 Pesan Suara",
          classification: 'UNCLASSIFIED',
          hasAttachment: true,
          attachmentType: audioAttachment.type,
          attachmentUrl: audioAttachment.url,
          attachmentName: audioAttachment.name,
          attachmentSize: audioAttachment.size,
          replyToId: replyToMessage ? replyToMessage.id : undefined
        };
      } else if (typeof content === 'string') {
        // Simple text message
        payload = {
          conversationId: chatId,
          content,
          classification: 'UNCLASSIFIED',
          replyToId: replyToMessage ? replyToMessage.id : undefined
        };
      } else {
        // Message with attachment or complex object
        payload = {
          conversationId: chatId,
          content: content.content,
          classification: 'UNCLASSIFIED',
          hasAttachment: content.hasAttachment,
          attachmentType: content.attachmentType,
          attachmentUrl: content.attachmentUrl,
          attachmentName: content.attachmentName,
          attachmentSize: content.attachmentSize,
          replyToId: content.replyToId || (replyToMessage ? replyToMessage.id : undefined)
        };
      }
      
      return fetch('/api/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        credentials: 'include'
      }).then(res => {
        if (!res.ok) throw new Error('Failed to send message');
        return res.json();
      });
    },
    onSuccess: () => {
      // Invalidate and refetch messages
      queryClient.invalidateQueries({ queryKey: [`/api/conversations/${chatId}/messages`] });
      queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
    }
  });
  
  // Fetch all users to find the other user in direct chats
  // Refetched on every open: presence changes that happened while this chat was closed are not
  // in the cache (it never goes stale), and live user_status events only cover the open chat.
  const { data: allUsers } = useQuery<any[]>({
    queryKey: [`/api/all-users`],
    enabled: !!user && !isGroup,
    refetchOnMount: 'always',
  });

  // Fetch conversation members
  const { data: conversationMembers } = useQuery<any[]>({
    queryKey: [`/api/conversations/${chatId}/members`],
    enabled: !!chatId && !!user,
  });

  // The other personnel of a direct chat, with live presence and the link status of their site
  const otherUser = useMemo(() => {
    if (isGroup || !Array.isArray(conversationMembers) || !Array.isArray(allUsers)) return undefined;
    const otherId = conversationMembers.find((member) => member.userId !== user?.id)?.userId;
    return allUsers.find((u) => u.id === otherId);
  }, [isGroup, conversationMembers, allUsers, user?.id]);
  const otherUserStatus = useUserPresence(otherUser?.id, otherUser?.status);
  const otherUserSiteStatus = useSiteStatus(otherUser?.homeSite);
  const otherUserPresence = resolvePresence(otherUserStatus, otherUser?.homeSite, otherUserSiteStatus);

  // Update chat data when chat changes
  useEffect(() => {
    if (chat && typeof chat === 'object') {
      const chatObj = chat as Conversation;
      
      // Default chat name
      let chatName = chatObj.name || 'Chat';
      
      if (!isGroup && conversationMembers && Array.isArray(conversationMembers) && allUsers && Array.isArray(allUsers)) {
        // Find the other member in the conversation (not the current user)
        const otherMemberId = conversationMembers.find(member => member.userId !== user?.id)?.userId;
        
        if (otherMemberId) {
          // Find the other user's data
          const otherUser = allUsers.find(u => u.id === otherMemberId);
          
          if (otherUser) {
            // Use the other user's callsign for the chat name
            chatName = otherUser.callsign || chatName;
            console.log("Setting chat name to other user's callsign:", chatName);
          }
        }
      }
      
      setChatData({
        id: chatObj.id || chatId,
        name: chatName,
        isGroup: typeof chatObj.isGroup === 'boolean' ? chatObj.isGroup : isGroup
      });
    }
  }, [chat, isGroup, chatId, conversationMembers, allUsers, user?.id]);
  
  // Auto-scroll to bottom when messages change
  const scrollToBottom = () => {
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  };
  
  useEffect(() => {
    scrollToBottom();
  }, [messages]);
  
  // State for attachment
  const [attachment, setAttachment] = useState<{
    url: string;
    name: string;
    type: string;
    size: number;
    mimetype: string;
  } | null>(null);

  // Handle file upload complete
  const handleFileUploaded = (fileData: {
    url: string;
    name: string;
    type: string;
    size: number;
    mimetype: string;
  }) => {
    setAttachment(fileData);
  };

  // Delete message mutation
  const deleteMessageMutation = useMutation({
    mutationFn: async ({ messageId, deleteForEveryone }: { messageId: number, deleteForEveryone: boolean }) => {
      console.log(`Deleting message ${messageId}, deleteForEveryone: ${deleteForEveryone}`);
      
      const response = await fetch(`/api/messages/${messageId}`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ deleteForEveryone }),
      });
      
      if (!response.ok) {
        const errorText = await response.text();
        console.error('Delete failed:', errorText);
        throw new Error(`Failed to delete message: ${response.status} ${errorText}`);
      }
      
      const result = await response.json();
      console.log('Delete response:', result);
      return result;
    },
    onSuccess: (data) => {
      console.log('Delete successful:', data);
      setIsDeleteDialogOpen(false);
      setSelectedMessage(null);
      setDeleteForEveryone(false);
      queryClient.invalidateQueries({ queryKey: [`/api/conversations/${chatId}/messages`] });
    },
    onError: (error) => {
      console.error('Delete mutation error:', error);
    },
  });
  
  // Forward message mutation
  const forwardMessageMutation = useMutation({
    mutationFn: async ({ messageId, targetConversationId }: { messageId: number, targetConversationId: number }) => {
      const response = await fetch(`/api/messages/${messageId}/forward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ targetConversationIds: [targetConversationId] }),
      });
      
      if (!response.ok) {
        throw new Error('Failed to forward message');
      }
      
      return response.json();
    },
    onSuccess: () => {
      setIsForwardDialogOpen(false);
      setSelectedMessage(null);
    },
  });


  
  // Load conversations for forward dialog
  useEffect(() => {
    if (isForwardDialogOpen) {
      // Fetch all users first
      fetch('/api/all-users')
        .then(res => res.json())
        .then(users => {
          console.log("All users:", users);
          
          // Fetch direct chats
          fetch('/api/direct-chats')
            .then(res => res.json())
            .then(directChats => {
              console.log("Direct chats:", directChats);
              
              // Fetch group chats
              fetch('/api/rooms')
                .then(res => res.json())
                .then(rooms => {
                  console.log("Rooms:", rooms);
                  
                  // For each direct chat, load its members
                  const memberPromises = directChats.map((chat: any) => 
                    fetch(`/api/conversations/${chat.id}/members`)
                      .then(res => res.json())
                  );
                  
                  Promise.all(memberPromises)
                    .then(memberResults => {
                      console.log("All member results:", memberResults);
                      
                      // Cari nama personel yang benar untuk setiap chat
                      const allConversations: { id: number; name: string; isGroup: boolean }[] = [];
                      
                      // Tambahkan direct chats dengan nama pengguna dari users yang diambil
                      if (Array.isArray(directChats)) {
                        directChats.forEach((chat: any, idx: number) => {
                          // Get the members for this chat
                          const members = memberResults[idx] || [];
                          console.log(`Chat ${chat.id} members:`, members);
                          
                          // Find the other user in the conversation
                          const otherMember = members.find((m: any) => m.userId !== user?.id);
                          const otherUserId = otherMember?.userId;
                          
                          console.log(`For chat ${chat.id} - User ID: ${user?.id}, Other user ID: ${otherUserId}`);
                          
                          // Cari data pengguna lain dari daftar users
                          let otherUserName = 'Chat Langsung';
                          if (otherUserId && Array.isArray(users)) {
                            const otherUser = users.find((u: any) => u.id === otherUserId);
                            if (otherUser) {
                              // Format: Callsign (Nama Lengkap)
                              otherUserName = `${otherUser.callsign || 'Pengguna'} ${otherUser.fullName ? `(${otherUser.fullName})` : ''}`;
                              console.log(`Found user for ID ${otherUserId}:`, otherUserName);
                            }
                          }
                          
                          console.log(`Adding direct chat: ${chat.id} with user: ${otherUserId}, name: ${otherUserName}`);
                          
                          // Jika kita tidak bisa mendapatkan nama yang valid, coba gunakan nama dari chat sendiri
                          if (otherUserName === 'Chat Langsung' && chat.name && !chat.name.startsWith('Direct chat')) {
                            otherUserName = chat.name;
                          }
                          
                          allConversations.push({
                            id: chat.id,
                            name: otherUserName,
                            isGroup: false
                          });
                        });
                      }
                      
                      // Tambahkan grup chats
                      if (Array.isArray(rooms)) {
                        rooms.forEach((room: any) => {
                          allConversations.push({
                            id: room.id,
                            name: room.name || 'Grup Chat',
                            isGroup: true
                          });
                        });
                      }
                      
                      console.log("Final conversations list for forward:", allConversations);
                      setConversations(allConversations);
                    })
                    .catch(error => console.error('Error fetching conversation members:', error));
                })
                .catch(error => console.error('Error fetching rooms:', error));
            })
            .catch(error => console.error('Error fetching direct chats:', error));
        })
        .catch(error => console.error('Error fetching all users:', error));
    }
  }, [isForwardDialogOpen, user?.id]);
  
  // Handle sending messages
  const handleSendMessage = (e: React.FormEvent) => {
    e.preventDefault();

    if ((!message.trim() && !attachment) || !user) return;

    // Guard against a second submit (Enter + click, or a click during the
    // upload-induced delay) while the first send is still in flight — otherwise
    // the message is POSTed twice and shows up doubled.
    if (sendMessageMutation.isPending) return;
    
    // Log actual reply information
    console.log("Current reply state:", replyToMessage);
    
    // If we have an attachment, include it in the message
    if (attachment) {
      const messageData = {
        content: message.trim() || `[File: ${attachment.name}]`,
        hasAttachment: true,
        attachmentType: attachment.type,
        attachmentUrl: attachment.url,
        attachmentName: attachment.name,
        attachmentSize: attachment.size,
        replyToId: replyToMessage ? replyToMessage.id : undefined
      };
      
      console.log("Sending message with attachment and reply data:", messageData);
      sendMessageMutation.mutate(messageData);
      setAttachment(null);
    } else {
      // Send normal text message with reply info if applicable
      const messageData = {
        content: message.trim(),
        replyToId: replyToMessage ? replyToMessage.id : undefined,
        conversationId: chatId
      };
      
      console.log("Sending text message with reply data:", messageData);
      sendMessageMutation.mutate(messageData);
    }
    
    setMessage('');
    setReplyToMessage(null); // Reset reply state after sending
  };
  
  // Format timestamp
  const formatMessageTime = (timestamp: string) => {
    try {
      const date = new Date(timestamp);
      return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '';
    }
  };
  
  // Group messages by date
  const groupMessagesByDate = (messageData: any[]) => {
    if (!Array.isArray(messageData)) {
      console.log("messageData is not an array:", messageData);
      return [];
    }
    
    console.log("Processing message data for grouping:", messageData);
    console.log("Total messages to process:", messageData.length);
    
    // Debug: inspect all messages with replyToId to see if they exist
    const repliesMessages = messageData.filter(m => m.replyToId);
    if (repliesMessages.length > 0) {
      console.log("Messages with replies:", repliesMessages);
    }
    
    // Sortir pesan berdasarkan waktu (dari yang terlama ke yang terbaru)
    const sortedMessages = [...messageData].sort((a, b) => {
      const timeA = new Date(a.timestamp || a.createdAt).getTime();
      const timeB = new Date(b.timestamp || b.createdAt).getTime();
      return timeA - timeB;
    });
    
    const groups: { [key: string]: ChatMessage[] } = {};
    
    sortedMessages.forEach((msg: any) => {
      // For messages from the server, createdAt is used instead of timestamp
      const timestamp = msg.timestamp || msg.createdAt;
      
      if (!msg || !timestamp) {
        console.log("Skipping message without timestamp:", msg);
        return;
      }
      
      try {
        const date = new Date(timestamp);
        const dateStr = date.toDateString();
        
        if (!groups[dateStr]) {
          groups[dateStr] = [];
        }
        
        // Try to get the sender name from allUsers
        let senderName = 'Unknown';
        if (allUsers && Array.isArray(allUsers)) {
          const sender = allUsers.find(u => u.id === msg.senderId);
          if (sender) {
            senderName = sender.callsign || sender.fullName || 'Unknown';
          }
        }
        
        groups[dateStr].push({
          id: msg.id || Math.random(),
          senderId: msg.senderId || 0,
          senderName: senderName,
          content: msg.content || '',
          timestamp: timestamp,
          isRead: msg.isRead || false,
          deliveryStatus: msg.deliveryStatus,
          classification: msg.classification || 'UNCLASSIFIED',
          // Attachment fields
          hasAttachment: msg.hasAttachment || false,
          attachmentType: msg.attachmentType || '',
          attachmentUrl: msg.attachmentUrl || '',
          attachmentName: msg.attachmentName || '',
          attachmentSize: msg.attachmentSize || 0,
          // Reply, Forward fields
          replyToId: msg.replyToId,
          forwardedFromId: msg.forwardedFromId,
          isDeleted: msg.isDeleted || false
        });
      } catch (e) {
        console.error('Error processing message:', e, msg);
      }
    });
    
    const result = Object.entries(groups).map(([date, messages]) => ({
      date,
      messages
    }));
    
    console.log("Grouped messages:", result);
    console.log("Total date groups:", result.length);
    if (result.length > 0) {
      console.log("Total messages in first group:", result[0].messages.length);
    }
    return result;
  };
  
  const messageGroups = groupMessagesByDate(Array.isArray(messages) ? messages : []);
  
  // UI untuk reply message (tampilan sudah mengikuti WhatsApp style)
  const ReplyPreview = () => {
    if (!replyToMessage) return null;

    return (
      <div className="px-4 py-2 bg-[#2a2a2a] border-t border-[#333333] flex items-start">
        <div className="flex-1">
          <div className="flex items-center">
            <div className="w-1 h-full bg-[#a6c455] mr-2"></div>
            <div className="flex-1">
              <p className="text-xs text-[#a6c455] flex items-center">
                <Reply className="h-3 w-3 mr-1" />
                Membalas {replyToMessage.senderId === user?.id ? 'pesan Anda' : replyToMessage.senderName}
              </p>
              
              {/* Preview konten sesuai dengan jenis pesan balasan */}
              {replyToMessage.hasAttachment ? (
                <div className="text-xs text-gray-400 flex items-center">
                  <span className="text-[#a6c455] mr-1">
                    {replyToMessage.attachmentType === 'audio' ? '🔊' : '📎'}
                  </span>
                  <span className="truncate">
                    {replyToMessage.attachmentType === 'audio' 
                      ? 'Pesan Suara' 
                      : (replyToMessage.attachmentName || 'File')}
                  </span>
                </div>
              ) : (
                <p className="text-xs text-gray-400 truncate max-w-[90%]">
                  {replyToMessage.content || '<Pesan kosong>'}
                </p>
              )}
            </div>
          </div>
        </div>
        <Button 
          variant="ghost" 
          size="icon" 
          className="h-5 w-5"
          onClick={() => setReplyToMessage(null)}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>
    );
  };

  return (
    <div className="flex flex-col h-screen bg-[#171717] relative overflow-hidden">
      {/* Chat header */}
      <div className="bg-[#1a1a1a] border-b border-[#333333] p-3 flex items-center justify-between sticky top-0 z-10">
        <div className="flex items-center space-x-3">
          <Button
            variant="ghost"
            size="icon"
            onClick={onBack}
            className="text-[#a6c455] hover:bg-[#333333] h-8 w-8"
          >
            <ArrowLeft className="h-5 w-5" />
          </Button>
          <div className="flex items-center space-x-2">
            <Avatar className="h-8 w-8 bg-[#333333] border border-[#a6c455]">
              <AvatarFallback className="bg-[#333333] text-[#a6c455] text-sm font-bold">
                {chatData?.name ? chatData.name.substring(0, 2).toUpperCase() : '??'}
              </AvatarFallback>
            </Avatar>
            <div>
              <h3 className="text-white font-semibold text-sm flex items-center">
                {chatData?.name || 'Loading...'}
                {!isGroup && <SiteBadge siteCode={otherUser?.homeSite} className="ml-2" />}
              </h3>
              <p className={`text-xs ${PRESENCE_TEXT_COLORS[isGroup ? 'offline' : otherUserPresence]}`}>
                {isGroup ? 'Grup Chat' : presenceLabel(otherUserPresence, otherUser?.homeSite)}
              </p>
            </div>
          </div>
        </div>
        
        {/* Call buttons and menu */}
        <div className="flex items-center space-x-2">
          {!isGroup ? (
            // Direct chat - call specific user
            <>
              <Button
                variant="ghost"
                size="icon"
                className="text-[#a6c455] hover:bg-[#333333] h-8 w-8"
                onClick={() => {
                  if (chatData && chatMembers) {
                    // Get the other user's ID from chat members
                    const otherMember = chatMembers.find((member: any) => member.userId !== user?.id);
                    if (otherMember) {
                      startCall(otherMember.userId, chatData.name, 'audio');
                    }
                  }
                }}
                title="Audio Call"
              >
                <Phone className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="text-[#a6c455] hover:bg-[#333333] h-8 w-8"
                onClick={() => {
                  if (chatData && chatMembers) {
                    // Get the other user's ID from chat members
                    const otherMember = chatMembers.find((member: any) => member.userId !== user?.id);
                    if (otherMember) {
                      startCall(otherMember.userId, chatData.name, 'video');
                    }
                  }
                }}
                title="Video Call"
              >
                <Video className="h-4 w-4" />
              </Button>
            </>
          ) : (
            // Group chat - start group calls
            <>
              <Button
                variant="ghost"
                size="icon"
                className="text-[#a6c455] hover:bg-[#333333] h-8 w-8"
                onClick={() => startOrJoinGroupCall('audio')}
                title="Group Audio Call"
              >
                <Phone className="h-4 w-4" />
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className="text-[#a6c455] hover:bg-[#333333] h-8 w-8"
                onClick={() => startOrJoinGroupCall('video')}
                title="Group Video Call"
              >
                <Video className="h-4 w-4" />
              </Button>
              {/* Group members button */}
              <Button
                variant="ghost"
                size="icon"
                className="text-[#a6c455] hover:bg-[#333333] h-8 w-8"
                onClick={() => {
                  console.log('Show group members for:', chatData?.name);
                  setIsGroupManagementOpen(true);
                }}
                title="Group Members"
              >
                <Users className="h-4 w-4" />
              </Button>
            </>
          )}

        </div>
      </div>
      
      {/* Delete Message Dialog */}
      <Dialog open={isDeleteDialogOpen} onOpenChange={setIsDeleteDialogOpen}>
        <DialogContent className="bg-[#1a1a1a] border-[#333333] text-white">
          <DialogHeader>
            <DialogTitle>Hapus Pesan</DialogTitle>
            <DialogDescription className="text-gray-400">
              Pilih cara menghapus pesan ini. Tindakan ini tidak dapat dibatalkan.
            </DialogDescription>
          </DialogHeader>
          <div className="bg-[#2a2a2a] p-3 rounded-md max-h-[100px] overflow-auto my-2">
            <p className="text-sm">{selectedMessage?.content}</p>
            {selectedMessage?.hasAttachment && (
              <p className="text-xs text-[#a6c455] mt-1">
                📎 {selectedMessage.attachmentName}
              </p>
            )}
          </div>
          <div className="space-y-3 my-4">
            <div className="space-y-2">
              <Button
                variant="outline"
                className="w-full justify-start text-left border-[#444444] hover:bg-[#2a2a2a] text-white"
                onClick={(e) => {
                  console.log("🔥 Hapus untuk saya button clicked!");
                  console.log("🔥 Event:", e);
                  console.log("🔥 selectedMessage:", selectedMessage);
                  console.log("🔥 deleteMessageMutation.isPending:", deleteMessageMutation.isPending);
                  console.log("🔥 user:", user);
                  
                  if (selectedMessage) {
                    console.log("🔥 About to call deleteMessageMutation.mutate");
                    deleteMessageMutation.mutate({ 
                      messageId: selectedMessage.id, 
                      deleteForEveryone: false 
                    });
                  } else {
                    console.log("🔥 selectedMessage is null!");
                  }
                }}
                disabled={deleteMessageMutation.isPending}
              >
                <Trash className="mr-2 h-4 w-4" />
                Hapus untuk saya
              </Button>
              <p className="text-xs text-gray-400 ml-6">
                Pesan akan dihapus hanya dari perangkat Anda
              </p>
            </div>
            
            {selectedMessage?.senderId === user?.id && (
              <div className="space-y-2">
                <Button
                  variant="destructive"
                  className="w-full justify-start text-left"
                  onClick={() => {
                    if (selectedMessage) {
                      deleteMessageMutation.mutate({ 
                        messageId: selectedMessage.id, 
                        deleteForEveryone: true 
                      });
                    }
                  }}
                  disabled={deleteMessageMutation.isPending}
                >
                  <Trash className="mr-2 h-4 w-4" />
                  Hapus untuk semua
                </Button>
                <p className="text-xs text-gray-400 ml-6">
                  Pesan akan dihapus untuk semua orang dalam chat ini
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => {
                setIsDeleteDialogOpen(false);
                setDeleteForEveryone(false);
              }}
              disabled={deleteMessageMutation.isPending}
            >
              Batal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Forward Message Dialog */}
      <Dialog open={isForwardDialogOpen} onOpenChange={setIsForwardDialogOpen}>
        <DialogContent className="bg-[#1a1a1a] border-[#333333] text-white">
          <DialogHeader>
            <DialogTitle>Teruskan Pesan</DialogTitle>
            <DialogDescription className="text-gray-400">
              Pilih percakapan tujuan untuk meneruskan pesan ini.
            </DialogDescription>
          </DialogHeader>
          <div className="bg-[#2a2a2a] p-3 rounded-md max-h-[100px] overflow-auto my-2">
            <p className="text-sm">{selectedMessage?.content}</p>
            {selectedMessage?.hasAttachment && (
              <p className="text-xs text-[#a6c455] mt-1">
                📎 {selectedMessage.attachmentName}
              </p>
            )}
          </div>
          <div className="max-h-[200px] overflow-auto">
            {conversations.length === 0 ? (
              <p className="text-gray-400 text-center py-2">Memuat percakapan...</p>
            ) : (
              <div className="space-y-1">
                {conversations
                  .filter(conv => conv.id !== chatId) // Filter out current chat
                  .map(conv => (
                    <Button
                      key={conv.id}
                      variant="ghost"
                      className="w-full justify-start text-left"
                      onClick={() => selectedMessage && forwardMessageMutation.mutate({
                        messageId: selectedMessage.id,
                        targetConversationId: conv.id
                      })}
                      disabled={forwardMessageMutation.isPending}
                    >
                      {conv.isGroup ? (
                        <Users className="h-4 w-4 mr-2 inline-block" />
                      ) : (
                        <User className="h-4 w-4 mr-2 inline-block" />
                      )}
                      {conv.name}
                    </Button>
                  ))
                }
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setIsForwardDialogOpen(false)}
            >
              Batal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* A group call is still going on in this group: join it again */}
      {canRejoinGroupCall && runningGroupCall && (
        <div className="flex items-center justify-between gap-3 border-b border-[#333333] bg-[#1f2a16] px-4 py-2 text-sm">
          <span className="flex items-center gap-2 text-[#a6c455]">
            {runningGroupCall.callType === 'video' ? <Video className="h-4 w-4" /> : <Phone className="h-4 w-4" />}
            Panggilan grup {runningGroupCall.callType === 'video' ? 'video' : 'suara'} sedang berlangsung ({runningGroupCall.participants.length} peserta)
          </span>
          <Button
            size="sm"
            className="bg-[#a6c455] text-black hover:bg-[#b8d466]"
            onClick={() => startOrJoinGroupCall(runningGroupCall.callType)}
          >
            Gabung
          </Button>
        </div>
      )}

      {/* Messages container with space for input at bottom */}
      <div
        className="flex-1 overflow-y-auto overflow-x-hidden p-4 pb-32 space-y-6"
        style={{
          width: '100%',
          maxWidth: '100vw'
        }}
      >
        {/* Show error state if message fetching failed */}
        {isError && (
          <div className="flex flex-col items-center justify-center h-full text-center p-4">
            <X className="h-12 w-12 text-red-500 mb-3" />
            <h3 className="text-red-500 text-lg font-medium mb-1">Error Loading Messages</h3>
            <p className="text-gray-400 text-sm max-w-md mb-4">
              {error instanceof Error ? error.message : 'Failed to load messages. Please try again.'}
            </p>
            <Button onClick={() => refetchMessages()} variant="outline" className="text-[#a6c455] border-[#a6c455]">
              Retry
            </Button>
          </div>
        )}

        {/* Show loading state while messages are being fetched */}
        {!isError && !messagesData && (
          <div className="flex flex-col items-center justify-center h-full text-center p-4">
            <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-[#a6c455] mb-3"></div>
            <p className="text-gray-400 text-sm">Loading messages...</p>
          </div>
        )}

        {/* Show messages if data is loaded and no error */}
        {!isError && messagesData && messageGroups.map(group => {
          // Buat array semua pesan untuk mencari referenced messages
          const allMessages = messageGroups.flatMap(g => g.messages);
          
          return (
            <div key={group.date} className="space-y-3">
              <div className="flex justify-center">
                <span className="text-xs bg-[#2a2a2a] text-gray-400 px-2 py-1 rounded-md">
                  {new Date(group.date).toLocaleDateString('id-ID', { 
                    weekday: 'long', 
                    year: 'numeric', 
                    month: 'long', 
                    day: 'numeric' 
                  })}
                </span>
              </div>
              
              {group.messages.map(msg => {
                const isOwnMessage = msg.senderId === user?.id;
                
                // Debug logging untuk setiap pesan
                console.log(`[Message Debug] Message ID: ${msg.id}, replyToId: ${msg.replyToId}, content: ${msg.content}`);
                
                // Log raw message object untuk melihat semua field
                if (msg.id === 205) {
                  console.log(`[DEBUG] Full message 205 object:`, msg);
                }
              
              return (
                <div 
                  key={msg.id} 
                  className={`flex ${isOwnMessage ? 'justify-end' : 'justify-start'} group`}
                  style={{ 
                    width: '100%',
                    maxWidth: '100%',
                    paddingLeft: '4px',
                    paddingRight: '4px'
                  }}
                >
                  <div 
                    className={`relative rounded-lg px-3 py-2 overflow-hidden ${
                      isOwnMessage 
                        ? 'bg-[#4d5d30] text-white rounded-br-none' 
                        : 'bg-[#333333] text-white rounded-bl-none'
                    }`}
                    style={{ 
                      wordBreak: 'break-word',
                      maxWidth: '75%',
                      width: 'fit-content',
                      boxSizing: 'border-box',
                      minWidth: '120px'
                    }}
                  >
                    {!isOwnMessage && (
                      <p className="text-xs font-medium text-[#a6c455]">{msg.senderName}</p>
                    )}
                    
                    {/* Reply message format seperti WhatsApp */}
                    {msg.replyToId && (
                      <div className="bg-black/30 rounded-md p-2 mb-2 border-l-4 border-[#8ba742]">
                        <div className="text-xs font-medium text-[#8ba742] mb-1">
                          {(() => {
                            console.log(`[Reply Debug] Message ${msg.id} has replyToId: ${msg.replyToId}`);
                            console.log(`[Reply Debug] All messages:`, allMessages);
                            
                            const repliedMessage = allMessages.find((m: any) => m.id === msg.replyToId);
                            console.log(`[Reply Debug] Found replied message:`, repliedMessage);
                            
                            return repliedMessage?.senderName || 'Unknown User';
                          })()}
                        </div>
                        <div className="text-xs text-gray-300 opacity-90">
                          {(() => {
                            const repliedMessage = allMessages.find((m: any) => m.id === msg.replyToId);
                            
                            if (repliedMessage?.hasAttachment) {
                              return `📎 ${repliedMessage.attachmentName || 'File'}`;
                            }
                            return repliedMessage?.content || 'Pesan tidak ditemukan';
                          })()}
                        </div>
                      </div>
                    )}
                    
                    {/* Tampilkan isi pesan jika bukan pesan suara */}
                    {!(msg.hasAttachment && msg.attachmentType === 'audio') && (
                      <p className="text-sm whitespace-pre-wrap break-words">{msg.content}</p>
                    )}
                    
                    {/* Render attachment jika ada */}
                    {msg.hasAttachment && (
                      <>
                        {/* Pesan audio ditampilkan dengan tampilan militer hijau sesuai gambar */}
                        {msg.attachmentType === 'audio' ? (
                          <SimpleAudioPlayer 
                            messageId={msg.id}
                            timestamp={msg.timestamp}
                            audioUrl={msg.attachmentUrl ? msg.attachmentUrl : `/uploads/voice_note_${msg.id}.webm`}
                          />
                        ) : (
                          <div 
                            className="overflow-hidden" 
                            style={{ 
                              maxWidth: '100%',
                              width: '100%',
                              display: 'flex',
                              justifyContent: 'center'
                            }}
                          >
                            <MessageAttachment 
                              attachmentType={msg.attachmentType || 'document'} 
                              attachmentUrl={msg.attachmentUrl} 
                              attachmentName={msg.attachmentName || 'file'} 
                              attachmentSize={msg.attachmentSize}
                              onImageClick={setSelectedImageModal}
                            />
                          </div>
                        )}
                      </>
                    )}
                    
                    {/* Message action buttons - simplified approach */}
                    <div className="absolute right-2 top-1 flex space-x-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      <Button 
                        variant="ghost" 
                        size="sm"
                        className="h-6 w-6 p-0 hover:bg-[#444444] text-white"
                        onClick={() => {
                          console.log("REPLY BUTTON CLICKED - Setting reply to message:", msg);
                          console.log("Current replyToMessage state:", replyToMessage);
                          setReplyToMessage(msg);
                          console.log("After setting reply, new state should be:", msg);
                          
                          setTimeout(() => {
                            const input = document.getElementById("message-input");
                            if (input) {
                              input.focus();
                              console.log("Input focused successfully");
                            }
                          }, 100);
                        }}
                        title="Balas"
                      >
                        <Reply className="h-3 w-3" />
                      </Button>
                      <Button 
                        variant="ghost" 
                        size="sm"
                        className="h-6 w-6 p-0 hover:bg-[#444444] text-white"
                        onClick={() => {
                          setSelectedMessage(msg);
                          setIsForwardDialogOpen(true);
                        }}
                        title="Teruskan"
                      >
                        <Forward className="h-3 w-3" />
                      </Button>
                      <Button 
                        variant="ghost" 
                        size="sm"
                        className="h-6 w-6 p-0 hover:bg-[#444444] text-red-400 hover:text-red-300"
                        onClick={() => {
                          setSelectedMessage(msg);
                          setIsDeleteDialogOpen(true);
                        }}
                        title="Hapus"
                      >
                        <Trash className="h-3 w-3" />
                      </Button>
                    </div>
                    <div className="flex justify-end items-center mt-1 space-x-1">
                      {msg.classification && (
                        <div className="flex items-center">
                          <Shield className="h-3 w-3 text-[#a6c455] mr-1" />
                          <span className="text-[10px] text-[#a6c455]">{msg.classification}</span>
                        </div>
                      )}
                      <span className="text-[10px] text-gray-300">
                        {formatMessageTime(msg.timestamp)}
                      </span>
                      {isOwnMessage && <MessageStatusIcon status={getMessageStatus(msg)} />}
                    </div>
                  </div>
                </div>
              );
              })}
            </div>
          );
        })}

        {/* Show empty state only when data is loaded but no messages */}
        {!isError && messagesData && messages.length === 0 && (
          <div className="flex flex-col items-center justify-center h-full text-center p-4">
            <Shield className="h-12 w-12 text-[#a6c455] mb-3" />
            <h3 className="text-[#a6c455] text-lg font-medium mb-1">Saluran Komunikasi Aman</h3>
            <p className="text-gray-400 text-sm max-w-md">
              Komunikasi aman point-to-point dengan enkripsi militer. Pesan Anda dilindungi dengan tingkat keamanan tertinggi.
            </p>
          </div>
        )}
        
        <div ref={messagesEndRef} />
      </div>
      
      {/* Message input - positioned fixed for mobile */}
      <div className="border-t border-[#333333] p-3 bg-[#1a1a1a] fixed bottom-0 left-0 right-0 z-10">
        <form onSubmit={handleSendMessage} className="flex flex-col">
          {/* Show reply preview if replying to a message - WhatsApp style */}
          {replyToMessage && (
            <div className="flex items-center bg-[#212121] rounded-lg p-3 mb-3 border-l-4 border-[#8ba742] mx-2">
              <div className="flex-1 min-w-0">
                <div className="flex items-center text-[#a6c455] text-sm font-medium mb-1">
                  <CornerDownRight className="h-4 w-4 mr-2" />
                  <span>Membalas {replyToMessage.senderId === user?.id ? 'diri sendiri' : replyToMessage.senderName}</span>
                </div>
                {replyToMessage.hasAttachment ? (
                  <div className="flex items-center text-sm text-gray-300">
                    <span className="text-[#8ba742] mr-2">📎</span>
                    <span className="truncate">{replyToMessage.attachmentName || 'File'}</span>
                  </div>
                ) : (
                  <p className="text-sm text-gray-300 truncate">{replyToMessage.content || '<Pesan kosong>'}</p>
                )}
              </div>
              <Button 
                type="button"
                variant="ghost" 
                size="sm"
                className="text-gray-400 hover:text-white h-8 w-8 p-0 ml-2 shrink-0"
                onClick={() => {
                  console.log("Canceling reply");
                  setReplyToMessage(null);
                }}
              >
                <X className="h-4 w-4" />
              </Button>
            </div>
          )}
          
          {/* Show attachment preview if any */}
          {attachment && (
            <div className="flex items-center justify-between mb-2 bg-[#2a2a2a] p-2 rounded">
              <div className="flex items-center space-x-2">
                <span className="text-sm text-white truncate max-w-[200px]">
                  {attachment.name}
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setAttachment(null)}
                className="text-gray-400 hover:text-white h-6 w-6 p-0"
              >
                <span className="sr-only">Cancel</span>
                <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4">
                  <line x1="18" y1="6" x2="6" y2="18"></line>
                  <line x1="6" y1="6" x2="18" y2="18"></line>
                </svg>
              </Button>
            </div>
          )}
          
          {isVoiceRecording || voiceAttachment ? (
            <VoiceRecorder
              onSendAudio={handleVoiceRecordingComplete}
              onCancel={handleCancelVoiceRecording}
            />
          ) : (
            <div className="flex items-center space-x-2">
              <AttachmentUploader onFileUploaded={handleFileUploaded} />
              
              <Input
                id="message-input"
                ref={(el) => {
                  // Store the input element reference
                  if (el) {
                    (window as any).messageInputRef = el;
                  }
                }}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                placeholder={replyToMessage ? "Ketik balasan..." : "Ketik pesan..."}
                className="flex-1 bg-[#252525] border-[#444444] text-white placeholder-gray-500 focus-visible:ring-[#4d5d30]"
              />
              
              {/* Tombol rekam suara */}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="text-[#a6c455]"
                onClick={handleStartVoiceRecording}
              >
                <Mic className="h-5 w-5" />
              </Button>
              
              <Button 
                type="submit"
                disabled={(!message.trim() && !attachment && !voiceAttachment) || sendMessageMutation.isPending}
                variant="ghost"
                size="icon"
                className="text-[#a6c455]"
              >
                <Send className="h-5 w-5" />
              </Button>
            </div>
          )}
        </form>
      </div>

      {/* Group Management Dialog */}
      {isGroupManagementOpen && chatData && user && (
        <GroupManagementMobile
          groupId={chatId}
          groupName={chatData.name}
          onClose={() => setIsGroupManagementOpen(false)}
          currentUserId={user.id}
        />
      )}

      {/* Image Modal Fullscreen */}
      {selectedImageModal && (
        <div 
          className="fixed inset-0 bg-black bg-opacity-90 flex items-center justify-center z-50"
          onClick={() => setSelectedImageModal(null)}
        >
          <div className="relative max-w-full max-h-full p-4">
            <Button
              className="absolute top-2 right-2 bg-black bg-opacity-50 hover:bg-opacity-70 text-white border-none z-10"
              size="sm"
              onClick={() => setSelectedImageModal(null)}
            >
              <X className="w-4 h-4" />
            </Button>
            <img 
              src={selectedImageModal} 
              alt="Chat image" 
              className="max-w-full max-h-full object-contain rounded-lg"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}
    </div>
  );
}