const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");
const mysql = require("mysql2");
const fs = require("fs");
const crypto = require("crypto");
const { promisify } = require("util");
const multer = require("multer");
const archiver = require("archiver");
const nodemailer = require("nodemailer");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST", "DELETE", "PUT"] }
});

app.use(express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: true, limit: "15mb" }));

// App/PWA icons: serve the system logo (from settings) so the installed app uses it
app.get(["/icons/icon-180.png", "/icons/icon-192.png", "/icons/icon-512.png"], (req, res, next) => {
  db.query("SELECT setting_value FROM system_settings WHERE setting_key = ?", ["system_logo"], (err, results) => {
    const logo = !err && results && results[0] && results[0].setting_value;
    const m = typeof logo === "string" && logo.match(/^data:(image\/[a-z+.-]+);base64,(.+)$/i);
    if (!m) return next();
    res.set({ "Content-Type": m[1], "Cache-Control": "no-cache" });
    res.send(Buffer.from(m[2], "base64"));
  });
});
app.use(express.static(path.join(__dirname)));

const uploadsDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => cb(null, Date.now() + "-" + file.originalname)
});
const upload = multer({ storage: storage });

const dbConfig = {
  host: process.env.MYSQLHOST || process.env.DB_HOST || "localhost",
  port: Number(process.env.MYSQLPORT || process.env.DB_PORT || 3306),
  user: process.env.MYSQLUSER || process.env.DB_USER || "root",
  password: process.env.MYSQLPASSWORD ?? process.env.DB_PASSWORD ?? "",
  database: process.env.MYSQLDATABASE || process.env.DB_NAME || "emc_fintrack",
  allowPublicKeyRetrieval: true
};
const db = mysql.createConnection(dbConfig);
const campusPool = mysql.createPool({
  ...dbConfig,
  waitForConnections: true,
  connectionLimit: 5
});

const queryAsync = promisify(campusPool.query).bind(campusPool);
const getCampusConnection = promisify(campusPool.getConnection).bind(campusPool);
const portalSessions = new Map();
const sessionLifetimeMs = 12 * 60 * 60 * 1000;

function queryCampusConnection(connection, sql, params = []) {
  return new Promise((resolve, reject) => {
    connection.query(sql, params, (err, results) => err ? reject(err) : resolve(results));
  });
}

function runConnectionMethod(connection, method) {
  return new Promise((resolve, reject) => {
    connection[method](err => err ? reject(err) : resolve());
  });
}

async function rollbackCampusTransaction(connection) {
  try {
    await runConnectionMethod(connection, "rollback");
  } catch (err) {
    console.error("CAMPUS TRANSACTION ROLLBACK ERROR:", err);
  }
}

const schemaReady = new Promise((resolve, reject) => {
  db.connect((connectionError) => {
    if (connectionError) {
      console.error("Error connecting to MySQL database:", connectionError);
      reject(connectionError);
      return;
    }

    console.log("Connected to MySQL database successfully!");
    const schema = [
      `CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        name VARCHAR(255),
        program VARCHAR(100),
        role VARCHAR(50),
        title VARCHAR(100),
        status VARCHAR(50) DEFAULT 'Pending'
      )`,
      `CREATE TABLE IF NOT EXISTS expenses (
        id VARCHAR(64) PRIMARY KEY,
        date VARCHAR(32),
        prog VARCHAR(100),
        cat VARCHAR(100),
        orNum VARCHAR(100),
        part VARCHAR(255),
        amount DECIMAL(12,2),
        status VARCHAR(50),
        receipt VARCHAR(255),
        approved_at DATETIME NULL
      )`,
      `CREATE TABLE IF NOT EXISTS messages (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        sender VARCHAR(255), recipient VARCHAR(255), text TEXT, time VARCHAR(32)
      )`,
      `CREATE TABLE IF NOT EXISTS announcements (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        title VARCHAR(255), body TEXT, author VARCHAR(255),
        targetProgram VARCHAR(100), date VARCHAR(64), confirmations TEXT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS email_verification_codes (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        purpose VARCHAR(20) NOT NULL,
        device_hash VARCHAR(64) NULL,
        code_hash VARCHAR(64) NOT NULL,
        expires_at DATETIME NOT NULL,
        attempts INT UNSIGNED NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_verification_lookup (email, purpose)
      )`,
      `CREATE TABLE IF NOT EXISTS pending_signups (
        email VARCHAR(255) NOT NULL PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS trusted_devices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) NOT NULL,
        device_hash VARCHAR(64) NOT NULL,
        first_trusted_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_used_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_trusted_device (email, device_hash)
      )`,
      `CREATE TABLE IF NOT EXISTS system_settings (
        setting_key VARCHAR(50) PRIMARY KEY,
        setting_value LONGTEXT
      )`,
      `CREATE TABLE IF NOT EXISTS programs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(120) NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS campus_facilities (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(120) NOT NULL UNIQUE,
        location VARCHAR(255) NOT NULL,
        capacity INT UNSIGNED NOT NULL DEFAULT 0,
        description TEXT,
        active TINYINT(1) NOT NULL DEFAULT 1,
        created_by VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`,
      `CREATE TABLE IF NOT EXISTS campus_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        title VARCHAR(180) NOT NULL,
        description TEXT,
        facility_id INT NULL,
        start_at DATETIME NOT NULL,
        end_at DATETIME NOT NULL,
        created_by VARCHAR(255) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_campus_events_facility_time (facility_id, start_at, end_at),
        CONSTRAINT fk_campus_events_facility FOREIGN KEY (facility_id)
          REFERENCES campus_facilities(id) ON DELETE SET NULL
      )`,
      `CREATE TABLE IF NOT EXISTS facility_reservations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        facility_id INT NOT NULL,
        title VARCHAR(180) NOT NULL,
        purpose TEXT,
        start_at DATETIME NOT NULL,
        end_at DATETIME NOT NULL,
        requester_email VARCHAR(255) NOT NULL,
        requester_name VARCHAR(255) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'Pending',
        reviewer_email VARCHAR(255) NULL,
        review_note VARCHAR(500) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_reservations_facility_status_time (facility_id, status, start_at, end_at),
        INDEX idx_reservations_requester (requester_email),
        CONSTRAINT fk_reservations_facility FOREIGN KEY (facility_id)
          REFERENCES campus_facilities(id)
      )`,
      `CREATE TABLE IF NOT EXISTS campus_feedback (
        id INT AUTO_INCREMENT PRIMARY KEY,
        reservation_id INT NOT NULL UNIQUE,
        rater_email VARCHAR(255) NOT NULL,
        rating TINYINT UNSIGNED NOT NULL,
        comment VARCHAR(1000),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT fk_campus_feedback_reservation FOREIGN KEY (reservation_id)
          REFERENCES facility_reservations(id) ON DELETE CASCADE
      )`,
      `CREATE TABLE IF NOT EXISTS campus_experience_feedback (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_email VARCHAR(255) NOT NULL,
        survey_month DATE NOT NULL,
        schedule_clarity TINYINT UNSIGNED NOT NULL,
        event_accessibility TINYINT UNSIGNED NOT NULL,
        comment VARCHAR(1000),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uq_experience_user_month (user_email, survey_month)
      )`
    ];

    const createNextTable = (index) => {
      if (index >= schema.length) {
        if (process.env.SEED_PASSWORD) {
          const seedPassword = process.env.SEED_PASSWORD;
          const accounts = [["admin@emc.edu.ph", "System Administrator", "ALL", "admin", "Administrator"]];
          defaultPrograms.forEach((program) => {
            const slug = program.toLowerCase().replace(/[^a-z0-9]+/g, "-");
            accounts.push([`adviser.${slug}@emc.edu.ph`, `${program} Adviser`, program, "adviser", "Adviser"]);
          });
          let pending = accounts.length;
          accounts.forEach(([email, name, program, role, title]) => {
            db.query(
              "INSERT INTO users (email, password, name, program, role, title, status) VALUES (?, ?, ?, ?, ?, ?, 'Approved') ON DUPLICATE KEY UPDATE password = VALUES(password), role = VALUES(role), status = 'Approved'",
              [email, seedPassword, name, program, role, title],
              (seedError) => {
                if (seedError) console.error("SEED ERROR:", seedError.message);
                if (--pending === 0) resolve();
              }
            );
          });
          return;
        }
        if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
          db.query(
            "INSERT IGNORE INTO users (email, password, name, program, role, title, status) VALUES (?, ?, 'System Administrator', 'ALL', 'admin', 'Administrator', 'Approved')",
            [process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD],
            () => resolve()
          );
          return;
        }
        resolve();
        return;
      }
      db.query(schema[index], (schemaError) => {
        if (schemaError) {
          reject(schemaError);
          return;
        }
        createNextTable(index + 1);
      });
    };

    createNextTable(0);
  });
});

