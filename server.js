const express = require('express');
const sql = require('mssql');
const cors = require('cors');
const cron = require('node-cron');
const crypto = require('crypto');

const app = express();
app.use(express.json());
app.use(cors()); 

// Quick health check (debug)
app.get('/api/ping', (req, res) => {
    res.json({ ok: true, ts: Date.now() });
});

/**
 * CẤU HÌNH KẾT NỐI SQL SERVER
 * Đã tối ưu dựa trên thông số IPAll (Ảnh 2) và Instance sa (Ảnh 3)
 */
const config = {
    user: 'sa', 
    password: '123456', // Đảm bảo đây là mật khẩu 6 ký tự bạn đã đặt
    // Kết nối ổn định nhất khi SQL đang listen port cố định:
    // Dùng host + port, KHÔNG dùng instanceName (tránh phụ thuộc SQL Browser/instance resolution).
    server: '127.0.0.1',
    database: 'QuanLyTaiChinh',
    connectionTimeout: 30000,
    requestTimeout: 30000,
    options: {
        // Local dev: không cần encrypt, tránh lỗi handshake/timeout do cấu hình TLS
        encrypt: false,
        trustServerCertificate: true,
    },
    port: 1433,
    pool: {
        max: 10,
        min: 0,
        idleTimeoutMillis: 30000
    }
};

