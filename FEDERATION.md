# Federasi Antar Site (Phase 2)

Personil di site berbeda bisa chat, group chat, kirim lampiran, call, dan video call tanpa pindah
server. Setiap personil tetap login di server site-nya sendiri. Tidak ada server pusat: setiap
server terhubung ke server site lain yang di-pairing dengannya (mesh). Site yang tidak di-pairing
langsung tetap bisa saling berkomunikasi lewat site yang tersambung ke keduanya (lihat **Routing**).

> Status: chat, group chat, lampiran, status pesan, presence, status site, call dan video call
> 1:1, serta group call (audio/video) lintas site sudah jalan.

## Cara kerja singkat

- **Lapis 1: link antar server.** Setiap server mengirim heartbeat ke setiap peer (default 15 detik).
  - Status per pasangan site: `connected`, `connecting` (gagal tapi masih dalam toleransi), atau `disconnected` (gagal 3x berturut-turut).
  - Link Site 1↔Site 2 tidak memengaruhi Site 1↔Site 3.
- **Routing lewat site lain.** Kalau S2 dan S3 sama-sama hanya di-pairing ke S1, S2 menjangkau S3 **lewat S1**.
  - Setiap heartbeat membawa daftar site yang bisa dijangkau penjawabnya, dengan jumlah hop (maksimal 4).
  - Link langsung selalu dipakai lebih dulu. Kalau link langsung putus tapi ada rute lain, komunikasi tetap jalan lewat rute itu.
  - Yang ikut diteruskan: pesan, status pesan, read receipt, typing, perubahan grup, presence, daftar personil, lampiran, dan sinyal call.
  - Site perantara tidak menyimpan pesan. Ia meneruskan langsung dan menjawab dengan hasil dari site tujuan. Kalau tujuan tidak terjangkau, pesan tetap `PENDING` di antrean site asal dan dikirim setelah rute pulih.
  - Status Site di app dan web menampilkan "lewat S1". Admin → Federasi memisahkan **Server tersambung** (langsung) dan **Terjangkau lewat site lain**.
- **Lapis 2: personil.** Daftar personil site lain disalin sebagai *shadow user* (`nrp@SITE`, kolom `home_site`).
  - Presence online/offline hanya tampil kalau link site-nya `connected`.
  - App hanya bicara ke servernya sendiri dan tidak pernah menghubungi server lain.
- **Pesan.** Pesan ke personil site lain masuk antrean `federation_outbox`, lalu dikirim saat link `connected`. Status yang dilihat pengirim:
  - `PENDING`: menunggu site tujuan.
  - `SENT`: sudah di server tujuan, personil belum connect.
  - `DELIVERED`: sudah diterima perangkat.
  - `READ`: sudah dibaca.
- **Call dan video call 1:1.**
  - Sinyal call (masuk, terima, tolak, tutup, offer/answer/ICE) diteruskan ke server site lawan bicara (langsung atau lewat site perantara), berurutan, dan **tidak** masuk antrean. Call tidak pernah di-pending-kan.
  - Setiap site menyimpan riwayat call-nya sendiri. Timeout 30 detik (tidak diangkat → `missed`) dipegang site pemanggil.
  - Perilaku sesuai status link:

    | Link ke site lawan | Call baru | Call yang sedang berdering | Call yang sudah tersambung |
    |---|---|---|---|
    | `connected` | Bisa | Normal | Normal |
    | `connecting` | Ditolak: "Site personil tidak terhubung" | Tetap menunggu | Tetap jalan |
    | `disconnected` | Ditolak (tercatat di riwayat) | Gagal dengan pesan yang sama | Tetap jalan selama media masih mengalir; app menutup sendiri kalau media putus |

  - Media (suara/video) tidak lewat server VCOMM: device ke TURN site sendiri, lalu TURN ke TURN antar site (lihat syarat jaringan).
