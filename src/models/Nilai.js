'use strict';

const { DataTypes, Model } = require('sequelize');
const { sequelize } = require('../config/database');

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

// Hitung nilai turunan
function hitungNilai(instance) {
  let rataTP = 0;

  // Coba parse tpList (Tujuan Pembelajaran) — sistem baru
  try {
    const tpList = typeof instance.tpList === 'string' ? JSON.parse(instance.tpList) : (instance.tpList || []);
    if (Array.isArray(tpList) && tpList.length > 0) {
      // Hanya hitung TP yang memang diisi (nilai > 0) agar kolom kosong tidak menekan rata-rata
      const tpVals = tpList.map(tp => Number(tp.nilai) || 0).filter(v => v > 0);
      if (tpVals.length > 0) {
        rataTP = Math.round(tpVals.reduce((a, b) => a + b, 0) / tpVals.length);
      }
    }
  } catch(e) {}

  // Jika tidak ada tpList atau kosong, fallback ke UH
  if (rataTP === 0 && (instance.uh || 0) > 0) {
    rataTP = Math.min(100, Math.max(0, Number(instance.uh || 0)));
  }
  // nilaiAkhir = rata-rata TP murni (sama dengan nilaiController.hitungNilaiRow)
  const nilaiAkhir = rataTP;

  // Nilai pengetahuan: jika ada PTS/PAS ikutkan dalam formula
  const pts = Math.min(100, Math.max(0, Number(instance.pts || 0)));
  const pas = Math.min(100, Math.max(0, Number(instance.pas || 0)));
  const hasPtsPas = pts > 0 || pas > 0;
  const naPengetahuan = hasPtsPas
    ? Math.round(rataTP * 0.6 + pts * 0.2 + pas * 0.2)
    : rataTP;

  // Keterampilan — utamakan daftar per kolom (praktekList dll) jika ada,
  // fallback ke kolom tunggal. Hanya nilai > 0 yang dihitung.
  const skillAvg = (listJson, single) => {
    const avg = rataListNilai(listJson);
    if (avg !== null) return avg;
    return Math.min(100, Math.max(0, Number(single || 0)));
  };
  const praktek    = skillAvg(instance.praktekList,    instance.praktek);
  const proyek     = skillAvg(instance.proyekList,     instance.proyek);
  const portofolio = skillAvg(instance.portofolioList, instance.portofolio);
  const skillVals  = [praktek, proyek, portofolio].filter(v => v > 0);
  const naKeterampilan = skillVals.length > 0
    ? Math.round(skillVals.reduce((a, b) => a + b, 0) / skillVals.length)
    : 0;

  // NA Akhir = 60% nilai pengetahuan + 40% keterampilan
  const naAkhir = Math.round((naPengetahuan * 0.6) + (naKeterampilan * 0.4));

  // Predikat baru sesuai e-Rapor SMK
  let predikat;
  if (naAkhir >= 90)      predikat = 'A';
  else if (naAkhir >= 80) predikat = 'B';
  else if (naAkhir >= 70) predikat = 'C';
  else if (naAkhir >= 60) predikat = 'D';
  else                    predikat = 'E';

  instance.nilaiAkhir     = nilaiAkhir;
  instance.naPengetahuan  = naPengetahuan;
  instance.naKeterampilan = naKeterampilan;
  instance.naAkhir        = naAkhir;
  instance.predikat       = predikat;
}

class Nilai extends Model {}

Nilai.init(
  {
    id: {
      type:          DataTypes.INTEGER.UNSIGNED,
      autoIncrement: true,
      primaryKey:    true,
    },
    guruId:       { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
    siswaId:      { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
    kelas:        { type: DataTypes.STRING(100),       allowNull: false },
    semester:     { type: DataTypes.ENUM('Ganjil','Genap'), allowNull: false },
    tahunAjaran:  { type: DataTypes.STRING(20),        allowNull: false },
    mataPelajaran:{ type: DataTypes.STRING(150),       allowNull: false },
    guru:         { type: DataTypes.STRING(100),       allowNull: false, comment: 'Nama guru (denormalized)' },
    // Nilai Pengetahuan (backward compat — nullable agar data lama tidak rusak)
    uh:           { type: DataTypes.TINYINT.UNSIGNED,  allowNull: true, defaultValue: null },
    pts:          { type: DataTypes.TINYINT.UNSIGNED,  allowNull: true, defaultValue: null },
    pas:          { type: DataTypes.TINYINT.UNSIGNED,  allowNull: true, defaultValue: null },
    // Nilai Keterampilan (angka 0-100)
    praktek:      { type: DataTypes.TINYINT.UNSIGNED,  defaultValue: 0 },
    proyek:       { type: DataTypes.TINYINT.UNSIGNED,  defaultValue: 0 },
    portofolio:   { type: DataTypes.TINYINT.UNSIGNED,  defaultValue: 0 },
    // Rincian nilai keterampilan per kolom (JSON array [{kode,deskripsi,nilai}])
    praktekList:    { type: DataTypes.TEXT, defaultValue: '[]', comment: 'JSON string array Praktek per kolom' },
    proyekList:     { type: DataTypes.TEXT, defaultValue: '[]', comment: 'JSON string array Proyek per kolom' },
    portofolioList: { type: DataTypes.TEXT, defaultValue: '[]', comment: 'JSON string array Portofolio per kolom' },
    // Tujuan Pembelajaran — sistem nilai baru e-Rapor SMK
    tpList:       { type: DataTypes.TEXT, defaultValue: '[]', comment: 'JSON string array TP [{kode,deskripsi,nilai}]' },
    nilaiAkhir:   { type: DataTypes.TINYINT.UNSIGNED,  defaultValue: 0, comment: 'Rata-rata nilai semua TP' },
    // Nilai Akhir (auto-computed)
    naPengetahuan:  { type: DataTypes.TINYINT.UNSIGNED, defaultValue: 0 },
    naKeterampilan: { type: DataTypes.TINYINT.UNSIGNED, defaultValue: 0 },
    naAkhir:        { type: DataTypes.TINYINT.UNSIGNED, defaultValue: 0 },
    predikat:       { type: DataTypes.ENUM('A','B','C','D','E'), allowNull: true },
    deskripsi:      { type: DataTypes.TEXT, defaultValue: '' },
    // Detail nilai (backward compat — nullable)
    uhDetail:         { type: DataTypes.TEXT, allowNull: true, defaultValue: null, comment: 'Legacy: JSON string {UH1:"A",UH2:"B+"}' },
    praktekGrade:     { type: DataTypes.STRING(10), allowNull: true, defaultValue: null, comment: 'Legacy: nilai huruf praktek' },
    proyekGrade:      { type: DataTypes.STRING(10), allowNull: true, defaultValue: null, comment: 'Legacy: nilai huruf proyek' },
    portofolioGrade:  { type: DataTypes.STRING(10), allowNull: true, defaultValue: null, comment: 'Legacy: nilai huruf portofolio' },
    // Kontrol visibilitas ke portal siswa
    tampilkan: { type: DataTypes.BOOLEAN, defaultValue: false },
  },
  {
    sequelize,
    modelName:  'Nilai',
    tableName:  'nilais',
    timestamps: true,
    indexes: [
      {
        unique: true,
        fields: ['guruId','siswaId','semester','tahunAjaran','mataPelajaran'],
        name:   'uq_nilai',
      },
      { fields: ['guruId','kelas','semester','tahunAjaran'] },
    ],
    hooks: {
      beforeCreate: hitungNilai,
      beforeUpdate: hitungNilai,
    },
  }
);

module.exports = Nilai;
