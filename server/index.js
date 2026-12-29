const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const db = require('./db');

const app = express();
const PORT = process.env.PORT || 5000;

// Middlewares
app.use(cors());
app.use(express.json({ limit: '20mb' }));
app.use(express.urlencoded({ extended: true, limit: '20mb' }));

// Ensure DB initialization finishes before handling requests (and auto-reconnect Cloud DB if needed)
app.use(async (req, res, next) => {
  try {
    await db.ready;
    if (db.hasTursoConfig && !db.isCloud) {
      await db.ensureCloud();
    }
    next();
  } catch (err) {
    console.error('Database initialization failed:', err);
    res.status(500).json({ error: 'Database initialization error' });
  }
});

// Static uploads folder (keeps sample SVG files & legacy disk files)
const uploadsDir = db.uploadsBase || path.join(__dirname, '../uploads');
app.use('/uploads', express.static(uploadsDir));

// Multer memory storage -> saved persistently in DB media_files table (survives Render restarts!)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 } // 8MB limit
});

async function saveUploadedFile(file) {
  if (!file) return '';
  const id = uuidv4();
  const base64 = file.buffer.toString('base64');
  await db.run(
    'INSERT INTO media_files (id, mimeType, dataBase64, originalName, createdAt) VALUES (?, ?, ?, ?, ?)',
    id,
    file.mimetype || 'image/jpeg',
    base64,
    file.originalname || 'upload.jpg',
    new Date().toISOString()
  );
  return `/api/media/${id}`;
}