- **Group call lintas site.**
  - Room call dipegang oleh **site pemilik grup** (`conversations.home_site`; null = site ini). Tidak ada room di site lain.
  - Mulai, gabung, keluar, tolak, dan minta daftar peserta dari personil site lain diteruskan ke site pemilik (event `group_call.command`). Site pemilik menjalankannya seperti dari socket lokal, lalu mengirim undangan, daftar peserta, `participant_left`, dan `group_call_ended` ke site masing-masing member (`group_call.signal`). Semua id diterjemahkan ke id lokal penerima.
  - Offer/answer/ICE antar dua peserta dikirim **langsung** dari site pengirim ke site penerima, tanpa lewat site pemilik.
  - Member site lain dihitung online kalau presence-nya online dan link site-nya `connected`.
  - Site non-pemilik menyimpan salinan ringan call yang sedang aktif (untuk tombol rejoin `GET /api/conversations/:id/active-call`, dan untuk memberi tahu site pemilik kalau personilnya disconnect) serta mencatat riwayat call-nya sendiri.
  - Site pemilik tidak terjangkau → mulai/gabung call ditolak dengan `group_call_ended` `reason: site_unreachable` ("Site pemilik grup tidak terhubung").
  - Kapan call berakhir sendiri. Semua member di semua site menerima `group_call_ended` dengan `reason`:

    | Kondisi | `reason` | Riwayat |
    |---|---|---|
    | Tidak ada member yang bisa diundang | `no_participants` | missed |
    | Belum ada yang menerima dan semua yang diundang menolak | `all_declined` | rejected |
    | Belum ada yang menerima setelah `GROUP_CALL_RING_TIMEOUT_MS` (default 30 detik) | `no_answer` | missed |
    | Call sudah diterima, lalu tinggal 1 orang di room | `everyone_left` | ended |

  - **Rejoin** (`GET /api/conversations/:id/active-call` mengembalikan `callId`, `participants`, `callType`) cukup dengan `join_group_call` ke `callId` itu, tanpa `start_group_call`, sehingga tidak ada member yang berdering lagi.
  - Link ke suatu site putus → di site pemilik, personil site itu dikeluarkan dari call (peserta lain diberi tahu). Call yang sedang berjalan di site lain dibiarkan selama media masih mengalir.
  - Seperti call 1:1, sinyal group call berurutan dan **tidak** masuk antrean. Media tetap mesh lewat TURN, jadi bandwidth Starlink perlu diperhatikan untuk video dengan banyak peserta.
  - Tes otomatis: `node scripts/federation-group-call-e2e.mjs` dengan `E2E_DB_S1`–`E2E_DB_S3` (3 site, saling di-pairing).
- **Keamanan.**
  - Setiap request antar server ditandatangani HMAC-SHA256 dengan secret per pasangan site, berlaku ±5 menit.
  - Site hanya boleh mengirim sinyal call atas nama user-nya sendiri, dan hanya untuk call yang melibatkan user itu.
  - Group call: command hanya diterima dari site si personil, dan personil itu harus member grup. Pesan room hanya diterima dari site pemilik grup. Pengirim offer/answer/ICE selalu user socket, bukan id dari payload.
  - WebSocket app wajib membawa session token. ID pemanggil diambil dari sesi, bukan dari data yang dikirim app.
  - **Risiko routing:** site perantara bisa membaca semua yang ia teruskan. Site tujuan juga memercayai klaim perantara tentang site asal sebuah pesan. Belum ada tanda tangan dari site asal yang bisa diperiksa ujung ke ujung. Karena itu, hanya pasangkan site yang dipercaya untuk meneruskan lalu lintas site lain.

## Konfigurasi per site

Environment variable di container app:

