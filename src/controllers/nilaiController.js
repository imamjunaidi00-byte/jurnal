'use strict';

const path = require('path');
const fs   = require('fs');
const { Nilai, Siswa, sequelize } = require('../models/index');
const { ok, fail } = require('../utils/response');
const { writeExcel, readExcel } = require('../utils/excel');
const { Op, fn, col } = require('sequelize');

// Rata-rata nilai dari daftar keterampilan per kolom [{kode,deskripsi,nilai}].
// Null jika daftar kosong/tidak valid (agar fallback ke kolom tunggal).
function rataListNilai(json) {
  try {
    const arr = typeof json === 'string' ? JSON.parse(json) : json;
    if (Array.isArray(arr)) {
      const vals = arr.map(x => Number(x && x.nilai) || 0).filter(v => v > 0);
      if (vals.length > 0) return Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
    }
  } catch(e) {}
  return null;
}

// Fungsi helper hitung nilai akhir (sama dengan model hook)
function hitungNilaiRow(row) {
  let rataTP = 0;

  // Coba parse tpList — sistem TP baru, filter nilai 0
  try {
    const tpList = typeof row.tpList === 'string' ? JSON.parse(row.tpList) : (row.tpList || []);
    if (Array.isArray(tpList) && tpList.length > 0) {
      const tpVals = tpList.map(tp => Number(tp.nilai) || 0).filter(v => v > 0);
      if (tpVals.length > 0) {
        rataTP = Math.round(tpVals.reduce((a, b) => a + b, 0) / tpVals.length);
      }
    }
  } catch(e) {}

  // Fallback ke UH jika tidak ada TP
  if (rataTP === 0 && (row.uh || 0) > 0) {
    rataTP = Math.min(100, Math.max(0, Number(row.uh || 0)));
  }

  // nilaiAkhir = rata-rata TP murni (dipakai kolom "Rata TP" di Kelola Nilai)
  const nilaiAkhir = rataTP;

  // Nilai pengetahuan: jika ada PTS/PAS ikutkan dalam formula
  const pts = Math.min(100, Math.max(0, Number(row.pts || 0)));
  const pas = Math.min(100, Math.max(0, Number(row.pas || 0)));
  const hasPtsPas = pts > 0 || pas > 0;
  const naPengetahuan = hasPtsPas
    ? Math.round(rataTP * 0.6 + pts * 0.2 + pas * 0.2)
    : rataTP;

  // Utamakan daftar per kolom (praktekList dll) jika ada; fallback ke kolom tunggal
  const skillAvg = (listJson, single) => {
    const avg = rataListNilai(listJson);
    if (avg !== null) return avg;
    return Math.min(100, Math.max(0, Number(single || 0)));
  };
  const praktek    = skillAvg(row.praktekList,    row.praktek);
  const proyek     = skillAvg(row.proyekList,     row.proyek);
  const portofolio = skillAvg(row.portofolioList, row.portofolio);
  // Hanya rata-rata komponen keterampilan yang diisi (> 0)
  const skillVals  = [praktek, proyek, portofolio].filter(v => v > 0);
  const naKeterampilan = skillVals.length > 0
    ? Math.round(skillVals.reduce((a, b) => a + b, 0) / skillVals.length)
    : 0;

  const naAkhir = Math.round((naPengetahuan * 0.6) + (naKeterampilan * 0.4));

  let predikat;
  if      (naAkhir >= 90) predikat = 'A';
  else if (naAkhir >= 80) predikat = 'B';
  else if (naAkhir >= 70) predikat = 'C';
  else if (naAkhir >= 60) predikat = 'D';
  else                    predikat = 'E';

  return { ...row, pts, pas, praktek, proyek, portofolio, nilaiAkhir, naPengetahuan, naKeterampilan, naAkhir, predikat };
}

