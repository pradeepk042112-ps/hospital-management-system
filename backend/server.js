const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const { randomBytes, randomInt, scrypt: scryptCallback, createHash, timingSafeEqual } = require('crypto');
const { promisify } = require('util');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3001;
const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'carepoint_session';
const PATIENT_SESSION_COOKIE = 'carepoint_patient_session';
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;

app.use(cors({
  origin(origin, callback) {
    // Allows localhost, local LAN phones, and public tunnel URLs
    callback(null, true);
  },
  credentials: true
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '..', 'frontend'), { index: false }));

// Detect cloud-managed databases (e.g. TiDB Cloud, Aiven, ClearDB, or DB_SSL flag)
const isCloudDatabase = process.env.DB_SSL === 'true' ||
  Boolean(process.env.DB_HOST && (
    process.env.DB_HOST.includes('tidbcloud.com') ||
    process.env.DB_HOST.includes('aivencloud.com') ||
    process.env.DB_HOST.includes('cleardb.net') ||
    Number(process.env.DB_PORT) === 4000
  ));

// MySQL connection pool
const db = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'hospital_management',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  connectTimeout: 10000,
  ssl: isCloudDatabase ? { rejectUnauthorized: false } : undefined
});

let databaseReady;
let appointmentsTableReady;
let dashboardTablesReady;
let patientsTableReady;
let authTablesReady;

async function ensureDatabaseExists() {
  if (!databaseReady) {
    databaseReady = (async () => {
      try {
        const tempConnection = await mysql.createConnection({
          host: process.env.DB_HOST || '127.0.0.1',
          port: Number(process.env.DB_PORT) || 3306,
          user: process.env.DB_USER || 'root',
          password: process.env.DB_PASSWORD || '',
          connectTimeout: 10000,
          ssl: isCloudDatabase ? { rejectUnauthorized: false } : undefined
        });
        const dbName = process.env.DB_NAME || 'hospital_management';
        await tempConnection.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`).catch(() => {});
        await tempConnection.end().catch(() => {});
      } catch (err) {
        // In cloud managed databases, connection without database or CREATE DATABASE might be restricted; continue to let pool connect
        console.warn('ensureDatabaseExists skipped or cloud database in use:', err.message);
      }
    })().catch((err) => {
      databaseReady = null;
      throw err;
    });
  }
  await databaseReady;
}

async function ensureAuthTables() {
  await ensureDatabaseExists();
  if (!authTablesReady) {
    authTablesReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS hospitals (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(150) NOT NULL,
          hospital_type ENUM('government', 'private') NOT NULL DEFAULT 'private',
          address VARCHAR(255) NULL,
          city VARCHAR(100) NULL,
          state VARCHAR(100) NULL,
          phone VARCHAR(20) NULL,
          active TINYINT(1) NOT NULL DEFAULT 1,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_hospital_name (name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [hospitalTypeColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'hospital_type'");
      if (!hospitalTypeColumns.length) {
        await db.query("ALTER TABLE hospitals ADD COLUMN hospital_type ENUM('government', 'private') NOT NULL DEFAULT 'private' AFTER name");
      }
      const [staffPinColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'staff_pin_hash'");
      if (!staffPinColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN staff_pin_hash VARCHAR(255) NULL AFTER phone');
      }
      const [pinUpdatedColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'pin_updated_at'");
      if (!pinUpdatedColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN pin_updated_at TIMESTAMP NULL AFTER staff_pin_hash');
      }
      const [facilitiesColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'facilities_text'");
      if (!facilitiesColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN facilities_text TEXT NULL AFTER phone');
      }
      const [bedsColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'total_beds'");
      if (!bedsColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN total_beds INT UNSIGNED NULL AFTER facilities_text');
      }
      const [icuBedsColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'icu_beds'");
      if (!icuBedsColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN icu_beds INT UNSIGNED NULL AFTER total_beds');
      }
      const [accredColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'accreditation'");
      if (!accredColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN accreditation VARCHAR(120) NULL AFTER icu_beds');
      }
      const [aboutColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'about'");
      if (!aboutColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN about TEXT NULL AFTER accreditation');
      }
      await db.query(
        'INSERT IGNORE INTO hospitals (id, name, hospital_type, address, city, state, phone) VALUES (1, ?, ?, ?, ?, ?, ?)',
        ['Metro Multi-Specialty Hospital', 'private', 'Sector 18, Link Road', 'Noida', 'Uttar Pradesh', '0120-4102200']
      );
      await db.query(
        "UPDATE hospitals SET name = 'Metro Multi-Specialty Hospital' WHERE id = 1 AND name = 'CarePoint Hospital'"
      );
      await db.query(
        'UPDATE hospitals SET address = ?, city = ?, state = ?, phone = ? WHERE id = 1 AND city IS NULL',
        ['Sector 18, Link Road', 'Noida', 'Uttar Pradesh', '0120-4102200']
      );
      const seededHospitals = [
        ["KGMU (King George's Medical University), Lucknow", 'government', 'Shah Mina Road, Chowk', 'Lucknow', 'Uttar Pradesh', '0522-2257540'],
        ['BHU (Sir Sunderlal Hospital, IMS-BHU), Varanasi', 'government', 'Banaras Hindu University Campus, Lanka', 'Varanasi', 'Uttar Pradesh', '0542-2307500'],
        ['District Government Hospital', 'government', 'Civil Lines, Station Road', 'Lucknow', 'Uttar Pradesh', '0522-2234100'],
        ['State Medical College & Hospital', 'government', 'Medical Campus Marg', 'Kanpur', 'Uttar Pradesh', '0512-2535400'],
        ['City Civil Government Hospital', 'government', 'Cantt Road, Sigra', 'Varanasi', 'Uttar Pradesh', '0542-2501122'],
        ['Community Health Centre (CHC) Sector 4', 'government', 'Block C, Main Market', 'Ghaziabad', 'Uttar Pradesh', '0120-2450108']
      ];
      for (const h of seededHospitals) {
        await db.execute(
          'INSERT IGNORE INTO hospitals (name, hospital_type, address, city, state, phone) VALUES (?, ?, ?, ?, ?, ?)',
          h
        );
      }
      const defaultFacilityProfiles = [
        ['Metro Multi-Specialty Hospital', '24x7 Emergency, ICU & Ventilator, CT Scan & MRI, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Ayushman Bharat / Cashless', 180, 28, 'NABH Accredited Multi-Specialty', 'Private multi-specialty center with modular OTs, cashless insurance desk, and rapid emergency triage.'],
        ["KGMU (King George's Medical University), Lucknow", '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Dialysis Unit, Ayushman Bharat / Cashless', 4000, 250, 'Govt Medical University & Trauma Centre', 'Premier state medical university hospital with super-specialty trauma care, 24x7 blood bank, and subsidized ₹20 OPD.'],
        ['BHU (Sir Sunderlal Hospital, IMS-BHU), Varanasi', '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Dialysis Unit, Ayushman Bharat / Cashless', 1500, 120, 'Central University Referral Hospital', 'Purvanchal tertiary care referral hospital under IMS-BHU offering subsidized specialist OPDs and ICU care.'],
        ['District Government Hospital', '24x7 Emergency, ICU & Ventilator, Blood Bank, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Ayushman Bharat / Cashless', 300, 24, 'District Referral Hospital', 'Government district hospital with free emergency trauma care, blood bank, and maternal-child services.'],
        ['State Medical College & Hospital', '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, Ambulance Service, Ayushman Bharat / Cashless', 850, 65, 'State Teaching Hospital', 'State teaching hospital equipped with CT/MRI diagnostics, surgical theatres, and critical care units.'],
        ['City Civil Government Hospital', '24x7 Emergency, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Ayushman Bharat / Cashless', 200, 14, 'Urban Civil Hospital', 'City civil general hospital providing accessible outpatient clinics, minor OT, and basic diagnostics.'],
        ['Community Health Centre (CHC) Sector 4', '24x7 Emergency, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Ayushman Bharat / Cashless', 50, 4, 'Community Health Centre', 'Primary and community health center for general medicine, vaccinations, maternal care, and urgent referrals.']
      ];
      for (const [hName, fac, beds, icu, accred, aboutText] of defaultFacilityProfiles) {
        await db.execute(
          'UPDATE hospitals SET facilities_text = ?, total_beds = COALESCE(total_beds, ?), icu_beds = COALESCE(icu_beds, ?), accreditation = COALESCE(accreditation, ?), about = COALESCE(about, ?) WHERE name = ? AND facilities_text IS NULL',
          [fac, beds, icu, accred, aboutText, hName]
        );
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS admins (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(100) NOT NULL,
          email VARCHAR(150) NOT NULL,
          mobile_phone VARCHAR(20) NULL,
          role VARCHAR(80) NOT NULL DEFAULT 'Administrator',
          password_hash VARCHAR(255) NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_admin_email (email),
          UNIQUE KEY unique_admin_mobile_phone (mobile_phone)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [hospitalColumns] = await db.query("SHOW COLUMNS FROM admins LIKE 'hospital_id'");
      if (!hospitalColumns.length) {
        await db.query('ALTER TABLE admins ADD COLUMN hospital_id BIGINT UNSIGNED NULL AFTER mobile_phone');
        await db.query('ALTER TABLE admins ADD KEY idx_admins_hospital (hospital_id)');
      }
      await db.query('UPDATE admins SET hospital_id = 1 WHERE hospital_id IS NULL');
      const [founderColumns] = await db.query("SHOW COLUMNS FROM admins LIKE 'is_founder'");
      if (!founderColumns.length) {
        await db.query('ALTER TABLE admins ADD COLUMN is_founder TINYINT(1) NOT NULL DEFAULT 0 AFTER role');
      }
      const [statusColumns] = await db.query("SHOW COLUMNS FROM admins LIKE 'status'");
      if (!statusColumns.length) {
        await db.query("ALTER TABLE admins ADD COLUMN status ENUM('active', 'revoked') NOT NULL DEFAULT 'active' AFTER is_founder");
      }
      const [revokedAtColumns] = await db.query("SHOW COLUMNS FROM admins LIKE 'revoked_at'");
      if (!revokedAtColumns.length) {
        await db.query('ALTER TABLE admins ADD COLUMN revoked_at TIMESTAMP NULL AFTER status');
      }
      const [revokedByColumns] = await db.query("SHOW COLUMNS FROM admins LIKE 'revoked_by'");
      if (!revokedByColumns.length) {
        await db.query('ALTER TABLE admins ADD COLUMN revoked_by BIGINT UNSIGNED NULL AFTER revoked_at');
      }
      await db.query(`
        UPDATE admins
        INNER JOIN (
          SELECT hospital_id, MIN(id) AS founder_id
          FROM admins
          WHERE hospital_id IS NOT NULL
          GROUP BY hospital_id
        ) AS earliest ON earliest.founder_id = admins.id
        LEFT JOIN (
          SELECT DISTINCT hospital_id
          FROM admins
          WHERE is_founder = 1
        ) AS existing_founders ON existing_founders.hospital_id = earliest.hospital_id
        SET admins.is_founder = 1, admins.role = 'Founder', admins.status = 'active'
        WHERE existing_founders.hospital_id IS NULL
      `);
      const [phoneColumns] = await db.query("SHOW COLUMNS FROM admins LIKE 'mobile_phone'");
      if (!phoneColumns.length) await db.query('ALTER TABLE admins ADD COLUMN mobile_phone VARCHAR(20) NULL AFTER email');
      const [phoneIndexes] = await db.query("SHOW INDEX FROM admins WHERE Key_name = 'unique_admin_mobile_phone'");
      if (!phoneIndexes.length) await db.query('ALTER TABLE admins ADD UNIQUE KEY unique_admin_mobile_phone (mobile_phone)');
      await db.query(`
        CREATE TABLE IF NOT EXISTS admin_sessions (
          token_hash CHAR(64) NOT NULL,
          admin_id BIGINT UNSIGNED NOT NULL,
          expires_at DATETIME NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (token_hash),
          KEY idx_admin_sessions_expiry (expires_at),
          CONSTRAINT fk_admin_sessions_admin FOREIGN KEY (admin_id) REFERENCES admins(id)
            ON UPDATE CASCADE ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS admin_login_challenges (
          challenge_hash CHAR(64) NOT NULL,
          admin_id BIGINT UNSIGNED NOT NULL,
          expires_at DATETIME NOT NULL,
          attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
          demo_mode TINYINT(1) NOT NULL DEFAULT 0,
          otp_hash CHAR(64) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (challenge_hash),
          UNIQUE KEY unique_admin_login_challenge (admin_id),
          KEY idx_admin_login_challenge_expiry (expires_at),
          CONSTRAINT fk_admin_login_challenge_admin FOREIGN KEY (admin_id) REFERENCES admins(id)
            ON UPDATE CASCADE ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [demoModeColumns] = await db.query("SHOW COLUMNS FROM admin_login_challenges LIKE 'demo_mode'");
      if (!demoModeColumns.length) {
        await db.query('ALTER TABLE admin_login_challenges ADD COLUMN demo_mode TINYINT(1) NOT NULL DEFAULT 0 AFTER attempts');
      }
      const [otpHashColumns] = await db.query("SHOW COLUMNS FROM admin_login_challenges LIKE 'otp_hash'");
      if (!otpHashColumns.length) {
        await db.query('ALTER TABLE admin_login_challenges ADD COLUMN otp_hash CHAR(64) NULL AFTER demo_mode');
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS patient_accounts (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(100) NOT NULL,
          email VARCHAR(150) NULL,
          mobile_phone VARCHAR(20) NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_patient_mobile (mobile_phone),
          UNIQUE KEY unique_patient_email (email)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS patient_sessions (
          token_hash CHAR(64) NOT NULL,
          patient_account_id BIGINT UNSIGNED NOT NULL,
          expires_at DATETIME NOT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (token_hash),
          KEY idx_patient_sessions_expiry (expires_at),
          CONSTRAINT fk_patient_sessions_account FOREIGN KEY (patient_account_id) REFERENCES patient_accounts(id)
            ON UPDATE CASCADE ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    })().catch((error) => {
      authTablesReady = null;
      throw error;
    });
  }
  await authTablesReady;
}

function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function getSessionToken(req) {
  const cookieHeader = req.headers.cookie || '';
  const entry = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  return entry ? decodeURIComponent(entry.slice(SESSION_COOKIE.length + 1)) : '';
}

function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' || process.env.RENDER === 'true',
    path: '/',
    maxAge: SESSION_DURATION_MS
  });
}

function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' || process.env.RENDER === 'true',
    path: '/'
  });
}

function getCookieValue(req, cookieName) {
  const cookieHeader = req.headers.cookie || '';
  const entry = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
  return entry ? decodeURIComponent(entry.slice(cookieName.length + 1)) : '';
}

function getPatientSessionToken(req) {
  return getCookieValue(req, PATIENT_SESSION_COOKIE);
}

function setPatientSessionCookie(res, token) {
  res.cookie(PATIENT_SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' || process.env.RENDER === 'true',
    path: '/',
    maxAge: SESSION_DURATION_MS
  });
}

function clearPatientSessionCookie(res) {
  res.clearCookie(PATIENT_SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production' || process.env.RENDER === 'true',
    path: '/'
  });
}

function publicPatient(patient) {
  return {
    id: patient.id,
    name: patient.name,
    email: patient.email || '',
    phone: patient.mobile_phone || patient.phone || ''
  };
}

async function getPatientForToken(token) {
  if (!token) return null;
  const [rows] = await db.execute(`
    SELECT patient_accounts.id, patient_accounts.name, patient_accounts.email, patient_accounts.mobile_phone
    FROM patient_sessions
    INNER JOIN patient_accounts ON patient_accounts.id = patient_sessions.patient_account_id
    WHERE patient_sessions.token_hash = ? AND patient_sessions.expires_at > NOW()
    LIMIT 1
  `, [hashSessionToken(token)]);
  return rows[0] || null;
}

async function createPatientSession(connection, patientAccountId, res) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
  await connection.execute(
    'INSERT INTO patient_sessions (token_hash, patient_account_id, expires_at) VALUES (?, ?, ?)',
    [hashSessionToken(token), patientAccountId, expiresAt]
  );
  if (res) setPatientSessionCookie(res, token);
  return token;
}

function normalizeStaffPin(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function validStaffPin(pin) {
  return typeof pin === 'string' && pin.length >= 4 && pin.length <= 20 && !/\s/.test(pin);
}

function normalizeStaffRole(role) {
  const clean = typeof role === 'string' ? role.trim() : '';
  if (clean === 'Doctor' || clean === 'Staff' || clean === 'Administrator') return clean;
  return 'Staff';
}

function publicAdmin(admin) {
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    phone: admin.mobile_phone || admin.phone || '',
    role: admin.role,
    isFounder: Boolean(admin.is_founder ?? admin.isFounder),
    status: admin.status || 'active',
    pinConfigured: admin.pinConfigured !== undefined ? Boolean(admin.pinConfigured) : Boolean(admin.staff_pin_hash),
    hospitalId: admin.hospital_id || admin.hospitalId || null,
    hospitalName: admin.hospital_name || ''
  };
}

async function getAdminForToken(token) {
  if (!token) return null;
  const [rows] = await db.execute(`
    SELECT admins.id, admins.name, admins.email, admins.mobile_phone, admins.role,
           admins.is_founder, admins.status, admins.hospital_id,
           hospitals.name AS hospital_name, hospitals.staff_pin_hash
    FROM admin_sessions
    INNER JOIN admins ON admins.id = admin_sessions.admin_id
    LEFT JOIN hospitals ON hospitals.id = admins.hospital_id
    WHERE admin_sessions.token_hash = ?
      AND admin_sessions.expires_at > NOW()
      AND admins.status = 'active'
    LIMIT 1
  `, [hashSessionToken(token)]);
  return rows[0] || null;
}

async function verifyHospitalPinForLogin(admin, staffPin) {
  if (admin.status === 'revoked') {
    return {
      ok: false,
      status: 403,
      message: 'Your hospital staff access has been revoked by the Main Founder. Contact your Hospital Founder to restore permission.'
    };
  }
  if (admin.staff_pin_hash) {
    if (!staffPin) {
      return {
        ok: false,
        status: 401,
        message: 'Hospital Staff PIN is required. Patients cannot sign in to the hospital staff portal.'
      };
    }
    const matches = await verifyPassword(staffPin, admin.staff_pin_hash);
    if (!matches) {
      return {
        ok: false,
        status: 401,
        message: 'Invalid Hospital Staff PIN. Only authorized staff with the current hospital PIN can sign in.'
      };
    }
    return { ok: true };
  }
  if (!admin.is_founder) {
    return {
      ok: false,
      status: 403,
      message: 'Hospital Staff PIN has not been set yet. Ask your Main Founder to sign in and set it in Settings.'
    };
  }
  return { ok: true };
}

function requireFounder(req, res) {
  if (!req.admin?.is_founder) {
    res.status(403).json({ message: 'Only the Main Founder of this hospital can perform this action.' });
    return false;
  }
  return true;
}

async function linkDoctorProfileToAdmin(connection, hospitalId, adminId, name, role) {
  if (role !== 'Doctor' || !name) return;
  await connection.execute(
    'UPDATE doctors SET admin_id = ? WHERE hospital_id = ? AND LOWER(name) = LOWER(?) AND admin_id IS NULL',
    [adminId, hospitalId, name]
  );
}