| Variable | Contoh | Keterangan |
|---|---|---|
| `FEDERATION_ENABLED` | `true` | Aktifkan federasi |
| `FEDERATION_SITE_CODE` | `PUSDATIN` | Kode unik site, `A-Z 0-9 _ -`, maks 32 karakter |
| `FEDERATION_SITE_NAME` | `Pusdatin` | Nama yang tampil di app |
| `FEDERATION_PUBLIC_URL` | `http://10.0.1.5:5000` | Alamat server ini yang bisa dijangkau site lain. Wajib untuk memulai pairing |
| `FEDERATION_REGISTRY_URL` | `http://blm.id:3003/api/v1` | Opsional. Master data IP: daftar site di Admin → Federasi (tes dan hubungkan per site) |
| `FEDERATION_REGISTRY_APP` | `chat` | Opsional. Kunci app VCOMM di master data IP |
| `FEDERATION_AUTO_INTRODUCE` | `true` | Opsional (default `true`). Site yang terjangkau lewat site lain tersambung langsung sendiri (lihat *Kenalan otomatis*) |
| `WS_HEARTBEAT_MS` | `10000` | Opsional. Selang ping server ke setiap socket app; socket yang tidak menjawab satu ping diputus pada ping berikutnya (10–20 detik) |
| `GROUP_CALL_SYNC_MS` | `10000` | Opsional. Selang pengiriman daftar peserta lengkap ke setiap peserta group call, supaya HP yang terlewat kabar join/keluar kembali benar sendiri |
| `CALL_FOREGROUND_GRACE_MS` | `20000` | Opsional. Peserta yang socket app-nya hilang (tinggal socket background) selama ini dikeluarkan dari group call |
| `BOOTSTRAP_SUPER_ADMIN_NRP` | `14011111` | Opsional. Akun lokal yang jadi super admin selama server belum punya super admin |
| `FEDERATION_PEERS_FILE` | `/app/federation-peers.json` | Opsional. Daftar peer statis (default `./federation-peers.json`) |
| `FEDERATION_HEARTBEAT_MS` | `15000` | Opsional |
| `FEDERATION_FAILURES_BEFORE_DISCONNECT` | `3` | Opsional. Toleransi sebelum status `disconnected` |
| `FEDERATION_MAX_CLOCK_SKEW_MS` | `300000` | Opsional. Jam antar server harus selisih kurang dari ini (pakai NTP) |
| `WS_ALLOW_LEGACY_AUTH` | `false` | **Jangan diaktifkan di site federasi.** Hanya untuk transisi build app lama |

### Minta hubungan (cara utama)

Hanya Super Admin. Tidak perlu mengedit file atau membagikan secret.

1. Super admin **Site A** membuka **Admin → Federasi**, memilih Site B di daftar master data IP (atau
   mengisi alamatnya di **Tambah server manual** dengan kolom kode kosong), lalu menekan **Minta hubungan**.
2. Super admin **Site B** langsung mendapat notifikasi (toast, angka di ikon Admin dan tab Federasi).
   Kartu **Permintaan hubungan dari site lain** menunjukkan site peminta, alamatnya, dan apakah alamat
   itu sesuai master data IP Site B.
3. Admin B menekan **Setujui**: muncul **kode 5 karakter** (huruf dan angka, tanpa I/O/0/1) yang
   berlaku 10 menit dan **hanya untuk Site A**. Admin B menyampaikannya ke admin A (telepon/radio).
   Atau **Tolak**.
4. Di Site A, baris Site B menampilkan "Disetujui": admin A mengetik kode lalu **Sambungkan**.
5. Kedua sisi menampilkan tahapannya: **Kode valid → Server terhubung → Data tersinkron (N personil)**.

Kode yang salah diketik 5 kali tidak berlaku lagi (admin B bisa menyetujui ulang untuk kode baru).
Permintaan yang tidak dijawab 10 menit kedaluwarsa. Permintaan baru dari site yang sama menggantikan
yang lama. Permintaan disimpan di memori server: restart server membatalkan permintaan yang masih terbuka.

### Kenalan otomatis: cukup pairing ke satu site

Site baru cukup di-pairing ke **satu** site yang sudah tergabung. Contohnya, B sudah tersambung ke C,
lalu admin menyambungkan A ke B:

1. Mula-mula A menjangkau C **lewat B**. Pesan, call, dan daftar personil langsung jalan, diteruskan B.
2. Dalam beberapa detik, B mengenalkan A dan C. Site dengan kode lebih kecil mengirim tawaran
   lewat B, dan site lawan menerimanya **otomatis**, karena B sudah dipercaya kedua sisi.
   Sebelum menerima, site lawan menguji bahwa alamat penawar memang bisa dijangkau langsung.
3. A dan C tersambung **langsung**. Di **Server tersambung**, baris itu bertanda "dikenalkan oleh B".
   Kalau B mati, A–C tetap jalan.

Kalau alamat site lain tidak bisa dijangkau langsung, misalnya jaringan antar site hanya lewat B,
lalu lintas tetap lewat B dan tawaran dicoba lagi setiap 5 menit. Statusnya tampil di
**Terjangkau lewat site lain** (Menghubungkan langsung / Tidak terjangkau langsung / Pernah dilepas admin).