// Quản lý kết nối tập trung với cơ chế báo lỗi chi tiết
let poolPromise = sql.connect(config)
    .then(pool => {
        console.log('--- [SQL] KẾT NỐI SQL SERVER THÀNH CÔNG ---');
        // Tự migrate nhẹ:
        // - Thêm cột IsActive nếu chưa có (1=hiển thị, 0=đình chỉ)
        // - Loại bỏ hoàn toàn cột isHidden (và constraint default của nó) nếu còn tồn tại
        // - Thêm các cột phục vụ nghiệp vụ doanh nghiệp:
        //   + FlowType    : 'income' | 'outcome'
        //   + Category    : danh mục thu/chi (Lương nhân viên, Dự án phần mềm, ...)
        //   + CreatorRole : 'employee' | 'cashier' | 'director'
        //   + Status      : 'pending' | 'approved' | 'rejected'
        // Tăng timeout cho migrate vì lần đầu tạo bảng có thể lâu
        const migrateReq = pool.request();
        migrateReq.timeout = 30000;
        migrateReq.query(`
            -- Đảm bảo bảng tồn tại trước khi migrate cột
            IF OBJECT_ID('dbo.MainTransactions', 'U') IS NULL
            BEGIN
                CREATE TABLE dbo.MainTransactions
                (
                    id BIGINT NOT NULL PRIMARY KEY,
                    [text] NVARCHAR(255) NOT NULL,
                    Detail NVARCHAR(500) NULL,
                    amount FLOAT NOT NULL,
                    IsActive BIT NOT NULL CONSTRAINT DF_MainTransactions_IsActive DEFAULT (1),
                    CreatedAt DATETIME2(0) NOT NULL CONSTRAINT DF_MainTransactions_CreatedAt DEFAULT (SYSUTCDATETIME()),
                    FlowType VARCHAR(20) NULL,
                    Category NVARCHAR(255) NULL,
                    CreatorRole VARCHAR(50) NULL,
                    Status VARCHAR(20) NOT NULL CONSTRAINT DF_MainTransactions_Status DEFAULT ('pending')
                );
            END

            IF OBJECT_ID('dbo.SideTransactions', 'U') IS NULL
            BEGIN
                CREATE TABLE dbo.SideTransactions
                (
                    id BIGINT NOT NULL PRIMARY KEY,
                    [text] NVARCHAR(255) NOT NULL,
                    amount FLOAT NOT NULL,
                    type VARCHAR(20) NOT NULL,
                    period VARCHAR(20) NOT NULL,
                    IsActive BIT NOT NULL CONSTRAINT DF_SideTransactions_IsActive DEFAULT (1),
                    CreatedAt DATETIME2(0) NOT NULL CONSTRAINT DF_SideTransactions_CreatedAt DEFAULT (SYSUTCDATETIME()),
                    LastAppliedAt DATETIME2(0) NULL
                );
            END

            IF OBJECT_ID('dbo.Users', 'U') IS NULL
            BEGIN
                CREATE TABLE dbo.Users
                (
                    Id INT IDENTITY(1,1) NOT NULL PRIMARY KEY,
                    Username VARCHAR(100) NOT NULL UNIQUE,
                    [Password] NVARCHAR(255) NOT NULL,
                    Role VARCHAR(50) NOT NULL,
                    FullName NVARCHAR(255) NULL,
                    IsActive BIT NOT NULL CONSTRAINT DF_Users_IsActive DEFAULT (1),
                    CreatedAt DATETIME2(0) NOT NULL CONSTRAINT DF_Users_CreatedAt DEFAULT (SYSUTCDATETIME())
                );
            END

            -- Hạn mức chi tiêu theo tháng (limit âm cho phép)
            IF OBJECT_ID('dbo.MonthlySpendCaps', 'U') IS NULL
            BEGIN
                CREATE TABLE dbo.MonthlySpendCaps
                (
                    MonthKey CHAR(7) NOT NULL PRIMARY KEY, -- YYYY-MM
                    LimitNegative FLOAT NOT NULL CONSTRAINT DF_MonthlySpendCaps_LimitNegative DEFAULT (0),
                    UpdatedBy VARCHAR(100) NULL,
                    UpdatedAt DATETIME2(0) NOT NULL CONSTRAINT DF_MonthlySpendCaps_UpdatedAt DEFAULT (SYSUTCDATETIME())
                );
            END

            IF COL_LENGTH('dbo.MainTransactions', 'IsActive') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD IsActive BIT NOT NULL CONSTRAINT DF_MainTransactions_IsActive DEFAULT (1);
            END

            IF COL_LENGTH('dbo.MainTransactions', 'isHidden') IS NOT NULL
            BEGIN
                DECLARE @dfName sysname;
                SELECT @dfName = dc.name
                FROM sys.default_constraints dc
                INNER JOIN sys.columns c
                    ON c.default_object_id = dc.object_id
                INNER JOIN sys.tables t
                    ON t.object_id = c.object_id
                INNER JOIN sys.schemas s
                    ON s.schema_id = t.schema_id
                WHERE s.name = 'dbo'
                  AND t.name = 'MainTransactions'
                  AND c.name = 'isHidden';

                IF @dfName IS NOT NULL
                BEGIN
                    DECLARE @sql NVARCHAR(MAX);
                    SET @sql = N'ALTER TABLE dbo.MainTransactions DROP CONSTRAINT [' + @dfName + N']';
                    EXEC(@sql);
                END

                ALTER TABLE dbo.MainTransactions DROP COLUMN isHidden;
            END

            -- Các cột mới phục vụ phân loại và phân quyền
            IF COL_LENGTH('dbo.MainTransactions', 'FlowType') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD FlowType VARCHAR(20) NULL; -- 'income' | 'outcome'
            END

            IF COL_LENGTH('dbo.MainTransactions', 'Category') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD Category NVARCHAR(255) NULL; -- danh mục thu/chi
            END

            IF COL_LENGTH('dbo.MainTransactions', 'Detail') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD Detail NVARCHAR(500) NULL; -- thông tin đặc thù theo danh mục
            END

            IF COL_LENGTH('dbo.MainTransactions', 'CreatorRole') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD CreatorRole VARCHAR(50) NULL; -- employee | cashier | director
            END

            IF COL_LENGTH('dbo.MainTransactions', 'Status') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD Status VARCHAR(20) NOT NULL CONSTRAINT DF_MainTransactions_Status DEFAULT ('pending'); -- pending | approved | rejected
            END

            -- Duyệt đặc biệt khi vượt hạn mức
            IF COL_LENGTH('dbo.MainTransactions', 'ReviewType') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD ReviewType VARCHAR(20) NOT NULL CONSTRAINT DF_MainTransactions_ReviewType DEFAULT ('normal'); -- normal | special
            END
            IF COL_LENGTH('dbo.MainTransactions', 'SpecialReason') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD SpecialReason NVARCHAR(500) NULL;
            END
            IF COL_LENGTH('dbo.MainTransactions', 'SpecialApprovedBy') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD SpecialApprovedBy VARCHAR(100) NULL;
            END
            IF COL_LENGTH('dbo.MainTransactions', 'SpecialApprovedAt') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD SpecialApprovedAt DATETIME2(0) NULL;
            END
            IF COL_LENGTH('dbo.MainTransactions', 'SpecialLimit') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD SpecialLimit FLOAT NULL;
            END
            IF COL_LENGTH('dbo.MainTransactions', 'SpecialProjectedBalance') IS NULL
            BEGIN
                ALTER TABLE dbo.MainTransactions
                ADD SpecialProjectedBalance FLOAT NULL;
            END

            -- Quy tắc mới: Giám đốc không còn được tạo thu/chi.
            -- Dữ liệu cũ do Giám đốc tạo sẽ được xóa cứng khỏi hệ thống.
            IF COL_LENGTH('dbo.MainTransactions', 'CreatorRole') IS NOT NULL
            BEGIN
                DELETE FROM dbo.MainTransactions
                WHERE CreatorRole = 'director';
            END

            IF COL_LENGTH('dbo.SideTransactions', 'IsActive') IS NULL
            BEGIN
                ALTER TABLE dbo.SideTransactions
                ADD IsActive BIT NOT NULL CONSTRAINT DF_SideTransactions_IsActive DEFAULT (1);
            END

            IF COL_LENGTH('dbo.SideTransactions', 'LastAppliedAt') IS NULL
            BEGIN
                ALTER TABLE dbo.SideTransactions
                ADD LastAppliedAt DATETIME2(0) NULL;
            END
        `).catch(err => {
            console.error('--- [SQL] MIGRATE THẤT BẠI ---');
            console.error(err?.message ?? err);
        });
        return pool;
    })
    .catch(err => {
        console.error('--- [SQL] KẾT NỐI THẤT BẠI ---');
        console.error('Mã lỗi:', err.code);
        console.error('Chi tiết:', err.message);
        console.log('--- HƯỚNG DẪN FIX NHANH ---');
        console.log('1. Đảm bảo SQL Server Services đang RUNNING.');
        console.log('2. Kiểm tra lại tab Protocol: TCP/IP phải là ENABLED.');
        // Quan trọng: rethrow để các API không chạy với pool = undefined
        throw err;
    });