function isAdminRole(role) {
  return role === "admin" || role === "System Administrator";
}

function isReviewerRole(role) {
  return role === "adviser" || role === "property_custodian" || isAdminRole(role);
}

const defaultPrograms = [
  "BSIS",
  "BSCRIM",
  "BSBA",
  "BSED/BEED",
  "STUDENT COUNCIL"
];

function hashVerificationValue(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function createVerificationCode() {
  return String(crypto.randomInt(1000, 10000));
}

async function sendVerificationEmail(email, code) {
  // Railway blocks outbound SMTP ports on many plans, so prefer an HTTPS relay.
  if (process.env.MAIL_RELAY_URL) {
    const response = await fetch(process.env.MAIL_RELAY_URL, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        secret: process.env.MAIL_RELAY_SECRET || "",
        to: email,
        subject: "Your EMC-FinTrack verification code",
        text: `Your EMC-FinTrack 4-digit verification code is ${code}. It expires in 10 minutes.`,
        html: `<p>Your EMC-FinTrack <strong>4-digit verification code</strong> is:</p><h2>${code}</h2><p>This code expires in 10 minutes.</p>`
      }),
      redirect: "follow",
      signal: AbortSignal.timeout(20000)
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result || result.ok !== true) {
      throw new Error(`Mail relay failed (${response.status}): ${result && result.error ? result.error : "unexpected response"}`);
    }
    return { delivered: true, developmentCode: null };
  }
  if (process.env.BREVO_API_KEY) {
    const senderEmail = process.env.MAIL_FROM_EMAIL || process.env.SMTP_USER;
    if (!senderEmail) throw new Error("MAIL_FROM_EMAIL is not set.");
    const response = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": process.env.BREVO_API_KEY, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        sender: { name: process.env.MAIL_FROM_NAME || "EMC-FinTrack", email: senderEmail },
        to: [{ email }],
        subject: "Your EMC-FinTrack verification code",
        textContent: `Your EMC-FinTrack 4-digit verification code is ${code}. It expires in 10 minutes.`,
        htmlContent: `<p>Your EMC-FinTrack <strong>4-digit verification code</strong> is:</p><h2>${code}</h2><p>This code expires in 10 minutes.</p>`
      }),
      signal: AbortSignal.timeout(15000)
    });
    if (!response.ok) throw new Error(`Brevo API error ${response.status}: ${await response.text()}`);
    return { delivered: true, developmentCode: null };
  }
  const transportConfigured = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;
  if (!transportConfigured) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS); verification email was not sent.");
    }
    console.log(`EMAIL VERIFICATION CODE for ${email}: ${code}`);
    return { delivered: false, developmentCode: process.env.NODE_ENV !== "production" ? code : null };
  }

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS
    }
  });
  await transporter.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: email,
    subject: "Your EMC-FinTrack verification code",
    text: `Your EMC-FinTrack 4-digit verification code is ${code}. It expires in 10 minutes.`,
    html: `<p>Your EMC-FinTrack <strong>4-digit verification code</strong> is:</p><h2>${code}</h2><p>This code expires in 10 minutes.</p>`
  });
  return { delivered: true, developmentCode: null };
}

function issueVerificationCode(email, purpose, deviceId = null) {
  const code = createVerificationCode();
  const codeHash = hashVerificationValue(code);
  const deviceHash = deviceId ? hashVerificationValue(deviceId) : null;

  return new Promise((resolve, reject) => {
    db.query(
      "DELETE FROM email_verification_codes WHERE email = ? AND purpose = ?",
      [email, purpose],
      (deleteError) => {
        if (deleteError) return reject(deleteError);
        db.query(
          "INSERT INTO email_verification_codes (email, purpose, device_hash, code_hash, expires_at) VALUES (?, ?, ?, ?, DATE_ADD(NOW(), INTERVAL 10 MINUTE))",
          [email, purpose, deviceHash, codeHash],
          async (insertError) => {
            if (insertError) return reject(insertError);
            try {
              resolve(await sendVerificationEmail(email, code));
            } catch (mailError) {
              reject(mailError);
            }
          }
        );
      }
    );
  });
}

function getSessionToken(req) {
  const cookies = (req.headers.cookie || "").split(";");
  const sessionCookie = cookies.map(cookie => cookie.trim()).find(cookie => cookie.startsWith("emc_session="));
  return sessionCookie ? sessionCookie.slice("emc_session=".length) : null;
}

function requirePortalUser(req, res, allowedRoles, callback) {
  const token = getSessionToken(req);
  const session = token && portalSessions.get(token);
  if (!session || session.expiresAt <= Date.now()) {
    if (token) portalSessions.delete(token);
    res.status(401).json({ success: false, message: "Please sign in again." });
    return;
  }

  db.query(
    "SELECT email, name, role, status, program FROM users WHERE email = ? LIMIT 1",
    [session.email],
    (err, results) => {
      if (err) {
        console.error("CAMPUS AUTH ERROR:", err);
        res.status(500).json({ success: false, message: "Unable to verify your account." });
        return;
      }
      const user = results[0];
      if (!user || (user.status !== "Approved" && !isAdminRole(user.role))) {
        portalSessions.delete(token);
        res.status(403).json({ success: false, message: "An approved account is required." });
        return;
      }
      if (!allowedRoles.includes(user.role)) {
        res.status(403).json({ success: false, message: "You do not have permission to perform this action." });
        return;
      }
      session.expiresAt = Date.now() + sessionLifetimeMs;
      callback(user);
    }
  );
}

function normalizeDateTime(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  const [hour, minute] = value.slice(11).split(":").map(Number);
  const date = new Date(year, month - 1, day, hour, minute);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 ||
      date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute) return null;
  return value.replace("T", " ") + ":00";
}