- Link hasil kenalan bisa di-**Lepas** seperti link biasa. Sesudah dilepas, dua site itu **tidak
  dikenalkan lagi** (dicatat di kedua sisi, juga setelah restart) sampai admin menyambungkannya
  dengan kode pairing.
- Kenalan dimatikan dengan `FEDERATION_AUTO_INTRODUCE=false`.
- Keamanan: secret link langsung dihitung oleh kedua site (X25519) dan tidak pernah lewat jaringan,
  termasuk ke B. Site perantara secara teori bisa mengganti kunci saat kenalan. Itu sama dengan
  kepercayaan yang sudah diberikan ke perantara, yang memang meneruskan dan bisa membaca isi relay.

### Menyambungkan site dengan kode buatan sendiri (cara lama)

Mirip Termius: admin site tujuan membuat kode dulu, tanpa permintaan.

1. Admin **Site B** membuka **Admin → Federasi**, lalu menekan **Buat kode**.
   - Hasilnya kode `XXXX-XXXX-XXXX-XXXX`.
   - Kode sekali pakai dan berlaku 10 menit.
2. Kode itu diberikan ke admin **Site A**.
3. Admin Site A membuka **Admin → Federasi → Tambah server**, mengisi alamat Site B dan kodenya, lalu menekan **Hubungkan**. Hasilnya salah satu dari:
   - **Berhasil.** Kedua server menyimpan pasangan ini dan sejak itu tersambung sendiri, termasuk setelah restart.
   - **Kode pairing salah, sudah dipakai, atau kedaluwarsa.** Minta kode baru. Setelah 10 kali salah dari alamat yang sama, percobaan ditolak selama 10 menit.
   - **Server tidak terjangkau.** Cek alamat dan jaringan antar site.
   - **Bukan server yang dimaksud.** Alamat itu bukan server VCOMM, atau tidak bisa membuktikan kodenya.
   - **Jam tidak sinkron.** Selisih jam lebih dari 5 menit; perbaiki NTP.
4. **Lepas** di daftar "Server tersambung" memutus pasangan di kedua sisi. Pesan yang masih antre ke site itu tetap dikirim kalau site itu masih terjangkau lewat site lain.

Keamanan pairing:
- Kode tidak pernah dikirim mentah. Setiap sisi hanya membuktikan bahwa ia tahu kodenya (HMAC).
- Secret pasangan dihitung di masing-masing server lewat pertukaran kunci X25519, jadi secret tidak pernah lewat jaringan.
- Secret disimpan di tabel `federation_peers` dan tidak pernah ditampilkan ke client.
- Satu pairing berlaku dua arah. Tidak setiap pasangan site perlu di-pairing, karena site yang tersambung ke keduanya meneruskan lalu lintasnya. Pairing langsung tetap lebih cepat dan tidak bergantung pada site ketiga.

### Daftar site dari master data IP (registry)

Master data IP (`master-site`, di site dibuka lewat `http://blm.id:3003`) menjadi daftar site di
**Admin → Federasi** setiap server, supaya super admin tidak perlu mengetik alamat. Server membaca
daftar app `chat` dari sana setiap 5 menit (dan saat tombol **Baca ulang**), menyimpan salinan
terakhir, dan tetap menampilkan salinan itu saat master data IP tidak terjangkau. Master data IP hanya
buku alamat: tidak ada yang tersambung otomatis, dan trafik chat/call tidak lewat sana.

Langkah:
1. Isi `FEDERATION_REGISTRY_URL=http://blm.id:3003/api/v1` di `.env` site, lalu `up -d`.
   `FEDERATION_SITE_CODE` sebaiknya sama dengan kode site di master data IP (misalnya `SITE-14`),
   supaya baris "Server ini" dikenali.
   - Cek container bisa membaca registry:
     `docker exec vcomm-messenger node -e "fetch('http://blm.id:3003/api/v1/apps/chat').then(r=>console.log(r.status))"`.
     Kalau gagal karena nama `blm.id` tidak dikenal di dalam container, pakai IP-nya di URL.