exports.list = async (req, res) => {
  try {
    const where = { guruId: req.guru.id };
    if (req.query.kelas)         where.kelas         = req.query.kelas;
    if (req.query.semester)      where.semester      = req.query.semester;
    if (req.query.tahunAjaran)   where.tahunAjaran   = req.query.tahunAjaran;
    if (req.query.mataPelajaran) where.mataPelajaran = req.query.mataPelajaran;

    const list = await Nilai.findAll({
      where,
      include: [{ model: Siswa, as: 'siswaRef', attributes: ['id','nama','nisn'] }],
      order:   [[{ model: Siswa, as: 'siswaRef' }, 'nama', 'ASC']],
    });
    return ok(res, list);
  } catch (err) {
    console.error('[nilai.list] Error:', err.message, err.sql || '');
    return fail(res, 'Gagal mengambil data nilai: ' + err.message, 500);
  }
};

// POST /api/nilai — create or update (upsert)
exports.save = async (req, res) => {
  try {
    const { siswaId, kelas, semester, tahunAjaran, mataPelajaran } = req.body;
    if (!siswaId || !kelas || !semester || !tahunAjaran || !mataPelajaran)
      return fail(res, 'Data tidak lengkap.', 400);

    const [nilai, created] = await Nilai.upsert({
      ...req.body,
      guruId: req.guru.id,
      guru:   req.body.guru || req.guru.nama,
    }, { returning: true });

    const code = created ? 201 : 200;
    return ok(res, nilai, created ? 'Nilai berhasil ditambahkan.' : 'Nilai berhasil diperbarui.', code);
  } catch (err) {
    console.error(err);
    return fail(res, 'Gagal menyimpan nilai.', 500);
  }
};