function validateTimeRange(startValue, endValue, allowPast) {
  const startAt = normalizeDateTime(startValue);
  const endAt = normalizeDateTime(endValue);
  if (!startAt || !endAt || endAt <= startAt) return null;
  if (!allowPast && new Date(startValue).getTime() <= Date.now()) return null;
  return { startAt, endAt };
}

async function assertSlotAvailable(connection, facilityId, startAt, endAt, excludeReservationId) {
  const query = (sql, params) => queryCampusConnection(connection, sql, params);
  const facility = await query(
    "SELECT id FROM campus_facilities WHERE id = ? AND active = 1 FOR UPDATE",
    [facilityId]
  );
  if (!facility.length) {
    const error = new Error("This facility is unavailable.");
    error.status = 400;
    throw error;
  }

  const reservationSql = `SELECT id FROM facility_reservations
    WHERE facility_id = ? AND status IN ('Pending', 'Approved')
      AND start_at < ? AND end_at > ?${excludeReservationId ? " AND id <> ?" : ""}
    LIMIT 1 FOR UPDATE`;
  const reservationParams = [facilityId, endAt, startAt];
  if (excludeReservationId) reservationParams.push(excludeReservationId);
  const reservations = await query(reservationSql, reservationParams);
  const events = await query(
    `SELECT id FROM campus_events
      WHERE facility_id = ? AND start_at < ? AND end_at > ?
      LIMIT 1 FOR UPDATE`,
    [facilityId, endAt, startAt]
  );
  if (reservations.length || events.length) {
    const error = new Error("That venue already has a pending, approved, or published booking during this time.");
    error.status = 409;
    throw error;
  }
}

app.get("/", (req, res) => {
  const indexPath = path.join(__dirname, "index.html");
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send("index.html not found in root directory.");
  }
});

app.get("/favicon.ico", (req, res) => res.status(204).end());

app.get("/api/logo", (req, res) => {
  db.query("SELECT setting_value FROM system_settings WHERE setting_key = ?", ["system_logo"], (err, results) => {
    if (err || results.length === 0) return res.json({ success: true, logo: null });
    res.json({ success: true, logo: results[0].setting_value });
  });
});

app.post("/api/logo", (req, res) => {
  const logo = req.body.logo;
  const query = "INSERT INTO system_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value = ?";
  db.query(query, ["system_logo", logo, logo], (err) => {
    if (err) return res.status(500).json({ success: false, message: err.message });
    res.json({ success: true });
  });
});

app.get("/api/announcements", (req, res) => {
  db.query("SELECT * FROM announcements ORDER BY id DESC", (err, results) => {
    if (err) return res.json([]);
    results.forEach(r => {
      // Suportahan pareho ang targetProgram at target_program para hindi magka-error
      if (!r.targetProgram && r.target_program) {
        r.targetProgram = r.target_program;
      }
      try { r.confirmations = JSON.parse(r.confirmations || "[]"); } catch(e) { r.confirmations = []; }
    });
    res.json(results);
  });
});

app.post("/api/announcements", (req, res) => {
  // Sinasalo ang iba't ibang posibleng pangalan ng field mula sa front-end
  const title = req.body.title;
  const body = req.body.body;
  const author = req.body.author;
  const targetProgram = req.body.targetProgram || req.body.target_program || req.body.program || "ALL";
  
  const query = "INSERT INTO announcements (title, body, author, targetProgram, date) VALUES (?, ?, ?, ?, NOW())";
  db.query(query, [title, body, author, targetProgram], (err, result) => {
    if (err) {
      console.error("ANNOUNCEMENT ERROR:", err);
      return res.status(500).json({ success: false, message: err.message });
    }
    io.emit("refresh_data");
    res.json({ success: true, id: result.insertId });
  });
});

app.post("/api/announcements/delete", (req, res) => {
  db.query("DELETE FROM announcements WHERE id = ?", [req.body.id], (err) => {
    if (err) return res.status(500).json({ success: false });
    io.emit("refresh_data");
    res.json({ success: true });
  });
});

app.get("/api/users", (req, res) => {
  db.query("SELECT * FROM users WHERE status <> 'Unverified'", (err, results) => {
    if (err) return res.json([]);
    res.json(results);
  });
});

app.get("/api/programs", (req, res) => {
  db.query("SELECT name FROM programs ORDER BY name", (err, results) => {
    if (err) {
      console.error("PROGRAM LIST ERROR:", err);
      return res.status(500).json({ success: false, message: "Unable to load programs." });
    }
    const names = new Map(defaultPrograms.map(name => [name.toUpperCase(), name]));
    results.forEach(({ name }) => names.set(name.trim().toUpperCase(), name.trim()));
    res.json({ success: true, programs: Array.from(names.values()) });
  });
});

app.post("/api/signup", async (req, res) => {
  const { email, password, name, program, role, newProgram } = req.body || {};
  const creatingProgram = newProgram === true;
  if (!["student", "leader", "property_custodian", "adviser"].includes(role)) {
    return res.status(400).json({ success: false, message: "Choose a valid registration role." });
  }
  if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ success: false, message: "Provide your name, email, and password." });
  }
  if (role === "adviser" && !creatingProgram) {
    return res.status(400).json({ success: false, message: "Adviser registration is only available when creating a new program." });
  }
  if (creatingProgram && role !== "adviser") {
    return res.status(400).json({ success: false, message: "A new program must be registered with an Adviser account." });
  }
  if (role !== "property_custodian" && (typeof program !== "string" || !program.trim() || program.trim().length > 120)) {
    return res.status(400).json({ success: false, message: "Choose a program or department." });
  }
  const userProgram = role === "property_custodian" ? "STAFF" : program.trim();
  if (creatingProgram && defaultPrograms.some(name => name.toUpperCase() === userProgram.toUpperCase())) {
    return res.status(409).json({ success: false, message: "That program already exists. Choose it from the list instead." });
  }
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) return res.status(400).json({ success: false, message: "Provide a valid email address." });

  if (!creatingProgram && role !== "property_custodian" && !defaultPrograms.some(name => name.toUpperCase() === userProgram.toUpperCase())) {
    try {
      const existingPrograms = await queryAsync("SELECT id FROM programs WHERE name = ? LIMIT 1", [userProgram]);
      if (!existingPrograms.length) {
        return res.status(400).json({ success: false, message: "Choose an existing program or create a new one." });
      }
    } catch (err) {
      console.error("PROGRAM VALIDATION ERROR:", err);
      return res.status(500).json({ success: false, message: "Unable to validate the selected program." });
    }
  }

  const titles = {
    student: "Student Member",
    leader: "Student Leader",
    property_custodian: "Property Custodian",
    adviser: "Adviser"
  };
  const title = titles[role];
  if (role !== "adviser") {
    try {
      const existing = await queryAsync("SELECT id FROM users WHERE email = ? LIMIT 1", [normalizedEmail]);
      if (existing.length) {
        return res.status(409).json({ success: false, message: "Email already registered or program already exists." });
      }
      await queryAsync(
        "REPLACE INTO pending_signups (email, payload) VALUES (?, ?)",
        [normalizedEmail, JSON.stringify({ password, name: name.trim(), program: userProgram, role, title })]
      );
    } catch (err) {
      console.error("PENDING SIGNUP ERROR:", err);
      return res.status(500).json({ success: false, message: "Unable to complete registration." });
    }
  }
  if (role === "adviser") {
  let connection;
  try {
    connection = await getCampusConnection();
    await runConnectionMethod(connection, "beginTransaction");
    if (creatingProgram) {
      await queryCampusConnection(connection, "INSERT INTO programs (name) VALUES (?)", [userProgram]);
    }
    await queryCampusConnection(
      connection,
      "INSERT INTO users (email, password, name, program, role, title, status) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [normalizedEmail, password, name.trim(), userProgram, role, title, "Pending"]
    );
    await runConnectionMethod(connection, "commit");
  } catch (err) {
    if (connection) await rollbackCampusTransaction(connection);
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ success: false, message: "Email already registered or program already exists." });
    }
    console.error("SIGNUP DATABASE ERROR:", err);
    return res.status(500).json({ success: false, message: "Unable to complete registration." });
  } finally {
    if (connection) connection.release();
  }

  }

  if (role === "adviser") {
    if (creatingProgram) io.emit("programs_updated");
    return res.json({
      success: true,
      verificationRequired: false,
      message: "Registration submitted. Your account is now in the administrator approval queue."
    });
  }

  try {
    const delivery = await issueVerificationCode(normalizedEmail, "signup");
    if (creatingProgram) io.emit("programs_updated");
    res.json({
      success: true,
      verificationRequired: true,
      email: normalizedEmail,
      developmentCode: delivery.developmentCode
    });
  } catch (mailError) {
    console.error("VERIFICATION EMAIL ERROR:", mailError);
    db.query("DELETE FROM pending_signups WHERE email = ?", [normalizedEmail], (cleanupError) => {
      if (cleanupError) console.error("PENDING SIGNUP CLEANUP ERROR:", cleanupError);
    });
    res.status(500).json({ success: false, message: "Unable to send the verification code. Check email settings." });
  }
});

