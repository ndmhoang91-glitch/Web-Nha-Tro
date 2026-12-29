const { createClient } = require('@libsql/client');
const path = require('path');
const fs = require('fs');

function cleanEnvValue(raw, keyName) {
  let s = String(raw || '').trim();
  if (keyName && s.startsWith(keyName + '=')) {
    s = s.slice(keyName.length + 1).trim();
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/[\r\n]+/g, '');
}

let tursoUrl = cleanEnvValue(process.env.TURSO_DATABASE_URL, 'TURSO_DATABASE_URL');
let tursoAuthToken = cleanEnvValue(process.env.TURSO_AUTH_TOKEN, 'TURSO_AUTH_TOKEN');

// Auto-fix if user accidentally swapped TURSO_DATABASE_URL and TURSO_AUTH_TOKEN
if (
  tursoUrl &&
  !tursoUrl.includes('://') &&
  tursoAuthToken &&
  (tursoAuthToken.startsWith('libsql://') || tursoAuthToken.startsWith('https://'))
) {
  const tmp = tursoUrl;
  tursoUrl = tursoAuthToken;
  tursoAuthToken = tmp;
}

const dbDir = process.env.DATA_DIR ? path.join(process.env.DATA_DIR, 'db') : __dirname;
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const dbPath = path.join(dbDir, 'database.sqlite');
const localFileUrl = `file:${dbPath.replace(/\\/g, '/')}`;
const localClient = createClient({ url: localFileUrl });

let activeClient = localClient;

// Ensure upload directories exist for local dev or persistent disk
const uploadsBase = process.env.DATA_DIR
  ? path.join(process.env.DATA_DIR, 'uploads')
  : path.join(__dirname, '../uploads');

const uploadDirs = [
  uploadsBase,
  path.join(uploadsBase, 'cccd'),
  path.join(uploadsBase, 'proofs'),
  path.join(uploadsBase, 'meters'),
  path.join(uploadsBase, 'expenses'),
  path.join(uploadsBase, 'requests')
];
uploadDirs.forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
});