async function syncDoctorArchiveWithAdminStatus(connection, hospitalId, targetAdmin, nextStatus) {
  const isDoctor = targetAdmin.role === 'Doctor';
  const whereClause = isDoctor
    ? 'WHERE hospital_id = ? AND (admin_id = ? OR LOWER(name) = LOWER(?))'
    : 'WHERE hospital_id = ? AND admin_id = ?';
  const whereParams = isDoctor
    ? [hospitalId, targetAdmin.id, targetAdmin.name]
    : [hospitalId, targetAdmin.id];
  if (nextStatus === 'revoked') {
    await connection.execute(
      `UPDATE doctors
       SET employment_status = 'departed',
           left_at = COALESCE(left_at, NOW()),
           left_reason = COALESCE(left_reason, 'Left hospital · Access revoked')
       ${whereClause}`,
      whereParams
    );
  } else {
    await connection.execute(
      `UPDATE doctors
       SET employment_status = 'active',
           left_at = NULL,
           left_reason = NULL
       ${whereClause}`,
      whereParams
    );
  }
}

async function createAdminSession(connection, adminId, res) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS);
  await connection.execute(
    'INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES (?, ?, ?)',
    [hashSessionToken(token), adminId, expiresAt]
  );
  if (res) setSessionCookie(res, token);
  return token;
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const derived = await scrypt(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${derived.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt' || parts[1] !== '16384' || parts[2] !== '8' || parts[3] !== '1') return false;
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (salt.length !== 16 || expected.length !== 64) return false;
  const actual = await scrypt(password, salt, expected.length, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return timingSafeEqual(actual, expected);
}

function isTwilioConfigured() {
  return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_VERIFY_SERVICE_SID);
}

function isDemoOtpEnabled() {
  return (process.env.DEMO_OTP_ENABLED === 'true' || process.env.NODE_ENV !== 'production') &&
    process.env.DEMO_OTP_ENABLED !== 'false' &&
    !isTwilioConfigured();
}

function isOtpAvailable() {
  return isTwilioConfigured() || isDemoOtpEnabled();
}

function createDemoOtp() {
  return String(randomInt(0, 1000000)).padStart(6, '0');
}

function httpError(message, status = 500) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function validMobilePhone(phone) {
  return typeof phone === 'string' && /^\+[1-9]\d{7,14}$/.test(phone);
}

function normalizeMobilePhone(phone) {
  if (typeof phone !== 'string') return '';
  let normalized = phone.trim().replace(/[\s()-]/g, '');
  if (/^\d{10}$/.test(normalized)) normalized = `+91${normalized}`;
  else if (/^0\d{10}$/.test(normalized)) normalized = `+91${normalized.slice(1)}`;
  else if (/^91\d{10}$/.test(normalized)) normalized = `+${normalized}`;
  else if (/^00[1-9]\d{7,14}$/.test(normalized)) normalized = `+${normalized.slice(2)}`;
  return normalized;
}

function maskPhone(phone) {
  return phone.length > 4 ? `${phone.slice(0, 3)}${'*'.repeat(Math.max(4, phone.length - 7))}${phone.slice(-4)}` : phone;
}

async function twilioVerifyRequest(resource, fields) {
  if (!isTwilioConfigured()) {
    throw httpError('SMS OTP is not configured. Add Twilio Verify settings to the backend .env file.', 503);
  }
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const verifyServiceSid = process.env.TWILIO_VERIFY_SERVICE_SID;
  const authHeader = Buffer.from(`${accountSid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
  let response;
  try {
    response = await fetch(`https://verify.twilio.com/v2/Services/${encodeURIComponent(verifyServiceSid)}/${resource}`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: new URLSearchParams(fields),
      signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw httpError('Could not reach the SMS provider. Check the internet connection and Twilio settings.', 502);
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Twilio Verify request failed (${response.status}, code ${result.code || 'unknown'}).`);
    throw httpError('Twilio could not process this OTP. Check the Verify service, phone number format, and SMS permissions.', 502);
  }
  return result;
}

async function createOtpChallenge(connection, adminId, phone) {
  const demoMode = isDemoOtpEnabled();
  if (!isOtpAvailable()) {
    throw httpError('SMS OTP is not configured. Add Twilio Verify settings to the backend .env file.', 503);
  }
  const [recentChallenges] = await connection.execute(`
    SELECT challenge_hash FROM admin_login_challenges
    WHERE admin_id = ? AND created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)
    LIMIT 1
  `, [adminId]);
  if (recentChallenges.length) throw httpError('Please wait 60 seconds before requesting another OTP.', 429);

  const challengeToken = randomBytes(32).toString('base64url');
  const challengeHash = hashSessionToken(challengeToken);
  const demoCode = demoMode ? createDemoOtp() : null;
  const otpHash = demoCode ? createHash('sha256').update(demoCode).digest('hex') : null;
  await connection.execute(`
    INSERT INTO admin_login_challenges (challenge_hash, admin_id, expires_at, attempts, demo_mode, otp_hash)
    VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE), 0, ?, ?)
    ON DUPLICATE KEY UPDATE challenge_hash = VALUES(challenge_hash), expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE), attempts = 0, demo_mode = VALUES(demo_mode), otp_hash = VALUES(otp_hash), created_at = CURRENT_TIMESTAMP
  `, [challengeHash, adminId, demoMode ? 1 : 0, otpHash]);

  if (!demoMode) {
    try {
      await twilioVerifyRequest('Verifications', { To: phone, Channel: 'sms' });
    } catch (error) {
      await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]).catch(() => {});
      throw error;
    }
  }
  return { challengeToken, demoCode, demoMode };
}

async function verifyOtpCode(phone, code) {
  const result = await twilioVerifyRequest('VerificationCheck', { To: phone, Code: code });
  return result.status === 'approved';
}

function isTwilioMessagingConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
    process.env.TWILIO_AUTH_TOKEN &&
    (process.env.TWILIO_MESSAGING_SERVICE_SID || process.env.TWILIO_SMS_FROM_NUMBER)
  );
}

function isDemoSmsEnabled() {
  return (process.env.DEMO_SMS_ENABLED === 'true' || process.env.NODE_ENV !== 'production') &&
    process.env.DEMO_SMS_ENABLED !== 'false' &&
    !isTwilioMessagingConfigured();
}

async function sendSmsMessage(phone, message) {
  if (!isTwilioMessagingConfigured()) {
    throw httpError('Appointment SMS is not configured. Add a Twilio Messaging Service SID or sender number to the backend .env file.', 503);
  }
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authHeader = Buffer.from(`${accountSid}:${process.env.TWILIO_AUTH_TOKEN}`).toString('base64');
  const fields = new URLSearchParams({ To: phone, Body: message });
  if (process.env.TWILIO_MESSAGING_SERVICE_SID) {
    fields.set('MessagingServiceSid', process.env.TWILIO_MESSAGING_SERVICE_SID);
  } else {
    fields.set('From', process.env.TWILIO_SMS_FROM_NUMBER);
  }

  let response;
  try {
    response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: fields,
      signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw httpError('Could not reach the SMS provider. Check the internet connection and Twilio settings.', 502);
  }

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Appointment SMS request failed (${response.status}, code ${result.code || 'unknown'}).`);
    throw httpError('Twilio could not accept the appointment SMS. Check the Messaging Service, sender, and destination permissions.', 502);
  }
  return { sid: result.sid || null, providerStatus: result.status || 'accepted' };
}

function validAdminDetails(name, email, phone, password) {
  return Boolean(
    name && name.length <= 100 &&
    email.length <= 150 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
    validMobilePhone(phone) &&
    typeof password === 'string' && password.length >= 6 && password.length <= 200
  );
}

async function requireAdmin(req, res, next) {
  try {
    await ensureAuthTables();
    const admin = await getAdminForToken(getSessionToken(req));
    if (!admin) {
      clearSessionCookie(res);
      return res.status(401).json({ message: 'Please log in to continue.' });
    }
    req.admin = admin;
    return next();
  } catch (error) {
    console.error('Admin session check error:', error.message);
    return res.status(500).json({ message: 'Authentication service is unavailable.' });
  }
}