app.post("/api/users/status", (req, res) => {
  requirePortalUser(req, res, ["adviser", "admin", "System Administrator"], (approver) => {
    const { email, status } = req.body || {};
    if (typeof email !== "string" || status !== "Approved") {
      return res.status(400).json({ success: false, message: "Provide an email and a valid approval status." });
    }
    db.query("SELECT role, program, status FROM users WHERE email = ? LIMIT 1", [email], (lookupError, results) => {
      if (lookupError) return res.status(500).json({ success: false, message: "Unable to verify the account for approval." });
      if (!results.length) return res.status(404).json({ success: false, message: "Account not found." });
      const target = results[0];
      if (target.status === "Unverified") {
        return res.status(403).json({ success: false, message: "The account email is not verified yet." });
      }
      if (target.role === "property_custodian" && !isAdminRole(approver.role)) {
        return res.status(403).json({ success: false, message: "Only an administrator can approve Property Custodian accounts." });
      }
      if (approver.role === "adviser" && !["student", "leader"].includes(target.role)) {
        return res.status(403).json({ success: false, message: "Advisers can only approve student and leader accounts." });
      }
      if (approver.role === "adviser" &&
          String(target.program || "").trim().toUpperCase() !== String(approver.program || "").trim().toUpperCase()) {
        return res.status(403).json({ success: false, message: "Advisers can only approve accounts in their department." });
      }
      db.query("UPDATE users SET status = ? WHERE email = ?", [status, email], (err) => {
        if (err) return res.status(500).json({ success: false, message: "Unable to update the account status." });
        io.emit("refresh_data");
        res.json({ success: true });
      });
    });
  });
});

app.post("/api/users/delete", (req, res) => {
  requirePortalUser(req, res, ["adviser", "admin", "System Administrator"], () => {
    const email = req.body && req.body.email;
    if (typeof email !== "string") return res.status(400).json({ success: false, message: "Provide an account email." });
    db.query("DELETE FROM users WHERE email = ?", [email], (err) => {
      if (err) return res.status(500).json({ success: false });
      io.emit("refresh_data");
      res.json({ success: true });
    });
  });
});

app.get("/api/expenses", (req, res) => {
  db.query("SELECT * FROM expenses ORDER BY id DESC", (err, results) => {
    if (err) return res.json([]);
    res.json(results);
  });
});

app.post("/api/expenses", upload.single("receiptFile"), (req, res) => {
  const body = req.body || {};
  const id = body.id || "TRX-" + Date.now();
  const date = body.date || new Date().toISOString().slice(0, 10);
  const prog = body.prog || "BSIS";
  const cat = body.cat || "General";
  const orNum = body.orNum || "";
  const part = body.part || "";
  const amount = body.amount || 0;
  const status = body.status || "Pending";
  const receipt = req.file ? req.file.filename : null;

  const query = "INSERT INTO expenses (id, date, prog, cat, orNum, part, amount, status, receipt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
  db.query(query, [id, date, prog, cat, orNum, part, amount, status, receipt], (err) => {
    if (err) {
      console.error("DETAILED EXPENSE ERROR:", err);
      return res.status(500).json({ success: false, message: err.message });
    }
    io.emit("refresh_data");
    res.json({ success: true, message: "Transaction saved successfully" });
  });
});

app.post("/api/expenses/status", (req, res) => {
  const { id, status } = req.body;
  db.query("UPDATE expenses SET status = ?, approved_at = NOW() WHERE id = ?", [status, id], (err) => {
    if (err) return res.status(500).json({ success: false });
    io.emit("refresh_data");
    res.json({ success: true });
  });
});

app.post("/api/expenses/delete", (req, res) => {
  const expenseId = req.body.id;
  db.query("DELETE FROM expenses WHERE id = ?", [expenseId], (err, result) => {
    if (err) {
      console.error("DELETE ERROR:", err);
      return res.status(500).json({ success: false, message: err.message });
    }
    io.emit("refresh_data");
    res.json({ success: true, message: "Deleted successfully" });
  });
});

app.post("/api/admin/reset-funds", (req, res) => {
  const prog = req.body.program;
  let query = "DELETE FROM expenses";
  let params = [];
  if (prog !== "ALL") {
    query += " WHERE prog = ?";
    params = [prog];
  }
  db.query(query, params, (err) => {
    if (err) return res.status(500).json({ success: false });
    io.emit("refresh_data");
    res.json({ success: true });
  });
});

app.get("/api/messages", (req, res) => {
  db.query("SELECT * FROM messages ORDER BY id DESC", (err, results) => {
    if (err) return res.json([]);
    res.json(results);
  });
});

app.post("/api/messages", (req, res) => {
  const { sender, recipient, text, time } = req.body || {};
  const msgTime = time || new Date().toLocaleTimeString();
  const query = "INSERT INTO messages (sender, recipient, text, time) VALUES (?, ?, ?, ?)";
  db.query(query, [sender, recipient, text, msgTime], (err, result) => {
    if (err) {
      console.error("MESSAGE ERROR:", err);
      return res.status(500).json({ success: false, message: err.message });
    }
    res.json({ success: true, message: { id: result.insertId, sender, recipient, text, time: msgTime } });
  });
});