// POST /api/nilai/bulk
exports.bulkSave = async (req, res) => {
  try {
    const { items } = req.body;
    if (!Array.isArray(items) || !items.length) return fail(res, 'items wajib diisi.', 400);

    // Normalisasi: frontend bisa kirim 'siswa' atau 'siswaId'
    const normalized = items.map(it => {
      const row = { ...it };
      if (row.siswa && !row.siswaId) { row.siswaId = row.siswa; delete row.siswa; }
      return row;
    });

    // Validasi field wajib
    const invalid = normalized.find(r => !r.siswaId || !r.kelas || !r.semester || !r.tahunAjaran || !r.mataPelajaran);
    if (invalid) return fail(res, 'Setiap item harus memiliki siswaId, kelas, semester, tahunAjaran, dan mataPelajaran.', 400);

    // Ambil data lama agar field yang TIDAK dikirim item tetap dipertahankan.
    // Contoh: simpanNilai/publishSemuaNilai dari tab Kelola Nilai tidak mengirim
    // tpList. Sebelumnya tpList terisi default '[]' lalu menimpa nilai TP di DB.
    const siswaIds = [...new Set(normalized.map(r => r.siswaId))];
    const existingRows = await Nilai.findAll({
      where: { guruId: req.guru.id, siswaId: { [Op.in]: siswaIds } },
    });
    const keyOf = r => [r.guruId, r.siswaId, r.semester, r.tahunAjaran, r.mataPelajaran].join('|');
    const existingByKey = new Map(existingRows.map(r => [keyOf(r.get({ plain: true })), r.get({ plain: true })]));

    // Field data (bukan turunan) yang boleh dikirim item
    const DATA_FIELDS = ['guru','uh','pts','pas','praktek','proyek','portofolio',
                         'praktekList','proyekList','portofolioList','tpList',
                         'deskripsi','uhDetail','praktekGrade','proyekGrade','portofolioGrade','tampilkan'];
    const SKILL_TYPES = ['praktek','proyek','portofolio'];
    // Field turunan — selalu dihitung ulang dari gabungan data lama + data yang dikirim
    const DERIVED_FIELDS = ['nilaiAkhir','naPengetahuan','naKeterampilan','naAkhir','predikat'];
    const KEY_FIELDS = ['siswaId','kelas','semester','tahunAjaran','mataPelajaran'];

    const rows = normalized.map(item => {
      const old = existingByKey.get(keyOf({ guruId: req.guru.id, ...item }));
      // Gabungkan: mulai dari data lama (jika ada), lalu timpa hanya field yang dikirim
      const merged = old ? { ...old } : {};
      for (const f of KEY_FIELDS) merged[f] = item[f];
      merged.guru = item.guru || merged.guru || req.guru.nama;
      for (const f of DATA_FIELDS) {
        if (item[f] !== undefined) merged[f] = item[f];
      }
      // Jika ringkasan skill dikirim tanpa daftar per kolom (mis. guru mengedit
      // angka Praktek/Proyek/Portofolio di tab Kelola Nilai) DAN nilainya beda
      // dari rata-rata daftar lama, kosongkan daftar lama agar angka baru dipakai.
      const clearedLists = [];
      for (const type of SKILL_TYPES) {
        const listField = type + 'List';
        if (item[type] !== undefined && item[listField] === undefined && old && old[listField]) {
          const oldAvg = rataListNilai(old[listField]);
          if (oldAvg !== null && Number(item[type]) !== oldAvg) {
            merged[listField] = '[]';
            clearedLists.push(listField);
          }
        }
      }
      // Hitung nilai akhir (bulkCreate tidak trigger Sequelize hook)
      const computed = hitungNilaiRow(merged);

      const out = { guruId: req.guru.id };
      for (const f of KEY_FIELDS) out[f] = merged[f];
      out.guru = merged.guru;
      // Untuk data lama, tulis semua field data hasil gabungan secara eksplisit.
      // Alasannya: bulkCreate mengisi field yang tidak ada di item dengan nilai
      // default model (mis. list '[]'); karena updateOnDuplicate memakai gabungan
      // kolom semua item, field default itu bisa menimpa data siswa lain dalam
      // satu batch (mis. edit Praktek 1 siswa mengosongkan daftar siswa lain).
      for (const f of DATA_FIELDS) {
        if (old ? merged[f] !== undefined : item[f] !== undefined) out[f] = merged[f];
      }
      // Daftar lama yang dikosongkan karena ringkasan diedit di Kelola Nilai
      for (const f of clearedLists) out[f] = '[]';
      for (const f of DERIVED_FIELDS) out[f] = computed[f];
      if (!old) {
        if (out.tpList === undefined) out.tpList = '[]';
        for (const type of SKILL_TYPES) {
          if (out[type + 'List'] === undefined) out[type + 'List'] = '[]';
        }
      }
      return out;
    });

    const updateFields = [...new Set(rows.flatMap(r => Object.keys(r)))]
      .filter(f => !['guruId', ...KEY_FIELDS].includes(f));
    updateFields.push('updatedAt');

    await Nilai.bulkCreate(rows, { updateOnDuplicate: updateFields });

    return ok(res, null, `${rows.length} nilai berhasil disimpan.`);
  } catch (err) {
    console.error('[bulkSave]', err);
    return fail(res, 'Gagal menyimpan nilai bulk.', 500);
  }
};

// GET /api/nilai/ranking
exports.ranking = async (req, res) => {
  try {
    const { kelas, semester, tahunAjaran, mataPelajaran } = req.query;
    const where = { guruId: req.guru.id };
    if (kelas)         where.kelas         = kelas;
    if (semester)      where.semester      = semester;
    if (tahunAjaran)   where.tahunAjaran   = tahunAjaran;
    if (mataPelajaran) where.mataPelajaran = mataPelajaran;

    const list = await Nilai.findAll({
      where,
      include: [{ model: Siswa, as: 'siswaRef', attributes: ['id','nama','nisn'] }],
      order:   [['naAkhir','DESC']],
    });
    return ok(res, list);
  } catch (err) {
    return fail(res, 'Gagal mengambil ranking.', 500);
  }
};

