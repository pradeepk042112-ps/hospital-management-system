const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');
const { randomBytes, randomInt, scrypt: scryptCallback, scryptSync, createHash, createHmac, createCipheriv, createDecipheriv, timingSafeEqual } = require('crypto');
const { promisify } = require('util');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const app = express();
app.set('trust proxy', 1);

const PORT = Number(process.env.PORT) || 3001;
const scrypt = promisify(scryptCallback);
const SESSION_COOKIE = 'carepoint_session';
const PATIENT_SESSION_COOKIE = 'carepoint_patient_session';
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;

app.disable('x-powered-by');

function isOriginAllowed(origin, reqHost) {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (!['http:', 'https:'].includes(parsed.protocol)) return false;
    if (reqHost && parsed.host.toLowerCase() === String(reqHost).toLowerCase()) return true;
    const configured = String(process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (configured.includes(origin.toLowerCase())) return true;
    if (process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(parsed.hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

// Mandatory Security Headers (CSP, HSTS, X-Frame-Options, nosniff, Referrer-Policy)
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://checkout.razorpay.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https:; connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Strict Origin-Checked CORS (Blocks arbitrary third-party cross-origin credentialed requests)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const host = req.get('host');
  if (origin && !isOriginAllowed(origin, host)) {
    return res.status(403).json({ message: 'CORS policy: cross-origin access denied.' });
  }
  return cors({
    origin(reqOrigin, callback) {
      callback(null, isOriginAllowed(reqOrigin, host));
    },
    credentials: true
  })(req, res, next);
});

// CSRF Protection on all state-changing API routes (except signature-verified Razorpay webhook)
app.use('/api', (req, res, next) => {
  if (req.path === '/webhooks/razorpay') return next();
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;
    const referer = req.headers.referer;
    const host = req.get('host');
    if (origin && !isOriginAllowed(origin, host)) {
      return res.status(403).json({ message: 'CSRF protection: cross-site request origin blocked.' });
    }
    if (!origin && referer && !isOriginAllowed(referer, host)) {
      return res.status(403).json({ message: 'CSRF protection: cross-site referer blocked.' });
    }
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('multipart/form-data')) {
      return res.status(415).json({ message: 'File uploads are disabled by security policy.' });
    }
  }
  next();
});

// Sliding-window Rate Limiter on Authentication & SOS endpoints
const securityRateBuckets = new Map();
function rateLimitSensitiveEndpoints(req, res, next) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || 'local').split(',')[0].trim();
  const bucketKey = `${ip}:${req.path.startsWith('/api/public/emergency-sos') ? 'sos' : 'auth'}`;
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxReqs = 120;
  const hits = (securityRateBuckets.get(bucketKey) || []).filter((ts) => now - ts < windowMs);
  if (hits.length >= maxReqs) {
    return res.status(429).json({ message: 'Too many requests. Please wait a minute and retry.' });
  }
  hits.push(now);
  securityRateBuckets.set(bucketKey, hits);
  if (securityRateBuckets.size > 5000) securityRateBuckets.clear();
  next();
}
app.use(['/api/auth/login', '/api/auth/register', '/api/auth/verify-otp', '/api/auth/forgot-password', '/api/public/patient/login', '/api/public/patient/register', '/api/public/emergency-sos'], rateLimitSensitiveEndpoints);