// Hàm gửi lỗi chung cho API
function sendSqlError(res, err, context) {
    console.error(`[LỖI TẠI ${context}]:`, err.message);
    res.status(500).json({
        error: 'SQL_ERROR',
        message: err.message,
        context: context
    });
}

function isFiniteNumber(v) {
    return typeof v === 'number' && Number.isFinite(v);
}

// ---- AUTH (token HMAC, không cần thư viện ngoài) ----
const AUTH_SECRET = process.env.AUTH_SECRET || 'dev_secret_change_me';
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24h

function base64UrlEncode(str) {
    return Buffer.from(str, 'utf8')
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

function base64UrlDecode(str) {
    const pad = 4 - (str.length % 4);
    const padded = str + (pad === 4 ? '' : '='.repeat(pad));
    const b64 = padded.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(b64, 'base64').toString('utf8');
}

function sign(payloadJson) {
    return crypto.createHmac('sha256', AUTH_SECRET).update(payloadJson).digest('hex');
}

function createToken(payloadObj) {
    const payloadJson = JSON.stringify(payloadObj);
    const payloadB64 = base64UrlEncode(payloadJson);
    const sig = sign(payloadB64);
    return `${payloadB64}.${sig}`;
}

function verifyToken(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadB64, sig] = parts;
    const expected = sign(payloadB64);
    if (!crypto.timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(expected, 'utf8'))) return null;
    let payload;
    try {
        payload = JSON.parse(base64UrlDecode(payloadB64));
    } catch {
        return null;
    }
    const now = Date.now();
    if (!payload?.exp || now > payload.exp) return null;
    return payload;
}

function requireAuth(req, res, next) {
    const auth = req.headers['authorization'];
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : null;
    const payload = token ? verifyToken(token) : null;
    if (!payload) {
        return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Chưa đăng nhập hoặc token không hợp lệ' });
    }
    req.user = { username: payload.u, role: payload.r };
    next();
}

function requireRole(roles) {
    return (req, res, next) => {
        const role = req.user?.role;
        if (!role || !roles.includes(role)) {
            return res.status(403).json({ error: 'FORBIDDEN', message: 'Không đủ quyền' });
        }
        next();
    };
}