function normalizeArgs(args) {
  if (args.length === 1 && Array.isArray(args[0])) {
    args = args[0];
  }
  return args.map(v => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

function toPlainRow(row) {
  if (!row) return undefined;
  const obj = {};
  for (const key of Object.keys(row)) {
    const val = row[key];
    obj[key] = typeof val === 'bigint' ? Number(val) : val;
  }
  return obj;
}

const db = {
  isCloud: false,
  hasTursoConfig: Boolean(tursoUrl),
  dbMode: process.env.DATA_DIR ? 'RENDER_DISK' : 'LOCAL_EPHEMERAL',
  cloudError: null,
  lastCloudRetryAt: 0,
  dbPath,
  uploadsBase,
  get client() {
    return activeClient;
  },

  async get(sql, ...args) {
    const res = await activeClient.execute({ sql, args: normalizeArgs(args) });
    return toPlainRow(res.rows[0]);
  },

  async all(sql, ...args) {
    const res = await activeClient.execute({ sql, args: normalizeArgs(args) });
    return res.rows.map(toPlainRow);
  },

  async run(sql, ...args) {
    const res = await activeClient.execute({ sql, args: normalizeArgs(args) });
    return {
      changes: res.rowsAffected || 0,
      lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined
    };
  },

  async batch(statements) {
    const formatted = statements.map(st =>
      typeof st === 'string'
        ? st
        : { sql: st.sql, args: normalizeArgs(st.args || []) }
    );
    return activeClient.batch(formatted, 'write');
  },

  async exec(sql) {
    return activeClient.executeMultiple(sql);
  },

  async transaction(fn) {
    const tx = await activeClient.transaction('write');
    try {
      const txDb = {
        get: async (sql, ...args) => {
          const res = await tx.execute({ sql, args: normalizeArgs(args) });
          return toPlainRow(res.rows[0]);
        },
        all: async (sql, ...args) => {
          const res = await tx.execute({ sql, args: normalizeArgs(args) });
          return res.rows.map(toPlainRow);
        },
        run: async (sql, ...args) => {
          const res = await tx.execute({ sql, args: normalizeArgs(args) });
          return {
            changes: res.rowsAffected || 0,
            lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined
          };
        }
      };
      const result = await fn(txDb);
      await tx.commit();
      return result;
    } catch (err) {
      try {
        await tx.rollback();
      } catch (_) {}
      throw err;
    }
  }
};

const DDL_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY,
    houseName TEXT DEFAULT 'Nhà Trọ An Cư',
    address TEXT DEFAULT '123 Đường Số 5, Linh Trung, TP. Thủ Đức, TP. HCM',
    landlordName TEXT DEFAULT 'Nguyễn Văn Hoàng (Chủ Trọ)',
    landlordPhone TEXT DEFAULT '0988123456',
    bankName TEXT DEFAULT 'MBBANK',
    bankAccount TEXT DEFAULT '0988123456',
    bankOwner TEXT DEFAULT 'NGUYEN VAN HOANG',
    defaultRoomPrice REAL DEFAULT 1500000,
    defaultWifiFee REAL DEFAULT 50000,
    defaultElectricityPrice REAL DEFAULT 4000,
    defaultWaterPrice REAL DEFAULT 12000,
    defaultGarbageFee REAL DEFAULT 30000,
    billDueDay INTEGER DEFAULT 5,
    managerPassword TEXT DEFAULT 'admin123'
  )`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    floor INTEGER DEFAULT 1,
    basePrice REAL DEFAULT 1500000,
    wifiFee REAL DEFAULT 50000,
    status TEXT DEFAULT 'AVAILABLE',
    area REAL DEFAULT 18.5,
    description TEXT,
    notes TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    roomId INTEGER NOT NULL,
    fullName TEXT NOT NULL,
    phone TEXT NOT NULL UNIQUE,
    password TEXT DEFAULT '123',
    idCardNumber TEXT,
    idCardDate TEXT,
    idCardPlace TEXT,
    idCardFrontUrl TEXT,
    idCardBackUrl TEXT,
    dateOfBirth TEXT,
    gender TEXT DEFAULT 'Nam',
    hometown TEXT,
    licensePlate TEXT,
    startDate TEXT,
    deposit REAL DEFAULT 1500000,
    isRepresentative INTEGER DEFAULT 1,
    status TEXT DEFAULT 'ACTIVE',
    notes TEXT,
    createdAt TEXT,
    FOREIGN KEY (roomId) REFERENCES rooms (id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoiceCode TEXT UNIQUE NOT NULL,
    roomId INTEGER NOT NULL,
    month TEXT NOT NULL,
    roomPrice REAL DEFAULT 1500000,
    oldElectricity REAL DEFAULT 0,
    newElectricity REAL DEFAULT 0,
    electricityUsage REAL DEFAULT 0,
    electricityPrice REAL DEFAULT 4000,
    electricityCost REAL DEFAULT 0,
    electricityMeterPhoto TEXT,
    oldWater REAL DEFAULT 0,
    newWater REAL DEFAULT 0,
    waterUsage REAL DEFAULT 0,
    waterPrice REAL DEFAULT 12000,
    waterCost REAL DEFAULT 0,
    waterMeterPhoto TEXT,
    wifiFee REAL DEFAULT 50000,
    extraFees TEXT DEFAULT '[]',
    totalExtraFee REAL DEFAULT 0,
    discount REAL DEFAULT 0,
    totalAmount REAL NOT NULL,
    paidAmount REAL DEFAULT 0,
    remainingAmount REAL NOT NULL,
    status TEXT DEFAULT 'UNPAID',
    dueDate TEXT,
    paidDate TEXT,
    notes TEXT,
    createdAt TEXT,
    updatedAt TEXT,
    rentDueDate TEXT,
    utilityDueDate TEXT,
    FOREIGN KEY (roomId) REFERENCES rooms (id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS payment_proofs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    invoiceId INTEGER NOT NULL,
    roomId INTEGER NOT NULL,
    tenantId INTEGER,
    amount REAL NOT NULL,
    paymentMethod TEXT DEFAULT 'BANK_TRANSFER',
    proofImageUrl TEXT NOT NULL,
    transactionCode TEXT,
    paymentDate TEXT NOT NULL,
    submittedBy TEXT DEFAULT 'TENANT',
    status TEXT DEFAULT 'PENDING',
    reviewNotes TEXT,
    reviewedAt TEXT,
    createdAt TEXT,
    FOREIGN KEY (invoiceId) REFERENCES invoices (id) ON DELETE CASCADE,
    FOREIGN KEY (roomId) REFERENCES rooms (id) ON DELETE CASCADE,
    FOREIGN KEY (tenantId) REFERENCES tenants (id) ON DELETE SET NULL
  )`,
  `CREATE TABLE IF NOT EXISTS expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    date TEXT NOT NULL,
    receiptImageUrl TEXT,
    notes TEXT,
    createdAt TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS maintenance_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    roomId INTEGER NOT NULL,
    tenantId INTEGER,
    title TEXT NOT NULL,
    description TEXT,
    imageUrl TEXT,
    status TEXT DEFAULT 'PENDING',
    createdAt TEXT,
    resolvedAt TEXT,
    FOREIGN KEY (roomId) REFERENCES rooms (id) ON DELETE CASCADE,
    FOREIGN KEY (tenantId) REFERENCES tenants (id) ON DELETE SET NULL
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    detail TEXT NOT NULL,
    actorRole TEXT NOT NULL,
    actorName TEXT,
    roomId INTEGER,
    timestamp TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS announcements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    type TEXT DEFAULT 'OUTAGE_ELECTRIC',
    targetType TEXT DEFAULT 'ALL',
    targetRoomId INTEGER,
    startTime TEXT,
    endTime TEXT,
    isPinned INTEGER DEFAULT 1,
    createdAt TEXT NOT NULL,
    createdBy TEXT DEFAULT 'Chủ Trọ',
    FOREIGN KEY (targetRoomId) REFERENCES rooms (id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS media_files (
    id TEXT PRIMARY KEY,
    mimeType TEXT NOT NULL,
    dataBase64 TEXT NOT NULL,
    originalName TEXT,
    createdAt TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY,
    appliedAt TEXT NOT NULL
  )`
];

