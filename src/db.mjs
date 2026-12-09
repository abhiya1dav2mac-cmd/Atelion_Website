import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { MongoClient } from 'mongodb';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function formatSqliteRow(row) {
  let responses = {};
  try {
    responses = JSON.parse(row.responses_json);
  } catch {}
  return {
    id: row.id,
    inquiryId: row.inquiry_id,
    service: row.service,
    fullName: row.full_name,
    email: row.email,
    companyName: row.company_name,
    estimatedBudget: row.estimated_budget,
    expectedTimeline: row.expected_timeline,
    currency: row.currency,
    responses,
    status: row.status,
    emailDelivery: {
      owner: row.owner_email_status,
      client: row.client_email_status,
      error: row.email_error || ''
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function formatMongoDoc(doc) {
  return {
    id: doc._id ? String(doc._id) : doc.inquiryId,
    inquiryId: doc.inquiryId,
    service: doc.service,
    fullName: doc.fullName,
    email: doc.email,
    companyName: doc.companyName || '',
    estimatedBudget: doc.estimatedBudget,
    expectedTimeline: doc.expectedTimeline || '',
    currency: doc.currency || 'USD',
    responses: doc.responses || {},
    status: doc.status || 'new',
    emailDelivery: doc.emailDelivery || {
      owner: 'not_configured',
      client: 'not_configured',
      error: ''
    },
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt
  };
}

function createSqliteStore() {
  const dataDir = path.join(ROOT_DIR, 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(path.join(dataDir, 'atelion.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS inquiries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inquiry_id TEXT UNIQUE NOT NULL,
      idempotency_key TEXT UNIQUE,
      payload_hash TEXT NOT NULL,
      service TEXT NOT NULL,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL,
      company_name TEXT DEFAULT '',
      estimated_budget TEXT NOT NULL,
      expected_timeline TEXT DEFAULT '',
      currency TEXT NOT NULL DEFAULT 'USD',
      responses_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      owner_email_status TEXT NOT NULL DEFAULT 'not_configured',
      client_email_status TEXT NOT NULL DEFAULT 'not_configured',
      email_error TEXT DEFAULT '',
      ip_address TEXT DEFAULT '',
      user_agent TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_inquiries_created_at ON inquiries(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_inquiries_service ON inquiries(service);
    CREATE INDEX IF NOT EXISTS idx_inquiries_status ON inquiries(status);
    CREATE INDEX IF NOT EXISTS idx_inquiries_email_hash ON inquiries(email, payload_hash, created_at);

    CREATE TABLE IF NOT EXISTS email_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inquiry_id TEXT NOT NULL,
      recipient_role TEXT NOT NULL,
      recipient_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      error_message TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);

  const insertEmailStmt = db.prepare(`
    INSERT INTO email_logs (inquiry_id, recipient_role, recipient_email, subject, provider, status, error_message, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  return {
    backend: 'sqlite',
    async findByIdempotencyKey(key) {
      const row = db.prepare('SELECT * FROM inquiries WHERE idempotency_key = ?').get(key);
      return row ? formatSqliteRow(row) : null;
    },
    async findRecentDuplicate(email, payloadHash, cutoffIso) {
      const row = db
        .prepare('SELECT inquiry_id FROM inquiries WHERE email = ? AND payload_hash = ? AND created_at > ?')
        .get(email, payloadHash, cutoffIso);
      return row ? { inquiryId: row.inquiry_id } : null;
    },
    async createInquiry(doc) {
      db.prepare(`
        INSERT INTO inquiries (
          inquiry_id, idempotency_key, payload_hash, service, full_name, email,
          company_name, estimated_budget, expected_timeline, currency,
          responses_json, status, ip_address, user_agent, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        doc.inquiryId,
        doc.idempotencyKey,
        doc.payloadHash,
        doc.service,
        doc.fullName,
        doc.email,
        doc.companyName,
        doc.estimatedBudget,
        doc.expectedTimeline,
        doc.currency,
        JSON.stringify(doc.responses),
        doc.status,
        doc.ipAddress,
        doc.userAgent,
        doc.createdAt,
        doc.updatedAt
      );
      return formatSqliteRow(db.prepare('SELECT * FROM inquiries WHERE inquiry_id = ?').get(doc.inquiryId));
    },
    async updateEmailStatus(inquiryId, emailResult, updatedAt) {
      db.prepare(`
        UPDATE inquiries
        SET owner_email_status = ?, client_email_status = ?, email_error = ?, updated_at = ?
        WHERE inquiry_id = ?
      `).run(emailResult.ownerStatus, emailResult.clientStatus, emailResult.error, updatedAt, inquiryId);
    },
    async logEmail(entry) {
      insertEmailStmt.run(
        entry.inquiryId,
        entry.recipientRole,
        entry.recipientEmail,
        entry.subject,
        entry.provider,
        entry.status,
        entry.errorMessage || '',
        entry.createdAt
      );
    },
    async listInquiries({ service, status, q }) {
      const clauses = [];
      const params = [];
      if (service) {
        clauses.push('service = ?');
        params.push(service);
      }
      if (status) {
        clauses.push('status = ?');
        params.push(status);
      }
      if (q) {
        clauses.push('(LOWER(full_name) LIKE ? OR LOWER(email) LIKE ? OR LOWER(inquiry_id) LIKE ? OR LOWER(company_name) LIKE ?)');
        const like = `%${q.toLowerCase()}%`;
        params.push(like, like, like, like);
      }
      const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM inquiries ${whereSql} ORDER BY created_at DESC LIMIT 250`)
        .all(...params);

      const statsRows = db
        .prepare('SELECT service, status, COUNT(*) as count FROM inquiries GROUP BY service, status')
        .all();
      const summary = {
        total: db.prepare('SELECT COUNT(*) as c FROM inquiries').get().c,
        byService: {},
        byStatus: {}
      };
      for (const r of statsRows) {
        summary.byService[r.service] = (summary.byService[r.service] || 0) + r.count;
        summary.byStatus[r.status] = (summary.byStatus[r.status] || 0) + r.count;
      }

      return { summary, inquiries: rows.map(formatSqliteRow) };
    },
    async getInquiryById(inquiryId) {
      const row = db.prepare('SELECT * FROM inquiries WHERE inquiry_id = ?').get(inquiryId);
      return row ? formatSqliteRow(row) : null;
    },
    async updateInquiryStatus(inquiryId, status, updatedAt) {
      db.prepare('UPDATE inquiries SET status = ?, updated_at = ? WHERE inquiry_id = ?')
        .run(status, updatedAt, inquiryId);
    },
    async deleteInquiry(inquiryId) {
      db.prepare('DELETE FROM email_logs WHERE inquiry_id = ?').run(inquiryId);
      db.prepare('DELETE FROM inquiries WHERE inquiry_id = ?').run(inquiryId);
    },
    async close() {
      db.close();
    }
  };
}

async function createMongoStore(uri, dbName) {
  const isServerless = Boolean(process.env.VERCEL);
  const client = new MongoClient(uri, {
    maxPoolSize: isServerless ? 10 : 50,
    minPoolSize: isServerless ? 0 : 5,
    maxIdleTimeMS: 30000,
    serverSelectionTimeoutMS: 8000
  });
  await client.connect();
  const database = client.db(dbName);
  await database.command({ ping: 1 });

  const inquiries = database.collection('inquiries');
  const emailLogs = database.collection('email_logs');

  await Promise.all([
    inquiries.createIndex({ inquiryId: 1 }, { unique: true }),
    inquiries.createIndex(
      { idempotencyKey: 1 },
      { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } }
    ),
    inquiries.createIndex({ email: 1, payloadHash: 1, createdAt: -1 }),
    inquiries.createIndex({ createdAt: -1 }),
    inquiries.createIndex({ service: 1, status: 1 }),
    emailLogs.createIndex({ inquiryId: 1, createdAt: -1 })
  ]);

  return {
    backend: 'mongodb',
    async findByIdempotencyKey(key) {
      const doc = await inquiries.findOne({ idempotencyKey: key });
      return doc ? formatMongoDoc(doc) : null;
    },
    async findRecentDuplicate(email, payloadHash, cutoffIso) {
      const doc = await inquiries.findOne(
        { email, payloadHash, createdAt: { $gt: cutoffIso } },
        { projection: { inquiryId: 1 } }
      );
      return doc ? { inquiryId: doc.inquiryId } : null;
    },
    async createInquiry(doc) {
      const record = {
        inquiryId: doc.inquiryId,
        ...(doc.idempotencyKey ? { idempotencyKey: doc.idempotencyKey } : {}),
        payloadHash: doc.payloadHash,
        service: doc.service,
        fullName: doc.fullName,
        email: doc.email,
        companyName: doc.companyName,
        estimatedBudget: doc.estimatedBudget,
        expectedTimeline: doc.expectedTimeline,
        currency: doc.currency,
        responses: doc.responses,
        status: doc.status,
        emailDelivery: {
          owner: 'not_configured',
          client: 'not_configured',
          error: ''
        },
        ipAddress: doc.ipAddress,
        userAgent: doc.userAgent,
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt
      };
      const result = await inquiries.insertOne(record);
      return formatMongoDoc({ _id: result.insertedId, ...record });
    },
    async updateEmailStatus(inquiryId, emailResult, updatedAt) {
      await inquiries.updateOne(
        { inquiryId },
        {
          $set: {
            emailDelivery: {
              owner: emailResult.ownerStatus,
              client: emailResult.clientStatus,
              error: emailResult.error || ''
            },
            updatedAt
          }
        }
      );
    },
    async logEmail(entry) {
      await emailLogs.insertOne({
        inquiryId: entry.inquiryId,
        recipientRole: entry.recipientRole,
        recipientEmail: entry.recipientEmail,
        subject: entry.subject,
        provider: entry.provider,
        status: entry.status,
        errorMessage: entry.errorMessage || '',
        createdAt: entry.createdAt
      });
    },
    async listInquiries({ service, status, q }) {
      const filter = {};
      if (service) filter.service = service;
      if (status) filter.status = status;
      if (q) {
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regex = new RegExp(escaped, 'i');
        filter.$or = [
          { fullName: regex },
          { email: regex },
          { inquiryId: regex },
          { companyName: regex }
        ];
      }

      const [docs, total, serviceAgg, statusAgg] = await Promise.all([
        inquiries.find(filter).sort({ createdAt: -1 }).limit(250).toArray(),
        inquiries.countDocuments({}),
        inquiries.aggregate([{ $group: { _id: '$service', count: { $sum: 1 } } }]).toArray(),
        inquiries.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]).toArray()
      ]);

      const byService = {};
      for (const s of serviceAgg) byService[s._id] = s.count;
      const byStatus = {};
      for (const s of statusAgg) byStatus[s._id] = s.count;

      return {
        summary: { total, byService, byStatus },
        inquiries: docs.map(formatMongoDoc)
      };
    },
    async getInquiryById(inquiryId) {
      const doc = await inquiries.findOne({ inquiryId });
      return doc ? formatMongoDoc(doc) : null;
    },
    async updateInquiryStatus(inquiryId, status, updatedAt) {
      await inquiries.updateOne({ inquiryId }, { $set: { status, updatedAt } });
    },
    async deleteInquiry(inquiryId) {
      await Promise.all([
        emailLogs.deleteMany({ inquiryId }),
        inquiries.deleteOne({ inquiryId })
      ]);
    },
    async close() {
      await client.close();
    }
  };
}

export async function initDatabase() {
  if (globalThis.__atelionStorePromise) {
    return globalThis.__atelionStorePromise;
  }

  const uri = (process.env.MONGODB_URI || '').trim();
  const dbName = (process.env.MONGODB_DB_NAME || 'atelion').trim();

  if (uri) {
    globalThis.__atelionStorePromise = createMongoStore(uri, dbName)
      .then((store) => {
        console.log(`[Atelion] Connected to MongoDB database "${dbName}".`);
        return store;
      })
      .catch((err) => {
        globalThis.__atelionStorePromise = null;
        throw err;
      });
    return globalThis.__atelionStorePromise;
  }

  if (process.env.VERCEL) {
    throw new Error('MONGODB_URI is not set in Vercel Environment Variables.');
  }

  console.warn('[Atelion] MONGODB_URI is not set in .env — using local SQLite fallback until MONGODB_URI is provided.');
  globalThis.__atelionStorePromise = Promise.resolve(createSqliteStore());
  return globalThis.__atelionStorePromise;
}
