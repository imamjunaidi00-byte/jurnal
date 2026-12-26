'use strict';

/**
 * ═══════════════════════════════════════════════════════════════
 * SDMS Sync Service — E-Journal Guru
 * ═══════════════════════════════════════════════════════════════
 * Pull data dari SDMS Public Sync API, lalu upsert ke database jurnal.
 *
 * Flow:
 *   1. GET {SDMS_SYNC_URL}/api/v1/public/sync/data?secret=...
 *   2. Upsert Kelas  → tabel kelas
 *   3. Upsert Siswa  → tabel siswas
 *   4. Upsert Guru   → tabel gurus (hanya sebagai data profil, bukan akun login)
 *   5. Return summary { kelas, siswa, guru, mapel }
 */

const https  = require('https');
const http   = require('http');
const { URL } = require('url');

const { Kelas, Siswa, Guru, MappingMapel, sequelize } = require('../models/index');
const { Op } = require('sequelize');

// ─── Helper: fetch via http/https native (tanpa axios agar tidak butuh install) ─
function fetchJson(urlStr, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const parsed  = new URL(urlStr);
    const lib     = parsed.protocol === 'https:' ? https : http;
    const options = {
      hostname: parsed.hostname,
      port:     parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path:     parsed.pathname + parsed.search,
      method:   'GET',
      headers:  { 'Accept': 'application/json' },
      timeout:  timeoutMs,
    };

    const req = lib.request(options, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        try {
          if (res.statusCode >= 400) {
            return reject(new Error(`HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
          }
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(new Error(`JSON parse error: ${e.message}`));
        }
      });
    });

    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
    req.on('error',   (e) => reject(e));
    req.end();
  });
}

// ─── Normalisasi tingkat kelas: 'X' → 10, 'XI' → 11, 'XII' → 12 ─────────────
function normTingkat(t) {
  if (!t) return 10;
  if (typeof t === 'number') return t;
  const map = { 'X': 10, 'XI': 11, 'XII': 12 };
  return map[String(t).toUpperCase()] || parseInt(t, 10) || 10;
}

// ─── Normalisasi penerima bantuan ─────────────────────────────────────────────
function normBantuan(raw) {
  if (!raw) return 'Tidak';
  const v = String(raw).trim();
  const valid = ['Tidak','PIP','KIP','BSM','PKH','Lainnya'];
  return valid.includes(v) ? v : 'Lainnya';
}

// ══════════════════════════════════════════════════════════════════════════════
// PULL: Ambil semua data dari SDMS
// ══════════════════════════════════════════════════════════════════════════════
async function pullFromSdms() {
  const baseUrl = (process.env.SDMS_SYNC_URL || '').replace(/\/$/, '');
  const secret  = process.env.SDMS_SYNC_SECRET || 'SDMS_SYNC_SECRET_2026';

  if (!baseUrl) throw new Error('SDMS_SYNC_URL belum diset di .env');

  const url  = `${baseUrl}/api/v1/public/sync/data?secret=${encodeURIComponent(secret)}`;
  const json = await fetchJson(url);

  if (json.status !== 'success') {
    throw new Error(json.message || 'SDMS mengembalikan status error');
  }

  return json.data; // { guru, siswa, kelas, mapel }
}

// ══════════════════════════════════════════════════════════════════════════════
// SYNC: Walikelas — mirror Kelas.waliKelas ke Guru.isWaliKelas / Guru.kelasWali
// ══════════════════════════════════════════════════════════════════════════════
/**
 * syncWaliKelas(kelasNama, waliKelasNama)
 *
 * Called once per kelas after the Kelas row is saved.
 * 1. If waliKelasNama is empty → clear any Guru whose kelasWali === kelasNama.
 * 2. Find Guru where LOWER(nama) = LOWER(waliKelasNama).
 * 3. If found: set isWaliKelas=true, kelasWali=kelasNama.
 * 4. Clear isWaliKelas / kelasWali on any OTHER Guru whose kelasWali === kelasNama.
 *
 * @param {string} kelasNama       - kelas.nama (e.g. "X RPL 1")
 * @param {string} waliKelasNama   - kelas.waliKelas from SDMS (may be empty)
 */
async function syncWaliKelas(kelasNama, waliKelasNama) {
  if (!waliKelasNama) {
    // Remove stale homeroom flags for this class only
    await Guru.update(
      { isWaliKelas: false, kelasWali: '' },
      { where: { kelasWali: kelasNama } }
    );
    return;
  }

  // Find the target guru (case-insensitive)
  const target = await Guru.findOne({
    where: sequelize.where(
      sequelize.fn('LOWER', sequelize.col('nama')),
      waliKelasNama.toLowerCase()
    ),
  });

  // Clear stale assignments on other gurus for this class
  const clearWhere = { kelasWali: kelasNama };
  if (target) clearWhere.id = { [Op.ne]: target.id };
  await Guru.update(
    { isWaliKelas: false, kelasWali: '' },
    { where: clearWhere }
  );

  if (target) {
    await target.update({ isWaliKelas: true, kelasWali: kelasNama });
  } else {
    console.warn(`[SDMS Sync] syncWaliKelas: Guru "${waliKelasNama}" tidak ditemukan untuk kelas "${kelasNama}" — akan dicoba lagi saat sync berikutnya.`);
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// UPSERT: Kelas
// ══════════════════════════════════════════════════════════════════════════════
async function upsertKelas(kelasList) {
  let created = 0, updated = 0, failed = 0, errors = [];

  for (const k of kelasList) {
    try {
      const nama        = (k.nama || '').trim();
      const tingkat     = normTingkat(k.tingkat);
      const jurusan     = (k.jurusan || '').trim();
      const tahunAjaran = (k.tahunAjaran || k.tahun_pelajaran || '').trim();
      const waliKelas   = (k.waliKelas || k.wali_kelas || '').trim();

      if (!nama) { failed++; continue; }

      // Cari berdasarkan nama + tahunAjaran (data global guruId = null)
      const where = { nama, guruId: null };
      if (tahunAjaran) where.tahunAjaran = tahunAjaran;

      const existing = await Kelas.findOne({ where });

      if (existing) {
        await existing.update({
          tingkat, jurusan: jurusan || existing.jurusan,
          tahunAjaran: tahunAjaran || existing.tahunAjaran,
          waliKelas: waliKelas || existing.waliKelas,
        });
        updated++;
      } else {
        await Kelas.create({
          nama, tingkat, jurusan: jurusan || '-',
          tahunAjaran: tahunAjaran || '-',
          waliKelas, guruId: null, rombel: '1',
        });
        created++;
      }

      // Mirror walikelas assignment to Guru table
      await syncWaliKelas(nama, waliKelas);
    } catch (e) {
      failed++;
      errors.push({ item: k.nama, error: e.message });
    }
  }

  return { created, updated, failed, errors };
}

// ══════════════════════════════════════════════════════════════════════════════
// UPSERT: Siswa  (+ mark-as-exited untuk siswa yang tidak ada di SDMS)
// ══════════════════════════════════════════════════════════════════════════════
async function upsertSiswa(siswaList) {
  let created = 0, updated = 0, failed = 0, markedKeluar = 0, errors = [];

  // ── Logging diagnostik: cetak sample field dari record pertama SDMS ─────────
  if (siswaList && siswaList.length > 0) {
    const sample = siswaList[0];
    console.log('[SDMS Sync] Sample field keys dari data siswa SDMS:', Object.keys(sample));
    console.log('[SDMS Sync] Sample data siswa pertama:', JSON.stringify(sample, null, 2).slice(0, 800));
  }

  // ── Kumpulkan semua NISN yang dikirim SDMS (untuk deteksi siswa keluar) ──────
  const sdmsNisnSet = new Set(
    siswaList
      .map(s => (s.nisn || '').trim())
      .filter(n => n.length > 0)
  );

  for (const s of siswaList) {
    try {
      const nisn = (s.nisn || '').trim();
      // Coba berbagai variasi nama field dari SDMS
      const nama = (
        s.nama            ||
        s.namaLengkap     ||
        s.nama_lengkap    ||
        s.full_name       ||
        s.fullName        ||
        ''
      ).trim();
      const rawJk = (
        s.jenisKelamin    ||
        s.jenis_kelamin   ||
        s.gender          ||
        s.sex             ||
        'L'
      ).toString().toUpperCase().trim();
      // Normalisasi: 'LAKI-LAKI'/'MALE' → 'L', 'PEREMPUAN'/'FEMALE' → 'P'
      const jk = rawJk === 'L' || rawJk === 'LAKI-LAKI' || rawJk === 'MALE'
        ? 'L'
        : rawJk === 'P' || rawJk === 'PEREMPUAN' || rawJk === 'FEMALE'
          ? 'P'
          : 'L';

      if (!nama || !nisn) { failed++; continue; }

      // Cari kelasId dari nama kelas — coba berbagai variasi field
      const kelasNama = (
        s.kelasNama       ||
        s.kelas_nama      ||
        s.kelas?.nama     ||
        s.namakelas       ||
        s.rombel          ||
        s.kelas           || // kadang SDMS langsung kirim string nama kelas
        ''
      ).trim();

      let kelasId = null;
      if (kelasNama) {
        const kelasRow = await Kelas.findOne({
          where: { nama: kelasNama, guruId: null },
          attributes: ['id'],
        });
        kelasId = kelasRow?.id || null;
        if (!kelasId) {
          // Kelas belum ada di lokal — otomatis buat agar naik kelas tidak gagal
          try {
            const kelasBaru = await Kelas.create({
              nama:        kelasNama,
              tingkat:     normTingkat(null),   // default 10, akan dikoreksi saat sync kelas
              jurusan:     '-',
              tahunAjaran: '-',
              waliKelas:   '',
              guruId:      null,
              rombel:      '1',
            });
            kelasId = kelasBaru.id;
            console.log(`[SDMS Sync] Auto-buat kelas baru dari data siswa: "${kelasNama}" (id=${kelasId})`);
          } catch (ek) {
            console.warn(`[SDMS Sync] Tidak bisa auto-buat kelas "${kelasNama}": ${ek.message}`);
          }
        }
      }

      // ── Normalisasi agama ─────────────────────────────────────────────────
      const agamaValid = ['Islam','Kristen','Katolik','Hindu','Buddha','Konghucu','Lainnya'];
      const rawAgama = (s.agama || s.religion || '').trim();
      const agama = agamaValid.find(a => a.toLowerCase() === rawAgama.toLowerCase()) || rawAgama || null;

      // ── Normalisasi tanggal lahir ─────────────────────────────────────────
      // SDMS mungkin kirim format DD-MM-YYYY, DD/MM/YYYY, atau YYYY-MM-DD
      let tanggalLahir = s.tanggalLahir || s.tanggal_lahir || s.tgl_lahir
                      || s.birthDate    || s.birth_date    || null;
      if (tanggalLahir && typeof tanggalLahir === 'string') {
        // Cek format DD-MM-YYYY atau DD/MM/YYYY → ubah ke YYYY-MM-DD
        const matchDMY = tanggalLahir.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
        if (matchDMY) {
          tanggalLahir = `${matchDMY[3]}-${matchDMY[2].padStart(2,'0')}-${matchDMY[1].padStart(2,'0')}`;
        }
        // Jika tidak valid setelah normalisasi, buang
        if (isNaN(Date.parse(tanggalLahir))) tanggalLahir = null;
      }

      // ── Tentukan status dari SDMS ──────────────────────────────────────────
      // SDMS bisa kirim: 'Aktif', 'Nonaktif', 'Lulus', 'Keluar', atau status lain
      const statusValid = ['Aktif', 'Nonaktif', 'Lulus', 'Keluar'];
      const rawStatus = (s.status || s.statusSiswa || s.student_status || 'Aktif').trim();
      // Map nilai umum dari SDMS ke enum yang valid
      const statusMap = {
        'aktif':    'Aktif',
        'active':   'Aktif',
        'nonaktif': 'Nonaktif',
        'inactive': 'Nonaktif',
        'lulus':    'Lulus',
        'graduate': 'Lulus',
        'graduated':'Lulus',
        'keluar':   'Keluar',
        'pindah':   'Keluar',
        'transfer': 'Keluar',
        'do':       'Keluar',
        'dropout':  'Keluar',
      };
      const statusNorm = statusMap[rawStatus.toLowerCase()] ||
        (statusValid.includes(rawStatus) ? rawStatus : 'Aktif');

      const payload = {
        nama,
        nisn,
        nis:             (s.nis || s.nomor_induk || '').trim() || null,
        jenisKelamin:    jk,
        kelas:           kelasNama || null,
        kelasId,
        tempatLahir:     s.tempatLahir    || s.tempat_lahir    || s.birthPlace   || s.birth_place  || null,
        tanggalLahir,
        agama:           agama            || null,
        alamat:          s.alamat         || s.address         || s.alamat_rumah || null,
        namaAyah:        s.namaAyah       || s.nama_ayah       || s.ayah         || s.father_name
                      // SDMS kirim namaOrangTua (gabungan) → pakai sebagai namaAyah jika tidak ada field terpisah
                      || (s.namaOrangTua ? s.namaOrangTua.trim() : null)
                      || null,
        namaIbu:         s.namaIbu        || s.nama_ibu        || s.ibu          || s.mother_name  || null,
        telpOrtu:        s.telpOrtu       || s.telp_ortu       || s.hp_ortu      || s.phone_parent || null,
        noHp:            s.noHp           || s.no_hp           || s.noTelp       || s.no_telp      || s.phone || null,
        tahunMasuk:      s.tahunMasuk     || s.tahun_masuk     || s.year_entry   || null,
        penerimaBantuan: normBantuan(s.penerimaBantuan || s.pernah_dapat_bantuan || s.bantuan),
        status:          statusNorm,
        guruId:          null,
      };

      const existing = await Siswa.findOne({ where: { nisn } });

      if (existing) {
        // ── Aturan update per field:
        // - kelas & kelasId : SELALU ikut SDMS (naik kelas harus update)
        //   Jika SDMS tidak kirim nama kelas sama sekali → set null (artinya tidak
        //   diketahui), BUKAN pertahankan nilai lama yang sudah tidak valid.
        // - Field biodata lain : pakai data SDMS jika ada, jika tidak ada
        //   pertahankan data lokal (hindari menghapus data yang sudah dilengkapi).
        await existing.update({
          nama:            payload.nama,
          // Kelas: ikut SDMS sepenuhnya — penting untuk deteksi naik kelas
          kelas:           payload.kelas   !== null ? payload.kelas   : existing.kelas,
          kelasId:         payload.kelasId !== null ? payload.kelasId : existing.kelasId,
          jenisKelamin:    payload.jenisKelamin,
          tempatLahir:     payload.tempatLahir      || existing.tempatLahir,
          tanggalLahir:    payload.tanggalLahir     || existing.tanggalLahir,
          agama:           payload.agama            || existing.agama,
          alamat:          payload.alamat           || existing.alamat,
          namaAyah:        payload.namaAyah         || existing.namaAyah,
          namaIbu:         payload.namaIbu          || existing.namaIbu,
          telpOrtu:        payload.telpOrtu         || existing.telpOrtu,
          noHp:            payload.noHp             || existing.noHp,
          tahunMasuk:      payload.tahunMasuk       || existing.tahunMasuk,
          penerimaBantuan: payload.penerimaBantuan,
          status:          payload.status,
          nis:             payload.nis              || existing.nis,
        });
        updated++;
      } else {
        await Siswa.create(payload);
        created++;
      }
    } catch (e) {
      failed++;
      errors.push({ item: s.nisn || s.nama, error: e.message });
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  // MARK-AS-EXITED: Tandai siswa yang tidak ada di data SDMS sebagai Keluar
  //
  // Logika: Ambil semua siswa berstatus Aktif di DB lokal yang NISN-nya
  // tidak ada dalam data kiriman SDMS → artinya sudah keluar/pindah/lulus.
  // Hanya proses jika SDMS mengirim minimal 1 siswa (hindari bug saat
  // SDMS kosong/timeout sebagian).
  // ══════════════════════════════════════════════════════════════════════════
  if (sdmsNisnSet.size > 0) {
    try {
      // Ambil semua siswa Aktif yang NISN-nya TIDAK ada di data SDMS
      const siswaAktifLokal = await Siswa.findAll({
        where: { status: 'Aktif', guruId: null },
        attributes: ['id', 'nisn', 'nama', 'kelas'],
        raw: true,
      });

      const keluarList = siswaAktifLokal.filter(sw => !sdmsNisnSet.has(sw.nisn));

      if (keluarList.length > 0) {
        const keluarIds = keluarList.map(sw => sw.id);
        await Siswa.update(
          { status: 'Keluar', kelasId: null, kelas: null },
          { where: { id: { [Op.in]: keluarIds } } }
        );
        markedKeluar = keluarList.length;
        console.log(
          `[SDMS Sync] ${markedKeluar} siswa ditandai Keluar karena tidak ada di data SDMS:`,
          keluarList.map(sw => `${sw.nama} (${sw.nisn})`).join(', ')
        );
      }
    } catch (e) {
      errors.push({ item: 'mark-keluar', error: e.message });
      console.error('[SDMS Sync] Gagal mark siswa keluar:', e.message);
    }
  } else {
    console.warn('[SDMS Sync] Data siswa dari SDMS kosong — skip mark-as-exited untuk keamanan.');
  }

  return { created, updated, failed, markedKeluar, errors };
}

// ══════════════════════════════════════════════════════════════════════════════
// HELPER: Bersihkan NIP menjadi username yang valid
// Contoh: "196501011990031002" → "196501011990031002"
// Jika NIP kosong → fallback ke nama
// ══════════════════════════════════════════════════════════════════════════════
async function generateUsername(nama, nip) {
  // Prioritas 1: NIP (angka saja, sudah unik)
  if (nip) {
    const nipClean = String(nip).replace(/[^0-9]/g, '').trim();
    if (nipClean.length >= 6) {
      // Cek duplikat NIP
      const exists = await Guru.findOne({ where: { username: nipClean } });
      if (!exists) return nipClean;
    }
  }

  // Fallback: dari nama
  const base = nama
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 20);

  if (!base) return `guru${Date.now()}`;

  const exists = await Guru.findOne({ where: { username: base } });
  if (!exists) return base;

  for (let i = 2; i <= 999; i++) {
    const candidate = `${base}${i}`;
    const dup = await Guru.findOne({ where: { username: candidate } });
    if (!dup) return candidate;
  }
  return `${base}${Date.now()}`;
}

// ══════════════════════════════════════════════════════════════════════════════
// UPSERT: Guru — buat akun baru jika belum ada, update jika sudah ada
// Username = NIP (jika ada), fallback ke nama
// Password = NIP (jika ada), fallback ke 'Guru@1234'
// ══════════════════════════════════════════════════════════════════════════════
async function upsertGuru(guruList) {
  let created = 0, updated = 0, skipped = 0, nonaktif = 0, errors = [];

  const sdmsNipSet  = new Set();
  const sdmsNameSet = new Set();
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

  for (const g of guruList) {
    try {
      const nama = (g.nama || g.namaLengkap || '').trim();
      if (!nama) { skipped++; continue; }

      const nip = (g.nip || '').toString().replace(/[^0-9]/g, '').trim();
      const nipValid = nip.length >= 6;

      if (nipValid) sdmsNipSet.add(nip);
      sdmsNameSet.add(norm(nama));

      // Cari berdasarkan NIP dulu (username = NIP), lalu nama (case-insensitive),
      // lalu nama ternormalisasi (abaikan spasi/tanda baca) agar 'DONI ARDIANTO, S.KOM.'
      // tetap cocok dengan 'DONI ARDIANTO,S.KOM.,Gr.'.
      let existing = null;
      if (nipValid) {
        existing = await Guru.findOne({ where: { username: nip } });
      }
      if (!existing) {
        existing = await Guru.findOne({
          where: sequelize.where(
            sequelize.fn('LOWER', sequelize.col('nama')),
            nama.toLowerCase()
          ),
        });
      }
      if (!existing) {
        const all = await Guru.findAll({ where: { role: 'guru' }, attributes: ['id', 'nama'] });
        const hit = all.find(g => norm(g.nama) === norm(nama));
        if (hit) existing = await Guru.findByPk(hit.id);
      }

      if (existing) {
        const updateData = { aktif: true };

        // Nama di SDMS bisa berubah — ikut perbarui
        if (existing.nama !== nama) updateData.nama = nama;

        // Update wali kelas jika SDMS menyebutkan jabatan wali
        const jabatan = (g.jabatan || '').toLowerCase();
        if (jabatan.includes('wali') && g.kelasNama) {
          updateData.isWaliKelas = true;
          updateData.kelasWali   = g.kelasNama;
        }

        // Jika username saat ini bukan NIP (misalnya dari nama), update ke NIP
        if (nipValid && existing.username !== nip) {
          // Pastikan NIP belum dipakai oleh akun lain
          const nipUsed = await Guru.findOne({ where: { username: nip, id: { [Op.ne]: existing.id } } });
          if (!nipUsed) {
            updateData.username = nip;
            updateData.password = nip; // reset password ke NIP juga
          }
        }

        await existing.update(updateData);
        updated++;
      } else {
        // Username = NIP (jika ada & cukup panjang), else dari nama
        const username = await generateUsername(nama, nip);
        // Password = NIP (jika ada), else 'Guru@1234'
        const password = nipValid ? nip : 'Guru@1234';

        await Guru.create({
          username,
          password,
          nama,
          role:        'guru',
          aktif:       true,
          isWaliKelas: false,
          kelasWali:   '',
        });
        created++;
      }
    } catch (e) {
      errors.push({ item: g.nama, error: e.message });
    }
  }

  // ── MARK-AS-INACTIVE: guru lokal yang tidak ada lagi di SDMS dinonaktifkan ──
  // Hanya jalan jika SDMS mengirim minimal 1 guru (hindari nonaktif massal
  // saat data SDMS kosong / gagal). Akun admin tidak disentuh.
  if (sdmsNameSet.size > 0) {
    try {
      const lokalAktif = await Guru.findAll({
        where: { role: 'guru', aktif: true },
        attributes: ['id', 'username', 'nama'],
      });
      const hilang = lokalAktif.filter(g =>
        !sdmsNipSet.has(String(g.username)) && !sdmsNameSet.has(norm(g.nama))
      );
      if (hilang.length) {
        await Guru.update(
          { aktif: false, isWaliKelas: false, kelasWali: '' },
          { where: { id: hilang.map(g => g.id) } }
        );
        nonaktif = hilang.length;
        console.log(
          `[SDMS Sync] ${nonaktif} guru dinonaktifkan karena tidak ada di data SDMS:`,
          hilang.map(g => `${g.nama} (${g.username})`).join(', ')
        );
      }
    } catch (e) {
      errors.push({ item: 'mark-guru-nonaktif', error: e.message });
      console.error('[SDMS Sync] Gagal menonaktifkan guru:', e.message);
    }
  } else {
    console.warn('[SDMS Sync] Data guru dari SDMS kosong — skip penonaktifan guru untuk keamanan.');
  }

  return { created, updated, skipped, nonaktif, errors };
}

// ══════════════════════════════════════════════════════════════════════════════
// UPDATE jumlahSiswa di setiap kelas
// ══════════════════════════════════════════════════════════════════════════════
async function updateJumlahSiswaKelas() {
  try {
    const kelasList = await Kelas.findAll({ where: { guruId: null }, attributes: ['id'] });
    for (const k of kelasList) {
      const count = await Siswa.count({ where: { kelasId: k.id, status: 'Aktif' } });
      await k.update({ jumlahSiswa: count });
    }
  } catch (e) {
    console.error('[SdmsSync] updateJumlahSiswaKelas error:', e.message);
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// FULL SYNC
// ══════════════════════════════════════════════════════════════════════════════
async function fullSync() {
  const startTime = Date.now();
  const result = {
    success:   true,
    startedAt: new Date().toISOString(),
    duration:  null,
    kelas:     null,
    siswa:     null,
    guru:      null,
    walikelas: null,
    errors:    [],
  };

  try {
    // 1. Pull dari SDMS
    const data = await pullFromSdms();
    result.pulled = {
      kelas: data.kelas?.length  || 0,
      siswa: data.siswa?.length  || 0,
      guru:  data.guru?.length   || 0,
      mapel: data.mapel?.length  || 0,
    };

    // 2. Upsert Kelas dulu (siswa butuh kelasId)
    if (data.kelas?.length) {
      result.kelas = await upsertKelas(data.kelas);
    } else {
      result.kelas = { created: 0, updated: 0, failed: 0 };
    }

    // 2b. Explicit walikelas mirroring step — ensure Kelas.waliKelas and
    //     Guru.isWaliKelas/kelasWali are fully consistent after kelas upsert.
    //     (upsertKelas already calls syncWaliKelas per item; this step runs
    //     the same mirror again to populate result.walikelas for callers.)
    const wkResults = { synced: 0, failed: 0 };
    for (const k of (data.kelas || [])) {
      const kelasNama = (k.nama      || '').trim();
      const waliNama  = (k.waliKelas || k.wali_kelas || '').trim();
      if (!kelasNama) { wkResults.failed++; continue; }
      try {
        await syncWaliKelas(kelasNama, waliNama);
        wkResults.synced++;
      } catch (e) {
        wkResults.failed++;
        result.errors.push(`walikelas ${kelasNama}: ${e.message}`);
      }
    }
    result.walikelas = wkResults;

    // 3. Upsert Siswa (termasuk mark-as-exited untuk siswa yang tidak ada di SDMS)
    if (data.siswa?.length) {
      result.siswa = await upsertSiswa(data.siswa);
    } else {
      result.siswa = { created: 0, updated: 0, failed: 0, markedKeluar: 0 };
      console.warn('[SDMS Sync] SDMS tidak mengirim data siswa — upsert dan mark-as-exited dilewati.');
    }

    // 3b. Update jumlahSiswa di setiap kelas berdasarkan count aktual
    await updateJumlahSiswaKelas();

    // 4. Update info Guru (wali kelas, dll)
    if (data.guru?.length) {
      result.guru = await upsertGuru(data.guru);
    } else {
      result.guru = { updated: 0, skipped: 0 };
    }

  } catch (e) {
    result.success = false;
    result.errors.push(e.message);
  }

  result.duration = `${((Date.now() - startTime) / 1000).toFixed(1)}s`;
  result.finishedAt = new Date().toISOString();

  return result;
}

// ══════════════════════════════════════════════════════════════════════════════
// PARTIAL SYNC (hanya satu entitas)
// ══════════════════════════════════════════════════════════════════════════════
async function syncOne(type) {
  const data = await pullFromSdms();
  switch (type) {
    case 'kelas':  return { kelas:  await upsertKelas(data.kelas  || []) };
    case 'siswa':  return { siswa:  await upsertSiswa(data.siswa  || []) };
    case 'guru':   return { guru:   await upsertGuru(data.guru    || []) };
    default: throw new Error(`Tipe sync tidak dikenal: ${type}`);
  }
}

// ── Test koneksi ke SDMS ───────────────────────────────────────────────────
async function testConnection() {
  const baseUrl = (process.env.SDMS_SYNC_URL || '').replace(/\/$/, '');
  if (!baseUrl) throw new Error('SDMS_SYNC_URL belum diset di .env');
  const json = await fetchJson(`${baseUrl}/api/v1/public/sync/health`, 8000);
  return json;
}

module.exports = { fullSync, syncOne, testConnection, pullFromSdms, upsertKelas, upsertSiswa, upsertGuru, syncWaliKelas };