2. Di kartu **Site dari master data IP**, pilih site lalu tekan **Tes koneksi**. Hasilnya:
   - berhasil, dengan waktu respons;
   - tidak terjangkau (jaringan antar site, atau VCOMM di sana mati);
   - bukan server VCOMM, atau federasi belum aktif di sana;
   - kode site di server itu berbeda dengan master data IP (samakan `FEDERATION_SITE_CODE` di sana);
   - jam tidak sinkron (lebih dari 5 menit).
3. Tekan **Minta hubungan** (lihat "Minta hubungan" di atas): admin site itu menyetujui dan
   menyampaikan kode 5 karakter. Hubungan berlaku dua arah.
4. **Lepas** di baris yang sama memutus hubungan di kedua sisi.

Catatan:
- Hanya alamat yang ada di daftar yang bisa dites lewat tombol ini; site di luar master data IP
  dihubungkan lewat kartu **Tambah server manual**.
- Entri dengan IP `0.0.0.0` atau tidak valid dilewati. Jawaban registry yang kosong diabaikan (daftar
  terakhir tetap dipakai).
- Endpoint tulis `master-site` (`POST/PUT/DELETE /api/v1/sites`, `PATCH /api/v1/sites/:code/ips/:appKey`)
  saat ini belum memakai login atau API key. Karena kepercayaan antar site tetap dari kode pairing,
  alamat yang salah di master data IP tidak membuat server lain dipercaya, tapi tetap sebaiknya
  dijaga di `master-site`.

### Peran admin

| Aksi | Admin | Super Admin |
|---|---|---|
| Dashboard, Users (aktif/nonaktif/hapus personil biasa), Config, Ranks, Branches, Log | ✓ | ✓ |
| Ubah peran (User / Admin / Super Admin) | – | ✓ |
| Nonaktifkan atau hapus akun admin dan super admin | – | ✓ |
| Federasi (pairing, master data IP) | – | ✓ |

- Tidak ada yang bisa mengubah peran, menonaktifkan, atau menghapus akunnya sendiri, dan super admin
  aktif terakhir tidak bisa diturunkan. Akun dari site lain dikelola di site asalnya.
- Akun yang dinonaktifkan langsung keluar dari semua perangkat dan tidak bisa login. Semua perubahan
  tercatat di **Admin → Security** (log aktivitas admin).
- **Super admin bawaan image Docker:** setiap container baru otomatis membuat akun `super_admin` bawaan (`NRP` `99999999`, password `admin123!!`, callsign `SUPERADMIN`) lewat `seed.ts` jika NRP tersebut belum ada (bisa diubah via `DEFAULT_ADMIN_NRP`/`DEFAULT_ADMIN_PASSWORD`, atau dimatikan dengan `SEED_DEFAULT_ADMIN=false`).
- **Super admin pertama** tanpa SQL (untuk mengangkat akun lokal yang sudah ada): isi `BOOTSTRAP_SUPER_ADMIN_NRP=<NRP akun lokal>` di `.env`, lalu
  `up -d`. Hanya berlaku selama server belum punya super admin aktif. Setelah itu peran diatur dari
  Admin → Users.
- Semua akun, termasuk admin dan super admin, tampil di daftar personil site lain, jadi admin antar
  site juga bisa saling chat dan call. Peran admin hanya berlaku di server asalnya.

### Peer statis lewat file (alternatif)

Isi `federation-peers.json` (file ini **tidak** di-commit karena berisi secret):

```json
[
  { "siteCode": "KEMHAN-MM", "siteName": "Kemhan MM", "baseUrl": "http://172.27.100.72:5000",
    "secret": "<secret pasangan PUSDATIN<->KEMHAN-MM, min 32 karakter>" }
]
```

Aturan secret:
- Satu secret untuk setiap pasangan site, dan nilainya **sama** di kedua sisi.
- Buat secret dengan `openssl rand -hex 32`.
- 22 site berarti setiap server punya 21 entri peer.

## Syarat jaringan (cek, bukan ubah topologi)

Dari server site A ke server site B, dan sebaliknya:
- TCP ke port app (default `5000`), path `/federation/v1/*`. Ini cukup untuk chat dan sinyal call.
  - Uji cepat: `curl http://<IP-B>:5000/federation/v1/hello`. Hasilnya harus `401 Unknown peer`, yang berarti server bisa dijangkau. Kalau timeout, berarti diblokir.
