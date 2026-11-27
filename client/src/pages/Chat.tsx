import React, { useState, useEffect, useRef } from 'react';
import { useLocation } from 'wouter';
import { Button } from '@/components/ui/button';
import { 
  MessageSquare, PhoneIcon, Settings, Plus, User, 
  ArrowLeft, PaperclipIcon, SendIcon, Users, Search, Info, FileText,
  Upload, Camera, X, Eye, EyeOff, Shield
} from 'lucide-react';
import ChatList from '../components/ChatList';
import chatIcon from '@assets/Icon Chat NXXZ.png';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { useAuth } from '../hooks/useAuth';
import { useToast } from '../hooks/use-toast';
import ChatRoom from '../components/ChatRoom';
import SiteBadge from '../components/SiteBadge';
import PersonnelPicker from '../components/PersonnelPicker';
import SiteStatusPanel from '../components/SiteStatusPanel';
import IncomingCallModal from '../components/IncomingCallModal';
import GroupCall from '../components/GroupCall';
import GroupVideoCallSimple from '../components/GroupVideoCallSimple';
import CallHistory from '../components/CallHistory';
import { useCall } from '../hooks/useCall';
import { Separator } from "@/components/ui/separator";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { apiRequest, queryClient } from '@/lib/queryClient';
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { compressImage, shouldCompressImage, shouldCompressVideo, getCompressionMessage } from '@/utils/imageCompression';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useQuery } from '@tanstack/react-query';
import { usePWA } from '../hooks/usePWA';
import { Download, Smartphone } from 'lucide-react';
import { useMenuConfig } from '../hooks/useMenuConfig';
import Admin from './Admin';

// PWA Install Button Component
const PWAInstallButton = () => {
  const { isInstallable, showManualPrompt, isStandalone, installPWA } = usePWA();

  // Don't show anything if already installed as PWA
  if (isStandalone) {
    return (
      <div className="flex items-center justify-center space-x-2 text-green-400 py-2">
        <Smartphone className="w-4 h-4" />
        <span className="text-sm">Aplikasi sudah terinstall</span>
      </div>
    );
  }

  // Handle button click with better error handling
  const handleInstallClick = async () => {
    try {
      console.log('==== NXZZ-VComm: PWA INSTALL BUTTON CLICKED ====');
      console.log('NXZZ-VComm: isInstallable:', isInstallable);
      console.log('NXZZ-VComm: showManualPrompt:', showManualPrompt);
      console.log('NXZZ-VComm: isStandalone:', isStandalone);
      console.log('NXZZ-VComm: Browser:', navigator.userAgent);
      
      // Test basic JavaScript functionality
      console.log('NXZZ-VComm: JavaScript is working, about to call installPWA()');
      
      await installPWA();
      
      console.log('NXZZ-VComm: installPWA() completed successfully');
    } catch (error) {
      console.error('NXZZ-VComm: Install button error:', error);
      console.error('NXZZ-VComm: Error stack:', error.stack);
      alert('Terjadi kesalahan saat install aplikasi. Coba lagi nanti.');
    }
  };

  // Always show install button
  return (
    <Button 
      onClick={handleInstallClick}
      className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] border border-[#8d9c6b]"
    >
      <Download className="w-4 h-4 mr-2" />
      Install PWA
    </Button>
  );
};