app.post("/api/login", async (req, res) => {
  const { email, password, deviceId } = req.body || {};
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  db.query("SELECT * FROM users WHERE email = ? AND password = ?", [normalizedEmail, password], async (err, results) => {
    if (err) return res.status(500).json({ success: false });
    if (results.length > 0) {
      const user = results[0];
      if (user.status !== "Approved" && user.role !== "admin" && user.role !== "System Administrator") {
        const approver = user.role === "property_custodian" || user.role === "adviser" ? "administrator" : "adviser";
        return res.status(403).json({ success: false, message: `Account pending ${approver} approval.` });
      }
      const skipVerification = user.role === "adviser" || isAdminRole(user.role);
      if (skipVerification) {
        const token = crypto.randomBytes(32).toString("hex");
        portalSessions.set(token, { email: user.email, expiresAt: Date.now() + sessionLifetimeMs });
        res.setHeader("Set-Cookie", `emc_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionLifetimeMs / 1000}${req.secure ? "; Secure" : ""}`);
        return res.json({
          success: true,
          user: { email: user.email, name: user.name, role: user.role, title: user.title, program: user.program }
        });
      }
      if (!deviceId || typeof deviceId !== "string") {
        return res.status(400).json({ success: false, message: "This device could not be identified." });
      }
      const deviceHash = hashVerificationValue(deviceId);
      db.query(
        "SELECT id FROM trusted_devices WHERE email = ? AND device_hash = ? LIMIT 1",
        [normalizedEmail, deviceHash],
        async (deviceError, trustedRows) => {
          if (deviceError) return res.status(500).json({ success: false, message: "Unable to verify this device." });
          if (!trustedRows.length) {
            try {
              const delivery = await issueVerificationCode(normalizedEmail, "device", deviceId);
              return res.json({
                success: true,
                verificationRequired: true,
                email: normalizedEmail,
                purpose: "device",
                developmentCode: delivery.developmentCode
              });
            } catch (mailError) {
              console.error("DEVICE VERIFICATION EMAIL ERROR:", mailError);
              return res.status(500).json({ success: false, message: "Unable to send the device verification code." });
            }
          }

          db.query("UPDATE trusted_devices SET last_used_at = CURRENT_TIMESTAMP WHERE email = ? AND device_hash = ?", [normalizedEmail, deviceHash]);
          const token = crypto.randomBytes(32).toString("hex");
          portalSessions.set(token, { email: user.email, expiresAt: Date.now() + sessionLifetimeMs });
          res.setHeader("Set-Cookie", `emc_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionLifetimeMs / 1000}${req.secure ? "; Secure" : ""}`);
          res.json({
            success: true,
            user: {
              email: user.email,
              name: user.name,
              role: user.role,
              title: user.title,
              program: user.program
            }
          });
        }
      );
    } else {
      res.status(401).json({ success: false, message: "Invalid email or password." });
    }
  });
});

app.post("/api/logout", (req, res) => {
  const token = getSessionToken(req);
  if (token) portalSessions.delete(token);
  res.setHeader("Set-Cookie", "emc_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0");
  res.json({ success: true });
});

app.post("/api/verification/verify", (req, res) => {
  const { email, code, purpose, deviceId } = req.body || {};
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const normalizedPurpose = purpose === "device" ? "device" : "signup";
  const normalizedCode = typeof code === "string" ? code.trim() : "";

  if (!normalizedEmail || !/^\d{4}$/.test(normalizedCode)) {
    return res.status(400).json({ success: false, message: "Enter the 4-digit verification code." });
  }
  if (normalizedPurpose === "device" && (!deviceId || typeof deviceId !== "string")) {
    return res.status(400).json({ success: false, message: "This device could not be identified." });
  }

  db.query(
    "SELECT * FROM email_verification_codes WHERE email = ? AND purpose = ? LIMIT 1",
    [normalizedEmail, normalizedPurpose],
    (codeError, codeRows) => {
      if (codeError) return res.status(500).json({ success: false, message: "Unable to verify the code." });
      if (!codeRows.length) return res.status(400).json({ success: false, message: "Verification code expired or not requested." });

      const record = codeRows[0];
      if (new Date(record.expires_at).getTime() <= Date.now()) {
        db.query("DELETE FROM email_verification_codes WHERE id = ?", [record.id]);
        return res.status(400).json({ success: false, message: "Verification code expired. Request a new code." });
      }
      if (record.attempts >= 5) {
        return res.status(429).json({ success: false, message: "Too many incorrect attempts. Request a new code." });
      }
      if (normalizedPurpose === "device" &&
          record.device_hash !== hashVerificationValue(deviceId)) {
        return res.status(400).json({ success: false, message: "Verification code is for a different device." });
      }

      if (record.code_hash !== hashVerificationValue(normalizedCode)) {
        db.query("UPDATE email_verification_codes SET attempts = attempts + 1 WHERE id = ?", [record.id]);
        return res.status(400).json({ success: false, message: "Incorrect 4-digit verification code." });
      }

      db.query("DELETE FROM email_verification_codes WHERE id = ?", [record.id]);
      if (normalizedPurpose === "signup") {
        db.query("SELECT payload FROM pending_signups WHERE email = ? LIMIT 1", [normalizedEmail], (pendingError, pendingRows) => {
          if (pendingError) return res.status(500).json({ success: false, message: "Unable to complete email verification." });
          if (!pendingRows.length) return res.status(400).json({ success: false, message: "Registration expired. Please sign up again." });
          let p;
          try { p = JSON.parse(pendingRows[0].payload); } catch (e) {
            return res.status(500).json({ success: false, message: "Unable to complete email verification." });
          }
          db.query(
            "INSERT INTO users (email, password, name, program, role, title, status) VALUES (?, ?, ?, ?, ?, ?, 'Pending')",
            [normalizedEmail, p.password, p.name, p.program, p.role, p.title],
            (insertError) => {
              if (insertError) {
                if (insertError.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "Email already registered." });
                return res.status(500).json({ success: false, message: "Unable to complete email verification." });
              }
              db.query("DELETE FROM pending_signups WHERE email = ?", [normalizedEmail]);
              io.emit("refresh_data");
              res.json({
                success: true,
                message: "Email verified. Your account is now in the adviser or administrator approval queue."
              });
            }
          );
        });
        return;
      }

      db.query("SELECT * FROM users WHERE email = ? LIMIT 1", [normalizedEmail], (userError, users) => {
        if (userError || !users.length) {
          return res.status(404).json({ success: false, message: "Account not found." });
        }
        const user = users[0];
        if (user.status !== "Approved" && user.role !== "admin" && user.role !== "System Administrator") {
          return res.status(403).json({ success: false, message: "Your account is not approved yet." });
        }
        const deviceHash = hashVerificationValue(deviceId);
        db.query(
          "INSERT INTO trusted_devices (email, device_hash) VALUES (?, ?) ON DUPLICATE KEY UPDATE last_used_at = CURRENT_TIMESTAMP",
          [normalizedEmail, deviceHash],
          (deviceError) => {
            if (deviceError) return res.status(500).json({ success: false, message: "Unable to trust this device." });
            const token = crypto.randomBytes(32).toString("hex");
            portalSessions.set(token, { email: user.email, expiresAt: Date.now() + sessionLifetimeMs });
            res.setHeader("Set-Cookie", `emc_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${sessionLifetimeMs / 1000}${req.secure ? "; Secure" : ""}`);
            res.json({
              success: true,
              user: {
                email: user.email,
                name: user.name,
                role: user.role,
                title: user.title,
                program: user.program
              }
            });
          }
        );
      });
    }
  );
});