app.post('/api/webhooks/razorpay', express.raw({ type: 'application/json' }), handleRazorpayWebhook);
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
let emergencyTableReady;
let medicalRecordsTableReady;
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
      const [districtColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'district'");
      if (!districtColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN district VARCHAR(100) NULL AFTER city');
      }
      const [verificationColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'verification_status'");
      if (!verificationColumns.length) {
        await db.query("ALTER TABLE hospitals ADD COLUMN verification_status ENUM('Pending', 'Verified', 'Suspended') NOT NULL DEFAULT 'Verified' AFTER active");
      }
      const [availBedsColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'available_beds'");
      if (!availBedsColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN available_beds INT UNSIGNED NULL AFTER total_beds');
      }
      const [availIcuColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'available_icu_beds'");
      if (!availIcuColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN available_icu_beds INT UNSIGNED NULL AFTER icu_beds');
      }
      const [ambulanceColumns] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'ambulance_count'");
      if (!ambulanceColumns.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN ambulance_count SMALLINT UNSIGNED NOT NULL DEFAULT 2 AFTER available_icu_beds');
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
      const nationalHospitals = [
        ['AIIMS New Delhi (All India Institute of Medical Sciences)', 'government', 'Ansari Nagar, Ring Road', 'New Delhi', 'South Delhi', 'Delhi', '011-26588500', '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Dialysis Unit, Ayushman Bharat / Cashless', 2500, 420, 220, 32, 'Apex National Medical Institute', 'Premier central government medical institute providing tertiary care across all super-specialties.', 14],
        ['KEM Hospital (King Edward Memorial), Mumbai', 'government', 'Acharya Donde Marg, Parel', 'Mumbai', 'Mumbai City', 'Maharashtra', '022-24107000', '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Dialysis Unit, Ayushman Bharat / Cashless', 1800, 310, 140, 24, 'Municipal Teaching & Trauma Center', 'One of Western India’s largest public tertiary hospitals for trauma, cardiology, and emergency care.', 10],
        ['Victoria Hospital (BMCRI), Bengaluru', 'government', 'Fort Road, K.R. Market', 'Bengaluru', 'Bengaluru Urban', 'Karnataka', '080-26701150', '24x7 Emergency, ICU & Ventilator, CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Ayushman Bharat / Cashless', 1000, 185, 90, 14, 'Govt Medical College Hospital', 'Major government tertiary referral hospital in Karnataka with 24x7 trauma & critical care.', 8],
        ['Apollo Multi-Specialty Hospital, Chennai', 'private', '21 Greams Lane, Off Greams Road', 'Chennai', 'Chennai', 'Tamil Nadu', '044-28293333', '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Dialysis Unit, Ayushman Bharat / Cashless', 560, 110, 95, 18, 'JCI & NABH Accredited Flagship', 'Leading private quaternary care hospital specializing in cardiology, transplants, and robotics.', 10],
        ['PGIMER (Postgraduate Institute), Chandigarh', 'government', 'Sector 12', 'Chandigarh', 'Chandigarh', 'Chandigarh', '0172-2746018', '24x7 Emergency, ICU & Ventilator, NICU (Newborn ICU), CT Scan & MRI, Blood Bank, Operation Theatre, Pathology & Lab, 24x7 Pharmacy, Ambulance Service, Dialysis Unit, Ayushman Bharat / Cashless', 1950, 280, 180, 26, 'Institute of National Importance', 'Northern India’s apex postgraduate referral & trauma hospital.', 12]
      ];
      for (const [nName, nType, nAddr, nCity, nDist, nState, nPhone, nFac, nBeds, nAvailBeds, nIcu, nAvailIcu, nAccred, nAbout, nAmb] of nationalHospitals) {
        await db.execute(
          `INSERT IGNORE INTO hospitals
           (name, hospital_type, address, city, district, state, phone, facilities_text, total_beds, available_beds, icu_beds, available_icu_beds, ambulance_count, accreditation, about, verification_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Verified')`,
          [nName, nType, nAddr, nCity, nDist, nState, nPhone, nFac, nBeds, nAvailBeds, nIcu, nAvailIcu, nAmb, nAccred, nAbout]
        );
      }
      await db.query('UPDATE hospitals SET district = COALESCE(district, city) WHERE district IS NULL AND city IS NOT NULL');
      await db.query('UPDATE hospitals SET available_beds = GREATEST(FLOOR(total_beds * 0.2), 4) WHERE available_beds IS NULL AND total_beds IS NOT NULL');
      await db.query('UPDATE hospitals SET available_icu_beds = GREATEST(FLOOR(icu_beds * 0.25), 1) WHERE available_icu_beds IS NULL AND icu_beds IS NOT NULL');
      await db.query("UPDATE hospitals SET verification_status = 'Verified' WHERE verification_status IS NULL");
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
      const [centralAdminCols] = await db.query("SHOW COLUMNS FROM admins LIKE 'is_central_admin'");
      if (!centralAdminCols.length) {
        await db.query('ALTER TABLE admins ADD COLUMN is_central_admin TINYINT(1) NOT NULL DEFAULT 0 AFTER is_founder');
      }
      const [permCols] = await db.query("SHOW COLUMNS FROM admins LIKE 'permissions_json'");
      if (!permCols.length) {
        await db.query('ALTER TABLE admins ADD COLUMN permissions_json TEXT NULL AFTER is_central_admin');
      }
      const [mfaEnabledCols] = await db.query("SHOW COLUMNS FROM admins LIKE 'mfa_enabled'");
      if (!mfaEnabledCols.length) {
        await db.query('ALTER TABLE admins ADD COLUMN mfa_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER permissions_json');
      }
      const [mfaSecretCols] = await db.query("SHOW COLUMNS FROM admins LIKE 'mfa_secret'");
      if (!mfaSecretCols.length) {
        await db.query('ALTER TABLE admins ADD COLUMN mfa_secret VARCHAR(255) NULL AFTER mfa_enabled');
      } else {
        await db.query('ALTER TABLE admins MODIFY COLUMN mfa_secret VARCHAR(255) NULL');
      }
      const [failCols] = await db.query("SHOW COLUMNS FROM admins LIKE 'failed_login_attempts'");
      if (!failCols.length) {
        await db.query('ALTER TABLE admins ADD COLUMN failed_login_attempts INT UNSIGNED NOT NULL DEFAULT 0 AFTER mfa_secret');
      }
      const [lockCols] = await db.query("SHOW COLUMNS FROM admins LIKE 'locked_until'");
      if (!lockCols.length) {
        await db.query('ALTER TABLE admins ADD COLUMN locked_until DATETIME NULL AFTER failed_login_attempts');
      }
      const [hospMfaCols] = await db.query("SHOW COLUMNS FROM hospitals LIKE 'mfa_required'");
      if (!hospMfaCols.length) {
        await db.query('ALTER TABLE hospitals ADD COLUMN mfa_required TINYINT(1) NOT NULL DEFAULT 0 AFTER verification_status');
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS medical_record_audit_logs (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          audit_code VARCHAR(32) NOT NULL,
          hospital_id BIGINT UNSIGNED NOT NULL,
          record_code VARCHAR(32) NULL,
          actor_type ENUM('admin', 'patient', 'system') NOT NULL DEFAULT 'admin',
          actor_id BIGINT UNSIGNED NULL,
          actor_name VARCHAR(120) NOT NULL,
          actor_role VARCHAR(60) NOT NULL DEFAULT 'Staff',
          action VARCHAR(60) NOT NULL,
          details VARCHAR(500) NULL,
          ip_address VARCHAR(64) NULL,
          prev_hash VARCHAR(64) NULL,
          entry_hash VARCHAR(64) NULL,
          ist_timestamp VARCHAR(40) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_audit_code (audit_code),
          KEY idx_audit_hospital_time (hospital_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      const [prevHashCols] = await db.query("SHOW COLUMNS FROM medical_record_audit_logs LIKE 'prev_hash'");
      if (!prevHashCols.length) {
        await db.query('ALTER TABLE medical_record_audit_logs ADD COLUMN prev_hash VARCHAR(64) NULL AFTER ip_address');
        await db.query('ALTER TABLE medical_record_audit_logs ADD COLUMN entry_hash VARCHAR(64) NULL AFTER prev_hash');
        await db.query('ALTER TABLE medical_record_audit_logs ADD COLUMN ist_timestamp VARCHAR(40) NULL AFTER entry_hash');
      }
      await db.query(`
        CREATE TABLE IF NOT EXISTS encrypted_backups (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          backup_code VARCHAR(36) NOT NULL,
          hospital_id BIGINT UNSIGNED NOT NULL,
          backup_type ENUM('manual', 'scheduled') NOT NULL DEFAULT 'manual',
          encryption_alg VARCHAR(32) NOT NULL DEFAULT 'aes-256-gcm',
          iv_hex VARCHAR(64) NOT NULL,
          auth_tag_hex VARCHAR(64) NOT NULL,
          checksum_sha256 VARCHAR(64) NOT NULL,
          encrypted_payload LONGTEXT NOT NULL,
          summary_json TEXT NULL,
          created_by_admin_id BIGINT UNSIGNED NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_backup_code (backup_code),
          KEY idx_backup_hospital_time (hospital_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await db.query('UPDATE admins SET is_central_admin = 1 WHERE id = 1');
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

const ALL_HOSPITAL_PERMISSIONS = [
  'manage_hospital',
  'manage_staff',
  'manage_pin',
  'manage_doctors',
  'manage_departments',
  'manage_appointments',
  'manage_queue',
  'manage_emergency',
  'manage_patients',
  'manage_billing',
  'manage_records',
  'view_audit_logs',
  'manage_backups'
];

const ROLE_DEFAULT_PERMISSIONS = {
  Founder: [...ALL_HOSPITAL_PERMISSIONS],
  Doctor: ['manage_appointments', 'manage_queue', 'manage_patients', 'manage_records', 'view_audit_logs'],
  Staff: ['manage_appointments', 'manage_queue', 'manage_emergency', 'manage_patients', 'manage_billing', 'manage_departments'],
  Administrator: [...ALL_HOSPITAL_PERMISSIONS]
};

function resolveAdminPermissions(admin) {
  if (!admin) return [];
  if (Boolean(admin.is_founder ?? admin.isFounder)) {
    return [...ALL_HOSPITAL_PERMISSIONS];
  }
  const rawJson = admin.permissions_json ?? admin.permissionsJson;
  if (typeof rawJson === 'string' && rawJson.trim()) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        return parsed.filter((p) => ALL_HOSPITAL_PERMISSIONS.includes(p));
      }
    } catch {}
  }
  const roleKey = admin.role === 'Doctor' ? 'Doctor' : admin.role === 'Staff' ? 'Staff' : 'Administrator';
  return [...(ROLE_DEFAULT_PERMISSIONS[roleKey] || ROLE_DEFAULT_PERMISSIONS.Staff)];
}

function hasAdminPermission(admin, perm) {
  if (!admin) return false;
  if (Boolean(admin.is_founder ?? admin.isFounder)) return true;
  return resolveAdminPermissions(admin).includes(perm);
}

function requirePermission(perm, label) {
  return (req, res, next) => {
    if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
    if (!hasAdminPermission(req.admin, perm)) {
      return res.status(403).json({
        message: `Access denied: your role (${req.admin.role || 'Staff'}) does not have ${label || perm} permission.`
      });
    }
    next();
  };
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function generateBase32Secret(byteLen = 20) {
  const buf = randomBytes(byteLen);
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32ToBuffer(base32Str) {
  const clean = String(base32Str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpCode(secret, stepOffset = 0) {
  const key = base32ToBuffer(secret);
  const counter = Math.floor(Date.now() / 1000 / 30) + stepOffset;
  const msg = Buffer.alloc(8);
  msg.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(code % 1000000).padStart(6, '0');
}

function verifyTotpCode(secret, candidate) {
  if (!secret || typeof candidate !== 'string' || !/^\d{6}$/.test(candidate.trim())) return false;
  const clean = candidate.trim();
  for (const offset of [-1, 0, 1]) {
    const expected = generateTotpCode(secret, offset);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(clean))) return true;
  }
  return false;
}

function getBackupCipherKey() {
  const master = process.env.BACKUP_ENCRYPTION_KEY || process.env.SESSION_SECRET || process.env.DB_PASSWORD || 'arogyadesk-national-health-aes256-key';
  return scryptSync(String(master), 'arogyadesk-salt-v1', 32);
}

let phiCipherKeyCache = null;
function getPhiCipherKey() {
  if (!phiCipherKeyCache) {
    const master = process.env.PHI_ENCRYPTION_KEY || process.env.BACKUP_ENCRYPTION_KEY || process.env.SESSION_SECRET || process.env.DB_PASSWORD || 'arogyadesk-national-health-aes256-key';
    phiCipherKeyCache = scryptSync(String(master), 'arogyadesk-phi-salt-v1', 32);
  }
  return phiCipherKeyCache;
}

function encryptSensitiveField(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value);
  if (text.startsWith('enc:v1:')) return text;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getPhiCipherKey(), iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('base64')}`;
}

function decryptSensitiveField(stored) {
  if (stored === null || stored === undefined || stored === '') return '';
  const text = String(stored);
  if (!text.startsWith('enc:v1:')) return text;
  try {
    const parts = text.split(':');
    if (parts.length !== 5) return text;
    const iv = Buffer.from(parts[2], 'hex');
    const authTag = Buffer.from(parts[3], 'hex');
    const ciphertext = Buffer.from(parts[4], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', getPhiCipherKey(), iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    return '[Encrypted data unavailable]';
  }
}

function decryptMedicalRecordRow(row) {
  if (!row) return row;
  return {
    ...row,
    diagnosis: decryptSensitiveField(row.diagnosis),
    medications: decryptSensitiveField(row.medications),
    labResults: decryptSensitiveField(row.labResults),
    notes: decryptSensitiveField(row.notes)
  };
}

function decryptPatientRow(row, hideRestrictedClinicalNotes = false) {
  if (!row) return row;
  if (hideRestrictedClinicalNotes) {
    return {
      ...row,
      conditionDetails: '[Restricted to Doctor Role]',
      patientMessage: decryptSensitiveField(row.patientMessage),
      doctorInstructions: '[Restricted to Doctor Role]'
    };
  }
  return {
    ...row,
    conditionDetails: decryptSensitiveField(row.conditionDetails),
    patientMessage: decryptSensitiveField(row.patientMessage),
    doctorInstructions: decryptSensitiveField(row.doctorInstructions)
  };
}

function istTimestampNow() {
  const istMs = Date.now() + 330 * 60 * 1000;
  return new Date(istMs).toISOString().replace('Z', '+05:30');
}

function encryptBackupJson(payloadObj) {
  const key = getBackupCipherKey();
  const iv = randomBytes(12);
  const plaintext = JSON.stringify(payloadObj);
  const checksumSha256 = createHash('sha256').update(plaintext, 'utf8').digest('hex');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    checksumSha256,
    encryptedPayload: encrypted.toString('base64')
  };
}

function decryptBackupJson(record) {
  const key = getBackupCipherKey();
  const iv = Buffer.from(record.iv_hex, 'hex');
  const authTag = Buffer.from(record.auth_tag_hex, 'hex');
  const ciphertext = Buffer.from(record.encrypted_payload, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  const actualHash = createHash('sha256').update(decrypted, 'utf8').digest('hex');
  if (actualHash !== record.checksum_sha256) {
    throw new Error('Encrypted backup checksum verification failed.');
  }
  return JSON.parse(decrypted);
}

async function logMedicalRecordAudit({ hospitalId, recordCode = null, actorType = 'admin', actorId = null, actorName = 'System', actorRole = 'System', action, details = '', req = null }) {
  try {
    if (!hospitalId || !action) return;
    const auditCode = `AUD-${Date.now().toString(36).toUpperCase().slice(-5)}-${randomBytes(2).toString('hex').toUpperCase()}`;
    const ipAddress = req ? String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64) : 'system';
    const istTs = istTimestampNow();
    const [[lastRow]] = await db.execute(
      'SELECT entry_hash FROM medical_record_audit_logs WHERE hospital_id = ? ORDER BY id DESC LIMIT 1',
      [hospitalId]
    );
    const prevHash = lastRow?.entry_hash || 'GENESIS';
    const cleanName = String(actorName || 'System').slice(0, 120);
    const cleanRole = String(actorRole || 'Staff').slice(0, 60);
    const cleanAction = String(action).slice(0, 60);
    const cleanDetails = details ? String(details).slice(0, 500) : null;
    const entryHash = createHash('sha256')
      .update([prevHash, hospitalId, cleanAction, recordCode || '', actorId || '', cleanDetails || '', istTs].join('|'))
      .digest('hex');
    await db.execute(
      `INSERT INTO medical_record_audit_logs
       (audit_code, hospital_id, record_code, actor_type, actor_id, actor_name, actor_role, action, details, ip_address, prev_hash, entry_hash, ist_timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [auditCode, hospitalId, recordCode, actorType, actorId, cleanName, cleanRole, cleanAction, cleanDetails, ipAddress || null, prevHash, entryHash, istTs]
    );
  } catch (err) {
    console.error('Audit log write skipped:', err.message);
  }
}

async function createEncryptedHospitalBackup(hospitalId, { backupType = 'manual', adminId = null } = {}) {
  await ensureAuthTables();
  await ensureDashboardTables();
  await ensurePatientsTable();
  await ensureAppointmentsTable();
  await ensureMedicalRecordsTables();
  const [departmentsRows] = await db.execute('SELECT name, description, icon, doctor_count, patient_count FROM departments WHERE hospital_id = ?', [hospitalId]);
  const [doctorsRows] = await db.execute('SELECT name, department_id, initials, color, patient_count, status, experience, service_type, consultation_fee, employment_status FROM doctors WHERE hospital_id = ?', [hospitalId]);
  const [patientsRows] = await db.execute('SELECT name, age, gender, phone, condition_details, patient_message, doctor_instructions FROM patients WHERE hospital_id = ?', [hospitalId]);
  const [appointmentsRows] = await db.execute('SELECT appointment_code, token_number, patient_name, patient_phone, doctor_name, department, appointment_type, consultation_fee, payment_status, payment_method, status, queue_status, appointment_date, appointment_time FROM appointments WHERE hospital_id = ?', [hospitalId]);
  const [invoicesRows] = await db.execute('SELECT invoice_number, patient_name, service, amount, status FROM invoices WHERE hospital_id = ?', [hospitalId]);
  const [recordsRows] = await db.execute('SELECT record_code, patient_name, patient_phone, doctor_name, record_type, title, diagnosis, medications, lab_results, notes FROM medical_records WHERE hospital_id = ?', [hospitalId]);

  const snapshot = {
    version: 1,
    hospitalId,
    exportedAt: new Date().toISOString(),
    data: {
      departments: departmentsRows,
      doctors: doctorsRows,
      patients: patientsRows,
      appointments: appointmentsRows,
      invoices: invoicesRows,
      medicalRecords: recordsRows
    }
  };
  const summary = {
    departments: departmentsRows.length,
    doctors: doctorsRows.length,
    patients: patientsRows.length,
    appointments: appointmentsRows.length,
    invoices: invoicesRows.length,
    medicalRecords: recordsRows.length
  };
  const enc = encryptBackupJson(snapshot);
  const backupCode = `BKP-${Date.now().toString(36).toUpperCase().slice(-5)}-${randomBytes(2).toString('hex').toUpperCase()}`;
  await db.execute(
    `INSERT INTO encrypted_backups
     (backup_code, hospital_id, backup_type, encryption_alg, iv_hex, auth_tag_hex, checksum_sha256, encrypted_payload, summary_json, created_by_admin_id)
     VALUES (?, ?, ?, 'aes-256-gcm', ?, ?, ?, ?, ?, ?)`,
    [backupCode, hospitalId, backupType, enc.ivHex, enc.authTagHex, enc.checksumSha256, enc.encryptedPayload, JSON.stringify(summary), adminId]
  );
  return {
    backupCode,
    hospitalId,
    backupType,
    encryptionAlg: 'aes-256-gcm',
    checksumSha256: enc.checksumSha256,
    summary,
    createdAt: new Date().toISOString()
  };
}

function publicAdmin(admin) {
  return {
    id: admin.id,
    name: admin.name,
    email: admin.email,
    phone: admin.mobile_phone || admin.phone || '',
    role: admin.role,
    isFounder: Boolean(admin.is_founder ?? admin.isFounder),
    isCentralAdmin: Boolean(admin.is_central_admin ?? admin.isCentralAdmin),
    permissions: resolveAdminPermissions(admin),
    mfaEnabled: Boolean(admin.mfa_enabled ?? admin.mfaEnabled),
    hospitalMfaRequired: Boolean(admin.mfa_required ?? admin.hospitalMfaRequired),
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
           admins.is_founder, admins.is_central_admin, admins.permissions_json,
           admins.mfa_enabled, admins.status, admins.hospital_id,
           hospitals.name AS hospital_name, hospitals.staff_pin_hash, hospitals.mfa_required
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
  const district = typeof req.body?.district === 'string' && req.body.district.trim() ? req.body.district.trim().slice(0, 100) : city;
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
        "INSERT INTO hospitals (name, hospital_type, address, city, district, state, phone, facilities_text, total_beds, available_beds, icu_beds, available_icu_beds, ambulance_count, accreditation, about, verification_status, staff_pin_hash, pin_updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', ?, NOW())",
        [hospitalName, hospitalType, address || null, city || null, district || null, state || null, hospitalPhone || null, facilityData.facilitiesText, facilityData.totalBeds, facilityData.availableBeds, facilityData.icuBeds, facilityData.availableIcuBeds, facilityData.ambulanceCount, facilityData.accreditation, facilityData.about, staffPinHash]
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
             admins.is_founder, admins.is_central_admin, admins.permissions_json,
             admins.mfa_enabled, admins.mfa_secret, admins.failed_login_attempts, admins.locked_until,
             admins.status, admins.password_hash,
             admins.hospital_id, hospitals.name AS hospital_name, hospitals.staff_pin_hash, hospitals.mfa_required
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
    if (admin?.locked_until && new Date(admin.locked_until).getTime() > Date.now()) {
      const minsLeft = Math.max(1, Math.ceil((new Date(admin.locked_until).getTime() - Date.now()) / 60000));
      return res.status(429).json({ message: `Account temporarily locked after failed login attempts. Try again in ${minsLeft} minute(s).` });
    }
    const passwordMatches = admin && password.length <= 200 ? await verifyPassword(password, admin.password_hash) : false;
    if (!passwordMatches) {
      if (admin?.id) {
        const nextFails = Number(admin.failed_login_attempts || 0) + 1;
        if (nextFails >= 5) {
          await db.execute('UPDATE admins SET failed_login_attempts = ?, locked_until = DATE_ADD(NOW(), INTERVAL 15 MINUTE) WHERE id = ?', [nextFails, admin.id]);
        } else {
          await db.execute('UPDATE admins SET failed_login_attempts = ? WHERE id = ?', [nextFails, admin.id]);
        }
      }
      return res.status(401).json({ message: 'Email, mobile number ya password galat hai.' });
    }

    const pinCheck = await verifyHospitalPinForLogin(admin, staffPin);
    if (!pinCheck.ok) {
      return res.status(pinCheck.status).json({ message: pinCheck.message });
    }

    if (Number(admin.failed_login_attempts || 0) > 0 || admin.locked_until) {
      await db.execute('UPDATE admins SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?', [admin.id]);
    }

    const connection = await db.getConnection();
    try {
      const totpMfaActive = Boolean(admin.mfa_enabled && admin.mfa_secret);
      const hospitalMfaActive = Boolean(admin.mfa_required);
      if (totpMfaActive) {
        const challengeToken = randomBytes(32).toString('hex');
        const challengeHash = hashSessionToken(challengeToken);
        await connection.execute('DELETE FROM admin_login_challenges WHERE expires_at <= NOW() OR admin_id = ?', [admin.id]);
        await connection.execute(
          `INSERT INTO admin_login_challenges (admin_id, challenge_hash, otp_hash, demo_mode, expires_at)
           VALUES (?, ?, '', 2, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
          [admin.id, challengeHash]
        );
        return res.json({ otpRequired: true, mfaMethod: 'totp', challengeToken, phoneMasked: maskPhone(admin.mobile_phone) });
      }
      if (hospitalMfaActive || req.body?.requireMfa === true) {
        const demoCode = createDemoOtp();
        const otpHash = createHash('sha256').update(demoCode).digest('hex');
        const challengeToken = randomBytes(32).toString('hex');
        const challengeHash = hashSessionToken(challengeToken);
        await connection.execute('DELETE FROM admin_login_challenges WHERE expires_at <= NOW() OR admin_id = ?', [admin.id]);
        await connection.execute(
          `INSERT INTO admin_login_challenges (admin_id, challenge_hash, otp_hash, demo_mode, expires_at)
           VALUES (?, ?, ?, 1, DATE_ADD(NOW(), INTERVAL 10 MINUTE))`,
          [admin.id, challengeHash, otpHash]
        );
        return res.json({ otpRequired: true, mfaMethod: 'otp', challengeToken, demoCode: isDemoOtpEnabled() || !isTwilioConfigured() ? demoCode : undefined, phoneMasked: maskPhone(admin.mobile_phone) });
      }
      if (isTwilioConfigured() && !isDemoOtpEnabled()) {
        const challenge = await createOtpChallenge(connection, admin.id, admin.mobile_phone);
        return res.json({ otpRequired: true, mfaMethod: 'sms', ...challenge, phoneMasked: maskPhone(admin.mobile_phone) });
      }

      const sessionToken = await createAdminSession(connection, admin.id);
      setSessionCookie(res, sessionToken);
      await logMedicalRecordAudit({ hospitalId: admin.hospital_id || 1, actorType: 'admin', actorId: admin.id, actorName: admin.name, actorRole: admin.role, action: 'LOGIN_SUCCESS', details: 'Authenticated with Staff PIN + Password', req });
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
      admins.id, admins.name, admins.email, admins.is_founder, admins.is_central_admin,
      admins.permissions_json, admins.mfa_enabled, admins.mfa_secret, admins.status,
      admins.mobile_phone, admins.role, admins.hospital_id,
      hospitals.name AS hospital_name, hospitals.staff_pin_hash, hospitals.mfa_required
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
    if (Number(challenge.demo_mode) === 2) {
      approved = verifyTotpCode(decryptSensitiveField(challenge.mfa_secret), code);
    } else if (Number(challenge.demo_mode) === 1) {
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
  const availBedsRaw = body.availableBeds === '' || body.availableBeds === null || body.availableBeds === undefined ? null : Number(body.availableBeds);
  const availIcuRaw = body.availableIcuBeds === '' || body.availableIcuBeds === null || body.availableIcuBeds === undefined ? null : Number(body.availableIcuBeds);
  const availableBeds = Number.isInteger(availBedsRaw) && availBedsRaw >= 0 && availBedsRaw <= 100000
    ? availBedsRaw
    : (totalBeds !== null ? Math.max(Math.floor(totalBeds * 0.25), 0) : null);
  const availableIcuBeds = Number.isInteger(availIcuRaw) && availIcuRaw >= 0 && availIcuRaw <= 50000
    ? availIcuRaw
    : (icuBeds !== null ? Math.max(Math.floor(icuBeds * 0.25), 0) : null);
  const ambRaw = body.ambulanceCount === '' || body.ambulanceCount === null || body.ambulanceCount === undefined ? 2 : Number(body.ambulanceCount);
  const ambulanceCount = Number.isInteger(ambRaw) && ambRaw >= 0 && ambRaw <= 500 ? ambRaw : 2;
  const accreditation = typeof body.accreditation === 'string' && body.accreditation.trim() ? body.accreditation.trim().slice(0, 120) : null;
  const about = typeof body.about === 'string' && body.about.trim() ? body.about.trim().slice(0, 1000) : null;
  return {
    facilities: cleanList,
    facilitiesText: cleanList.length ? cleanList.join(', ') : null,
    totalBeds,
    availableBeds,
    icuBeds,
    availableIcuBeds,
    ambulanceCount,
    accreditation,
    about
  };
}

async function fetchHospitalsWithFounders(currentHospitalId = null) {
  await ensureAuthTables();
  await ensureDashboardTables();
  const hasCurrent = currentHospitalId !== null && Number.isInteger(Number(currentHospitalId));
  const orderSql = hasCurrent
    ? "ORDER BY (hospitals.id = ?) DESC, (hospitals.verification_status = 'Verified') DESC, (hospitals.hospital_type = 'government') DESC, hospitals.name ASC"
    : "ORDER BY (hospitals.verification_status = 'Verified') DESC, (hospitals.hospital_type = 'government') DESC, hospitals.name ASC";
  const params = hasCurrent ? [Number(currentHospitalId)] : [];
  const [rows] = await db.execute(`
    SELECT hospitals.id, hospitals.name, hospitals.hospital_type AS hospitalType,
           hospitals.address, hospitals.city, hospitals.district, hospitals.state, hospitals.phone,
           hospitals.facilities_text AS facilitiesText,
           hospitals.total_beds AS totalBeds,
           hospitals.available_beds AS availableBeds,
           hospitals.icu_beds AS icuBeds,
           hospitals.available_icu_beds AS availableIcuBeds,
           hospitals.ambulance_count AS ambulanceCount,
           hospitals.verification_status AS verificationStatus,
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
    district: row.district || row.city || null,
    state: row.state,
    phone: row.phone,
    facilities: row.facilitiesText ? row.facilitiesText.split(',').map((s) => s.trim()).filter(Boolean) : [],
    totalBeds: row.totalBeds !== null ? Number(row.totalBeds) : null,
    availableBeds: row.availableBeds !== null ? Number(row.availableBeds) : null,
    icuBeds: row.icuBeds !== null ? Number(row.icuBeds) : null,
    availableIcuBeds: row.availableIcuBeds !== null ? Number(row.availableIcuBeds) : null,
    ambulanceCount: Number(row.ambulanceCount ?? 2),
    verificationStatus: row.verificationStatus || 'Verified',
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
    const stateFilter = typeof req.query?.state === 'string' ? req.query.state.trim().toLowerCase() : '';
    const districtFilter = typeof req.query?.district === 'string' ? req.query.district.trim().toLowerCase() : '';
    const verifiedOnly = req.query?.verifiedOnly === '1' || req.query?.verifiedOnly === 'true';
    const filtered = rows.filter((h) => {
      if (stateFilter && stateFilter !== 'all' && (h.state || '').toLowerCase() !== stateFilter) return false;
      if (districtFilter && districtFilter !== 'all' && (h.district || h.city || '').toLowerCase() !== districtFilter) return false;
      if (verifiedOnly && h.verificationStatus !== 'Verified') return false;
      return h.verificationStatus !== 'Suspended';
    });
    res.json(filtered);
  } catch (error) {
    console.error('Public hospitals fetch error:', error.message);
    res.status(500).json({ message: 'Hospitals could not be loaded.' });
  }
});

app.get('/api/public/hospitals/:hospitalId/queue', async (req, res) => {
  try {
    await ensureAppointmentsTable();
    const hospitalId = Number(req.params.hospitalId);
    if (!Number.isInteger(hospitalId) || hospitalId < 1) {
      return res.status(400).json({ message: 'Invalid hospital.' });
    }
    const today = localNowDateTime().date;
    const [rows] = await db.execute(`
      SELECT doctor_name AS doctor, department, appointment_type AS appointmentType,
             token_number AS tokenNumber, queue_status AS queueStatus
      FROM appointments
      WHERE hospital_id = ? AND appointment_date = ? AND status <> 'Cancelled'
      ORDER BY token_number ASC, id ASC
    `, [hospitalId, today]);
    const serving = rows.filter((r) => r.queueStatus === 'In Progress');
    const waiting = rows.filter((r) => r.queueStatus === 'Waiting');
    res.json({
      date: today,
      nowServing: serving.map((s) => ({
        ...s,
        tokenDisplay: formatTokenDisplay(s.appointmentType, s.tokenNumber)
      })),
      waitingCount: waiting.length,
      totalToday: rows.length
    });
  } catch (error) {
    console.error('Public queue fetch error:', error.message);
    res.status(500).json({ message: 'Live queue could not be loaded.' });
  }
});

app.post('/api/public/emergency-sos', async (req, res) => {
  const body = req.body || {};
  const hospitalId = Number(body.hospitalId);
  const patientName = typeof body.patientName === 'string' ? body.patientName.trim().slice(0, 120) : '';
  const patientPhone = normalizeMobilePhone(body.patientPhone);
  const emergencyType = typeof body.emergencyType === 'string' ? body.emergencyType.trim().slice(0, 100) : 'Critical Emergency';
  const pickupLocation = typeof body.pickupLocation === 'string' ? body.pickupLocation.trim().slice(0, 255) : '';
  const needsAmbulance = body.needsAmbulance !== false;
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : '';
  const etaRaw = body.etaMinutes === '' || body.etaMinutes === undefined || body.etaMinutes === null ? 15 : Number(body.etaMinutes);
  const etaMinutes = Number.isInteger(etaRaw) && etaRaw >= 1 && etaRaw <= 360 ? etaRaw : 15;

  if (!Number.isInteger(hospitalId) || hospitalId < 1 || !patientName || !validMobilePhone(patientPhone)) {
    return res.status(400).json({ message: 'Select a hospital and enter patient name and valid 10-digit mobile number.' });
  }
  try {
    await ensureAuthTables();
    await ensureEmergencyTable();
    const [hRows] = await db.execute(
      'SELECT id, name, phone, available_beds AS availableBeds, available_icu_beds AS availableIcuBeds FROM hospitals WHERE id = ? AND active = 1 LIMIT 1',
      [hospitalId]
    );
    if (!hRows.length) return res.status(404).json({ message: 'Selected hospital was not found.' });
    const loggedInPatient = await getPatientForToken(getPatientSessionToken(req));
    const alertCode = `SOS-${Date.now().toString(36).toUpperCase().slice(-5)}-${randomBytes(2).toString('hex').toUpperCase()}`;
    const initialStatus = needsAmbulance ? 'Reported' : 'Preparing ER';
    await db.execute(`
      INSERT INTO emergency_alerts
      (alert_code, hospital_id, patient_account_id, patient_name, patient_phone, emergency_type, pickup_location, needs_ambulance, eta_minutes, notes, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [alertCode, hospitalId, loggedInPatient ? loggedInPatient.id : null, patientName, patientPhone, emergencyType, pickupLocation || 'Direct arrival to Emergency', needsAmbulance ? 1 : 0, etaMinutes, notes || null, initialStatus]);
    res.status(201).json({
      id: alertCode,
      hospitalId,
      hospitalName: hRows[0].name,
      hospitalPhone: hRows[0].phone,
      availableBeds: hRows[0].availableBeds,
      availableIcuBeds: hRows[0].availableIcuBeds,
      emergencyType,
      needsAmbulance,
      etaMinutes,
      status: initialStatus,
      message: `Emergency SOS alert sent to ${hRows[0].name}. Their Emergency Desk has been notified of your arrival.`
    });
  } catch (error) {
    console.error('Emergency SOS error:', error.message);
    res.status(500).json({ message: 'Could not send emergency alert.' });
  }
});

app.get('/api/public/patient/emergencies', async (req, res) => {
  try {
    await ensureAuthTables();
    await ensureEmergencyTable();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient.' });
    const [rows] = await db.execute(`
      SELECT emergency_alerts.alert_code AS id, emergency_alerts.hospital_id AS hospitalId,
             COALESCE(hospitals.name, 'Hospital') AS hospitalName, hospitals.phone AS hospitalPhone,
             emergency_alerts.emergency_type AS emergencyType, emergency_alerts.pickup_location AS pickupLocation,
             emergency_alerts.needs_ambulance AS needsAmbulance, emergency_alerts.eta_minutes AS etaMinutes,
             emergency_alerts.status, emergency_alerts.assigned_ambulance AS assignedAmbulance,
             DATE_FORMAT(emergency_alerts.created_at, '%Y-%m-%d %H:%i') AS createdAt
      FROM emergency_alerts
      LEFT JOIN hospitals ON hospitals.id = emergency_alerts.hospital_id
      WHERE emergency_alerts.patient_account_id = ? OR emergency_alerts.patient_phone = ?
      ORDER BY emergency_alerts.id DESC
    `, [patient.id, patient.mobile_phone]);
    res.json(rows.map((r) => ({ ...r, needsAmbulance: Boolean(r.needsAmbulance) })));
  } catch (error) {
    console.error('Patient emergencies fetch error:', error.message);
    res.status(500).json({ message: 'Could not load emergency requests.' });
  }
});

app.get('/api/public/patient/records', async (req, res) => {
  try {
    await ensureAuthTables();
    await ensureMedicalRecordsTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient to view medical records.' });
    const [rows] = await db.execute(`
      SELECT medical_records.record_code AS id, medical_records.hospital_id AS hospitalId,
             COALESCE(hospitals.name, 'Hospital') AS hospitalName,
             medical_records.doctor_name AS doctorName, medical_records.record_type AS recordType,
             medical_records.title, medical_records.diagnosis, medical_records.medications,
             medical_records.lab_results AS labResults, medical_records.notes,
             DATE_FORMAT(medical_records.created_at, '%Y-%m-%d') AS createdAt,
             active_shares.share_code AS activeShareCode
      FROM medical_records
      LEFT JOIN hospitals ON hospitals.id = medical_records.hospital_id
      LEFT JOIN (
        SELECT record_id, MAX(share_code) AS share_code
        FROM record_share_consents
        WHERE active = 1 AND (expires_at IS NULL OR expires_at > NOW())
        GROUP BY record_id
      ) AS active_shares ON active_shares.record_id = medical_records.id
      WHERE medical_records.patient_account_id = ? OR medical_records.patient_phone = ?
      ORDER BY medical_records.id DESC
    `, [patient.id, patient.mobile_phone]);
    for (const hid of [...new Set(rows.map((r) => r.hospitalId).filter(Boolean))]) {
      await logMedicalRecordAudit({ hospitalId: hid, actorType: 'patient', actorId: patient.id, actorName: patient.name, actorRole: 'Patient', action: 'PATIENT_VIEW_RECORDS', details: `Viewed ${rows.filter((r) => r.hospitalId === hid).length} personal health record(s)`, req });
    }
    res.json(rows.map(decryptMedicalRecordRow));
  } catch (error) {
    console.error('Patient records fetch error:', error.message);
    res.status(500).json({ message: 'Could not load medical records.' });
  }
});

app.post('/api/public/patient/records/:code/share', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  const targetHospitalName = typeof req.body?.targetHospitalName === 'string' ? req.body.targetHospitalName.trim().slice(0, 150) : '';
  if (!code) return res.status(400).json({ message: 'Valid record code required.' });
  try {
    await ensureAuthTables();
    await ensureMedicalRecordsTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient.' });
    const [records] = await db.execute(
      'SELECT id, hospital_id FROM medical_records WHERE record_code = ? AND (patient_account_id = ? OR patient_phone = ?) LIMIT 1',
      [code, patient.id, patient.mobile_phone]
    );
    if (!records.length) return res.status(404).json({ message: 'Medical record not found for your account.' });
    const shareCode = `SHR-${randomBytes(3).toString('hex').toUpperCase()}`;
    await db.execute(
      'INSERT INTO record_share_consents (share_code, patient_account_id, record_id, target_hospital_name, active, expires_at) VALUES (?, ?, ?, ?, 1, DATE_ADD(NOW(), INTERVAL 7 DAY))',
      [shareCode, patient.id, records[0].id, targetHospitalName || null]
    );
    await logMedicalRecordAudit({ hospitalId: records[0].hospital_id, recordCode: code, actorType: 'patient', actorId: patient.id, actorName: patient.name, actorRole: 'Patient', action: 'SHARE_CONSENT_CREATED', details: `Generated consent code ${shareCode}${targetHospitalName ? ` for ${targetHospitalName}` : ''}`, req });
    res.status(201).json({
      recordCode: code,
      shareCode,
      message: `Consent share code ${shareCode} generated. Only an authorized doctor with your consent can view this record.`
    });
  } catch (error) {
    console.error('Record share consent error:', error.message);
    res.status(500).json({ message: 'Could not create consent share code.' });
  }
});

app.get('/api/public/patient/dpdp/export', async (req, res) => {
  try {
    await ensureAuthTables();
    await ensureAppointmentsTable();
    await ensureMedicalRecordsTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient to export your DPDP data.' });
    const [appointments] = await db.execute(
      `SELECT a.appointment_code AS id, COALESCE(h.name, 'Hospital') AS hospitalName, a.hospital_id AS hospitalId,
              a.doctor_name AS doctor, a.department, a.appointment_type AS appointmentType,
              a.consultation_fee AS consultationFee, a.payment_status AS paymentStatus,
              DATE_FORMAT(a.appointment_date, '%Y-%m-%d') AS date, TIME_FORMAT(a.appointment_time, '%H:%i') AS time, a.status
       FROM appointments AS a LEFT JOIN hospitals AS h ON h.id = a.hospital_id
       WHERE a.patient_account_id = ? ORDER BY a.id DESC`,
      [patient.id]
    );
    const [records] = await db.execute(
      `SELECT mr.record_code AS id, mr.hospital_id AS hospitalId, COALESCE(h.name, 'Hospital') AS hospitalName,
              mr.doctor_name AS doctorName, mr.record_type AS recordType, mr.title, mr.diagnosis,
              mr.medications, mr.lab_results AS labResults, mr.notes, DATE_FORMAT(mr.created_at, '%Y-%m-%d') AS createdAt
       FROM medical_records AS mr LEFT JOIN hospitals AS h ON h.id = mr.hospital_id
       WHERE mr.patient_account_id = ? OR mr.patient_phone = ? ORDER BY mr.id DESC`,
      [patient.id, patient.mobile_phone]
    );
    const [consents] = await db.execute(
      `SELECT share_code AS shareCode, target_hospital_name AS targetHospitalName, active, expires_at AS expiresAt, created_at AS createdAt
       FROM record_share_consents WHERE patient_account_id = ? ORDER BY id DESC`,
      [patient.id]
    );
    for (const hid of [...new Set(records.map((r) => r.hospitalId).filter(Boolean))]) {
      await logMedicalRecordAudit({ hospitalId: hid, actorType: 'patient', actorId: patient.id, actorName: patient.name, actorRole: 'Patient', action: 'DPDP_DATA_EXPORT', details: 'Data Principal downloaded personal medical & appointment export', req });
    }
    res.json({
      dpdpActReference: 'Digital Personal Data Protection Act, 2023 (India)',
      exportedAtIst: istTimestampNow(),
      dataPrincipal: { id: patient.id, name: patient.name, phone: patient.mobile_phone, email: patient.email || null },
      appointments,
      medicalRecords: records.map(decryptMedicalRecordRow),
      consents
    });
  } catch (error) {
    console.error('DPDP export error:', error.message);
    res.status(500).json({ message: 'Could not export patient data.' });
  }
});

app.post('/api/public/patient/dpdp/erasure-request', async (req, res) => {
  try {
    await ensureAuthTables();
    await ensureMedicalRecordsTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient.' });
    const [revoked] = await db.execute('UPDATE record_share_consents SET active = 0 WHERE patient_account_id = ? AND active = 1', [patient.id]);
    const [hospRows] = await db.execute('SELECT DISTINCT hospital_id FROM medical_records WHERE patient_account_id = ? OR patient_phone = ?', [patient.id, patient.mobile_phone]);
    for (const { hospital_id: hid } of hospRows) {
      if (hid) await logMedicalRecordAudit({ hospitalId: hid, actorType: 'patient', actorId: patient.id, actorName: patient.name, actorRole: 'Patient', action: 'DPDP_CONSENT_WITHDRAWAL', details: `Withdrew all share consents (${revoked.affectedRows || 0} revoked)`, req });
    }
    res.json({ withdrawnConsents: revoked.affectedRows || 0, message: 'All third-party hospital sharing consents have been withdrawn immediately under DPDP Act 2023.' });
  } catch (error) {
    console.error('DPDP consent withdrawal error:', error.message);
    res.status(500).json({ message: 'Could not withdraw consents.' });
  }
});

app.patch('/api/public/patient/shares/:shareCode/revoke', async (req, res) => {
  const shareCode = typeof req.params.shareCode === 'string' ? req.params.shareCode.trim() : '';
  if (!shareCode) return res.status(400).json({ message: 'Valid share code required.' });
  try {
    await ensureAuthTables();
    await ensureMedicalRecordsTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient.' });
    const [shareMeta] = await db.execute(
      `SELECT rsc.id, mr.record_code, mr.hospital_id
       FROM record_share_consents AS rsc
       INNER JOIN medical_records AS mr ON mr.id = rsc.record_id
       WHERE rsc.share_code = ? AND rsc.patient_account_id = ? LIMIT 1`,
      [shareCode, patient.id]
    );
    const [result] = await db.execute(
      'UPDATE record_share_consents SET active = 0 WHERE share_code = ? AND patient_account_id = ?',
      [shareCode, patient.id]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Share consent not found.' });
    if (shareMeta.length) {
      await logMedicalRecordAudit({ hospitalId: shareMeta[0].hospital_id, recordCode: shareMeta[0].record_code, actorType: 'patient', actorId: patient.id, actorName: patient.name, actorRole: 'Patient', action: 'SHARE_CONSENT_REVOKED', details: `Revoked share code ${shareCode}`, req });
    }
    res.json({ shareCode, revoked: true, message: 'Sharing consent revoked immediately.' });
  } catch (error) {
    console.error('Revoke share error:', error.message);
    res.status(500).json({ message: 'Could not revoke sharing consent.' });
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
             appointments.token_number AS tokenNumber,
             appointments.queue_status AS queueStatus,
             appointments.consultation_fee AS consultationFee,
             appointments.payment_status AS paymentStatus,
             appointments.payment_method AS paymentMethod,
             appointments.payment_reference AS paymentReference,
             appointments.refund_reference AS refundReference,
             appointments.refund_amount AS refundAmount,
             DATE_FORMAT(appointments.paid_at, '%Y-%m-%d') AS paidAt
      FROM appointments
      LEFT JOIN hospitals ON hospitals.id = appointments.hospital_id
      WHERE appointments.patient_account_id = ?
      ORDER BY appointments.created_at DESC, appointments.id DESC
    `, [patient.id]);
    res.json(rows.map((r) => ({
      ...r,
      tokenDisplay: formatTokenDisplay(r.appointmentType, r.tokenNumber)
    })));
  } catch (error) {
    console.error('Patient appointments fetch error:', error.message);
    res.status(500).json({ message: 'Could not load your appointments.' });
  }
});

app.patch('/api/public/patient/appointments/:code/cancel', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  if (!code || code.length > 32) return res.status(400).json({ message: 'Valid booking reference required.' });
  let connection;
  try {
    await ensureAuthTables();
    await ensureAppointmentsTable();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient.' });
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [existing] = await connection.execute(
      'SELECT id, hospital_id, patient_name, doctor_name, status, payment_status, payment_reference, refund_reference, consultation_fee FROM appointments WHERE appointment_code = ? AND patient_account_id = ? LIMIT 1 FOR UPDATE',
      [code, patient.id]
    );
    if (!existing.length) {
      await connection.rollback();
      return res.status(404).json({ message: 'Appointment not found.' });
    }
    const retryFailedRefund = existing[0].status === 'Cancelled' && existing[0].payment_status === 'Refund Failed';
    if (!['Pending', 'Confirmed'].includes(existing[0].status) && !retryFailedRefund) {
      await connection.rollback();
      return res.status(400).json({ message: 'This appointment is already cancelled.' });
    }
    const result = await cancelAndRefundAppointment(connection, existing[0], code);
    await connection.commit();
    res.json(result);
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Patient appointment cancel error:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Could not cancel this booking.' });
  } finally {
    if (connection) connection.release();
  }
});

function formatTokenDisplay(appointmentType, tokenNumber) {
  if (!tokenNumber) return null;
  const prefix = appointmentType === 'emergency' ? 'EMG' : 'OPD';
  return `${prefix}-${String(tokenNumber).padStart(2, '0')}`;
}

async function allocateNextToken(connection, hospitalId, appointmentDate) {
  const [[row]] = await connection.execute(
    'SELECT COALESCE(MAX(token_number), 0) + 1 AS nextToken FROM appointments WHERE hospital_id = ? AND appointment_date = ? FOR UPDATE',
    [hospitalId, appointmentDate]
  );
  return Number(row?.nextToken || 1);
}

async function cancelAndRefundAppointment(connection, apptRow, appointmentCode) {
  const wasPaid = ['Paid', 'Refund Failed'].includes(apptRow.payment_status) && Number(apptRow.consultation_fee || 0) > 0;
  let refund = null;
  if (wasPaid) {
    if (!apptRow.payment_reference) {
      throw httpError('This paid appointment has no verified Razorpay payment reference. Contact the hospital before cancelling.', 409);
    }
    refund = await razorpayRequest(`payments/${encodeURIComponent(apptRow.payment_reference)}/refund`, {
      method: 'POST',
      body: {
        amount: Math.round(Number(apptRow.consultation_fee) * 100),
        notes: { appointment_code: appointmentCode }
      }
    });
    if (!refund.id || !['pending', 'processed'].includes(refund.status)) {
      throw httpError('Razorpay did not confirm the refund request. The appointment was not cancelled.', 502);
    }
  }
  const refundRef = refund?.id || null;
  const refundAmount = wasPaid ? Number(apptRow.consultation_fee || 0) : 0;
  await connection.execute(
    `UPDATE appointments
     SET status = 'Cancelled',
         queue_status = 'Cancelled',
         payment_status = IF(payment_status IN ('Paid', 'Refund Failed'), ?, payment_status),
         refund_reference = COALESCE(?, refund_reference),
         refunded_at = IF(? = 'Refunded', NOW(), refunded_at),
         refund_amount = IF(? > 0, ?, refund_amount)
     WHERE id = ?`,
    [refund?.status === 'processed' ? 'Refunded' : 'Refund Pending', refundRef, refund?.status === 'processed' ? 'Refunded' : null, refundAmount, refundAmount, apptRow.id]
  );
  await connection.execute(
    `UPDATE appointment_sms_notifications
     SET status = 'failed', next_attempt_at = NULL, last_error = 'Appointment cancelled.'
     WHERE appointment_id = ? AND status = 'pending'`,
    [apptRow.id]
  );
  if (wasPaid && refund.status === 'processed') {
    await connection.execute(
      `UPDATE invoices
       SET status = 'Cancelled'
       WHERE hospital_id = ? AND patient_name = ? AND service LIKE ? AND status = 'Paid'
       ORDER BY id DESC LIMIT 1`,
      [apptRow.hospital_id, apptRow.patient_name, `Doctor Fee · ${apptRow.doctor_name}%`]
    );
  }
  return {
    id: appointmentCode,
    status: 'Cancelled',
    queueStatus: 'Cancelled',
    paymentStatus: wasPaid ? (refund.status === 'processed' ? 'Refunded' : 'Refund Pending') : apptRow.payment_status,
    refundReference: refundRef,
    refundAmount,
    message: wasPaid
      ? `Appointment cancelled. Razorpay refund is ${refund.status === 'processed' ? 'processed' : 'pending'} (Ref: ${refundRef}).`
      : 'Appointment cancelled.'
  };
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

function isRazorpayConfigured() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET);
}

async function razorpayRequest(resource, { method = 'GET', body } = {}) {
  if (!isRazorpayConfigured()) {
    throw httpError('Online payments are not configured. Add Razorpay credentials to the backend .env file.', 503);
  }
  let response;
  try {
    response = await fetch(`https://api.razorpay.com/v1/${resource}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64')}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000)
    });
  } catch {
    throw httpError('Could not reach Razorpay. Check the network connection and payment configuration.', 502);
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`Razorpay request failed (${response.status}, code ${result.error?.code || 'unknown'}).`);
    throw httpError('Razorpay could not process this request. No payment status was changed.', 502);
  }
  return result;
}

function isValidRazorpaySignature(message, signature, secret) {
  if (typeof signature !== 'string' || !/^[a-f\d]{64}$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(message).digest();
  const actual = Buffer.from(signature, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function markAppointmentPaymentCaptured(orderId, payment) {
  await ensureDashboardTables();
  await ensureAppointmentsTable();
  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT id, appointment_code, hospital_id, patient_name, doctor_name, consultation_fee, status,
              payment_status, payment_reference, razorpay_order_id
       FROM appointments WHERE razorpay_order_id = ? LIMIT 1 FOR UPDATE`,
      [orderId]
    );
    if (!rows.length) throw httpError('Payment order is not linked to an appointment.', 404);
    const appointment = rows[0];
    const expectedAmount = Math.round(Number(appointment.consultation_fee) * 100);
    if (payment.order_id !== orderId || Number(payment.amount) !== expectedAmount || payment.currency !== 'INR' || payment.status !== 'captured') {
      throw httpError('Razorpay payment details do not match this appointment.', 409);
    }
    if (['Paid', 'Refund Pending', 'Refunded', 'Refund Failed'].includes(appointment.payment_status)) {
      if (appointment.payment_reference !== payment.id) {
        throw httpError('A different payment has already been recorded for this appointment.', 409);
      }
      await connection.commit();
      return { paymentStatus: appointment.payment_status, paymentReference: payment.id };
    }
    if (appointment.payment_status !== 'Unpaid') {
      throw httpError('This appointment is not awaiting payment.', 409);
    }
    const paymentMethod = String(payment.method || 'Online').slice(0, 40);
    if (appointment.status === 'Cancelled') {
      let refundStatus = 'Refund Pending';
      let refundId = null;
      try {
        const refund = await razorpayRequest(`payments/${encodeURIComponent(payment.id)}/refund`, {
          method: 'POST',
          body: {
            amount: expectedAmount,
            notes: { appointment_code: appointment.appointment_code }
          }
        });
        if (refund.id && ['pending', 'processed'].includes(refund.status)) {
          refundId = refund.id;
          refundStatus = refund.status === 'processed' ? 'Refunded' : 'Refund Pending';
        } else {
          console.error(`Razorpay did not confirm the cancellation refund for ${appointment.razorpay_order_id}.`);
        }
      } catch (error) {
        console.error(`Cancellation refund request failed for ${appointment.razorpay_order_id}:`, error.message);
      }
      await connection.execute(
        `UPDATE appointments
         SET payment_status = ?, payment_method = ?, payment_reference = ?, paid_at = NOW(),
             refund_reference = ?, refund_amount = ?, refunded_at = IF(? = 'Refunded', NOW(), refunded_at)
         WHERE id = ?`,
        [refundStatus, paymentMethod, payment.id, refundId, Number(appointment.consultation_fee), refundStatus, appointment.id]
      );
      const invoiceNumber = await recordPaidDoctorFeeInvoice(connection, {
        hospitalId: appointment.hospital_id,
        patientName: appointment.patient_name,
        doctorName: appointment.doctor_name,
        amount: appointment.consultation_fee,
        paymentMethod
      });
      if (refundStatus === 'Refunded') {
        await connection.execute("UPDATE invoices SET status = 'Cancelled' WHERE invoice_number = ?", [invoiceNumber]);
      }
      await connection.commit();
      return { paymentStatus: refundStatus, paymentReference: payment.id, paymentMethod };
    }
    await connection.execute(
      `UPDATE appointments
       SET payment_status = 'Paid', payment_method = ?, payment_reference = ?, paid_at = NOW()
       WHERE id = ?`,
      [paymentMethod, payment.id, appointment.id]
    );
    await recordPaidDoctorFeeInvoice(connection, {
      hospitalId: appointment.hospital_id,
      patientName: appointment.patient_name,
      doctorName: appointment.doctor_name,
      amount: appointment.consultation_fee,
      paymentMethod
    });
    await connection.commit();
    return { paymentStatus: 'Paid', paymentReference: payment.id, paymentMethod };
  } catch (error) {
    await connection.rollback().catch(() => {});
    throw error;
  } finally {
    connection.release();
  }
}

async function handleRazorpayWebhook(req, res) {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return res.status(503).json({ message: 'Razorpay webhook verification is not configured.' });
  const signature = req.get('x-razorpay-signature');
  if (!Buffer.isBuffer(req.body) || !isValidRazorpaySignature(req.body, signature, secret)) {
    return res.status(400).json({ message: 'Invalid Razorpay webhook signature.' });
  }
  try {
    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'payment.captured') {
      const payment = event.payload?.payment?.entity;
      if (payment?.order_id && payment?.id) await markAppointmentPaymentCaptured(payment.order_id, payment);
    } else if (event.event === 'refund.processed' || event.event === 'refund.failed') {
      const refund = event.payload?.refund?.entity;
      if (refund?.payment_id && refund?.id) {
        await ensureAppointmentsTable();
        const [rows] = await db.execute(
          `SELECT id, hospital_id, patient_name, doctor_name, consultation_fee, refund_reference
           FROM appointments
           WHERE payment_reference = ? AND status = 'Cancelled'
             AND payment_status IN ('Refund Pending', 'Refunded', 'Refund Failed')
             AND (refund_reference = ? OR refund_reference IS NULL)
           LIMIT 1`,
          [refund.payment_id, refund.id]
        );
        if (!rows.length) {
          console.warn(`Razorpay refund webhook did not match a pending appointment (${refund.id}).`);
        } else {
          const appointment = rows[0];
          if (Number(refund.amount) !== Math.round(Number(appointment.consultation_fee) * 100)) {
            console.warn(`Razorpay refund amount does not match appointment ${appointment.id} (${refund.id}).`);
          } else {
            const nextStatus = event.event === 'refund.processed' ? 'Refunded' : 'Refund Failed';
            await db.execute(
              `UPDATE appointments
               SET payment_status = ?, refund_reference = ?, refunded_at = IF(? = 'Refunded', NOW(), refunded_at)
               WHERE id = ? AND status = 'Cancelled'`,
              [nextStatus, refund.id, nextStatus, appointment.id]
            );
            if (nextStatus === 'Refunded') {
              await db.execute(
                `UPDATE invoices
                 SET status = 'Cancelled'
                 WHERE hospital_id = ? AND patient_name = ? AND service LIKE ? AND status = 'Paid'
                 ORDER BY id DESC LIMIT 1`,
                [appointment.hospital_id, appointment.patient_name, `Doctor Fee · ${appointment.doctor_name}%`]
              );
            }
          }
        }
      }
    }
    return res.json({ received: true });
  } catch (error) {
    console.error('Razorpay webhook processing error:', error.message);
    return res.status(500).json({ message: 'Razorpay webhook could not be processed.' });
  }
}

app.post('/api/public/patient/appointments/:code/payment-order', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  if (!code || code.length > 32) return res.status(400).json({ message: 'Valid booking reference required.' });
  let connection;
  try {
    await ensureAuthTables();
    await ensureAppointmentsTable();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient to pay online.' });
    connection = await db.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT id, consultation_fee, status, payment_status, razorpay_order_id
       FROM appointments WHERE appointment_code = ? AND patient_account_id = ? LIMIT 1 FOR UPDATE`,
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
    if (appt.payment_status !== 'Unpaid') {
      await connection.rollback();
      return res.status(400).json({ message: 'This appointment is not awaiting payment.' });
    }
    const feeNum = Number(appt.consultation_fee || 0);
    if (!Number.isFinite(feeNum) || feeNum <= 0 || !Number.isSafeInteger(Math.round(feeNum * 100))) {
      await connection.rollback();
      return res.status(400).json({ message: 'This appointment does not have a payable consultation fee.' });
    }
    const order = appt.razorpay_order_id
      ? await razorpayRequest(`orders/${encodeURIComponent(appt.razorpay_order_id)}`)
      : await razorpayRequest('orders', {
        method: 'POST',
        body: {
          amount: Math.round(feeNum * 100),
          currency: 'INR',
          receipt: code,
          notes: { appointment_code: code }
        }
      });
    if (!order.id || Number(order.amount) !== Math.round(feeNum * 100) || order.currency !== 'INR') {
      throw httpError('Razorpay returned an invalid payment order.', 502);
    }
    if (appt.razorpay_order_id && order.status === 'paid') {
      throw httpError('This Razorpay order is already paid. Refresh your appointment list to verify its status.', 409);
    }
    if (!appt.razorpay_order_id) {
      await connection.execute('UPDATE appointments SET razorpay_order_id = ? WHERE id = ?', [order.id, appt.id]);
    }
    await connection.commit();
    res.json({
      id: code,
      keyId: process.env.RAZORPAY_KEY_ID,
      orderId: order.id,
      amount: Number(order.amount),
      currency: order.currency,
      patientName: patient.name,
      patientEmail: patient.email || undefined,
      patientPhone: patient.mobile_phone || undefined,
      description: `OPD consultation · ${code}`
    });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Patient payment order error:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Could not create a Razorpay payment order.' });
  } finally {
    if (connection) connection.release();
  }
});

app.post('/api/public/patient/appointments/:code/verify-payment', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  const orderId = typeof req.body?.razorpay_order_id === 'string' ? req.body.razorpay_order_id.trim() : '';
  const paymentId = typeof req.body?.razorpay_payment_id === 'string' ? req.body.razorpay_payment_id.trim() : '';
  const signature = req.body?.razorpay_signature;
  if (!code || code.length > 32 || !orderId || !paymentId || typeof signature !== 'string') {
    return res.status(400).json({ message: 'Razorpay payment details are incomplete.' });
  }
  if (!isRazorpayConfigured()) {
    return res.status(503).json({ message: 'Online payments are not configured.' });
  }
  try {
    await ensureAuthTables();
    const patient = await getPatientForToken(getPatientSessionToken(req));
    if (!patient) return res.status(401).json({ message: 'Please sign in as a patient to verify payment.' });
    const [rows] = await db.execute(
      'SELECT razorpay_order_id FROM appointments WHERE appointment_code = ? AND patient_account_id = ? LIMIT 1',
      [code, patient.id]
    );
    if (!rows.length) return res.status(404).json({ message: 'Appointment not found.' });
    if (rows[0].razorpay_order_id !== orderId) return res.status(409).json({ message: 'Payment order does not match this appointment.' });
    if (!isValidRazorpaySignature(`${orderId}|${paymentId}`, signature, process.env.RAZORPAY_KEY_SECRET || '')) {
      return res.status(400).json({ message: 'Razorpay payment signature is invalid.' });
    }
    const payment = await razorpayRequest(`payments/${encodeURIComponent(paymentId)}`);
    const saved = await markAppointmentPaymentCaptured(orderId, payment);
    res.json({
      id: code,
      paymentStatus: saved.paymentStatus,
      paymentMethod: saved.paymentMethod || payment.method || 'Online',
      paymentReference: saved.paymentReference,
      message: saved.paymentStatus === 'Paid'
        ? 'Razorpay confirmed the consultation payment.'
        : saved.paymentStatus === 'Refunded'
          ? 'Razorpay confirmed the payment and its automatic cancellation refund.'
          : saved.paymentStatus === 'Refund Failed'
            ? 'The payment was captured after cancellation, but its refund failed. Retry the refund from My Visits.'
            : 'The payment was captured after cancellation; its refund is being processed.'
    });
  } catch (error) {
    console.error('Patient payment verification error:', error.message);
    res.status(error.status || 500).json({ message: error.message || 'Could not verify the Razorpay payment.' });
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
    const paymentStatus = feeNum === 0 ? 'Waived' : 'Unpaid';
    const paymentMethod = feeNum === 0 ? 'Free / Govt Scheme' : null;
    const paymentReference = null;

    const tokenNumber = await allocateNextToken(connection, hospitalId, appointmentDate);
    await connection.execute(`
      INSERT INTO appointments
      (appointment_code, token_number, hospital_id, patient_account_id, admin_id, patient_name, patient_phone, sms_consent, doctor_name, department, appointment_type, consultation_fee, payment_status, payment_method, payment_reference, paid_at, appointment_date, appointment_time, status, queue_status)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, IF(? = 'Paid', NOW(), NULL), ?, ?, 'Pending', 'Waiting')
    `, [
      appointmentCode, tokenNumber, hospitalId, loggedInPatient ? loggedInPatient.id : null, patient,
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
        encryptSensitiveField(conditionDetails),
        doctorId,
        encryptSensitiveField(`Online booking (${appointmentCode}) via Patient Portal`)
      ]
    );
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
      tokenNumber,
      tokenDisplay: formatTokenDisplay(appointmentType, tokenNumber),
      queueStatus: 'Waiting',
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
      `SELECT id, name, email, mobile_phone AS phone, role, is_founder AS isFounder,
              permissions_json, mfa_enabled AS mfaEnabled, status,
              revoked_at AS revokedAt, created_at AS createdAt
       FROM admins
       WHERE hospital_id = ?
       ORDER BY is_founder DESC, created_at ASC, id ASC`,
      [req.admin.hospital_id || 1]
    );
    res.json(admins.map((a) => ({
      id: a.id,
      name: a.name,
      email: a.email,
      phone: a.phone,
      role: a.role,
      isFounder: Boolean(a.isFounder),
      mfaEnabled: Boolean(a.mfaEnabled),
      permissions: resolveAdminPermissions(a),
      status: a.status,
      revokedAt: a.revokedAt,
      createdAt: a.createdAt
    })));
  } catch (error) {
    console.error('Admin list error:', error.message);
    res.status(500).json({ message: 'Could not load staff accounts.' });
  }
});

app.patch('/api/admins/:id/permissions', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const targetId = Number(req.params.id);
  const perms = Array.isArray(req.body?.permissions)
    ? req.body.permissions.filter((p) => ALL_HOSPITAL_PERMISSIONS.includes(p))
    : null;
  if (!Number.isInteger(targetId) || targetId < 1 || !perms) {
    return res.status(400).json({ message: 'Valid staff ID and permissions array required.' });
  }
  try {
    const [rows] = await db.execute('SELECT id, is_founder, role FROM admins WHERE id = ? AND hospital_id = ? LIMIT 1', [targetId, req.admin.hospital_id]);
    if (!rows.length) return res.status(404).json({ message: 'Staff account not found in your hospital.' });
    if (rows[0].is_founder) return res.status(400).json({ message: 'Main Founder always keeps full hospital permissions.' });
    await db.execute('UPDATE admins SET permissions_json = ? WHERE id = ? AND hospital_id = ?', [JSON.stringify(perms), targetId, req.admin.hospital_id]);
    res.json({ id: targetId, permissions: perms, message: `Updated access permissions for ${rows[0].role}.` });
  } catch (error) {
    console.error('Update permissions error:', error.message);
    res.status(500).json({ message: 'Could not update staff permissions.' });
  }
});

app.post('/api/auth/mfa/setup', async (req, res) => {
  if (!req.admin?.id) return res.status(401).json({ message: 'Please log in.' });
  try {
    const secret = generateBase32Secret(20);
    await db.execute('UPDATE admins SET mfa_secret = ? WHERE id = ?', [encryptSensitiveField(secret), req.admin.id]);
    const label = encodeURIComponent(`ArogyaDesk:${req.admin.email}`);
    const issuer = encodeURIComponent('ArogyaDesk');
    const otpauthUri = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}`;
    const payload = {
      secret,
      otpauthUri,
      message: 'Scan or enter the secret in your Authenticator App, then verify with a 6-digit code.'
    };
    if (process.env.NODE_ENV !== 'production') {
      payload.currentCodeHint = generateTotpCode(secret, 0);
    }
    res.json(payload);
  } catch (error) {
    console.error('MFA setup error:', error.message);
    res.status(500).json({ message: 'Could not initialize MFA setup.' });
  }
});

app.post('/api/auth/mfa/enable', async (req, res) => {
  if (!req.admin?.id) return res.status(401).json({ message: 'Please log in.' });
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  try {
    const [rows] = await db.execute('SELECT mfa_secret FROM admins WHERE id = ? LIMIT 1', [req.admin.id]);
    const secret = decryptSensitiveField(rows[0]?.mfa_secret);
    if (!secret) return res.status(400).json({ message: 'Run MFA setup first.' });
    if (!verifyTotpCode(secret, code)) return res.status(401).json({ message: 'Invalid 6-digit authenticator code.' });
    await db.execute('UPDATE admins SET mfa_enabled = 1 WHERE id = ?', [req.admin.id]);
    await logMedicalRecordAudit({ hospitalId: req.admin.hospital_id || 1, actorType: 'admin', actorId: req.admin.id, actorName: req.admin.name, actorRole: req.admin.role, action: 'MFA_ENABLED', details: 'Enabled RFC 6238 TOTP Multi-Factor Authentication', req });
    res.json({ mfaEnabled: true, message: 'Multi-Factor Authentication (MFA) enabled on your account.' });
  } catch (error) {
    console.error('MFA enable error:', error.message);
    res.status(500).json({ message: 'Could not enable MFA.' });
  }
});

app.post('/api/auth/mfa/disable', async (req, res) => {
  if (!req.admin?.id) return res.status(401).json({ message: 'Please log in.' });
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  try {
    const [rows] = await db.execute('SELECT password_hash FROM admins WHERE id = ? LIMIT 1', [req.admin.id]);
    const ok = rows[0] && await verifyPassword(password, rows[0].password_hash);
    if (!ok) return res.status(401).json({ message: 'Current password is incorrect.' });
    await db.execute('UPDATE admins SET mfa_enabled = 0, mfa_secret = NULL WHERE id = ?', [req.admin.id]);
    res.json({ mfaEnabled: false, message: 'MFA disabled for your account.' });
  } catch (error) {
    console.error('MFA disable error:', error.message);
    res.status(500).json({ message: 'Could not disable MFA.' });
  }
});

app.patch('/api/hospitals/current/mfa', async (req, res) => {
  if (!requireFounder(req, res)) return;
  const mfaRequired = req.body?.mfaRequired ? 1 : 0;
  try {
    await db.execute('UPDATE hospitals SET mfa_required = ? WHERE id = ?', [mfaRequired, req.admin.hospital_id]);
    res.json({ mfaRequired: Boolean(mfaRequired), message: mfaRequired ? 'Mandatory MFA is now enforced for all hospital staff.' : 'Hospital-wide MFA policy turned off.' });
  } catch (error) {
    console.error('Hospital MFA toggle error:', error.message);
    res.status(500).json({ message: 'Could not update hospital MFA setting.' });
  }
});

app.get('/api/security/audit-logs', requirePermission('view_audit_logs', 'Audit Log access'), async (req, res) => {
  try {
    await ensureAuthTables();
    const [rows] = await db.execute(
      `SELECT audit_code AS id, record_code AS recordCode, actor_type AS actorType,
              actor_name AS actorName, actor_role AS actorRole, action, details,
              ip_address AS ipAddress, ist_timestamp AS istTimestamp, entry_hash AS entryHash,
              DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
       FROM medical_record_audit_logs
       WHERE hospital_id = ?
       ORDER BY id DESC
       LIMIT 200`,
      [req.admin.hospital_id || 1]
    );
    res.json(rows);
  } catch (error) {
    console.error('Audit logs fetch error:', error.message);
    res.status(500).json({ message: 'Could not load medical record audit logs.' });
  }
});

app.get('/api/security/audit-logs/verify', requirePermission('view_audit_logs', 'Audit Log verification'), async (req, res) => {
  try {
    await ensureAuthTables();
    const hospitalId = req.admin.hospital_id || 1;
    const [rows] = await db.execute(
      `SELECT id, audit_code, record_code, actor_id, action, details, prev_hash, entry_hash, ist_timestamp
       FROM medical_record_audit_logs
       WHERE hospital_id = ? AND entry_hash IS NOT NULL
       ORDER BY id ASC`,
      [hospitalId]
    );
    let expectedPrev = 'GENESIS';
    let chainIntact = true;
    for (const row of rows) {
      const recomputed = createHash('sha256')
        .update([expectedPrev, hospitalId, row.action, row.record_code || '', row.actor_id || '', row.details || '', row.ist_timestamp || ''].join('|'))
        .digest('hex');
      if (row.prev_hash !== expectedPrev || row.entry_hash !== recomputed) {
        chainIntact = false;
        break;
      }
      expectedPrev = row.entry_hash;
    }
    res.json({ chainIntact, verifiedEntries: rows.length, retentionPolicy: 'CERT-In 180+ Days +05:30 IST Tamper-Evident Chain' });
  } catch (error) {
    console.error('Audit chain verify error:', error.message);
    res.status(500).json({ message: 'Could not verify audit log chain.' });
  }
});

app.get('/api/security/backups', requirePermission('manage_backups', 'Encrypted Backup & Recovery'), async (req, res) => {
  try {
    await ensureAuthTables();
    const [rows] = await db.execute(
      `SELECT backup_code AS id, backup_type AS backupType, encryption_alg AS encryptionAlg,
              checksum_sha256 AS checksumSha256, summary_json AS summaryJson,
              DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
       FROM encrypted_backups
       WHERE hospital_id = ?
       ORDER BY id DESC
       LIMIT 50`,
      [req.admin.hospital_id || 1]
    );
    res.json(rows.map((r) => {
      let summary = {};
      try { summary = JSON.parse(r.summaryJson || '{}'); } catch {}
      return { id: r.id, backupType: r.backupType, encryptionAlg: r.encryptionAlg, checksumSha256: r.checksumSha256, summary, createdAt: r.createdAt };
    }));
  } catch (error) {
    console.error('Backups list error:', error.message);
    res.status(500).json({ message: 'Could not load encrypted backups.' });
  }
});

app.post('/api/security/backups', requirePermission('manage_backups', 'Encrypted Backup & Recovery'), async (req, res) => {
  try {
    const backup = await createEncryptedHospitalBackup(req.admin.hospital_id || 1, { backupType: 'manual', adminId: req.admin.id });
    await logMedicalRecordAudit({ hospitalId: req.admin.hospital_id || 1, actorType: 'admin', actorId: req.admin.id, actorName: req.admin.name, actorRole: req.admin.role, action: 'ENCRYPTED_BACKUP_CREATED', details: `Snapshot ${backup.backupCode} (${backup.encryptionAlg})`, req });
    res.status(201).json({ id: backup.backupCode, ...backup, message: `Encrypted AES-256-GCM snapshot ${backup.backupCode} created.` });
  } catch (error) {
    console.error('Backup creation error:', error.message);
    res.status(500).json({ message: 'Could not create encrypted backup.' });
  }
});

app.get('/api/security/backups/:backupCode/download', requirePermission('manage_backups', 'Encrypted Backup & Recovery'), async (req, res) => {
  const code = String(req.params.backupCode || '').trim();
  try {
    await ensureAuthTables();
    const [rows] = await db.execute(
      'SELECT backup_code, encryption_alg, iv_hex, auth_tag_hex, checksum_sha256, encrypted_payload, summary_json, created_at FROM encrypted_backups WHERE backup_code = ? AND hospital_id = ? LIMIT 1',
      [code, req.admin.hospital_id || 1]
    );
    if (!rows.length) return res.status(404).json({ message: 'Backup snapshot not found in your hospital.' });
    res.setHeader('Content-Disposition', `attachment; filename="${code}.enc.json"`);
    res.json(rows[0]);
  } catch (error) {
    console.error('Backup download error:', error.message);
    res.status(500).json({ message: 'Could not download encrypted backup.' });
  }
});

app.post('/api/security/backups/:backupCode/restore', requirePermission('manage_backups', 'Encrypted Backup & Recovery'), async (req, res) => {
  const code = String(req.params.backupCode || '').trim();
  let connection;
  try {
    await ensureAuthTables();
    await ensureDashboardTables();
    await ensurePatientsTable();
    await ensureMedicalRecordsTables();
    const hospitalId = req.admin.hospital_id || 1;
    const [rows] = await db.execute(
      'SELECT * FROM encrypted_backups WHERE backup_code = ? AND hospital_id = ? LIMIT 1',
      [code, hospitalId]
    );
    if (!rows.length) return res.status(404).json({ message: 'Encrypted backup not found in your hospital.' });
    const snapshot = decryptBackupJson(rows[0]);
    if (Number(snapshot.hospitalId) !== Number(hospitalId)) {
      return res.status(403).json({ message: 'Hospital mismatch: cannot restore another hospital backup.' });
    }
    connection = await db.getConnection();
    await connection.beginTransaction();
    let restoredRecords = 0;
    let restoredPatients = 0;
    for (const p of snapshot.data?.patients || []) {
      const [exists] = await connection.execute("SELECT id FROM patients WHERE hospital_id = ? AND name = ? AND COALESCE(phone, '') = ? LIMIT 1", [hospitalId, p.name, p.phone || '']);
      if (!exists.length) {
        await connection.execute(
          'INSERT INTO patients (admin_id, hospital_id, name, age, gender, phone, condition_details, patient_message, doctor_instructions) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [req.admin.id, hospitalId, p.name, p.age ?? null, p.gender || 'other', p.phone || null, p.condition_details || null, p.patient_message || null, p.doctor_instructions || null]
        );
        restoredPatients += 1;
      }
    }
    for (const r of snapshot.data?.medicalRecords || []) {
      const [exists] = await connection.execute('SELECT id FROM medical_records WHERE record_code = ? AND hospital_id = ? LIMIT 1', [r.record_code, hospitalId]);
      if (!exists.length) {
        await connection.execute(
          'INSERT INTO medical_records (record_code, hospital_id, patient_name, patient_phone, doctor_name, record_type, title, diagnosis, medications, lab_results, notes, created_by_admin_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [r.record_code, hospitalId, r.patient_name, r.patient_phone || null, r.doctor_name || null, r.record_type || 'Prescription', r.title, r.diagnosis || null, r.medications || null, r.lab_results || null, r.notes || null, req.admin.id]
        );
        restoredRecords += 1;
      }
    }
    await connection.commit();
    await logMedicalRecordAudit({ hospitalId, actorType: 'admin', actorId: req.admin.id, actorName: req.admin.name, actorRole: req.admin.role, action: 'ENCRYPTED_BACKUP_RESTORED', details: `Restored from ${code}: +${restoredPatients} patients, +${restoredRecords} records`, req });
    res.json({ restoredPatients, restoredRecords, backupCode: code, message: `Decrypted & verified ${code}. Restored ${restoredPatients} missing patient(s) and ${restoredRecords} health record(s).` });
  } catch (error) {
    if (connection) await connection.rollback().catch(() => {});
    console.error('Backup restore error:', error.message);
    res.status(500).json({ message: error.message || 'Could not restore encrypted backup.' });
  } finally {
    if (connection) connection.release();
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
      const [razorpayOrderCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'razorpay_order_id'");
      if (!razorpayOrderCols.length) {
        await db.query('ALTER TABLE appointments ADD COLUMN razorpay_order_id VARCHAR(64) NULL AFTER payment_reference');
        await db.query('ALTER TABLE appointments ADD KEY idx_appointments_razorpay_order (razorpay_order_id)');
      }
      const [tokenCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'token_number'");
      if (!tokenCols.length) await db.query('ALTER TABLE appointments ADD COLUMN token_number INT UNSIGNED NULL AFTER appointment_code');
      const [queueCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'queue_status'");
      if (!queueCols.length) await db.query("ALTER TABLE appointments ADD COLUMN queue_status ENUM('Waiting', 'In Progress', 'Completed', 'Cancelled') NOT NULL DEFAULT 'Waiting' AFTER status");
      await db.query("ALTER TABLE appointments MODIFY COLUMN payment_status ENUM('Unpaid', 'Paid', 'Waived', 'Refunded', 'Refund Pending', 'Refund Failed') NOT NULL DEFAULT 'Unpaid'");
      const [refundRefCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'refund_reference'");
      if (!refundRefCols.length) await db.query('ALTER TABLE appointments ADD COLUMN refund_reference VARCHAR(64) NULL AFTER paid_at');
      const [refundedAtCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'refunded_at'");
      if (!refundedAtCols.length) await db.query('ALTER TABLE appointments ADD COLUMN refunded_at TIMESTAMP NULL AFTER refund_reference');
      const [refundAmtCols] = await db.query("SHOW COLUMNS FROM appointments LIKE 'refund_amount'");
      if (!refundAmtCols.length) await db.query('ALTER TABLE appointments ADD COLUMN refund_amount DECIMAL(10,2) UNSIGNED NOT NULL DEFAULT 0 AFTER refunded_at');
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

async function ensureEmergencyTable() {
  await ensureAuthTables();
  if (!emergencyTableReady) {
    emergencyTableReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS emergency_alerts (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          alert_code VARCHAR(32) NOT NULL,
          hospital_id BIGINT UNSIGNED NOT NULL,
          patient_account_id BIGINT UNSIGNED NULL,
          patient_name VARCHAR(120) NOT NULL,
          patient_phone VARCHAR(20) NOT NULL,
          emergency_type VARCHAR(100) NOT NULL,
          pickup_location VARCHAR(255) NULL,
          needs_ambulance TINYINT(1) NOT NULL DEFAULT 1,
          eta_minutes SMALLINT UNSIGNED NULL,
          notes TEXT NULL,
          status ENUM('Reported', 'Ambulance Dispatched', 'Preparing ER', 'Admitted', 'Closed') NOT NULL DEFAULT 'Reported',
          assigned_ambulance VARCHAR(80) NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_alert_code (alert_code),
          KEY idx_emergency_hospital (hospital_id, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
    })().catch((err) => {
      emergencyTableReady = null;
      throw err;
    });
  }
  await emergencyTableReady;
}

async function ensureMedicalRecordsTables() {
  await ensureAuthTables();
  if (!medicalRecordsTableReady) {
    medicalRecordsTableReady = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS medical_records (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          record_code VARCHAR(32) NOT NULL,
          hospital_id BIGINT UNSIGNED NOT NULL,
          patient_id BIGINT UNSIGNED NULL,
          patient_account_id BIGINT UNSIGNED NULL,
          patient_name VARCHAR(120) NOT NULL,
          patient_phone VARCHAR(20) NULL,
          doctor_name VARCHAR(120) NOT NULL,
          record_type ENUM('Prescription', 'Lab Report', 'Medical History', 'Discharge Summary') NOT NULL DEFAULT 'Prescription',
          title VARCHAR(180) NOT NULL,
          diagnosis TEXT NULL,
          medications TEXT NULL,
          lab_results TEXT NULL,
          notes TEXT NULL,
          created_by_admin_id BIGINT UNSIGNED NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_record_code (record_code),
          KEY idx_med_records_hospital (hospital_id),
          KEY idx_med_records_patient_phone (patient_phone)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await db.query(`
        CREATE TABLE IF NOT EXISTS record_share_consents (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          share_code VARCHAR(24) NOT NULL,
          patient_account_id BIGINT UNSIGNED NOT NULL,
          record_id BIGINT UNSIGNED NOT NULL,
          target_hospital_name VARCHAR(150) NULL,
          active TINYINT(1) NOT NULL DEFAULT 1,
          expires_at DATETIME NULL,
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY unique_share_code (share_code),
          KEY idx_share_record (record_id),
          CONSTRAINT fk_share_record FOREIGN KEY (record_id) REFERENCES medical_records(id)
            ON UPDATE CASCADE ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      await db.query('ALTER TABLE medical_records MODIFY COLUMN diagnosis TEXT NULL').catch(() => {});
      const [targetHospCols] = await db.query("SHOW COLUMNS FROM record_share_consents LIKE 'target_hospital_id'");
      if (!targetHospCols.length) {
        await db.query('ALTER TABLE record_share_consents ADD COLUMN target_hospital_id BIGINT UNSIGNED NULL AFTER target_hospital_name');
      }
    })().catch((err) => {
      medicalRecordsTableReady = null;
      throw err;
    });
  }
  await medicalRecordsTableReady;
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

// Live Bed, ICU & Ambulance updates by current hospital staff/Founder
app.patch('/api/hospitals/current/beds', requirePermission('manage_emergency', 'Emergency Bed & ICU Updates'), async (req, res) => {
  const hospitalId = req.admin?.hospital_id;
  if (!hospitalId) return res.status(401).json({ message: 'Please log in.' });
  const totalBeds = Number(req.body?.totalBeds);
  const availableBeds = Number(req.body?.availableBeds);
  const icuBeds = Number(req.body?.icuBeds);
  const availableIcuBeds = Number(req.body?.availableIcuBeds);
  const ambulanceCount = req.body?.ambulanceCount === undefined ? null : Number(req.body.ambulanceCount);
  if (!Number.isInteger(totalBeds) || totalBeds < 0 || !Number.isInteger(availableBeds) || availableBeds < 0 || availableBeds > totalBeds ||
      !Number.isInteger(icuBeds) || icuBeds < 0 || !Number.isInteger(availableIcuBeds) || availableIcuBeds < 0 || availableIcuBeds > icuBeds) {
    return res.status(400).json({ message: 'Enter valid Bed and ICU counts (available cannot exceed total).' });
  }
  try {
    await ensureAuthTables();
    await db.execute(
      `UPDATE hospitals
       SET total_beds = ?, available_beds = ?, icu_beds = ?, available_icu_beds = ?,
           ambulance_count = COALESCE(?, ambulance_count)
       WHERE id = ?`,
      [totalBeds, availableBeds, icuBeds, availableIcuBeds, Number.isInteger(ambulanceCount) && ambulanceCount >= 0 ? ambulanceCount : null, hospitalId]
    );
    const list = await fetchHospitalsWithFounders(hospitalId);
    res.json({ ...list.find((h) => Number(h.id) === Number(hospitalId)), message: 'Live Bed & ICU availability updated.' });
  } catch (error) {
    console.error('Beds update error:', error.message);
    res.status(500).json({ message: 'Could not update live bed counts.' });
  }
});

// Central Network & Verification Dashboard (Central Admin only)
app.get('/api/central/network', async (req, res) => {
  if (!req.admin?.is_central_admin) {
    return res.status(403).json({ message: 'Only the Central Network Admin can access national analytics.' });
  }
  try {
    const hospitals = await fetchHospitalsWithFounders(req.admin.hospital_id);
    const [[totals]] = await db.query(`
      SELECT
        (SELECT COUNT(*) FROM hospitals WHERE active = 1) AS totalHospitals,
        (SELECT COUNT(*) FROM hospitals WHERE active = 1 AND hospital_type = 'government') AS govtHospitals,
        (SELECT COUNT(*) FROM hospitals WHERE active = 1 AND hospital_type = 'private') AS privateHospitals,
        (SELECT COUNT(*) FROM hospitals WHERE active = 1 AND verification_status = 'Verified') AS verifiedHospitals,
        (SELECT COUNT(*) FROM hospitals WHERE active = 1 AND verification_status = 'Pending') AS pendingHospitals,
        (SELECT COUNT(DISTINCT state) FROM hospitals WHERE active = 1 AND state IS NOT NULL AND state <> '') AS statesCovered,
        (SELECT COALESCE(SUM(available_beds), 0) FROM hospitals WHERE active = 1) AS totalAvailableBeds,
        (SELECT COALESCE(SUM(icu_beds), 0) FROM hospitals WHERE active = 1) AS totalIcuBeds,
        (SELECT COALESCE(SUM(available_icu_beds), 0) FROM hospitals WHERE active = 1) AS availableIcuBeds,
        (SELECT COUNT(*) FROM doctors WHERE employment_status = 'active') AS totalDoctors,
        (SELECT COUNT(*) FROM emergency_alerts WHERE status NOT IN ('Admitted', 'Closed')) AS openEmergencyAlerts
    `);
    res.json({ summary: totals, hospitals });
  } catch (error) {
    console.error('Central network error:', error.message);
    res.status(500).json({ message: 'Could not load All-India hospital network metrics.' });
  }
});

app.patch('/api/central/hospitals/:id/verify', async (req, res) => {
  if (!req.admin?.is_central_admin) {
    return res.status(403).json({ message: 'Only the Central Network Admin can verify or suspend hospitals.' });
  }
  const hospitalId = Number(req.params.id);
  const status = ['Verified', 'Pending', 'Suspended'].includes(req.body?.status) ? req.body.status : '';
  if (!Number.isInteger(hospitalId) || hospitalId < 1 || !status) {
    return res.status(400).json({ message: 'Provide a valid hospital ID and status (Verified, Pending, or Suspended).' });
  }
  try {
    await ensureAuthTables();
    const [result] = await db.execute('UPDATE hospitals SET verification_status = ? WHERE id = ?', [status, hospitalId]);
    if (!result.affectedRows) return res.status(404).json({ message: 'Hospital not found.' });
    const list = await fetchHospitalsWithFounders(req.admin.hospital_id);
    const updated = list.find((h) => Number(h.id) === hospitalId);
    res.json({ ...updated, message: `Hospital status updated to ${status}.` });
  } catch (error) {
    console.error('Hospital verification error:', error.message);
    res.status(500).json({ message: 'Could not update hospital verification status.' });
  }
});

// Hospital-scoped Emergency SOS & Ambulance Coordination
app.get('/api/emergency-alerts', async (req, res) => {
  try {
    await ensureEmergencyTable();
    const [rows] = await db.execute(`
      SELECT alert_code AS id, patient_name AS patientName, patient_phone AS patientPhone,
             emergency_type AS emergencyType, pickup_location AS pickupLocation,
             needs_ambulance AS needsAmbulance, eta_minutes AS etaMinutes,
             notes, status, assigned_ambulance AS assignedAmbulance,
             DATE_FORMAT(created_at, '%Y-%m-%d %H:%i') AS createdAt
      FROM emergency_alerts
      WHERE hospital_id = ?
      ORDER BY (status = 'Closed') ASC, id DESC
    `, [req.admin.hospital_id || 1]);
    res.json(rows.map((r) => ({ ...r, needsAmbulance: Boolean(r.needsAmbulance) })));
  } catch (error) {
    console.error('Emergency alerts fetch error:', error.message);
    res.status(500).json({ message: 'Could not load emergency arrival alerts.' });
  }
});

app.patch('/api/emergency-alerts/:code', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  const status = ['Reported', 'Ambulance Dispatched', 'Preparing ER', 'Admitted', 'Closed'].includes(req.body?.status) ? req.body.status : '';
  const assignedAmbulance = typeof req.body?.assignedAmbulance === 'string' ? req.body.assignedAmbulance.trim().slice(0, 80) : null;
  if (!code || !status) return res.status(400).json({ message: 'Valid alert code and emergency status required.' });
  try {
    await ensureEmergencyTable();
    const hospitalId = req.admin.hospital_id || 1;
    const [result] = await db.execute(
      'UPDATE emergency_alerts SET status = ?, assigned_ambulance = COALESCE(?, assigned_ambulance) WHERE alert_code = ? AND hospital_id = ?',
      [status, assignedAmbulance || null, code, hospitalId]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Emergency alert not found in your hospital.' });
    res.json({ id: code, status, assignedAmbulance, message: `Emergency alert updated to ${status}.` });
  } catch (error) {
    console.error('Emergency alert update error:', error.message);
    res.status(500).json({ message: 'Could not update emergency alert.' });
  }
});

// Hospital-scoped Digital Medical Records + Patient-Consent Share Redemption
app.get('/api/medical-records', requirePermission('manage_records', 'Medical Records'), async (req, res) => {
  try {
    await ensureMedicalRecordsTables();
    const hospitalId = req.admin.hospital_id || 1;
    const [ownRows] = await db.execute(`
      SELECT mr.record_code AS id, mr.patient_id AS patientId, mr.patient_name AS patientName,
             mr.patient_phone AS patientPhone, mr.doctor_name AS doctorName,
             mr.record_type AS recordType, mr.title, mr.diagnosis, mr.medications,
             mr.lab_results AS labResults, mr.notes,
             COALESCE(h.name, 'Own Hospital') AS hospitalName,
             0 AS isShared,
             DATE_FORMAT(mr.created_at, '%Y-%m-%d') AS createdAt,
             mr.id AS sortId
      FROM medical_records AS mr
      LEFT JOIN hospitals AS h ON h.id = mr.hospital_id
      WHERE mr.hospital_id = ?
      ORDER BY mr.id DESC
    `, [hospitalId]);
    const [sharedRows] = await db.execute(`
      SELECT mr.record_code AS id, mr.patient_id AS patientId, mr.patient_name AS patientName,
             mr.patient_phone AS patientPhone, mr.doctor_name AS doctorName,
             mr.record_type AS recordType, mr.title, mr.diagnosis, mr.medications,
             mr.lab_results AS labResults, mr.notes,
             COALESCE(h.name, 'Origin Hospital') AS hospitalName,
             1 AS isShared,
             DATE_FORMAT(mr.created_at, '%Y-%m-%d') AS createdAt,
             mr.id AS sortId
      FROM record_share_consents AS rsc
      INNER JOIN medical_records AS mr ON mr.id = rsc.record_id
      LEFT JOIN hospitals AS h ON h.id = mr.hospital_id
      WHERE rsc.target_hospital_id = ? AND rsc.active = 1
        AND (rsc.expires_at IS NULL OR rsc.expires_at > NOW())
        AND mr.hospital_id <> ?
      ORDER BY rsc.id DESC
    `, [hospitalId, hospitalId]);
    const combined = [...sharedRows, ...ownRows].map(({ sortId, ...rest }) => decryptMedicalRecordRow({
      ...rest,
      isShared: Boolean(rest.isShared)
    }));
    await logMedicalRecordAudit({
      hospitalId,
      actorType: 'admin',
      actorId: req.admin.id,
      actorName: req.admin.name,
      actorRole: req.admin.role,
      action: 'STAFF_VIEW_RECORDS',
      details: `Viewed ${combined.length} medical record(s) in clinical vault`,
      req
    });
    res.json(combined);
  } catch (error) {
    console.error('Medical records fetch error:', error.message);
    res.status(500).json({ message: 'Could not load medical records.' });
  }
});

app.post('/api/medical-records', requirePermission('manage_records', 'Create Digital Health Records'), async (req, res) => {
  const body = req.body || {};
  const patientId = body.patientId ? Number(body.patientId) : null;
  const patientName = typeof body.patientName === 'string' ? body.patientName.trim().slice(0, 120) : '';
  const patientPhone = normalizeMobilePhone(body.patientPhone);
  const doctorName = typeof body.doctorName === 'string' && body.doctorName.trim() ? body.doctorName.trim().slice(0, 120) : req.admin.name;
  const recordType = ['Prescription', 'Lab Report', 'Medical History', 'Discharge Summary'].includes(body.recordType) ? body.recordType : 'Prescription';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 180) : '';
  const diagnosis = typeof body.diagnosis === 'string' ? body.diagnosis.trim().slice(0, 255) : '';
  const medications = typeof body.medications === 'string' ? body.medications.trim().slice(0, 5000) : '';
  const labResults = typeof body.labResults === 'string' ? body.labResults.trim().slice(0, 5000) : '';
  const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 5000) : '';

  if (!patientName || !title) {
    return res.status(400).json({ message: 'Patient name and record title are required.' });
  }
  try {
    await ensureMedicalRecordsTables();
    const hospitalId = req.admin.hospital_id || 1;
    let resolvedName = patientName;
    let resolvedPhone = patientPhone;
    if (patientId) {
      const [pRows] = await db.execute('SELECT id, name, phone FROM patients WHERE id = ? AND hospital_id = ? LIMIT 1', [patientId, hospitalId]);
      if (!pRows.length) return res.status(404).json({ message: 'Patient not found in your hospital.' });
      resolvedName = pRows[0].name;
      resolvedPhone = resolvedPhone || normalizeMobilePhone(pRows[0].phone || '');
    }
    let patientAccountId = null;
    if (resolvedPhone) {
      const [acctRows] = await db.execute('SELECT id FROM patient_accounts WHERE mobile_phone = ? LIMIT 1', [resolvedPhone]);
      if (acctRows.length) patientAccountId = acctRows[0].id;
    }
    const recordCode = `REC-${Date.now().toString(36).toUpperCase().slice(-5)}-${randomBytes(2).toString('hex').toUpperCase()}`;
    await db.execute(`
      INSERT INTO medical_records
      (record_code, hospital_id, patient_id, patient_account_id, patient_name, patient_phone, doctor_name, record_type, title, diagnosis, medications, lab_results, notes, created_by_admin_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [recordCode, hospitalId, patientId, patientAccountId, resolvedName, resolvedPhone || null, doctorName, recordType, title, encryptSensitiveField(diagnosis), encryptSensitiveField(medications), encryptSensitiveField(labResults), encryptSensitiveField(notes), req.admin.id]);
    await logMedicalRecordAudit({
      hospitalId,
      recordCode,
      actorType: 'admin',
      actorId: req.admin.id,
      actorName: req.admin.name,
      actorRole: req.admin.role,
      action: 'CREATE_MEDICAL_RECORD',
      details: `Created ${recordType} "${title}" for ${resolvedName}`,
      req
    });
    res.status(201).json({
      id: recordCode,
      patientId,
      patientName: resolvedName,
      patientPhone: resolvedPhone || '',
      doctorName,
      recordType,
      title,
      diagnosis,
      medications,
      labResults,
      notes,
      createdAt: localNowDateTime().date
    });
  } catch (error) {
    console.error('Create medical record error:', error.message);
    res.status(500).json({ message: 'Could not save medical record.' });
  }
});

app.post('/api/medical-records/redeem-share', requirePermission('manage_records', 'Redeem Consented Medical Records'), async (req, res) => {
  const shareCode = typeof req.body?.shareCode === 'string' ? req.body.shareCode.trim().toUpperCase() : '';
  if (!shareCode) return res.status(400).json({ message: 'Enter a patient consent share code (e.g. SHR-XXXXXX).' });
  try {
    await ensureMedicalRecordsTables();
    const [rows] = await db.execute(`
      SELECT mr.record_code AS id, mr.hospital_id AS originHospitalId,
             COALESCE(h.name, 'Hospital') AS hospitalName,
             mr.patient_name AS patientName, mr.doctor_name AS doctorName,
             mr.record_type AS recordType, mr.title, mr.diagnosis,
             mr.medications, mr.lab_results AS labResults, mr.notes,
             DATE_FORMAT(mr.created_at, '%Y-%m-%d') AS createdAt,
             rsc.share_code AS shareCode, rsc.target_hospital_name AS targetHospitalName
      FROM record_share_consents AS rsc
      INNER JOIN medical_records AS mr ON mr.id = rsc.record_id
      LEFT JOIN hospitals AS h ON h.id = mr.hospital_id
      WHERE rsc.share_code = ? AND rsc.active = 1 AND (rsc.expires_at IS NULL OR rsc.expires_at > NOW())
      LIMIT 1
    `, [shareCode]);
    if (!rows.length) {
      return res.status(404).json({ message: 'Share code is invalid, expired, or consent was revoked by the patient.' });
    }
    const intendedTarget = String(rows[0].targetHospitalName || '').trim().toLowerCase();
    const redeemingName = String(req.admin.hospital_name || '').trim().toLowerCase();
    if (intendedTarget && !redeemingName.includes(intendedTarget) && !intendedTarget.includes(redeemingName)) {
      return res.status(403).json({ message: `Patient granted consent specifically to "${rows[0].targetHospitalName}", not your hospital.` });
    }
    const hospitalId = req.admin.hospital_id || 1;
    await db.execute(
      'UPDATE record_share_consents SET target_hospital_id = ? WHERE share_code = ?',
      [hospitalId, shareCode]
    );
    await logMedicalRecordAudit({ hospitalId: rows[0].originHospitalId, recordCode: rows[0].id, actorType: 'admin', actorId: req.admin.id, actorName: req.admin.name, actorRole: req.admin.role, action: 'SHARE_CODE_REDEEMED', details: `Redeemed by ${req.admin.hospital_name || 'Hospital #' + hospitalId} (${req.admin.name})`, req });
    await logMedicalRecordAudit({ hospitalId, recordCode: rows[0].id, actorType: 'admin', actorId: req.admin.id, actorName: req.admin.name, actorRole: req.admin.role, action: 'IMPORTED_CONSENTED_RECORD', details: `Imported shared record from ${rows[0].hospitalName} via consent ${shareCode}`, req });
    res.json({ sharedRecord: decryptMedicalRecordRow({ ...rows[0], isShared: true }), message: 'Patient-consented record loaded.' });
  } catch (error) {
    console.error('Redeem share error:', error.message);
    res.status(500).json({ message: 'Could not verify share code.' });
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

app.post('/api/invoices', requirePermission('manage_billing', 'Billing & Invoices'), async (req, res) => {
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
const restrictClinical = !hasAdminPermission(req.admin, 'manage_records');
res.json(rows.map((r) => decryptPatientRow(r, restrictClinical)));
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
    res.json(decryptPatientRow(rows[0], !hasAdminPermission(req.admin, 'manage_records')));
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
  [adminId, req.admin.hospital_id || 1, name, age, gender, phone || null, encryptSensitiveField(conditionDetails), assignedDoctorId, encryptSensitiveField(patientMessage), encryptSensitiveField(doctorInstructions)]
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
res.status(201).json(decryptPatientRow(rows[0], false));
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
`, [name, age, gender, phone || null, encryptSensitiveField(conditionDetails), assignedDoctorId, encryptSensitiveField(patientMessage), encryptSensitiveField(doctorInstructions), id, hospitalId]);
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
res.json(decryptPatientRow(rows[0], false));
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
appointment_type AS appointmentType, token_number AS tokenNumber,
queue_status AS queueStatus, consultation_fee AS consultationFee,
payment_status AS paymentStatus, payment_method AS paymentMethod,
payment_reference AS paymentReference, refund_reference AS refundReference,
refund_amount AS refundAmount
FROM appointments
WHERE hospital_id = ?
ORDER BY appointment_date DESC, token_number ASC, appointment_time ASC, id DESC
`, [req.admin.hospital_id || 1]);
res.json(rows.map((r) => ({ ...r, tokenDisplay: formatTokenDisplay(r.appointmentType, r.tokenNumber) })));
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
let tokenNumber = null;
const demoSmsMode = isDemoSmsEnabled();
const notificationStatus = demoSmsMode ? 'simulated' : 'pending';
try {
  await connection.beginTransaction();
  tokenNumber = await allocateNextToken(connection, req.admin.hospital_id || 1, bookingDate);
  const [appointmentResult] = await connection.execute(`
    INSERT INTO appointments (
      admin_id, hospital_id, appointment_code, token_number, patient_name, patient_phone, sms_consent,
      doctor_name, department, appointment_type, consultation_fee, payment_status, appointment_date, appointment_time, queue_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Waiting')
  `, [adminId, req.admin.hospital_id || 1, appointmentCode, tokenNumber, patient, smsConsent ? patientPhone : null, smsConsent ? 1 : 0,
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
tokenNumber,
tokenDisplay: formatTokenDisplay(appointmentType, tokenNumber),
queueStatus: 'Waiting',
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

// Update an appointment's booking status (with automatic refund on paid cancellation)
app.patch('/api/appointments/:code', async (req, res) => {
const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
const status = typeof req.body?.status === 'string' ? req.body.status : '';
if (!code || code.length > 32 || !['Pending', 'Confirmed', 'Cancelled'].includes(status)) {
return res.status(400).json({ message: 'Valid appointment code and status required hain.' });
}

let connection;
try {
await ensureAppointmentsTable();
if (!req.admin?.id) return res.status(401).json({ message: 'Please log in to continue.' });
const hospitalId = req.admin.hospital_id || 1;
connection = await db.getConnection();
await connection.beginTransaction();
const [existing] = await connection.execute(
  'SELECT id, hospital_id, patient_name, doctor_name, status, payment_status, payment_reference, refund_reference, consultation_fee FROM appointments WHERE appointment_code = ? AND hospital_id = ? LIMIT 1 FOR UPDATE',
  [code, hospitalId]
);
if (!existing.length) {
  await connection.rollback();
  return res.status(403).json({ message: 'Appointment nahi mila ya aapko ise update karne ki permission nahi hai.' });
}

if (status === 'Cancelled') {
  await cancelAndRefundAppointment(connection, existing[0], code);
} else {
  await connection.execute('UPDATE appointments SET status = ? WHERE appointment_code = ? AND hospital_id = ?', [status, code, hospitalId]);
}
const [rows] = await connection.execute(`
  SELECT appointment_code AS id, patient_name AS patient, doctor_name AS doctor,
  department, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS date,
  TIME_FORMAT(appointment_time, '%H:%i') AS time, status,
  appointment_type AS appointmentType, token_number AS tokenNumber,
  queue_status AS queueStatus, consultation_fee AS consultationFee,
  payment_status AS paymentStatus, payment_method AS paymentMethod,
  payment_reference AS paymentReference, refund_reference AS refundReference,
  refund_amount AS refundAmount
  FROM appointments WHERE appointment_code = ? AND hospital_id = ? LIMIT 1
`, [code, hospitalId]);
await connection.commit();
if (!rows.length) return res.status(404).json({ message: 'Appointment nahi mila.' });
res.json({ ...rows[0], tokenDisplay: formatTokenDisplay(rows[0].appointmentType, rows[0].tokenNumber) });
} catch (error) {
if (connection) await connection.rollback().catch(() => {});
console.error('Appointment status update error:', error.message);
res.status(error.status || 500).json({ message: error.message || 'Appointment status update nahi ho paaya.' });
} finally {
if (connection) connection.release();
}
});

app.patch('/api/appointments/:code/queue', async (req, res) => {
  const code = typeof req.params.code === 'string' ? req.params.code.trim() : '';
  const queueStatus = ['Waiting', 'In Progress', 'Completed', 'Cancelled'].includes(req.body?.queueStatus) ? req.body.queueStatus : '';
  if (!code || !queueStatus) return res.status(400).json({ message: 'Valid appointment code and queueStatus required.' });
  try {
    await ensureAppointmentsTable();
    const hospitalId = req.admin.hospital_id || 1;
    const [result] = await db.execute(
      `UPDATE appointments
       SET queue_status = ?,
           status = IF(? IN ('In Progress', 'Completed') AND status = 'Pending', 'Confirmed', status)
       WHERE appointment_code = ? AND hospital_id = ?`,
      [queueStatus, queueStatus, code, hospitalId]
    );
    if (!result.affectedRows) return res.status(404).json({ message: 'Appointment not found in your hospital.' });
    const [rows] = await db.execute(`
      SELECT appointment_code AS id, patient_name AS patient, doctor_name AS doctor,
      department, DATE_FORMAT(appointment_date, '%Y-%m-%d') AS date,
      TIME_FORMAT(appointment_time, '%H:%i') AS time, status,
      appointment_type AS appointmentType, token_number AS tokenNumber,
      queue_status AS queueStatus, consultation_fee AS consultationFee,
      payment_status AS paymentStatus, payment_method AS paymentMethod,
      payment_reference AS paymentReference, refund_reference AS refundReference
      FROM appointments WHERE appointment_code = ? AND hospital_id = ? LIMIT 1
    `, [code, hospitalId]);
    res.json({ ...rows[0], tokenDisplay: formatTokenDisplay(rows[0].appointmentType, rows[0].tokenNumber) });
  } catch (error) {
    console.error('Queue status update error:', error.message);
    res.status(500).json({ message: 'Could not update token queue status.' });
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

async function runScheduledEncryptedBackups() {
  try {
    await ensureAuthTables();
    const [hospitalsToBackup] = await db.query(`
      SELECT h.id
      FROM hospitals AS h
      LEFT JOIN (
        SELECT hospital_id, MAX(created_at) AS last_backup
        FROM encrypted_backups
        GROUP BY hospital_id
      ) AS b ON b.hospital_id = h.id
      WHERE h.active = 1 AND (b.last_backup IS NULL OR b.last_backup < DATE_SUB(NOW(), INTERVAL 24 HOUR))
      LIMIT 10
    `);
    for (const row of hospitalsToBackup) {
      await createEncryptedHospitalBackup(row.id, { backupType: 'scheduled', adminId: null });
    }
  } catch (err) {
    // Non-fatal during startup if DB is offline
  }
}
const scheduledBackupTimer = setInterval(runScheduledEncryptedBackups, 6 * 60 * 60 * 1000);
scheduledBackupTimer.unref?.();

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