function isPlanDue(now, lastAppliedAt, period) {
    const last = lastAppliedAt ? new Date(lastAppliedAt) : null;
    if (!last) return true; // chưa từng áp dụng -> áp dụng ngay

    const msInDay = 24 * 60 * 60 * 1000;
    const diffDays = (now - last) / msInDay;

    if (period === 'day') {
        return diffDays >= 1;
    }
    if (period === 'week') {
        return diffDays >= 7;
    }
    if (period === 'month') {
        const y1 = last.getFullYear();
        const m1 = last.getMonth();
        const y2 = now.getFullYear();
        const m2 = now.getMonth();
        return (y2 * 12 + m2) > (y1 * 12 + m1);
    }
    return false;
}

// --- AUTH API ---
app.post('/api/auth/login', async (req, res) => {
    try {
        const { username, password } = req.body ?? {};
        if (typeof username !== 'string' || username.trim().length === 0) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'username không hợp lệ' });
        }
        if (typeof password !== 'string' || password.trim().length === 0) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'password không hợp lệ' });
        }

        const pool = await poolPromise;
        const result = await pool.request()
            .input('username', sql.VarChar(100), username.trim())
            .input('password', sql.NVarChar(255), password)
            .query(`
                SELECT Username AS username, Role AS role
                FROM dbo.Users
                WHERE Username = @username AND [Password] = @password AND IsActive = 1
            `);

        const user = result.recordset?.[0];
        if (!user) {
            return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Sai tài khoản hoặc mật khẩu' });
        }

        const exp = Date.now() + TOKEN_TTL_MS;
        const token = createToken({ u: user.username, r: user.role, exp });
        res.json({ token, username: user.username, role: user.role, exp });
    } catch (err) {
        sendSqlError(res, err, 'POST /api/auth/login');
    }
});

// --- 1. API GIAO DỊCH CHÍNH (MAIN) ---
const MAIN_SORT_MAP = {
    'date_desc': 'CreatedAt DESC, id DESC',
    'date_asc': 'CreatedAt ASC, id ASC',
    'amount_desc': 'ABS(amount) DESC, CreatedAt DESC, id DESC',
    'amount_asc': 'ABS(amount) ASC, CreatedAt DESC, id DESC'
};

app.get('/api/transactions', async (req, res) => {
    try {
        const pool = await poolPromise;
        const sortKey = req.query.sort || 'date_desc';
        const orderBy = MAIN_SORT_MAP[sortKey] || MAIN_SORT_MAP.date_desc;
        // Trả về tất cả giao dịch (cả đang active và bị đình chỉ) để frontend tự xử lý
        const query = `
            SELECT 
                id,
                [text],
                Detail,
                amount,
                IsActive,
                FlowType,
                Category,
                CreatorRole,
                Status,
                ReviewType,
                SpecialReason,
                SpecialApprovedBy,
                SpecialApprovedAt,
                SpecialLimit,
                SpecialProjectedBalance,
                CreatedAt AS createdAt
            FROM dbo.MainTransactions
            ORDER BY ${orderBy}
        `;
        let result = await pool.request().query(query);
        res.json(result.recordset);
    } catch (err) {
        sendSqlError(res, err, 'GET /api/transactions');
    }
});

// Danh sách bị đình chỉ (không hiển thị ở main layout)
app.get('/api/transactions/suspended', async (req, res) => {
    try {
        const pool = await poolPromise;
        let result = await pool.request().query("SELECT id, [text], amount, IsActive, CreatedAt AS createdAt FROM dbo.MainTransactions WHERE IsActive = 0 ORDER BY CreatedAt DESC, id DESC");
        res.json(result.recordset);
    } catch (err) {
        sendSqlError(res, err, 'GET /api/transactions/suspended');
    }
});

// ---- Spend cap API ----
app.get('/api/spendcap/:monthKey', requireAuth, async (req, res) => {
    try {
        const monthKey = String(req.params.monthKey || '').trim();
        if (!/^\d{4}-\d{2}$/.test(monthKey)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'monthKey không hợp lệ (YYYY-MM)' });
        }
        const pool = await poolPromise;
        const r = await pool.request()
            .input('monthKey', sql.Char(7), monthKey)
            .query("SELECT MonthKey AS monthKey, LimitNegative AS limitNegative, UpdatedBy AS updatedBy, UpdatedAt AS updatedAt FROM dbo.MonthlySpendCaps WHERE MonthKey=@monthKey");
        const row = r.recordset?.[0];
        if (!row) return res.json({ monthKey, limitNegative: 0 });
        return res.json(row);
    } catch (err) {
        sendSqlError(res, err, 'GET /api/spendcap/:monthKey');
    }
});