async function setupAndSeedCurrentClient() {
  if (!db.isCloud) {
    try {
      await db.run('PRAGMA journal_mode = WAL');
    } catch (_) {}
  }
  try {
    await db.run('PRAGMA foreign_keys = ON');
  } catch (_) {}

  await db.batch(DDL_STATEMENTS);

  const settingsRow = await db.get('SELECT COUNT(*) as count FROM settings');
  if ((settingsRow?.count || 0) === 0) {
    await db.run(
      `INSERT INTO settings (
        id, houseName, address, landlordName, landlordPhone,
        bankName, bankAccount, bankOwner, defaultRoomPrice,
        defaultWifiFee, defaultElectricityPrice, defaultWaterPrice,
        defaultGarbageFee, billDueDay, managerPassword
      ) VALUES (
        1, 'Nhà Trọ Hoàng Phát', '45A/23A, Đinh Tiên Hoàng, Phường Tân Hạnh, Tỉnh Vĩnh Long',
        'Nguyễn Đặng Minh Hoàng', '0829506597',
        'TECHCOMBANK', '8868357117', 'NGUYEN DANG MINH HOANG',
        1500000, 50000, 4000, 12000, 0, 5, 'Hoang@357117'
      )`
    );
  }

  const roomsRow = await db.get('SELECT COUNT(*) as count FROM rooms');
  if ((roomsRow?.count || 0) === 0) {
    const now = '2026-11-19T09:00:00.000Z';
    const seedBatch = [];

    const insertRoomSql = `
      INSERT INTO rooms (id, name, floor, basePrice, wifiFee, status, area, description, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    for (let i = 1; i <= 6; i++) {
      seedBatch.push({
        sql: insertRoomSql,
        args: [i, `Phòng số ${i}`, 1, 1500000, 50000, 'OCCUPIED', 18, 'Phòng tầng trệt, thoáng mát, vệ sinh khép kín', '']
      });
    }

    const insertTenantSql = `
      INSERT INTO tenants (
        id, roomId, fullName, phone, password, idCardNumber, idCardDate, idCardPlace,
        idCardFrontUrl, idCardBackUrl, dateOfBirth, gender, hometown, licensePlate,
        startDate, deposit, isRepresentative, status, notes, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const tenantsData = [
      [1, 1, 'Trần Như Huỳnh', '086308001527', '086308001527', '086308001527', '2023-03-09', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '2008-02-23', 'Nữ', 'Vĩnh Long', '', '2026-09-13', 1500000, 1, 'ACTIVE', 'Người đại diện phòng số 1', now],
      [2, 1, 'Trần Thị Ngọc Huyền', '086308004370', '086308004370', '086308004370', '2022-07-29', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '', 'Nữ', 'Vĩnh Long', '', '2026-09-13', 1500000, 0, 'ACTIVE', 'Ở cùng phòng số 1', now],
      [3, 2, 'Phạm Ngọc Ý', '0788738250', '0788738250', '093307006748', '2022-05-11', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '2007-10-16', 'Nữ', 'Hậu Giang', '', '2026-09-13', 1500000, 1, 'ACTIVE', 'Khách thuê đại diện phòng số 2', now],
      [4, 3, 'Nguyễn Mỹ Trân', '0829506597', '0829506597', '094308002875', '2021-05-10', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '2008-02-14', 'Nữ', 'Sóc Trăng', '', '2026-10-30', 1500000, 1, 'ACTIVE', 'Khách thuê đại diện phòng số 3', now],
      [5, 4, 'La Nguyễn Trọng Nhân', '0778182371', '0778182371', '086205010323', '2021-12-09', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '2005-12-16', 'Nam', 'Vĩnh Long', '', '2026-09-30', 1500000, 1, 'ACTIVE', 'Khách thuê đại diện phòng số 4', now],
      [6, 5, 'Trần Chí Thiện', '0796880319', '0796880319', '087208015345', '2023-01-21', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '2008-04-23', 'Nam', 'Đồng Tháp', '', '2026-08-28', 1500000, 1, 'ACTIVE', 'Khách thuê đại diện phòng số 5', now],
      [7, 6, 'Nguyễn Thị Hồng Mận', '0355214800', '0355214800', '089308018794', '2022-08-04', 'Cục Cảnh sát QLHC về TTXH', '/uploads/cccd/sample_cccd_front.svg', '/uploads/cccd/sample_cccd_back.svg', '2008-02-24', 'Nữ', 'An Giang', '', '2026-08-30', 1500000, 1, 'ACTIVE', 'Khách thuê đại diện phòng số 6', now]
    ];
    for (const row of tenantsData) {
      seedBatch.push({ sql: insertTenantSql, args: row });
    }

    const insertInvSql = `
      INSERT INTO invoices (
        invoiceCode, roomId, month, roomPrice,
        oldElectricity, newElectricity, electricityUsage, electricityPrice, electricityCost,
        oldWater, newWater, waterUsage, waterPrice, waterCost,
        wifiFee, extraFees, totalExtraFee, discount, totalAmount, paidAmount, remainingAmount,
        status, dueDate, paidDate, notes, createdAt, updatedAt, rentDueDate, utilityDueDate
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    const invoicesData = [
      ['HD-202608-5', 5, '2026-08', 1500000, 0, 13, 13, 4000, 52000, 0, 0, 0, 12000, 0, 50000, '[]', 0, 0, 1602000, 1550000, 52000, 'PARTIAL', '2026-08-28', '2026-08-28', 'Đã thu tiền phòng tháng đầu ngày 28/08 (1.550.000 đ). Điện chốt 1/9: 13kW.', now, now, '2026-08-28', '2026-08-01'],
      ['HD-202608-6', 6, '2026-08', 1500000, 0, 24, 24, 4000, 96000, 0, 0, 0, 12000, 0, 50000, '[]', 0, 0, 1646000, 1550000, 96000, 'PARTIAL', '2026-08-30', '2026-08-30', 'Đã thu tiền phòng tháng đầu ngày 30/08 (1.550.000 đ). Điện chốt 1/9: 24kW.', now, now, '2026-08-30', '2026-08-01'],
      ['HD-202609-1', 1, '2026-09', 1500000, 11, 23, 12, 4000, 48000, 1, 1, 0, 12000, 0, 50000, '[]', 0, 0, 1598000, 1550000, 48000, 'PARTIAL', '2026-09-13', '2026-09-13', 'Đã thu tiền phòng tháng đầu ngày 13/09 (1.550.000 đ). Điện chốt 1/10: 23 (dùng 12kW). Nước số 1.', now, now, '2026-09-13', '2026-09-01'],
      ['HD-202609-2', 2, '2026-09', 1500000, 1, 6, 5, 4000, 20000, 0, 0, 0, 12000, 0, 50000, '[]', 0, 0, 1570000, 1550000, 20000, 'PARTIAL', '2026-09-13', '2026-09-13', 'Đã thu tiền phòng tháng đầu ngày 13/09 (1.550.000 đ). Điện chốt 1/10: 6 (dùng 5kW). Nước số 0.', now, now, '2026-09-13', '2026-09-01'],
      ['HD-202609-4', 4, '2026-09', 1500000, 0, 0, 0, 4000, 0, 8, 8, 0, 12000, 0, 50000, '[]', 0, 0, 1550000, 1550000, 0, 'PAID', '2026-09-30', '2026-09-30', 'Đã thu tiền phòng tháng đầu ngày 30/09 (1.550.000 đ). Điện số 0. Nước số 8.', now, now, '2026-09-30', '2026-09-01'],
      ['HD-202609-5', 5, '2026-09', 1500000, 13, 31, 18, 4000, 72000, 0, 2, 2, 12000, 24000, 50000, '[]', 0, 0, 1646000, 1550000, 96000, 'PARTIAL', '2026-09-28', '2026-09-28', 'Đã thu tiền phòng tháng 2 ngày 28/09 (1.550.000 đ). Điện chốt 1/10: 31 (dùng 18kW). Nước đợt 20/09: 2m³.', now, now, '2026-09-28', '2026-09-01'],
      ['HD-202609-6', 6, '2026-09', 1500000, 24, 40, 16, 4000, 64000, 0, 1, 1, 12000, 12000, 50000, '[]', 0, 0, 1626000, 1550000, 76000, 'PARTIAL', '2026-09-30', '2026-09-30', 'Đã thu tiền phòng tháng 2 ngày 30/09 (1.550.000 đ). Điện chốt 1/10: 40 (dùng 16kW). Nước đợt 19/09: 1m³.', now, now, '2026-09-30', '2026-09-01'],
      ['HD-202610-1', 1, '2026-10', 1500000, 23, 60, 37, 4000, 148000, 1, 5, 4, 12000, 48000, 50000, '[]', 0, 0, 1746000, 1550000, 196000, 'PARTIAL', '2026-10-13', '2026-10-13', 'Đã thu tiền phòng kỳ 13/10 (1.550.000 đ). Điện chốt 1/11: 60 (dùng 37kW). Nước chốt 20/10: 5 (dùng 4m³).', now, now, '2026-10-13', '2026-10-01'],
      ['HD-202610-2', 2, '2026-10', 1500000, 6, 31, 25, 4000, 100000, 0, 3, 3, 12000, 36000, 50000, '[]', 0, 0, 1686000, 1550000, 136000, 'PARTIAL', '2026-10-13', '2026-10-13', 'Đã thu tiền phòng kỳ 13/10 (1.550.000 đ). Điện chốt 1/11: 31 (dùng 25kW). Nước chốt 20/10: 3 (dùng 3m³).', now, now, '2026-10-13', '2026-10-01'],
      ['HD-202610-3', 3, '2026-10', 1500000, 0, 1, 1, 4000, 4000, 1, 1, 0, 12000, 0, 50000, '[]', 0, 0, 1554000, 1550000, 4000, 'PARTIAL', '2026-10-30', '2026-10-30', 'Đã thu tiền phòng tháng đầu ngày 30/10 (1.550.000 đ). Điện chốt 1/11: 1 (dùng 1kW). Nước giữ số 1 (chốt 20/11).', now, now, '2026-10-30', '2026-10-01'],
      ['HD-202610-4', 4, '2026-10', 1500000, 0, 14, 14, 4000, 56000, 8, 10, 2, 12000, 24000, 50000, '[]', 0, 0, 1630000, 1550000, 80000, 'PARTIAL', '2026-10-30', '2026-10-30', 'Đã thu tiền phòng kỳ 30/10 (1.550.000 đ). Điện chốt 1/11: 14 (dùng 14kW). Nước chốt 20/10: 10 (dùng 2m³).', now, now, '2026-10-30', '2026-10-01'],
      ['HD-202610-5', 5, '2026-10', 1500000, 31, 93, 62, 4000, 248000, 2, 4, 2, 12000, 24000, 50000, '[]', 0, 0, 1822000, 1550000, 272000, 'PARTIAL', '2026-10-28', '2026-10-28', 'Đã thu tiền phòng kỳ 28/10 (1.550.000 đ). Điện chốt 1/11: 93 (dùng 62kW). Nước chốt 20/10: 4 (dùng 2m³).', now, now, '2026-10-28', '2026-10-01'],
      ['HD-202610-6', 6, '2026-10', 1500000, 40, 77, 37, 4000, 148000, 1, 2, 1, 12000, 12000, 50000, '[]', 0, 0, 1710000, 1550000, 160000, 'PARTIAL', '2026-10-30', '2026-10-30', 'Đã thu tiền phòng kỳ 30/10 (1.550.000 đ). Điện chốt 1/11: 77 (dùng 37kW). Nước chốt 20/10: 2 (dùng 1m³).', now, now, '2026-10-30', '2026-10-01'],
      ['HD-202611-1', 1, '2026-11', 1500000, 60, 60, 0, 4000, 0, 5, 6, 1, 12000, 12000, 50000, '[]', 0, 0, 1562000, 1550000, 12000, 'PARTIAL', '2026-11-13', '2026-11-13', 'Đã thu tiền phòng ngày 13/11 (1.550.000 đ). Nước ghi ngày 18/11: 1m³ (12.000 đ). Chờ điện nước.', now, now, '2026-11-13', '2026-11-01'],
      ['HD-202611-2', 2, '2026-11', 1500000, 31, 31, 0, 4000, 0, 3, 6, 3, 12000, 36000, 50000, '[]', 0, 0, 1586000, 1550000, 36000, 'PARTIAL', '2026-11-13', '2026-11-13', 'Đã thu tiền phòng ngày 13/11 (1.550.000 đ). Nước ghi ngày 18/11: 3m³ (36.000 đ). Chờ điện nước.', now, now, '2026-11-13', '2026-11-01'],
      ['HD-202611-3', 3, '2026-11', 1500000, 1, 1, 0, 4000, 0, 1, 1, 0, 12000, 0, 50000, '[]', 0, 0, 1550000, 0, 1550000, 'UNPAID', '2026-11-30', null, 'Tiền phòng thu ngày 30 theo HĐ, Điện nước chốt ngày 1 Tây', now, now, '2026-11-30', '2026-11-01'],
      ['HD-202611-4', 4, '2026-11', 1500000, 14, 14, 0, 4000, 0, 10, 10, 0, 12000, 0, 50000, '[]', 0, 0, 1550000, 0, 1550000, 'UNPAID', '2026-11-30', null, 'Tiền phòng thu ngày 30 theo HĐ, Điện nước chốt ngày 1 Tây', now, now, '2026-11-30', '2026-11-01'],
      ['HD-202611-5', 5, '2026-11', 1500000, 93, 93, 0, 4000, 0, 4, 4, 0, 12000, 0, 50000, '[]', 0, 0, 1550000, 0, 1550000, 'UNPAID', '2026-11-28', null, 'Tiền phòng thu ngày 28 theo HĐ, Điện nước chốt ngày 1 Tây', now, now, '2026-11-28', '2026-11-01'],
      ['HD-202611-6', 6, '2026-11', 1500000, 77, 77, 0, 4000, 0, 2, 2, 0, 12000, 0, 50000, '[]', 0, 0, 1550000, 0, 1550000, 'UNPAID', '2026-11-30', null, 'Tiền phòng thu ngày 30 theo HĐ, Điện nước chốt ngày 1 Tây', now, now, '2026-11-30', '2026-11-01']
    ];
    for (const row of invoicesData) {
      seedBatch.push({ sql: insertInvSql, args: row });
    }

    await db.batch(seedBatch);

    const inv1 = await db.get("SELECT id FROM invoices WHERE invoiceCode = 'HD-202611-1'");
    const inv2 = await db.get("SELECT id FROM invoices WHERE invoiceCode = 'HD-202611-2'");
    const proofBatch = [];
    if (inv1) {
      proofBatch.push({
        sql: `INSERT INTO payment_proofs (invoiceId, roomId, amount, paymentMethod, proofImageUrl, transactionCode, paymentDate, submittedBy, status, reviewNotes, reviewedAt, createdAt)
              VALUES (?, 1, 1550000, 'CASH', '', 'TIEN_MAT_TRUC_TIEP', '2026-11-13T12:00:00.000Z', 'MANAGER', 'APPROVED', 'Chủ trọ xác nhận nhận tiền phòng theo ngày HĐ (Tiền mặt)', '2026-11-13T12:00:00.000Z', '2026-11-13T12:00:00.000Z')`,
        args: [inv1.id]
      });
    }
    if (inv2) {
      proofBatch.push({
        sql: `INSERT INTO payment_proofs (invoiceId, roomId, amount, paymentMethod, proofImageUrl, transactionCode, paymentDate, submittedBy, status, reviewNotes, reviewedAt, createdAt)
              VALUES (?, 2, 1550000, 'CASH', '', 'TIEN_MAT_TRUC_TIEP', '2026-11-13T12:00:00.000Z', 'MANAGER', 'APPROVED', 'Chủ trọ xác nhận nhận tiền phòng theo ngày HĐ (Tiền mặt)', '2026-11-13T12:00:00.000Z', '2026-11-13T12:00:00.000Z')`,
        args: [inv2.id]
      });
    }
    proofBatch.push({
      sql: "INSERT OR IGNORE INTO schema_migrations (name, appliedAt) VALUES ('v1_nov19_sync', ?)",
      args: [new Date().toISOString()]
    });
    await db.batch(proofBatch);
  }

  const migDone = await db.get("SELECT name FROM schema_migrations WHERE name = 'v1_nov19_sync'");
  if (!migDone) {
    try {
      await db.batch([
        "UPDATE invoices SET status = 'PAID', paidDate = '2026-09-30' WHERE invoiceCode = 'HD-202609-4' AND remainingAmount = 0",
        "UPDATE invoices SET status = 'PAID', paidDate = COALESCE(paidDate, '2026-09-30') WHERE remainingAmount <= 0 AND paidAmount > 0 AND status != 'PAID'",
        "UPDATE invoices SET oldWater = 5, newWater = 6, waterUsage = 1, waterCost = 12000, totalAmount = 1562000, paidAmount = 1550000, remainingAmount = 12000, status = 'PARTIAL', paidDate = '2026-11-13' WHERE invoiceCode = 'HD-202611-1'",
        "UPDATE invoices SET oldWater = 3, newWater = 6, waterUsage = 3, waterCost = 36000, totalAmount = 1586000, paidAmount = 1550000, remainingAmount = 36000, status = 'PARTIAL', paidDate = '2026-11-13' WHERE invoiceCode = 'HD-202611-2'",
        { sql: "INSERT OR IGNORE INTO schema_migrations (name, appliedAt) VALUES ('v1_nov19_sync', ?)", args: [new Date().toISOString()] }
      ]);
    } catch (e) {
      console.error('Migration error v1_nov19_sync:', e);
    }
  }
}

async function connectTursoWithRetry(maxAttempts = 5) {
  const normalizedUrl = tursoUrl.startsWith('libsql://')
    ? tursoUrl.replace(/^libsql:\/\//, 'https://')
    : tursoUrl;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const cloudClient = createClient({
        url: normalizedUrl,
        authToken: tursoAuthToken || undefined
      });
      await cloudClient.execute('SELECT 1');
      return { cloudClient, normalizedUrl };
    } catch (err) {
      lastErr = err;
      console.warn(`[DB] Turso connection attempt ${attempt}/${maxAttempts} failed:`, err?.message || err);
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, attempt * 1000));
      }
    }
  }
  throw lastErr;
}

async function initDatabase() {
  if (tursoUrl) {
    try {
      const { cloudClient, normalizedUrl } = await connectTursoWithRetry(5);
      activeClient = cloudClient;
      db.isCloud = true;
      db.dbMode = 'TURSO_CLOUD';
      db.cloudError = null;

      await setupAndSeedCurrentClient();
      console.log(`[DB] Connected & initialized Turso Cloud Database (${normalizedUrl.replace(/\/\/.*@/, '//')})`);
      return;
    } catch (err) {
      console.error('[DB] Turso Cloud connection failed after retries, falling back to local SQLite:', err);
      db.cloudError = err?.message || String(err);
      activeClient = localClient;
      db.isCloud = false;
      db.dbMode = process.env.DATA_DIR ? 'RENDER_DISK' : 'LOCAL_EPHEMERAL';
    }
  }

  await setupAndSeedCurrentClient();
  console.log(`[DB] Initialized local SQLite (${db.dbMode})`);
}

db.ensureCloud = async function ensureCloud() {
  if (!tursoUrl || db.isCloud) return db.isCloud;
  const now = Date.now();
  if (now - db.lastCloudRetryAt < 30000) return false;
  db.lastCloudRetryAt = now;
  try {
    const { cloudClient, normalizedUrl } = await connectTursoWithRetry(2);
    activeClient = cloudClient;
    db.isCloud = true;
    db.dbMode = 'TURSO_CLOUD';
    db.cloudError = null;
    await setupAndSeedCurrentClient();
    console.log(`[DB] Reconnected to Turso Cloud Database (${normalizedUrl.replace(/\/\/.*@/, '//')})`);
    return true;
  } catch (err) {
    db.cloudError = err?.message || String(err);
    return false;
  }
};

db.ready = initDatabase();

module.exports = db;