- Untuk **suara/video call**: UDP `3478` dan UDP `49152-65535` antar server TURN (coturn) kedua site.
  - Tanpa ini call tetap "tersambung" (sinyal lewat), tapi tidak ada suara/video.

### STUN/TURN per site (tanpa internet)

Setiap site memakai coturn miliknya sendiri untuk STUN dan TURN. App, web, dan desktop mengambil alamat
dan kredensialnya dari server site itu (`GET /api/webrtc/ice-servers`), bukan dari STUN publik atau
password tetap. Kredensial TURN berlaku 12 jam dan ditandatangani dengan secret yang sama di app dan
coturn (`use-auth-secret`), jadi tidak ada akun TURN yang perlu dikelola.

Isi di `.env` setiap site (dipakai `docker-compose*.yml`):

| Variabel | Isi |
|---|---|
| `TURN_SECRET` | Wajib. String acak panjang, beda tiap site, sama untuk `vcomm-app` dan `coturn` (`openssl rand -hex 32`) |
| `TURN_EXTERNAL_IP` | IP server site itu yang bisa dijangkau device dan TURN site lain; menjadi `--external-ip`/`--relay-ip` coturn |
| `TURN_PUBLIC_HOST` | Opsional. Alamat coturn untuk client kalau beda dari alamat server VCOMM |

Tanpa `TURN_SECRET`, compose tidak mau jalan. Kalau server dijalankan tanpa compose dan tanpa
`TURN_SECRET`, client hanya mendapat STUN (call di jaringan yang sama tetap jalan, lintas NAT/site
tanpa suara). coturn kini memakai host network di semua compose, karena rentang relay 49152–65535
tidak praktis dipetakan lewat Docker.

## Coba lokal: 5 site berisi data, tanpa Docker

```bash
# 1. Buat dan isi vcomm_s1 sampai vcomm_s5. Semua database dihapus dulu, khusus dev.
npx tsx scripts/seed-sites.ts
# 2. Build client web (sekali saja)
npx vite build
# 3. Jalankan kelima site dalam satu terminal: http://<IP-laptop>:5101 sampai 5105
node scripts/run-sites.mjs --host <IP-laptop>
```

Login Postgres diambil dari `DATABASE_URL` di `.env` (server dan password-nya; nama database diganti).
Bisa ditimpa dengan `SEED_PG_URL`, atau password saja dengan `PGPASSWORD`.

### Simulasi koneksi Starlink tersendat

Saat `run-sites.mjs` berjalan, tekan angka site di terminal untuk menurunkan kualitas koneksi
antar-servernya. Setiap tekanan berpindah ke mode berikutnya: normal, `slow`, `flaky`, `down`, `flap`, lalu normal lagi.

| Mode | Perilaku |
|---|---|
| `slow` | Tertunda 1,5–4 detik, sebagian kecil hilang |
| `flaky` | Tertunda sampai 2,5 detik, sekitar 1 dari 3 hilang |
| `down` | Tidak ada yang lewat |
| `flap` | 25 detik normal, 20 detik putus, berulang |

Tombol `0` mengembalikan semua site, `?` menampilkan status. Bisa juga dari awal:
`node scripts/run-sites.mjs --degrade 3:slow,5:flaky`.

Yang terpengaruh hanya lalu lintas antar site (dua arah). Personil tetap bisa memakai site-nya sendiri,
jadi tampilannya sama seperti uplink Starlink yang buruk. Yang bisa dilihat: status site berubah ke
`connecting` lalu `disconnected` (heartbeat 15 detik, tiga kali gagal), pesan ke site itu tetap ⏱ lalu naik ke ✓ dan ✓✓
setelah pulih, dan call ke site itu ditolak. Fitur ini nonaktif kecuali variabel `FEDERATION_NETWORK_SIM_FILE`
diisi, yang hanya dilakukan `run-sites.mjs`.

Sesi login disimpan di tabel `sessions` di database setiap site, jadi restart server tidak membuat
device logout. `SESSION_STORE=memory` mengembalikan sesi di memori (hilang setiap restart).

