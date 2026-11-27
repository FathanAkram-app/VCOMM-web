import { useState, useEffect } from "react";
import { MessageSquare, MoreVertical, PlusIcon, Trash } from "lucide-react";
import { 
  DropdownMenu, 
  DropdownMenuContent, 
  DropdownMenuItem, 
  DropdownMenuTrigger 
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { useQuery } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";

// Interface untuk item chat
export interface ChatItem {
  id: number;
  name: string;
  isGroup: boolean;
  isOnline?: boolean;
  members?: number;
  unread?: number;
  lastMessage?: string;
  lastMessageTime?: string;
  otherUserId?: number;
}

// Props untuk komponen chat list
interface ChatListProps {
  activeChat?: { id: number; isGroup: boolean } | null;
  onSelectChat?: (id: number, isGroup: boolean) => void;
  onChatDeleted?: (id: number, isGroup: boolean) => void;
  onClearChatHistory?: (id: number, isGroup: boolean) => Promise<void>;
  onCreateGroup?: () => void;
}

// Format tanggal untuk tampilan
const formatLastMessageTime = (isoDate: string) => {
  try {
    const date = new Date(isoDate);
    return date.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
  } catch (e) {
    return "";
  }
};

// Fungsi untuk membatasi teks maksimal 20 karakter
const truncateText = (text: string, maxLength: number = 20) => {
  if (!text) return "";
  if (text.length <= maxLength) return text;
  return text.substring(0, maxLength) + "...";
};

// Komponen utama
export default function ChatList({
  activeChat,
  onSelectChat,
  onChatDeleted,
  onClearChatHistory,
  onCreateGroup
}: ChatListProps) {
  const { user } = useAuth();
  const [isLoadingChats, setIsLoadingChats] = useState(false);
  const [chatItems, setChatItems] = useState<ChatItem[]>([]);
  const [onlineUserIds, setOnlineUserIds] = useState<Set<number>>(new Set());
  
  // Pindahkan SEMUA hooks ke level atas komponen
  const { data: conversations, isLoading, refetch: refetchConversations } = useQuery({
    queryKey: ['/api/conversations'],
    enabled: !!user,
    refetchInterval: false, // Disable auto refetch to avoid conflicts
  });
  
  const { data: allUsers } = useQuery({
    queryKey: ['/api/all-users'],
    enabled: !!user,
  });
  
  // The other participant of a direct chat. The server sends it (otherUserId); the ids in a
  // "Direct Chat X-Y" name are only meaningful on the site that created the chat, so the name is
  // read only for chats created here, by servers that do not send otherUserId yet.
  const getPartnerId = (conversation: any): number | undefined => {
    if (conversation.isGroup || !user) return undefined;
    if (typeof conversation.otherUserId === 'number') return conversation.otherUserId;
    if (conversation.homeSite) return undefined;
    const match = (conversation.name || '').match(/Direct Chat (\d+)-(\d+)/);
    if (!match) return undefined;
    const [, id1, id2] = match;
    return parseInt(id1) === user.id ? parseInt(id2) : parseInt(id1);
  };

  const getPartnerName = (conversation: any, partnerId: number | undefined): string => {
    const partner = Array.isArray(allUsers) ? allUsers.find((u: any) => u.id === partnerId) : undefined;
    return partner?.callsign || partner?.fullName || conversation.otherUserCallsign || conversation.name || 'Chat';
  };
  
  // Real-time WebSocket handler for ChatList updates
  useEffect(() => {
    console.log('📋 CHATLIST: Setting up WebSocket message listeners');
    
    const handleChatListUpdate = (event: CustomEvent) => {
      try {
        const message = event.detail;
        console.log('📋 CHATLIST: Received WebSocket message:', message);
        
        if (message.type === 'new_message') {
          console.log('📋 CHATLIST: New message received, updating conversation list and sorting');
          
          // Force refresh conversation list to show new message and update unread count
          queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
          refetchConversations();
          
          // Also trigger immediate sort for current chatItems if available
          setChatItems(prevItems => {
            if (!prevItems.length) return prevItems;
            
            const updatedItems = [...prevItems];
            const messageConversationId = message.payload?.conversationId;
            
            // Find and update the chat item if it exists
            const chatIndex = updatedItems.findIndex(chat => chat.id === messageConversationId);
            if (chatIndex >= 0) {
              // Move this chat to the top and update last message info. Only a message from
              // someone else, in a chat that is not open, adds to its unread count (the server
              // count from the refetch above stays the reference).
              const fromOther = message.payload?.senderId !== user?.id;
              const isOpen = activeChat?.id === messageConversationId;
              const updatedChat = {
                ...updatedItems[chatIndex],
                lastMessage: message.payload?.content || 'New message',
                lastMessageTime: message.payload?.timestamp || new Date().toISOString(),
                unread: (updatedItems[chatIndex].unread || 0) + (fromOther && !isOpen ? 1 : 0)
              };
              
              // Remove from current position and add to top
              updatedItems.splice(chatIndex, 1);
              updatedItems.unshift(updatedChat);
            }
            
            return updatedItems;
          });
        }
      } catch (error) {
        console.error('📋 CHATLIST: Error processing WebSocket message:', error);
      }
    };
    
    // Listen for chatlist-specific updates
    window.addEventListener('chatlist-update', handleChatListUpdate as EventListener);
    
    // Also listen for general WebSocket messages as fallback
    window.addEventListener('websocket-message', handleChatListUpdate as EventListener);
    window.addEventListener('new-message-realtime', handleChatListUpdate as EventListener);
    
    return () => {
      console.log('📋 CHATLIST: Removing WebSocket event listeners');
      window.removeEventListener('chatlist-update', handleChatListUpdate as EventListener);
      window.removeEventListener('websocket-message', handleChatListUpdate as EventListener);
      window.removeEventListener('new-message-realtime', handleChatListUpdate as EventListener);
    };
  }, [refetchConversations, activeChat?.id, user?.id]);

  // Seed online status from the users list (each user is enriched with a live
  // 'online'/'offline' status by /api/all-users).
  useEffect(() => {
    if (allUsers && Array.isArray(allUsers)) {
      const online = new Set<number>();
      allUsers.forEach((u: any) => {
        if (u.status === 'online') online.add(u.id);
      });
      setOnlineUserIds(online);
    }
  }, [allUsers]);

  // Keep online status live: CallContext re-broadcasts WebSocket 'user_status'
  // events (sent on connect/disconnect) as 'websocket-message' custom events.
  useEffect(() => {
    const handleUserStatus = (event: CustomEvent) => {
      const message = event.detail;
      // Who is online, sent by the server after every reconnect (events missed meanwhile are lost)
      if (message?.type === 'presence_snapshot' && Array.isArray(message.payload?.online)) {
        setOnlineUserIds(new Set<number>(message.payload.online.map(Number)));
        return;
      }
      if (message?.type !== 'user_status' || !message.payload) return;
      const { userId, status } = message.payload;
      setOnlineUserIds(prev => {
        const next = new Set(prev);
        if (status === 'online') next.add(userId);
        else next.delete(userId);
        return next;
      });
    };
    window.addEventListener('websocket-message', handleUserStatus as EventListener);
    return () => {
      window.removeEventListener('websocket-message', handleUserStatus as EventListener);
    };
  }, []);

  // Load chat list dari API
  useEffect(() => {
    if (isLoading) {
      setIsLoadingChats(true);
      return;
    }
    
    if (conversations && Array.isArray(conversations) && conversations.length > 0) {
      // Debug untuk lihat struktur data percakapan
      console.log('Contoh data percakapan dari server:', conversations[0]);
      
      // Filter percakapan berdasarkan aturan:
      // 1. Grup chat selalu ditampilkan jika pengguna adalah anggota grup tersebut
      // 2. Direct chat selalu ditampilkan jika pengguna adalah anggota percakapan tersebut
      const chatsFiltered = conversations;
      
      const formattedChats = chatsFiltered.map((conversation: any) => {
        const otherUserId = getPartnerId(conversation);
        let name = conversation.isGroup ? (conversation.name || 'Unnamed Chat') : getPartnerName(conversation, otherUserId);
        if (!conversation.isGroup && name.toLowerCase() === user?.callsign?.toLowerCase()) {
          name = "Chat dengan diri sendiri";
        }
        return {
          id: conversation.id,
          name,
          isGroup: conversation.isGroup,
          members: conversation.memberCount || 2,
          lastMessage: typeof conversation.lastMessage === 'string'
            ? conversation.lastMessage
            : (conversation.lastMessage?.content || ''),
          lastMessageTime: conversation.lastMessageTime || conversation.updatedAt,
          unread: conversation.unreadCount || 0,
          isOnline: false,
          otherUserId,
        };
      });
      
      // Sort chat berdasarkan waktu pesan terakhir (terbaru di atas)
      const sortedChats = formattedChats.sort((a, b) => {
        // Chat dengan pesan yang tidak ada diberi prioritas rendah
        if (!a.lastMessageTime && !b.lastMessageTime) return 0;
        if (!a.lastMessageTime) return 1;
        if (!b.lastMessageTime) return -1;
        
        // Sort berdasarkan timestamp terbaru
        const dateA = new Date(a.lastMessageTime);
        const dateB = new Date(b.lastMessageTime);
        return dateB.getTime() - dateA.getTime();
      });
      
      setChatItems(sortedChats);
    } else {
      setChatItems([]);
    }
    
    setIsLoadingChats(false);
  }, [conversations, isLoading, allUsers, user]);
  
  // Handler untuk memilih chat
  const handleSelectChat = (id: number, isGroup: boolean) => {
    if (onSelectChat) {
      onSelectChat(id, isGroup);
    }
  };
  
  // Handler untuk menghapus chat
  const handleDeleteChat = (id: number, isGroup: boolean, e: React.MouseEvent) => {
    e.stopPropagation();
    if (onChatDeleted) {
      onChatDeleted(id, isGroup);
    }
  };
  
  // Handler untuk membuat chat baru
  const handleNewChat = () => {
    if (onCreateGroup) {
      onCreateGroup();
    }
  };
  
  // Render loading state
  if (isLoadingChats) {
    return (
      <div className="flex flex-col h-full items-center justify-center p-4 space-y-4">
        <div className="animate-pulse flex flex-col w-full space-y-3">
          <div className="h-10 bg-[#292929] rounded w-3/4"></div>
          <div className="h-10 bg-[#292929] rounded w-full"></div>
          <div className="h-10 bg-[#292929] rounded w-5/6"></div>
        </div>
      </div>
    );
  }
  
  // Render empty state
  if (!chatItems || chatItems.length === 0) {
    return (
      <div className="flex flex-col h-full items-center justify-center p-4 space-y-4">
        <MessageSquare className="w-12 h-12 text-[#a6c455]" />
        <p className="text-gray-400 text-center">Belum ada komunikasi yang tersedia</p>
        <Button onClick={handleNewChat} variant="outline" className="mt-2 bg-[#4d5d30] text-white hover:bg-[#5a6b38] border-none">
          <PlusIcon className="h-4 w-4 mr-2" />
          Komunikasi Baru
        </Button>
      </div>
    );
  }
  
  // Deduplikasi chat items
  // Pertama, ambil chat group
  const groupChats = chatItems.filter(chat => chat.isGroup);
  
  // Kemudian ambil direct chats tanpa duplikasi nama
  const uniqueUserNames = new Set();
  const uniqueDirectChats: ChatItem[] = [];
  
  // Filter direct chats
  chatItems.filter(chat => !chat.isGroup).forEach(chat => {
    // Nama chat sudah diubah di useEffect
    const lowerName = (chat.name || '').toLowerCase();
    if (lowerName && !uniqueUserNames.has(lowerName)) {
      uniqueUserNames.add(lowerName);
      uniqueDirectChats.push(chat);
    }
  });
  
  // Gabungkan keduanya untuk tampilan final
  const finalChatList = [...groupChats, ...uniqueDirectChats];
  
  // Render chat list
  return (
    <div className="flex flex-col h-full bg-[#171717]">
      <div className="flex-1 overflow-y-auto">
        {finalChatList.map((chat) => (
          <div 
            key={`${chat.isGroup ? 'group' : 'direct'}-${chat.id}`}
            className={`flex items-center p-3 border-b border-[#333333] cursor-pointer hover:bg-[#222222] transition-colors ${
              activeChat && activeChat.id === chat.id && activeChat.isGroup === chat.isGroup
                ? "bg-[#222222]"
                : ""
            }`}
            onClick={() => handleSelectChat(chat.id, chat.isGroup)}
          >
            {/* Avatar/Icon */}
            <div className="relative flex-shrink-0">
              <div className={`w-10 h-10 rounded-full flex items-center justify-center ${
                chat.isGroup ? "bg-[#4d5d30]" : "bg-[#5a6b38]"
              }`}>
                {chat.isGroup ? (
                  <span className="text-white text-xs font-semibold">
                    {chat.members || 2}
                  </span>
                ) : (
                  <span className="text-white text-xs font-semibold">
                    {chat.name.substring(0, 2).toUpperCase()}
                  </span>
                )}
              </div>
              
              {/* Online/offline indicator (direct chats only) */}
              {!chat.isGroup && (
                <div
                  className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-[#171717] ${
                    chat.otherUserId && onlineUserIds.has(chat.otherUserId)
                      ? 'bg-green-500'
                      : 'bg-gray-500'
                  }`}
                  title={chat.otherUserId && onlineUserIds.has(chat.otherUserId) ? 'Online' : 'Offline'}
                ></div>
              )}
            </div>
            
            {/* Chat details */}
            <div className="ml-3 flex-1 min-w-0">
              <div className="flex justify-between items-center mb-1">
                <div className="flex-1 min-w-0">
                  <h3 className="text-white font-medium">
                    {truncateText(chat.name, 20)}
                    {chat.isGroup && 
                      <span className="ml-2 text-xs font-normal text-gray-400">
                        ({chat.members})
                      </span>
                    }
                  </h3>
                </div>
                <span className="text-xs text-gray-400 flex-shrink-0 ml-2 w-12 text-right">
                  {chat.lastMessageTime ? formatLastMessageTime(chat.lastMessageTime) : ""}
                </span>
              </div>
              
              <div className="flex justify-between items-center">
                <div className="flex-1 min-w-0">
                  <p className="text-gray-400 text-sm">
                    {chat.lastMessage && chat.lastMessage.includes("Pesan Suara") ? (
                      <span className="inline-flex items-center">
                        <span className="text-green-500 mr-1">🔊</span>
                        <span className="text-gray-300">Pesan Suara</span>
                      </span>
                    ) : (
                      truncateText(chat.lastMessage || "Belum ada pesan", 20)
                    )}
                  </p>
                </div>
                
                {chat.unread && chat.unread > 0 ? (
                  <span className="bg-[#4d5d30] text-white text-xs rounded-full w-5 h-5 flex items-center justify-center flex-shrink-0 ml-2">
                    {chat.unread}
                  </span>
                ) : null}
              </div>
            </div>
            
            {/* Actions dropdown */}
            <div onClick={(e) => e.stopPropagation()} className="flex-shrink-0 w-8 ml-2">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8 text-[#8d9c6b] hover:text-white">
                    <MoreVertical className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56 bg-[#1e1e1e] border-[#3d5040] text-[#e4e6e3]">
                  <DropdownMenuItem 
                    className="hover:bg-[#3d5040] cursor-pointer focus:bg-[#3d5040] focus:text-white"
                    onClick={(e) => {
                      e.stopPropagation();
                      // Feature: Bersihkan riwayat chat (hanya untuk user ini)
                      const confirmMessage = chat.isGroup 
                        ? `Bersihkan Chat Pribadi\n\nApakah Anda yakin ingin menghapus semua pesan dalam grup "${chat.name}" dari tampilan Anda?\n\n✓ Chat akan kosong untuk Anda saja\n✓ Anggota lain masih bisa melihat semua pesan\n✓ Pesan baru akan tetap terlihat normal\n\nTindakan ini tidak dapat dibatalkan.`
                        : `Bersihkan Chat Pribadi\n\nApakah Anda yakin ingin menghapus semua pesan dengan "${chat.name}" dari tampilan Anda?\n\n✓ Chat akan kosong untuk Anda saja\n✓ ${chat.name} masih bisa melihat semua pesan\n✓ Pesan baru akan tetap terlihat normal\n\nTindakan ini tidak dapat dibatalkan.`;
                      
                      if (confirm(confirmMessage)) {
                        if (onClearChatHistory) {
                          // Set loading state untuk indikasi proses berlangsung
                          setIsLoadingChats(true);
                          
                          onClearChatHistory(chat.id, chat.isGroup).then(() => {
                            // Force refetch conversations untuk update UI
                            refetchConversations();
                          }).finally(() => {
                            // Reset loading setelah proses selesai
                            setIsLoadingChats(false);
                          });
                        }
                      }
                    }}
                  >
                    <MessageSquare className="mr-2 h-4 w-4" />
                    Bersihkan Chat Saya
                  </DropdownMenuItem>
                  
                  <DropdownMenuItem 
                    className="text-red-500 cursor-pointer hover:bg-[#3d5040] focus:bg-[#3d5040] focus:text-red-400"
                    onClick={(e) => {
                      e.stopPropagation();
                      const confirmMessage = chat.isGroup 
                        ? `Sembunyikan Grup\n\nApakah Anda yakin ingin menyembunyikan grup "${chat.name}" dari daftar chat Anda?\n\n✓ Grup akan hilang dari daftar chat Anda\n✓ Semua riwayat chat tetap tersimpan aman\n✓ Anda masih anggota grup ini\n✓ Dapat diakses kembali melalui halaman Personel\n\nGrup tidak akan terhapus dari sistem.`
                        : `Sembunyikan Chat\n\nApakah Anda yakin ingin menyembunyikan chat dengan "${chat.name}" dari daftar Anda?\n\n✓ Chat akan hilang dari daftar chat Anda\n✓ Semua riwayat chat tetap tersimpan aman\n✓ Dapat diakses kembali melalui halaman Personel\n✓ ${chat.name} tidak akan tahu chat disembunyikan\n\nChat tidak akan terhapus dari sistem.`;
                      
                      if (confirm(confirmMessage)) {
                        handleDeleteChat(chat.id, chat.isGroup, e as React.MouseEvent);
                      }
                    }}
                  >
                    <Trash className="mr-2 h-4 w-4" />
                    Sembunyikan {chat.isGroup ? "Grup" : "Chat"}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        ))}
      </div>
      
      {/* New chat button */}
      <div className="p-3 border-t border-[#333333]">
        <Button onClick={handleNewChat} variant="outline" className="w-full bg-[#4d5d30] hover:bg-[#5a6b38] text-white border-none">
          <PlusIcon className="h-4 w-4 mr-2" />
          Komunikasi Baru
        </Button>
      </div>
    </div>
  );
}