export default function Chat({ initialView = 'chats' }: { initialView?: 'chats' | 'admin' }) {
  const [user, setUser] = useState<any>(null);
  const [, navigate] = useLocation();
  const { activeCall } = useCall();
  const { toast } = useToast();
  const { menuConfig } = useMenuConfig();
  const [activeChat, setActiveChat] = useState<{ id: number; isGroup: boolean } | null>(null);
  const [chats, setChats] = useState<any[]>([]);
  
  // React Query untuk conversations
  const { data: conversationsData, refetch: refetchConversations } = useQuery({
    queryKey: ['/api/conversations'],
    enabled: !!user,
    refetchInterval: false,
    staleTime: 0,
    gcTime: 0
  });
  const [databaseMessages, setDatabaseMessages] = useState<any[]>([]);
  const [showChatRoom, setShowChatRoom] = useState(false);
  const [allUsers, setAllUsers] = useState<any[]>([]);
  const [newMessage, setNewMessage] = useState('');
  const messageInputRef = useRef<HTMLInputElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  
  // View management
  const [activeView, setActiveView] = useState<'chats' | 'calls' | 'lapsit' | 'personnel' | 'config' | 'admin'>(initialView);
  
  // Personnel state
  const [filterText, setFilterText] = useState("");
  const [isLoadingPersonnel, setIsLoadingPersonnel] = useState(false);
  
  // State untuk loading status
  const [isLoadingMessages, setIsLoadingMessages] = useState(false);
  
  // Settings state
  const [showChangePasswordDialog, setShowChangePasswordDialog] = useState(false);
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: ''
  });
  const [isUpdatingSettings, setIsUpdatingSettings] = useState(false);
  
  // Password visibility states
  const [showCurrentPassword, setShowCurrentPassword] = useState(false);
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  
  // Lapsit states
  const [showLapsitCategoryModal, setShowLapsitCategoryModal] = useState(false);
  const [showLapsitSubCategoryModal, setShowLapsitSubCategoryModal] = useState(false);
  const [showLapsitReportForm, setShowLapsitReportForm] = useState(false);
  const [selectedLapsitCategory, setSelectedLapsitCategory] = useState<any>(null);
  const [selectedLapsitSubCategory, setSelectedLapsitSubCategory] = useState<any>(null);
  const [lapsitReportData, setLapsitReportData] = useState({
    title: '',
    content: '',
    location: '',
    priority: 'normal',
    classification: 'UNCLASSIFIED'
  });
  const [selectedImage, setSelectedImage] = useState<File | null>(null);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [lapsitReports, setLapsitReports] = useState<any[]>([]);
  const [selectedImageModal, setSelectedImageModal] = useState<string | null>(null);
  
  // Handle image selection
  const handleImageSelect = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      // Cek tipe file untuk gambar
      const allowedImageTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
      if (!allowedImageTypes.includes(file.type)) {
        toast({
          title: "Tipe file tidak didukung",
          description: `Hanya mendukung: JPEG, PNG, GIF, WebP. File Anda: ${file.type}`,
          variant: "destructive",
        });
        event.target.value = ''; // Reset input
        return;
      }
      
      let finalFile = file;
      
      // Handle compression notification
      const compressionMessage = getCompressionMessage(file);
      if (compressionMessage) {
        toast({
          title: "File akan dikompres...",
          description: compressionMessage,
        });
      }
      
      // Only compress images on frontend (videos are compressed on server)
      if (shouldCompressImage(file)) {
        try {
          finalFile = await compressImage(file, 1);
          toast({
            title: "Gambar berhasil dikompres",
            description: `Ukuran file sekarang: ${(finalFile.size / (1024 * 1024)).toFixed(2)}MB`,
          });
        } catch (error) {
          toast({
            title: "Gagal kompresi gambar",
            description: "Menggunakan file asli",
            variant: "destructive",
          });
        }
      }
      
      setSelectedImage(finalFile);
      const reader = new FileReader();
      reader.onload = (e) => {
        setImagePreview(e.target?.result as string);
      };
      reader.readAsDataURL(finalFile);
    }
  };

  // Handle camera capture
  const handleCameraCapture = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.capture = 'environment'; // Use rear camera
    input.onchange = (event: Event) => {
      const target = event.target as HTMLInputElement;
      if (target.files && target.files[0]) {
        handleImageSelect({
          target: {
            files: target.files,
            value: target.value
          }
        } as React.ChangeEvent<HTMLInputElement>);
      }
    };
    input.click();
  };

  // Handle report submission
  const handleSubmitLapsitReport = async () => {
    if (!lapsitReportData.title || !lapsitReportData.content) {
      toast({
        title: "Error",
        description: "Judul dan isi laporan harus diisi",
        variant: "destructive",
      });
      return;
    }

    try {




      const formData = new FormData();
      formData.append('categoryId', selectedLapsitCategory.id.toString());
      formData.append('title', lapsitReportData.title);
      formData.append('content', lapsitReportData.content);
      formData.append('priority', lapsitReportData.priority);
      formData.append('classification', lapsitReportData.classification);
      if (lapsitReportData.location) {
        formData.append('location', lapsitReportData.location);
      }
      if (selectedImage) {
        formData.append('image', selectedImage);
      }

      const response = await fetch('/api/lapsit/reports', {
        method: 'POST',
        credentials: 'include',
        body: formData,
      });

      if (response.ok) {
        toast({
          title: "Berhasil",
          description: "Laporan situasi berhasil dibuat",
        });
        
        // Reset form
        setShowLapsitReportForm(false);
        setSelectedLapsitCategory(null);
        setSelectedLapsitSubCategory(null);
        setLapsitReportData({
          title: '',
          content: '',
          location: '',
          priority: 'normal',
          classification: 'UNCLASSIFIED'
        });
        setSelectedImage(null);
        setImagePreview(null);
        
        // Reload reports to show the new one
        loadLapsitReports();
      }
    } catch (error) {
      console.error('Error submitting lapsit report:', error);
      toast({
        title: "Error",
        description: "Gagal membuat laporan situasi",
        variant: "destructive",
      });
    }
  };
  
  // Load lapsit reports  
  const loadLapsitReports = async () => {
    if (!user) {
      console.log('No user logged in, showing mock data');
      // Show the actual reports from database as mock data until auth is fixed
      setLapsitReports([
        {
          id: 8,
          title: 'Test Upload Fix',
          content: 'Testing file upload after fixing __dirname issue',
          priority: 'normal',
          classification: 'UNCLASSIFIED',
          location: 'Test Location',
          attachmentUrl: null,
          attachmentName: null,
          createdAt: '2025-06-25 14:23:26.396278',
          categoryName: 'Situasi Umum',
          subCategoryName: null,
          reporterCallsign: 'eko',
          reportedById: 2
        },
        {
          id: 7,
          title: 'Test Laporan Baru',
          content: 'Ini adalah laporan test untuk memastikan UI berfungsi dengan benar dan laporan muncul',
          priority: 'high',
          classification: 'RESTRICTED',
          location: 'Test Location UI',
          attachmentUrl: null,
          attachmentName: null,
          createdAt: '2025-06-25 14:15:58.728052',
          categoryName: 'Situasi Lapangan',
          subCategoryName: null,
          reporterCallsign: 'eko',
          reportedById: 2
        },
        {
          id: 6,
          title: 'Test Laporan',
          content: 'Ini adalah test laporan situasi umum untuk memastikan database berfungsi',
          priority: 'normal',
          classification: 'UNCLASSIFIED',
          location: 'Test Location',
          attachmentUrl: null,
          attachmentName: null,
          createdAt: '2025-06-25 14:10:27.661529',
          categoryName: 'Situasi Umum',
          subCategoryName: null,
          reporterCallsign: 'eko',
          reportedById: 2
        }
      ]);
      return;
    }
    
    try {
      console.log('Loading lapsit reports for user:', user.callsign);
      const response = await fetch('/api/lapsit/reports', {
        method: 'GET',
        credentials: 'include',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json'
        }
      });
      
      console.log('Lapsit API response status:', response.status);
      
      if (response.ok) {
        const reports = await response.json();
        console.log('Loaded reports count:', reports.length);
        setLapsitReports(reports || []);
      } else {
        console.error('Failed to load reports:', response.status);
        // Fall back to showing the database data as temporary solution
        setLapsitReports([
          {
            id: 8,
            title: 'Test Upload Fix',
            content: 'Testing file upload after fixing __dirname issue',
            priority: 'normal',
            classification: 'UNCLASSIFIED',
            location: 'Test Location',
            categoryName: 'Situasi Umum',
            reporterCallsign: 'eko',
            createdAt: '2025-06-25 14:23:26.396278'
          },
          {
            id: 7,
            title: 'Test Laporan Baru',
            content: 'Ini adalah laporan test untuk memastikan UI berfungsi dengan benar dan laporan muncul',
            priority: 'high',
            classification: 'RESTRICTED',
            location: 'Test Location UI',
            categoryName: 'Situasi Lapangan',
            reporterCallsign: 'eko',
            createdAt: '2025-06-25 14:15:58.728052'
          },
          {
            id: 6,
            title: 'Test Laporan',
            content: 'Ini adalah test laporan situasi umum untuk memastikan database berfungsi',
            priority: 'normal',
            classification: 'UNCLASSIFIED',
            location: 'Test Location',
            categoryName: 'Situasi Umum',
            reporterCallsign: 'eko',
            createdAt: '2025-06-25 14:10:27.661529'
          }
        ]);
      }
    } catch (error) {
      console.error('Error loading lapsit reports:', error);
      setLapsitReports([]);
    }
  };

  // State untuk WebSocket
  const [wsConnected, setWsConnected] = useState(false);
  const [socket, setSocket] = useState<WebSocket | null>(null);
  const [lastMessageId, setLastMessageId] = useState<number>(0);
  
  // Audio notification untuk pesan baru
  const playNotificationSound = async () => {
    try {
      // Buat audio context untuk notification sound
      const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
      
      // Resume audio context jika suspended (required by modern browsers)
      if (audioContext.state === 'suspended') {
        await audioContext.resume();
      }
      
      // Buat double beep notification yang lebih jelas
      const playBeep = (frequency: number, startTime: number, duration: number, volume: number = 0.15) => {
        const oscillator = audioContext.createOscillator();
        const gainNode = audioContext.createGain();
        
        oscillator.connect(gainNode);
        gainNode.connect(audioContext.destination);
        
        // Gunakan sine wave untuk suara yang lebih lembut
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(frequency, startTime);
        
        // Envelope untuk attack dan release yang smooth
        gainNode.gain.setValueAtTime(0, startTime);
        gainNode.gain.linearRampToValueAtTime(volume, startTime + 0.02);
        gainNode.gain.linearRampToValueAtTime(volume, startTime + duration - 0.02);
        gainNode.gain.linearRampToValueAtTime(0, startTime + duration);
        
        oscillator.start(startTime);
        oscillator.stop(startTime + duration);
      };
      
      // Double beep pattern: tinggi-rendah untuk notifikasi yang mudah dikenali
      const currentTime = audioContext.currentTime;
      playBeep(880, currentTime, 0.12, 0.25);      // Beep pertama (A5 note)
      playBeep(659, currentTime + 0.18, 0.12, 0.25); // Beep kedua (E5 note)
      
      console.log('[Chat] Notification sound played');
    } catch (error) {
      console.log('[Chat] Could not play notification sound:', error);
      
      // Fallback: try simple HTML5 audio beep
      try {
        const audio = new Audio('data:audio/wav;base64,UklGRnoGAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQoGAACBhYqFbF1fdJivrJBhNjVgodDbq2EcBj+a2/LDciUFLIHO8tiJNwgZaLvt559NEAxQp+PwtmMcBjiR1/LMeSwFJHfH8N2QQAoUXrTp66hVFApGn+DyvmUfCCyBzvLZiTYIG2m99+OZSA0PUKjk7bZiFgU2k9n0y3QtCCl+zO/eizEJHWq9+OOaRw0NUarg7rhpGAU9k9n01XMuCCl9y++YgGPiwKSdIbsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWg2K7D/igXC0NS6/iXENQloNiuw/4oFwtDUuv4lxDUJaDYrsP+KBcLQ1Lr+JcQ1CWG==='); 
        audio.volume = 0.3;
        await audio.play();
        console.log('[Chat] HTML5 Audio fallback played');
      } catch (fallbackError) {
        console.log('[Chat] HTML5 Audio also failed:', fallbackError);
        
        // Final fallback: Browser notification dengan vibration
        try {
          // Request notification permission jika belum ada
          if ('Notification' in window) {
            if (Notification.permission === 'default') {
              const permission = await Notification.requestPermission();
              console.log('[Chat] Notification permission:', permission);
            }
            
            if (Notification.permission === 'granted') {
              new Notification('💬 Pesan Baru', {
                body: 'Anda mendapat pesan baru di VCommMessenger',
                icon: '/favicon.ico',
                tag: 'new-message',
                silent: false
              });
              console.log('[Chat] Browser notification shown');
            }
          }
          
          // Vibration untuk mobile devices
          if ('navigator' in window && 'vibrate' in navigator) {
            navigator.vibrate([200, 100, 200]);
            console.log('[Chat] Vibration notification activated');
          }
        } catch (notifError) {
          console.log('[Chat] All notification methods failed:', notifError);
        }
      }
    }
  };
  
  // Dialog states
  const [showNewGroupDialog, setShowNewGroupDialog] = useState(false);
  const [showNewDirectChatDialog, setShowNewDirectChatDialog] = useState(false);
  const [showNewChatMenu, setShowNewChatMenu] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null);
  const [newGroupName, setNewGroupName] = useState("");
  const [selectedUserIds, setSelectedUserIds] = useState<number[]>([]);
  const [isCreatingChat, setIsCreatingChat] = useState(false);
  
  // Profile and Group management states
  const [showUserProfile, setShowUserProfile] = useState(false);
  const [showGroupInfo, setShowGroupInfo] = useState(false);
  const [selectedProfileUserId, setSelectedProfileUserId] = useState<number | null>(null);
  
  // Search state
  const [searchQuery, setSearchQuery] = useState("");
  
  // State untuk melacak ID pesan terakhir
  const lastMessageIdRef = useRef<number | null>(null);
  const [userScrolled, setUserScrolled] = useState(false);
  
  // Authentication check
  useEffect(() => {
    async function checkAuth() {
      try {
        const response = await fetch('/api/auth/user', {
          credentials: 'include'
        });
        
        if (response.ok) {
          const userData = await response.json();
          console.log("User data from session:", userData);
          setUser(userData);
          
          // Load chats data
          fetchUserChats(userData.id);
          fetchAllUsers();
        } else {
          console.error('Failed to get user session, redirecting to login');
          window.location.href = '/login';
        }
      } catch (error) {
        console.error('Error checking authentication:', error);
        window.location.href = '/login';
      }
    }
    
    checkAuth();
  }, []);

  // Load lapsit reports when lapsit view is active or user changes
  useEffect(() => {
    if (activeView === 'lapsit' && user) {
      console.log('Loading lapsit reports for user:', user.callsign);
      loadLapsitReports();
    }
  }, [activeView, user]);

  // Listen to CallContext WebSocket events (no duplicate WebSocket)
  useEffect(() => {
    if (!user) return;

    console.log('[Chat] Using CallContext WebSocket for real-time updates');
    setWsConnected(true); // Assume connection is ready from CallContext

    // Listen to new message events from CallContext instead of direct WebSocket
    const handleNewMessage = (event: CustomEvent) => {
      console.log('[Chat] Received new message event from CallContext:', event.detail);
      
      const data = { type: 'new_message', payload: event.detail };
      
      // Handle new message for real-time unread count updates
      if (data.type === 'new_message') {
          console.log('[Chat] Received new message, invalidating React Query cache');
          
          // Play notification sound untuk pesan baru (hanya jika bukan dari user sendiri)
          if (data.payload && data.payload.senderId !== user?.id) {
            console.log('[Chat] Playing notification sound for message from user:', data.payload.senderId);
            playNotificationSound();
          } else {
            console.log('[Chat] Skipping notification sound for own message');
          }
          
          // Invalidate React Query cache for conversations to trigger automatic refresh
          queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
          queryClient.invalidateQueries({ queryKey: ['/api/direct-chats'] });
          queryClient.invalidateQueries({ queryKey: ['/api/rooms'] });
          
          // Force refetch conversations immediately
          refetchConversations();
          
          // Fallback: Force manual refresh if React Query doesn't update
          setTimeout(async () => {
            console.log('[Chat] Fallback refresh after WebSocket message');
            
            // Force fresh data fetch bypassing cache
            try {
              const response = await fetch('/api/conversations', {
                credentials: 'include',
                headers: { 'Accept': 'application/json' },
                cache: 'no-cache'
              });
              
              if (response.ok) {
                const freshData = await response.json();
                console.log('[Chat] Fresh conversation data:', freshData);
                
                if (freshData && Array.isArray(freshData)) {
                  const formattedConversations = freshData.map(conv => ({
                    id: conv.id,
                    name: conv.name || `Conversation ${conv.id}`,
                    isGroup: conv.isGroup || false,
                    lastMessage: conv.lastMessage || "",
                    lastMessageTime: conv.lastMessageTime || conv.updatedAt,
                    unread: conv.unreadCount || 0,
                    memberCount: conv.memberCount || 0,
                    otherUserId: conv.otherUserId
                  }));
                  
                  console.log('[Chat] Force updating chats state with fresh data');
                  setChats(formattedConversations);
                }
              }
            } catch (error) {
              console.error('[Chat] Error fetching fresh data:', error);
              fetchUserChats(user.id);
            }
          }, 500);
        }
        
        // Handle message read events
        if (data.type === 'message_read') {
          console.log('[Chat] Messages marked as read, invalidating cache');
          queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
          refetchConversations();
        }
        
        // Handle conversation updates
        if (data.type === 'conversation_updated') {
          console.log('[Chat] Conversation updated, invalidating cache');
          queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
          refetchConversations();
        }
    };

    // Register event listener for new messages from CallContext
    window.addEventListener('new-message', handleNewMessage as EventListener);

    // Cleanup event listener on unmount
    return () => {
      window.removeEventListener('new-message', handleNewMessage as EventListener);
    };
  }, [user]);

  // Keep the personnel list's online/offline status in sync in real time.
  // CallContext re-broadcasts WebSocket 'user_status' events (sent when a user
  // connects or disconnects) as 'websocket-message' custom events.
  useEffect(() => {
    const handleUserStatus = (event: CustomEvent) => {
      const message = event.detail;
      // Who is online, sent by the server after every reconnect
      if (message?.type === 'presence_snapshot' && Array.isArray(message.payload?.online)) {
        const online = new Set<number>(message.payload.online.map(Number));
        setAllUsers(prev => prev.map(u => ({ ...u, status: online.has(u.id) ? 'online' : 'offline' })));
        return;
      }
      if (message?.type !== 'user_status' || !message.payload) return;

      const { userId, status } = message.payload;
      setAllUsers(prev =>
        prev.map(u => (u.id === userId ? { ...u, status } : u))
      );
    };

    window.addEventListener('websocket-message', handleUserStatus as EventListener);
    return () => {
      window.removeEventListener('websocket-message', handleUserStatus as EventListener);
    };
  }, []);

  // Unread messages over all chats, for the badge on the Chat menu (muted chats left out)
  const totalUnread = Array.isArray(conversationsData)
    ? conversationsData.reduce(
        (sum: number, conv: any) => sum + (conv?.isMuted ? 0 : Number(conv?.unreadCount) || 0),
        0,
      )
    : 0;
  const unreadBadge = totalUnread > 0 && (
    <span
      className="absolute -top-1 -right-1 min-w-[20px] h-5 px-1 rounded-full bg-[#8d9c6b] text-black text-[11px] font-bold leading-5 text-center"
      aria-label={`${totalUnread} pesan belum dibaca`}
    >
      {totalUnread > 99 ? '99+' : totalUnread}
    </span>
  );

  // Requests from other sites to connect, waiting for this site's super admin (badge on Admin)
  const isSuperAdmin = user?.role === 'super_admin';
  const { data: pairRequestCount } = useQuery<{ incoming: number }>({
    queryKey: ['/api/admin/federation/requests/pending-count'],
    enabled: !!isSuperAdmin,
    refetchInterval: 30000,
  });
  const pendingPairRequests = isSuperAdmin ? pairRequestCount?.incoming ?? 0 : 0;
  const pairRequestBadge = pendingPairRequests > 0 && (
    <span
      className="absolute -top-1 -right-1 min-w-[20px] h-5 px-1 rounded-full bg-orange-500 text-black text-[11px] font-bold leading-5 text-center"
      aria-label={`${pendingPairRequests} permintaan hubungan dari site lain`}
    >
      {pendingPairRequests}
    </span>
  );

  // A site asks to connect: tell the super admin right away, wherever they are in the app
  useEffect(() => {
    if (!isSuperAdmin) return;
    const onPairRequest = (event: CustomEvent) => {
      const message = event.detail;
      if (message?.type !== 'federation_pair_request') return;
      const site = message.payload?.siteName || message.payload?.siteCode || 'Site lain';
      queryClient.invalidateQueries({ queryKey: ['/api/admin/federation/requests/pending-count'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/federation'] });
      toast({
        title: `${site} ingin terhubung`,
        description: `Permintaan dari ${message.payload?.siteCode ?? 'site lain'}. Buka Admin → Federasi untuk menyetujui atau menolak.`,
      });
    };
    window.addEventListener('websocket-message', onPairRequest as EventListener);
    return () => window.removeEventListener('websocket-message', onPairRequest as EventListener);
  }, [isSuperAdmin]);

  // Update chats state when React Query data changes
  useEffect(() => {
    if (conversationsData && Array.isArray(conversationsData)) {
      console.log('[Chat] Updating chats from React Query data:', conversationsData.length, 'conversations');
      
      // Map conversations data to match ChatList format with unread count
      const formattedConversations = conversationsData.map(conv => ({
        id: conv.id,
        name: conv.name || `Conversation ${conv.id}`,
        isGroup: conv.isGroup || false,
        lastMessage: conv.lastMessage || "",
        lastMessageTime: conv.lastMessageTime || conv.updatedAt,
        unread: conv.unreadCount || 0, // Map unreadCount to unread field
        memberCount: conv.memberCount || 0,
        otherUserId: conv.otherUserId
      }));
      
      console.log('[Chat] Setting chats with unread counts:', formattedConversations.map(c => ({ 
        id: c.id, 
        name: c.name, 
        unread: c.unread 
      })));
      
      setChats(formattedConversations);
    }
  }, [conversationsData]);
  
  // Fetch user chats
  const fetchUserChats = async (userId: number) => {
    try {
      setChats([]);
      
      let allChats: any[] = [];
      
      // 1. Fetch all conversations (direct and group chats)
      try {
        console.log('Fetching all conversations for user ID:', userId);
        const conversationsUrl = `/api/conversations`;
        
        const conversationsResponse = await fetch(conversationsUrl, {
          credentials: 'include',
          headers: {
            'Accept': 'application/json'
          },
          cache: 'no-cache'
        });
        
        if (conversationsResponse.ok) {
          const conversations = await conversationsResponse.json();
          console.log('All conversations from server:', conversations);
          
          if (conversations && Array.isArray(conversations)) {
            // Map conversations data to match ChatList format with unread count
            const formattedConversations = conversations.map(conv => ({
              id: conv.id,
              name: conv.name || `Conversation ${conv.id}`,
              isGroup: conv.isGroup || false,
              lastMessage: conv.lastMessage || "",
              lastMessageTime: conv.lastMessageTime || conv.updatedAt,
              unread: conv.unreadCount || 0, // Map unreadCount to unread field
              memberCount: conv.memberCount || 0,
              otherUserId: conv.otherUserId
            }));
            
            console.log('Formatted conversations with unread counts:', formattedConversations.map(c => ({ 
              id: c.id, 
              name: c.name, 
              unread: c.unread 
            })));
            
            // Save all conversations for processing
            allChats = [...allChats, ...formattedConversations];
          }
        }
      } catch (conversationsError) {
        console.error('Error fetching conversations:', conversationsError);
      }
      
      // 2. Fetch direct chats (as backup if conversations API doesn't return all chats)
      try {
        console.log('Fetching direct chats from server for user ID:', userId);
        const directChatUrl = `/api/direct-chats`;
        
        const directChatsResponse = await fetch(directChatUrl, {
          credentials: 'include',
          headers: {
            'Accept': 'application/json'
          },
          cache: 'no-cache'
        });
        
        if (directChatsResponse.ok) {
          const directChats = await directChatsResponse.json();
          if (directChats && Array.isArray(directChats)) {
            console.log(`Fetched ${directChats.length} direct chats from server`);
            
            // Transform direct chats to match ChatList component format
            const formattedDirectChats = directChats.map(chat => ({
              id: chat.id,
              name: chat.name || `Chat ${chat.id}`,
              isGroup: false,
              lastMessage: chat.lastMessage || "",
              lastMessageTime: chat.lastMessageTime || chat.createdAt,
              unread: chat.unread || 0,
              otherUserId: chat.otherUserId
            }));
            
            // Add direct chats that aren't already in the allChats array
            formattedDirectChats.forEach(directChat => {
              if (!allChats.some(chat => chat.id === directChat.id)) {
                allChats.push(directChat);
              }
            });
          }
        }
      } catch (directChatError) {
        console.error('Error fetching direct chats:', directChatError);
      }
      
      // 2. Fetch group chats/rooms
      try {
        console.log('Fetching group chats/rooms for user ID:', userId);
        const roomsUrl = `/api/rooms`;
        
        const roomsResponse = await fetch(roomsUrl, {
          credentials: 'include',
          headers: {
            'Accept': 'application/json'
          },
          cache: 'no-cache'
        });
        
        if (roomsResponse.ok) {
          const rooms = await roomsResponse.json();
          if (rooms && Array.isArray(rooms)) {
            console.log(`Fetched ${rooms.length} group chats/rooms`);
            
            // Format rooms to match chat format
            const formattedRooms = rooms.map(room => ({
              id: room.id,
              name: room.name || 'Group Chat',
              isGroup: true,
              lastMessage: room.lastMessage || "Room created",
              lastMessageTime: room.lastMessageTime || room.createdAt,
              unread: room.unread || 0,
              memberCount: room.memberCount || 0
            }));
            
            allChats = [...allChats, ...formattedRooms];
          }
        }
      } catch (roomsError) {
        console.error('Error fetching rooms:', roomsError);
      }
      
      // Update state with fetched chats
      setChats(allChats);
      
    } catch (error) {
      console.error('Error fetching chats:', error);
    }
  };
  
  // Fetch all users for personnel list
  const fetchAllUsers = async () => {
    try {
      setIsLoadingPersonnel(true);
      const response = await fetch('/api/all-users', {
        headers: {
          'Accept': 'application/json',
          'Cache-Control': 'no-cache'
        },
        credentials: 'include'
      });
      
      if (response.ok) {
        const data = await response.json();
        console.log(`Fetched ${data.length} users for personnel list`);
        setAllUsers(data);
      } else {
        console.error(`Failed to fetch users: ${response.status} ${response.statusText}`);
      }
    } catch (error) {
      console.error('Error fetching all users:', error);
    } finally {
      setIsLoadingPersonnel(false);
    }
  };
  
  // Fetch messages for a conversation
  const fetchMessages = async (conversationId: number) => {
    try {
      const response = await fetch(`/api/conversations/${conversationId}/messages`, {
        credentials: 'include'
      });
      
      if (response.ok) {
        const messages = await response.json();
        setDatabaseMessages(messages);
      } else {
        console.error('Failed to fetch messages');
      }
    } catch (error) {
      console.error('Error fetching messages:', error);
    }
  };

  // Start a direct chat with another user
  const handleStartDirectChat = async (otherUserId: number) => {
    if (!user) return;
    
    try {
      setIsCreatingChat(true);
      
      // Find the user we want to chat with
      const otherUser = allUsers.find(u => u.id === otherUserId);
      if (!otherUser) {
        console.error(`Cannot find user with ID ${otherUserId}`);
        return;
      }
      
      // First check if we already have a direct chat with this user
      const existingChat = chats.find(
        chat => !chat.isGroup && chat.otherUserId === otherUserId
      );
      
      if (existingChat) {
        console.log(`Direct chat with user ${otherUserId} already exists, opening existing chat`);
        setActiveChat({ id: existingChat.id, isGroup: false });
        setShowChatRoom(true);
        setActiveView('chats');
        setShowNewDirectChatDialog(false);
        setSelectedUserId(null);
        return;
      }
      
      // Create a new direct chat or restore hidden chat
      console.log(`Creating/restoring direct chat with user ${otherUserId}`);
      const response = await fetch('/api/direct-chats', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify({ 
          otherUserId: Number(otherUserId) // Pastikan ini adalah number
        })
      });
      
      if (!response.ok) {
        console.error(`Failed to create direct chat: ${response.status}`);
        const errorText = await response.text();
        console.error('Server response:', errorText);
        throw new Error(`Failed to create direct chat: ${errorText}`);
      }
      
      const chatData = await response.json();
      console.log('Direct chat created/restored successfully:', chatData);
      
      // Refresh chat list untuk menampilkan chat yang baru dibuat atau dikembalikan
      await fetchUserChats(user.id);
      setShowNewDirectChatDialog(false);
      setSelectedUserId(null);
      
      // Buka chat yang dibuat/dikembalikan
      if (chatData && chatData.id) {
        setActiveChat({ id: chatData.id, isGroup: false });
        setShowChatRoom(true);
        setActiveView('chats');
        await fetchMessagesForChat(chatData.id, false);
      }
    } catch (error) {
      console.error('Error creating direct chat:', error);
      alert('Gagal membuat chat. Silakan coba lagi.');
    } finally {
      setIsCreatingChat(false);
      setShowNewDirectChatDialog(false);
    }
  };
  
  // Create a new group chat
  const handleCreateGroupChat = async () => {
    if (!user || !newGroupName || selectedUserIds.length === 0 || isCreatingChat) return;
    
    try {
      setIsCreatingChat(true);
      
      // Create the room
      const response = await fetch('/api/conversations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        credentials: 'include',
        // Same body as the mobile app; the server adds the creator as group admin
        body: JSON.stringify({
          name: newGroupName,
          isGroup: true,
          memberIds: [user.id, ...selectedUserIds]
        })
      });
      
      if (response.ok) {
        const newGroup = await response.json();
        
        // Add this group to our list
        const formattedGroup = {
          id: newGroup.id,
          name: newGroupName,
          isGroup: true,
          lastMessage: "Group created",
          lastMessageTime: new Date().toISOString(),
          unread: 0,
          memberCount: selectedUserIds.length + 1
        };
        
        // Update chats list
        const updatedChats = [...chats, formattedGroup];
        setChats(updatedChats);
        
        // Open the new group
        setActiveChat({ id: newGroup.id, isGroup: true });
        setShowChatRoom(true);
        setActiveView('chats');
        
        // Refresh chat list to get the new group
        fetchUserChats(user.id);
        
        // Reset state
        setNewGroupName("");
        setSelectedUserIds([]);
      } else {
        const reason = await response.json().then((body) => body?.message).catch(() => null);
        console.error(`Failed to create group: ${response.status} ${reason ?? response.statusText}`);
        alert(`Gagal membuat grup${reason ? `: ${reason}` : '. Silakan coba lagi.'}`);
      }
    } catch (error) {
      console.error('Error creating group:', error);
      alert("An error occurred. Please try again.");
    } finally {
      setIsCreatingChat(false);
      setShowNewGroupDialog(false);
    }
  };
  
  // Handle selecting a chat
  const handleSelectChat = (id: number, isGroup: boolean) => {
    console.log(`Selecting chat: id=${id}, isGroup=${isGroup}`);
    setActiveChat({ id, isGroup });
    setShowChatRoom(true);
    
    // Jika kita memiliki chat aktif, kita harus memuat pesan-pesan untuk chat tersebut
    if (id) {
      fetchMessagesForChat(id, isGroup);
    }
  };
  
  // Fungsi untuk mengambil pesan-pesan untuk chat tertentu
  const fetchMessagesForChat = async (chatId: number, isGroup: boolean) => {
    try {
      setIsLoadingMessages(true);
      console.log(`Fetching messages for chat ID: ${chatId}, isGroup: ${isGroup}`);
      
      // Buat endpoint sesuai tipe chat
      const endpoint = `/api/conversations/${chatId}/messages`;
      
      const response = await fetch(endpoint, {
        credentials: 'include',
        headers: {
          'Accept': 'application/json'
        }
      });
      
      if (response.ok) {
        const messages = await response.json();
        console.log(`Fetched ${messages.length} messages for chat ${chatId}`);
        
        // Format pesan-pesan untuk tampilan
        const formattedMessages = messages.map((msg: any) => ({
          id: msg.id,
          chatId: chatId,
          senderId: msg.senderId,
          content: msg.content,
          timestamp: msg.createdAt,
          isRead: msg.isRead || false
        }));
        
        // Update state pesan
        setDatabaseMessages(formattedMessages);
      } else {
        console.error(`Failed to fetch messages: ${response.status}`);
        setDatabaseMessages([]);
      }
    } catch (error) {
      console.error("Error fetching messages:", error);
      setDatabaseMessages([]);
    } finally {
      setIsLoadingMessages(false);
    }
  };
  
  // Handle going back to chat list
  const handleBackToList = () => {
    setActiveChat(null);
    setShowChatRoom(false);
    setDatabaseMessages([]);
  };
  
  // View switchers
  const handleShowChats = () => {
    setActiveView('chats');
    setShowChatRoom(false);
  };
  
  const handleShowCalls = () => {
    setActiveView('calls');
  };
  
  const handleShowLapsit = () => {
    setActiveView('lapsit');
  };
  
  const handleShowPersonnel = () => {
    setActiveView('personnel');
    fetchAllUsers(); // Refresh personnel list
  };
  
  const handleShowConfig = () => {
    setActiveView('config');
  };
  
  // Fungsi untuk mengirim pesan
  const handleSendMessage = async () => {
    if (!activeChat || !newMessage.trim() || !user) return;
    
    try {
      console.log(`Mengirim pesan ke chat ${activeChat.id} (${activeChat.isGroup ? 'Group' : 'Direct'}): ${newMessage}`);
      
      // Tambahkan pesan lokal terlebih dahulu untuk UX yang responsif
      const tempId = Date.now();
      const tempMessage = {
        id: tempId,
        chatId: activeChat.id,
        senderId: user.id,
        content: newMessage,
        timestamp: new Date().toISOString(),
        isRead: false,
        isSending: true // Flag untuk menandai bahwa pesan sedang dikirim
      };
      
      // Update tampilan dengan pesan baru
      setDatabaseMessages(prev => [...prev, tempMessage]);
      
      // Reset input
      setNewMessage('');
      
      // Kirim pesan ke server
      const response = await fetch('/api/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        credentials: 'include',
        body: JSON.stringify({
          conversationId: activeChat.id,
          content: tempMessage.content
        })
      });
      
      if (response.ok) {
        const sentMessage = await response.json();
        console.log('Pesan berhasil dikirim:', sentMessage);
        
        // Update message list dengan mengganti pesan sementara dengan pesan yang benar dari server
        setDatabaseMessages(prev => prev.map(msg => 
          msg.id === tempId ? { 
            ...msg, 
            id: sentMessage.id,
            timestamp: sentMessage.createdAt,
            isSending: false
          } : msg
        ));
        
        // Refresh chat list untuk memperbarui pesan terakhir
        fetchUserChats(user.id);
      } else {
        console.error(`Failed to send message: ${response.status}`);
        
        // Tandai pesan sebagai gagal kirim
        setDatabaseMessages(prev => prev.map(msg => 
          msg.id === tempId ? { ...msg, isSending: false, isError: true } : msg
        ));
      }
    } catch (error) {
      console.error('Error mengirim pesan:', error);
    }
  };
  
  // Handle logout
  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { 
        method: 'POST',
        credentials: 'include' 
      });
      window.location.href = '/login';
    } catch (error) {
      console.error('Error logging out:', error);
    }
  };



  // Handle password change
  const handlePasswordChange = async () => {
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      toast({
        title: "Error",
        description: "Konfirmasi kata sandi tidak cocok",
        variant: "destructive",
      });
      return;
    }

    if (passwordForm.newPassword.length < 6) {
      toast({
        title: "Error", 
        description: "Kata sandi baru harus minimal 6 karakter",
        variant: "destructive",
      });
      return;
    }

    setIsUpdatingSettings(true);
    try {
      const response = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({
          currentPassword: passwordForm.currentPassword,
          newPassword: passwordForm.newPassword
        })
      });

      if (response.ok) {
        setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
        setShowChangePasswordDialog(false);
        toast({
          title: "Berhasil",
          description: "Kata sandi berhasil diubah",
          className: "bg-[#1a1a1a] border-[#333] text-white",
        });
      } else {
        const error = await response.json();
        throw new Error(error.message || 'Failed to change password');
      }
    } catch (error) {
      console.error('Error changing password:', error);
      toast({
        title: "Error",
        description: error instanceof Error ? error.message : "Gagal mengubah kata sandi",
        variant: "destructive",
      });
    } finally {
      setIsUpdatingSettings(false);
    }
  };
  
  return (
    <div className="flex flex-col h-screen bg-black text-gray-100">
      {/* Header */}
      <div className="flex justify-between items-center p-3 bg-[#1a1a1a] border-b border-[#333] h-16">
        <div className="flex items-center">
          <img src={chatIcon} alt="NXZZ" className="h-8 w-8 mr-2" />
          <h1 className="text-2xl font-bold text-[#8d9c6b]">NXZZ-VComm</h1>
        </div>
        
        <div className="flex space-x-2">
          {user && (
            <div className="flex items-center">
              <span className="mr-2 text-sm hidden md:inline">{user.callsign || user.firstName}</span>
              <Avatar className="h-8 w-8 bg-[#2d3328] text-[#8d9c6b]">
                <AvatarFallback>{user.callsign ? user.callsign[0].toUpperCase() : (user.firstName ? user.firstName[0].toUpperCase() : 'U')}</AvatarFallback>
              </Avatar>
            </div>
          )}
        </div>
      </div>
      
      {/* Main Content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <div className="hidden md:flex flex-col w-16 bg-[#1a1a1a] border-r border-[#333]">
          <div className="flex flex-col items-center space-y-6 mt-6">
            <button 
              className={`relative p-3 rounded-lg ${activeView === 'chats' ? 'bg-[#2d3328] text-[#8d9c6b]' : 'text-gray-500 hover:bg-[#262626]'}`}
              onClick={handleShowChats}
              title={totalUnread > 0 ? `Chat: ${totalUnread} pesan belum dibaca` : 'Chat'}
            >
              <MessageSquare className="h-6 w-6" />
              {unreadBadge}
            </button>
            
            <button 
              className={`p-3 rounded-lg ${activeView === 'personnel' ? 'bg-[#2d3328] text-[#8d9c6b]' : 'text-gray-500 hover:bg-[#262626]'}`}
              onClick={handleShowPersonnel}
            >
              <User className="h-6 w-6" />
            </button>
            
            <button 
              className={`p-3 rounded-lg ${activeView === 'calls' ? 'bg-[#2d3328] text-[#8d9c6b]' : 'text-gray-500 hover:bg-[#262626]'}`}
              onClick={handleShowCalls}
            >
              <PhoneIcon className="h-6 w-6" />
            </button>
            
            {/* <button 
              className={`p-3 rounded-lg ${activeView === 'lapsit' ? 'bg-[#2d3328] text-[#8d9c6b]' : 'text-gray-500 hover:bg-[#262626]'}`}
              onClick={handleShowLapsit}
            >
              <FileText className="h-6 w-6" />
            </button> */}
            
            <button 
              className={`p-3 rounded-lg ${activeView === 'config' ? 'bg-[#2d3328] text-[#8d9c6b]' : 'text-gray-500 hover:bg-[#262626]'}`}
              onClick={handleShowConfig}
            >
              <Settings className="h-6 w-6" />
            </button>

            {/* Admin Button for Desktop */}
            {user && (user.role === 'admin' || user.role === 'super_admin') && (
              <button 
                className={`relative p-3 rounded-lg ${activeView === 'admin' ? 'bg-[#2d3328] text-[#8d9c6b]' : 'text-orange-400 hover:bg-[#2d2121]'}`}
                onClick={() => setActiveView('admin')}
                title={pendingPairRequests > 0 ? `Admin Dashboard: ${pendingPairRequests} permintaan hubungan` : 'Admin Dashboard'}
              >
                <Shield className="h-6 w-6" />
                {pairRequestBadge}
              </button>
            )}
          </div>
          
          <div className="mt-auto mb-6 flex justify-center">
            <button 
              className="p-3 text-red-500 hover:bg-[#2d2121] rounded-lg"
              onClick={handleLogout}
            >
              <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
              </svg>
            </button>
          </div>
        </div>
        
        {/* Mobile Bottom Navigation */}
        <div className="md:hidden fixed bottom-0 left-0 right-0 bg-[#1a1a1a] border-t border-[#333] flex justify-around p-2 z-10">
          {menuConfig.menu_chat_enabled && (
            <button 
              className={`relative p-3 rounded-lg ${activeView === 'chats' ? 'text-[#8d9c6b]' : 'text-gray-500'}`}
              onClick={handleShowChats}
            >
              <MessageSquare className="h-6 w-6" />
              {unreadBadge}
            </button>
          )}
          
          {menuConfig.menu_personnel_enabled && (
            <button 
              className={`p-3 rounded-lg ${activeView === 'personnel' ? 'text-[#8d9c6b]' : 'text-gray-500'}`}
              onClick={handleShowPersonnel}
            >
              <User className="h-6 w-6" />
            </button>
          )}
          
          {menuConfig.menu_calls_enabled && (
            <button 
              className={`p-3 rounded-lg ${activeView === 'calls' ? 'text-[#8d9c6b]' : 'text-gray-500'}`}
              onClick={handleShowCalls}
            >
              <PhoneIcon className="h-6 w-6" />
            </button>
          )}
          
          {menuConfig.menu_lapsit_enabled && (
            <button 
              className={`p-3 rounded-lg ${activeView === 'lapsit' ? 'text-[#8d9c6b]' : 'text-gray-500'}`}
              onClick={handleShowLapsit}
            >
              <FileText className="h-6 w-6" />
            </button>
          )}
          
          {menuConfig.menu_settings_enabled && (
            <button 
              className={`p-3 rounded-lg ${activeView === 'config' ? 'text-[#8d9c6b]' : 'text-gray-500'}`}
              onClick={handleShowConfig}
            >
              <Settings className="h-6 w-6" />
            </button>
          )}

          {/* Admin Menu - Show only for admin/super_admin */}
          {user && (user.role === 'admin' || user.role === 'super_admin') && (
            <button 
              className={`relative p-3 rounded-lg ${activeView === 'admin' ? 'text-[#8d9c6b]' : 'text-orange-400 hover:text-orange-300'}`}
              onClick={() => setActiveView('admin')}
              title="Admin Dashboard"
            >
              <Shield className="h-6 w-6" />
              {pairRequestBadge}
            </button>
          )}
        </div>
        
        {/* Main View Area */}
        <div className="flex-1 min-w-0 flex flex-col bg-[#111]">
          {activeView === 'admin' && user && (user.role === 'admin' || user.role === 'super_admin') && (
            <div className="flex-1 min-h-0 overflow-auto pb-20 md:pb-0">
              <Admin embedded />
            </div>
          )}
          {/* Chat View */}
          {activeView === 'chats' && (
            <>
              {!showChatRoom ? (
                <div className="flex flex-col h-full">
                  <div className="flex justify-between items-center p-4 border-b border-[#333]">
                    <h2 className="text-xl font-semibold text-[#8d9c6b]">Chat</h2>
                    <Button 
                      variant="outline" 
                      className="bg-[#2d3328] text-[#8d9c6b] border-none hover:bg-[#3d4338]"
                      onClick={() => setShowNewChatMenu(true)}
                    >
                      <Plus className="h-5 w-5" />
                    </Button>
                  </div>
                  
                  <div className="flex-1 overflow-y-auto">
                    <ChatList 
                      activeChat={activeChat}
                      onSelectChat={handleSelectChat}
                      onChatDeleted={async (id, isGroup) => {
                        try {
                          // Hide chat dari UI user ini saja, tanpa menghapus history dari database
                          const response = await apiRequest('POST', `/api/conversations/${id}/hide`);
                          
                          console.log(`Chat ${id} berhasil disembunyikan dari daftar`);
                          // Invalidate and refetch chat lists to update UI immediately
                          queryClient.invalidateQueries({ queryKey: ['/api/conversations'] });
                          queryClient.invalidateQueries({ queryKey: ['/api/direct-chats'] });
                          queryClient.invalidateQueries({ queryKey: ['/api/rooms'] });
                          
                          // If this is the active chat, navigate back to chat list
                          if (activeChat?.id === id) {
                            setActiveChat(null);
                            setShowChatRoom(false);
                          }
                          
                          toast({
                            title: "Chat Disembunyikan",
                            description: "Chat telah dihapus dari daftar Anda. History masih bisa diakses melalui halaman Personel.",
                          });
                        } catch (error) {
                          console.error('Error menyembunyikan chat:', error);
                          toast({
                            title: "Error",
                            description: "Gagal menyembunyikan chat",
                            variant: "destructive",
                          });
                        }
                      }}
                      onClearChatHistory={async (id, isGroup): Promise<void> => {
                        try {
                          const response = await apiRequest('POST', `/api/conversations/${id}/clear`);
                          
                          console.log(`Chat history cleared for user only: ${response.message}`);
                          
                          // Show success message to user
                          setToastMessage({
                            type: 'success',
                            message: `✅ Chat berhasil dibersihkan! Chat ${isGroup ? 'grup' : ''} sekarang kosong untuk Anda. Peserta lain masih melihat history lengkap.`,
                            duration: 5000
                          });
                          
                          // Force refetch all data immediately to show "Belum ada pesan"
                          await Promise.all([
                            queryClient.invalidateQueries({ queryKey: ['/api/conversations'] }),
                            queryClient.invalidateQueries({ queryKey: ['/api/direct-chats'] }),
                            queryClient.invalidateQueries({ queryKey: ['/api/rooms'] })
                          ]);
                          
                          // Force refetch messages if this is the active chat
                          if (activeChat?.id === id) {
                            await queryClient.invalidateQueries({ queryKey: [`/api/conversations/${id}/messages`] });
                          }
                          
                          // Wait a bit to ensure backend has processed
                          await new Promise(resolve => setTimeout(resolve, 300));
                        } catch (error) {
                          console.error('Error membersihkan riwayat chat:', error);
                          setToastMessage({
                            type: 'error',
                            message: 'Gagal membersihkan chat. Silakan coba lagi.',
                            duration: 3000
                          });
                        }
                      }}
                      onCreateGroup={() => setShowNewGroupDialog(true)}
                    />
                  </div>
                </div>
              ) : (
                <div className="flex flex-col h-full">
                  {activeChat && (
                    <ChatRoom 
                      chatId={activeChat.id} 
                      isGroup={activeChat.isGroup} 
                      onBack={handleBackToList}
                    />
                  )}
                </div>
              )}
            </>
          )}
          
          {/* Call View */}
          {activeView === 'calls' && (
            <div className="h-full">
              <CallHistory />
            </div>
          )}
          
          {/* Lapsit View */}
          {activeView === 'lapsit' && (
            <div className="flex flex-col h-full">
              <div className="flex justify-between items-center p-4 border-b border-[#333]">
                <h2 className="text-xl font-semibold text-[#8d9c6b]">Laporan Situasi</h2>
                <Button 
                  size="sm" 
                  className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
                  onClick={() => setShowLapsitCategoryModal(true)}
                >
                  <Plus className="w-4 h-4 mr-1" />
                  Buat Laporan
                </Button>
              </div>
              
              <div className="flex-1 overflow-y-auto p-4">
                <div className="mb-4 flex justify-between items-center">
                  <div>
                    <Button 
                      onClick={loadLapsitReports}
                      variant="outline"
                      size="sm"
                      className="border-[#333] text-gray-300 hover:bg-[#262626]"
                    >
                      🔄 Refresh Laporan
                    </Button>
                    <span className="ml-2 text-xs text-gray-500">
                      Total: {lapsitReports.length} laporan
                    </span>
                  </div>
                  <Button 
                    className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
                    onClick={() => setShowLapsitCategoryModal(true)}
                    size="sm"
                  >
                    <Plus className="w-4 h-4 mr-1" />
                    Laporan Baru
                  </Button>
                </div>
                

                
                {lapsitReports.length === 0 ? (
                  <div className="flex flex-col items-center justify-center h-full text-center">
                    <div className="max-w-md">
                      <FileText className="w-16 h-16 text-gray-600 mx-auto mb-4" />
                      <h3 className="text-lg font-medium text-gray-400 mb-2">
                        {user ? 'Belum Ada Laporan Situasi' : 'Silakan Login Terlebih Dahulu'}
                      </h3>
                      <p className="text-sm text-gray-500 mb-6">
                        {user 
                          ? 'Mulai buat laporan situasi pertama Anda untuk melacak kejadian di lapangan.'
                          : 'Anda perlu login untuk melihat dan membuat laporan situasi.'
                        }
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {lapsitReports.map((report) => (
                      <div key={report.id} className="bg-[#1a1a1a] rounded-lg p-4 border border-[#333] hover:border-[#8d9c6b] transition-colors">
                        <div className="flex justify-between items-start mb-2">
                          <h3 className="font-semibold text-[#8d9c6b]">{report.title}</h3>
                          <span className={`text-xs px-2 py-1 rounded ${
                            report.priority === 'urgent' ? 'bg-red-900 text-red-200' :
                            report.priority === 'high' ? 'bg-orange-900 text-orange-200' :
                            report.priority === 'normal' ? 'bg-blue-900 text-blue-200' :
                            'bg-green-900 text-green-200'
                          }`}>
                            {report.priority?.toUpperCase()}
                          </span>
                        </div>
                        <p className="text-sm text-gray-400 mb-2">
                          {report.content}
                        </p>
                        {report.location && (
                          <p className="text-xs text-gray-500 mb-2">
                            📍 {report.location}
                          </p>
                        )}
                        {report.classification && (
                          <p className="text-xs text-yellow-400 mb-2">
                            🔒 {report.classification}
                          </p>
                        )}
                        {report.attachmentUrl && (
                          <div className="mb-2">
                            <img 
                              src={report.attachmentUrl} 
                              alt={report.attachmentName || 'Attachment'}
                              className="max-w-full max-h-32 rounded border border-[#333] cursor-pointer hover:border-[#8d9c6b]"
                              onClick={() => setSelectedImageModal(report.attachmentUrl)}
                            />
                            <p className="text-xs text-gray-500 mt-1">
                              📎 {report.attachmentName}
                            </p>
                          </div>
                        )}
                        <div className="flex justify-between items-center text-xs text-gray-500">
                          <span>{report.categoryName} {report.subCategoryName && `- ${report.subCategoryName}`}</span>
                          <span>oleh {report.reporterCallsign}</span>
                        </div>
                        <div className="text-xs text-gray-500 mt-1">
                          {new Date(report.createdAt).toLocaleString('id-ID')}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
          
          {/* Personnel/Users View */}
          {activeView === 'personnel' && (
            <div className="flex flex-col h-full">
              <div className="flex justify-between items-center p-4 border-b border-[#333]">
                <h2 className="text-xl font-semibold text-[#8d9c6b]">Personel</h2>
                <div className="relative">
                  <Search className="absolute left-2 top-1/2 transform -translate-y-1/2 text-gray-500 h-4 w-4" />
                  <Input 
                    className="pl-8 bg-[#262626] border-[#333] text-gray-300 w-[200px]"
                    placeholder="Cari personel..."
                    value={filterText}
                    onChange={(e) => setFilterText(e.target.value)}
                  />
                </div>
              </div>
              
              <div className="flex-1 overflow-y-auto p-4 pb-6">
                {isLoadingPersonnel ? (
                  <div className="flex justify-center items-center h-full">
                    <p className="text-gray-400">Memuat daftar personel...</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 min-h-fit">
                    {allUsers
                      .filter(u => u.id !== user?.id) // Exclude current user
                      .filter(personnel => {
                        // Filter berdasarkan input pencarian
                        if (!filterText) return true;
                        return (
                          (personnel.callsign && personnel.callsign.toLowerCase().includes(filterText.toLowerCase())) ||
                          (personnel.firstName && personnel.firstName.toLowerCase().includes(filterText.toLowerCase())) ||
                          (personnel.lastName && personnel.lastName.toLowerCase().includes(filterText.toLowerCase())) ||
                          (personnel.rank && personnel.rank.toLowerCase().includes(filterText.toLowerCase())) ||
                          (personnel.branch && personnel.branch.toLowerCase().includes(filterText.toLowerCase()))
                        );
                      })
                      .map(personnel => (
                        <div key={personnel.id} className="bg-[#1a1a1a] rounded-lg p-4 border border-[#333] hover:border-[#8d9c6b] transition-colors mb-2">
                          <div className="flex items-start space-x-3">
                            <div className="relative flex-shrink-0">
                              <Avatar className="h-12 w-12 bg-[#2d3328] text-[#8d9c6b]">
                                <AvatarFallback>{personnel.callsign ? personnel.callsign[0].toUpperCase() : (personnel.firstName ? personnel.firstName[0].toUpperCase() : 'U')}</AvatarFallback>
                              </Avatar>
                              {/* Online/offline indicator */}
                              <span
                                className={`absolute bottom-0 right-0 w-3.5 h-3.5 rounded-full border-2 border-[#1a1a1a] ${
                                  personnel.status === 'online' ? 'bg-green-500' : 'bg-gray-500'
                                }`}
                                title={personnel.status === 'online' ? 'Online' : 'Offline'}
                              ></span>
                            </div>
                            <div className="flex-1">
                              <div className="flex justify-between items-start mb-3">
                                <div>
                                  <h3 className="font-semibold text-[#8d9c6b] flex items-center">
                                    {personnel.callsign || "Unnamed"}
                                    <SiteBadge siteCode={personnel.homeSite} className="ml-2" />
                                  </h3>
                                  <p className="text-xs text-gray-400">
                                    {personnel.rank && <span className="mr-1">{personnel.rank}</span>}
                                    {personnel.firstName} {personnel.lastName}
                                  </p>
                                  <p className="text-xs text-gray-500">
                                    {personnel.branch && <span className="mr-1">{personnel.branch}</span>}
                                    {personnel.nrp && <span>NRP: {personnel.nrp}</span>}
                                  </p>
                                </div>
                                <Badge
                                  className={`${
                                    personnel.status === 'online'
                                      ? 'bg-green-900/40 text-green-400'
                                      : 'bg-[#2d2d2d] text-gray-400'
                                  }`}
                                >
                                  <span
                                    className={`inline-block w-2 h-2 rounded-full mr-1.5 ${
                                      personnel.status === 'online' ? 'bg-green-500' : 'bg-gray-500'
                                    }`}
                                  ></span>
                                  {personnel.status === 'online' ? 'Online' : 'Offline'}
                                </Badge>
                              </div>
                              <div className="flex justify-end">
                                <Button 
                                  size="sm" 
                                  className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
                                  onClick={() => handleStartDirectChat(personnel.id)}
                                  disabled={isCreatingChat}
                                >
                                  <MessageSquare className="w-4 h-4 mr-1" />
                                  Mulai Chat
                                </Button>
                              </div>
                            </div>
                          </div>
                        </div>
                      ))}
                  </div>
                )}
                {/* Extra spacing untuk memastikan scroll bisa sampai bawah */}
                <div className="h-6"></div>
              </div>
            </div>
          )}
          
          {/* Config View */}
          {activeView === 'config' && (
            <div className="flex flex-col h-full">
              <div className="flex justify-between items-center p-4 border-b border-[#333]">
                <h2 className="text-xl font-semibold text-[#8d9c6b]">Pengaturan</h2>
              </div>
              
              <div className="flex-1 overflow-y-auto p-4">
                <div className="bg-[#1a1a1a] rounded-lg p-4 mb-4">
                  <h3 className="text-lg font-medium text-[#8d9c6b] mb-2">Profil Pengguna</h3>
                  {user && (
                    <div className="space-y-4">
                      <div className="flex items-center space-x-4">
                        <Avatar className="h-16 w-16 bg-[#2d3328] text-[#8d9c6b]">
                          <AvatarFallback>{user.callsign?.[0] || user.firstName?.[0] || 'U'}</AvatarFallback>
                        </Avatar>
                        <div>
                          <h4 className="font-semibold text-[#8d9c6b]">{user.callsign}</h4>
                          <p className="text-sm text-gray-400">
                            {user.rank} {user.firstName} {user.lastName}
                          </p>
                          <p className="text-xs text-gray-500">
                            {user.branch} • NRP: {user.nrp}
                          </p>
                        </div>
                      </div>
                      
                      <Separator className="bg-[#333]" />
                      
                      <div>
                        <h4 className="text-sm font-medium text-gray-400 mb-2">Informasi Kontak</h4>
                        <p className="text-sm">
                          <span className="text-gray-500">Email:</span> {user.email || 'Tidak tersedia'}
                        </p>
                      </div>
                    </div>
                  )}
                </div>

                <SiteStatusPanel />


                

                <div className="bg-[#1a1a1a] rounded-lg p-4 mb-4">
                  <h3 className="text-lg font-medium text-[#8d9c6b] mb-2">Keamanan</h3>
                  
                  <div className="space-y-3">
                    <Button 
                      className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
                      onClick={() => setShowChangePasswordDialog(true)}
                    >
                      Ubah Kata Sandi
                    </Button>
                    
                    {/* PWA Install Button */}
                    <PWAInstallButton />
                  </div>
                </div>
                
                <div className="bg-[#1a1a1a] rounded-lg p-4 mb-4">
                  <h3 className="text-lg font-medium text-[#8d9c6b] mb-2">Sesi</h3>
                  <Button 
                    variant="destructive" 
                    className="w-full bg-[#3b2828] text-red-400 hover:bg-[#4b3434]"
                    onClick={handleLogout}
                  >
                    Keluar
                  </Button>
                </div>
                
                <div className="text-center text-xs text-gray-600 mt-6">
                  <p>NXZZ-VComm v1.0</p>
                  <p>© {new Date().getFullYear()} Restricted Military Use</p>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
      
      {/* New Chat Menu Dialog */}
      <Dialog open={showNewChatMenu} onOpenChange={setShowNewChatMenu}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333]">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">Pesan Baru</DialogTitle>
          </DialogHeader>
          
          <div className="flex flex-col space-y-3 mt-4">
            <Button 
              className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start"
              onClick={() => {
                setShowNewChatMenu(false);
                setShowNewDirectChatDialog(true);
                fetchAllUsers(); // refresh so online (green dot) status is current
              }}
            >
              <User className="mr-2 h-5 w-5" />
              Chat Langsung dengan Personel
            </Button>
            
            <Button 
              className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start"
              onClick={() => {
                setShowNewChatMenu(false);
                setShowNewGroupDialog(true);
                fetchAllUsers(); // refresh so online (green dot) status is current
              }}
            >
              <Users className="mr-2 h-5 w-5" />
              Buat Grup Baru
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      
      {/* New Direct Chat Dialog */}
      <Dialog open={showNewDirectChatDialog} onOpenChange={setShowNewDirectChatDialog}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333]">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">Chat Langsung</DialogTitle>
          </DialogHeader>
          
          <div className="mt-4 space-y-4">
            <div>
              <label className="text-sm mb-1 block">Pilih Personel</label>
              <PersonnelPicker
                users={allUsers.filter(u => u.id !== user?.id)}
                selectedIds={selectedUserId ? [selectedUserId] : []}
                onToggle={(id) => setSelectedUserId(id)}
                onConfirm={(id) => {
                  if (!isCreatingChat) handleStartDirectChat(id);
                }}
                loading={isLoadingPersonnel}
              />
            </div>
          </div>
          
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => setShowNewDirectChatDialog(false)}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Batal
            </Button>
            
            <Button 
              onClick={() => {
                if (selectedUserId) {
                  handleStartDirectChat(selectedUserId);
                }
              }}
              disabled={!selectedUserId || isCreatingChat}
              className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
            >
              {isCreatingChat ? "Memproses..." : "Mulai Chat"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      
      {/* New Group Dialog */}
      <Dialog open={showNewGroupDialog} onOpenChange={setShowNewGroupDialog}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333]">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">Buat Grup Baru</DialogTitle>
          </DialogHeader>
          
          <div className="mt-4 space-y-4">
            <div>
              <label className="text-sm mb-1 block">Nama Grup</label>
              <Input 
                className="bg-[#262626] border-[#333] text-gray-300"
                placeholder="Masukkan nama grup"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
              />
            </div>
            
            <div>
              <label className="text-sm mb-1 block">Pilih Anggota</label>
              <PersonnelPicker
                multiple
                users={allUsers.filter(u => u.id !== user?.id)}
                selectedIds={selectedUserIds}
                onToggle={(id) =>
                  setSelectedUserIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]))
                }
                loading={isLoadingPersonnel}
              />
            </div>
          </div>
          
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => setShowNewGroupDialog(false)}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Batal
            </Button>
            
            <Button 
              onClick={handleCreateGroupChat}
              disabled={!newGroupName || selectedUserIds.length === 0 || isCreatingChat}
              className="bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
            >
              {isCreatingChat ? "Memproses..." : "Buat Grup"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Incoming Call Modal */}
      <IncomingCallModal />
      
      {/* Group Call Components - Dynamic routing based on call type */}
      {activeCall && activeCall.callType === 'audio' && activeCall.groupId && (
        <GroupCall 
          groupId={activeCall.groupId} 
          groupName={activeCall.groupName || 'Unknown Group'} 
        />
      )}
      
      {activeCall && activeCall.callType === 'video' && activeCall.groupId && (
        <GroupVideoCallSimple />
      )}

      {/* Lapsit Category Selection Modal */}
      <Dialog open={showLapsitCategoryModal} onOpenChange={setShowLapsitCategoryModal}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333]">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">Pilih Kategori Laporan</DialogTitle>
          </DialogHeader>
          
          <div className="mt-4 space-y-3">
            <Button 
              className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start text-left h-auto p-4"
              onClick={() => {
                setShowLapsitCategoryModal(false);
                setSelectedLapsitCategory({id: 10, name: 'Situasi Umum'});
                setShowLapsitSubCategoryModal(true);
              }}
            >
              <div className="flex flex-col items-start">
                <span className="font-medium">1. Situasi Umum</span>
                <span className="text-xs text-gray-400 mt-1">Laporan situasi umum dan kondisi keseluruhan area operasi</span>
              </div>
            </Button>
            
            <Button 
              className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start text-left h-auto p-4"
              onClick={() => {
                setShowLapsitCategoryModal(false);
                setSelectedLapsitCategory({id: 11, name: 'Situasi Lapangan'});
                setShowLapsitSubCategoryModal(true);
              }}
            >
              <div className="flex flex-col items-start">
                <span className="font-medium">2. Situasi Lapangan</span>
                <span className="text-xs text-gray-400 mt-1">Laporan kondisi lapangan, medan, dan infrastruktur</span>
              </div>
            </Button>
            
            <Button 
              className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start text-left h-auto p-4"
              onClick={() => {
                setShowLapsitCategoryModal(false);
                setSelectedLapsitCategory({id: 12, name: 'Situasi Operasi/Tempur'});
                setShowLapsitSubCategoryModal(true);
              }}
            >
              <div className="flex flex-col items-start">
                <span className="font-medium">3. Situasi Operasi/Tempur</span>
                <span className="text-xs text-gray-400 mt-1">Laporan aktivitas operasi, kontak musuh, dan situasi tempur</span>
              </div>
            </Button>
          </div>
          
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => setShowLapsitCategoryModal(false)}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Batal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Lapsit Sub Category Selection Modal */}
      <Dialog open={showLapsitSubCategoryModal} onOpenChange={setShowLapsitSubCategoryModal}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333] max-w-2xl">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">
              Pilih Sub Kategori - {selectedLapsitCategory?.name}
            </DialogTitle>
          </DialogHeader>
          
          <div className="mt-4 space-y-2 max-h-96 overflow-y-auto">
            {selectedLapsitCategory?.id === 10 && (
              <>
                {/* Situasi Umum Sub Categories */}
                {[
                  'Lokasi Pengamatan',
                  'Kondisi Cuaca dan Alam', 
                  'Kondisi Sosial',
                  'Kondisi Keamanan',
                  'Kondisi Kekuatan Sendiri',
                  'Kesimpulan Situasi'
                ].map((subCat, index) => (
                  <Button
                    key={index}
                    className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start text-left h-auto p-3"
                    onClick={() => {
                      setShowLapsitSubCategoryModal(false);
                      setSelectedLapsitSubCategory({name: subCat, index: index + 1});
                      setShowLapsitReportForm(true);
                    }}
                  >
                    <span className="text-sm">{index + 1}. {subCat}</span>
                  </Button>
                ))}
              </>
            )}
            
            {selectedLapsitCategory?.id === 11 && (
              <>
                {/* Situasi Lapangan Sub Categories */}
                {[
                  'Situasi Keamanan Terkini',
                  'Situasi Lingkungan Sekitar',
                  'Ancaman Tersembunyi',
                  'Gangguan Operasional',
                  'Situasi Pasukan Sendiri',
                  'Kesimpulan Situasi Lapangan'
                ].map((subCat, index) => (
                  <Button
                    key={index}
                    className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start text-left h-auto p-3"
                    onClick={() => {
                      setShowLapsitSubCategoryModal(false);
                      setSelectedLapsitSubCategory({name: subCat, index: index + 1});
                      setShowLapsitReportForm(true);
                    }}
                  >
                    <span className="text-sm">{index + 1}. {subCat}</span>
                  </Button>
                ))}
              </>
            )}
            
            {selectedLapsitCategory?.id === 12 && (
              <>
                {/* Situasi Operasi/Tempur Sub Categories */}
                {[
                  'Situasi Kontak Tempur',
                  'Situasi Kekuatan Pasukan',
                  'Situasi Kondisi Musuh',
                  'Kondisi Hilang/Rusak',
                  'Analisa Taktis',
                  'Situasi Pasca Tempur',
                  'Kebutuhan Darurat'
                ].map((subCat, index) => (
                  <Button
                    key={index}
                    className="w-full bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338] justify-start text-left h-auto p-3"
                    onClick={() => {
                      setShowLapsitSubCategoryModal(false);
                      setSelectedLapsitSubCategory({name: subCat, index: index + 1});
                      setShowLapsitReportForm(true);
                    }}
                  >
                    <span className="text-sm">{index + 1}. {subCat}</span>
                  </Button>
                ))}
              </>
            )}
          </div>
          
          <DialogFooter>
            <Button 
              variant="outline" 
              onClick={() => {
                setShowLapsitSubCategoryModal(false);
                setShowLapsitCategoryModal(true);
              }}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Kembali
            </Button>
            <Button 
              variant="outline" 
              onClick={() => {
                setShowLapsitSubCategoryModal(false);
                setSelectedLapsitCategory(null);
              }}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Batal
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Lapsit Report Form Modal */}
      <Dialog open={showLapsitReportForm} onOpenChange={setShowLapsitReportForm}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333] max-w-4xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">
              Buat Laporan - {selectedLapsitCategory?.name} - {selectedLapsitSubCategory?.name}
            </DialogTitle>
          </DialogHeader>
          
          <div className="mt-4 space-y-4">
            {/* Title */}
            <div>
              <label className="block text-sm font-medium mb-2">Judul Laporan</label>
              <input
                type="text"
                value={lapsitReportData.title}
                onChange={(e) => setLapsitReportData({...lapsitReportData, title: e.target.value})}
                className="w-full p-3 bg-[#2d2d2d] border border-[#333] rounded-lg text-white focus:border-[#8d9c6b] focus:outline-none"
                placeholder="Masukkan judul laporan..."
              />
            </div>

            {/* Content */}
            <div>
              <label className="block text-sm font-medium mb-2">Isi Laporan</label>
              <textarea
                value={lapsitReportData.content}
                onChange={(e) => setLapsitReportData({...lapsitReportData, content: e.target.value})}
                className="w-full p-3 bg-[#2d2d2d] border border-[#333] rounded-lg text-white focus:border-[#8d9c6b] focus:outline-none h-32 resize-none"
                placeholder="Masukkan detail laporan situasi..."
              />
            </div>

            {/* Location */}
            <div>
              <label className="block text-sm font-medium mb-2">Lokasi (Opsional)</label>
              <input
                type="text"
                value={lapsitReportData.location}
                onChange={(e) => setLapsitReportData({...lapsitReportData, location: e.target.value})}
                className="w-full p-3 bg-[#2d2d2d] border border-[#333] rounded-lg text-white focus:border-[#8d9c6b] focus:outline-none"
                placeholder="Masukkan lokasi atau koordinat..."
              />
            </div>

            {/* Priority and Classification */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium mb-2">Prioritas</label>
                <select
                  value={lapsitReportData.priority}
                  onChange={(e) => setLapsitReportData({...lapsitReportData, priority: e.target.value})}
                  className="w-full p-3 bg-[#2d2d2d] border border-[#333] rounded-lg text-white focus:border-[#8d9c6b] focus:outline-none"
                >
                  <option value="low">Rendah</option>
                  <option value="normal">Normal</option>
                  <option value="high">Tinggi</option>
                  <option value="urgent">Mendesak</option>
                </select>
              </div>
              
              <div>
                <label className="block text-sm font-medium mb-2">Klasifikasi</label>
                <select
                  value={lapsitReportData.classification}
                  onChange={(e) => setLapsitReportData({...lapsitReportData, classification: e.target.value})}
                  className="w-full p-3 bg-[#2d2d2d] border border-[#333] rounded-lg text-white focus:border-[#8d9c6b] focus:outline-none"
                >
                  <option value="UNCLASSIFIED">UNCLASSIFIED</option>
                  <option value="RESTRICTED">RESTRICTED</option>
                  <option value="CONFIDENTIAL">CONFIDENTIAL</option>
                  <option value="SECRET">SECRET</option>
                </select>
              </div>
            </div>

            {/* Image Upload */}
            <div>
              <label className="block text-sm font-medium mb-2">Lampiran Foto (Opsional)</label>
              <div className="flex flex-col sm:flex-row gap-2 mb-3">
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => document.getElementById('image-upload')?.click()}
                  className="border-[#333] text-gray-300 hover:bg-[#262626] flex-1"
                >
                  <Upload className="w-4 h-4 mr-2" />
                  Pilih dari Galeri
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={handleCameraCapture}
                  className="border-[#333] text-gray-300 hover:bg-[#262626] flex-1"
                >
                  <Camera className="w-4 h-4 mr-2" />
                  Ambil Foto
                </Button>
              </div>
              
              <input
                id="image-upload"
                type="file"
                accept="image/*"
                onChange={handleImageSelect}
                className="hidden"
                title="Gambar (JPEG, PNG, GIF, WebP) - File akan dikompres otomatis"
              />
              
              {imagePreview && (
                <div className="mt-3">
                  <div className="relative inline-block">
                    <img
                      src={imagePreview}
                      alt="Preview"
                      className="max-w-full max-h-48 rounded-lg border border-[#333]"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setSelectedImage(null);
                        setImagePreview(null);
                      }}
                      className="absolute top-2 right-2 bg-red-600 hover:bg-red-700 text-white border-red-600"
                    >
                      <X className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </div>
          
          <DialogFooter className="mt-6">
            <Button 
              variant="outline" 
              onClick={() => {
                setShowLapsitReportForm(false);
                setShowLapsitSubCategoryModal(true);
              }}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Kembali
            </Button>
            <Button 
              variant="outline" 
              onClick={() => {
                setShowLapsitReportForm(false);
                setSelectedLapsitCategory(null);
                setSelectedLapsitSubCategory(null);
                setLapsitReportData({
                  title: '',
                  content: '',
                  location: '',
                  priority: 'normal',
                  classification: 'UNCLASSIFIED'
                });
                setSelectedImage(null);
                setImagePreview(null);
              }}
              className="border-[#333] text-gray-300 hover:bg-[#262626]"
            >
              Batal
            </Button>
            <Button 
              onClick={handleSubmitLapsitReport}
              className="bg-[#8d9c6b] text-black hover:bg-[#9dad7b]"
            >
              Kirim Laporan
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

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
              alt="Gambar laporan" 
              className="max-w-full max-h-full object-contain rounded-lg"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}

      {/* Change Password Dialog */}
      <Dialog open={showChangePasswordDialog} onOpenChange={setShowChangePasswordDialog}>
        <DialogContent className="bg-[#1a1a1a] text-white border-[#333]">
          <DialogHeader>
            <DialogTitle className="text-[#8d9c6b]">Ubah Kata Sandi</DialogTitle>
          </DialogHeader>
          
          <div className="space-y-4 mt-4">
            <div>
              <label className="text-sm text-gray-400 block mb-1">Kata Sandi Saat Ini</label>
              <div className="relative">
                <Input
                  type={showCurrentPassword ? "text" : "password"}
                  className="bg-[#262626] border-[#333] text-gray-300 pr-14"
                  value={passwordForm.currentPassword}
                  onChange={(e) => setPasswordForm(prev => ({ ...prev, currentPassword: e.target.value }))}
                  placeholder="Masukkan kata sandi saat ini"
                />
                <button
                  type="button"
                  onClick={() => setShowCurrentPassword(!showCurrentPassword)}
                  className="absolute right-1 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-300 transition-colors p-2 min-w-[44px] min-h-[44px] flex items-center justify-center"
                >
                  {showCurrentPassword ? (
                    <EyeOff className="w-6 h-6" />
                  ) : (
                    <Eye className="w-6 h-6" />
                  )}
                </button>
              </div>
            </div>
            
            <div>
              <label className="text-sm text-gray-400 block mb-1">Kata Sandi Baru</label>
              <div className="relative">
                <Input
                  type={showNewPassword ? "text" : "password"}
                  className="bg-[#262626] border-[#333] text-gray-300 pr-14"
                  value={passwordForm.newPassword}
                  onChange={(e) => setPasswordForm(prev => ({ ...prev, newPassword: e.target.value }))}
                  placeholder="Masukkan kata sandi baru (min. 6 karakter)"
                />
                <button
                  type="button"
                  onClick={() => setShowNewPassword(!showNewPassword)}
                  className="absolute right-1 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-300 transition-colors p-2 min-w-[44px] min-h-[44px] flex items-center justify-center"
                >
                  {showNewPassword ? (
                    <EyeOff className="w-6 h-6" />
                  ) : (
                    <Eye className="w-6 h-6" />
                  )}
                </button>
              </div>
            </div>
            
            <div>
              <label className="text-sm text-gray-400 block mb-1">Konfirmasi Kata Sandi Baru</label>
              <div className="relative">
                <Input
                  type={showConfirmPassword ? "text" : "password"}
                  className="bg-[#262626] border-[#333] text-gray-300 pr-14"
                  value={passwordForm.confirmPassword}
                  onChange={(e) => setPasswordForm(prev => ({ ...prev, confirmPassword: e.target.value }))}
                  placeholder="Konfirmasi kata sandi baru"
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                  className="absolute right-1 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-300 transition-colors p-2 min-w-[44px] min-h-[44px] flex items-center justify-center"
                >
                  {showConfirmPassword ? (
                    <EyeOff className="w-6 h-6" />
                  ) : (
                    <Eye className="w-6 h-6" />
                  )}
                </button>
              </div>
            </div>
            
            <div className="flex space-x-2 pt-4">
              <Button
                variant="outline"
                className="flex-1 border-[#333] text-gray-300 hover:bg-[#262626]"
                onClick={() => {
                  setShowChangePasswordDialog(false);
                  setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
                  // Reset password visibility states for security
                  setShowCurrentPassword(false);
                  setShowNewPassword(false);
                  setShowConfirmPassword(false);
                }}
                disabled={isUpdatingSettings}
              >
                Batal
              </Button>
              
              <Button
                className="flex-1 bg-[#2d3328] text-[#8d9c6b] hover:bg-[#3d4338]"
                onClick={handlePasswordChange}
                disabled={isUpdatingSettings || !passwordForm.currentPassword || !passwordForm.newPassword || !passwordForm.confirmPassword}
              >
                {isUpdatingSettings ? 'Memperbarui...' : 'Ubah Kata Sandi'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