app.put('/api/spendcap/:monthKey', requireAuth, requireRole(['director']), async (req, res) => {
    try {
        const monthKey = String(req.params.monthKey || '').trim();
        if (!/^\d{4}-\d{2}$/.test(monthKey)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'monthKey không hợp lệ (YYYY-MM)' });
        }
        const v = Number(req.body?.limitNegative);
        if (!Number.isFinite(v) || v < 0) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'limitNegative không hợp lệ' });
        }
        const pool = await poolPromise;

        // Safety: ensure table exists even if migrate hasn't run (or server not restarted properly)
        await pool.request().query(`
            IF OBJECT_ID('dbo.MonthlySpendCaps', 'U') IS NULL
            BEGIN
                CREATE TABLE dbo.MonthlySpendCaps
                (
                    MonthKey CHAR(7) NOT NULL PRIMARY KEY,
                    LimitNegative FLOAT NOT NULL CONSTRAINT DF_MonthlySpendCaps_LimitNegative DEFAULT (0),
                    UpdatedBy VARCHAR(100) NULL,
                    UpdatedAt DATETIME2(0) NOT NULL CONSTRAINT DF_MonthlySpendCaps_UpdatedAt DEFAULT (SYSUTCDATETIME())
                );
            END
        `);

        await pool.request()
            .input('monthKey', sql.Char(7), monthKey)
            .input('limitNegative', sql.Float, v)
            .input('updatedBy', sql.VarChar(100), req.user.username)
            .query(`
                MERGE dbo.MonthlySpendCaps AS t
                USING (SELECT @monthKey AS MonthKey) AS s
                ON t.MonthKey = s.MonthKey
                WHEN MATCHED THEN
                    UPDATE SET LimitNegative=@limitNegative, UpdatedBy=@updatedBy, UpdatedAt=SYSUTCDATETIME()
                WHEN NOT MATCHED THEN
                    INSERT (MonthKey, LimitNegative, UpdatedBy) VALUES (@monthKey, @limitNegative, @updatedBy);
            `);
        res.sendStatus(200);
    } catch (err) {
        sendSqlError(res, err, 'PUT /api/spendcap/:monthKey');
    }
});

app.post('/api/transactions', requireAuth, requireRole(['cashier']), async (req, res) => {
    const { id, text, detail, amount, flowType, category, creatorRole, status } = req.body;
    try {
        if (!isFiniteNumber(id)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'id không hợp lệ' });
        }
        if (typeof text !== 'string' || text.trim().length === 0) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'text không hợp lệ' });
        }
        const safeDetail = typeof detail === 'string' ? detail : null;
        if (!isFiniteNumber(amount)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'amount không hợp lệ' });
        }

        // Các trường nghiệp vụ là tùy chọn để không phá vỡ client cũ.
        const safeFlowType =
            typeof flowType === 'string' && ['income', 'outcome'].includes(flowType)
                ? flowType
                : null;
        const safeCategory = typeof category === 'string' ? category : null;
        // CreatorRole/Status luôn theo user đăng nhập:
        const safeCreatorRole = req.user.role;
        const safeStatus = 'pending';

        const pool = await poolPromise;

        // Compute reviewType based on spend cap (month balance and limitNegative).
        let reviewType = 'normal';
        let specialLimit = null;
        let specialProjectedBalance = null;
        if (safeFlowType === 'outcome') {
            const now = new Date();
            const y = now.getFullYear();
            const m = String(now.getMonth() + 1).padStart(2, '0');
            const monthKey = `${y}-${m}`;

            const capRow = await pool.request()
                .input('monthKey', sql.Char(7), monthKey)
                .query("SELECT LimitNegative FROM dbo.MonthlySpendCaps WHERE MonthKey=@monthKey");
            const limitNegative = Number(capRow.recordset?.[0]?.LimitNegative || 0);
            specialLimit = limitNegative;

            const balRow = await pool.request().query(`
                SELECT
                    SUM(CASE WHEN amount >= 0 THEN amount ELSE 0 END) AS income,
                    SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END) AS outcome
                FROM dbo.MainTransactions
                WHERE Status='approved'
                  AND IsActive=1
                  AND YEAR(CreatedAt) = YEAR(GETDATE())
                  AND MONTH(CreatedAt) = MONTH(GETDATE())
            `);
            const income = Number(balRow.recordset?.[0]?.income || 0);
            const outcome = Number(balRow.recordset?.[0]?.outcome || 0);
            const balance = income - outcome;
            const spend = Math.abs(Number(amount) || 0);
            specialProjectedBalance = balance - spend;
            if (limitNegative > 0 && specialProjectedBalance < -Math.abs(limitNegative)) {
                reviewType = 'special';
            }
        }

        await pool.request()
            .input('id', sql.BigInt, id)
            .input('text', sql.NVarChar(255), text)
            .input('detail', sql.NVarChar(500), safeDetail)
            .input('amount', sql.Float, amount)
            .input('flowType', sql.VarChar(20), safeFlowType)
            .input('category', sql.NVarChar(255), safeCategory)
            .input('creatorRole', sql.VarChar(50), safeCreatorRole)
            .input('status', sql.VarChar(20), safeStatus)
            .input('reviewType', sql.VarChar(20), reviewType)
            .input('specialLimit', sql.Float, specialLimit)
            .input('specialProjectedBalance', sql.Float, specialProjectedBalance)
            .query(`
                INSERT INTO dbo.MainTransactions
                    (id, text, Detail, amount, IsActive, FlowType, Category, CreatorRole, Status, ReviewType, SpecialLimit, SpecialProjectedBalance)
                VALUES
                    (@id, @text, @detail, @amount, 1, @flowType, @category, @creatorRole, @status, @reviewType, @specialLimit, @specialProjectedBalance)
            `);
        res.status(201).json({ reviewType, specialLimit, specialProjectedBalance });
    } catch (err) {
        sendSqlError(res, err, 'POST /api/transactions');
    }
});