// GET /api/nilai/download
exports.download = async (req, res) => {
  try {
    const where = { guruId: req.guru.id };
    if (req.query.kelas)         where.kelas         = req.query.kelas;
    if (req.query.semester)      where.semester      = req.query.semester;
    if (req.query.tahunAjaran)   where.tahunAjaran   = req.query.tahunAjaran;
    if (req.query.mataPelajaran) where.mataPelajaran = req.query.mataPelajaran;

    // Filter: hanya ambil yang ada mata pelajarannya (hindari duplikat baris kosong)
    const { Op } = require('sequelize');
    where.mataPelajaran = where.mataPelajaran || { [Op.and]: [
      { [Op.ne]: '' },
      { [Op.ne]: null },
    ]};

    const list = await Nilai.findAll({
      where,
      include: [{ model: Siswa, as: 'siswaRef', attributes: ['nama','nisn'] }],
      order:   [[{ model: Siswa, as: 'siswaRef' }, 'nama', 'ASC']],
      raw: true, nest: true,
    });

    // Cari jumlah TP terbanyak di semua baris agar kolom konsisten
    let maxTP = 0;
    const allTpLists = list.map(n => {
      try { return JSON.parse(n.tpList || '[]'); } catch(e) { return []; }
    });
    allTpLists.forEach(arr => { if (arr.length > maxTP) maxTP = arr.length; });
    if (maxTP === 0) maxTP = 3; // minimal 3 kolom TP

    // Kumpulkan deskripsi TP dari semua baris yang punya deskripsi (bukan sama dengan kode)
    const tpDeskripsiHeaders = {};
    for (const tpArr of allTpLists) {
      if (!tpArr.length) continue;
      tpArr.forEach((tp, idx) => {
        const tpNum = parseInt((tp.kode || '').replace(/^TP/i, ''), 10) || (idx + 1);
        if (tp.deskripsi && tp.deskripsi !== tp.kode && !tpDeskripsiHeaders[tpNum]) {
          tpDeskripsiHeaders[tpNum] = tp.deskripsi;
        }
      });
    }

    // Parse judul kolom skill dari query param (dikirim frontend dari localStorage)
    let skillJudulMap = {};
    if (req.query.skillJudul) {
      try { skillJudulMap = JSON.parse(req.query.skillJudul); } catch (_) {}
    }
    // Bangun header kolom skill: "Praktek (judul1, judul2)" jika ada judul, fallback generik
    const skillHeaderFor = (keyPrefix) => {
      const judulList = Object.keys(skillJudulMap)
        .filter(k => k.toLowerCase().startsWith(keyPrefix.toLowerCase()))
        .sort((a, b) => (parseInt(a.replace(/\D/g,''), 10) || 0) - (parseInt(b.replace(/\D/g,''), 10) || 0))
        .map(k => skillJudulMap[k])
        .filter(Boolean);
      return judulList.length ? ` (${judulList.join(', ')})` : '';
    };
    const praktekHeader    = `Praktek${skillHeaderFor('Praktek')}`;
    const proyekHeader     = `Proyek${skillHeaderFor('Proyek')}`;
    const portofolioHeader = `Portofolio${skillHeaderFor('Porto')}`;

    const data = list.map((n, i) => {
      const tpArr = allTpLists[i] || [];
      // Buat kolom TP1..TPn, kosong diisi 0
      const tpCols = {};
      for (let t = 1; t <= maxTP; t++) {
        const header = tpDeskripsiHeaders[t] ? `TP${t} - ${tpDeskripsiHeaders[t]}` : `TP${t}`;
        tpCols[header] = tpArr[t-1]?.nilai ?? 0;
      }

      return {
        No:               i + 1,
        Nama:             n.siswaRef.nama,
        NISN:             n.siswaRef.nisn,
        Kelas:            n.kelas,
        'Mata Pelajaran': n.mataPelajaran,
        ...tpCols,
        PTS:              n.pts || 0,
        PAS:              n.pas || 0,
        [praktekHeader]:    n.praktek    || 0,
        [proyekHeader]:     n.proyek     || 0,
        [portofolioHeader]: n.portofolio || 0,
      };
    });

    const buffer = writeExcel(data, 'Nilai');
    const safeKelas = (req.query.kelas || 'semua').replace(/[\s\/\\]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="nilai_${safeKelas}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (err) {
    console.error('[download] error:', err.message);
    return fail(res, 'Gagal mengunduh nilai.', 500);
  }
};

// GET /api/nilai/template?kelas=X_KULINER_2&semester=Ganjil&tahunAjaran=2026/2027
// Download template Excel kosong yang sudah berisi daftar siswa sesuai kelas
exports.downloadTemplate = async (req, res) => {
  try {
    const { kelas, semester, tahunAjaran } = req.query;
    if (!kelas || !semester || !tahunAjaran)
      return fail(res, 'kelas, semester, dan tahunAjaran wajib diisi.', 400);

    // Ambil daftar siswa kelas ini
    const siswaList = await Siswa.findAll({
      where: { kelas, status: 'Aktif' },
      order: [['nama', 'ASC']],
      attributes: ['id', 'nama', 'nisn'],
    });

    // Buat baris template — format IDENTIK dengan export agar bisa langsung re-import
    const data = siswaList.map((s, i) => ({
      'No':             i + 1,
      'Nama':           s.nama,
      'NISN':           s.nisn || '',
      'Kelas':          kelas,
      'Mata Pelajaran': '',   // isi nama mata pelajaran — harus sama semua baris
      'TP1':            0,
      'TP2':            0,
      'TP3':            0,
      'PTS':            0,
      'PAS':            0,
      'Praktek':        0,
      'Proyek':         0,
      'Portofolio':     0,
    }));

    if (!data.length) {
      data.push({
        'No': 1, 'Nama': 'Contoh Siswa', 'NISN': '0012345678',
        'Kelas': kelas,
        'Mata Pelajaran': 'Nama Mapel',
        'TP1': 85, 'TP2': 80, 'TP3': 90,
        'PTS': 78, 'PAS': 82,
        'Praktek': 80, 'Proyek': 75, 'Portofolio': 80,
      });
    }

    const XLSX = require('xlsx');
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(data);

    ws['!cols'] = [
      { wch: 5 },  // No
      { wch: 32 }, // Nama
      { wch: 14 }, // NISN
      { wch: 16 }, // Kelas
      { wch: 25 }, // Mata Pelajaran
      { wch: 7 }, { wch: 7 }, { wch: 7 }, // TP1-3
      { wch: 7 }, { wch: 7 }, // PTS, PAS
      { wch: 9 }, { wch: 9 }, { wch: 11 }, // Praktek-Porto
    ];

    const petunjuk = [
      { Petunjuk: '=== PETUNJUK PENGISIAN NILAI ===' },
      { Petunjuk: '' },
      { Petunjuk: '⚠️  FORMAT FILE INI SAMA DENGAN HASIL EXPORT — langsung bisa diimport kembali.' },
      { Petunjuk: '' },
      { Petunjuk: '1. Jangan ubah kolom No, Nama, NISN, Kelas — digunakan untuk pencocokan siswa.' },
      { Petunjuk: '2. Isi kolom "Mata Pelajaran" dengan nama mapel yang SAMA untuk semua baris.' },
      { Petunjuk: '3. TP1, TP2, TP3 = nilai Tujuan Pembelajaran (angka 0-100).' },
      { Petunjuk: '   Bisa tambah kolom TP4, TP5, ... sesuai jumlah TP.' },
      { Petunjuk: '4. PTS = Penilaian Tengah Semester (0-100). Isi 0 jika tidak ada.' },
      { Petunjuk: '5. PAS = Penilaian Akhir Semester (0-100). Isi 0 jika tidak ada.' },
      { Petunjuk: '6. Praktek, Proyek, Portofolio = nilai keterampilan (0-100).' },
      { Petunjuk: '7. NA dan Predikat dihitung otomatis — tidak perlu diisi.' },
      { Petunjuk: '8. Simpan sebagai .xlsx sebelum diupload.' },
      { Petunjuk: '' },
      { Petunjuk: `Kelas        : ${kelas}` },
      { Petunjuk: `Semester     : ${semester}` },
      { Petunjuk: `Tahun Ajaran : ${tahunAjaran}` },
    ];
    const wsPetunjuk = XLSX.utils.json_to_sheet(petunjuk);
    wsPetunjuk['!cols'] = [{ wch: 80 }];

    XLSX.utils.book_append_sheet(wb, ws, 'Nilai');
    XLSX.utils.book_append_sheet(wb, wsPetunjuk, 'Petunjuk');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const safeKelas = (kelas || 'kelas').replace(/[\s\/\\]/g, '_');
    res.setHeader('Content-Disposition',
      `attachment; filename="template_nilai_${safeKelas}_${semester}.xlsx"`);
    res.setHeader('Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    return res.send(buffer);
  } catch (err) {
    console.error('[downloadTemplate] Error:', err.message);
    return fail(res, 'Gagal membuat template nilai.', 500);
  }
};

// POST /api/nilai/import  (multipart: file + body kelas, semester, tahunAjaran)
exports.importNilai = async (req, res) => {
  const filePath = req.file?.path;
  try {
    const { kelas, semester, tahunAjaran } = req.body;
    if (!kelas || !semester || !tahunAjaran)
      return fail(res, 'kelas, semester, dan tahunAjaran wajib diisi.', 400);
    if (!req.file)
      return fail(res, 'File Excel wajib diupload.', 400);

    // 1. Baca file Excel
    const XLSX = require('xlsx');
    const wb   = XLSX.readFile(filePath);
    // Ambil sheet pertama (sheet "Nilai")
    const sheetName = wb.SheetNames.includes('Nilai') ? 'Nilai' : wb.SheetNames[0];
    const ws   = wb.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });

    if (!rows.length) return fail(res, 'File Excel kosong atau tidak bisa dibaca.', 400);

    // 2. Ambil semua siswa kelas ini untuk lookup NISN → siswaId
    const siswaList = await Siswa.findAll({
      where: { kelas },
      attributes: ['id', 'nama', 'nisn'],
    });
    const byNisn = {};
    const byNama = {};
    siswaList.forEach(s => {
      if (s.nisn) byNisn[String(s.nisn).trim()] = s;
      byNama[s.nama.trim().toLowerCase()] = s;
    });

    // 3. Parse baris
    const berhasil  = [];
    const gagal     = [];
    const processed = new Set(); // cegah duplikat per baris

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 2; // nomor baris di Excel (header baris 1)

      const nisn = String(row['NISN'] || '').trim();
      const nama = String(row['Nama'] || '').trim();
      const mapel = String(row['Mata Pelajaran'] || '').trim();

      if (!nama && !nisn) continue; // baris kosong, skip

      if (!mapel) {
        gagal.push({ baris: rowNum, nama: nama || nisn, alasan: 'Kolom "Mata Pelajaran" kosong' });
        continue;
      }

      // Cari siswa: prioritas NISN, fallback nama
      let siswa = null;
      if (nisn)  siswa = byNisn[nisn];
      if (!siswa) siswa = byNama[nama.toLowerCase()];

      if (!siswa) {
        gagal.push({ baris: rowNum, nama: nama || nisn, alasan: 'Siswa tidak ditemukan di kelas ini' });
        continue;
      }

      const key = `${siswa.id}-${mapel}`;
      if (processed.has(key)) {
        gagal.push({ baris: rowNum, nama: siswa.nama, alasan: 'Data duplikat di file (mapel sama)' });
        continue;
      }
      processed.add(key);

      // Ambil nilai, clamp 0-100
      const clamp = (v) => Math.min(100, Math.max(0, Math.round(Number(v) || 0)));
      // Cari key kolom skill: cocok eksak dulu, lalu toleran terhadap judul
      // yang digabung di header export (mis. "Praktek (Instalasi Jaringan)")
      const findSkillKey = (base) => {
        const keys = Object.keys(row);
        const lower = keys.map(k => k.toLowerCase());
        let idx = lower.indexOf(base.toLowerCase());
        if (idx === -1) idx = lower.findIndex(k => k.startsWith(base.toLowerCase()));
        return idx === -1 ? null : keys[idx];
      };
      const praktekKey    = findSkillKey('Praktek');
      const proyekKey     = findSkillKey('Proyek');
      const portofolioKey = findSkillKey('Portofolio');

      // Deteksi kolom TP dinamis; header bisa "TP1" atau "TP1 - <judul>" (hasil export)
      const tpNum = (k) => (parseInt(k.match(/^TP(\d+)/i)?.[1], 10) || 0);
      const tpKeys = Object.keys(row).filter(k => /^TP\d+/i.test(k))
        .sort((a, b) => tpNum(a) - tpNum(b));
      let tpList = [];
      let nilaiAkhir = 0;

      if (tpKeys.length > 0) {
        // Mode TP: buat array tpList dari kolom TP yang ditemukan
        tpList = tpKeys.map(k => {
          const kode = `TP${tpNum(k)}`;
          return {
            kode,
            deskripsi: kode,
            nilai: clamp(row[k]),
          };
        });
        const totalTP = tpList.reduce((sum, tp) => sum + tp.nilai, 0);
        nilaiAkhir = tpList.length > 0 ? Math.round(totalTP / tpList.length) : 0;
      }

      const rowData = {
        siswaId:       siswa.id,
        guruId:        req.guru.id,
        guru:          req.guru.nama,
        kelas,
        semester,
        tahunAjaran,
        mataPelajaran: mapel,
        tpList:        JSON.stringify(tpList),
        nilaiAkhir,
        // PTS dan PAS selalu dibaca jika ada di file
        uh:            tpKeys.length > 0 ? null : clamp(row['UH'] || row['uh'] || 0),
        pts:           clamp(row['PTS'] || row['pts'] || 0),
        pas:           clamp(row['PAS'] || row['pas'] || 0),
        praktek:       clamp(row[praktekKey] || row['praktek'] || 0),
        proyek:        clamp(row[proyekKey]  || row['proyek']  || 0),
        portofolio:    clamp(row[portofolioKey] || row['portofolio'] || 0),
        // Import berisi angka ringkasan; rincian per kolom lama diReset
        praktekList:    '[]',
        proyekList:     '[]',
        portofolioList: '[]',
      };

      // Hitung nilai akhir
      const computed = hitungNilaiRow(rowData);
      berhasil.push({ ...computed, _nama: siswa.nama });
    }

    if (!berhasil.length) {
      return fail(res, `Tidak ada data valid yang bisa diimport. ${gagal.length} baris gagal.`, 400,
        { gagal });
    }

    // 4. Bulk upsert
    const insertRows = berhasil.map(({ _nama, ...r }) => r);
    const upsertFields = [
      'uh','pts','pas','tpList','nilaiAkhir','praktek','proyek','portofolio',
      'praktekList','proyekList','portofolioList',
      'naPengetahuan','naKeterampilan','naAkhir','predikat',
      'guru','updatedAt',
    ];
    await Nilai.bulkCreate(insertRows, { updateOnDuplicate: upsertFields });

    // 5. Hapus file upload setelah selesai
    try { fs.unlinkSync(filePath); } catch (_) {}

    return ok(res, {
      total:   berhasil.length + gagal.length,
      berhasil: berhasil.length,
      gagal:    gagal.length,
      errorRows: gagal,
      preview:   berhasil.slice(0, 5).map(r => ({
        nama: r._nama || '-', mapel: r.mataPelajaran,
        tpList: r.tpList, nilaiAkhir: r.nilaiAkhir,
        praktek: r.praktek, proyek: r.proyek, portofolio: r.portofolio,
        naAkhir: r.naAkhir, predikat: r.predikat,
      })),
    }, `Import selesai: ${berhasil.length} berhasil, ${gagal.length} gagal.`);
  } catch (err) {
    console.error('[importNilai] Error:', err.message, err.stack);
    // Hapus file jika ada error
    if (filePath) try { fs.unlinkSync(filePath); } catch (_) {}
    return fail(res, 'Gagal mengimport nilai: ' + err.message, 500);
  }
};