app.post("/api/verification/resend", async (req, res) => {
  const { email, purpose, deviceId } = req.body || {};
  const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
  const normalizedPurpose = purpose === "device" ? "device" : "signup";
  if (!normalizedEmail) return res.status(400).json({ success: false, message: "Provide your email address." });
  if (normalizedPurpose === "device" && (!deviceId || typeof deviceId !== "string")) {
    return res.status(400).json({ success: false, message: "This device could not be identified." });
  }

  try {
    if (normalizedPurpose === "signup") {
      const pending = await queryAsync("SELECT email FROM pending_signups WHERE email = ? LIMIT 1", [normalizedEmail]);
      if (!pending.length) return res.status(400).json({ success: false, message: "Registration expired. Please sign up again." });
    }
    const delivery = await issueVerificationCode(normalizedEmail, normalizedPurpose, normalizedPurpose === "device" ? deviceId : null);
    res.json({
      success: true,
      message: "A new 4-digit verification code was sent to your email.",
      developmentCode: delivery.developmentCode
    });
  } catch (mailError) {
    console.error("VERIFICATION RESEND ERROR:", mailError);
    res.status(500).json({ success: false, message: "Unable to send a new verification code." });
  }
});

app.get("/api/campus/facilities", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], (user) => {
    const showInactive = isReviewerRole(user.role);
    db.query(
      `SELECT id, name, location, capacity, description, active
       FROM campus_facilities ${showInactive ? "" : "WHERE active = 1"} ORDER BY name`,
      (err, facilities) => {
        if (err) {
          console.error("CAMPUS FACILITIES ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to load facilities." });
        }
        res.json({ success: true, facilities });
      }
    );
  });
});

app.post("/api/campus/facilities", (req, res) => {
  requirePortalUser(req, res, ["property_custodian", "adviser", "admin", "System Administrator"], (user) => {
    const { name, location, description } = req.body || {};
    const capacity = Number(req.body && req.body.capacity);
    if (typeof name !== "string" || !name.trim() || name.trim().length > 120 ||
        typeof location !== "string" || !location.trim() || location.trim().length > 255 ||
        !Number.isInteger(capacity) || capacity < 0 || capacity > 100000) {
      return res.status(400).json({ success: false, message: "Enter a facility name, location, and valid capacity." });
    }
    db.query(
      "INSERT INTO campus_facilities (name, location, capacity, description, created_by) VALUES (?, ?, ?, ?, ?)",
      [name.trim(), location.trim(), capacity, typeof description === "string" ? description.trim().slice(0, 1000) : "", user.email],
      (err, result) => {
        if (err) {
          if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "A facility with that name already exists." });
          console.error("CREATE FACILITY ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to create facility." });
        }
        io.emit("campus_schedule_updated");
        res.status(201).json({ success: true, id: result.insertId });
      }
    );
  });
});

app.post("/api/campus/facilities/:id/active", (req, res) => {
  requirePortalUser(req, res, ["property_custodian", "adviser", "admin", "System Administrator"], () => {
    const active = req.body && req.body.active;
    if (active !== true && active !== false) {
      return res.status(400).json({ success: false, message: "Facility status must be active or inactive." });
    }
    db.query("UPDATE campus_facilities SET active = ? WHERE id = ?", [active ? 1 : 0, req.params.id], (err, result) => {
      if (err) {
        console.error("UPDATE FACILITY ERROR:", err);
        return res.status(500).json({ success: false, message: "Unable to update facility." });
      }
      if (!result.affectedRows) return res.status(404).json({ success: false, message: "Facility not found." });
      io.emit("campus_schedule_updated");
      res.json({ success: true });
    });
  });
});

app.get("/api/campus/events", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], () => {
    db.query(
      `SELECT e.id, e.title, e.description, e.facility_id AS facilityId,
        DATE_FORMAT(e.start_at, '%Y-%m-%dT%H:%i') AS startAt,
        DATE_FORMAT(e.end_at, '%Y-%m-%dT%H:%i') AS endAt,
        f.name AS facilityName, f.location AS facilityLocation
       FROM campus_events e LEFT JOIN campus_facilities f ON f.id = e.facility_id
       ORDER BY e.start_at`,
      (err, events) => {
        if (err) {
          console.error("CAMPUS EVENTS ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to load campus events." });
        }
        res.json({ success: true, events });
      }
    );
  });
});

app.post("/api/campus/events", async (req, res) => {
  requirePortalUser(req, res, ["property_custodian", "adviser", "admin", "System Administrator"], async (user) => {
    const { title, description, facilityId, startAt, endAt } = req.body || {};
    const range = validateTimeRange(startAt, endAt, false);
    const normalizedFacilityId = facilityId ? Number(facilityId) : null;
    if (typeof title !== "string" || !title.trim() || title.trim().length > 180 ||
        (description && typeof description !== "string") || !range ||
        (facilityId && (!Number.isInteger(normalizedFacilityId) || normalizedFacilityId < 1))) {
      return res.status(400).json({ success: false, message: "Enter a title and valid future start/end times; end must follow start." });
    }

    let connection;
    let transactionStarted = false;
    try {
      connection = await getCampusConnection();
      await runConnectionMethod(connection, "beginTransaction");
      transactionStarted = true;
      if (normalizedFacilityId) await assertSlotAvailable(connection, normalizedFacilityId, range.startAt, range.endAt);
      const result = await queryCampusConnection(
        connection,
        "INSERT INTO campus_events (title, description, facility_id, start_at, end_at, created_by) VALUES (?, ?, ?, ?, ?, ?)",
        [title.trim(), (description || "").trim().slice(0, 2000), normalizedFacilityId, range.startAt, range.endAt, user.email]
      );
      await runConnectionMethod(connection, "commit");
      transactionStarted = false;
      io.emit("campus_schedule_updated");
      res.status(201).json({ success: true, id: result.insertId });
    } catch (err) {
      if (connection && transactionStarted) await rollbackCampusTransaction(connection);
      if (err.status) return res.status(err.status).json({ success: false, message: err.message });
      console.error("CREATE CAMPUS EVENT ERROR:", err);
      res.status(500).json({ success: false, message: "Unable to publish the campus event." });
    } finally {
      if (connection) connection.release();
    }
  });
});

app.post("/api/campus/events/:id/delete", (req, res) => {
  requirePortalUser(req, res, ["property_custodian", "adviser", "admin", "System Administrator"], () => {
    db.query("DELETE FROM campus_events WHERE id = ?", [req.params.id], (err, result) => {
      if (err) {
        console.error("DELETE CAMPUS EVENT ERROR:", err);
        return res.status(500).json({ success: false, message: "Unable to remove the campus event." });
      }
      if (!result.affectedRows) return res.status(404).json({ success: false, message: "Event not found." });
      io.emit("campus_schedule_updated");
      res.json({ success: true });
    });
  });
});