app.get('/api/auth/status', async (req, res) => {
  try {
    await ensureAuthTables();
    const [[count]] = await db.query('SELECT COUNT(*) AS total FROM admins');
    const admin = await getAdminForToken(getSessionToken(req));
    res.json({
      setupRequired: Number(count.total) === 0,
      authenticated: Boolean(admin),
      smsConfigured: isTwilioConfigured(),
      demoOtpEnabled: isDemoOtpEnabled(),
      demoSmsEnabled: isDemoSmsEnabled(),
      otpAvailable: isOtpAvailable(),
      appointmentSmsConfigured: isTwilioMessagingConfigured(),
      admin: admin ? publicAdmin(admin) : null
    });
  } catch (error) {
    console.error('Authentication status error:', error.message);
    res.status(500).json({ message: 'Database is not ready. Check the backend and MySQL connection.' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  const rawRegType = req.body?.registrationType;
  const registrationType = rawRegType === 'join_hospital'
    ? 'join_hospital'
    : rawRegType === 'claim_founder'
      ? 'claim_founder'
      : 'new_hospital';
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const phone = normalizeMobilePhone(req.body?.phone);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const staffPin = normalizeStaffPin(req.body?.staffPin);
  const hospitalName = typeof req.body?.hospitalName === 'string' ? req.body.hospitalName.trim() : '';
  const hospitalIdInput = Number(req.body?.hospitalId);
  const hospitalType = req.body?.hospitalType === 'government' ? 'government' : 'private';
  const city = typeof req.body?.city === 'string' ? req.body.city.trim().slice(0, 100) : '';
  const address = typeof req.body?.address === 'string' ? req.body.address.trim().slice(0, 255) : '';
  const state = typeof req.body?.state === 'string' ? req.body.state.trim().slice(0, 100) : '';
  const hospitalPhone = typeof req.body?.hospitalPhone === 'string' ? req.body.hospitalPhone.trim().slice(0, 20) : '';
  const facilityData = normalizeFacilitiesInput(req.body || {});
  const staffRole = normalizeStaffRole(req.body?.staffRole || 'Doctor');

  if (!validAdminDetails(name, email, phone, password)) {
    return res.status(400).json({ message: 'Enter full name, valid email, 10-digit mobile number, and password (at least 6 characters).' });
  }
  if (!validStaffPin(staffPin)) {
    return res.status(400).json({ message: 'Enter a Hospital Staff PIN (4 to 20 characters, no spaces) to keep patients out of staff accounts.' });
  }
  if (registrationType === 'new_hospital' && (!hospitalName || hospitalName.length > 150)) {
    return res.status(400).json({ message: 'Hospital name is required.' });
  }
  if ((registrationType === 'join_hospital' || registrationType === 'claim_founder') &&
      (!Number.isInteger(hospitalIdInput) || hospitalIdInput <= 0)) {
    return res.status(400).json({ message: 'Select a hospital from the list.' });
  }

  let connection;
  try {
    await ensureAuthTables();
    await ensureDashboardTables();
    connection = await db.getConnection();

    const [existing] = await connection.execute(
      'SELECT id, email, mobile_phone FROM admins WHERE email = ? OR mobile_phone = ? LIMIT 1',
      [email, phone]
    );
    if (existing.length) {
      const isSameEmail = existing[0].email === email;
      return res.status(409).json({ message: isSameEmail ? 'Is email par already staff account bana hua hai.' : 'Is mobile number par already staff account bana hua hai.' });
    }

    const passwordHash = await hashPassword(password);
    let newAdmin;
    let adminId;

    if (registrationType === 'join_hospital') {
      const [hRows] = await connection.execute(
        'SELECT id, name, staff_pin_hash FROM hospitals WHERE id = ? AND active = 1 LIMIT 1',
        [hospitalIdInput]
      );
      if (!hRows.length) {
        return res.status(404).json({ message: 'Selected hospital was not found.' });
      }
      const targetHospital = hRows[0];
      if (!targetHospital.staff_pin_hash) {
        return res.status(403).json({ message: 'This hospital has not set a Staff PIN yet. Ask the Main Founder to configure it in Settings.' });
      }
      if (!(await verifyPassword(staffPin, targetHospital.staff_pin_hash))) {
        return res.status(401).json({ message: 'Invalid Hospital Staff PIN. Only staff with the Founder-shared PIN can register here.' });
      }

      await connection.beginTransaction();
      const [result] = await connection.execute(
        "INSERT INTO admins (name, email, mobile_phone, hospital_id, role, is_founder, status, password_hash) VALUES (?, ?, ?, ?, ?, 0, 'active', ?)",
        [name, email, phone, targetHospital.id, staffRole, passwordHash]
      );
      adminId = result.insertId;
      await linkDoctorProfileToAdmin(connection, targetHospital.id, adminId, name, staffRole);
      newAdmin = {
        id: adminId,
        name,
        email,
        mobile_phone: phone,
        hospital_id: targetHospital.id,
        hospital_name: targetHospital.name,
        role: staffRole,
        is_founder: 0,
        status: 'active',
        pinConfigured: true
      };
    } else if (registrationType === 'claim_founder') {
      const [hRows] = await connection.execute(
        'SELECT id, name FROM hospitals WHERE id = ? AND active = 1 LIMIT 1',
        [hospitalIdInput]
      );
      if (!hRows.length) {
        return res.status(404).json({ message: 'Selected hospital was not found.' });
      }
      const targetHospital = hRows[0];
      const [existingFounder] = await connection.execute(
        "SELECT id FROM admins WHERE hospital_id = ? AND is_founder = 1 AND status = 'active' LIMIT 1",
        [targetHospital.id]
      );
      if (existingFounder.length) {
        return res.status(409).json({ message: 'This hospital already has a Main Founder. Choose "Join an existing hospital" with its Staff PIN.' });
      }
      const staffPinHash = await hashPassword(staffPin);
      await connection.beginTransaction();
      await connection.execute(
        `UPDATE hospitals
         SET staff_pin_hash = ?,
             pin_updated_at = NOW(),
             facilities_text = COALESCE(?, facilities_text),
             total_beds = COALESCE(?, total_beds),
             icu_beds = COALESCE(?, icu_beds),
             accreditation = COALESCE(?, accreditation),
             about = COALESCE(?, about)
         WHERE id = ?`,
        [staffPinHash, facilityData.facilitiesText, facilityData.totalBeds, facilityData.icuBeds, facilityData.accreditation, facilityData.about, targetHospital.id]
      );
      const [result] = await connection.execute(
        "INSERT INTO admins (name, email, mobile_phone, hospital_id, role, is_founder, status, password_hash) VALUES (?, ?, ?, ?, 'Founder', 1, 'active', ?)",
        [name, email, phone, targetHospital.id, passwordHash]
      );
      await seedHospitalDefaults(connection, targetHospital.id);
      adminId = result.insertId;
      newAdmin = {
        id: adminId,
        name,
        email,
        mobile_phone: phone,
        hospital_id: targetHospital.id,
        hospital_name: targetHospital.name,
        role: 'Founder',
        is_founder: 1,
        status: 'active',
        pinConfigured: true
      };
    } else {
      const [hospitalRows] = await connection.execute('SELECT id FROM hospitals WHERE name = ? LIMIT 1', [hospitalName]);
      if (hospitalRows.length) {
        return res.status(409).json({ message: 'A hospital with this name already exists. Choose "Join an existing hospital" and enter its Staff PIN.' });
      }
      const staffPinHash = await hashPassword(staffPin);
      await connection.beginTransaction();
      const [hospitalResult] = await connection.execute(
        'INSERT INTO hospitals (name, hospital_type, address, city, state, phone, facilities_text, total_beds, icu_beds, accreditation, about, staff_pin_hash, pin_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
        [hospitalName, hospitalType, address || null, city || null, state || null, hospitalPhone || null, facilityData.facilitiesText, facilityData.totalBeds, facilityData.icuBeds, facilityData.accreditation, facilityData.about, staffPinHash]
      );
      const hospitalId = hospitalResult.insertId;
      const [result] = await connection.execute(
        "INSERT INTO admins (name, email, mobile_phone, hospital_id, role, is_founder, status, password_hash) VALUES (?, ?, ?, ?, 'Founder', 1, 'active', ?)",
        [name, email, phone, hospitalId, passwordHash]
      );
      await seedHospitalDefaults(connection, hospitalId);
      adminId = result.insertId;
      newAdmin = {
        id: adminId,
        name,
        email,
        mobile_phone: phone,
        hospital_id: hospitalId,
        hospital_name: hospitalName,
        role: 'Founder',
        is_founder: 1,
        status: 'active',
        pinConfigured: true
      };
    }

    if (isTwilioConfigured() && !isDemoOtpEnabled()) {
      const challenge = await createOtpChallenge(connection, adminId, phone);
      await connection.commit();
      return res.status(201).json({ otpRequired: true, ...challenge, phoneMasked: maskPhone(phone) });
    }

    const sessionToken = await createAdminSession(connection, adminId);
    await connection.commit();
    setSessionCookie(res, sessionToken);
    res.status(201).json({ authenticated: true, admin: publicAdmin(newAdmin), message: 'Admin account create ho gaya.' });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Admin registration error:', error.message);
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Is email ya mobile number se admin already registered hai.' });
    res.status(500).json({ message: 'Admin account create nahi ho paaya.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/auth/login', async (req, res) => {
  const emailInput = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const phoneInput = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const staffPin = normalizeStaffPin(req.body?.staffPin);

  let email = emailInput;
  let phone = phoneInput ? normalizeMobilePhone(phoneInput) : '';

  if (!email && phoneInput.includes('@')) {
    email = phoneInput.toLowerCase();
    phone = '';
  }

  if ((!email && !phone) || !password || password.length > 200) {
    return res.status(400).json({ message: 'Enter your registered email or mobile number and password.' });
  }

  try {
    await ensureAuthTables();
    let rows = [];
    const loginSelect = `
      SELECT admins.id, admins.name, admins.email, admins.mobile_phone, admins.role,
             admins.is_founder, admins.status, admins.password_hash,
             admins.hospital_id, hospitals.name AS hospital_name, hospitals.staff_pin_hash
      FROM admins
      LEFT JOIN hospitals ON hospitals.id = admins.hospital_id
    `;
    if (email && phone) {
      const [r] = await db.execute(
        `${loginSelect} WHERE admins.email = ? OR admins.mobile_phone = ? LIMIT 1`,
        [email, phone]
      );
      rows = r;
    } else if (email) {
      const [r] = await db.execute(
        `${loginSelect} WHERE admins.email = ? LIMIT 1`,
        [email]
      );
      rows = r;
    } else {
      const [r] = await db.execute(
        `${loginSelect} WHERE admins.mobile_phone = ? LIMIT 1`,
        [phone]
      );
      rows = r;
    }

    const admin = rows[0];
    const passwordMatches = admin && password.length <= 200 ? await verifyPassword(password, admin.password_hash) : false;
    if (!passwordMatches) return res.status(401).json({ message: 'Email, mobile number ya password galat hai.' });

    const pinCheck = await verifyHospitalPinForLogin(admin, staffPin);
    if (!pinCheck.ok) {
      return res.status(pinCheck.status).json({ message: pinCheck.message });
    }

    const connection = await db.getConnection();
    try {
      if (isTwilioConfigured() && !isDemoOtpEnabled()) {
        const challenge = await createOtpChallenge(connection, admin.id, admin.mobile_phone);
        return res.json({ otpRequired: true, ...challenge, phoneMasked: maskPhone(admin.mobile_phone) });
      }

      const sessionToken = await createAdminSession(connection, admin.id);
      setSessionCookie(res, sessionToken);
      res.json({ authenticated: true, admin: publicAdmin(admin), message: 'Signed in successfully.' });
    } finally {
      connection.release();
    }
  } catch (error) {
    console.error('Admin login error:', error.message);
    res.status(500).json({ message: 'Could not sign in. Check the backend and database.' });
  }
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const token = getSessionToken(req);
    if (token) {
      await ensureAuthTables();
      await db.execute('DELETE FROM admin_sessions WHERE token_hash = ?', [hashSessionToken(token)]);
    }
    clearSessionCookie(res);
    res.json({ success: true });
  } catch (error) {
    console.error('Admin logout error:', error.message);
    clearSessionCookie(res);
    res.status(500).json({ message: 'Could not sign out cleanly.' });
  }
});

app.post('/api/auth/resend-otp', async (req, res) => {
  const challengeToken = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';
  if (!challengeToken) return res.status(400).json({ message: 'Sign-in challenge expired. Please sign in again.' });
  let connection;
  try {
    await ensureAuthTables();
    connection = await db.getConnection();
    const challengeHash = hashSessionToken(challengeToken);
    const [rows] = await connection.execute(`
      SELECT challenges.admin_id, challenges.demo_mode, admins.mobile_phone AS phone, admins.status,
      (challenges.created_at > DATE_SUB(NOW(), INTERVAL 60 SECOND)) AS recentlySent
      FROM admin_login_challenges AS challenges
      INNER JOIN admins ON admins.id = challenges.admin_id
      WHERE challenges.challenge_hash = ? AND challenges.expires_at > NOW()
      LIMIT 1
    `, [challengeHash]);
    if (!rows.length) return res.status(401).json({ message: 'Sign-in challenge expired. Please sign in again.' });
    if (rows[0].status === 'revoked') {
      await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
      return res.status(403).json({ message: 'Your staff access has been revoked by the Main Founder.' });
    }
    if (Number(rows[0].recentlySent)) return res.status(429).json({ message: 'Please wait 60 seconds before requesting another OTP.' });
    if (Number(rows[0].demo_mode)) {
      if (!isDemoOtpEnabled()) return res.status(503).json({ message: 'This demo OTP challenge is no longer available. Sign in again.' });
      const demoCode = createDemoOtp();
      const otpHash = createHash('sha256').update(demoCode).digest('hex');
      await connection.execute(`
        UPDATE admin_login_challenges
        SET otp_hash = ?, attempts = 0, expires_at = DATE_ADD(NOW(), INTERVAL 10 MINUTE), created_at = CURRENT_TIMESTAMP
        WHERE challenge_hash = ?
      `, [otpHash, challengeHash]);
      return res.json({ sent: true, demoMode: true, demoCode, phoneMasked: maskPhone(rows[0].phone) });
    }
    if (!isTwilioConfigured()) return res.status(503).json({ message: 'SMS OTP is not configured. Add Twilio Verify settings to backend/.env.' });
    await connection.execute('UPDATE admin_login_challenges SET created_at = CURRENT_TIMESTAMP WHERE challenge_hash = ?', [challengeHash]);
    await twilioVerifyRequest('Verifications', { To: rows[0].phone, Channel: 'sms' });
    res.json({ sent: true, demoMode: false, phoneMasked: maskPhone(rows[0].phone) });
  } catch (error) {
    console.error('OTP resend error:', error.message);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not resend the OTP.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/auth/verify-otp', async (req, res) => {
  const challengeToken = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!challengeToken || !/^\d{4,10}$/.test(code)) {
    return res.status(400).json({ message: 'Enter the verification code sent to your phone.' });
  }

  let connection;
  try {
    await ensureAuthTables();
    connection = await db.getConnection();
    const challengeHash = hashSessionToken(challengeToken);
    const [rows] = await connection.execute(`
      SELECT challenges.admin_id, challenges.attempts, challenges.demo_mode, challenges.otp_hash,
      admins.id, admins.name, admins.email, admins.is_founder, admins.status,
      admins.mobile_phone, admins.role, admins.hospital_id,
      hospitals.name AS hospital_name, hospitals.staff_pin_hash
      FROM admin_login_challenges AS challenges
      INNER JOIN admins ON admins.id = challenges.admin_id
      LEFT JOIN hospitals ON hospitals.id = admins.hospital_id
      WHERE challenges.challenge_hash = ? AND challenges.expires_at > NOW()
      LIMIT 1
    `, [challengeHash]);
    const challenge = rows[0];
    if (!challenge) return res.status(401).json({ message: 'OTP expired. Sign in again to request a new code.' });
    if (challenge.status === 'revoked') {
      await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
      return res.status(403).json({ message: 'Your staff access has been revoked by the Main Founder.' });
    }
    if (Number(challenge.attempts) >= 5) {
      await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
      return res.status(429).json({ message: 'Too many incorrect OTP attempts. Sign in again to request a new code.' });
    }
    await connection.execute('UPDATE admin_login_challenges SET attempts = attempts + 1 WHERE challenge_hash = ?', [challengeHash]);
    let approved = false;
    if (Number(challenge.demo_mode)) {
      if (!isDemoOtpEnabled()) return res.status(503).json({ message: 'This demo OTP challenge is no longer available. Sign in again.' });
      const submittedHash = createHash('sha256').update(code).digest();
      const expectedHash = /^[a-f0-9]{64}$/i.test(challenge.otp_hash || '')
        ? Buffer.from(challenge.otp_hash, 'hex')
        : Buffer.alloc(0);
      approved = expectedHash.length === submittedHash.length && timingSafeEqual(submittedHash, expectedHash);
    } else {
      if (!isTwilioConfigured()) return res.status(503).json({ message: 'SMS OTP is not configured. Add Twilio Verify settings to backend/.env.' });
      approved = await verifyOtpCode(challenge.mobile_phone, code);
    }
    if (!approved) return res.status(401).json({ message: 'OTP is incorrect or expired. Check the code and try again.' });

    await connection.beginTransaction();
    const [removed] = await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
    if (!removed.affectedRows) {
      await connection.rollback();
      return res.status(401).json({ message: 'OTP was already used. Sign in again to request a new code.' });
    }
    const sessionToken = await createAdminSession(connection, challenge.admin_id);
    await connection.commit();
    setSessionCookie(res, sessionToken);
    res.json({ admin: publicAdmin(challenge) });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('OTP verification error:', error.message);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not verify this OTP.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/auth/forgot-password', async (req, res) => {
  const identifier = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const normalizedPhone = normalizeMobilePhone(identifier);
  const isPhone = validMobilePhone(normalizedPhone);
  const isEmail = identifier.length <= 150 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(identifier);
  if (!isPhone && !isEmail) {
    return res.status(400).json({ message: 'Enter your registered email or mobile number.' });
  }
  if (!isOtpAvailable()) {
    return res.status(503).json({ message: 'OTP verification is unavailable. Configure Twilio Verify or enable local demo OTP.' });
  }
  try {
    await ensureAuthTables();
    const normalizedIdentifier = isEmail ? identifier.toLowerCase() : normalizedPhone;
    const [rows] = await db.execute(
      'SELECT id, name, email, mobile_phone, role, status FROM admins WHERE mobile_phone = ? OR email = ? LIMIT 1',
      [normalizedIdentifier, normalizedIdentifier]
    );
    const admin = rows[0];
    if (!admin) {
      return res.status(404).json({ message: 'No admin account found with this email or mobile number.' });
    }
    if (admin.status === 'revoked') {
      return res.status(403).json({ message: 'Your hospital staff access has been revoked by the Main Founder.' });
    }
    const connection = await db.getConnection();
    try {
      const challenge = await createOtpChallenge(connection, admin.id, admin.mobile_phone);
      res.json({ resetRequired: true, ...challenge, phoneMasked: maskPhone(admin.mobile_phone) });
    } catch (error) {
      console.error('Password reset OTP error:', error.message);
      res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not send verification OTP.' });
    } finally {
      connection.release();
    }
  } catch (error) {
    console.error('Forgot password error:', error.message);
    res.status(500).json({ message: 'Could not process password reset request.' });
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  const challengeToken = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';

  if (!challengeToken || !/^\d{4,10}$/.test(code)) {
    return res.status(400).json({ message: 'Enter the verification code sent to your phone.' });
  }
  if (newPassword.length < 10 || newPassword.length > 200) {
    return res.status(400).json({ message: 'New password must be between 10 and 200 characters.' });
  }

  let connection;
  try {
    await ensureAuthTables();
    connection = await db.getConnection();
    const challengeHash = hashSessionToken(challengeToken);
    const [rows] = await connection.execute(`
      SELECT challenges.admin_id, challenges.attempts, challenges.demo_mode, challenges.otp_hash,
      admins.id, admins.name, admins.email, admins.mobile_phone, admins.role,
      admins.is_founder, admins.status, admins.hospital_id,
      hospitals.name AS hospital_name, hospitals.staff_pin_hash
      FROM admin_login_challenges AS challenges
      INNER JOIN admins ON admins.id = challenges.admin_id
      LEFT JOIN hospitals ON hospitals.id = admins.hospital_id
      WHERE challenges.challenge_hash = ? AND challenges.expires_at > NOW()
      LIMIT 1
    `, [challengeHash]);
    const challenge = rows[0];
    if (!challenge) return res.status(401).json({ message: 'OTP expired. Please start the password reset again.' });
    if (challenge.status === 'revoked') {
      await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
      return res.status(403).json({ message: 'Your hospital staff access has been revoked by the Main Founder.' });
    }
    if (Number(challenge.attempts) >= 5) {
      await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
      return res.status(429).json({ message: 'Too many incorrect OTP attempts. Please try again.' });
    }
    await connection.execute('UPDATE admin_login_challenges SET attempts = attempts + 1 WHERE challenge_hash = ?', [challengeHash]);

    let approved = false;
    if (Number(challenge.demo_mode)) {
      if (!isDemoOtpEnabled()) return res.status(503).json({ message: 'This demo OTP challenge is no longer available.' });
      const submittedHash = createHash('sha256').update(code).digest();
      const expectedHash = /^[a-f0-9]{64}$/i.test(challenge.otp_hash || '')
        ? Buffer.from(challenge.otp_hash, 'hex')
        : Buffer.alloc(0);
      approved = expectedHash.length === submittedHash.length && timingSafeEqual(submittedHash, expectedHash);
    } else {
      if (!isTwilioConfigured()) return res.status(503).json({ message: 'SMS OTP is not configured.' });
      approved = await verifyOtpCode(challenge.mobile_phone, code);
    }
    if (!approved) return res.status(401).json({ message: 'OTP is incorrect or expired. Check the code and try again.' });

    const passwordHash = await hashPassword(newPassword);

    await connection.beginTransaction();
    await connection.execute('DELETE FROM admin_login_challenges WHERE challenge_hash = ?', [challengeHash]);
    await connection.execute('DELETE FROM admin_sessions WHERE admin_id = ?', [challenge.admin_id]);
    await connection.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [passwordHash, challenge.admin_id]);
    const sessionToken = await createAdminSession(connection, challenge.admin_id);
    await connection.commit();

    setSessionCookie(res, sessionToken);
    res.json({ success: true, message: 'Password reset successfully.', admin: publicAdmin(challenge) });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Password reset error:', error.message);
    res.status(error.status || 500).json({ message: error.status ? error.message : 'Could not reset password.' });
  } finally {
    if (connection) connection.release();
  }
});

function normalizeFacilitiesInput(body) {
  let list = [];
  if (Array.isArray(body.facilities)) {
    list = body.facilities.map((item) => String(item || '').trim());
  } else if (typeof body.facilities === 'string') {
    list = body.facilities.split(',').map((item) => item.trim());
  }
  if (typeof body.customFacilities === 'string' && body.customFacilities.trim()) {
    list.push(...body.customFacilities.split(',').map((item) => item.trim()));
  }
  const seen = new Set();
  const cleanList = [];
  for (const item of list) {
    if (!item || item.length > 80) continue;
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleanList.push(item);
    }
    if (cleanList.length >= 25) break;
  }
  const totalBedsRaw = body.totalBeds === '' || body.totalBeds === null || body.totalBeds === undefined ? null : Number(body.totalBeds);
  const icuBedsRaw = body.icuBeds === '' || body.icuBeds === null || body.icuBeds === undefined ? null : Number(body.icuBeds);
  const totalBeds = Number.isInteger(totalBedsRaw) && totalBedsRaw >= 0 && totalBedsRaw <= 100000 ? totalBedsRaw : null;
  const icuBeds = Number.isInteger(icuBedsRaw) && icuBedsRaw >= 0 && icuBedsRaw <= 50000 ? icuBedsRaw : null;
  const accreditation = typeof body.accreditation === 'string' && body.accreditation.trim() ? body.accreditation.trim().slice(0, 120) : null;
  const about = typeof body.about === 'string' && body.about.trim() ? body.about.trim().slice(0, 1000) : null;
  return {
    facilities: cleanList,
    facilitiesText: cleanList.length ? cleanList.join(', ') : null,
    totalBeds,
    icuBeds,
    accreditation,
    about
  };
}

async function fetchHospitalsWithFounders(currentHospitalId = null) {
  await ensureAuthTables();
  await ensureDashboardTables();
  const hasCurrent = currentHospitalId !== null && Number.isInteger(Number(currentHospitalId));
  const orderSql = hasCurrent
    ? "ORDER BY (hospitals.id = ?) DESC, (hospitals.hospital_type = 'government') DESC, hospitals.name ASC"
    : "ORDER BY (hospitals.hospital_type = 'government') DESC, hospitals.name ASC";
  const params = hasCurrent ? [Number(currentHospitalId)] : [];
  const [rows] = await db.execute(`
    SELECT hospitals.id, hospitals.name, hospitals.hospital_type AS hospitalType,
           hospitals.address, hospitals.city, hospitals.state, hospitals.phone,
           hospitals.facilities_text AS facilitiesText,
           hospitals.total_beds AS totalBeds,
           hospitals.icu_beds AS icuBeds,
           hospitals.accreditation,
           hospitals.about,
           (hospitals.staff_pin_hash IS NOT NULL) AS pinConfigured,
           founders.name AS founderName,
           COALESCE(doc_stats.doctorCount, 0) AS doctorCount,
           doc_stats.minFee AS minFee,
           DATE_FORMAT(hospitals.created_at, '%Y-%m-%d') AS createdAt
    FROM hospitals
    LEFT JOIN (
      SELECT a.hospital_id, a.name
      FROM admins a
      INNER JOIN (
        SELECT hospital_id, MIN(id) AS founder_id
        FROM admins
        WHERE is_founder = 1 AND status = 'active'
        GROUP BY hospital_id
      ) f ON f.founder_id = a.id
    ) AS founders ON founders.hospital_id = hospitals.id
    LEFT JOIN (
      SELECT hospital_id,
             COUNT(CASE WHEN employment_status = 'active' THEN 1 END) AS doctorCount,
             MIN(CASE WHEN employment_status = 'active' AND service_type = 'appointment' THEN consultation_fee END) AS minFee
      FROM doctors
      GROUP BY hospital_id
    ) AS doc_stats ON doc_stats.hospital_id = hospitals.id
    WHERE hospitals.active = 1
    ${orderSql}
  `, params);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    hospitalType: row.hospitalType,
    address: row.address,
    city: row.city,
    state: row.state,
    phone: row.phone,
    facilities: row.facilitiesText ? row.facilitiesText.split(',').map((s) => s.trim()).filter(Boolean) : [],
    totalBeds: row.totalBeds !== null ? Number(row.totalBeds) : null,
    icuBeds: row.icuBeds !== null ? Number(row.icuBeds) : null,
    accreditation: row.accreditation || null,
    about: row.about || null,
    doctorCount: Number(row.doctorCount || 0),
    minFee: row.minFee !== null && row.minFee !== undefined ? Number(row.minFee) : null,
    pinConfigured: Boolean(row.pinConfigured),
    hasFounder: Boolean(row.founderName),
    founderName: row.founderName || null,
    createdAt: row.createdAt,
    ...(hasCurrent ? { isCurrent: Number(row.id) === Number(currentHospitalId) } : {})
  }));
}

// Public hospital directory and patient booking APIs
app.get('/api/public/hospitals', async (req, res) => {
  try {
    const rows = await fetchHospitalsWithFounders(null);
    res.json(rows);
  } catch (error) {
    console.error('Public hospitals fetch error:', error.message);
    res.status(500).json({ message: 'Hospitals could not be loaded.' });
  }
});

app.get('/api/public/hospitals/:hospitalId/doctors', async (req, res) => {
  try {
    await ensureAuthTables();
    await ensureDashboardTables();
    const hospitalId = Number(req.params.hospitalId);
    if (!Number.isInteger(hospitalId) || hospitalId < 1) {
      return res.status(400).json({ message: 'Invalid hospital.' });
    }
    const [hospitalRows] = await db.execute('SELECT id, name FROM hospitals WHERE id = ? AND active = 1 LIMIT 1', [hospitalId]);
    if (!hospitalRows.length) return res.status(404).json({ message: 'Hospital not found.' });
    const [rows] = await db.execute(`
      SELECT doctors.id, doctors.name, doctors.initials, doctors.color,
             doctors.patient_count AS patients, doctors.status, doctors.experience,
             doctors.service_type, doctors.consultation_fee,
             departments.name AS department
      FROM doctors
      INNER JOIN departments ON departments.id = doctors.department_id
      WHERE doctors.hospital_id = ? AND departments.hospital_id = ? AND doctors.employment_status = 'active'
      ORDER BY departments.name, doctors.name
    `, [hospitalId, hospitalId]);
    res.json({ hospital: hospitalRows[0], doctors: rows });
  } catch (error) {
    console.error('Public doctors fetch error:', error.message);
    res.status(500).json({ message: 'Hospital doctors could not be loaded.' });
  }
});

app.get('/api/public/health', (req, res) => {
  res.json({ success: true, service: 'ArogyaDesk Hospital & OPD Portal' });
});

app.get('/api/public/patient/status', async (req, res) => {
  try {
    await ensureAuthTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    res.json({ authenticated: Boolean(patient), patient: patient ? publicPatient(patient) : null });
  } catch (error) {
    console.error('Patient auth status error:', error.message);
    res.status(500).json({ message: 'Could not check patient session.' });
  }
});

app.post('/api/public/patient/register', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' && req.body.email.trim() ? req.body.email.trim().toLowerCase() : '';
  const phone = normalizeMobilePhone(req.body?.phone);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!name || name.length > 100 || !validMobilePhone(phone) ||
      (email && (email.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) ||
      password.length < 6 || password.length > 200) {
    return res.status(400).json({ message: 'Enter your name, 10-digit mobile number, valid email (optional), and password (min 6 chars).' });
  }
  let connection;
  try {
    await ensureAuthTables();
    connection = await db.getConnection();
    const [existing] = await connection.execute(
      email
        ? 'SELECT id, email, mobile_phone FROM patient_accounts WHERE mobile_phone = ? OR email = ? LIMIT 1'
        : 'SELECT id, email, mobile_phone FROM patient_accounts WHERE mobile_phone = ? LIMIT 1',
      email ? [phone, email] : [phone]
    );
    if (existing.length) {
      const sameEmail = email && existing[0].email === email;
      return res.status(409).json({ message: sameEmail ? 'Is email par patient account pehle se bana hai.' : 'Is mobile number par patient account pehle se bana hai.' });
    }
    const passwordHash = await hashPassword(password);
    const [result] = await connection.execute(
      'INSERT INTO patient_accounts (name, email, mobile_phone, password_hash) VALUES (?, ?, ?, ?)',
      [name, email || null, phone, passwordHash]
    );
    const patient = { id: result.insertId, name, email, mobile_phone: phone };
    await createPatientSession(connection, patient.id, res);
    res.status(201).json({ authenticated: true, patient: publicPatient(patient), message: 'Patient account created.' });
  } catch (error) {
    console.error('Patient register error:', error.message);
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Account already exists with this mobile number or email.' });
    res.status(500).json({ message: 'Patient account could not be created.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/public/patient/login', async (req, res) => {
  const identifier = typeof req.body?.identifier === 'string' ? req.body.identifier.trim() : '';
  const emailInput = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const phoneInput = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const raw = identifier || emailInput || phoneInput;
  const email = raw.includes('@') ? raw.toLowerCase() : '';
  const phone = !email && raw ? normalizeMobilePhone(raw) : '';
  if ((!email && !phone) || !password || password.length > 200) {
    return res.status(400).json({ message: 'Enter your registered mobile number or email and password.' });
  }
  try {
    await ensureAuthTables();
    const [rows] = await db.execute(
      email
        ? 'SELECT id, name, email, mobile_phone, password_hash FROM patient_accounts WHERE email = ? LIMIT 1'
        : 'SELECT id, name, email, mobile_phone, password_hash FROM patient_accounts WHERE mobile_phone = ? LIMIT 1',
      [email || phone]
    );
    const account = rows[0];
    const ok = account ? await verifyPassword(password, account.password_hash) : false;
    if (!ok) return res.status(401).json({ message: 'Mobile number, email ya password galat hai.' });
    const connection = await db.getConnection();
    try {
      await createPatientSession(connection, account.id, res);
    } finally {
      connection.release();
    }
    res.json({ authenticated: true, patient: publicPatient(account) });
  } catch (error) {
    console.error('Patient login error:', error.message);
    res.status(500).json({ message: 'Could not sign in as patient.' });
  }
});

app.post('/api/public/patient/logout', async (req, res) => {
  try {
    const token = getPatientSessionToken(req);
    if (token) {
      await ensureAuthTables();
      await db.execute('DELETE FROM patient_sessions WHERE token_hash = ?', [hashSessionToken(token)]);
    }
    clearPatientSessionCookie(res);
    res.json({ success: true });
  } catch (error) {
    clearPatientSessionCookie(res);
    res.status(500).json({ message: 'Could not sign out cleanly.' });
  }
});

app.get('/api/public/patient/appointments', async (req, res) => {
  try {
    await ensureAuthTables();
    await ensureAppointmentsTable();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient to view your bookings.' });
    const [rows] = await db.execute(`
      SELECT appointments.appointment_code AS id, appointments.hospital_id AS hospitalId,
             COALESCE(hospitals.name, 'Hospital') AS hospitalName,
             COALESCE(hospitals.hospital_type, 'private') AS hospitalType,
             appointments.patient_name AS patient, appointments.doctor_name AS doctor,
             appointments.department, DATE_FORMAT(appointments.appointment_date, '%Y-%m-%d') AS date,
             TIME_FORMAT(appointments.appointment_time, '%H:%i') AS time,
             appointments.status, appointments.appointment_type AS appointmentType,
             appointments.consultation_fee AS consultationFee,
             appointments.payment_status AS paymentStatus,
             appointments.payment_method AS paymentMethod,
             appointments.payment_reference AS paymentReference,
             DATE_FORMAT(appointments.paid_at, '%Y-%m-%d') AS paidAt
      FROM appointments
      LEFT JOIN hospitals ON hospitals.id = appointments.hospital_id
      WHERE appointments.patient_account_id = ?
      ORDER BY appointments.created_at DESC, appointments.id DESC
    `, [patient.id]);
    res.json(rows);
  } catch (error) {
    console.error('Patient appointments fetch error:', error.message);
    res.status(500).json({ message: 'Could not load your appointments.' });
  }
});

app.patch('/api/public/patient/appointments/:code/cancel', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  if (!code || code.length > 32) return res.status(400).json({ message: 'Valid booking reference required.' });
  try {
    await ensureAuthTables();
    await ensureAppointmentsTable();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient.' });
    const [existing] = await db.execute(
      'SELECT id, status FROM appointments WHERE appointment_code = ? AND patient_account_id = ? LIMIT 1',
      [code, patient.id]
    );
    if (!existing.length) return res.status(404).json({ message: 'Appointment not found.' });
    if (existing[0].status !== 'Pending') {
      return res.status(400).json({ message: 'Only pending appointments can be cancelled online.' });
    }
    await db.execute(
      "UPDATE appointments SET status = 'Cancelled' WHERE appointment_code = ? AND patient_account_id = ?",
      [code, patient.id]
    );
    res.json({ id: code, status: 'Cancelled' });
  } catch (error) {
    console.error('Patient appointment cancel error:', error.message);
    res.status(500).json({ message: 'Could not cancel this booking.' });
  }
});

function normalizePaymentMethod(method) {
  const clean = typeof method === 'string' ? method.trim() : '';
  if (['UPI', 'Card', 'NetBanking'].includes(clean)) return clean;
  return 'UPI';
}

function createPaymentReference() {
  return `PAY-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString('hex').toUpperCase()}`;
}

async function recordPaidDoctorFeeInvoice(connection, { hospitalId, patientName, doctorName, amount, paymentMethod }) {
  const invoiceNumber = `INV-${Date.now().toString(36).toUpperCase().slice(-5)}-${randomBytes(2).toString('hex').toUpperCase()}`;
  const [founderRows] = await connection.execute(
    'SELECT id FROM admins WHERE hospital_id = ? ORDER BY is_founder DESC, id ASC LIMIT 1',
    [hospitalId]
  );
  const adminId = founderRows[0]?.id || 1;
  const service = `Doctor Fee · ${doctorName} (${paymentMethod})`.slice(0, 180);
  await connection.execute(
    "INSERT INTO invoices (admin_id, hospital_id, invoice_number, patient_name, service, amount, status) VALUES (?, ?, ?, ?, ?, ?, 'Paid')",
    [adminId, hospitalId, invoiceNumber, patientName.slice(0, 150), service, Number(amount || 0)]
  );
  return invoiceNumber;
}

app.post('/api/public/patient/appointments/:code/pay', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  if (!code || code.length > 32) return res.status(400).json({ message: 'Valid booking reference required.' });
  const paymentMethod = normalizePaymentMethod(req.body?.paymentMethod);

  let connection;
  try {
    await ensureAuthTables();
    await ensureDashboardTables();
    await ensureAppointmentsTable();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient to pay online.' });

    connection = await db.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT id, hospital_id, patient_name, doctor_name, consultation_fee, status, payment_status
       FROM appointments
       WHERE appointment_code = ? AND patient_account_id = ?
       LIMIT 1 FOR UPDATE`,
      [code, patient.id]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ message: 'Appointment not found.' });
    }
    const appt = rows[0];
    if (appt.status === 'Cancelled') {
      await connection.rollback();
      return res.status(400).json({ message: 'Cancelled appointments cannot be paid.' });
    }
    if (appt.payment_status === 'Paid' || appt.payment_status === 'Waived') {
      await connection.rollback();
      return res.status(400).json({ message: 'Doctor consultation fee is already settled for this appointment.' });
    }

    const feeNum = Number(appt.consultation_fee || 0);
    const nextPaymentStatus = feeNum === 0 ? 'Waived' : 'Paid';
    const nextPaymentMethod = feeNum === 0 ? 'Free / Govt Scheme' : paymentMethod;
    const paymentReference = feeNum === 0 ? null : createPaymentReference();

    await connection.execute(
      `UPDATE appointments
       SET payment_status = ?, payment_method = ?, payment_reference = ?, paid_at = IF(? = 'Paid', NOW(), NULL)
       WHERE id = ?`,
      [nextPaymentStatus, nextPaymentMethod, paymentReference, nextPaymentStatus, appt.id]
    );
    if (nextPaymentStatus === 'Paid') {
      await recordPaidDoctorFeeInvoice(connection, {
        hospitalId: appt.hospital_id,
        patientName: appt.patient_name,
        doctorName: appt.doctor_name,
        amount: feeNum,
        paymentMethod: nextPaymentMethod
      });
    }
    await connection.commit();

    res.json({
      id: code,
      consultationFee: appt.consultation_fee,
      paymentStatus: nextPaymentStatus,
      paymentMethod: nextPaymentMethod,
      paymentReference,
      message: nextPaymentStatus === 'Paid'
        ? `Doctor fee ₹${feeNum.toLocaleString('en-IN')} paid successfully via ${nextPaymentMethod}.`
        : 'Consultation is free (waived).'
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Patient appointment payment error:', error.message);
    res.status(500).json({ message: 'Could not process doctor fee payment.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/public/appointments', async (req, res) => {
  const body = req.body || {};
  const hospitalId = Number(body.hospitalId);
  const patient = typeof body.patient === 'string' ? body.patient.trim() : '';
  const patientPhone = normalizeMobilePhone(body.patientPhone);
  const doctorId = Number(body.doctorId);
  const appointmentType = body.appointmentType === 'emergency' ? 'emergency' : 'appointment';
  const date = body.date;
  const time = body.time;
  const rawAge = body.patientAge === '' || body.patientAge === null || body.patientAge === undefined ? null : Number(body.patientAge);
  const patientAge = Number.isInteger(rawAge) && rawAge >= 0 && rawAge <= 130 ? rawAge : null;
  const rawGender = typeof body.patientGender === 'string' ? body.patientGender.toLowerCase().trim() : '';
  const patientGender = ['male', 'female', 'other'].includes(rawGender) ? rawGender : 'other';
  const conditionDetails = typeof body.conditionDetails === 'string' ? body.conditionDetails.trim().slice(0, 5000) : '';
  const payNow = Boolean(body.payNow);
  const requestedMethod = normalizePaymentMethod(body.paymentMethod);

  if (!Number.isInteger(hospitalId) || hospitalId < 1 || !patient || patient.length > 150 ||
      !Number.isInteger(doctorId) || doctorId < 1 ||
      (appointmentType === 'appointment' && (!validDate(date) || !validTime(time)))) {
    return res.status(400).json({ message: 'Hospital, patient, doctor, valid date and time are required.' });
  }
  if (patientPhone && !validMobilePhone(patientPhone)) {
    return res.status(400).json({ message: 'Enter a valid mobile number in +country code format.' });
  }
  if (body.patientAge !== '' && body.patientAge !== null && body.patientAge !== undefined && patientAge === null) {
    return res.status(400).json({ message: 'Enter a valid patient age (0–130).' });
  }
  let connection;
  try {
    await ensureAuthTables();
    await ensureDashboardTables();
    await ensurePatientsTable();
    await ensureAppointmentsTable();
    const loggedInPatient = await getPatientForToken(getPatientSessionToken(req));
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [doctorRows] = await connection.execute(`
      SELECT doctors.name, doctors.hospital_id, doctors.service_type, doctors.consultation_fee,
             doctors.employment_status, departments.name AS department, hospitals.name AS hospital_name
      FROM doctors
      INNER JOIN departments ON departments.id = doctors.department_id
      INNER JOIN hospitals ON hospitals.id = doctors.hospital_id
      WHERE doctors.id = ? AND doctors.hospital_id = ? AND departments.hospital_id = ? AND hospitals.active = 1 AND doctors.employment_status = 'active'
      LIMIT 1
    `, [doctorId, hospitalId, hospitalId]);
    if (!doctorRows.length) {
      await connection.rollback();
      return res.status(400).json({ message: 'This doctor is not available at the selected hospital.' });
    }
    if (doctorRows[0].service_type !== appointmentType) {
      await connection.rollback();
      return res.status(400).json({ message: appointmentType === 'emergency'
        ? 'Please select an emergency doctor.'
        : 'Please select an appointment doctor.' });
    }
    const appointmentCode = `APT-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;
    const emergencyNow = appointmentType === 'emergency';
    const now = localNowDateTime();
    const appointmentDate = emergencyNow ? now.date : date;
    const appointmentTime = emergencyNow ? now.time : time;
    const effectivePhone = patientPhone || (loggedInPatient ? loggedInPatient.mobile_phone : '');

    const feeNum = Number(doctorRows[0].consultation_fee || 0);
    const paymentStatus = feeNum === 0 ? 'Waived' : payNow ? 'Paid' : 'Unpaid';
    const paymentMethod = feeNum === 0 ? 'Free / Govt Scheme' : payNow ? requestedMethod : 'Pay at Desk';
    const paymentReference = paymentStatus === 'Paid' ? createPaymentReference() : null;

    await connection.execute(`
      INSERT INTO appointments
      (appointment_code, hospital_id, patient_account_id, admin_id, patient_name, patient_phone, sms_consent, doctor_name, department, appointment_type, consultation_fee, payment_status, payment_method, payment_reference, paid_at, appointment_date, appointment_time, status)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, IF(? = 'Paid', NOW(), NULL), ?, ?, 'Pending')
    `, [
      appointmentCode, hospitalId, loggedInPatient ? loggedInPatient.id : null, patient,
      effectivePhone || null, effectivePhone ? 1 : 0,
      doctorRows[0].name, doctorRows[0].department, appointmentType, doctorRows[0].consultation_fee,
      paymentStatus, paymentMethod, paymentReference, paymentStatus,
      appointmentDate, appointmentTime
    ]);
    const [patInsert] = await connection.execute(
      `INSERT INTO patients
       (admin_id, hospital_id, name, age, gender, phone, condition_details, assigned_doctor_id, patient_message)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        hospitalId,
        patient.slice(0, 100),
        patientAge,
        patientGender,
        effectivePhone || null,
        conditionDetails || null,
        doctorId,
        `Online booking (${appointmentCode}) via Patient Portal`
      ]
    );
    if (paymentStatus === 'Paid') {
      await recordPaidDoctorFeeInvoice(connection, {
        hospitalId,
        patientName: patient,
        doctorName: doctorRows[0].name,
        amount: feeNum,
        paymentMethod
      });
    }
    await connection.commit();

    res.status(201).json({
      id: appointmentCode,
      hospitalId,
      hospitalName: doctorRows[0].hospital_name,
      patient,
      doctor: doctorRows[0].name,
      department: doctorRows[0].department,
      date: appointmentDate,
      time: appointmentTime,
      appointmentType,
      consultationFee: doctorRows[0].consultation_fee,
      paymentStatus,
      paymentMethod,
      paymentReference,
      patientRecordId: patInsert.insertId,
      status: 'Pending'
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Public appointment booking error:', error.message);
    res.status(500).json({ message: 'Appointment could not be booked.' });
  } finally {
    if (connection) connection.release();
  }
});

app.use('/api', requireAdmin);

app.get('/api/auth/profile', (req, res) => res.json({ admin: publicAdmin(req.admin) }));

app.patch('/api/auth/profile', async (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!name || name.length > 100 || email.length > 150 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: 'Enter a name and valid email address.' });
  }
  try {
    await db.execute('UPDATE admins SET name = ?, email = ? WHERE id = ?', [name, email, req.admin.id]);
    res.json({ admin: publicAdmin({ ...req.admin, name, email }) });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Another admin already uses this email.' });
    console.error('Admin profile update error:', error.message);
    res.status(500).json({ message: 'Could not save this profile.' });
  }
});

app.post('/api/auth/password', async (req, res) => {
  const currentPassword = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (newPassword.length < 10 || newPassword.length > 200) {
    return res.status(400).json({ message: 'New password must be between 10 and 200 characters.' });
  }
  let connection;
  try {
    const [rows] = await db.execute('SELECT password_hash FROM admins WHERE id = ? LIMIT 1', [req.admin.id]);
    if (!rows.length || !(await verifyPassword(currentPassword, rows[0].password_hash))) {
      return res.status(401).json({ message: 'Current password is incorrect.' });
    }
    const passwordHash = await hashPassword(newPassword);
    connection = await db.getConnection();
    await connection.beginTransaction();
    await connection.execute('UPDATE admins SET password_hash = ? WHERE id = ?', [passwordHash, req.admin.id]);
    await connection.execute('DELETE FROM admin_sessions WHERE admin_id = ?', [req.admin.id]);
    const token = await createAdminSession(connection, req.admin.id);
    await connection.commit();
    setSessionCookie(res, token);
    res.json({ success: true });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Admin password update error:', error.message);
    res.status(500).json({ message: 'Could not update the password.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/auth/hospital-pin', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const newPin = normalizeStaffPin(req.body?.newPin);
  const revokeOtherSessions = req.body?.revokeOtherSessions !== false;
  if (!validStaffPin(newPin)) {
    return res.status(400).json({ message: 'Hospital Staff PIN must be 4 to 20 characters with no spaces.' });
  }

  let connection;
  try {
    const hospitalId = req.admin.hospital_id;
    const pinHash = await hashPassword(newPin);
    connection = await db.getConnection();
    await connection.beginTransaction();
    await connection.execute(
      'UPDATE hospitals SET staff_pin_hash = ?, pin_updated_at = NOW() WHERE id = ?',
      [pinHash, hospitalId]
    );
    if (revokeOtherSessions) {
      await connection.execute(
        'DELETE FROM admin_sessions WHERE admin_id IN (SELECT id FROM admins WHERE hospital_id = ? AND id <> ?)',
        [hospitalId, req.admin.id]
      );
      await connection.execute(
        'DELETE FROM admin_login_challenges WHERE admin_id IN (SELECT id FROM admins WHERE hospital_id = ? AND id <> ?)',
        [hospitalId, req.admin.id]
      );
    }
    await connection.commit();
    res.json({
      success: true,
      pinConfigured: true,
      revokedOtherSessions: revokeOtherSessions,
      message: revokeOtherSessions
        ? 'Hospital Staff PIN updated. All other active staff sessions were signed out and need the new PIN.'
        : 'Hospital Staff PIN updated.'
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Hospital PIN update error:', error.message);
    res.status(500).json({ message: 'Could not update the Hospital Staff PIN.' });
  } finally {
    if (connection) connection.release();
  }
});

app.get('/api/admins', async (req, res) => {
  try {
    if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
    const [admins] = await db.execute(
      `SELECT id, name, email, mobile_phone AS phone, role, is_founder AS isFounder, status,
              revoked_at AS revokedAt, created_at AS createdAt
       FROM admins
       WHERE hospital_id = ?
       ORDER BY is_founder DESC, created_at ASC, id ASC`,
      [req.admin.hospital_id || 1]
    );
    res.json(admins.map((a) => ({ ...a, isFounder: Boolean(a.isFounder) })));
  } catch (error) {
    console.error('Admin list error:', error.message);
    res.status(500).json({ message: 'Could not load staff accounts.' });
  }
});

app.post('/api/admins', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const phone = normalizeMobilePhone(req.body?.phone);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  const role = normalizeStaffRole(req.body?.role || 'Doctor');
  if (!validAdminDetails(name, email, phone, password)) {
    return res.status(400).json({ message: 'Enter a name, valid email, 10-digit mobile number, and password with at least 6 characters.' });
  }
  try {
    const hospitalId = req.admin?.hospital_id || 1;
    const passwordHash = await hashPassword(password);
    const [result] = await db.execute(
      "INSERT INTO admins (name, email, mobile_phone, hospital_id, role, is_founder, status, password_hash) VALUES (?, ?, ?, ?, ?, 0, 'active', ?)",
      [name, email, phone, hospitalId, role, passwordHash]
    );
    await linkDoctorProfileToAdmin(db, hospitalId, result.insertId, name, role);
    res.status(201).json({
      id: result.insertId,
      name,
      email,
      phone,
      role,
      isFounder: false,
      status: 'active',
      hospitalId
    });
  } catch (error) {
    if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'A staff account already uses this email or mobile number.' });
    console.error('Admin creation error:', error.message);
    res.status(500).json({ message: 'Could not create this staff account.' });
  }
});

app.patch('/api/admins/:id/status', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const targetId = Number(req.params.id);
  const nextStatus = req.body?.status === 'revoked' ? 'revoked' : req.body?.status === 'active' ? 'active' : '';
  if (!Number.isInteger(targetId) || targetId <= 0 || !nextStatus) {
    return res.status(400).json({ message: 'Specify a valid staff account and status (active or revoked).' });
  }
  if (targetId === Number(req.admin.id)) {
    return res.status(400).json({ message: 'Main Founder account cannot be revoked.' });
  }

  let connection;
  try {
    connection = await db.getConnection();
    const [rows] = await connection.execute(
      'SELECT id, name, email, mobile_phone AS phone, role, is_founder, status FROM admins WHERE id = ? AND hospital_id = ? LIMIT 1',
      [targetId, req.admin.hospital_id]
    );
    if (!rows.length) {
      return res.status(404).json({ message: 'Staff account not found in your hospital.' });
    }
    const target = rows[0];
    if (target.is_founder) {
      return res.status(400).json({ message: 'Main Founder account cannot be revoked.' });
    }

    await connection.beginTransaction();
    if (nextStatus === 'revoked') {
      await connection.execute(
        "UPDATE admins SET status = 'revoked', revoked_at = NOW(), revoked_by = ? WHERE id = ? AND hospital_id = ?",
        [req.admin.id, targetId, req.admin.hospital_id]
      );
      await connection.execute('DELETE FROM admin_sessions WHERE admin_id = ?', [targetId]);
      await connection.execute('DELETE FROM admin_login_challenges WHERE admin_id = ?', [targetId]);
    } else {
      await connection.execute(
        "UPDATE admins SET status = 'active', revoked_at = NULL, revoked_by = NULL WHERE id = ? AND hospital_id = ?",
        [targetId, req.admin.hospital_id]
      );
    }
    await syncDoctorArchiveWithAdminStatus(connection, req.admin.hospital_id, target, nextStatus);
    await connection.commit();

    res.json({
      id: target.id,
      name: target.name,
      email: target.email,
      phone: target.phone,
      role: target.role,
      isFounder: false,
      status: nextStatus,
      message: nextStatus === 'revoked'
        ? 'Staff access revoked immediately and all active sessions were terminated.'
        : 'Staff permission restored by the Main Founder.'
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Staff status update error:', error.message);
    res.status(500).json({ message: 'Could not update staff access permission.' });
  } finally {
    if (connection) connection.release();
  }
});

const defaultDepartments = [
  ['Cardiology', 'Heart care, diagnostics and treatment.', '♡', 'teal', 8, 124, 1],
  ['Neurology', 'Brain, spine and nervous system care.', '⌁', 'blue', 6, 86, 2],
  ['Orthopedics', 'Bone, joint and muscle treatment.', '✚', 'orange', 7, 102, 3],
  ['Pediatrics', 'Medical care for infants and children.', '♧', 'purple', 5, 74, 4],
  ['Dermatology', 'Skin, hair and nail health services.', '◉', 'teal', 4, 63, 5],
  ['General Medicine', 'Primary and preventive healthcare.', '＋', 'blue', 9, 156, 6]
];

const defaultDoctors = [
  ['Dr. Arjun Mehta', 'Cardiology', 'AM', 'mint', 24, 'Available', '12 years', 'emergency', 500],
  ['Dr. Ritu Malhotra', 'Cardiology', 'RM', 'rose', 19, 'Available', '10 years', 'appointment', 400],
  ['Dr. Priya Nair', 'Neurology', 'PN', 'blue', 18, 'Available', '9 years', 'appointment', 450],
  ['Dr. Kabir Rao', 'Orthopedics', 'KR', 'peach', 21, 'In consultation', '15 years', 'appointment', 350],
  ['Dr. Sara Khan', 'General Medicine', 'SK', 'lavender', 16, 'Available', '8 years', 'appointment', 300],
  ['Dr. Sameer Kulkarni', 'General Medicine', 'SK', 'blue', 22, 'Available', '11 years', 'emergency', 500],
  ['Dr. Neha Kapoor', 'Dermatology', 'NK', 'rose', 20, 'In consultation', '11 years', 'appointment', 350],
  ['Dr. Vikram Shah', 'Pediatrics', 'VS', 'blue', 14, 'Available', '7 years', 'appointment', 300]
];

const defaultGovDoctors = [
  ['Dr. S. K. Tiwari', 'General Medicine', 'ST', 'blue', 42, 'Available', '16 years', 'emergency', 0],
  ['Dr. Alok Chaturvedi', 'General Medicine', 'AC', 'mint', 36, 'Available', '11 years', 'appointment', 20],
  ['Dr. Rajeshwari Devi', 'Pediatrics', 'RD', 'mint', 38, 'Available', '14 years', 'appointment', 20],
  ['Dr. R. P. Verma', 'Orthopedics', 'RV', 'peach', 31, 'Available', '18 years', 'appointment', 20],
  ['Dr. Anjali Mishra', 'Cardiology', 'AM', 'lavender', 29, 'Available', '12 years', 'appointment', 20],
  ['Dr. Pradeep Maurya', 'Cardiology', 'PM', 'rose', 25, 'Available', '10 years', 'emergency', 0],
  ['Dr. Farhan Ahmad', 'Neurology', 'FA', 'blue', 24, 'In consultation', '11 years', 'appointment', 20],
  ['Dr. Sunita Yadav', 'Dermatology', 'SY', 'rose', 27, 'Available', '9 years', 'appointment', 20]
];

const kgmuDoctors = [
  ['Prof. R. K. Dixit', 'Cardiology', 'RD', 'mint', 64, 'Available', '22 years', 'appointment', 20],
  ['Dr. Shalini Gupta', 'Cardiology', 'SG', 'rose', 41, 'Available', '14 years', 'emergency', 0],
  ['Prof. A. K. Verma', 'Neurology', 'AV', 'blue', 52, 'Available', '19 years', 'appointment', 20],
  ['Dr. Mohd. Tariq', 'Orthopedics', 'MT', 'peach', 48, 'In consultation', '15 years', 'appointment', 20],
  ['Dr. Pooja Rastogi', 'Pediatrics', 'PR', 'lavender', 55, 'Available', '13 years', 'appointment', 20],
  ['Dr. Neetu Verma', 'Dermatology', 'NV', 'rose', 39, 'Available', '11 years', 'appointment', 20],
  ['Dr. Vivek Agarwal', 'General Medicine', 'VA', 'blue', 73, 'Available', '17 years', 'emergency', 0],
  ['Dr. Ashish Tandon', 'General Medicine', 'AT', 'mint', 58, 'Available', '12 years', 'appointment', 20]
];

const bhuDoctors = [
  ['Prof. O. P. Upadhyay', 'Cardiology', 'OU', 'mint', 59, 'Available', '21 years', 'appointment', 20],
  ['Dr. Kavita Rai', 'Cardiology', 'KR', 'rose', 37, 'Available', '13 years', 'emergency', 0],
  ['Dr. Saurabh Rai', 'Neurology', 'SR', 'blue', 45, 'Available', '15 years', 'appointment', 20],
  ['Dr. Arvind Dubey', 'Orthopedics', 'AD', 'peach', 49, 'In consultation', '16 years', 'appointment', 20],
  ['Dr. Vandana Tripathi', 'Pediatrics', 'VT', 'lavender', 53, 'Available', '14 years', 'appointment', 20],
  ['Dr. Reena Jaiswal', 'Dermatology', 'RJ', 'rose', 34, 'Available', '10 years', 'appointment', 20],
  ['Dr. Manoj Pandey', 'General Medicine', 'MP', 'blue', 68, 'Available', '18 years', 'emergency', 0],
  ['Dr. Harshvardhan Singh', 'General Medicine', 'HS', 'mint', 44, 'Available', '11 years', 'appointment', 20]
];

const defaultInvoices = [
  ['INV-2038', 'Aanya Sharma', 'Consultation · Cardiology', 1500, 'Paid'],
  ['INV-2037', 'Rohan Verma', 'Diagnostic · Neurology', 2800, 'Pending'],
  ['INV-2036', 'Meera Iyer', 'Consultation · Orthopedics', 1200, 'Paid'],
  ['INV-2035', 'Dev Patel', 'Consultation · General Medicine', 900, 'Paid'],
  ['INV-2034', 'Ishita Das', 'Treatment · Dermatology', 2100, 'Pending']
];

async function ensureAppointmentsTable() {
  await ensureDatabaseExists();
  if (!appointmentsTableReady) {
    appointmentsTableReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS appointments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          appointment_code VARCHAR(32) NOT NULL,
          patient_name VARCHAR(150) NOT NULL,
          patient_phone VARCHAR(20) NULL,
          sms_consent TINYINT(1) NOT NULL DEFAULT 0,
          doctor_name VARCHAR(150) NOT NULL,
          department VARCHAR(100) NOT NULL,
          appointment_date DATE NOT NULL,
          appointment_time TIME NOT NULL,
          status ENUM('Pending', 'Confirmed', 'Cancelled') NOT NULL DEFAULT 'Pending',
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_appointment_code (appointment_code),
          KEY idx_appointments_date_time (appointment_date, appointment_time)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      const [phoneColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'patient_phone'");
      if (!phoneColumns.length) await db.query('ALTER TABLE appointments ADD COLUMN patient_phone VARCHAR(20) NULL AFTER patient_name');
      const [consentColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'sms_consent'");
      if (!consentColumns.length) await db.query('ALTER TABLE appointments ADD COLUMN sms_consent TINYINT(1) NOT NULL DEFAULT 0 AFTER patient_phone');
      const [adminColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'admin_id'");
      if (!adminColumns.length) {
        await db.query('ALTER TABLE appointments ADD COLUMN admin_id BIGINT UNSIGNED NULL AFTER id');
        await db.query('ALTER TABLE appointments ADD KEY idx_appointments_admin (admin_id)');
      }
      const [hospitalColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'hospital_id'");
      if (!hospitalColumns.length) {
        await db.query('ALTER TABLE appointments ADD COLUMN hospital_id BIGINT UNSIGNED NULL AFTER admin_id');
        await db.query('ALTER TABLE appointments ADD KEY idx_appointments_hospital (hospital_id)');
      }
      const [patientAccountColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'patient_account_id'");
      if (!patientAccountColumns.length) {
        await db.query('ALTER TABLE appointments ADD COLUMN patient_account_id BIGINT UNSIGNED NULL AFTER hospital_id');
        await db.query('ALTER TABLE appointments ADD KEY idx_appointments_patient_account (patient_account_id)');
      }
      const [appointmentTypeColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'appointment_type'");
      if (!appointmentTypeColumns.length) await db.query("ALTER TABLE appointments ADD COLUMN appointment_type ENUM('appointment','emergency') NOT NULL DEFAULT 'appointment' AFTER department");
      const [appointmentFeeColumns] = await db.query("SHOW COLUMNS FROM appointments LIKE 'consultation_fee'");
      if (!appointmentFeeColumns.length) await db.query('ALTER TABLE appointments ADD COLUMN consultation_fee DECIMAL(10,2) UNSIGNED NOT NULL DEFAULT 0 AFTER appointment_type');
      const [payStatusCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'payment_status'");
      if (!payStatusCols.length) await db.query("ALTER TABLE appointments ADD COLUMN payment_status ENUM('Unpaid', 'Paid', 'Waived') NOT NULL DEFAULT 'Unpaid' AFTER consultation_fee");
      const [payMethodCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'payment_method'");
      if (!payMethodCols.length) await db.query('ALTER TABLE appointments ADD COLUMN payment_method VARCHAR(40) NULL AFTER payment_status');
      const [payRefCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'payment_reference'");
      if (!payRefCols.length) await db.query('ALTER TABLE appointments ADD COLUMN payment_reference VARCHAR(64) NULL AFTER payment_method');
      const [paidAtCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'paid_at'");
      if (!paidAtCols.length) await db.query('ALTER TABLE appointments ADD COLUMN paid_at TIMESTAMP NULL AFTER payment_reference');
      await db.query('UPDATE appointments SET admin_id = 1 WHERE admin_id IS NULL');
      await db.query('UPDATE appointments SET hospital_id = 1 WHERE hospital_id IS NULL');

      await db.query(`
        CREATE TABLE IF NOT EXISTS appointment_sms_notifications (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          appointment_id BIGINT UNSIGNED NOT NULL,
          notification_type ENUM('confirmation', 'reminder') NOT NULL,
          to_phone VARCHAR(20) NOT NULL,
          message_body VARCHAR(1000) NOT NULL,
          scheduled_at DATETIME NOT NULL,
          status ENUM('pending', 'sending', 'sent', 'failed', 'simulated') NOT NULL DEFAULT 'pending',
          attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
          next_attempt_at DATETIME NULL,
          last_error VARCHAR(255) NULL,
          provider_message_sid VARCHAR(64) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          sent_at DATETIME NULL,
          PRIMARY KEY (id),
          UNIQUE KEY unique_appointment_notification (appointment_id, notification_type),
          KEY idx_due_appointment_sms (status, scheduled_at, next_attempt_at),
          CONSTRAINT fk_appointment_sms_appointment FOREIGN KEY (appointment_id) REFERENCES appointments(id)
            ON UPDATE CASCADE ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [notificationStatusColumns] = await db.query("SHOW COLUMNS FROM appointment_sms_notifications LIKE 'status'");
      if (notificationStatusColumns.length && !notificationStatusColumns[0].Type.includes("'simulated'")) {
        await db.query(`
          ALTER TABLE appointment_sms_notifications
          MODIFY COLUMN status ENUM('pending', 'sending', 'sent', 'failed', 'simulated')
          NOT NULL DEFAULT 'pending'
        `);
      }
    })().catch((error) => {
      appointmentsTableReady = null;
      throw error;
    });
  }
  await appointmentsTableReady;
}

let smsNotificationSweepRunning = false;

async function deliverAppointmentSms(notificationId) {
  if (!isTwilioMessagingConfigured()) return { status: 'queued' };

  const [claim] = await db.execute(`
    UPDATE appointment_sms_notifications
    SET status = 'sending', attempts = attempts + 1, next_attempt_at = NULL, last_error = NULL
    WHERE id = ? AND status = 'pending' AND scheduled_at <= NOW()
      AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
  `, [notificationId]);
  if (!claim.affectedRows) return { status: 'queued' };

  const [rows] = await db.execute(`
    SELECT to_phone, message_body, attempts
    FROM appointment_sms_notifications
    WHERE id = ? AND status = 'sending'
    LIMIT 1
  `, [notificationId]);
  if (!rows.length) return { status: 'queued' };

  try {
    const result = await sendSmsMessage(rows[0].to_phone, rows[0].message_body);
    await db.execute(`
      UPDATE appointment_sms_notifications
      SET status = 'sent', provider_message_sid = ?, sent_at = NOW(), last_error = NULL
      WHERE id = ?
    `, [result.sid, notificationId]);
    return { status: 'sent', providerStatus: result.providerStatus };
  } catch (error) {
    const attempts = Number(rows[0].attempts);
    const canRetry = attempts < 6;
    const retryDelayMinutes = Math.min(60, 2 ** attempts);
    const nextAttemptAt = canRetry ? new Date(Date.now() + retryDelayMinutes * 60 * 1000) : null;
    await db.execute(`
      UPDATE appointment_sms_notifications
      SET status = ?, next_attempt_at = ?, last_error = ?
      WHERE id = ?
    `, [canRetry ? 'pending' : 'failed', nextAttemptAt, String(error.message || 'SMS provider error').slice(0, 255), notificationId]);
    console.error(`Appointment SMS delivery failed for notification ${notificationId}: ${error.message}`);
    return { status: canRetry ? 'queued' : 'failed' };
  }
}

async function processDueAppointmentSms() {
  if (smsNotificationSweepRunning || !isTwilioMessagingConfigured()) return;
  smsNotificationSweepRunning = true;
  try {
    await ensureAppointmentsTable();
    await db.execute(`
      UPDATE appointment_sms_notifications
      SET status = IF(attempts >= 6, 'failed', 'pending'),
        next_attempt_at = IF(attempts >= 6, NULL, NOW()),
        last_error = 'Recovered after interrupted send.'
      WHERE status = 'sending' AND updated_at < DATE_SUB(NOW(), INTERVAL 10 MINUTE)
    `);
    const [rows] = await db.query(`
      SELECT notifications.id
      FROM appointment_sms_notifications AS notifications
      INNER JOIN appointments ON appointments.id = notifications.appointment_id
      WHERE notifications.status = 'pending'
        AND notifications.scheduled_at <= NOW()
        AND (notifications.next_attempt_at IS NULL OR notifications.next_attempt_at <= NOW())
        AND notifications.attempts < 6
        AND appointments.sms_consent = 1
        AND appointments.status <> 'Cancelled'
        AND (notifications.notification_type = 'confirmation'
          OR TIMESTAMP(appointments.appointment_date, appointments.appointment_time) > NOW())
      ORDER BY notifications.scheduled_at, notifications.id
      LIMIT 20
    `);
    for (const row of rows) await deliverAppointmentSms(row.id);
  } catch (error) {
    console.error(`Appointment SMS queue check failed: ${error.message}`);
  } finally {
    smsNotificationSweepRunning = false;
  }
}

function startAppointmentSmsWorker() {
  const timer = setInterval(processDueAppointmentSms, 15000);
  timer.unref();
  processDueAppointmentSms();
}

async function seedHospitalDefaults(connection, hospitalId) {
  const [[hospitalRow]] = await connection.query(
    'SELECT name, hospital_type FROM hospitals WHERE id = ? LIMIT 1',
    [hospitalId]
  );
  const hospitalName = String(hospitalRow?.name || '');
  const isGov = hospitalRow?.hospital_type === 'government';

  const [[departmentStats]] = await connection.query(
    'SELECT COUNT(*) AS total FROM departments WHERE hospital_id = ?',
    [hospitalId]
  );
  if (Number(departmentStats.total) === 0) {
    for (const department of defaultDepartments) {
      await connection.execute(`
        INSERT INTO departments (hospital_id, name, description, icon, color, doctor_count, patient_count, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, [hospitalId, ...department]);
    }
  }

  const [departmentRows] = await connection.query(
    'SELECT id, name FROM departments WHERE hospital_id = ?',
    [hospitalId]
  );
  const departmentIds = new Map(departmentRows.map((department) => [department.name, department.id]));
  const roster = hospitalName.includes('KGMU')
    ? kgmuDoctors
    : hospitalName.includes('BHU')
      ? bhuDoctors
      : isGov
        ? defaultGovDoctors
        : defaultDoctors;

  for (const [name, department, initials, color, patients, status, experience, serviceType, fee] of roster) {
    const departmentId = departmentIds.get(department);
    if (!departmentId) continue;
    await connection.execute(`
      INSERT IGNORE INTO doctors (hospital_id, name, department_id, initials, color, patient_count, status, experience, service_type, consultation_fee)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [hospitalId, name, departmentId, initials, color, patients, status, experience, serviceType, fee]);
  }
}

async function ensureDashboardTables() {
  await ensureDatabaseExists();
  if (!dashboardTablesReady) {
    dashboardTablesReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS departments (
          id INT UNSIGNED NOT NULL AUTO_INCREMENT,
          hospital_id BIGINT UNSIGNED NULL,
          name VARCHAR(100) NOT NULL,
          description VARCHAR(255) NOT NULL,
          icon VARCHAR(32) NOT NULL DEFAULT '＋',
          color VARCHAR(20) NOT NULL DEFAULT 'blue',
          doctor_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
          patient_count INT UNSIGNED NOT NULL DEFAULT 0,
          sort_order TINYINT UNSIGNED NOT NULL DEFAULT 0,
          PRIMARY KEY (id),
          UNIQUE KEY unique_department_name (name)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS doctors (
          id INT UNSIGNED NOT NULL AUTO_INCREMENT,
          hospital_id BIGINT UNSIGNED NULL,
          name VARCHAR(150) NOT NULL,
          department_id INT UNSIGNED NOT NULL,
          initials VARCHAR(10) NOT NULL,
          color VARCHAR(20) NOT NULL DEFAULT 'mint',
          patient_count INT UNSIGNED NOT NULL DEFAULT 0,
          status ENUM('Available', 'In consultation') NOT NULL DEFAULT 'Available',
          experience VARCHAR(50) NOT NULL DEFAULT '',
          PRIMARY KEY (id),
          UNIQUE KEY unique_doctor_name (name),
          CONSTRAINT fk_doctors_department FOREIGN KEY (department_id) REFERENCES departments(id)
            ON UPDATE CASCADE ON DELETE RESTRICT
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [departmentColumns] = await db.query("SHOW COLUMNS FROM departments LIKE 'hospital_id'");
      if (!departmentColumns.length) await db.query('ALTER TABLE departments ADD COLUMN hospital_id BIGINT UNSIGNED NULL AFTER id');
      await db.query('UPDATE departments SET hospital_id = 1 WHERE hospital_id IS NULL');
      const [doctorColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'hospital_id'");
      if (!doctorColumns.length) await db.query('ALTER TABLE doctors ADD COLUMN hospital_id BIGINT UNSIGNED NULL AFTER id');
      await db.query('UPDATE doctors SET hospital_id = 1 WHERE hospital_id IS NULL');
      const [doctorTypeColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'service_type'");
      if (!doctorTypeColumns.length) await db.query("ALTER TABLE doctors ADD COLUMN service_type ENUM('appointment','emergency') NOT NULL DEFAULT 'appointment' AFTER experience");
      const [consultationFeeColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'consultation_fee'");
      if (!consultationFeeColumns.length) await db.query('ALTER TABLE doctors ADD COLUMN consultation_fee DECIMAL(10,2) UNSIGNED NOT NULL DEFAULT 0 AFTER service_type');
      const [doctorAdminColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'admin_id'");
      if (!doctorAdminColumns.length) await db.query('ALTER TABLE doctors ADD COLUMN admin_id BIGINT UNSIGNED NULL AFTER hospital_id');
      const [employmentStatusColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'employment_status'");
      if (!employmentStatusColumns.length) await db.query("ALTER TABLE doctors ADD COLUMN employment_status ENUM('active', 'departed') NOT NULL DEFAULT 'active' AFTER consultation_fee");
      const [leftAtColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'left_at'");
      if (!leftAtColumns.length) await db.query('ALTER TABLE doctors ADD COLUMN left_at TIMESTAMP NULL AFTER employment_status');
      const [leftReasonColumns] = await db.query("SHOW COLUMNS FROM doctors LIKE 'left_reason'");
      if (!leftReasonColumns.length) await db.query('ALTER TABLE doctors ADD COLUMN left_reason VARCHAR(255) NULL AFTER left_at');
      const [departmentIndexes] = await db.query("SHOW INDEX FROM departments WHERE Key_name = 'unique_department_name'");
      if (departmentIndexes.length) await db.query('ALTER TABLE departments DROP INDEX unique_department_name');
      const [departmentHospitalIndexes] = await db.query("SHOW INDEX FROM departments WHERE Key_name = 'unique_department_hospital_name'");
      if (!departmentHospitalIndexes.length) await db.query('ALTER TABLE departments ADD UNIQUE KEY unique_department_hospital_name (hospital_id, name)');
      const [doctorIndexes] = await db.query("SHOW INDEX FROM doctors WHERE Key_name = 'unique_doctor_name'");
      if (doctorIndexes.length) await db.query('ALTER TABLE doctors DROP INDEX unique_doctor_name');
      const [doctorHospitalIndexes] = await db.query("SHOW INDEX FROM doctors WHERE Key_name = 'unique_doctor_hospital_name'");
      if (!doctorHospitalIndexes.length) await db.query('ALTER TABLE doctors ADD UNIQUE KEY unique_doctor_hospital_name (hospital_id, name)');
      await db.query(`
        CREATE TABLE IF NOT EXISTS invoices (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          admin_id BIGINT UNSIGNED NULL,
          hospital_id BIGINT UNSIGNED NULL,
          invoice_number VARCHAR(32) NOT NULL,
          patient_name VARCHAR(150) NOT NULL,
          service VARCHAR(180) NOT NULL,
          amount DECIMAL(12, 2) UNSIGNED NOT NULL,
          status ENUM('Paid', 'Pending', 'Cancelled') NOT NULL DEFAULT 'Pending',
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_invoice_number (invoice_number),
          KEY idx_invoices_admin (admin_id),
          KEY idx_invoices_created_status (created_at, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      const [invAdminColumns] = await db.query("SHOW COLUMNS FROM invoices LIKE 'admin_id'");
      if (!invAdminColumns.length) {
        await db.query('ALTER TABLE invoices ADD COLUMN admin_id BIGINT UNSIGNED NULL AFTER id');
        await db.query('ALTER TABLE invoices ADD KEY idx_invoices_admin (admin_id)');
      }
      const [invHospitalColumns] = await db.query("SHOW COLUMNS FROM invoices LIKE 'hospital_id'");
      if (!invHospitalColumns.length) {
        await db.query('ALTER TABLE invoices ADD COLUMN hospital_id BIGINT UNSIGNED NULL AFTER admin_id');
        await db.query('ALTER TABLE invoices ADD KEY idx_invoices_hospital (hospital_id)');
      }
      await db.query('UPDATE invoices SET admin_id = 1 WHERE admin_id IS NULL');
      await db.query('UPDATE invoices SET hospital_id = 1 WHERE hospital_id IS NULL');

      const connection = await db.getConnection();
      try {
        await connection.beginTransaction();
        const [hospitals] = await connection.query('SELECT id FROM hospitals WHERE active = 1');
        for (const hospital of hospitals) {
          await seedHospitalDefaults(connection, hospital.id);
        }

        const [[invoiceStats]] = await connection.query('SELECT COUNT(*) AS total FROM invoices');
        if (Number(invoiceStats.total) === 0) {
          for (const invoice of defaultInvoices) {
            await connection.execute(`
              INSERT INTO invoices (admin_id, hospital_id, invoice_number, patient_name, service, amount, status)
              VALUES (1, 1, ?, ?, ?, ?, ?)
            `, invoice);
          }
        }
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      } finally {
        connection.release();
      }
    })().catch((error) => {
      dashboardTablesReady = null;
      throw error;
    });
  }
  await dashboardTablesReady;
}

async function ensurePatientsTable() {
  await ensureDatabaseExists();
  if (!patientsTableReady) {
    patientsTableReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS patients (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(100) NOT NULL,
          age TINYINT UNSIGNED NULL,
          gender ENUM('male', 'female', 'other') NOT NULL,
          phone VARCHAR(20) NULL,
          condition_details TEXT NULL,
          assigned_doctor_id INT UNSIGNED NULL,
          patient_message TEXT NULL,
          doctor_instructions TEXT NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_patients_assigned_doctor (assigned_doctor_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);

      // Existing installations may already have a patients table. Add only the new fields.
      const [columns] = await db.query('SHOW COLUMNS FROM patients');
      const existingColumns = new Set(columns.map((column) => column.Field));
      if (!existingColumns.has('admin_id')) {
        await db.query('ALTER TABLE patients ADD COLUMN admin_id BIGINT UNSIGNED NULL AFTER id');
        await db.query('ALTER TABLE patients ADD KEY idx_patients_admin (admin_id)');
      }
      if (!existingColumns.has('hospital_id')) {
        await db.query('ALTER TABLE patients ADD COLUMN hospital_id BIGINT UNSIGNED NULL AFTER admin_id');
        await db.query('ALTER TABLE patients ADD KEY idx_patients_hospital (hospital_id)');
      }
      await db.query('UPDATE patients SET admin_id = 1 WHERE admin_id IS NULL');
      await db.query('UPDATE patients SET hospital_id = 1 WHERE hospital_id IS NULL');
      const migrations = [
        ['condition_details', 'TEXT NULL'],
        ['assigned_doctor_id', 'INT UNSIGNED NULL'],
        ['patient_message', 'TEXT NULL'],
        ['doctor_instructions', 'TEXT NULL'],
        ['created_at', 'TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP']
      ];
      for (const [columnName, definition] of migrations) {
        if (!existingColumns.has(columnName)) {
          await db.query(`ALTER TABLE patients ADD COLUMN ${columnName} ${definition}`);
        }
      }
    })().catch((error) => {
      patientsTableReady = null;
      throw error;
    });
  }
  await patientsTableReady;
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validTime(value) {
  return typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function localNowDateTime() {
  const now = new Date();
  const offset = now.getTimezoneOffset() * 60000;
  const local = new Date(now.getTime() - offset);
  return {
    date: local.toISOString().slice(0, 10),
    time: local.toISOString().slice(11, 16)
  };
}

// Check backend
app.get('/api/health', (req, res) => {
res.send('Hospital Management System Backend is running!');
});

// Check MySQL connection
app.get('/api/db-check', async (req, res) => {
try {
const [rows] = await db.query('SELECT DATABASE() AS databaseName');
res.json({
success: true,
message: 'MySQL connected successfully',
database: rows[0].databaseName
});
} catch (error) {
console.error('MySQL error:', error.message);
res.status(500).json({
success: false,
message: 'Database connection failed'
});
}
});

// Load departments stored in MySQL
app.get('/api/departments', async (req, res) => {
try {
await ensureDashboardTables();
const [rows] = await db.query(`
  SELECT id, name, description, icon, color, doctor_count AS doctors,
  patient_count AS patients
  FROM departments
  WHERE hospital_id = ?
  ORDER BY sort_order, name
`, [req.admin.hospital_id || 1]);
res.json(rows);
} catch (error) {
console.error('Departments error:', error.message);
res.status(500).json({ message: 'Departments load nahi ho paaye.' });
}
});

// List & add hospitals (authenticated staff/founders)
app.get('/api/hospitals', async (req, res) => {
  try {
    const rows = await fetchHospitalsWithFounders(req.admin?.hospital_id || 1);
    res.json(rows);
  } catch (error) {
    console.error('Hospitals fetch error:', error.message);
    res.status(500).json({ message: 'Hospitals could not be loaded.' });
  }
});

app.post('/api/hospitals', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const body = req.body || {};
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const hospitalType = body.hospitalType === 'government' ? 'government' : 'private';
  const address = typeof body.address === 'string' ? body.address.trim().slice(0, 255) : '';
  const city = typeof body.city === 'string' ? body.city.trim().slice(0, 100) : '';
  const state = typeof body.state === 'string' ? body.state.trim().slice(0, 100) : '';
  const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 20) : '';
  const facilityData = normalizeFacilitiesInput(body);
  const staffPin = normalizeStaffPin(body.staffPin);

  const founderName = typeof body.founderName === 'string' ? body.founderName.trim() : '';
  const founderEmail = typeof body.founderEmail === 'string' ? body.founderEmail.trim().toLowerCase() : '';
  const founderPhoneRaw = typeof body.founderPhone === 'string' ? body.founderPhone.trim() : '';
  const founderPhone = founderPhoneRaw ? normalizeMobilePhone(founderPhoneRaw) : '';
  const founderPassword = typeof body.founderPassword === 'string' ? body.founderPassword : '';
  const hasAnyFounderField = Boolean(founderName || founderEmail || founderPhoneRaw || founderPassword);

  if (!name || name.length > 150) {
    return res.status(400).json({ message: 'Hospital name is required (max 150 characters).' });
  }
  if (!validStaffPin(staffPin)) {
    return res.status(400).json({ message: 'Hospital Staff PIN must be 4 to 20 characters (no spaces).' });
  }
  if (hasAnyFounderField && !validAdminDetails(founderName, founderEmail, founderPhone, founderPassword)) {
    return res.status(400).json({ message: 'To create a Founder account for this hospital, enter valid Founder name, email, 10-digit mobile number, and password (min 6 chars).' });
  }

  let connection;
  try {
    await ensureAuthTables();
    await ensureDashboardTables();
    connection = await db.getConnection();

    const [dupHospital] = await connection.execute('SELECT id FROM hospitals WHERE name = ? LIMIT 1', [name]);
    if (dupHospital.length) {
      return res.status(409).json({ message: 'A hospital with this name already exists.' });
    }
    if (hasAnyFounderField) {
      const [dupAdmin] = await connection.execute(
        'SELECT id FROM admins WHERE email = ? OR mobile_phone = ? LIMIT 1',
        [founderEmail, founderPhone]
      );
      if (dupAdmin.length) {
        return res.status(409).json({ message: 'This Founder email or mobile number is already registered with another account.' });
      }
    }

    const staffPinHash = await hashPassword(staffPin);
    await connection.beginTransaction();
    const [hResult] = await connection.execute(
      'INSERT INTO hospitals (name, hospital_type, address, city, state, phone, facilities_text, total_beds, icu_beds, accreditation, about, staff_pin_hash, pin_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())',
      [name, hospitalType, address || null, city || null, state || null, phone || null, facilityData.facilitiesText, facilityData.totalBeds, facilityData.icuBeds, facilityData.accreditation, facilityData.about, staffPinHash]
    );
    const hospitalId = hResult.insertId;
    if (hasAnyFounderField) {
      const founderHash = await hashPassword(founderPassword);
      await connection.execute(
        "INSERT INTO admins (name, email, mobile_phone, hospital_id, role, is_founder, status, password_hash) VALUES (?, ?, ?, ?, 'Founder', 1, 'active', ?)",
        [founderName, founderEmail, founderPhone, hospitalId, founderHash]
      );
    }
    await seedHospitalDefaults(connection, hospitalId);
    await connection.commit();
    const allHospitals = await fetchHospitalsWithFounders(req.admin?.hospital_id || 1);
    const createdHospital = allHospitals.find((h) => Number(h.id) === Number(hospitalId)) || {
      id: hospitalId,
      name,
      hospitalType,
      address: address || null,
      city: city || null,
      state: state || null,
      phone: phone || null,
      facilities: facilityData.facilities,
      totalBeds: facilityData.totalBeds,
      icuBeds: facilityData.icuBeds,
      accreditation: facilityData.accreditation,
      about: facilityData.about,
      pinConfigured: true,
      hasFounder: hasAnyFounderField,
      founderName: hasAnyFounderField ? founderName : null,
      isCurrent: false
    };

    res.status(201).json({
      ...createdHospital,
      founderCreated: hasAnyFounderField,
      message: hasAnyFounderField
        ? `${name} added with Founder (${founderName}), facilities, and seeded doctors/departments.`
        : `${name} added with facilities and seeded doctors/departments.`
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Hospital name or Founder credentials already exist.' });
    }
    console.error('Add hospital error:', error.message);
    res.status(500).json({ message: 'Could not add this hospital.' });
  } finally {
    if (connection) connection.release();
  }
});

app.patch('/api/hospitals/current', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const body = req.body || {};
  const hospitalId = req.admin.hospital_id;
  const facilityData = normalizeFacilitiesInput(body);
  const address = typeof body.address === 'string' ? body.address.trim().slice(0, 255) : undefined;
  const city = typeof body.city === 'string' ? body.city.trim().slice(0, 100) : undefined;
  const state = typeof body.state === 'string' ? body.state.trim().slice(0, 100) : undefined;
  const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 20) : undefined;

  try {
    await ensureAuthTables();
    await db.execute(
      `UPDATE hospitals
       SET facilities_text = ?,
           total_beds = ?,
           icu_beds = ?,
           accreditation = ?,
           about = ?,
           address = COALESCE(?, address),
           city = COALESCE(?, city),
           state = COALESCE(?, state),
           phone = COALESCE(?, phone)
       WHERE id = ? AND active = 1`,
      [
        facilityData.facilitiesText,
        facilityData.totalBeds,
        facilityData.icuBeds,
        facilityData.accreditation,
        facilityData.about,
        address === undefined ? null : (address || null),
        city === undefined ? null : (city || null),
        state === undefined ? null : (state || null),
        phone === undefined ? null : (phone || null),
        hospitalId
      ]
    );
    const list = await fetchHospitalsWithFounders(hospitalId);
    const updated = list.find((h) => Number(h.id) === Number(hospitalId));
    res.json({
      ...updated,
      message: 'Hospital facilities and information updated on the Patient Directory.'
    });
  } catch (error) {
    console.error('Update hospital facilities error:', error.message);
    res.status(500).json({ message: 'Could not update hospital facilities.' });
  }
});

app.post('/api/hospitals/:id/founder', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const hospitalId = Number(req.params.id);
  const founderName = typeof req.body?.founderName === 'string' ? req.body.founderName.trim() : '';
  const founderEmail = typeof req.body?.founderEmail === 'string' ? req.body.founderEmail.trim().toLowerCase() : '';
  const founderPhone = normalizeMobilePhone(req.body?.founderPhone);
  const founderPassword = typeof req.body?.founderPassword === 'string' ? req.body.founderPassword : '';
  const staffPin = normalizeStaffPin(req.body?.staffPin);

  if (!Number.isInteger(hospitalId) || hospitalId <= 0) {
    return res.status(400).json({ message: 'Valid hospital ID is required.' });
  }
  if (!validAdminDetails(founderName, founderEmail, founderPhone, founderPassword)) {
    return res.status(400).json({ message: 'Enter valid Founder full name, email, 10-digit mobile number, and password (min 6 chars).' });
  }
  if (staffPin && !validStaffPin(staffPin)) {
    return res.status(400).json({ message: 'Hospital Staff PIN must be 4 to 20 characters (no spaces).' });
  }

  let connection;
  try {
    await ensureAuthTables();
    connection = await db.getConnection();
    const [hRows] = await connection.execute(
      'SELECT id, name, staff_pin_hash FROM hospitals WHERE id = ? AND active = 1 LIMIT 1',
      [hospitalId]
    );
    if (!hRows.length) {
      return res.status(404).json({ message: 'Hospital not found.' });
    }
    const targetHospital = hRows[0];
    if (!targetHospital.staff_pin_hash && !staffPin) {
      return res.status(400).json({ message: 'Set a Hospital Staff PIN (4 to 20 characters) along with the Founder account.' });
    }

    const [existingFounder] = await connection.execute(
      "SELECT id FROM admins WHERE hospital_id = ? AND is_founder = 1 AND status = 'active' LIMIT 1",
      [hospitalId]
    );
    if (existingFounder.length) {
      return res.status(409).json({ message: 'This hospital already has a Main Founder.' });
    }

    const [dupAdmin] = await connection.execute(
      'SELECT id FROM admins WHERE email = ? OR mobile_phone = ? LIMIT 1',
      [founderEmail, founderPhone]
    );
    if (dupAdmin.length) {
      return res.status(409).json({ message: 'This Founder email or mobile number is already registered.' });
    }

    const founderHash = await hashPassword(founderPassword);
    await connection.beginTransaction();
    if (staffPin) {
      const pinHash = await hashPassword(staffPin);
      await connection.execute(
        'UPDATE hospitals SET staff_pin_hash = ?, pin_updated_at = NOW() WHERE id = ?',
        [pinHash, hospitalId]
      );
    }
    await connection.execute(
      "INSERT INTO admins (name, email, mobile_phone, hospital_id, role, is_founder, status, password_hash) VALUES (?, ?, ?, ?, 'Founder', 1, 'active', ?)",
      [founderName, founderEmail, founderPhone, hospitalId, founderHash]
    );
    await connection.commit();

    res.status(201).json({
      id: hospitalId,
      name: targetHospital.name,
      hasFounder: true,
      founderName,
      pinConfigured: true,
      message: `${founderName} is now assigned as Main Founder of ${targetHospital.name}.`
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'This Founder email or mobile number is already registered.' });
    }
    console.error('Assign hospital founder error:', error.message);
    res.status(500).json({ message: 'Could not assign Main Founder to this hospital.' });
  } finally {
    if (connection) connection.release();
  }
});

// Load doctors stored in MySQL
app.get('/api/doctors', async (req, res) => {
try {
await ensureDashboardTables();
const [rows] = await db.query(`
  SELECT doctors.id, doctors.admin_id AS adminId, doctors.name, departments.name AS department, doctors.initials,
  doctors.color, doctors.patient_count AS patients, doctors.status, doctors.experience,
  doctors.service_type AS serviceType, doctors.consultation_fee AS consultationFee,
  doctors.employment_status AS employmentStatus,
  DATE_FORMAT(doctors.left_at, '%Y-%m-%d') AS leftAt,
  doctors.left_reason AS leftReason
  FROM doctors
  INNER JOIN departments ON departments.id = doctors.department_id
  WHERE doctors.hospital_id = ? AND departments.hospital_id = ?
  ORDER BY (doctors.employment_status = 'departed') ASC, doctors.patient_count DESC, doctors.name
`, [req.admin.hospital_id || 1, req.admin.hospital_id || 1]);
res.json(rows);
} catch (error) {
console.error('Doctors error:', error.message);
res.status(500).json({ message: 'Doctors load nahi ho paaye.' });
}
});

// Load invoices stored in MySQL (Private to current admin)
app.get('/api/invoices', async (req, res) => {
try {
await ensureDashboardTables();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const adminId = req.admin.id;
const [rows] = await db.execute(`
  SELECT invoice_number AS id, patient_name AS patient, service, amount, status,
  DATE_FORMAT(created_at, '%Y-%m') AS month
  FROM invoices
  WHERE hospital_id = ?
  ORDER BY created_at DESC, id DESC
`, [req.admin.hospital_id || 1]);
res.json(rows);
} catch (error) {
console.error('Invoices error:', error.message);
res.status(500).json({ message: 'Billing records load nahi ho paaye.' });
}
});

app.post('/api/departments', async (req, res) => {
const body = req.body || {};
const name = typeof body.name === 'string' ? body.name.trim() : '';
const description = typeof body.description === 'string' ? body.description.trim() : '';
const icon = typeof body.icon === 'string' && body.icon.trim() ? body.icon.trim() : '＋';
const color = typeof body.color === 'string' ? body.color : 'blue';
const doctorCount = body.doctors === '' || body.doctors === undefined ? 0 : Number(body.doctors);
const patientCount = body.patients === '' || body.patients === undefined ? 0 : Number(body.patients);
const allowedColors = ['teal', 'blue', 'orange', 'purple', 'rose'];

if (!name || name.length > 100 || !description || description.length > 255 || icon.length > 32 ||
  !allowedColors.includes(color) || !Number.isInteger(doctorCount) || doctorCount < 0 ||
  !Number.isInteger(patientCount) || patientCount < 0) {
return res.status(400).json({ message: 'Valid department name, description, color aur counts required hain.' });
}

try {
await ensureDashboardTables();
const [[order]] = await db.query('SELECT COALESCE(MAX(sort_order), 0) + 1 AS nextOrder FROM departments');
await db.execute(`
  INSERT INTO departments (hospital_id, name, description, icon, color, doctor_count, patient_count, sort_order)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`, [req.admin.hospital_id || 1, name, description, icon, color, doctorCount, patientCount, order.nextOrder]);
const [rows] = await db.execute(`
  SELECT id, name, description, icon, color, doctor_count AS doctors, patient_count AS patients
  FROM departments WHERE name = ? AND hospital_id = ?
`, [name, req.admin.hospital_id || 1]);
res.status(201).json(rows[0]);
} catch (error) {
console.error('Department save error:', error.message);
if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Is naam ka department pehle se hai.' });
res.status(500).json({ message: 'Department database mein save nahi ho paaya.' });
}
});

app.patch('/api/departments/:id', async (req, res) => {
const id = Number(req.params.id);
const body = req.body || {};
const name = typeof body.name === 'string' ? body.name.trim() : '';
const description = typeof body.description === 'string' ? body.description.trim() : '';
const icon = typeof body.icon === 'string' && body.icon.trim() ? body.icon.trim() : 'ï¼‹';
const color = typeof body.color === 'string' ? body.color : 'blue';
const doctorCount = body.doctors === '' || body.doctors === undefined ? 0 : Number(body.doctors);
const patientCount = body.patients === '' || body.patients === undefined ? 0 : Number(body.patients);
const allowedColors = ['teal', 'blue', 'orange', 'purple', 'rose'];

if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Valid department ID required hai.' });
if (!name || name.length > 100 || !description || description.length > 255 || icon.length > 32 ||
  !allowedColors.includes(color) || !Number.isInteger(doctorCount) || doctorCount < 0 ||
  !Number.isInteger(patientCount) || patientCount < 0) {
return res.status(400).json({ message: 'Valid department name, description, color aur counts required hain.' });
}

try {
await ensureDashboardTables();
const hospitalId = req.admin.hospital_id || 1;
const [existing] = await db.execute('SELECT id FROM departments WHERE id = ? AND hospital_id = ? LIMIT 1', [id, hospitalId]);
if (!existing.length) return res.status(404).json({ message: 'Department nahi mila.' });
await db.execute(`
  UPDATE departments SET name = ?, description = ?, icon = ?, color = ?, doctor_count = ?, patient_count = ?
  WHERE id = ? AND hospital_id = ?
`, [name, description, icon, color, doctorCount, patientCount, id, hospitalId]);
const [rows] = await db.execute(`
  SELECT id, name, description, icon, color, doctor_count AS doctors, patient_count AS patients
  FROM departments WHERE id = ? AND hospital_id = ?
`, [id, hospitalId]);
res.json(rows[0]);
} catch (error) {
console.error('Department update error:', error.message);
if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Is naam ka department pehle se hai.' });
res.status(500).json({ message: 'Department database mein update nahi ho paaya.' });
}
});

app.post('/api/doctors', async (req, res) => {
const body = req.body || {};
const name = typeof body.name === 'string' ? body.name.trim() : '';
const department = typeof body.department === 'string' ? body.department.trim() : '';
const initials = typeof body.initials === 'string' && body.initials.trim()
  ? body.initials.trim().slice(0, 10)
  : name.split(/\s+/).slice(0, 2).map((part) => part[0] || '').join('').toUpperCase();
const color = typeof body.color === 'string' ? body.color : 'mint';
const patients = body.patients === '' || body.patients === undefined ? 0 : Number(body.patients);
const status = typeof body.status === 'string' ? body.status : 'Available';
const experience = typeof body.experience === 'string' ? body.experience.trim() : '';
const serviceType = body.serviceType === 'emergency' ? 'emergency' : 'appointment';
const consultationFee = body.consultationFee === '' || body.consultationFee === undefined ? 0 : Number(body.consultationFee);
const allowedColors = ['mint', 'blue', 'peach', 'lavender', 'rose'];

if (!name || name.length > 150 || !department || department.length > 100 || !initials ||
  !allowedColors.includes(color) || !Number.isInteger(patients) || patients < 0 ||
  !['Available', 'In consultation'].includes(status) || experience.length > 50 ||
  !Number.isFinite(consultationFee) || consultationFee < 0) {
return res.status(400).json({ message: 'Valid doctor details required hain.' });
}

try {
await ensureDashboardTables();
const [departmentRows] = await db.execute(
  'SELECT id FROM departments WHERE name = ? AND hospital_id = ? LIMIT 1',
  [department, req.admin.hospital_id || 1]
);
if (!departmentRows.length) return res.status(400).json({ message: 'Pehle valid department select karein.' });
await db.execute(`
  INSERT INTO doctors (hospital_id, name, department_id, initials, color, patient_count, status, experience, service_type, consultation_fee)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`, [req.admin.hospital_id || 1, name, departmentRows[0].id, initials, color, patients, status, experience, serviceType, consultationFee]);
await db.execute('UPDATE departments SET doctor_count = doctor_count + 1 WHERE id = ?', [departmentRows[0].id]);
const [rows] = await db.execute(`
  SELECT doctors.id, doctors.admin_id AS adminId, doctors.name, departments.name AS department, doctors.initials,
  doctors.color, doctors.patient_count AS patients, doctors.status, doctors.experience,
  doctors.service_type AS serviceType, doctors.consultation_fee AS consultationFee,
  doctors.employment_status AS employmentStatus,
  DATE_FORMAT(doctors.left_at, '%Y-%m-%d') AS leftAt,
  doctors.left_reason AS leftReason
  FROM doctors INNER JOIN departments ON departments.id = doctors.department_id
  WHERE doctors.name = ? AND doctors.hospital_id = ?
`, [name, req.admin.hospital_id || 1]);
res.status(201).json(rows[0]);
} catch (error) {
console.error('Doctor save error:', error.message);
if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Is naam ke doctor pehle se hain.' });
res.status(500).json({ message: 'Doctor database mein save nahi ho paaya.' });
}
});

app.patch('/api/doctors/:id', async (req, res) => {
const id = Number(req.params.id);
const body = req.body || {};
const name = typeof body.name === 'string' ? body.name.trim() : '';
const department = typeof body.department === 'string' ? body.department.trim() : '';
const initials = typeof body.initials === 'string' && body.initials.trim()
  ? body.initials.trim().slice(0, 10)
  : name.split(/\s+/).slice(0, 2).map((part) => part[0] || '').join('').toUpperCase();
const color = typeof body.color === 'string' ? body.color : 'mint';
const patients = body.patients === '' || body.patients === undefined ? 0 : Number(body.patients);
const status = typeof body.status === 'string' ? body.status : 'Available';
const experience = typeof body.experience === 'string' ? body.experience.trim() : '';
const serviceType = body.serviceType === 'emergency' ? 'emergency' : 'appointment';
const consultationFee = body.consultationFee === '' || body.consultationFee === undefined ? 0 : Number(body.consultationFee);
const allowedColors = ['mint', 'blue', 'peach', 'lavender', 'rose'];

if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Valid doctor ID required hai.' });
if (!name || name.length > 150 || !department || department.length > 100 || !initials ||
  !allowedColors.includes(color) || !Number.isInteger(patients) || patients < 0 ||
  !['Available', 'In consultation'].includes(status) || experience.length > 50 ||
  !Number.isFinite(consultationFee) || consultationFee < 0) {
return res.status(400).json({ message: 'Valid doctor details required hain.' });
}

let connection;
try {
await ensureDashboardTables();
connection = await db.getConnection();
await connection.beginTransaction();
const [doctorRows] = await connection.execute(
  'SELECT id, department_id FROM doctors WHERE id = ? AND hospital_id = ? FOR UPDATE',
  [id, req.admin.hospital_id || 1]
);
if (!doctorRows.length) {
  await connection.rollback();
  return res.status(404).json({ message: 'Doctor nahi mila.' });
}
const [departmentRows] = await connection.execute(
  'SELECT id FROM departments WHERE name = ? AND hospital_id = ? LIMIT 1',
  [department, req.admin.hospital_id || 1]
);
if (!departmentRows.length) {
  await connection.rollback();
  return res.status(400).json({ message: 'Pehle valid department select karein.' });
}
const previousDepartmentId = Number(doctorRows[0].department_id);
const nextDepartmentId = Number(departmentRows[0].id);
await connection.execute(`
  UPDATE doctors SET name = ?, department_id = ?, initials = ?, color = ?, patient_count = ?, status = ?, experience = ?, service_type = ?, consultation_fee = ?
  WHERE id = ? AND hospital_id = ?
`, [name, nextDepartmentId, initials, color, patients, status, experience, serviceType, consultationFee, id, req.admin.hospital_id || 1]);
if (previousDepartmentId !== nextDepartmentId) {
  await connection.execute('UPDATE departments SET doctor_count = GREATEST(doctor_count - 1, 0) WHERE id = ?', [previousDepartmentId]);
  await connection.execute('UPDATE departments SET doctor_count = doctor_count + 1 WHERE id = ?', [nextDepartmentId]);
}
const [updatedRows] = await connection.execute(`
  SELECT doctors.id, doctors.admin_id AS adminId, doctors.name, departments.name AS department, doctors.initials,
  doctors.color, doctors.patient_count AS patients, doctors.status, doctors.experience,
  doctors.service_type AS serviceType, doctors.consultation_fee AS consultationFee,
  doctors.employment_status AS employmentStatus,
  DATE_FORMAT(doctors.left_at, '%Y-%m-%d') AS leftAt,
  doctors.left_reason AS leftReason
  FROM doctors INNER JOIN departments ON departments.id = doctors.department_id
  WHERE doctors.id = ?
`, [id]);
await connection.commit();
res.json(updatedRows[0]);
} catch (error) {
if (connection) await connection.rollback().catch(() => {});
console.error('Doctor update error:', error.message);
if (error.code === 'ER_DUP_ENTRY') return res.status(409).json({ message: 'Is naam ke doctor pehle se hain.' });
res.status(500).json({ message: 'Doctor database mein update nahi ho paaya.' });
} finally {
if (connection) connection.release();
}
});

app.patch('/api/doctors/:id/departure', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ message: 'Valid doctor ID is required.' });
  }
  const departed = Boolean(req.body?.departed);
  const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
    ? req.body.reason.trim().slice(0, 255)
    : 'Left hospital';

  let connection;
  try {
    await ensureDashboardTables();
    const hospitalId = req.admin.hospital_id || 1;
    connection = await db.getConnection();
    await connection.beginTransaction();

    const [docRows] = await connection.execute(
      'SELECT id, admin_id, name FROM doctors WHERE id = ? AND hospital_id = ? LIMIT 1',
      [id, hospitalId]
    );
    if (!docRows.length) {
      await connection.rollback();
      return res.status(404).json({ message: 'Doctor not found in your hospital.' });
    }
    const doctorRow = docRows[0];

    if (departed) {
      await connection.execute(
        "UPDATE doctors SET employment_status = 'departed', left_at = COALESCE(left_at, NOW()), left_reason = ? WHERE id = ? AND hospital_id = ?",
        [reason, id, hospitalId]
      );
      const [matchingAdmins] = await connection.execute(
        "SELECT id FROM admins WHERE hospital_id = ? AND is_founder = 0 AND (id = ? OR (LOWER(name) = LOWER(?) AND role = 'Doctor'))",
        [hospitalId, doctorRow.admin_id || 0, doctorRow.name]
      );
      if (matchingAdmins.length) {
        const ids = matchingAdmins.map((a) => a.id);
        await connection.query(
          "UPDATE admins SET status = 'revoked', revoked_at = COALESCE(revoked_at, NOW()), revoked_by = ? WHERE id IN (?) AND hospital_id = ?",
          [req.admin.id, ids, hospitalId]
        );
        await connection.query('DELETE FROM admin_sessions WHERE admin_id IN (?)', [ids]);
        await connection.query('DELETE FROM admin_login_challenges WHERE admin_id IN (?)', [ids]);
      }
    } else {
      await connection.execute(
        "UPDATE doctors SET employment_status = 'active', left_at = NULL, left_reason = NULL WHERE id = ? AND hospital_id = ?",
        [id, hospitalId]
      );
      const [matchingAdmins] = await connection.execute(
        "SELECT id FROM admins WHERE hospital_id = ? AND is_founder = 0 AND (id = ? OR (LOWER(name) = LOWER(?) AND role = 'Doctor'))",
        [hospitalId, doctorRow.admin_id || 0, doctorRow.name]
      );
      if (matchingAdmins.length) {
        const ids = matchingAdmins.map((a) => a.id);
        await connection.query(
          "UPDATE admins SET status = 'active', revoked_at = NULL, revoked_by = NULL WHERE id IN (?) AND hospital_id = ?",
          [ids, hospitalId]
        );
      }
    }

    const [updatedRows] = await connection.execute(`
      SELECT doctors.id, doctors.admin_id AS adminId, doctors.name, departments.name AS department, doctors.initials,
      doctors.color, doctors.patient_count AS patients, doctors.status, doctors.experience,
      doctors.service_type AS serviceType, doctors.consultation_fee AS consultationFee,
      doctors.employment_status AS employmentStatus,
      DATE_FORMAT(doctors.left_at, '%Y-%m-%d') AS leftAt,
      doctors.left_reason AS leftReason
      FROM doctors INNER JOIN departments ON departments.id = doctors.department_id
      WHERE doctors.id = ?
    `, [id]);
    await connection.commit();

    res.json({
      ...updatedRows[0],
      message: departed
        ? 'Doctor marked as Left Hospital. Login access is revoked and all historical details are preserved.'
        : 'Doctor permission restored by the Main Founder.'
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Doctor departure update error:', error.message);
    res.status(500).json({ message: 'Could not update doctor departure status.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/invoices', async (req, res) => {
const body = req.body || {};
const patient = typeof body.patient === 'string' ? body.patient.trim() : '';
const service = typeof body.service === 'string' ? body.service.trim() : '';
const amountInput = body.amount;
const amount = Number(amountInput);
const status = typeof body.status === 'string' ? body.status : 'Pending';

if (!patient || patient.length > 150 || !service || service.length > 180 ||
  !/^\d+(?:\.\d{1,2})?$/.test(String(amountInput)) || !Number.isFinite(amount) ||
  amount < 0 || amount > 9999999999.99 || !['Paid', 'Pending', 'Cancelled'].includes(status)) {
return res.status(400).json({ message: 'Valid patient, service, amount aur status required hain.' });
}

try {
await ensureDashboardTables();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const adminId = req.admin.id;
const invoiceNumber = `INV-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString('hex').toUpperCase()}`;
await db.execute(`
  INSERT INTO invoices (admin_id, hospital_id, invoice_number, patient_name, service, amount, status)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`, [adminId, req.admin.hospital_id || 1, invoiceNumber, patient, service, amount, status]);
const [rows] = await db.execute(`
  SELECT invoice_number AS id, patient_name AS patient, service, amount, status,
  DATE_FORMAT(created_at, '%Y-%m') AS month
  FROM invoices WHERE invoice_number = ? AND admin_id = ?
`, [invoiceNumber, adminId]);
res.status(201).json(rows[0]);
} catch (error) {
console.error('Invoice save error:', error.message);
res.status(500).json({ message: 'Invoice database mein save nahi ho paaya.' });
}
});

app.patch('/api/invoices/:invoiceNumber', async (req, res) => {
const invoiceNumber = typeof req.params.invoiceNumber === 'string' ? req.params.invoiceNumber.trim() : '';
const body = req.body || {};
const patient = typeof body.patient === 'string' ? body.patient.trim() : '';
const service = typeof body.service === 'string' ? body.service.trim() : '';
const amountInput = body.amount;
const amount = Number(amountInput);
const status = typeof body.status === 'string' ? body.status : '';

if (!/^INV-[A-Z0-9-]{1,28}$/.test(invoiceNumber)) return res.status(400).json({ message: 'Valid invoice number required hai.' });
if (!patient || patient.length > 150 || !service || service.length > 180 ||
  !/^\d+(?:\.\d{1,2})?$/.test(String(amountInput)) || !Number.isFinite(amount) ||
  amount < 0 || amount > 9999999999.99 || !['Paid', 'Pending', 'Cancelled'].includes(status)) {
return res.status(400).json({ message: 'Valid patient, service, amount aur status required hain.' });
}

try {
await ensureDashboardTables();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const hospitalId = req.admin.hospital_id || 1;
const [existing] = await db.execute('SELECT id FROM invoices WHERE invoice_number = ? AND hospital_id = ? LIMIT 1', [invoiceNumber, hospitalId]);
if (!existing.length) return res.status(404).json({ message: 'Invoice nahi mila ya aapko ise access karne ki permission nahi hai.' });
await db.execute(`
  UPDATE invoices SET patient_name = ?, service = ?, amount = ?, status = ?
  WHERE invoice_number = ? AND hospital_id = ?
`, [patient, service, amount, status, invoiceNumber, hospitalId]);
const [rows] = await db.execute(`
  SELECT invoice_number AS id, patient_name AS patient, service, amount, status,
  DATE_FORMAT(created_at, '%Y-%m') AS month
  FROM invoices WHERE invoice_number = ? AND hospital_id = ?
`, [invoiceNumber, hospitalId]);
res.json(rows[0]);
} catch (error) {
console.error('Invoice update error:', error.message);
res.status(500).json({ message: 'Invoice database mein update nahi ho paaya.' });
}
});

// Get all patients (Private: only for the current logged-in admin)
app.get('/api/patients', async (req, res) => {
try {
await ensureDashboardTables();
await ensurePatientsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const adminId = req.admin.id;
const [rows] = await db.execute(`
SELECT patients.id, patients.admin_id AS adminId, patients.name, patients.age, patients.gender, patients.phone,
patients.condition_details AS conditionDetails,
patients.assigned_doctor_id AS assignedDoctorId,
doctors.name AS assignedDoctor, departments.name AS assignedDepartment,
patients.patient_message AS patientMessage,
patients.doctor_instructions AS doctorInstructions,
DATE_FORMAT(patients.created_at, '%Y-%m-%d') AS registeredAt
FROM patients
LEFT JOIN doctors ON doctors.id = patients.assigned_doctor_id AND doctors.hospital_id = patients.hospital_id
LEFT JOIN departments ON departments.id = doctors.department_id AND departments.hospital_id = patients.hospital_id
WHERE patients.hospital_id = ?
ORDER BY patients.id DESC
`, [req.admin.hospital_id || 1]);
res.json(rows);
} catch (error) {
console.error('Patients error:', error.message);
res.status(500).json({
message: 'Patients fetch nahi ho paaye'
});
}
});

app.get('/api/patients/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id < 1) {
    return res.status(400).json({ message: 'Valid patient ID is required.' });
  }
  try {
    await ensureDashboardTables();
    await ensurePatientsTable();
    if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
    const hospitalId = req.admin.hospital_id || 1;
    const [rows] = await db.execute(`
      SELECT patients.id, patients.admin_id AS adminId, patients.name, patients.age, patients.gender, patients.phone,
      patients.condition_details AS conditionDetails,
      patients.assigned_doctor_id AS assignedDoctorId,
      doctors.name AS assignedDoctor, departments.name AS assignedDepartment,
      patients.patient_message AS patientMessage,
      patients.doctor_instructions AS doctorInstructions,
      DATE_FORMAT(patients.created_at, '%Y-%m-%d') AS registeredAt
      FROM patients
      LEFT JOIN doctors ON doctors.id = patients.assigned_doctor_id AND doctors.hospital_id = patients.hospital_id
      LEFT JOIN departments ON departments.id = doctors.department_id AND departments.hospital_id = patients.hospital_id
      WHERE patients.id = ? AND patients.hospital_id = ?
      LIMIT 1
    `, [id, hospitalId]);
    if (!rows.length) {
      return res.status(403).json({ message: 'Access denied: Patient record belongs to a different hospital.' });
    }
    res.json(rows[0]);
  } catch (error) {
    console.error('Patient lookup error:', error.message);
    res.status(500).json({ message: 'Could not load patient record.' });
  }
});

// Create a patient record (Assigned to the current admin)
app.post('/api/patients', async (req, res) => {
const body = req.body || {};
const name = typeof body.name === 'string' ? body.name.trim() : '';
const gender = typeof body.gender === 'string' ? body.gender.toLowerCase() : '';
const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
const age = body.age === '' || body.age === null || body.age === undefined ? null : Number(body.age);
const conditionDetails = typeof body.conditionDetails === 'string' ? body.conditionDetails.trim() : '';
const assignedDoctorId = body.assignedDoctorId === '' || body.assignedDoctorId === null || body.assignedDoctorId === undefined
  ? null
  : Number(body.assignedDoctorId);
const patientMessage = typeof body.patientMessage === 'string' ? body.patientMessage.trim() : '';
const doctorInstructions = typeof body.doctorInstructions === 'string' ? body.doctorInstructions.trim() : '';

if (!name || name.length > 100 || !['male', 'female', 'other'].includes(gender) || assignedDoctorId === null ||
  (age !== null && (!Number.isInteger(age) || age < 0 || age > 130)) || phone.length > 20 ||
  (assignedDoctorId !== null && (!Number.isSafeInteger(assignedDoctorId) || assignedDoctorId < 1)) ||
  conditionDetails.length > 5000 || patientMessage.length > 5000 || doctorInstructions.length > 5000) {
return res.status(400).json({ message: 'Patient details, assigned doctor aur notes ki valid values enter karein.' });
}

try {
await ensureDashboardTables();
await ensurePatientsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
if (assignedDoctorId !== null) {
  const [doctorRows] = await db.execute(
    'SELECT id, employment_status FROM doctors WHERE id = ? AND hospital_id = ? LIMIT 1',
    [assignedDoctorId, req.admin.hospital_id || 1]
  );
  if (!doctorRows.length) return res.status(400).json({ message: 'Selected doctor nahi mila. Doctor list refresh karke try karein.' });
  if (doctorRows[0].employment_status === 'departed') {
    return res.status(400).json({ message: 'Selected doctor has left the hospital. Assign an active doctor.' });
  }
}
const adminId = req.admin.id;
const [result] = await db.execute(
  `INSERT INTO patients (admin_id, hospital_id, name, age, gender, phone, condition_details, assigned_doctor_id, patient_message, doctor_instructions)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [adminId, req.admin.hospital_id || 1, name, age, gender, phone || null, conditionDetails || null, assignedDoctorId, patientMessage || null, doctorInstructions || null]
);
const [rows] = await db.execute(`
  SELECT patients.id, patients.admin_id AS adminId, patients.name, patients.age, patients.gender, patients.phone,
  patients.condition_details AS conditionDetails,
  patients.assigned_doctor_id AS assignedDoctorId,
  doctors.name AS assignedDoctor, departments.name AS assignedDepartment,
  patients.patient_message AS patientMessage,
  patients.doctor_instructions AS doctorInstructions,
  DATE_FORMAT(patients.created_at, '%Y-%m-%d') AS registeredAt
  FROM patients
  LEFT JOIN doctors ON doctors.id = patients.assigned_doctor_id
  LEFT JOIN departments ON departments.id = doctors.department_id
  WHERE patients.id = ?
`, [result.insertId]);
res.status(201).json(rows[0]);
} catch (error) {
console.error('Patient save error:', error.message);
res.status(500).json({ message: 'Patient database mein save nahi ho paaya.' });
}
});

app.patch('/api/patients/:id', async (req, res) => {
const id = Number(req.params.id);
const body = req.body || {};
const name = typeof body.name === 'string' ? body.name.trim() : '';
const gender = typeof body.gender === 'string' ? body.gender.toLowerCase() : '';
const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
const age = body.age === '' || body.age === null || body.age === undefined ? null : Number(body.age);
const conditionDetails = typeof body.conditionDetails === 'string' ? body.conditionDetails.trim() : '';
const assignedDoctorId = body.assignedDoctorId === '' || body.assignedDoctorId === null || body.assignedDoctorId === undefined
  ? null
  : Number(body.assignedDoctorId);
const patientMessage = typeof body.patientMessage === 'string' ? body.patientMessage.trim() : '';
const doctorInstructions = typeof body.doctorInstructions === 'string' ? body.doctorInstructions.trim() : '';

if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ message: 'Valid patient ID required hai.' });
if (!name || name.length > 100 || !['male', 'female', 'other'].includes(gender) || assignedDoctorId === null ||
  (age !== null && (!Number.isInteger(age) || age < 0 || age > 130)) || phone.length > 20 ||
  (assignedDoctorId !== null && (!Number.isSafeInteger(assignedDoctorId) || assignedDoctorId < 1)) ||
  conditionDetails.length > 5000 || patientMessage.length > 5000 || doctorInstructions.length > 5000) {
return res.status(400).json({ message: 'Patient details, assigned doctor aur notes ki valid values enter karein.' });
}

try {
await ensureDashboardTables();
await ensurePatientsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const hospitalId = req.admin.hospital_id || 1;
const [existing] = await db.execute('SELECT id FROM patients WHERE id = ? AND hospital_id = ? LIMIT 1', [id, hospitalId]);
if (!existing.length) return res.status(403).json({ message: 'Patient nahi mila ya aapko ise access karne ki permission nahi hai.' });
if (assignedDoctorId !== null) {
  const [doctorRows] = await db.execute('SELECT id FROM doctors WHERE id = ? AND hospital_id = ? LIMIT 1', [assignedDoctorId, hospitalId]);
  if (!doctorRows.length) return res.status(400).json({ message: 'Selected doctor nahi mila. Doctor list refresh karke try karein.' });
}
await db.execute(`
  UPDATE patients SET name = ?, age = ?, gender = ?, phone = ?, condition_details = ?,
  assigned_doctor_id = ?, patient_message = ?, doctor_instructions = ? WHERE id = ? AND hospital_id = ?
`, [name, age, gender, phone || null, conditionDetails || null, assignedDoctorId, patientMessage || null, doctorInstructions || null, id, hospitalId]);
const [rows] = await db.execute(`
  SELECT patients.id, patients.admin_id AS adminId, patients.name, patients.age, patients.gender, patients.phone,
  patients.condition_details AS conditionDetails,
  patients.assigned_doctor_id AS assignedDoctorId,
  doctors.name AS assignedDoctor, departments.name AS assignedDepartment,
  patients.patient_message AS patientMessage,
  patients.doctor_instructions AS doctorInstructions,
  DATE_FORMAT(patients.created_at, '%Y-%m-%d') AS registeredAt
  FROM patients
  LEFT JOIN doctors ON doctors.id = patients.assigned_doctor_id
  LEFT JOIN departments ON departments.id = doctors.department_id
  WHERE patients.id = ?
`, [id]);
res.json(rows[0]);
} catch (error) {
console.error('Patient update error:', error.message);
res.status(500).json({ message: 'Patient database mein update nahi ho paaya.' });
}
});

// Get appointments from MySQL (Private to current admin)
app.get('/api/appointments', async (req, res) => {
try {
await ensureAppointmentsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const adminId = req.admin.id;
const [rows] = await db.execute(`
SELECT appointment_code AS id, patient_name AS patient, doctor_name AS doctor,
department, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS date,
TIME_FORMAT(appointment_time, '%H:%i') AS time, status,
appointment_type AS appointmentType, consultation_fee AS consultationFee,
payment_status AS paymentStatus, payment_method AS paymentMethod, payment_reference AS paymentReference
FROM appointments
WHERE hospital_id = ?
ORDER BY appointment_date DESC, appointment_time ASC, id DESC
`, [req.admin.hospital_id || 1]);
res.json(rows);
} catch (error) {
console.error('Appointments fetch error:', error.message);
res.status(500).json({ message: 'Appointments load nahi ho paaye.' });
}
});

// Save a new appointment in MySQL
app.post('/api/appointments', async (req, res) => {
const body = req.body || {};
const patient = typeof body.patient === 'string' ? body.patient.trim() : '';
const patientPhone = normalizeMobilePhone(body.patientPhone);
const smsConsent = body.smsConsent === true;
const doctor = typeof body.doctor === 'string' ? body.doctor.trim() : '';
const department = typeof body.department === 'string' ? body.department.trim() : '';
const date = body.date;
const time = body.time;
const appointmentType = body.appointmentType === 'emergency' ? 'emergency' : 'appointment';

if (!patient || patient.length > 150 || !doctor || doctor.length > 150 || !department || department.length > 100 ||
  (appointmentType === 'appointment' && (!validDate(date) || !validTime(time)))) {
return res.status(400).json({ message: 'Patient, department, doctor, valid date aur time required hain.' });
}
if ((patientPhone && !validMobilePhone(patientPhone)) || (smsConsent && !patientPhone)) {
return res.status(400).json({ message: 'SMS ke liye patient ka mobile +country code format mein aur SMS consent zaroori hai.' });
}

try {
await ensureDashboardTables();
const [doctorRows] = await db.execute(`
  SELECT doctors.id, doctors.service_type, doctors.consultation_fee, doctors.employment_status
  FROM doctors
  INNER JOIN departments ON departments.id = doctors.department_id
  WHERE doctors.name = ? AND departments.name = ? AND doctors.hospital_id = ? AND departments.hospital_id = ?
  LIMIT 1
`, [doctor, department, req.admin.hospital_id || 1, req.admin.hospital_id || 1]);
if (!doctorRows.length) {
  return res.status(400).json({ message: 'Selected doctor department se match nahi karta.' });
}
if (doctorRows[0].employment_status === 'departed') {
  return res.status(400).json({ message: 'This doctor has left the hospital. Select an active doctor for new appointments.' });
}
if (doctorRows[0].service_type !== appointmentType) {
  return res.status(400).json({ message: appointmentType === 'emergency'
    ? 'Selected doctor emergency service ke liye available nahi hai.'
    : 'Selected doctor scheduled appointment ke liye available nahi hai.' });
}
const now = localNowDateTime();
const bookingDate = appointmentType === 'emergency' ? now.date : date;
const bookingTime = appointmentType === 'emergency' ? now.time : time;
await ensureAppointmentsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const appointmentCode = `APT-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString('hex').toUpperCase()}`;
const adminId = req.admin.id;
const connection = await db.getConnection();
let confirmationNotificationId = null;
let reminderScheduled = false;
const demoSmsMode = isDemoSmsEnabled();
const notificationStatus = demoSmsMode ? 'simulated' : 'pending';
try {
  await connection.beginTransaction();
  const [appointmentResult] = await connection.execute(`
    INSERT INTO appointments (
      admin_id, hospital_id, appointment_code, patient_name, patient_phone, sms_consent,
      doctor_name, department, appointment_type, consultation_fee, payment_status, appointment_date, appointment_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [adminId, req.admin.hospital_id || 1, appointmentCode, patient, smsConsent ? patientPhone : null, smsConsent ? 1 : 0,
      doctor, department, appointmentType, doctorRows[0].consultation_fee,
      Number(doctorRows[0].consultation_fee || 0) === 0 ? 'Waived' : 'Unpaid',
      bookingDate, `${bookingTime}:00`]);

  if (smsConsent) {
    const confirmationBody = `ArogyaDesk: Appointment with ${doctor} (${department}) booked for ${bookingDate} at ${bookingTime}. Reference ${appointmentCode}.`;
    const [confirmationResult] = await connection.execute(`
      INSERT INTO appointment_sms_notifications
        (appointment_id, notification_type, to_phone, message_body, scheduled_at, status)
      VALUES (?, 'confirmation', ?, ?, NOW(), ?)
    `, [appointmentResult.insertId, patientPhone, confirmationBody, notificationStatus]);
    confirmationNotificationId = confirmationResult.insertId;

    const [[reminderWindow]] = await connection.execute(
      'SELECT TIMESTAMP(?, ?) > DATE_ADD(NOW(), INTERVAL 24 HOUR) AS reminderEligible',
      [bookingDate, `${bookingTime}:00`]
    );
    reminderScheduled = Number(reminderWindow.reminderEligible) === 1;
    if (reminderScheduled) {
      const reminderBody = `ArogyaDesk reminder: Appointment with ${doctor} (${department}) is on ${bookingDate} at ${bookingTime}. Reference ${appointmentCode}.`;
      await connection.execute(`
        INSERT INTO appointment_sms_notifications
          (appointment_id, notification_type, to_phone, message_body, scheduled_at, status)
        VALUES (?, 'reminder', ?, ?, DATE_SUB(TIMESTAMP(?, ?), INTERVAL 24 HOUR), ?)
      `, [appointmentResult.insertId, patientPhone, reminderBody, bookingDate, `${bookingTime}:00`, notificationStatus]);
    }
  }
  await connection.commit();
} catch (error) {
  await connection.rollback().catch(() => {});
  throw error;
} finally {
  connection.release();
}

let confirmationSmsStatus = 'not_requested';
if (confirmationNotificationId && demoSmsMode) {
  confirmationSmsStatus = 'simulated';
} else if (confirmationNotificationId) {
  try {
    const delivery = await deliverAppointmentSms(confirmationNotificationId);
    confirmationSmsStatus = delivery.status;
  } catch (error) {
    console.error(`Could not start appointment SMS delivery: ${error.message}`);
    confirmationSmsStatus = 'queued';
  }
}
res.status(201).json({
id: appointmentCode,
patient,
doctor,
department,
date: bookingDate,
time: bookingTime,
status: 'Pending',
appointmentType,
consultationFee: doctorRows[0].consultation_fee,
paymentStatus: Number(doctorRows[0].consultation_fee || 0) === 0 ? 'Waived' : 'Unpaid',
paymentMethod: null,
paymentReference: null,
smsNotification: { confirmation: confirmationSmsStatus, reminderScheduled, demoMode: demoSmsMode }
});
} catch (error) {
console.error('Appointment save error:', error.message);
res.status(500).json({ message: 'Appointment database mein save nahi ho paayi.' });
}
});

// Update an appointment's booking status
app.patch('/api/appointments/:code', async (req, res) => {
const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
const status = typeof req.body?.status === 'string' ? req.body.status : '';
if (!code || code.length > 32 || !['Pending', 'Confirmed', 'Cancelled'].includes(status)) {
return res.status(400).json({ message: 'Valid appointment code and status required hain.' });
}

try {
await ensureAppointmentsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const adminId = req.admin.id;
const hospitalId = req.admin.hospital_id || 1;
const [existing] = await db.execute('SELECT id FROM appointments WHERE appointment_code = ? AND hospital_id = ? LIMIT 1', [code, hospitalId]);
if (!existing.length) return res.status(403).json({ message: 'Appointment nahi mila ya aapko ise update karne ki permission nahi hai.' });

await db.execute('UPDATE appointments SET status = ? WHERE appointment_code = ? AND hospital_id = ?', [status, code, hospitalId]);
if (status === 'Cancelled') {
  await db.execute(`
    UPDATE appointment_sms_notifications
    SET status = 'failed', next_attempt_at = NULL, last_error = 'Appointment cancelled.'
    WHERE appointment_id = (SELECT id FROM appointments WHERE appointment_code = ? LIMIT 1)
      AND status = 'pending'
  `, [code]);
}
const [rows] = await db.execute(`
  SELECT appointment_code AS id, patient_name AS patient, doctor_name AS doctor,
  department, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS date,
  TIME_FORMAT(appointment_time, '%H:%i') AS time, status,
  appointment_type AS appointmentType, consultation_fee AS consultationFee,
  payment_status AS paymentStatus, payment_method AS paymentMethod, payment_reference AS paymentReference
  FROM appointments WHERE appointment_code = ? AND hospital_id = ? LIMIT 1
`, [code, hospitalId]);
if (!rows.length) return res.status(404).json({ message: 'Appointment nahi mila.' });
res.json(rows[0]);
} catch (error) {
console.error('Appointment status update error:', error.message);
res.status(500).json({ message: 'Appointment status update nahi ho paaya.' });
}
});
app.get('/health', (req, res) => res.json({ status: 'ok', time: new Date().toISOString() }));

app.get('/', (req, res) => {
  if ('patient' in req.query) return res.redirect('/patient');
  if ('staff' in req.query || 'admin' in req.query) return res.redirect('/staff');
  res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'));
});

app.get(['/patient', '/patients', '/patient.html'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'patient.html'));
});

app.get(['/staff', '/admin', '/staff.html'], (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'frontend', 'staff.html'));
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'));
});

// Start server
function startServer(port) {
  const onListening = () => {
    console.log(`Hospital backend running at http://localhost:${port}`);
    console.log(`Network access (e.g. phone on same Wi-Fi): http://10.106.163.93:${port}`);
    ensureDatabaseExists()
      .then(() => console.log('Connected to MySQL database successfully.'))
      .catch((err) => console.error('Database connection error (Check DB_PASSWORD in backend/.env):', err.message));
    startAppointmentSmsWorker();
  };
  const server = app.listen(port, '0.0.0.0', onListening);
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE' && port !== 3001) {
      console.warn(`Port ${port} is already in use; trying port 3001.`);
      startServer(3001);
      return;
    }
    console.error(`Hospital backend could not start on port ${port}: ${error.message}`);
    process.exitCode = 1;
  });
}

startServer(PORT);