Isi setiap site i:
- Admin NRP `10iiiii`: S1 `1011111`, S2 `1022222`, S3 `1033333`, S4 `1044444`, S5 `1055555`.
- Personil `10i0001`–`10i0005`, misalnya S1 `1010001`–`1010005`: ALFA untuk S1, BRAVO untuk S2, CHARLIE untuk S3, DELTA untuk S4, ECHO untuk S5.
- `1090001` DANSATGAS dan `1090002` PASI-OPS ada di semua site dengan NRP yang sama. Saat ini keduanya tampil dobel (`1090001@S2` dan seterusnya) sampai revisi identitas per NRP dikerjakan.
- Satu grup dan dua DM.
- Semua password `12345678`.

Kelima site mulai **belum saling kenal**. Login sebagai admin, lalu sambungkan lewat **Admin → Federasi**.
- `--sites 3` menjalankan lebih sedikit site.
- `--host <IP-LAN>` dipakai kalau HP atau laptop lain ikut mengakses.
- `--base-port 5200` memindahkan port.

Tes otomatis pairing: `node scripts/federation-pairing-e2e.mjs`. Tes routing (3 site, S2 dan S3 hanya di-pairing ke S1): `node scripts/federation-relay-e2e.mjs`, dengan `E2E_DB_S1`–`E2E_DB_S3`. Isi `E2E_DB_S1` dan `E2E_DB_S2` dengan dua database kosong yang skemanya sudah di-push.

## Coba lokal dengan Docker (2 site dalam satu segmen)

```bash
docker compose -f docker-compose.federation.yml up -d --build
# Site S1: http://localhost:5101, Site S2: http://localhost:5102
```

Langkah uji:
1. Daftarkan user di masing-masing site.
2. Login dan buka daftar personil: personil site lain muncul dengan badge site.
3. Chat lintas site.

Status link dapat dilihat di `GET /api/federation/sites` (perlu login), di app pada menu **Settings → STATUS SITE**, atau di web pada menu **Pengaturan → Status Site**.

Di web dan app, header chat menampilkan Online, Offline, atau "Site X tidak terhubung". Pesan sendiri diberi tanda: jam = pending, ✓ = sent, ✓✓ = delivered, ✓✓ biru = read.

## Uji 2 site sungguhan (lewat Starlink)

Tujuan: membuktikan dua server site tersambung langsung tanpa server pusat, pesan tidak hilang saat
Starlink putus, dan call memakai TURN masing-masing site. Pakai 2 site yang tidak dipakai personil.

### Persiapan

1. **Image.** Di mesin build (butuh internet):
   ```bash
   docker build -t vcomm-backend:phase2-20261109 -t vcomm-backend:latest .
   docker save vcomm-backend:phase2-20261109 | gzip > vcomm-backend-phase2-20261109.tar.gz
   ```
   Di server site: `gunzip -c vcomm-backend-phase2-20261109.tar.gz | docker load`, lalu
   `docker tag vcomm-backend:phase2-20261109 vcomm-backend:latest`. Kalau server tidak bisa menarik image
   dari internet, kirim juga `coturn/coturn`, `postgres:15-alpine`, `redis:7-alpine`, `nginx:alpine`,
   dan `gotify/server` lewat `docker save`.
2. **File yang ikut dikirim:** `docker-compose.prod.yml`, `turnserver.conf`, dan
   `.env.docker.example`. `nginx.conf` milik server tidak berubah. Kalau server memakai compose sendiri, salin variabel `FEDERATION_*` dan
   `TURN_*`, serta blok `coturn` (perintah `--static-auth-secret`, `network_mode: host`).
3. **Backup (disarankan):** `docker exec vcomm-postgres pg_dump -U vcomm_user vcomm_db > vcomm_before_phase2.sql`.
   Skema versi ini hanya menambah kolom dan tabel, jadi data lama tetap utuh. Semua personil perlu login
   ulang sekali (sesi pindah ke tabel `sessions`).