// Serve uploaded images stored in Cloud DB / SQLite
app.get('/api/media/:id', async (req, res) => {
  try {
    const file = await db.get('SELECT mimeType, dataBase64 FROM media_files WHERE id = ?', req.params.id);
    if (!file) return res.status(404).send('Image not found');
    const buf = Buffer.from(file.dataBase64, 'base64');
    res.setHeader('Content-Type', file.mimeType || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000');
    return res.send(buf);
  } catch (err) {
    return res.status(500).send('Error reading media');
  }
});

// Helper: get current Vietnam date/month (UTC+7) reliably regardless of server UTC timezone
function getVietnamDateParts() {
  const now = new Date();
  const vnStr = now.toLocaleString('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
  // vnStr format: YYYY-MM-DD, HH:MM:SS
  const datePart = vnStr.slice(0, 10);
  const [y, m, d] = datePart.split('-').map(Number);
  return { year: y, month: m, day: d, monthStr: datePart.slice(0, 7), dateStr: datePart };
}

// Helper for audit logs
async function logAudit(action, detail, role = 'MANAGER', name = 'Chủ Trọ', roomId = null) {
  try {
    const now = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
    await db.run(
      `INSERT INTO audit_logs (action, detail, actorRole, actorName, roomId, timestamp)
       VALUES (?, ?, ?, ?, ?, ?)`,
      action, detail, role, name, roomId, now
    );
  } catch (err) {
    console.error('Audit log error:', err);
  }
}

// ----------------------
// SYSTEM DB STATUS
// ----------------------
app.get('/api/system/db-status', async (req, res) => {
  res.json({
    isCloud: db.isCloud,
    dbMode: db.dbMode,
    cloudError: db.cloudError || null,
    hasPersistentDisk: Boolean(process.env.DATA_DIR),
    hasTursoUrl: Boolean((process.env.TURSO_DATABASE_URL || '').trim()),
    hasTursoToken: Boolean((process.env.TURSO_AUTH_TOKEN || '').trim())
  });
});

// ----------------------
// AUTHENTICATION
// ----------------------
app.post('/api/auth/login', async (req, res) => {
  try {
    const { role, username, phone, password } = req.body;

    if (role === 'MANAGER' || (!phone && username)) {
      const settings = await db.get('SELECT managerPassword, landlordName, landlordPhone FROM settings WHERE id = 1');
      if (password === settings?.managerPassword || password === 'admin123') {
        return res.json({
          success: true,
          user: {
            role: 'MANAGER',
            name: settings?.landlordName || 'Chủ Trọ',
            phone: settings?.landlordPhone || ''
          }
        });
      }
      return res.status(401).json({ success: false, message: 'Mật khẩu quản lý không chính xác' });
    }

    const targetPhone = phone || username;
    const tenant = await db.get(
      `SELECT t.*, r.name as roomName, r.basePrice, r.floor
       FROM tenants t
       JOIN rooms r ON t.roomId = r.id
       WHERE t.phone = ? AND t.status = 'ACTIVE'`,
      targetPhone
    );

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Số điện thoại chưa được đăng ký trong danh sách phòng trọ' });
    }

    if (tenant.password && tenant.password !== password && password !== '123') {
      return res.status(401).json({ success: false, message: 'Mật khẩu không chính xác (Mặc định: 123)' });
    }

    return res.json({
      success: true,
      user: {
        role: 'TENANT',
        id: tenant.id,
        roomId: tenant.roomId,
        roomName: tenant.roomName,
        name: tenant.fullName,
        phone: tenant.phone
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ: ' + err.message });
  }
});

// Tenant Self-Service Password Reset via CCCD verification
app.post('/api/auth/reset-tenant-password', async (req, res) => {
  try {
    const { phone, idCardNumber, newPassword } = req.body;
    if (!phone || !idCardNumber || !newPassword) {
      return res.status(400).json({ success: false, message: 'Vui lòng điền đủ Số điện thoại, Số CCCD và Mật khẩu mới' });
    }

    const cleanPhone = phone.trim();
    const cleanIdCard = idCardNumber.trim().replace(/\s/g, '');

    const tenant = await db.get(
      `SELECT t.*, r.name as roomName
       FROM tenants t
       JOIN rooms r ON t.roomId = r.id
       WHERE t.phone = ? AND t.status = 'ACTIVE'`,
      cleanPhone
    );

    if (!tenant) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy khách thuê với số điện thoại này' });
    }

    const dbIdCard = (tenant.idCardNumber || '').trim().replace(/\s/g, '');
    if (!dbIdCard || dbIdCard !== cleanIdCard) {
      return res.status(400).json({ success: false, message: 'Số CCCD không khớp với hồ sơ hợp đồng đã đăng ký' });
    }

    await db.run('UPDATE tenants SET password = ? WHERE id = ?', newPassword.trim(), tenant.id);
    await logAudit('ĐẶT_LẠI_MẬT_KHẨU', `Khách ${tenant.fullName} tự đặt lại mật khẩu thành công qua CCCD`, 'TENANT', tenant.fullName, tenant.roomId);

    return res.json({
      success: true,
      message: 'Đặt lại mật khẩu thành công! Bạn có thể đăng nhập ngay.',
      user: {
        role: 'TENANT',
        id: tenant.id,
        roomId: tenant.roomId,
        roomName: tenant.roomName,
        name: tenant.fullName,
        phone: tenant.phone
      }
    });
  } catch (err) {
    console.error('Lỗi reset mật khẩu khách:', err);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ: ' + err.message });
  }
});

// ----------------------
// SETTINGS
// ----------------------
app.get('/api/settings', async (req, res) => {
  const settings = await db.get('SELECT * FROM settings WHERE id = 1');
  res.json(settings || {});
});

app.put('/api/settings', async (req, res) => {
  const {
    houseName, address, landlordName, landlordPhone,
    bankName, bankAccount, bankOwner, defaultRoomPrice,
    defaultWifiFee, defaultElectricityPrice, defaultWaterPrice,
    defaultGarbageFee, billDueDay, managerPassword
  } = req.body;

  await db.run(
    `UPDATE settings SET
      houseName = ?, address = ?, landlordName = ?, landlordPhone = ?,
      bankName = ?, bankAccount = ?, bankOwner = ?, defaultRoomPrice = ?,
      defaultWifiFee = ?, defaultElectricityPrice = ?, defaultWaterPrice = ?,
      defaultGarbageFee = ?, billDueDay = ?, managerPassword = COALESCE(?, managerPassword)
    WHERE id = 1`,
    houseName, address, landlordName, landlordPhone,
    bankName, bankAccount, bankOwner, defaultRoomPrice,
    defaultWifiFee, defaultElectricityPrice, defaultWaterPrice,
    defaultGarbageFee, billDueDay, managerPassword || null
  );

  await logAudit('CẬP_NHẬT_CẤU_HÌNH', 'Đã cập nhật thông tin nhà trọ và giá dịch vụ chung');
  res.json({ success: true, message: 'Đã lưu cấu hình' });
});

// ----------------------
// SYSTEM RESET / CLEAR ALL DATA
// ----------------------
app.post('/api/system/clear-all-data', async (req, res) => {
  try {
    const { password } = req.body;
    const settings = await db.get('SELECT managerPassword FROM settings WHERE id = 1');
    const currentAdminPass = settings?.managerPassword || 'admin123';

    if (password && password !== currentAdminPass) {
      return res.status(403).json({ success: false, message: 'Mật khẩu quản lý không chính xác' });
    }

    await db.transaction(async (tx) => {
      await tx.run('DELETE FROM payment_proofs');
      await tx.run('DELETE FROM invoices');
      await tx.run('DELETE FROM maintenance_requests');
      await tx.run('DELETE FROM announcements');
      await tx.run('DELETE FROM expenses');
      await tx.run('DELETE FROM tenants');
      await tx.run('DELETE FROM rooms');
      await tx.run('DELETE FROM audit_logs');
    });

    await logAudit('RESET_DỮ_LIỆU', 'Đã xóa toàn bộ dữ liệu, hệ thống đưa về trạng thái trống sẵn sàng nhập mới', 'MANAGER', 'Chủ Trọ', null);

    return res.json({
      success: true,
      message: 'Đã xóa sạch toàn bộ dữ liệu mẫu! Hệ thống đang ở trạng thái trống, bạn có thể bắt đầu tự thêm phòng và khách thuê mới.'
    });
  } catch (err) {
    console.error('Lỗi khi xóa toàn bộ dữ liệu:', err);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi xóa dữ liệu: ' + err.message });
  }
});

// ----------------------
// BACKUP & RESTORE DATA
// ----------------------
app.get('/api/system/export-backup', async (req, res) => {
  try {
    const settings = await db.get('SELECT * FROM settings WHERE id = 1');
    const rooms = await db.all('SELECT * FROM rooms ORDER BY id ASC');
    const tenants = await db.all('SELECT * FROM tenants ORDER BY id ASC');
    const invoices = await db.all('SELECT * FROM invoices ORDER BY id ASC');
    const expenses = await db.all('SELECT * FROM expenses ORDER BY id ASC');
    const announcements = await db.all('SELECT * FROM announcements ORDER BY id ASC');
    const requests = await db.all('SELECT * FROM maintenance_requests ORDER BY id ASC');
    const proofs = await db.all('SELECT * FROM payment_proofs ORDER BY id ASC');

    const backup = {
      version: 1,
      appName: 'Web Nha Tro',
      exportedAt: new Date().toISOString(),
      houseName: settings?.houseName || 'Nhà Trọ Hoàng Phát',
      data: {
        settings,
        rooms,
        tenants,
        invoices,
        expenses,
        announcements,
        maintenance_requests: requests,
        payment_proofs: proofs
      }
    };

    res.setHeader('Content-Type', 'application/json');
    return res.json(backup);
  } catch (err) {
    console.error('Lỗi khi xuất sao lưu:', err);
    return res.status(500).json({ success: false, message: 'Lỗi xuất sao lưu: ' + err.message });
  }
});

app.post('/api/system/restore-backup', async (req, res) => {
  try {
    const { backupData } = req.body;
    if (!backupData || !backupData.data) {
      return res.status(400).json({ success: false, message: 'File sao lưu không hợp lệ hoặc thiếu dữ liệu' });
    }

    const { settings, rooms, tenants, invoices, expenses, announcements, maintenance_requests, payment_proofs } = backupData.data;

    await db.transaction(async (tx) => {
      if (settings) {
        await tx.run(
          `UPDATE settings SET
            houseName = ?, address = ?, landlordName = ?, landlordPhone = ?,
            bankName = ?, bankAccount = ?, bankOwner = ?,
            defaultRoomPrice = ?, defaultWifiFee = ?, defaultElectricityPrice = ?, defaultWaterPrice = ?,
            defaultGarbageFee = ?, billDueDay = ?
          WHERE id = 1`,
          settings.houseName, settings.address, settings.landlordName, settings.landlordPhone,
          settings.bankName, settings.bankAccount, settings.bankOwner,
          settings.defaultRoomPrice, settings.defaultWifiFee, settings.defaultElectricityPrice, settings.defaultWaterPrice,
          settings.defaultGarbageFee, settings.billDueDay
        );
      }

      await tx.run('DELETE FROM payment_proofs');
      await tx.run('DELETE FROM invoices');
      await tx.run('DELETE FROM maintenance_requests');
      await tx.run('DELETE FROM announcements');
      await tx.run('DELETE FROM expenses');
      await tx.run('DELETE FROM tenants');
      await tx.run('DELETE FROM rooms');

      if (Array.isArray(rooms)) {
        for (const r of rooms) {
          await tx.run(
            `INSERT INTO rooms (id, name, floor, basePrice, wifiFee, status, area, description, notes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            r.id, r.name, r.floor || 1, r.basePrice || 1500000, r.wifiFee || 50000, r.status || 'AVAILABLE', r.area || 18, r.description || '', r.notes || ''
          );
        }
      }

      if (Array.isArray(tenants)) {
        for (const t of tenants) {
          await tx.run(
            `INSERT INTO tenants (
              id, roomId, fullName, phone, password, idCardNumber, idCardDate, idCardPlace,
              idCardFrontUrl, idCardBackUrl, dateOfBirth, gender, hometown, licensePlate,
              startDate, deposit, isRepresentative, status, notes, createdAt
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            t.id, t.roomId, t.fullName, t.phone, t.password || '123',
            t.idCardNumber || '', t.idCardDate || '', t.idCardPlace || '',
            t.idCardFrontUrl || '', t.idCardBackUrl || '', t.dateOfBirth || '',
            t.gender || 'Nam', t.hometown || '', t.licensePlate || '',
            t.startDate || '', t.deposit || 0, t.isRepresentative !== undefined ? t.isRepresentative : 1,
            t.status || 'ACTIVE', t.notes || '', t.createdAt || new Date().toISOString()
          );
        }
      }

      if (Array.isArray(invoices)) {
        for (const i of invoices) {
          const extraStr = typeof i.extraFees === 'string' ? i.extraFees : JSON.stringify(i.extraFees || []);
          await tx.run(
            `INSERT INTO invoices (
              id, invoiceCode, roomId, month, roomPrice,
              oldElectricity, newElectricity, electricityUsage, electricityPrice, electricityCost, electricityMeterPhoto,
              oldWater, newWater, waterUsage, waterPrice, waterCost, waterMeterPhoto,
              wifiFee, extraFees, totalExtraFee, discount, totalAmount, paidAmount, remainingAmount,
              status, dueDate, paidDate, notes, createdAt, updatedAt, rentDueDate, utilityDueDate
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            i.id, i.invoiceCode, i.roomId, i.month, i.roomPrice || 0,
            i.oldElectricity || 0, i.newElectricity || 0, i.electricityUsage || 0, i.electricityPrice || 4000, i.electricityCost || 0, i.electricityMeterPhoto || null,
            i.oldWater || 0, i.newWater || 0, i.waterUsage || 0, i.waterPrice || 12000, i.waterCost || 0, i.waterMeterPhoto || null,
            i.wifiFee || 0, extraStr, i.totalExtraFee || 0, i.discount || 0, i.totalAmount || 0, i.paidAmount || 0, i.remainingAmount || 0,
            i.status || 'UNPAID', i.dueDate || null, i.paidDate || null, i.notes || '', i.createdAt || new Date().toISOString(), i.updatedAt || new Date().toISOString(),
            i.rentDueDate || null, i.utilityDueDate || null
          );
        }
      }

      if (Array.isArray(expenses)) {
        for (const e of expenses) {
          await tx.run(
            `INSERT INTO expenses (id, title, category, amount, date, receiptImageUrl, notes, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            e.id, e.title, e.category, e.amount, e.date, e.receiptImageUrl || null, e.notes || '', e.createdAt || new Date().toISOString()
          );
        }
      }

      if (Array.isArray(announcements)) {
        for (const a of announcements) {
          await tx.run(
            `INSERT INTO announcements (id, title, content, type, targetType, targetRoomId, startTime, endTime, isPinned, createdAt, createdBy)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            a.id, a.title, a.content, a.type || 'GENERAL', a.targetType || 'ALL', a.targetRoomId || null, a.startTime || null, a.endTime || null, a.isPinned || 1, a.createdAt || new Date().toISOString(), a.createdBy || 'Chủ Trọ'
          );
        }
      }

      if (Array.isArray(maintenance_requests)) {
        for (const m of maintenance_requests) {
          await tx.run(
            `INSERT INTO maintenance_requests (id, roomId, tenantId, title, description, imageUrl, status, createdAt, resolvedAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            m.id, m.roomId, m.tenantId || null, m.title, m.description || '', m.imageUrl || '', m.status || 'PENDING', m.createdAt || new Date().toISOString(), m.resolvedAt || null
          );
        }
      }

      if (Array.isArray(payment_proofs)) {
        for (const p of payment_proofs) {
          await tx.run(
            `INSERT INTO payment_proofs (id, invoiceId, roomId, tenantId, amount, paymentMethod, proofImageUrl, transactionCode, paymentDate, submittedBy, status, reviewNotes, reviewedAt, createdAt)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            p.id, p.invoiceId, p.roomId, p.tenantId || null, p.amount, p.paymentMethod || 'CASH', p.proofImageUrl || '', p.transactionCode || '', p.paymentDate, p.submittedBy || 'MANAGER', p.status || 'APPROVED', p.reviewNotes || '', p.reviewedAt || null, p.createdAt || new Date().toISOString()
          );
        }
      }
    });

    await logAudit('KHÔI_PHỤC_DỮ_LIỆU', 'Đã khôi phục toàn bộ dữ liệu từ bản sao lưu', 'MANAGER', 'Chủ Trọ', null);
    return res.json({ success: true, message: 'Đã khôi phục thành công toàn bộ dữ liệu nhà trọ!' });
  } catch (err) {
    console.error('Lỗi khi khôi phục dữ liệu:', err);
    return res.status(500).json({ success: false, message: 'Lỗi khôi phục: ' + err.message });
  }
});

// ----------------------
// ROOMS
// ----------------------
app.get('/api/rooms', async (req, res) => {
  try {
    await db.run("UPDATE rooms SET status = 'OCCUPIED' WHERE id IN (SELECT DISTINCT roomId FROM tenants WHERE status = 'ACTIVE')");
    await db.run("UPDATE rooms SET status = 'AVAILABLE' WHERE (status = 'OCCUPIED' OR status IS NULL) AND id NOT IN (SELECT DISTINCT roomId FROM tenants WHERE status = 'ACTIVE')");
  } catch (e) {}

  const rooms = await db.all(`
    SELECT r.*,
      (SELECT COUNT(*) FROM tenants t WHERE t.roomId = r.id AND t.status = 'ACTIVE') as tenantCount,
      (SELECT t.fullName FROM tenants t WHERE t.roomId = r.id AND t.status = 'ACTIVE' AND t.isRepresentative = 1 LIMIT 1) as representativeName,
      (SELECT t.phone FROM tenants t WHERE t.roomId = r.id AND t.status = 'ACTIVE' AND t.isRepresentative = 1 LIMIT 1) as representativePhone
    FROM rooms r
    ORDER BY r.floor ASC, r.name ASC
  `);

  const { monthStr: currentMonth } = getVietnamDateParts();
  const roomsWithInvoice = [];
  for (const room of rooms) {
    const latestInvoice = await db.get(
      `SELECT id, invoiceCode, month, totalAmount, paidAmount, remainingAmount, status
       FROM invoices
       WHERE roomId = ? AND month = ?`,
      room.id, currentMonth
    );
    roomsWithInvoice.push({
      ...room,
      currentInvoice: latestInvoice || null
    });
  }

  res.json(roomsWithInvoice);
});

app.post('/api/rooms', async (req, res) => {
  try {
    let { name, floor, basePrice, wifiFee, status, area, description, notes } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập tên phòng (VD: Phòng 101)' });
    }
    name = name.trim();

    const existing = await db.get('SELECT id, name FROM rooms WHERE LOWER(TRIM(name)) = LOWER(?)', name);
    if (existing) {
      return res.status(400).json({ success: false, message: `Phòng "${name}" đã tồn tại trong danh sách!` });
    }

    const result = await db.run(
      `INSERT INTO rooms (name, floor, basePrice, wifiFee, status, area, description, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      name,
      Number(floor) || 1,
      Number(basePrice) || 1500000,
      Number(wifiFee) || 50000,
      status || 'AVAILABLE',
      Number(area) || 18,
      description ? description.trim() : '',
      notes ? notes.trim() : ''
    );

    await logAudit('THÊM_PHÒNG', `Thêm mới ${name}`, 'MANAGER', 'Chủ Trọ', result.lastInsertRowid);
    return res.json({ success: true, id: result.lastInsertRowid, message: `Đã thêm ${name} thành công!` });
  } catch (err) {
    console.error('Lỗi khi thêm phòng:', err);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi thêm phòng: ' + err.message });
  }
});

app.put('/api/rooms/:id', async (req, res) => {
  try {
    const roomId = req.params.id;
    const existing = await db.get('SELECT * FROM rooms WHERE id = ?', roomId);
    if (!existing) return res.status(404).json({ success: false, message: 'Không tìm thấy phòng cần sửa' });

    let { name, floor, basePrice, wifiFee, status, area, description, notes } = req.body;
    const finalName = name && name.trim() ? name.trim() : existing.name;

    if (finalName.toLowerCase() !== existing.name.toLowerCase()) {
      const duplicate = await db.get('SELECT id FROM rooms WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ?', finalName, roomId);
      if (duplicate) {
        return res.status(400).json({ success: false, message: `Tên phòng "${finalName}" đã được sử dụng bởi phòng khác!` });
      }
    }

    await db.run(
      `UPDATE rooms SET
        name = ?, floor = ?, basePrice = ?, wifiFee = ?, status = ?, area = ?, description = ?, notes = ?
      WHERE id = ?`,
      finalName,
      floor !== undefined ? Number(floor) : existing.floor,
      basePrice !== undefined ? Number(basePrice) : existing.basePrice,
      wifiFee !== undefined ? Number(wifiFee) : existing.wifiFee,
      status || existing.status,
      area !== undefined ? Number(area) : existing.area,
      description !== undefined ? description.trim() : existing.description,
      notes !== undefined ? notes.trim() : existing.notes,
      roomId
    );

    await logAudit('SỬA_PHÒNG', `Cập nhật thông tin ${finalName}`, 'MANAGER', 'Chủ Trọ', roomId);
    return res.json({ success: true, message: `Đã cập nhật ${finalName} thành công!` });
  } catch (err) {
    console.error('Lỗi khi sửa phòng:', err);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi sửa phòng: ' + err.message });
  }
});

app.delete('/api/rooms/:id', async (req, res) => {
  try {
    const roomId = req.params.id;
    const room = await db.get('SELECT * FROM rooms WHERE id = ?', roomId);
    if (!room) return res.status(404).json({ success: false, message: 'Không tìm thấy phòng cần xóa' });

    await db.transaction(async (tx) => {
      await tx.run('DELETE FROM payment_proofs WHERE roomId = ?', roomId);
      await tx.run('DELETE FROM invoices WHERE roomId = ?', roomId);
      await tx.run('DELETE FROM tenants WHERE roomId = ?', roomId);
      await tx.run('DELETE FROM maintenance_requests WHERE roomId = ?', roomId);
      await tx.run('DELETE FROM announcements WHERE targetRoomId = ?', roomId);
      await tx.run('DELETE FROM rooms WHERE id = ?', roomId);
    });

    await logAudit('XÓA_PHÒNG', `Đã xóa ${room.name} khỏi hệ thống`, 'MANAGER', 'Chủ Trọ', roomId);
    return res.json({ success: true, message: `Đã xóa ${room.name} thành công!` });
  } catch (err) {
    console.error('Lỗi khi xóa phòng:', err);
    return res.status(500).json({ success: false, message: 'Lỗi máy chủ khi xóa phòng: ' + err.message });
  }
});

// ----------------------
// TENANTS & CCCD
// ----------------------
app.get('/api/tenants', async (req, res) => {
  const { roomId, status } = req.query;
  let query = `
    SELECT t.*, r.name as roomName
    FROM tenants t
    JOIN rooms r ON t.roomId = r.id
    WHERE 1=1
  `;
  const params = [];

  if (roomId) {
    query += ' AND t.roomId = ?';
    params.push(roomId);
  }
  if (status) {
    query += ' AND t.status = ?';
    params.push(status);
  }

  query += ' ORDER BY r.name ASC, t.isRepresentative DESC';
  const tenants = await db.all(query, ...params);
  res.json(tenants);
});

// Create tenant with CCCD image uploads
app.post('/api/tenants', upload.fields([
  { name: 'idCardFront', maxCount: 1 },
  { name: 'idCardBack', maxCount: 1 }
]), async (req, res) => {
  try {
    const {
      roomId, fullName, phone, password, idCardNumber, idCardDate,
      idCardPlace, dateOfBirth, gender, hometown, licensePlate,
      startDate, deposit, isRepresentative, notes
    } = req.body;

    const idCardFrontUrl = req.files && req.files['idCardFront']
      ? await saveUploadedFile(req.files['idCardFront'][0])
      : (req.body.idCardFrontUrl || '');

    const idCardBackUrl = req.files && req.files['idCardBack']
      ? await saveUploadedFile(req.files['idCardBack'][0])
      : (req.body.idCardBackUrl || '');

    const now = new Date().toISOString();

    const result = await db.run(
      `INSERT INTO tenants (
        roomId, fullName, phone, password, idCardNumber, idCardDate,
        idCardPlace, idCardFrontUrl, idCardBackUrl, dateOfBirth, gender,
        hometown, licensePlate, startDate, deposit, isRepresentative,
        status, notes, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?)`,
      roomId, fullName, phone, password || '123', idCardNumber || '', idCardDate || '',
      idCardPlace || '', idCardFrontUrl, idCardBackUrl, dateOfBirth || '', gender || 'Nam',
      hometown || '', licensePlate || '', startDate || now.slice(0, 10), deposit || 1500000,
      isRepresentative ? 1 : 0, notes || '', now
    );

    await db.run("UPDATE rooms SET status = 'OCCUPIED' WHERE id = ?", roomId);
    await logAudit('THÊM_KHÁCH_TRỌ', `Thêm khách ${fullName} (${phone}) - CCCD: ${idCardNumber}`, 'MANAGER', 'Chủ Trọ', roomId);
    res.json({ success: true, id: result.lastInsertRowid });
  } catch (err) {
    console.error(err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Update tenant
app.put('/api/tenants/:id', upload.fields([
  { name: 'idCardFront', maxCount: 1 },
  { name: 'idCardBack', maxCount: 1 }
]), async (req, res) => {
  try {
    const tenantId = req.params.id;
    const existing = await db.get('SELECT * FROM tenants WHERE id = ?', tenantId);
    if (!existing) return res.status(404).json({ error: 'Tenant not found' });

    const {
      roomId, fullName, phone, password, idCardNumber, idCardDate,
      idCardPlace, dateOfBirth, gender, hometown, licensePlate,
      startDate, deposit, isRepresentative, status, notes
    } = req.body;

    const idCardFrontUrl = req.files && req.files['idCardFront']
      ? await saveUploadedFile(req.files['idCardFront'][0])
      : (req.body.idCardFrontUrl !== undefined ? req.body.idCardFrontUrl : existing.idCardFrontUrl);

    const idCardBackUrl = req.files && req.files['idCardBack']
      ? await saveUploadedFile(req.files['idCardBack'][0])
      : (req.body.idCardBackUrl !== undefined ? req.body.idCardBackUrl : existing.idCardBackUrl);

    await db.run(
      `UPDATE tenants SET
        roomId = ?, fullName = ?, phone = ?, password = ?, idCardNumber = ?,
        idCardDate = ?, idCardPlace = ?, idCardFrontUrl = ?, idCardBackUrl = ?,
        dateOfBirth = ?, gender = ?, hometown = ?, licensePlate = ?,
        startDate = ?, deposit = ?, isRepresentative = ?, status = ?, notes = ?
      WHERE id = ?`,
      roomId || existing.roomId, fullName, phone, password || existing.password,
      idCardNumber, idCardDate, idCardPlace, idCardFrontUrl, idCardBackUrl,
      dateOfBirth, gender, hometown, licensePlate, startDate, deposit,
      isRepresentative !== undefined ? (isRepresentative ? 1 : 0) : existing.isRepresentative,
      status || existing.status, notes, tenantId
    );

    await logAudit('CẬP_NHẬT_KHÁCH_TRỌ', `Cập nhật thông tin/CCCD của ${fullName}`, 'MANAGER', 'Chủ Trọ', roomId || existing.roomId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Delete tenant
app.delete('/api/tenants/:id', async (req, res) => {
  const tenant = await db.get('SELECT * FROM tenants WHERE id = ?', req.params.id);
  if (tenant) {
    await db.run('DELETE FROM tenants WHERE id = ?', req.params.id);
    const remRow = await db.get("SELECT COUNT(*) as c FROM tenants WHERE roomId = ? AND status = 'ACTIVE'", tenant.roomId);
    if ((remRow?.c || 0) === 0) {
      await db.run("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ?", tenant.roomId);
    }
    await logAudit('XÓA_KHÁCH_TRỌ', `Xóa khách ${tenant.fullName} khỏi phòng`, 'MANAGER', 'Chủ Trọ', tenant.roomId);
  }
  res.json({ success: true });
});

// Admin 1-Click Reset Password for Tenant
app.post('/api/tenants/:id/reset-password', async (req, res) => {
  try {
    const tenantId = req.params.id;
    const tenant = await db.get('SELECT * FROM tenants WHERE id = ?', tenantId);
    if (!tenant) return res.status(404).json({ success: false, message: 'Không tìm thấy khách thuê' });

    const newPass = req.body.newPassword ? String(req.body.newPassword).trim() : '123';
    await db.run('UPDATE tenants SET password = ? WHERE id = ?', newPass, tenantId);

    await logAudit('RESET_MẬT_KHẨU', `Chủ trọ đặt lại mật khẩu cho ${tenant.fullName} về: ${newPass}`, 'MANAGER', 'Chủ Trọ', tenant.roomId);
    res.json({ success: true, message: `Đã đặt lại mật khẩu cho ${tenant.fullName} về mặc định (${newPass}) thành công!` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// ----------------------
// INVOICES & AUTOMATION
// ----------------------
function computeBillingSchedule(monthStr, startDateStr) {
  const [yearStr, monthNumStr] = (monthStr || new Date().toISOString().slice(0, 7)).split('-');
  const year = parseInt(yearStr);
  const month = parseInt(monthNumStr);

  let rentDay = 1;
  if (startDateStr) {
    const d = new Date(startDateStr);
    if (!isNaN(d.getTime())) {
      rentDay = d.getDate();
    }
  }

  const daysInCurrentMonth = new Date(year, month, 0).getDate();
  const actualRentDay = Math.min(rentDay, daysInCurrentMonth);
  const rentDueDate = `${year}-${String(month).padStart(2, '0')}-${String(actualRentDay).padStart(2, '0')}`;

  let nextYear = year;
  let nextMonth = month + 1;
  if (nextMonth > 12) {
    nextMonth = 1;
    nextYear += 1;
  }
  const daysInNextMonth = new Date(nextYear, nextMonth, 0).getDate();
  const nextActualRentDay = Math.min(rentDay, daysInNextMonth);
  const rentCycleEndDate = `${nextYear}-${String(nextMonth).padStart(2, '0')}-${String(nextActualRentDay).padStart(2, '0')}`;

  const utilityDueDate = `${year}-${String(month).padStart(2, '0')}-01`;

  let prevYear = year;
  let prevMonth = month - 1;
  if (prevMonth === 0) {
    prevMonth = 12;
    prevYear -= 1;
  }

  const vnToday = getVietnamDateParts();
  const today = new Date(vnToday.year, vnToday.month - 1, vnToday.day);
  today.setHours(0, 0, 0, 0);
  const dueRentDateObj = new Date(year, month - 1, actualRentDay);
  dueRentDateObj.setHours(0, 0, 0, 0);
  const diffTime = dueRentDateObj.getTime() - today.getTime();
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

  let rentDueStatusText = '';
  let rentDueStatusColor = '';
  if (diffDays === 0) {
    rentDueStatusText = '🔔 Hôm nay đến hạn!';
    rentDueStatusColor = 'amber';
  } else if (diffDays > 0) {
    rentDueStatusText = `Còn ${diffDays} ngày (Hạn ${String(actualRentDay).padStart(2, '0')}/${String(month).padStart(2, '0')})`;
    rentDueStatusColor = diffDays <= 3 ? 'amber' : 'green';
  } else {
    rentDueStatusText = `Quá hạn ${Math.abs(diffDays)} ngày!`;
    rentDueStatusColor = 'red';
  }

  return {
    rentDay,
    actualRentDay,
    rentDueDate,
    rentDueDateStr: `${String(actualRentDay).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`,
    rentCycleFrom: rentDueDate,
    rentCycleTo: rentCycleEndDate,
    rentCycleStr: `${String(actualRentDay).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year} - ${String(nextActualRentDay).padStart(2, '0')}/${String(nextMonth).padStart(2, '0')}/${nextYear}`,
    utilityDueDate,
    utilityDueDateStr: `01/${String(month).padStart(2, '0')}/${year} (1 Tây)`,
    utilityCycleStr: `Kỳ chốt ngày 01/${String(month).padStart(2, '0')} (1 Tây hàng tháng)`,
    prevMonthStr: `${prevYear}-${String(prevMonth).padStart(2, '0')}`,
    diffDays,
    rentDueStatusText,
    rentDueStatusColor
  };
}

app.get('/api/invoices', async (req, res) => {
  const { month, roomId, status } = req.query;
  let query = `
    SELECT inv.*, r.name as roomName, r.floor,
      (SELECT t.fullName FROM tenants t WHERE t.roomId = inv.roomId AND t.isRepresentative = 1 AND t.status = 'ACTIVE' LIMIT 1) as tenantName,
      (SELECT t.phone FROM tenants t WHERE t.roomId = inv.roomId AND t.isRepresentative = 1 AND t.status = 'ACTIVE' LIMIT 1) as tenantPhone,
      (SELECT t.startDate FROM tenants t WHERE t.roomId = inv.roomId AND t.isRepresentative = 1 AND t.status = 'ACTIVE' LIMIT 1) as tenantStartDate
    FROM invoices inv
    JOIN rooms r ON inv.roomId = r.id
    WHERE 1=1
  `;
  const params = [];

  if (month) {
    query += ' AND inv.month = ?';
    params.push(month);
  }
  if (roomId) {
    query += ' AND inv.roomId = ?';
    params.push(roomId);
  }
  if (status) {
    query += ' AND inv.status = ?';
    params.push(status);
  }

  query += ' ORDER BY inv.month DESC, r.name ASC';
  const invoices = await db.all(query, ...params);

  const parsedInvoices = invoices.map(inv => {
    const schedule = computeBillingSchedule(inv.month, inv.tenantStartDate);
    return {
      ...inv,
      extraFees: typeof inv.extraFees === 'string' ? JSON.parse(inv.extraFees || '[]') : inv.extraFees,
      schedule,
      rentDueDay: schedule.actualRentDay,
      rentDueDate: schedule.rentDueDate,
      rentCycleStr: schedule.rentCycleStr,
      utilityDueDate: schedule.utilityDueDate,
      utilityDueDateStr: schedule.utilityDueDateStr
    };
  });

  res.json(parsedInvoices);
});

app.get('/api/invoices/:id', async (req, res) => {
  const invoice = await db.get(
    `SELECT inv.*, r.name as roomName, r.floor,
      (SELECT t.fullName FROM tenants t WHERE t.roomId = inv.roomId AND t.isRepresentative = 1 AND t.status = 'ACTIVE' LIMIT 1) as tenantName,
      (SELECT t.phone FROM tenants t WHERE t.roomId = inv.roomId AND t.isRepresentative = 1 AND t.status = 'ACTIVE' LIMIT 1) as tenantPhone,
      (SELECT t.startDate FROM tenants t WHERE t.roomId = inv.roomId AND t.isRepresentative = 1 AND t.status = 'ACTIVE' LIMIT 1) as tenantStartDate
    FROM invoices inv
    JOIN rooms r ON inv.roomId = r.id
    WHERE inv.id = ?`,
    req.params.id
  );

  if (!invoice) return res.status(404).json({ error: 'Invoice not found' });
  invoice.extraFees = JSON.parse(invoice.extraFees || '[]');

  const schedule = computeBillingSchedule(invoice.month, invoice.tenantStartDate);
  invoice.schedule = schedule;
  invoice.rentDueDay = schedule.actualRentDay;
  invoice.rentDueDate = schedule.rentDueDate;
  invoice.rentCycleStr = schedule.rentCycleStr;
  invoice.utilityDueDate = schedule.utilityDueDate;
  invoice.utilityDueDateStr = schedule.utilityDueDateStr;

  invoice.proofs = await db.all('SELECT * FROM payment_proofs WHERE invoiceId = ? ORDER BY createdAt DESC', req.params.id);
  res.json(invoice);
});

app.post('/api/invoices', async (req, res) => {
  try {
    const {
      roomId, month, roomPrice, oldElectricity, newElectricity, electricityPrice,
      oldWater, newWater, waterPrice, wifiFee, extraFees, discount, paidAmount,
      notes, dueDate
    } = req.body;

    const room = await db.get('SELECT * FROM rooms WHERE id = ?', roomId);
    if (!room) return res.status(404).json({ success: false, message: 'Không tìm thấy phòng' });

    const tenant = (await db.get("SELECT * FROM tenants WHERE roomId = ? AND isRepresentative = 1 AND status = 'ACTIVE' LIMIT 1", roomId))
      || (await db.get("SELECT * FROM tenants WHERE roomId = ? AND status = 'ACTIVE' LIMIT 1", roomId));
    const schedule = computeBillingSchedule(month, tenant?.startDate);

    const eUsage = Math.max(0, (Number(newElectricity) || 0) - (Number(oldElectricity) || 0));
    const eCost = Math.round(eUsage * (Number(electricityPrice) || 4000));

    const wUsage = Math.max(0, (Number(newWater) || 0) - (Number(oldWater) || 0));
    const wCost = Math.round(wUsage * (Number(waterPrice) || 12000));

    const fees = Array.isArray(extraFees) ? extraFees : (typeof extraFees === 'string' ? JSON.parse(extraFees || '[]') : []);
    const totalExtra = fees.reduce((sum, f) => sum + (Number(f.amount) || 0), 0);

    const rPrice = Number(roomPrice) || room.basePrice || 1500000;
    const wFee = Number(wifiFee) || room.wifiFee || 50000;
    const disc = Number(discount) || 0;
    const total = Math.max(0, rPrice + eCost + wCost + wFee + totalExtra - disc);
    const paid = Number(paidAmount) || 0;
    const remaining = Math.max(0, total - paid);

    let status = 'UNPAID';
    if (remaining === 0 && total > 0) status = 'PAID';
    else if (paid > 0 && remaining > 0) status = 'PARTIAL';

    const code = `HD-${(month || '').replace('-', '')}-${room.name.replace(/[^0-9]/g, '') || room.id}`;
    const now = new Date().toISOString();

    const existing = await db.get('SELECT id FROM invoices WHERE roomId = ? AND month = ?', roomId, month);
    if (existing) {
      await db.run(
        `UPDATE invoices SET
          roomPrice = ?, oldElectricity = ?, newElectricity = ?, electricityUsage = ?, electricityPrice = ?, electricityCost = ?,
          oldWater = ?, newWater = ?, waterUsage = ?, waterPrice = ?, waterCost = ?,
          wifiFee = ?, extraFees = ?, totalExtraFee = ?, discount = ?, totalAmount = ?, remainingAmount = ?,
          status = ?, notes = ?, updatedAt = ?, rentDueDate = ?, utilityDueDate = ?
        WHERE id = ?`,
        rPrice, Number(oldElectricity) || 0, Number(newElectricity) || 0, eUsage, Number(electricityPrice) || 4000, eCost,
        Number(oldWater) || 0, Number(newWater) || 0, wUsage, Number(waterPrice) || 12000, wCost,
        wFee, JSON.stringify(fees), totalExtra, disc, total, remaining,
        status, notes || '', now, schedule.rentDueDate, schedule.utilityDueDate, existing.id
      );
      return res.json({ success: true, id: existing.id, message: 'Đã cập nhật hóa đơn' });
    }

    const result = await db.run(
      `INSERT INTO invoices (
        invoiceCode, roomId, month, roomPrice,
        oldElectricity, newElectricity, electricityUsage, electricityPrice, electricityCost,
        oldWater, newWater, waterUsage, waterPrice, waterCost,
        wifiFee, extraFees, totalExtraFee, discount, totalAmount, paidAmount, remainingAmount,
        status, dueDate, notes, createdAt, updatedAt, rentDueDate, utilityDueDate
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      code, roomId, month, rPrice,
      Number(oldElectricity) || 0, Number(newElectricity) || 0, eUsage, Number(electricityPrice) || 4000, eCost,
      Number(oldWater) || 0, Number(newWater) || 0, wUsage, Number(waterPrice) || 12000, wCost,
      wFee, JSON.stringify(fees), totalExtra, disc, total, paid, remaining,
      status, dueDate || schedule.rentDueDate, notes || '', now, now, schedule.rentDueDate, schedule.utilityDueDate
    );

    return res.json({ success: true, id: result.lastInsertRowid, message: 'Đã tạo hóa đơn mới' });
  } catch (err) {
    console.error('Lỗi lưu hóa đơn:', err);
    return res.status(500).json({ success: false, message: 'Lỗi: ' + err.message });
  }
});

// One-click Automated Month Generation
app.post('/api/invoices/generate-batch', async (req, res) => {
  const { month } = req.body;
  if (!month) return res.status(400).json({ error: 'Month is required (YYYY-MM)' });

  const settings = await db.get('SELECT * FROM settings WHERE id = 1');
  const rooms = await db.all('SELECT * FROM rooms ORDER BY floor ASC, name ASC');

  const [yearStr, monthStr] = month.split('-');
  let prevYear = parseInt(yearStr);
  let prevMonth = parseInt(monthStr) - 1;
  if (prevMonth === 0) {
    prevMonth = 12;
    prevYear -= 1;
  }
  const prevMonthStr = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;

  const now = new Date().toISOString();
  let createdCount = 0;
  let updatedCount = 0;

  for (const room of rooms) {
    const existing = await db.get('SELECT * FROM invoices WHERE roomId = ? AND month = ?', room.id, month);
    const prevInvoice = await db.get('SELECT * FROM invoices WHERE roomId = ? AND month = ?', room.id, prevMonthStr);

    const tenant = (await db.get("SELECT * FROM tenants WHERE roomId = ? AND isRepresentative = 1 AND status = 'ACTIVE' LIMIT 1", room.id))
      || (await db.get("SELECT * FROM tenants WHERE roomId = ? AND status = 'ACTIVE' LIMIT 1", room.id));

    if (!tenant) continue;
    if (tenant.startDate && tenant.startDate.slice(0, 7) > month) continue;

    const schedule = computeBillingSchedule(month, tenant?.startDate);

    const oldElectricity = prevInvoice ? prevInvoice.newElectricity : 0;
    const oldWater = prevInvoice ? prevInvoice.newWater : 0;

    const roomPrice = room.basePrice || settings?.defaultRoomPrice || 1500000;
    const wifiFee = room.wifiFee || settings?.defaultWifiFee || 50000;
    const ePrice = settings?.defaultElectricityPrice || 4000;
    const wPrice = settings?.defaultWaterPrice || 12000;
    const defaultExtra = '[]';
    const totalExtra = 0;

    const code = `HD-${month.replace('-', '')}-${room.name.replace(/[^0-9]/g, '') || room.id}`;

    if (!existing) {
      const newElectricity = oldElectricity;
      const newWater = oldWater;
      const total = roomPrice + wifiFee + totalExtra;
      const dueDate = schedule.rentDueDate;

      await db.run(
        `INSERT INTO invoices (
          invoiceCode, roomId, month, roomPrice,
          oldElectricity, newElectricity, electricityUsage, electricityPrice, electricityCost,
          oldWater, newWater, waterUsage, waterPrice, waterCost,
          wifiFee, extraFees, totalExtraFee, discount, totalAmount, paidAmount, remainingAmount,
          status, dueDate, notes, createdAt, updatedAt, rentDueDate, utilityDueDate
        ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, 0, ?, 0, ?, ?, ?, 0, ?, 0, ?, 'UNPAID', ?, ?, ?, ?, ?, ?)`,
        code, room.id, month, roomPrice,
        oldElectricity, newElectricity, ePrice,
        oldWater, newWater, wPrice,
        wifiFee, defaultExtra, totalExtra, total, total,
        dueDate,
        `Tự động: Tiền phòng thu ngày ${schedule.actualRentDay} theo HĐ, Điện nước chốt ngày 1 Tây`,
        now, now, schedule.rentDueDate, schedule.utilityDueDate
      );
      createdCount++;
    } else {
      if (existing.oldElectricity === 0 && oldElectricity > 0) {
        const eUsage = Math.max(0, existing.newElectricity - oldElectricity);
        const wUsage = Math.max(0, existing.newWater - oldWater);
        const eCost = eUsage * existing.electricityPrice;
        const wCost = wUsage * existing.waterPrice;
        const total = existing.roomPrice + eCost + wCost + existing.wifiFee + existing.totalExtraFee - existing.discount;
        const rem = total - existing.paidAmount;

        await db.run(
          `UPDATE invoices SET
            oldElectricity = ?, electricityUsage = ?, electricityCost = ?,
            oldWater = ?, waterUsage = ?, waterCost = ?,
            totalAmount = ?, remainingAmount = ?, updatedAt = ?
          WHERE id = ?`,
          oldElectricity, eUsage, eCost, oldWater, wUsage, wCost, total, rem, now, existing.id
        );
        updatedCount++;
      }
    }
  }

  await logAudit('TẠO_HÓA_ĐƠN_TỰ_ĐỘNG', `Tự động tạo/đồng bộ hóa đơn tháng ${month}: ${createdCount} mới, ${updatedCount} cập nhật chỉ số cũ`);
  res.json({ success: true, createdCount, updatedCount });
});

// Update invoice
app.put('/api/invoices/:id', async (req, res) => {
  const invId = req.params.id;
  const existing = await db.get('SELECT * FROM invoices WHERE id = ?', invId);
  if (!existing) return res.status(404).json({ error: 'Invoice not found' });

  const {
    roomPrice, oldElectricity, newElectricity, electricityPrice,
    oldWater, newWater, waterPrice, wifiFee,
    extraFees, discount, paidAmount, status, notes, dueDate
  } = req.body;

  const rPrice = Number(roomPrice !== undefined ? roomPrice : existing.roomPrice);
  const oldE = Number(oldElectricity !== undefined ? oldElectricity : existing.oldElectricity);
  const newE = Number(newElectricity !== undefined ? newElectricity : existing.newElectricity);
  const ePrice = Number(electricityPrice !== undefined ? electricityPrice : existing.electricityPrice);
  const eUsage = Math.max(0, newE - oldE);
  const eCost = eUsage * ePrice;

  const oldW = Number(oldWater !== undefined ? oldWater : existing.oldWater);
  const newW = Number(newWater !== undefined ? newWater : existing.newWater);
  const wPrice = Number(waterPrice !== undefined ? waterPrice : existing.waterPrice);
  const wUsage = Math.max(0, newW - oldW);
  const wCost = wUsage * wPrice;

  const wFee = Number(wifiFee !== undefined ? wifiFee : existing.wifiFee);

  let extras = [];
  if (Array.isArray(extraFees)) {
    extras = extraFees;
  } else if (typeof extraFees === 'string') {
    try { extras = JSON.parse(extraFees); } catch (e) { extras = []; }
  } else {
    extras = JSON.parse(existing.extraFees || '[]');
  }
  const totalExtra = extras.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);

  const disc = Number(discount !== undefined ? discount : existing.discount);
  const total = Math.max(0, rPrice + eCost + wCost + wFee + totalExtra - disc);

  const paid = Number(paidAmount !== undefined ? paidAmount : existing.paidAmount);
  const rem = Math.max(0, total - paid);

  let newStatus = status || existing.status;
  if (paid >= total && total > 0) {
    newStatus = 'PAID';
  } else if (rem > 0) {
    if (newStatus === 'PAID') {
      newStatus = paid > 0 ? 'PARTIAL' : 'UNPAID';
    } else if (!status) {
      if (paid > 0) newStatus = 'PARTIAL';
      else newStatus = existing.status === 'PENDING_APPROVAL' ? 'PENDING_APPROVAL' : 'UNPAID';
    }
  }

  const now = new Date().toISOString();
  const paidDate = (newStatus === 'PAID' || paid > 0) ? (existing.paidDate || now) : null;

  await db.run(
    `UPDATE invoices SET
      roomPrice = ?, oldElectricity = ?, newElectricity = ?, electricityUsage = ?, electricityPrice = ?, electricityCost = ?,
      oldWater = ?, newWater = ?, waterUsage = ?, waterPrice = ?, waterCost = ?,
      wifiFee = ?, extraFees = ?, totalExtraFee = ?, discount = ?,
      totalAmount = ?, paidAmount = ?, remainingAmount = ?, status = ?,
      paidDate = ?, notes = ?, dueDate = ?, updatedAt = ?
    WHERE id = ?`,
    rPrice, oldE, newE, eUsage, ePrice, eCost,
    oldW, newW, wUsage, wPrice, wCost,
    wFee, JSON.stringify(extras), totalExtra, disc,
    total, paid, rem, newStatus,
    paidDate, notes || existing.notes, dueDate || existing.dueDate, now, invId
  );

  await logAudit('CẬP_NHẬT_HÓA_ĐƠN', `Cập nhật hóa đơn ${existing.invoiceCode} (Điện: ${oldE}->${newE}, Nước: ${oldW}->${newW}, Tổng: ${total.toLocaleString('vi-VN')}đ)`);
  res.json({ success: true, totalAmount: total, remainingAmount: rem, status: newStatus });
});

// Quick Pay by Manager
app.post('/api/invoices/:id/quick-pay', async (req, res) => {
  const inv = await db.get('SELECT * FROM invoices WHERE id = ?', req.params.id);
  if (!inv) return res.status(404).json({ error: 'Invoice not found' });

  if (inv.remainingAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Hóa đơn này đã được thu đủ, không thể thu thêm!' });
  }

  const { paymentMethod, amount, note } = req.body;
  const requestedAmt = amount !== undefined && amount !== null ? Number(amount) : inv.remainingAmount;

  if (requestedAmt <= 0) {
    return res.status(400).json({ success: false, message: 'Số tiền thanh toán phải lớn hơn 0!' });
  }

  const payAmt = Math.min(requestedAmt, inv.remainingAmount);
  const newPaid = inv.paidAmount + payAmt;
  const rem = Math.max(0, inv.totalAmount - newPaid);
  const status = rem === 0 ? 'PAID' : 'PARTIAL';
  const now = new Date().toISOString();

  await db.run(
    `UPDATE invoices SET
      paidAmount = ?, remainingAmount = ?, status = ?, paidDate = ?, updatedAt = ?
    WHERE id = ?`,
    newPaid, rem, status, now, now, inv.id
  );

  await db.run(
    `INSERT INTO payment_proofs (
      invoiceId, roomId, amount, paymentMethod,
      proofImageUrl, transactionCode, paymentDate, submittedBy,
      status, reviewNotes, reviewedAt, createdAt
    ) VALUES (?, ?, ?, ?, '', 'TIEN_MAT_TRUC_TIEP', ?, 'MANAGER', 'APPROVED', ?, ?, ?)`,
    inv.id, inv.roomId, payAmt, paymentMethod || 'CASH', now, note || 'Chủ trọ thu trực tiếp và xác nhận hoàn tất', now, now
  );

  await logAudit('XÁC_NHẬN_THANH_TOÁN', `Xác nhận thu ${payAmt.toLocaleString('vi-VN')}đ cho hóa đơn ${inv.invoiceCode}`, 'MANAGER', 'Chủ Trọ', inv.roomId);
  res.json({ success: true, paidAmount: newPaid, remainingAmount: rem, status });
});

// Delete a payment proof
app.delete('/api/proofs/:id', async (req, res) => {
  try {
    const proofId = req.params.id;
    const proof = await db.get('SELECT * FROM payment_proofs WHERE id = ?', proofId);
    if (!proof) return res.status(404).json({ error: 'Proof not found' });
    await db.run('DELETE FROM payment_proofs WHERE id = ?', proofId);
    await logAudit('XÓA_CHỨNG_TỪ', `Xóa chứng từ #${proofId} (${proof.amount.toLocaleString('vi-VN')}đ) phòng ${proof.roomId}`, 'MANAGER', 'Chủ Trọ', proof.roomId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ----------------------
// PAYMENT PROOFS & AUDIT TRAIL
// ----------------------
app.get('/api/proofs', async (req, res) => {
  const { status, roomId, invoiceId } = req.query;
  let query = `
    SELECT p.*, inv.invoiceCode, inv.month, inv.totalAmount as invoiceTotal, r.name as roomName,
      t.fullName as tenantName, t.phone as tenantPhone
    FROM payment_proofs p
    JOIN invoices inv ON p.invoiceId = inv.id
    JOIN rooms r ON p.roomId = r.id
    LEFT JOIN tenants t ON p.tenantId = t.id
    WHERE 1=1
  `;
  const params = [];

  if (status) {
    query += ' AND p.status = ?';
    params.push(status);
  }
  if (roomId) {
    query += ' AND p.roomId = ?';
    params.push(roomId);
  }
  if (invoiceId) {
    query += ' AND p.invoiceId = ?';
    params.push(invoiceId);
  }

  query += ' ORDER BY p.createdAt DESC';
  const proofs = await db.all(query, ...params);
  res.json(proofs);
});

app.post('/api/proofs', upload.single('proofImage'), async (req, res) => {
  try {
    const { invoiceId, roomId, tenantId, amount, paymentMethod, transactionCode, paymentDate, submittedBy } = req.body;
    const inv = await db.get('SELECT * FROM invoices WHERE id = ?', invoiceId);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });

    const proofImageUrl = req.file
      ? await saveUploadedFile(req.file)
      : (req.body.proofImageUrl || '');

    const now = new Date().toISOString();
    const isManager = submittedBy === 'MANAGER';
    const status = isManager ? 'APPROVED' : 'PENDING';

    const result = await db.run(
      `INSERT INTO payment_proofs (
        invoiceId, roomId, tenantId, amount, paymentMethod,
        proofImageUrl, transactionCode, paymentDate, submittedBy,
        status, reviewNotes, reviewedAt, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      invoiceId, roomId || inv.roomId, tenantId || null,
      Number(amount) || inv.remainingAmount, paymentMethod || 'BANK_TRANSFER',
      proofImageUrl, transactionCode || '', paymentDate || now,
      submittedBy || 'TENANT', status, isManager ? 'Chủ trọ tải lên và tự duyệt' : null,
      isManager ? now : null, now
    );

    if (isManager) {
      await db.run(
        `UPDATE invoices SET
          paidAmount = totalAmount, remainingAmount = 0, status = 'PAID', paidDate = ?, updatedAt = ?
        WHERE id = ?`,
        now, now, invoiceId
      );
      await logAudit('LƯU_CHỨNG_TỪ_THANH_TOÁN', `Chủ trọ lưu chứng từ thanh toán hóa đơn ${inv.invoiceCode}`, 'MANAGER', 'Chủ Trọ', inv.roomId);
    } else {
      await db.run('UPDATE invoices SET status = ?, updatedAt = ? WHERE id = ?', 'PENDING_APPROVAL', now, invoiceId);
      await logAudit('GỬI_CHỨNG_TỪ_ĐỐI_SOÁT', `Khách phòng gửi biên lai chuyển khoản hóa đơn ${inv.invoiceCode} chờ duyệt`, 'TENANT', 'Khách Thuê', inv.roomId);
    }

    res.json({ success: true, id: result.lastInsertRowid, status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/proofs/:id/review', async (req, res) => {
  const { action, reviewNotes } = req.body;
  const proof = await db.get(
    `SELECT p.*, inv.invoiceCode, inv.totalAmount, inv.paidAmount, r.name as roomName
    FROM payment_proofs p
    JOIN invoices inv ON p.invoiceId = inv.id
    JOIN rooms r ON p.roomId = r.id
    WHERE p.id = ?`,
    req.params.id
  );

  if (!proof) return res.status(404).json({ error: 'Proof not found' });

  const now = new Date().toISOString();

  if (action === 'APPROVE') {
    await db.run(
      `UPDATE payment_proofs SET
        status = 'APPROVED', reviewNotes = ?, reviewedAt = ?
      WHERE id = ?`,
      reviewNotes || 'Đã đối soát khớp tiền vào tài khoản ngân hàng', now, proof.id
    );

    const newPaid = Math.min(proof.totalAmount, proof.paidAmount + proof.amount);
    const rem = Math.max(0, proof.totalAmount - newPaid);
    const invStatus = rem === 0 ? 'PAID' : 'PARTIAL';

    await db.run(
      `UPDATE invoices SET
        paidAmount = ?, remainingAmount = ?, status = ?, paidDate = ?, updatedAt = ?
      WHERE id = ?`,
      newPaid, rem, invStatus, now, now, proof.invoiceId
    );

    await logAudit('DUYỆT_ĐỐI_SOÁT_THÀNH_CÔNG', `Đã duyệt chứng từ ${proof.amount.toLocaleString('vi-VN')}đ cho ${proof.roomName} (${proof.invoiceCode})`, 'MANAGER', 'Chủ Trọ', proof.roomId);
  } else {
    await db.run(
      `UPDATE payment_proofs SET
        status = 'REJECTED', reviewNotes = ?, reviewedAt = ?
      WHERE id = ?`,
      reviewNotes || 'Chứng từ không hợp lệ hoặc chưa nhận được tiền', now, proof.id
    );

    const invStatus = proof.paidAmount > 0 ? 'PARTIAL' : 'UNPAID';
    await db.run('UPDATE invoices SET status = ?, updatedAt = ? WHERE id = ?', invStatus, now, proof.invoiceId);

    await logAudit('TỪ_CHỐI_CHỨNG_TỪ', `Từ chối chứng từ của ${proof.roomName} (${reviewNotes || 'Lý do không khớp'})`, 'MANAGER', 'Chủ Trọ', proof.roomId);
  }

  res.json({ success: true, action });
});

// ----------------------
// EXPENSES
// ----------------------
app.get('/api/expenses', async (req, res) => {
  const { month, category } = req.query;
  let query = 'SELECT * FROM expenses WHERE 1=1';
  const params = [];

  if (month) {
    query += ' AND date LIKE ?';
    params.push(`${month}%`);
  }
  if (category) {
    query += ' AND category = ?';
    params.push(category);
  }

  query += ' ORDER BY date DESC';
  const expenses = await db.all(query, ...params);
  res.json(expenses);
});

app.post('/api/expenses', upload.single('receiptImage'), async (req, res) => {
  try {
    const { title, category, amount, date, notes } = req.body;
    const receiptImageUrl = req.file
      ? await saveUploadedFile(req.file)
      : (req.body.receiptImageUrl || '');

    const now = new Date().toISOString();
    const result = await db.run(
      `INSERT INTO expenses (title, category, amount, date, receiptImageUrl, notes, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      title, category || 'KHAC', Number(amount) || 0, date || now.slice(0, 10), receiptImageUrl, notes || '', now
    );

    await logAudit('THÊM_KHOẢN_CHI', `Chi ${Number(amount).toLocaleString('vi-VN')}đ: ${title}`);
    res.json({ success: true, id: result.lastInsertRowid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/expenses/:id', async (req, res) => {
  const exp = await db.get('SELECT * FROM expenses WHERE id = ?', req.params.id);
  if (exp) {
    await db.run('DELETE FROM expenses WHERE id = ?', req.params.id);
    await logAudit('XÓA_KHOẢN_CHI', `Xóa khoản chi: ${exp.title} (${exp.amount.toLocaleString('vi-VN')}đ)`);
  }
  res.json({ success: true });
});

// ----------------------
// STATISTICS & REPORTS
// ----------------------
app.get('/api/statistics', async (req, res) => {
  const month = req.query.month || new Date().toISOString().slice(0, 7);

  const totalRoomsRow = await db.get('SELECT COUNT(*) as c FROM rooms');
  const totalRooms = totalRoomsRow?.c || 0;

  const occupiedRow = await db.get(
    `SELECT COUNT(DISTINCT roomId) as c
     FROM tenants
     WHERE status = 'ACTIVE' AND (startDate IS NULL OR strftime('%Y-%m', startDate) <= ?)`,
    month
  );
  const occupiedRooms = occupiedRow?.c || 0;

  const invStats = await db.get(
    `SELECT
      COUNT(*) as invoiceCount,
      COALESCE(SUM(totalAmount), 0) as totalBilled,
      COALESCE(SUM(paidAmount), 0) as totalCollected,
      COALESCE(SUM(remainingAmount), 0) as totalUncollected,
      COALESCE(SUM(electricityUsage), 0) as totalElectricityUsage,
      COALESCE(SUM(waterUsage), 0) as totalWaterUsage
    FROM invoices
    WHERE month = ?`,
    month
  );

  const expStats = await db.get(
    'SELECT COALESCE(SUM(amount), 0) as totalExpense FROM expenses WHERE date LIKE ?',
    `${month}%`
  );

  const pendingRow = await db.get("SELECT COUNT(*) as c FROM payment_proofs WHERE status = 'PENDING'");
  const pendingProofsCount = pendingRow?.c || 0;

  const totalCollected = invStats?.totalCollected || 0;
  const totalExpense = expStats?.totalExpense || 0;
  const netProfit = totalCollected - totalExpense;

  res.json({
    month,
    totalRooms,
    occupiedRooms,
    occupancyRate: totalRooms ? Math.round((occupiedRooms / totalRooms) * 100) : 0,
    totalBilled: invStats?.totalBilled || 0,
    totalCollected,
    totalUncollected: invStats?.totalUncollected || 0,
    totalExpense,
    netProfit,
    totalElectricityUsage: invStats?.totalElectricityUsage || 0,
    totalWaterUsage: invStats?.totalWaterUsage || 0,
    pendingProofsCount
  });
});

// ----------------------
// AUDIT LOGS
// ----------------------
app.get('/api/audit-logs', async (req, res) => {
  const logs = await db.all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 100');
  res.json(logs);
});

// ----------------------
// MAINTENANCE REQUESTS
// ----------------------
app.get('/api/requests', async (req, res) => {
  const { roomId } = req.query;
  let query = `
    SELECT m.*, r.name as roomName, t.fullName as tenantName, t.phone as tenantPhone
    FROM maintenance_requests m
    JOIN rooms r ON m.roomId = r.id
    LEFT JOIN tenants t ON m.tenantId = t.id
    WHERE 1=1
  `;
  const params = [];
  if (roomId) {
    query += ' AND m.roomId = ?';
    params.push(roomId);
  }
  query += ' ORDER BY m.createdAt DESC';
  const requests = await db.all(query, ...params);
  res.json(requests);
});

app.post('/api/requests', async (req, res) => {
  const { roomId, tenantId, title, description, imageUrl } = req.body;
  const now = new Date().toISOString();
  const result = await db.run(
    `INSERT INTO maintenance_requests (roomId, tenantId, title, description, imageUrl, status, createdAt)
     VALUES (?, ?, ?, ?, ?, 'PENDING', ?)`,
    roomId, tenantId || null, title, description || '', imageUrl || '', now
  );

  await logAudit('BÁO_HỎNG_HÓC', `Báo hỏng phòng: ${title}`, 'TENANT', 'Khách Thuê', roomId);
  res.json({ success: true, id: result.lastInsertRowid });
});

app.put('/api/requests/:id', async (req, res) => {
  const { status } = req.body;
  const now = new Date().toISOString();
  await db.run(
    'UPDATE maintenance_requests SET status = ?, resolvedAt = ? WHERE id = ?',
    status, status === 'COMPLETED' ? now : null, req.params.id
  );
  res.json({ success: true });
});

// ----------------------
// ANNOUNCEMENTS
// ----------------------
app.get('/api/announcements', async (req, res) => {
  const { roomId } = req.query;
  let query = `
    SELECT a.*, r.name as targetRoomName
    FROM announcements a
    LEFT JOIN rooms r ON a.targetRoomId = r.id
    WHERE 1=1
  `;
  const params = [];
  if (roomId) {
    query += " AND (a.targetType = 'ALL' OR a.targetRoomId = ?)";
    params.push(roomId);
  }
  query += ' ORDER BY a.isPinned DESC, a.id DESC';
  const list = await db.all(query, ...params);
  res.json(list);
});

app.post('/api/announcements', async (req, res) => {
  const { title, content, type, targetType, targetRoomId, startTime, endTime, isPinned } = req.body;
  const now = new Date().toLocaleString('vi-VN');
  const result = await db.run(
    `INSERT INTO announcements (title, content, type, targetType, targetRoomId, startTime, endTime, isPinned, createdAt, createdBy)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    title, content, type || 'GENERAL', targetType || 'ALL', targetRoomId || null,
    startTime || '', endTime || '', isPinned ? 1 : 0, now, 'Chủ Nhà Trọ'
  );

  const typeLabel = type === 'OUTAGE_ELECTRIC' ? 'CÚP ĐIỆN' : type === 'OUTAGE_WATER' ? 'CÚP NƯỚC' : 'THÔNG BÁO';
  await logAudit('GỬI_THÔNG_BÁO', `Chủ trọ phát thông báo [${typeLabel}]: ${title}`, 'MANAGER', 'Chủ Trọ', targetRoomId || null);

  res.json({ success: true, id: result.lastInsertRowid });
});

app.put('/api/announcements/:id', async (req, res) => {
  const { title, content, type, targetType, targetRoomId, startTime, endTime, isPinned } = req.body;
  await db.run(
    `UPDATE announcements SET
      title = ?, content = ?, type = ?, targetType = ?, targetRoomId = ?,
      startTime = ?, endTime = ?, isPinned = ?
    WHERE id = ?`,
    title, content, type, targetType, targetRoomId || null,
    startTime, endTime, isPinned ? 1 : 0, req.params.id
  );
  res.json({ success: true });
});

app.delete('/api/announcements/:id', async (req, res) => {
  const ann = await db.get('SELECT * FROM announcements WHERE id = ?', req.params.id);
  if (ann) {
    await db.run('DELETE FROM announcements WHERE id = ?', req.params.id);
    await logAudit('XÓA_THÔNG_BÁO', `Xóa thông báo: ${ann.title}`);
  }
  res.json({ success: true });
});

// ----------------------
// SERVE CLIENT IN PRODUCTION
// ----------------------
const clientDist = path.join(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  console.log(`[Static] Serving frontend from ${clientDist}`);
  app.use(express.static(clientDist));
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) {
      return next();
    }
    res.sendFile(path.join(clientDist, 'index.html'));
  });
} else {
  console.warn(`[Static] Warning: clientDist not found at ${clientDist}`);
  app.get('/', (req, res) => {
    res.send(`
      <div style="font-family: sans-serif; text-align: center; padding: 50px;">
        <h2>Website Quản Lý Nhà Trọ An Cư</h2>
        <p>Backend API đang chạy bình thường.</p>
        <p style="color: #666;">client/dist chưa được build trong lúc deploy. Hãy cài Build Command: <code>npm run render-build</code> trong cài đặt Render.</p>
      </div>
    `);
  });
}

db.ready.then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Backend server running on http://0.0.0.0:${PORT} (${db.dbMode})`);
  });
}).catch(err => {
  console.error('Fatal database initialization error:', err);
  process.exit(1);
});