app.put('/api/transactions/:id', requireAuth, async (req, res) => {
    try {
        const pool = await poolPromise;
        const id = req.params.id;
        const { isActive, status, specialReason } = req.body ?? {};

        // Cho phép:
        // - Cập nhật IsActive (đình chỉ/khôi phục)
        // - Cập nhật Status (pending/approved/rejected) để phục vụ quy trình duyệt
        const hasIsActive = typeof isActive !== 'undefined';
        const hasStatus = typeof status !== 'undefined';

        if (!hasIsActive && !hasStatus) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'Thiếu isActive hoặc status' });
        }

        // Quyền:
        // - isActive: chỉ director
        // - status: chỉ director
        if (typeof isActive !== 'undefined') {
            if (req.user.role !== 'director') {
                return res.status(403).json({ error: 'FORBIDDEN', message: 'Không đủ quyền đình chỉ/khôi phục' });
            }
        }
        if (typeof status !== 'undefined') {
            if (req.user.role !== 'director') {
                return res.status(403).json({ error: 'FORBIDDEN', message: 'Chỉ giám đốc được duyệt/từ chối' });
            }
        }

        // If approving special, require reason and store it.
        let needsSpecial = false;
        if (hasStatus && status === 'approved') {
            const r = await pool.request()
                .input('id', sql.BigInt, id)
                .query("SELECT ReviewType FROM dbo.MainTransactions WHERE id=@id");
            const rt = String(r.recordset?.[0]?.ReviewType || 'normal');
            needsSpecial = (rt === 'special');
            if (needsSpecial) {
                if (typeof specialReason !== 'string' || specialReason.trim().length < 3) {
                    return res.status(400).json({ error: 'BAD_REQUEST', message: 'Thiếu lý do duyệt đặc biệt (tối thiểu 3 ký tự)' });
                }
            }
        }

        const parts = [];
        if (hasIsActive) parts.push('IsActive = @isActive');
        if (hasStatus) parts.push('Status = @status');
        if (needsSpecial) {
            parts.push('SpecialReason = @specialReason');
            parts.push('SpecialApprovedBy = @specialApprovedBy');
            parts.push('SpecialApprovedAt = SYSUTCDATETIME()');
        }
        const setClause = parts.join(', ');

        const request = pool.request().input('id', sql.BigInt, id);
        if (hasIsActive) {
            request.input('isActive', sql.Bit, isActive ? 1 : 0);
        }
        if (hasStatus) {
            if (!['pending', 'approved', 'rejected'].includes(status)) {
                return res.status(400).json({ error: 'BAD_REQUEST', message: 'status không hợp lệ' });
            }
            request.input('status', sql.VarChar(20), status);
        }
        if (needsSpecial) {
            request.input('specialReason', sql.NVarChar(500), String(specialReason || '').trim());
            request.input('specialApprovedBy', sql.VarChar(100), req.user.username);
        }

        await request.query(`UPDATE dbo.MainTransactions SET ${setClause} WHERE id = @id`);
        return res.sendStatus(200);
    } catch (err) {
        sendSqlError(res, err, 'PUT /api/transactions/:id');
    }
});