4. **`.env` di tiap site** (nilai beda per site):

   | Variabel | Site A | Site B |
   |---|---|---|
   | `FEDERATION_ENABLED` | `true` | `true` |
   | `FEDERATION_SITE_CODE` | `SITE-01` | `SITE-02` |
   | `FEDERATION_SITE_NAME` | nama site A | nama site B |
   | `FEDERATION_PUBLIC_URL` | `http://<IP-A>:5000` | `http://<IP-B>:5000` |
   | `TURN_SECRET` | `openssl rand -hex 32` | nilai lain |
   | `TURN_EXTERNAL_IP` | `<IP-A>` | `<IP-B>` |
   | `SESSION_SECRET` | acak | acak |

5. **Jalankan:** `docker compose -f docker-compose.prod.yml up -d`. Log app (`docker logs vcomm-messenger`)
   harus menampilkan migrasi 003 dan 004 dan `[Federation] Site SITE-01 (...) with 0 peer(s)`.
6. **Cek jaringan** dari server A ke B dan sebaliknya:
   - `curl http://<IP-B>:5000/federation/v1/pair/info` membalas kode site B.
   - UDP `3478` dan `49152-65535` antar server, dan dari device ke server site-nya sendiri.
   - Jam kedua server selisih kurang dari 5 menit (`date -u` di keduanya; pakai NTP lokal kalau perlu).
7. **Device:** APK terbaru (Login → Manual → IP site, port 5000), dan exe desktop dengan
   `webviewUrl` / `WEBVIEW_URL=http://<IP>:5000`.

### Langkah uji

| # | Uji | Hasil yang diharapkan |
|---|---|---|
| 1 | Login di tiap site seperti biasa | Fitur lama tetap jalan |
| 2 | Super admin A **Buat kode**. Super admin B memilih site A di daftar master data IP, **Tes koneksi**, lalu **Hubungkan** dengan kode itu (atau **Tambah server manual** dengan `http://<IP-A>:5000`) | Tes berhasil, lalu "Berhasil", kedua sisi tersambung |
| 3 | Daftar personil | Personil site lain tampil dengan badge site |
| 4 | Chat 1:1 dua arah | Tanda jam, ✓, ✓✓, lalu ✓✓ biru saat dibaca |
| 5 | Grup berisi personil A dan B, kirim foto dan dokumen | Tampil dan bisa dibuka di kedua sisi |
| 6 | Call suara dan video 1:1 dua arah | Suara dan gambar dua arah. Tersambung tanpa suara berarti UDP TURN tertutup |
| 7 | Group call 3 orang (2 di A, 1 di B) | Semua saling dengar |
| 8 | Matikan Starlink site B sekitar 2 menit | Di A, site B "menghubungkan" lalu "terputus". Pesan ke B tertahan (jam). Call ke B langsung ditolak dengan pesan site tidak terhubung |
| 9 | Nyalakan lagi Starlink B | Tersambung sendiri, pesan tertahan terkirim tanpa diulang |
| 10 | Restart container app A | Personil tidak ter-logout |

Kalau ada yang gagal, simpan `docker logs vcomm-messenger` kedua site dan waktu kejadiannya.

### Belum ada di versi ini (bukan bug)

- NRP yang sama terdaftar di dua site tampil dua kali (`nrp@SITE`). Diperbaiki di tahap identitas NRP.
- Satu NRP bisa login di dua site sekaligus.
- Endpoint tulis master data IP (`master-site`) belum dijaga login; sebaiknya diperbaiki di sana.

## Migrasi

- `migrations/003_add_federation_and_devices.sql` menambah kolom/tabel federasi dan `user_devices` (Hardware ID per login). File ini idempoten dan otomatis dijalankan oleh `docker-entrypoint.sh`.
- Pesan lama otomatis mendapat `global_id` dan status `sent`.
- `migrations/004_federation_peers.sql` menambah tabel `federation_peers` untuk site hasil pairing.
- `migrations/005_federation_registry_cache.sql` menambah tabel `federation_registry_cache`: salinan terakhir daftar site dari master data IP.
- `migrations/006_conversation_last_read.sql` menambah penanda baca per anggota percakapan
  (`conversation_members.last_read_message_id`), supaya jumlah pesan belum dibaca di grup dihitung per
  orang. Saat pertama dijalankan, penanda diisi dari status baca yang ada.
- `migrations/007_federation_introductions.sql` menambah `federation_peers.introduced_by` (site yang
  mengenalkan) dan tabel `federation_introduce_block` (site yang tidak dikenalkan lagi karena dilepas admin).