app.get("/api/campus/availability", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], async () => {
    const facilityId = Number(req.query.facilityId);
    const range = validateTimeRange(req.query.startAt, req.query.endAt, true);
    if (!Number.isInteger(facilityId) || facilityId < 1 || !range) {
      return res.status(400).json({ success: false, message: "Choose a facility and valid start/end times." });
    }
    try {
      const facilities = await queryAsync("SELECT id FROM campus_facilities WHERE id = ? AND active = 1", [facilityId]);
      if (!facilities.length) return res.status(404).json({ success: false, message: "Facility is unavailable." });
      const conflicts = await queryAsync(
        `SELECT 'reservation' AS source FROM facility_reservations
           WHERE facility_id = ? AND status IN ('Pending', 'Approved') AND start_at < ? AND end_at > ?
         UNION ALL
         SELECT 'event' AS source FROM campus_events
           WHERE facility_id = ? AND start_at < ? AND end_at > ?
         LIMIT 1`,
        [facilityId, range.endAt, range.startAt, facilityId, range.endAt, range.startAt]
      );
      res.json({ success: true, available: conflicts.length === 0 });
    } catch (err) {
      console.error("CHECK AVAILABILITY ERROR:", err);
      res.status(500).json({ success: false, message: "Unable to check venue availability." });
    }
  });
});

app.get("/api/campus/reservations", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], (user) => {
    const reviewer = isReviewerRole(user.role);
    db.query(
      `SELECT r.id, r.facility_id AS facilityId, r.title, r.purpose,
        DATE_FORMAT(r.start_at, '%Y-%m-%dT%H:%i') AS startAt,
        DATE_FORMAT(r.end_at, '%Y-%m-%dT%H:%i') AS endAt,
        r.requester_email AS requesterEmail, r.requester_name AS requesterName,
        r.status, r.review_note AS reviewNote,
        DATE_FORMAT(r.created_at, '%Y-%m-%dT%H:%i') AS createdAt,
        f.name AS facilityName, f.location AS facilityLocation,
        fb.rating, fb.comment AS feedbackComment
       FROM facility_reservations r
       JOIN campus_facilities f ON f.id = r.facility_id
       LEFT JOIN campus_feedback fb ON fb.reservation_id = r.id
       ${reviewer ? "" : "WHERE r.requester_email = ? OR r.status = 'Approved'"}
       ORDER BY r.start_at DESC`,
      reviewer ? [] : [user.email],
      (err, reservations) => {
        if (err) {
          console.error("CAMPUS RESERVATIONS ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to load reservations." });
        }
        res.json({ success: true, reservations });
      }
    );
  });
});