// ---- ADMIN: REPAIR ENCODING (director only) ----
// NOTE:
// - Các bản ghi đã bị mất dấu thành '?' trong SQL không thể khôi phục hoàn toàn cho text/detail.
// - Nhưng Category là tập cố định nên có thể chuẩn hoá lại 100% theo danh sách chuẩn.
const KNOWN_CATEGORIES = [
    'Lương nhân viên',
    'Lương thủ quỹ',
    'Lương giám đốc kinh doanh',
    'Chi phí cố định',
    'Chi phí biến đổi',
    'Chi phí tiếp khách',
    'Công tác phí',
    'Dự án phần mềm',
    'Gia công / dịch vụ IT',
    'Bảo trì hệ thống',
    'Thu nhập khác'
];

function removeDiacritics(str) {
    return String(str || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/đ/g, 'd')
        .replace(/Đ/g, 'D');
}

function normalizeLoose(str) {
    return removeDiacritics(String(str || ''))
        .toLowerCase()
        .replace(/\?/g, '')
        .replace(/\uFFFD/g, '')
        .replace(/[^a-z0-9]+/g, '');
}

function fixMojibakeSafe(str) {
    const s = String(str ?? '');
    if (!/[ÃÄ]/.test(s)) return s;
    try {
        const bytes = Buffer.from(s, 'latin1');
        const decoded = bytes.toString('utf8');
        if (!decoded) return s;
        if (decoded.includes('\uFFFD')) return s;
        if (/[ÃÄ]/.test(decoded)) return s;
        return decoded;
    } catch {
        return s;
    }
}

function fixCategoryLabel(raw) {
    const s0 = fixMojibakeSafe(raw);
    if (!/[?\uFFFD]/.test(String(s0))) return s0;
    const key = normalizeLoose(s0);
    if (!key) return s0;
    for (const c of KNOWN_CATEGORIES) {
        if (normalizeLoose(c) === key) return c;
    }
    return s0;
}

app.post('/api/admin/repair-encoding', requireAuth, requireRole(['cashier', 'director']), async (req, res) => {
    const dryRun = !!(req.body && req.body.dryRun);
    try {
        const pool = await poolPromise;
        const result = await pool.request().query(`
            SELECT id, Category
            FROM dbo.MainTransactions
            WHERE Category IS NOT NULL
              AND (Category LIKE N'%?%' OR Category LIKE N'%Ã%' OR Category LIKE N'%Ä%')
            ORDER BY CreatedAt DESC, id DESC
        `);

        const rows = result.recordset || [];
        let updated = 0;
        const preview = [];

        for (const r of rows) {
            const oldCat = r.Category;
            const newCat = fixCategoryLabel(oldCat);
            if (newCat && newCat !== oldCat) {
                preview.push({ id: r.id, from: oldCat, to: newCat });
                if (!dryRun) {
                    await pool.request()
                        .input('id', sql.BigInt, r.id)
                        .input('category', sql.NVarChar(255), newCat)
                        .query(`UPDATE dbo.MainTransactions SET Category = @category WHERE id = @id`);
                }
                updated += 1;
            }
        }

        res.json({ dryRun, scanned: rows.length, updated, preview: preview.slice(0, 50) });
    } catch (err) {
        sendSqlError(res, err, 'POST /api/admin/repair-encoding');
    }
});

// --- 2. API THỐNG KÊ (SIDEBAR) ---
app.get('/api/side-transactions', requireAuth, async (req, res) => {
    try {
        const pool = await poolPromise;
        let result = await pool.request().query("SELECT id, [text], amount, type, period, CreatedAt AS createdAt FROM dbo.SideTransactions WHERE IsActive = 1 ORDER BY CreatedAt DESC, id DESC");
        res.json(result.recordset);
    } catch (err) {
        sendSqlError(res, err, 'GET /api/side-transactions');
    }
});

app.get('/api/side-transactions/suspended', requireAuth, async (req, res) => {
    try {
        const pool = await poolPromise;
        let result = await pool.request().query("SELECT id, [text], amount, type, period, CreatedAt AS createdAt FROM dbo.SideTransactions WHERE IsActive = 0 ORDER BY CreatedAt DESC, id DESC");
        res.json(result.recordset);
    } catch (err) {
        sendSqlError(res, err, 'GET /api/side-transactions/suspended');
    }
});

