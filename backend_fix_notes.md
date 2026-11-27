# Backend Fix Notes — VCOMM-web

> Dokumen ini berisi catatan teknis komprehensif terkait bug/inkonsistensi yang ditemukan di backend
> melalui analisis kode. Belum ada yang dieksekusi; ini murni catatan untuk dikerjakan nanti.

---

## 🔴 CRITICAL — Bug Status Online/Offline di `/api/conversations/:id/members`

### Masalah
Endpoint `GET /api/conversations/:id/members` mengembalikan status online/offline yang **stale (basi)** karena membaca langsung dari kolom `users.status` di database — bukan dari `clients` Map yang merupakan sumber kebenaran real-time.

### Root Cause
Terdapat **dua sumber kebenaran yang tidak sinkron**:

| Sumber | Metode | Status yang dikembalikan |
|---|---|---|
| `GET /api/all-users` | `UsersService.enrichUserWithStatus()` | ✅ **Dinamis** — cek `clients` Map |
| `GET /api/conversations/:id/members` | `storage.getConversationMembers()` | ❌ **Stale** — baca DB column langsung |

**File yang terdampak:**
- [`server/storage.ts` L389–411](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/storage.ts#L389-411) — `getConversationMembers()` membaca `users.status` dari DB
- [`server/services/conversations.service.ts` L83–84](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/services/conversations.service.ts#L83-84) — tidak ada enrichment
- [`server/controllers/conversations.controller.ts` L229–234](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/controllers/conversations.controller.ts#L229-234) — tidak ada enrichment

### Solusi yang Direkomendasikan
`ConversationsService` perlu diinjeksi dengan `clients` Map (seperti `UsersService` yang sudah memiliki `setClientsProvider()`), dan method `getConversationMembers` perlu menerapkan `enrichUserWithStatus()` yang sama.

```ts
// conversations.service.ts — yang perlu ditambahkan:
constructor(
  private storage: IStorage,
  private getClients?: () => Map<number, Map<string, any>> // tambahkan ini
) {}

async getConversationMembers(conversationId: number): Promise<any[]> {
  const members = await this.storage.getConversationMembers(conversationId);
  if (!this.getClients) return members;
  
  return members.map(member => {
    const userClients = this.getClients!().get(member.userId);
    const isOnline = userClients && userClients.size > 0;
    return { ...member, status: isOnline ? 'online' : 'offline' };
  });
}
```

Dan di `routes.ts`, saat membuat `ConversationsService` perlu dipass `() => clients`.

---

## 🟠 HIGH — Inkonsistensi Penanganan Status di Database

### Masalah
Ada konflik antara kode lama dan kode baru terkait apakah status disimpan ke DB atau tidak.

**Bukti kode yang saling bertentangan:**

1. **`auth.ts` L257** — Saat login via HTTP, status `'online'` **DITULIS** ke database:
   ```ts
   await storage.updateUserStatus(user.id, 'online');
   ```

2. **`auth.ts` L318** — Saat logout via HTTP, status `'offline'` **DITULIS** ke database:
   ```ts
   await storage.updateUserStatus(req.session.user.id, 'offline');
   ```

3. **`auth.handler.ts` L80** — Saat WebSocket auth, update DB **DINONAKTIFKAN** (di-comment):
   ```ts
   // await storage.updateUserStatus(userId, 'online'); // We no longer update database status
   ```

4. **`websocket-server.ts` L248** — Saat WebSocket disconnect, update DB **DINONAKTIFKAN**:
   ```ts
   // await storage.updateUserStatus(ws.userId, 'offline'); // We no longer update
   ```

5. **`websocket-server.ts` L51–58** — `resetAllUsersOffline()` pada startup **DINONAKTIFKAN**:
   ```ts
   /*
   storage.resetAllUsersOffline().then(...) // no longer needed as status is dynamic
   */
   ```

### Dampak
- Kolom `users.status` di database mengandung nilai yang tidak bisa dipercaya
- User yang login via web (HTTP) status-nya diupdate ke DB, tapi user mobile (WebSocket) tidak
- Setelah server restart, kolom DB mungkin masih berisi `'online'` untuk user yang sudah tidak aktif karena `resetAllUsersOffline` di-skip

### Solusi yang Direkomendasikan
**Pilih satu strategi secara konsisten:**

**Opsi A (Rekomendasi) — Pure in-memory (WebSocket only):**
- Hapus semua `storage.updateUserStatus()` dari `auth.ts` login/logout
- Biarkan status murni dikelola oleh `clients` Map via WebSocket
- Aktifkan kembali `resetAllUsersOffline()` saat server startup untuk membersihkan data stale di DB
- Pastikan **semua** endpoint yang mengembalikan `status` user menggunakan `enrichUserWithStatus()`

**Opsi B — Hybrid (DB sebagai persistence):**
- Aktifkan kembali semua `updateUserStatus()` yang di-comment
- Pastikan `resetAllUsersOffline()` dijalankan saat server startup
- Tapi ini lebih lambat karena setiap status change → DB write

---

## 🟡 MEDIUM — `ConversationsService` Tidak Dapat Akses `clients` Map

### Masalah
`ConversationsService` dibuat tanpa akses ke `clients` Map, sehingga tidak bisa menentukan status real-time user.

**File:** [`server/routes.ts` L ±158–174](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/routes.ts)

```ts
// Saat ini:
const conversationsService = new ConversationsService(storage);
// ↑ Tidak ada clients Map yang diinject

// Bandingkan dengan UsersService yang sudah benar:
usersService.setClientsProvider(() => clients); // ✅
```

### Solusi
Inject `clients` ke `ConversationsService` setelah WebSocket server dibuat, mirip pola `usersService.setClientsProvider()`.

---

## 🟡 MEDIUM — Nama Direct Chat Masih Menggunakan Format Raw `Direct Chat {id1}-{id2}`

### Masalah
Saat direct chat dibuat, nama conversation yang disimpan ke DB adalah:
```ts
name: `Direct Chat ${currentUserId}-${otherUserId}`
```
**File:** [`server/services/conversations.service.ts` L36](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/services/conversations.service.ts#L36)

Format ini kemudian harus di-parse ulang di sisi mobile untuk mendapatkan nama yang bisa dibaca manusia. Ini fragile — jika format berubah, parsing di mobile akan rusak.

### Dampak
- Mobile harus melakukan regex matching `Direct Chat (\d+)-(\d+)` untuk mendapatkan user ID
- Sangat rentan terhadap breaking change jika naming convention berubah
- Tidak internalization-friendly

### Solusi yang Direkomendasikan
Simpan `otherUserId` di tabel conversations (sudah ada kolom tersebut), dan gunakan nama asli user (callsign/fullName) sebagai display name yang di-resolve di backend saat query, bukan di-hardcode sebagai nama conversation.

---

## 🟡 MEDIUM — `isUserOnline()` di `storage.ts` Membaca dari DB (Tidak Akurat)

### Masalah
Method `isUserOnline()` di [`storage.ts` L159–162](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/storage.ts#L159-162) membaca dari kolom DB:

```ts
async isUserOnline(userId: number): Promise<boolean> {
  const user = await this.getUser(userId);
  return user?.status === 'online'; // ← Dari DB, tidak akurat!
}
```

Method ini tidak digunakan secara luas saat ini, tapi jika digunakan di masa depan akan memberikan hasil yang salah.

### Solusi
Method ini harus dihapus atau direfactor untuk menerima `clients` Map sebagai parameter, atau dihapus dan digantikan dengan pengecekan langsung ke `clients` Map.

---

## 🔵 LOW — Dead Code: Method `updateUserStatus` di `UsersService`

### Masalah
Method ini sudah tidak berfungsi secara real — hanya mengembalikan user dengan status dinamis tapi tidak benar-benar mengupdate status ke DB maupun in-memory:

```ts
// users.service.ts L44–50
async updateUserStatus(userId: number, status: string): Promise<User | undefined> {
  // We no longer save status to DB, but we keep this method for backward compatibility
  const user = await this.getUserById(userId);
  return user;
}
```

**File:** [`server/services/users.service.ts` L44–50](file:///D:/Documents/Project-Internal-Spero/VCOMM-web/server/services/users.service.ts#L44-50)

### Dampak
Memanggil method ini memberikan kesan seolah status berhasil diupdate, padahal tidak ada perubahan. Ini bisa membingungkan developer lain.

### Solusi
Hapus method ini dan update semua caller untuk tidak memanggilnya, atau ganti dengan implementasi yang benar.

---

## 📋 Ringkasan Prioritas

| No | Issue | Prioritas | File Utama |
|---|---|---|---|
| 1 | Status stale di `/api/conversations/:id/members` | 🔴 Critical | `storage.ts`, `conversations.service.ts` |
| 2 | Inkonsistensi DB write untuk status user | 🟠 High | `auth.ts`, `auth.handler.ts`, `websocket-server.ts` |
| 3 | `ConversationsService` tidak punya akses `clients` | 🟡 Medium | `routes.ts`, `conversations.service.ts` |
| 4 | Nama Direct Chat format raw di DB | 🟡 Medium | `conversations.service.ts` |
| 5 | `isUserOnline()` membaca dari DB | 🟡 Medium | `storage.ts` |
| 6 | Dead code `updateUserStatus` di `UsersService` | 🔵 Low | `users.service.ts` |

---

> **Catatan:** Issue no. 1 dan 3 saling berkaitan — menyelesaikan no. 3 adalah prasyarat untuk menyelesaikan no. 1.
> Sebaiknya dikerjakan bersamaan dalam satu sesi.