app.post("/api/campus/reservations", async (req, res) => {
  requirePortalUser(req, res, ["leader", "adviser", "admin", "System Administrator"], async (user) => {
    const { facilityId, title, purpose, startAt, endAt } = req.body || {};
    const normalizedFacilityId = Number(facilityId);
    const range = validateTimeRange(startAt, endAt, false);
    if (!Number.isInteger(normalizedFacilityId) || normalizedFacilityId < 1 ||
        typeof title !== "string" || !title.trim() || title.trim().length > 180 ||
        (purpose && typeof purpose !== "string") || !range) {
      return res.status(400).json({ success: false, message: "Enter a facility, event title, and valid future start/end times." });
    }

    let connection;
    let transactionStarted = false;
    try {
      connection = await getCampusConnection();
      await runConnectionMethod(connection, "beginTransaction");
      transactionStarted = true;
      await assertSlotAvailable(connection, normalizedFacilityId, range.startAt, range.endAt);
      const result = await queryCampusConnection(
        connection,
        `INSERT INTO facility_reservations
          (facility_id, title, purpose, start_at, end_at, requester_email, requester_name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [normalizedFacilityId, title.trim(), (purpose || "").trim().slice(0, 2000), range.startAt, range.endAt, user.email, user.name]
      );
      await runConnectionMethod(connection, "commit");
      transactionStarted = false;
      io.emit("campus_schedule_updated");
      res.status(201).json({ success: true, id: result.insertId, status: "Pending" });
    } catch (err) {
      if (connection && transactionStarted) await rollbackCampusTransaction(connection);
      if (err.status) return res.status(err.status).json({ success: false, message: err.message });
      console.error("CREATE RESERVATION ERROR:", err);
      res.status(500).json({ success: false, message: "Unable to submit the reservation." });
    } finally {
      if (connection) connection.release();
    }
  });
});

app.post("/api/campus/reservations/:id/decision", async (req, res) => {
  requirePortalUser(req, res, ["property_custodian", "adviser", "admin", "System Administrator"], async (user) => {
    const status = req.body && req.body.status;
    const reviewNote = req.body && req.body.reviewNote;
    if (!["Approved", "Rejected"].includes(status) || (reviewNote && typeof reviewNote !== "string")) {
      return res.status(400).json({ success: false, message: "Choose an approval decision and optional note." });
    }

    let connection;
    let transactionStarted = false;
    try {
      connection = await getCampusConnection();
      await runConnectionMethod(connection, "beginTransaction");
      transactionStarted = true;
      const reservationMeta = await queryCampusConnection(connection, "SELECT facility_id FROM facility_reservations WHERE id = ?", [req.params.id]);
      if (!reservationMeta.length) {
        await rollbackCampusTransaction(connection);
        transactionStarted = false;
        return res.status(404).json({ success: false, message: "Reservation not found." });
      }
      await queryCampusConnection(connection, "SELECT id FROM campus_facilities WHERE id = ? FOR UPDATE", [reservationMeta[0].facility_id]);
      const rows = await queryCampusConnection(connection, "SELECT * FROM facility_reservations WHERE id = ? FOR UPDATE", [req.params.id]);
      if (!rows.length) {
        await rollbackCampusTransaction(connection);
        transactionStarted = false;
        return res.status(404).json({ success: false, message: "Reservation not found." });
      }
      if (rows[0].status !== "Pending") {
        await rollbackCampusTransaction(connection);
        transactionStarted = false;
        return res.status(409).json({ success: false, message: "This reservation has already been reviewed." });
      }
      if (status === "Approved") {
        await assertSlotAvailable(connection, rows[0].facility_id, rows[0].start_at, rows[0].end_at, rows[0].id);
      }
      await queryCampusConnection(
        connection,
        "UPDATE facility_reservations SET status = ?, reviewer_email = ?, review_note = ? WHERE id = ?",
        [status, user.email, typeof reviewNote === "string" ? reviewNote.trim().slice(0, 500) : "", req.params.id]
      );
      await runConnectionMethod(connection, "commit");
      transactionStarted = false;
      io.emit("campus_schedule_updated");
      res.json({ success: true, status });
    } catch (err) {
      if (connection && transactionStarted) await rollbackCampusTransaction(connection);
      if (err.status) return res.status(err.status).json({ success: false, message: err.message });
      console.error("REVIEW RESERVATION ERROR:", err);
      res.status(500).json({ success: false, message: "Unable to review this reservation." });
    } finally {
      if (connection) connection.release();
    }
  });
});

app.post("/api/campus/feedback", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], (user) => {
    const reservationId = Number(req.body && req.body.reservationId);
    const rating = Number(req.body && req.body.rating);
    const comment = req.body && req.body.comment;
    if (!Number.isInteger(reservationId) || reservationId < 1 ||
        !Number.isInteger(rating) || rating < 1 || rating > 5 ||
        (comment && typeof comment !== "string")) {
      return res.status(400).json({ success: false, message: "Select a rating from 1 to 5." });
    }
    db.query(
      `SELECT id FROM facility_reservations
       WHERE id = ? AND requester_email = ? AND status = 'Approved' AND end_at <= NOW()`,
      [reservationId, user.email],
      (err, rows) => {
        if (err) {
          console.error("CHECK FEEDBACK ELIGIBILITY ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to verify feedback eligibility." });
        }
        if (!rows.length) return res.status(403).json({ success: false, message: "Feedback is available only to the requester after an approved reservation has ended." });
        db.query(
          "INSERT INTO campus_feedback (reservation_id, rater_email, rating, comment) VALUES (?, ?, ?, ?)",
          [reservationId, user.email, rating, typeof comment === "string" ? comment.trim().slice(0, 1000) : ""],
          (saveError) => {
            if (saveError) {
              if (saveError.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "Feedback has already been submitted for this reservation." });
              console.error("SAVE CAMPUS FEEDBACK ERROR:", saveError);
              return res.status(500).json({ success: false, message: "Unable to save feedback." });
            }
            io.emit("campus_schedule_updated");
            res.status(201).json({ success: true });
          }
        );
      }
    );
  });
});

app.get("/api/campus/experience-feedback/status", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], (user) => {
    db.query(
      `SELECT id FROM campus_experience_feedback
       WHERE user_email = ? AND survey_month = CAST(DATE_FORMAT(CURDATE(), '%Y-%m-01') AS DATE)
       LIMIT 1`,
      [user.email],
      (err, rows) => {
        if (err) {
          console.error("CHECK EXPERIENCE FEEDBACK ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to check survey status." });
        }
        res.json({ success: true, submittedThisMonth: rows.length > 0 });
      }
    );
  });
});

app.post("/api/campus/experience-feedback", (req, res) => {
  requirePortalUser(req, res, ["student", "leader", "property_custodian", "adviser", "admin", "System Administrator"], (user) => {
    const clarity = Number(req.body && req.body.scheduleClarity);
    const accessibility = Number(req.body && req.body.eventAccessibility);
    const comment = req.body && req.body.comment;
    if (!Number.isInteger(clarity) || clarity < 1 || clarity > 5 ||
        !Number.isInteger(accessibility) || accessibility < 1 || accessibility > 5 ||
        (comment && typeof comment !== "string")) {
      return res.status(400).json({ success: false, message: "Rate both schedule clarity and event accessibility from 1 to 5." });
    }
    db.query(
      `INSERT INTO campus_experience_feedback
        (user_email, survey_month, schedule_clarity, event_accessibility, comment)
       VALUES (?, CAST(DATE_FORMAT(CURDATE(), '%Y-%m-01') AS DATE), ?, ?, ?)`,
      [user.email, clarity, accessibility, typeof comment === "string" ? comment.trim().slice(0, 1000) : ""],
      (err) => {
        if (err) {
          if (err.code === "ER_DUP_ENTRY") return res.status(409).json({ success: false, message: "You have already submitted this month's campus schedule survey." });
          console.error("SAVE EXPERIENCE FEEDBACK ERROR:", err);
          return res.status(500).json({ success: false, message: "Unable to save the campus schedule survey." });
        }
        io.emit("campus_schedule_updated");
        res.status(201).json({ success: true });
      }
    );
  });
});

app.get("/api/campus/analytics", (req, res) => {
  requirePortalUser(req, res, ["property_custodian", "adviser", "admin", "System Administrator"], async () => {
    try {
      const summaryPromise = queryAsync(
        `SELECT
          (SELECT COUNT(*) FROM campus_facilities WHERE active = 1) AS activeFacilities,
          (SELECT COUNT(*) FROM campus_events) AS publishedEvents,
          (SELECT COUNT(*) FROM facility_reservations) AS totalReservations,
          (SELECT COUNT(*) FROM facility_reservations WHERE status = 'Pending') AS pendingReservations,
          (SELECT COUNT(*) FROM facility_reservations WHERE status = 'Approved' AND end_at <= NOW()) AS completedReservations`
      );
      const usagePromise = queryAsync(
        `SELECT f.id, f.name, COUNT(u.facility_id) AS usageCount,
          COALESCE(SUM(TIMESTAMPDIFF(MINUTE, u.start_at, u.end_at)), 0) AS usageMinutes
         FROM campus_facilities f
         LEFT JOIN (
           SELECT facility_id, start_at, end_at FROM facility_reservations WHERE status = 'Approved'
           UNION ALL
           SELECT facility_id, start_at, end_at FROM campus_events WHERE facility_id IS NOT NULL
         ) u ON u.facility_id = f.id
         GROUP BY f.id, f.name ORDER BY usageCount DESC, f.name`
      );
      const ratingPromise = queryAsync(
        `SELECT COUNT(*) AS feedbackCount, COALESCE(AVG(rating), 0) AS averageRating
         FROM campus_feedback`
      );
      const trendPromise = queryAsync(
        `SELECT month, SUM(bookings) AS bookings FROM (
           SELECT DATE_FORMAT(start_at, '%Y-%m') AS month, COUNT(*) AS bookings
             FROM facility_reservations WHERE status = 'Approved'
             GROUP BY DATE_FORMAT(start_at, '%Y-%m')
           UNION ALL
           SELECT DATE_FORMAT(start_at, '%Y-%m') AS month, COUNT(*) AS bookings
             FROM campus_events GROUP BY DATE_FORMAT(start_at, '%Y-%m')
         ) monthly
         WHERE month >= DATE_FORMAT(DATE_SUB(CURDATE(), INTERVAL 5 MONTH), '%Y-%m')
         GROUP BY month ORDER BY month`
      );
      const feedbackTrendPromise = queryAsync(
        `SELECT DATE_FORMAT(created_at, '%Y-%m') AS month, ROUND(AVG(rating), 2) AS averageRating
         FROM campus_feedback
         WHERE created_at >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
         GROUP BY DATE_FORMAT(created_at, '%Y-%m') ORDER BY month`
      );
      const experiencePromise = queryAsync(
        `SELECT COUNT(*) AS responseCount,
          COALESCE(AVG(schedule_clarity), 0) AS scheduleClarity,
          COALESCE(AVG(event_accessibility), 0) AS eventAccessibility
         FROM campus_experience_feedback`
      );
      const experienceTrendPromise = queryAsync(
        `SELECT DATE_FORMAT(survey_month, '%Y-%m') AS month,
          ROUND(AVG(schedule_clarity), 2) AS scheduleClarity,
          ROUND(AVG(event_accessibility), 2) AS eventAccessibility
         FROM campus_experience_feedback
         WHERE survey_month >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
         GROUP BY survey_month ORDER BY survey_month`
      );
      const [summary, usage, ratings, trends, feedbackTrend, experience, experienceTrend] = await Promise.all([
        summaryPromise, usagePromise, ratingPromise, trendPromise, feedbackTrendPromise,
        experiencePromise, experienceTrendPromise
      ]);
      res.json({
        success: true,
        summary: summary[0],
        usage,
        ratings: ratings[0],
        bookingTrend: trends,
        feedbackTrend,
        experience: experience[0],
        experienceTrend
      });
    } catch (err) {
      console.error("CAMPUS ANALYTICS ERROR:", err);
      res.status(500).json({ success: false, message: "Unable to load campus analytics." });
    }
  });
});

io.on("connection", (socket) => {
  socket.on("send_message", (data) => {
    io.emit("receive_message", data);
  });
});

const PORT = process.env.PORT || 3000;
schemaReady.then(() => {
  server.listen(PORT, () => {
    console.log("Server running on port " + PORT);
  });
}).catch((err) => {
  console.error("Database schema initialization failed:", err);
});