app.post('/api/side-transactions', requireAuth, requireRole(['cashier', 'director']), async (req, res) => {
    const { id, text, amount, type, period } = req.body;
    try {
        if (!isFiniteNumber(id)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'id không hợp lệ' });
        }
        if (typeof text !== 'string' || text.trim().length === 0) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'text không hợp lệ' });
        }
        if (!isFiniteNumber(amount)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'amount không hợp lệ' });
        }
        if (typeof type !== 'string' || !['income', 'outcome'].includes(type)) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'type không hợp lệ' });
        }
        if (typeof period !== 'string' || period.trim().length === 0) {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'period không hợp lệ' });
        }

        const pool = await poolPromise;
        await pool.request()
            .input('id', sql.BigInt, id)
            .input('text', sql.NVarChar(255), text)
            .input('amount', sql.Float, amount)
            .input('type', sql.VarChar, type)
            .input('period', sql.VarChar, period)
            .query("INSERT INTO dbo.SideTransactions (id, text, amount, type, period, IsActive) VALUES (@id, @text, @amount, @type, @period, 1)");
        res.sendStatus(201);
    } catch (err) {
        sendSqlError(res, err, 'POST /api/side-transactions');
    }
});

app.delete('/api/side-transactions/:id', requireAuth, requireRole(['cashier', 'director']), async (req, res) => {
    try {
        const pool = await poolPromise;
        await pool.request()
            .input('id', sql.BigInt, req.params.id)
            .input('isActive', sql.Bit, 0)
            .query("UPDATE dbo.SideTransactions SET IsActive = @isActive WHERE id = @id");
        res.sendStatus(200);
    } catch (err) {
        sendSqlError(res, err, 'DELETE /api/side-transactions/:id');
    }
});

app.put('/api/side-transactions/:id', requireAuth, requireRole(['cashier', 'director']), async (req, res) => {
    try {
        const pool = await poolPromise;
        const id = req.params.id;
        const { isActive } = req.body ?? {};

        if (typeof isActive === 'undefined') {
            return res.status(400).json({ error: 'BAD_REQUEST', message: 'Thiếu isActive' });
        }

        await pool.request()
            .input('id', sql.BigInt, id)
            .input('isActive', sql.Bit, isActive ? 1 : 0)
            .query("UPDATE dbo.SideTransactions SET IsActive = @isActive WHERE id = @id");
        res.sendStatus(200);
    } catch (err) {
        sendSqlError(res, err, 'PUT /api/side-transactions/:id');
    }
});

// --- 3. CRONJOB: Áp dụng giao dịch có kế hoạch sang MainTransactions ---
cron.schedule('0 1 * * *', async () => {
    // chạy lúc 01:00 mỗi ngày
    try {
        const pool = await poolPromise;
        const now = new Date();

        const result = await pool.request().query(`
            SELECT id, [text], amount, type, period, IsActive, CreatedAt, LastAppliedAt
            FROM dbo.SideTransactions
            WHERE IsActive = 1
        `);

        for (const plan of result.recordset) {
            if (!isPlanDue(now, plan.LastAppliedAt || plan.CreatedAt, plan.period)) continue;

            const signedAmount =
                plan.type === 'income'
                    ? Math.abs(plan.amount || 0)
                    : -Math.abs(plan.amount || 0);

            await pool.request()
                .input('id', sql.BigInt, Date.now())
                .input('text', sql.NVarChar(255), plan.text)
                .input('amount', sql.Float, signedAmount)
                .query("INSERT INTO dbo.MainTransactions (id, text, amount, IsActive) VALUES (@id, @text, @amount, 1)");

            await pool.request()
                .input('id', sql.BigInt, plan.id)
                .query("UPDATE dbo.SideTransactions SET LastAppliedAt = SYSUTCDATETIME() WHERE id = @id");
        }

        console.log('--- [CRON] Áp dụng giao dịch có kế hoạch hoàn tất ---');
    } catch (err) {
        console.error('--- [CRON] Lỗi khi áp dụng kế hoạch ---', err.message);
    }
});

app.listen(3000, () => {
    console.log('--- [Hệ Thống] SERVER ĐANG CHẠY TẠI CỔNG 3000 ---');
});