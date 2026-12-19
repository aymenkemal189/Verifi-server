'use strict';
require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');

// ================= ENV & CONFIG =================
const SECRET_TOKEN = process.env.SECRET_TOKEN;
if (!SECRET_TOKEN && require.main === module) {
    console.error('SECRET_TOKEN env var is missing. Set it in Render > Environment.');
    process.exit(1);
}
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const RETENTION_DAYS = Math.max(parseInt(process.env.RETENTION_DAYS || '30', 10) || 30, 7);
// how long /api/verify waits for a late SMS before answering "Pending" (seconds, 0 = off)
const VERIFY_WAIT = Math.min(Math.max(parseInt(process.env.VERIFY_WAIT_SECONDS || '5', 10) || 0, 0), 20);
// smart FT-date + unique-amount fallback when CBE receipt API returns 500 (set ALLOW_AMOUNT_MATCH=off to disable)
const ALLOW_AMOUNT_MATCH = String(process.env.ALLOW_AMOUNT_MATCH || 'on').toLowerCase() !== 'off';
const AMOUNT_MATCH_HOURS = Math.min(Math.max(parseInt(process.env.AMOUNT_MATCH_HOURS || '48', 10) || 48, 1), 168);
// optional: require owner/agent token on /api/ai/chat and /api/ai/parse-sms (set REQUIRE_AI_TOKEN=on to enable)
const REQUIRE_AI_TOKEN = String(process.env.REQUIRE_AI_TOKEN || 'off').toLowerCase() === 'on';
// optional: comma-separated extra origins allowed to call /api/ai/*
const AI_EXTRA_ORIGINS = String(process.env.AI_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);

const app = express();
app.disable('x-powered-by');
app.set('etag', false);
app.set('trust proxy', 1);

// Keep webhook/verify bodies capped at 20kb; allow up to 2mb only for /api/ai/* ledger summaries
const jsonSmall = express.json({ limit: '20kb' });
const jsonAi = express.json({ limit: '2mb' });
const urlSmall = express.urlencoded({ extended: true, limit: '20kb' });
app.use((req, res, next) => (req.path.startsWith('/api/ai') ? jsonAi(req, res, next) : jsonSmall(req, res, next)));
app.use((req, res, next) => (req.path.startsWith('/api/ai') ? next() : urlSmall(req, res, next)));

// Scoped CORS for /api/ai/* (allows Ak Finance web, *.run.app, Capacitor Android/iOS APK, and APP_URL / AI_ALLOWED_ORIGINS)
const mainCors = cors();
app.use((req, res, next) => {
    if (!req.path.startsWith('/api/ai')) return mainCors(req, res, next);
    const origin = String(req.headers.origin || '');
    const appUrl = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
    const isAllowedOrigin =
        origin === 'https://localhost' ||
        origin === 'http://localhost' ||
        /^https?:\/\/localhost:\d+$/i.test(origin) ||
        origin === 'capacitor://localhost' ||
        /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(origin) ||
        (appUrl && origin === appUrl) ||
        AI_EXTRA_ORIGINS.includes(origin);
    if (origin && isAllowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-verify-token, Authorization');
    }
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
});

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DB_SSL === 'off' ? false : { rejectUnauthorized: false },
    max: 3,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
    query_timeout: 10000
});
pool.on('error', (e) => console.error('pool error:', e.message));
process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e && e.message));

const inflight = new Map();   // identical concurrent verify requests share one DB run
// when the DB queue is long, answer fast so HuluBet retries later; the SMS webhook is never shed
app.use(['/api/verify', '/api/verify-withdrawal', '/api/withdrawal-request', '/api/check-withdrawal'],
    (req, res, next) => (pool.waitingCount > 8 ? res.status(503).json({ status: 'System_Busy' }) : next()));

const BANKS = [['CBE', 'cbe_transactions'], ['Telebirr', 'telebirr_transactions']];
const NON_HB = ['ATM/Card', 'Airtime', 'Data', 'Bill'];   // saved for agent audit only, never verified
const str = (v) => String(v ?? '').trim();
const clamp = (n, a, b) => Math.min(Math.max(n, a), b);
const bodyOf = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

// ================= CBE & TELEBIRR PARSING =================
const AM_IN = /ተቀብለዋል|ገቢ ሆኗል/;
const AM_OUT = /ከፍለዋል|ልከዋል|አስተላልፈዋል|ገዝተዋል|ተላልፏል|ወጪ ሆኗል/;
const NUM = '([0-9,]+(?:\\.[0-9]{1,2})?)';

function stripBalanceAndFees(msg) {
    return msg
        .replace(/(?:ቀሪ\s*ሂሳብ|current\s*(?:account\s*)?balance|balance(?:\s*is)?)[^0-9]{0,20}[0-9,]+(?:\.[0-9]{1,2})?\s*(?:ብር|ETB|Birr)?/ig, ' ')
        .replace(/(?:service\s*(?:fee|charge)|vat\s*\(?\d*%?\)?|disaster\s*recovery\s*\(?\d*%?\)?)[^0-9]{0,25}[0-9,]+(?:\.[0-9]{1,2})?\s*(?:ብር|ETB|Birr)?/ig, ' ');
}
function extractAmount(msg) {
    if (!msg) return 0;
    const m = stripBalanceAndFees(msg);
    const x = m.match(new RegExp('(?:received|transferred|withdraw(?:n)?|paid|credited|debited)\\s+(?:ETB|Birr)\\s*' + NUM, 'i'))
        || m.match(new RegExp('(?:received|transferred|withdraw(?:n)?|paid|credited|debited)\\s+' + NUM + '\\s*(?:ETB|Birr)', 'i'))
        || m.match(new RegExp('(?:ETB|Birr)\\s*' + NUM, 'i'))
        || m.match(new RegExp(NUM + '\\s*ብር'));
    return x ? parseFloat(x[1].replace(/,/g, '')) : 0;
}
function extractBalance(msg) {
    const m = msg.match(/(?:ቀሪ\s*ሂሳብ|current\s*(?:account\s*)?balance|balance(?:\s*is)?)[^0-9]{0,15}([0-9,]+(?:\.[0-9]{1,2})?)/i);
    return m ? parseFloat(m[1].replace(/,/g, '')) : null;
}
function extractTelebirrRef(msg) {
    const am = msg.match(/(?:የግብይት|የሂሳብ\s*እንቅስቃሴ)\s*ቁጥርዎ\s*([A-Z0-9]{8,14})/i);
    if (am) return am[1].toUpperCase();
    const en = msg.match(/transaction\s*(?:number|no|id)\s*(?:is)?[\s:]*([A-Z0-9]{10,12})\b/i);
    return en ? en[1].toUpperCase() : null;
}
function extractDirectFt(msg) {
    const m = msg.match(/\b(FT[A-Z0-9]{8,15})\b/i);
    return m ? m[1].toUpperCase() : null;
}
const normV2 = (c) => 'v2-' + String(c).replace(/^v2-/i, '');
function extractV2Code(msg) {
    const m = msg.match(/cbe\.com\.et\/(v2-[A-Za-z0-9_-]+)/i);
    return m ? normV2(m[1]) : null;
}
// CBE FT format: FT + YY (2 digits) + DDD (3-digit Julian day) + 5 alphanumeric chars (e.g. FT26336NZV98)
// CBE T24 end-of-day cutoff rolls to next Julian day around 15:00-17:30 UTC (18:00-20:30 EAT)
function parseFtDateInfo(ft) {
    const m = String(ft || '').trim().toUpperCase().match(/^FT(\d{2})(\d{3})[A-Z0-9]{5,10}$/);
    if (!m) return null;
    const year = 2000 + parseInt(m[1], 10);
    const ddd = parseInt(m[2], 10);
    if (ddd < 1 || ddd > 366) return null;
    const dayUtc = new Date(Date.UTC(year, 0, ddd));
    if (dayUtc.getUTCFullYear() !== year && ddd === 366) return null;
    const baseMs = dayUtc.getTime();
    return {
        ftDate: dayUtc.toISOString().slice(0, 10),
        coreStart: new Date(baseMs - 6.5 * 3600000).toISOString(),   // prev day 17:30Z (20:30 EAT)
        coreEnd: new Date(baseMs + 17.5 * 3600000).toISOString(),    // FT day 17:30Z
        wideStart: new Date(baseMs - 10.5 * 3600000).toISOString(),  // prev day 13:30Z (16:30 EAT)
        wideEnd: new Date(baseMs + 20.0 * 3600000).toISOString()     // FT day 20:00Z (23:00 EAT)
    };
}
// receiver of an OUTGOING transfer only
function extractRecipientAccount(msg, isCbe) {
    if (isCbe) {
        const m = msg.match(/to\s+account\s+([0-9*]{4,20})/i) || msg.match(/account\s+([0-9*]{4,20})/i);
        return m ? m[1].trim() : null;
    }
    const tb = msg.match(/\(([0-9*+]{6,16})\)/);
    return tb ? tb[1].trim() : null;
}
function extractOwnAccountLast4(msg, isIncoming) {
    if (!msg) return null;
    const re = isIncoming
        ? /to\s+(?:your\s+)?account\s+([0-9*]{4,20})/i
        : /from\s+(?:your\s+)?account\s+([0-9*]{4,20})/i;
    const m = msg.match(re);
    return m ? m[1].replace(/\D/g, '').slice(-4) : null;
}
const last4 = (s) => String(s || '').replace(/\D/g, '').slice(-4);

function extractParty(msg, isIncoming, bank) {
    if (bank === 'CBE') {
        for (const g of msg.matchAll(/\(([^)]+)\)/g)) {
            if (/[A-Za-z]{3,}/.test(g[1]) && !/%/.test(g[1])) return g[1].trim().slice(0, 100);
        }
        const f = isIncoming ? msg.match(/from\s+([A-Za-z0-9\s*]+)/i) : msg.match(/to\s+([A-Za-z0-9\s*]+)/i);
        return f ? f[1].trim().slice(0, 100) : 'CBE Client';
    }
    if (/withdraw/i.test(msg) && /ATM/i.test(msg)) {
        const atm = msg.match(/using\s+(.+?\s+ATM)\b/i);
        return atm ? atm[1].trim().slice(0, 100) : 'Telebirr ATM';
    }
    if (AM_IN.test(msg) || AM_OUT.test(msg)) {
        const m = isIncoming ? msg.match(/ከ\s+(.+?)\s*\(/) : msg.match(/ለ\s+(\S+)/);
        return m ? m[1].trim().slice(0, 100) : 'Telebirr Client';
    }
    const m = isIncoming ? msg.match(/from\s+([^(]+)\(/i) : msg.match(/to\s+([^(]+)\(/i);
    return m ? m[1].trim().slice(0, 100) : 'Telebirr Client';
}

function detectCategory(msg, isIncoming) {
    if (isIncoming) return 'Received';
    if (/\bATM\b|withdraw\s+ETB|has been debited with ETB\s*[0-9,.]+\s*including Service charge/i.test(msg) && !/to account/i.test(msg)) return 'ATM/Card';
    if (/አየር\s*ሰዓት|የአየር|\bairtime\b|\brecharge\b|\btop\s*up\b/i.test(msg)) return 'Airtime';
    if (/ኢንተርኔት|ዳታ|ጥቅል|\bdata\b|\bpackage\b|\bbundle\b/i.test(msg)) return 'Data';
    if (/ethio\s*telecom\s*bill|\belectric|water\s*bill|\butility\b|\bdstv\b|\bticket\b|\btax\b/i.test(msg)) return 'Bill';
    if (/ከፍለዋል|\bpaid\b|\bpurchase\b/i.test(msg)) return 'Payment';
    return 'Transfer';
}

function classify(message, sender) {
    const msg = String(message || '').replace(/\r?\n/g, ' ').trim();
    const snd = String(sender || '');
    let isCbe;
    if (/^\s*127\s*$|telebirr/i.test(snd)) isCbe = false;
    else if (/cbe/i.test(snd)) isCbe = true;
    else isCbe = /cbe\.com\.et|\bFT[A-Z0-9]{8,15}\b|from account\s+[0-9*]+|banking with CBE/i.test(msg);
    const outEn = isCbe ? /you have (?:successfully )?transferred|has been debited|a debit transaction/i
        : /you have (?:successfully )?transferred|you have paid|request to withdraw\s+ETB/i;
    const inEn = isCbe ? /you have received|has been credited|a credit transaction/i : /you have received/i;
    const inPos = msg.search(inEn), outPos = msg.search(outEn);
    let isIncoming = inEn.test(msg) || (!isCbe && AM_IN.test(msg));
    let isOutgoing = outEn.test(msg) || (!isCbe && AM_OUT.test(msg));
    if (isIncoming && isOutgoing) {
        if (outPos >= 0 && (inPos < 0 || outPos < inPos)) isIncoming = false; else isOutgoing = false;
    }
    return { msg, isCbe, bank: isCbe ? 'CBE' : 'Telebirr', isIncoming, isOutgoing };
}

function parseVerifyInput(refIn, smsIn) {
    const text = String(smsIn || refIn || '').trim();
    if (!text) return null;
    const amount = text.length > 30 ? extractAmount(text) : 0;
    const ft = extractDirectFt(text);
    if (ft) return { type: 'ft', value: ft, amount };
    const v2 = text.match(/\b(v2-[A-Za-z0-9_-]{6,})/i);
    if (v2) return { type: 'v2', value: normV2(v2[1]), amount };
    const rc = text.match(/receipt\/([A-Z0-9]{8,14})\b/i);
    const tb = rc ? rc[1].toUpperCase() : extractTelebirrRef(text) || (/^[A-Za-z0-9]{8,14}$/.test(text) ? text.toUpperCase() : null);
    return tb ? { type: 'tb', value: tb, amount } : null;
}

// ================= FUZZY NAME MATCH (typos, first/full name) =================
function nameTokens(n) {
    const c = String(n || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\b(?:ato|wro|mr|mrs|ms|dr|eng)\b/g, ' ').replace(/\s+/g, ' ').trim();
    return c ? c.split(' ').filter((t) => t.length >= 2) : [];
}
function lev(a, b) {
    if (a === b) return 0;
    const m = a.length, n = b.length;
    if (!m) return n;
    if (!n) return m;
    const dp = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        let prev = dp[0]; dp[0] = i;
        for (let j = 1; j <= n; j++) {
            const t = dp[j];
            dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
            prev = t;
        }
    }
    return dp[n];
}
function tokSim(a, b) {
    if (a === b) return 1;
    if (a.length >= 3 && b.startsWith(a)) return 0.92;
    if (b.length >= 3 && a.startsWith(b)) return 0.90;
    const max = Math.max(a.length, b.length), d = lev(a, b);
    return d <= (max <= 4 ? 1 : 2) ? Math.max(0.65, 1 - d / (max + 1)) : 0;
}
function scoreName(reqName, candParty) {
    const rt = nameTokens(reqName), ct = nameTokens(candParty);
    if (!rt.length || !ct.length) return 0;
    const rj = rt.join(''), cj = ct.join('');
    if (rj === cj) return 1;
    if (rj.length >= 6 && cj.startsWith(rj)) return 0.95;
    let total = 0, hit = 0;
    rt.forEach((r, i) => {
        let best = 0;
        ct.forEach((c, j) => { const s = tokSim(r, c); if (s) best = Math.max(best, s + (i === 0 && j === 0 ? 0.08 : 0)); });
        if (best) { hit++; total += best; }
    });
    const need = rt.length <= 2 ? rt.length : Math.ceil(rt.length * 0.75);
    if (!ct.some((c) => tokSim(rt[0], c)) || hit < need) return 0;
    return Math.min(1, total / rt.length);
}

// ================= WALLETS PARSING (CBEBirr, eBirr-KAAFI, eBirr-COOPay, M-Pesa) =================
// Content-first detection (wrong sender cannot fool it) + Amharic / English / Afaan Oromo tolerance.
const WT = 'wallet_transactions';
const WALLETS = { cbebirr: 'CBEBirr', kaafi: 'eBirr-KAAFI', coopay: 'eBirr-COOPay', mpesa: 'M-Pesa' };
const W_NON_HB = ['Airtime', 'Data', 'Bill'];
const W_N = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
const W_AMT = '(?:ETB\\s*' + W_N + '|' + W_N + '\\s*(?:ብር|Birr|Br\\b))';
const wNum = (m) => (m ? parseFloat(m[1].replace(/,/g, '')) : null);
const wNumAny = (m) => (m ? parseFloat(String(m[1] || m[2]).replace(/,/g, '')) : null);
const isMainBank = (v) => /^(?:cbe|telebirr|tele)$/.test(String(v || '').toLowerCase().replace(/[^a-z]/g, ''));
const walletList = (v) => {
    const s = String(v || '').toLowerCase().replace(/[^a-z]/g, '');
    if (s === 'cbebirr') return ['cbebirr'];
    if (s === 'kaafi' || s === 'ebirrkaafi') return ['kaafi'];
    if (s === 'coopay' || s === 'ebirrcoopay') return ['coopay'];
    if (s === 'ebirr') return ['kaafi', 'coopay'];
    if (s === 'mpesa') return ['mpesa'];
    return null;
};
const walletLabelOf = (wl) => (wl.length > 1 ? 'eBirr' : WALLETS[wl[0]]);

const W_IN_RE = /ተቀብለዋል|ተልኮሎታል|ተልኮልዎታል|ደርሶዎታል|ገቢ\s*ሆኗል|\breceived\b|siif\s+ergame|fudhatte|argatte|argattan|galmaa'?e|qaqqabe/i;
const W_OUT_RE = /ልከዋል|ከፍለዋል|አስተላልፈዋል|\bsent\b|\btransferred\b|ergite|ergitan|ergame|kaffalte|kaffaltan|baase/i;
function walletDirection(core) {
    const i = core.search(W_IN_RE);
    // Strip "siif ergame" before matching OUT_RE so generic "ergame" never overrides incoming Oromo SMS
    const o = core.replace(/siif\s+ergame/ig, ' ').search(W_OUT_RE);
    if (i < 0 && o < 0) return null;
    return o < 0 || (i >= 0 && i < o) ? 'in' : 'out';
}
function detectWallet(msg, sender) {
    const s = String(sender || '');
    // 1) Content-first (wrong/typed sender cannot fool it)
    if (/CBE\s*Birr\s*account|cbepay\d*\.cbe\.com\.et/i.test(msg) || (/\d\s*Br\b/.test(msg) && /ደረሰኝ\s*ቁጥር/.test(msg))) return 'cbebirr';
    if (/EBIRR-KAAFI|EBIRR-COOPAY|\[-?EBIRR|receipt\.ebirr\.com/i.test(msg)) return 'ebirr';
    if (/m-pesabusiness\.safaricom|M-?PESA/i.test(msg)) return 'mpesa';
    // 2) Sender fallback: CBEBirr checked BEFORE eBirr ("CBEBirr" contains "EBirr")
    if (/cbe[\s_-]*birr/i.test(s)) return 'cbebirr';
    if (/coopay|^\s*e[\s_-]*birr|kaafi/i.test(s)) return 'ebirr';
    if (/m[\s_-]?pesa|safaricom/i.test(s)) return 'mpesa';
    return null;
}
function detectWalletCategory(core, isIncoming) {
    if (isIncoming) return 'Received';
    if (/\b(?:airtime|recharge|top\s*up)\b|አየር\s*ሰዓት|የአየር/i.test(core)) return 'Airtime';
    if (/\b(?:data|package|bundle)\b|ኢንተርኔት\s*ጥቅል|ዳታ/i.test(core)) return 'Data';
    if (/\b(?:bill|utility|electric)\b/i.test(core)) return 'Bill';
    return /ከፍለዋል|\bpaid\b|\bpurchase\b/i.test(core) ? 'Payment' : 'Transfer';
}
function fillWalletGeneric(out, msg, core) {
    if (!out.amount || out.balance === null) {
        const all = [], re = new RegExp(W_AMT, 'ig');
        let m;
        while ((m = re.exec(core)) !== null) all.push(wNumAny(m));
        if (!out.amount && all.length) out.amount = all[0];
        if (out.balance === null && all.length > 1) out.balance = all[all.length - 1];
    }
    if (!out.ref) {
        const u = msg.match(/(?:TID=|receipt\/)([A-Z0-9]{8,14})/i);
        const g = msg.replace(/https?:\/\/\S+/g, ' ').match(/\b(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{8,14}\b/);
        out.ref = u ? u[1].toUpperCase() : g ? g[0] : null;
    }
}
function splitWalletPhone(name, account) {
    const m = String(name || '').match(/^([0-9*+]{6,16})\s*-\s*(.+)$/);
    return m ? { name: m[2].trim(), account: m[1] } : { name: String(name || '').trim(), account: account || null };
}
function parseWalletSms(message, sender) {
    const msg = String(message || '').replace(/\s+/g, ' ').trim();
    const fam = detectWallet(msg, sender);
    if (!fam) return null;
    const wallet = fam === 'ebirr' ? (/COOPay/i.test(msg + ' ' + sender) ? 'coopay' : 'kaafi') : fam;
    const core = msg.split(/ደረሰኝዎን|https?:\/\/|get your receipt|view your receipt|your receipt|get extra|to buy click|for your feedback|for feedback|for invoice|use the below link|በ\s*M-PESA\s*የ\s*\d/i)[0];
    const out = { wallet, label: WALLETS[wallet], provider: WALLETS[wallet], msg, isIncoming: false, isOutgoing: false,
        amount: 0, balance: null, fee: null, ref: null, party: null, account: null, category: null };
    const dir = walletDirection(core);
    let party = null, acct = null;
    if (fam === 'cbebirr') {
        const balRe = new RegExp('(?:ቀሪ\\s*[ሒሂ]ሳብ|balance\\s*(?:is)?)\\s*' + W_N + '\\s*Br', 'i');
        out.balance = wNum(core.match(balRe));
        out.amount = wNum(core.replace(balRe, ' ').match(new RegExp(W_N + '\\s*Br', 'i'))) || 0;
        out.ref = ((msg.match(/(?:ደረሰኝ\s*ቁጥር|Txn\s*ID|Transaction\s*(?:ID|number)|TID=)\s*[:=]?\s*(?=[A-Z0-9]*\d)([A-Z0-9]{8,14})/i) || [])[1] || '').toUpperCase() || null;
        const p = dir === 'out' ? core.match(/(?:ለ|\bto)\s+(.+?)\s+(?:በቀን|on\b)/i) : core.match(/(?:ከ|\bfrom)\s+(.+?)\s+(?:በቀን|on\b|ተቀብ)/i);
        if (p) party = p[1];
    } else if (fam === 'ebirr') {
        const stripped = msg.replace(new RegExp('(?:charges?|vat)\\s*:?\\s*ETB\\s*' + W_N, 'ig'), ' ');
        const balRe = new RegExp('(?:balance\\s*(?:is)?)\\s*ETB\\s*' + W_N, 'i');
        out.balance = wNum(msg.match(balRe));
        const noBal = stripped.replace(balRe, ' ');
        out.amount = wNum(noBal.match(new RegExp('you sent\\s+ETB\\s*' + W_N, 'i')) || noBal.match(new RegExp('Confirmed\\.?\\s*ETB\\s*' + W_N, 'i'))
            || noBal.match(new RegExp('received\\s+ETB\\s*' + W_N, 'i')) || noBal.match(new RegExp('ETB\\s*' + W_N, 'i'))) || 0;
        out.fee = wNum(msg.match(new RegExp('Charges\\s*:?\\s*ETB\\s*' + W_N, 'i')));
        out.ref = ((msg.match(/\b(?:Id|Ref|Txn(?:\s*id)?)\s*[:#]?\s*([A-Z0-9]{8,14})/i) || [])[1] || '').toUpperCase() || null;
        out.provider = wallet === 'coopay' ? 'COOPay' : 'KAAFI';
        const p = dir === 'out' ? msg.match(/\bto\s+(.+?)\s*\(([0-9*+]{6,16})\)/i) : msg.match(/\bfrom\s+(.+?)\s*\(([0-9*+]{6,16})\)/i);
        if (p) { party = p[1]; acct = p[2]; }
    } else {   // mpesa: Amharic + English
        const balRe = new RegExp('(?:ቀሪ\\s*[ሒሂ]ሳብ|balance\\s*(?:is)?)\\s*' + W_AMT, 'i');
        const feeRe = new RegExp('(?:ክፍያ|(?:service\\s*|transaction\\s*)?(?:fee|charges?))\\s*(?:is|:)?\\s*' + W_AMT, 'i');
        out.balance = wNumAny(core.match(balRe));
        out.fee = wNumAny(core.match(feeRe));
        const noFees = core.replace(balRe, ' ').replace(feeRe, ' ');
        out.amount = wNumAny(noFees.match(new RegExp(W_AMT, 'i'))) || 0;
        out.ref = ((msg.match(/(?:መለያ\s*ቁጥር|receipt\/|transaction\s*(?:id|no\.?|number)|\bref(?:erence)?(?:\s*no)?)\s*(?:is)?\s*[:#]?\s*(?=[A-Z0-9]*\d)([A-Z0-9]{8,14})/i) || [])[1] || '').toUpperCase() || null;
        const ph = '(?:[\\s-]+([0-9*+]{6,16}))?';
        const p = dir === 'out'
            ? (core.match(new RegExp('ብር\\s*ለ\\s*(.+?)' + ph + '\\s+በ')) || core.match(new RegExp('\\bto\\s+(.+?)' + ph + '\\s*(?:\\bon\\b|\\bat\\b|\\.|,)', 'i')) || core.match(/ለ\s*([^።፣\d][^።፣]*?)\s+በ/))
            : (core.match(new RegExp('ከ\\s*(.+?)' + ph + '\\s+(?:በ|ላይ|ተቀብ)')) || core.match(new RegExp('\\bfrom\\s+(.+?)' + ph + '\\s*(?:\\bon\\b|\\bat\\b|\\.|,)', 'i')));
        if (p) {
            party = p[1].replace(/\s+\d[\d,.]*\s*ብር\s*$/, '').trim(); acct = p[2] || null;
            const tl = party.match(/\s+([0-9*+]{6,16})$/);
            if (!acct && tl) { acct = tl[1]; party = party.slice(0, tl.index).trim(); }
        }
    }
    fillWalletGeneric(out, msg, core);
    const sp = splitWalletPhone(party, acct);
    out.party = (sp.name || out.label + ' Client').slice(0, 100);
    out.account = sp.account;
    if (!dir) {
        if (out.amount && out.ref) return { ...out, unknownDir: true, category: 'Unknown' };   // language unknown: webhook decides by balance delta
        return { ...out, ignore: 'Not a payment SMS' };
    }
    out.isIncoming = dir === 'in'; out.isOutgoing = dir === 'out';
    out.category = detectWalletCategory(sp.name ? core.replace(sp.name, ' ') : core, out.isIncoming);
    return out;
}
function refFrom(text) {
    text = String(text || '').trim();
    if (!text) return null;
    if (text.length > 30) { const p = parseWalletSms(text); if (p && p.ref) return p.ref; }
    const r = text.match(/receipt\/([A-Z0-9]{8,14})\b/i);
    if (r) return r[1].toUpperCase();
    return /^[A-Za-z0-9]{8,14}$/.test(text) ? text.toUpperCase() : null;
}

// ================= CACHES =================
let agentCache = { list: null, at: 0 };
async function getAgents() {
    if (agentCache.list && Date.now() - agentCache.at < 120000) return agentCache.list;
    const r = await pool.query('SELECT id, name, token, match_text, active FROM agents ORDER BY id');
    agentCache = { list: r.rows, at: Date.now() };
    return agentCache.list;
}
const dropAgentCache = () => { agentCache = { list: null, at: 0 }; };
async function findAgentByToken(tk) { return tk ? (await getAgents()).find((a) => a.active && a.token === tk) || null : null; }
async function findAgentByMsg(msg) { return (await getAgents()).find((a) => a.active && a.match_text && msg.includes(a.match_text)) || null; }
async function nameMap() {
    const l = await getAgents().catch(() => []);
    return (id) => (!id ? 'Owner' : ((l.find((a) => a.id === id) || {}).name || 'Agent ' + id));
}

const recentCache = new Map();
const dropRecent = () => recentCache.clear();

const ftHit = new Map(), ftMiss = new Map();
function trimMap(m, max) { while (m.size > max) m.delete(m.keys().next().value); }

// ================= WAITERS: verify waits for a late SMS without polling the DB =================
const waiters = new Map();
let waiting = 0;
function waitFor(keys, ms) {
    keys = keys.filter(Boolean);
    if (!keys.length || waiting >= 200) return Promise.resolve(false);
    return new Promise((resolve) => {
        waiting++;
        const w = { done: false };
        w.finish = (v) => {
            if (w.done) return;
            w.done = true; waiting--; clearTimeout(w.t);
            keys.forEach((k) => { const s = waiters.get(k); if (s) { s.delete(w); if (!s.size) waiters.delete(k); } });
            resolve(v);
        };
        w.t = setTimeout(() => w.finish(false), ms);
        keys.forEach((k) => { if (!waiters.has(k)) waiters.set(k, new Set()); waiters.get(k).add(w); });
    });
}
function notify(keys) {
    keys.filter(Boolean).forEach((k) => { const s = waiters.get(k); if (s) [...s].forEach((w) => w.finish(true)); });
}

// ================= SCHEMA (automatic, safe to re-run) =================
let walletSchemaReady = null;
function ensureWalletSchema() {
    return walletSchemaReady || (walletSchemaReady = (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS ${WT} (
            id SERIAL PRIMARY KEY, wallet TEXT NOT NULL, provider TEXT, tx_type TEXT NOT NULL, sender_name TEXT, party_account TEXT,
            amount NUMERIC(14,2) NOT NULL, fee NUMERIC(14,2), ref_no TEXT NOT NULL, raw_sms TEXT, status TEXT NOT NULL DEFAULT 'Unused',
            category TEXT, balance NUMERIC, agent_id INTEGER, claimed_by TEXT, claimed_txn_id TEXT, claimed_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (wallet, ref_no))`);
        await pool.query(`UPDATE ${WT} SET wallet = CASE WHEN provider='COOPay' THEN 'coopay' ELSE 'kaafi' END WHERE wallet='ebirr'`).catch(() => {});
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_wt_locked ON ${WT} (amount) WHERE status = 'Sent_Locked'`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_wt_ref ON ${WT} (ref_no)`);
        await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_wt_wid ON ${WT} (claimed_txn_id) WHERE status = 'Payout_Verified'`);
    })().catch((e) => { walletSchemaReady = null; throw e; }));
}

async function ensureSchema() {
    await pool.query(`CREATE TABLE IF NOT EXISTS agents (
        id SERIAL PRIMARY KEY, name TEXT NOT NULL, token TEXT UNIQUE NOT NULL, match_text TEXT,
        active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS cbe_transactions (
        id SERIAL PRIMARY KEY, tx_type TEXT NOT NULL, sender_name TEXT, amount NUMERIC(14,2) NOT NULL,
        ref_no TEXT UNIQUE, raw_sms TEXT, status TEXT NOT NULL DEFAULT 'Unused', category TEXT, balance NUMERIC,
        v2_code TEXT UNIQUE, resolve_attempts INTEGER NOT NULL DEFAULT 0, agent_id INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await pool.query(`CREATE TABLE IF NOT EXISTS telebirr_transactions (
        id SERIAL PRIMARY KEY, tx_type TEXT NOT NULL, sender_name TEXT, amount NUMERIC(14,2) NOT NULL,
        ref_no TEXT NOT NULL UNIQUE, raw_sms TEXT, status TEXT NOT NULL DEFAULT 'Unused', category TEXT, balance NUMERIC,
        agent_id INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    const common = ['agent_id INTEGER', 'recipient_account TEXT', 'claimed_by TEXT', 'claimed_txn_id TEXT',
        'claimed_at TIMESTAMPTZ', 'category TEXT', 'balance NUMERIC', 'created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()'];
    for (const [, t] of BANKS) for (const c of common) await pool.query(`ALTER TABLE ${t} ADD COLUMN IF NOT EXISTS ${c}`);
    await pool.query('ALTER TABLE cbe_transactions ADD COLUMN IF NOT EXISTS v2_code TEXT');
    await pool.query('ALTER TABLE cbe_transactions ADD COLUMN IF NOT EXISTS resolve_attempts INTEGER NOT NULL DEFAULT 0');
    await pool.query(`DO $$ DECLARE r record; BEGIN
        FOR r IN SELECT conname, conrelid::regclass AS t FROM pg_constraint
                 WHERE contype='c' AND conrelid IN ('cbe_transactions'::regclass,'telebirr_transactions'::regclass)
                 AND pg_get_constraintdef(oid) ILIKE '%status%'
        LOOP EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', r.t, r.conname); END LOOP; END $$;`);
    await pool.query(`CREATE TABLE IF NOT EXISTS agent_daily_audit (
        audit_date DATE NOT NULL, agent_id INTEGER NOT NULL DEFAULT 0, bank TEXT NOT NULL,
        total_in NUMERIC(14,2) NOT NULL DEFAULT 0, total_out NUMERIC(14,2) NOT NULL DEFAULT 0,
        atm_out NUMERIC(14,2) NOT NULL DEFAULT 0, airtime_bill_out NUMERIC(14,2) NOT NULL DEFAULT 0,
        tx_count INTEGER NOT NULL DEFAULT 0, last_balance NUMERIC(14,2),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (audit_date, agent_id, bank))`);
    const idx = [
        'CREATE INDEX IF NOT EXISTS idx_cbe_v2 ON cbe_transactions (v2_code)',
        `CREATE INDEX IF NOT EXISTS idx_cbe_pending ON cbe_transactions (created_at, amount) WHERE ref_no IS NULL`,
        `CREATE INDEX IF NOT EXISTS idx_cbe_locked ON cbe_transactions (amount) WHERE status = 'Sent_Locked'`,
        `CREATE INDEX IF NOT EXISTS idx_tb_locked ON telebirr_transactions (amount) WHERE status = 'Sent_Locked'`,
        `CREATE UNIQUE INDEX IF NOT EXISTS uq_cbe_wid ON cbe_transactions (claimed_txn_id) WHERE status = 'Payout_Verified'`,
        `CREATE UNIQUE INDEX IF NOT EXISTS uq_tb_wid ON telebirr_transactions (claimed_txn_id) WHERE status = 'Payout_Verified'`
    ];
    for (const sql of idx) await pool.query(sql).catch((e) => console.error('index skipped:', e.message));
    const v = await pool.query("SELECT to_regclass('agent_deposits') AS r");
    if (!v.rows[0].r) {
        await pool.query(`CREATE VIEW agent_deposits AS
            SELECT 'CBE'::text AS bank, id AS tx_id, amount, ref_no, sender_name, balance, status, created_at, agent_id
              FROM cbe_transactions WHERE tx_type='Received' AND agent_id IS NOT NULL
            UNION ALL
            SELECT 'Telebirr'::text, id, amount, ref_no, sender_name, balance, status, created_at, agent_id
              FROM telebirr_transactions WHERE tx_type='Received' AND agent_id IS NOT NULL`)
            .catch((e) => console.error('view skipped:', e.message));
    }
    await ensureWalletSchema();
    console.log('schema ready (CBE, Telebirr, CBEBirr, eBirr-KAAFI, eBirr-COOPay, M-Pesa)');
}

// ================= RETENTION: daily rollup, then prune old rows =================
let lastPrune = 0;
async function runAuditAndPrune(days = RETENTION_DAYS) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const [bank, table] of BANKS) {
            const del = await client.query(
                `DELETE FROM ${table} WHERE created_at < NOW() - ($1 || ' days')::interval
                   AND status IN ('Used','Unused','Payout_Verified','Audit_Only')
                 RETURNING COALESCE(agent_id,0) AS agent_id, tx_type, category, amount, balance,
                           (created_at AT TIME ZONE 'Africa/Addis_Ababa')::date AS d`, [String(days)]);
            const b = new Map();
            for (const r of del.rows) {
                const k = r.d + '|' + r.agent_id;
                if (!b.has(k)) b.set(k, { d: r.d, a: r.agent_id, i: 0, o: 0, atm: 0, bill: 0, n: 0, bal: null });
                const x = b.get(k), amt = parseFloat(r.amount || 0);
                x.n++;
                if (r.tx_type === 'Received') x.i += amt;
                else { x.o += amt; if (r.category === 'ATM/Card') x.atm += amt; else if (['Airtime', 'Data', 'Bill'].includes(r.category)) x.bill += amt; }
                if (r.balance != null) x.bal = parseFloat(r.balance);
            }
            for (const x of b.values()) {
                await client.query(
                    `INSERT INTO agent_daily_audit (audit_date, agent_id, bank, total_in, total_out, atm_out, airtime_bill_out, tx_count, last_balance)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
                     ON CONFLICT (audit_date, agent_id, bank) DO UPDATE SET
                       total_in = agent_daily_audit.total_in + EXCLUDED.total_in, total_out = agent_daily_audit.total_out + EXCLUDED.total_out,
                       atm_out = agent_daily_audit.atm_out + EXCLUDED.atm_out, airtime_bill_out = agent_daily_audit.airtime_bill_out + EXCLUDED.airtime_bill_out,
                       tx_count = agent_daily_audit.tx_count + EXCLUDED.tx_count,
                       last_balance = COALESCE(EXCLUDED.last_balance, agent_daily_audit.last_balance), updated_at = NOW()`,
                    [x.d, x.a, bank, x.i, x.o, x.atm, x.bill, x.n, x.bal]);
            }
        }
        // Also prune old non-locked wallet rows
        await client.query(
            `DELETE FROM ${WT} WHERE created_at < NOW() - ($1 || ' days')::interval AND status <> 'Sent_Locked'`,
            [String(days)]
        ).catch(() => {});
        await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.error('prune error:', e.message); }
    finally { client.release(); }
}
function maybePrune() {
    if (Date.now() - lastPrune > 86400000) { lastPrune = Date.now(); setTimeout(() => runAuditAndPrune().catch(() => {}), 5000); }
}

// ================= CBE FT RESOLVER + OPTIONAL BRANCH PDF VERIFIER =================
function fetchHttpsBuffer(hostname, path, headers, port = 443, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
        const req = https.request({ hostname, port, path, method: 'GET', headers, rejectUnauthorized: false, timeout: timeoutMs }, (res) => {
            const chunks = [];
            let size = 0;
            res.on('data', (c) => { if (size < 450000) { chunks.push(c); size += c.length; } });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
        });
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.end();
    });
}
const CBE_H = {
    'X-App-ID': 'd1292e42-7400-49de-a2d3-9731caa4c819',
    'X-App-Version': '0a01980b-9859-1369-8198-59f403820000',
    'Origin': 'https://mbreciept.cbe.com.et',
    'Referer': 'https://mbreciept.cbe.com.et/',
    'Accept': 'application/json, */*',
    'User-Agent': 'Mozilla/5.0'
};
const CBE_API_HOST = 'mb.cbe.com.et';
function cbeTargets(code) {
    const raw = normV2(code), e = encodeURIComponent;
    const targets = [
        { name: 'api-v2', host: CBE_API_HOST, path: `/api/v1/transactions/public/transaction-detail/${e(raw)}`, headers: CBE_H }
    ];
    if (process.env.CBE_ALT_DETAIL_URL) {
        try {
            const u = new URL(process.env.CBE_ALT_DETAIL_URL.replace('{code}', e(raw)));
            targets.push({ name: 'alt', host: u.hostname, port: u.port ? parseInt(u.port, 10) : 443, path: u.pathname + u.search, headers: CBE_H });
        } catch (_) {}
    }
    return targets;
}
async function probeTarget(t) {
    try {
        const r = await fetchHttpsBuffer(t.host, t.path, t.headers, t.port || 443, 8000);
        const body = r.buf.toString('utf8');
        let ft = null, detail = null;
        if (r.status >= 200 && r.status < 300) {
            try {
                const j = JSON.parse(body);
                const cand = str(j.id || j.reference || j.transactionId || j.ft || '');
                const m = cand.match(/\b(FT[A-Z0-9]{8,15})\b/i) || body.match(/\b(FT[A-Z0-9]{8,15})\b/i);
                ft = m ? m[1].toUpperCase() : null;
            } catch (_) {
                const m = body.match(/\b(FT[A-Z0-9]{8,15})\b/i);
                ft = m ? m[1].toUpperCase() : null;
            }
        } else {
            try { const j = JSON.parse(body); detail = j.detail || j.title || j.message || null; } catch (_) {}
        }
        return { name: t.name, status: r.status, ft, detail, snippet: body.slice(0, 200).replace(/\s+/g, ' ') };
    } catch (e) { return { name: t.name, status: 0, ft: null, error: e.message }; }
}
async function resolveFtNumber(v2, force = false) {
    if (!v2) return null;
    v2 = normV2(v2);
    if (ftHit.has(v2)) return ftHit.get(v2);
    const miss = ftMiss.get(v2);
    if (!force && miss && Date.now() - miss < 15000) return null;
    const res = [];
    let hit = null;
    for (const t of cbeTargets(v2)) { const x = await probeTarget(t); res.push(x); if (x.ft) { hit = x; break; } }
    if (hit) { ftHit.set(v2, hit.ft); trimMap(ftHit, 500); ftMiss.delete(v2); return hit.ft; }
    console.error('FT resolve failed', v2, JSON.stringify(res.map((x) => [x.name, x.status, x.detail || x.error || ''])));
    ftMiss.set(v2, Date.now()); trimMap(ftMiss, 500);
    return null;
}

function getConfiguredSuffixes() {
    const raw = str(process.env.CBE_ACCOUNT_SUFFIXES || process.env.CBE_ACCOUNTS || '');
    if (!raw) return [];
    return raw.split(/[\s,;]+/).map((s) => s.replace(/\D/g, '')).filter((s) => s.length >= 8).map((s) => s.slice(-8));
}
function extractPdfText(buf) {
    if (!buf || buf.length < 20 || !buf.slice(0, 8).toString('latin1').startsWith('%PDF')) return '';
    const raw = buf.toString('latin1');
    const parts = [raw];
    const re = /stream\r?\n([\s\S]*?)endstream/g;
    let m;
    while ((m = re.exec(raw)) !== null) {
        try {
            const inflated = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
            parts.push(inflated);
        } catch (_) {}
    }
    return parts.join(' ').replace(/[()\\]/g, ' ').replace(/\s+/g, ' ');
}
async function verifyFtViaBranchPdf(ft, expectedAmount, rawSms, isIncoming, expectedParty) {
    const suffixes = getConfiguredSuffixes();
    if (!suffixes.length || !/^FT[A-Z0-9]{8,15}$/i.test(ft)) return null;
    const ownLast4 = extractOwnAccountLast4(rawSms, isIncoming);
    const matches = ownLast4 ? suffixes.filter((s) => s.endsWith(ownLast4)) : suffixes;
    const toTry = matches.length ? matches : suffixes.slice(0, 3);
    for (const s8 of toTry) {
        try {
            const r = await fetchHttpsBuffer('apps.cbe.com.et', `/?id=${encodeURIComponent(ft + s8)}`, { 'Accept': 'application/pdf,*/*', 'User-Agent': 'Mozilla/5.0' }, 100, 7000);
            if (r.status !== 200) continue;
            const txt = extractPdfText(r.buf);
            if (!txt) continue;
            const amtFixed = Number(expectedAmount).toFixed(2);
            const amtComma = Number(expectedAmount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            const amtWhole = String(Math.round(expectedAmount));
            const hasAmt = txt.includes(amtFixed) || txt.includes(amtComma) || txt.includes(amtWhole + ' ETB') || txt.includes('ETB ' + amtWhole);
            if (!hasAmt) continue;
            if (expectedParty) {
                const pt = nameTokens(expectedParty);
                if (pt.length && txt.toLowerCase().includes(pt[0])) return { verified: true, score: 1 };
            }
            return { verified: true, score: 0.9 };
        } catch (_) {}
    }
    return null;
}

async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let idx = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (idx < items.length) {
            const i = idx++;
            out[i] = await fn(items[i], i);
        }
    });
    await Promise.all(workers);
    return out;
}

async function settleFt(id, ft, v2) {
    try {
        await pool.query('UPDATE cbe_transactions SET ref_no=$1 WHERE id=$2 AND ref_no IS NULL', [ft, id]);
        dropRecent(); notify([ft, v2]);
        return 'Resolved';
    } catch (e) {
        if (e.code === '23505') { await pool.query('DELETE FROM cbe_transactions WHERE id=$1 AND ref_no IS NULL', [id]); dropRecent(); notify([ft, v2]); return 'Duplicate'; }
        throw e;
    }
}
let resolverBusy = false, resolverTimer = null, resolveDelay = 15000;
async function resolvePending() {
    if (resolverBusy) return { more: true, delay: resolveDelay };
    resolverBusy = true;
    try {
        const { rows } = await pool.query(
            `SELECT id, v2_code, resolve_attempts FROM cbe_transactions
             WHERE ref_no IS NULL AND v2_code IS NOT NULL AND resolve_attempts < 120
               AND created_at > NOW() - INTERVAL '7 days'
               AND COALESCE(category,'Transfer') NOT IN ('ATM/Card','Airtime','Data','Bill')
             ORDER BY (resolve_attempts < 5) DESC, resolve_attempts ASC, id DESC LIMIT 12`);
        if (!rows.length) return { more: false, delay: 15000 };
        const failed = [];
        await mapLimit(rows, 4, async (r) => {
            const ft = await resolveFtNumber(r.v2_code, true);
            if (ft) await settleFt(r.id, ft, r.v2_code); else failed.push(r.id);
        });
        if (failed.length) await pool.query('UPDATE cbe_transactions SET resolve_attempts = resolve_attempts+1 WHERE id = ANY($1::int[])', [failed]);
        const minAtt = Math.min(...rows.map((r) => r.resolve_attempts || 0));
        const maxBackoff = minAtt >= 12 ? 1800000 : 300000;
        return { more: failed.length > 0 || rows.length === 12, delay: maxBackoff };
    } catch (e) { console.error('resolver:', e.message); return { more: true, delay: 300000 }; }
    finally { resolverBusy = false; }
}
function scheduleResolve(ms) {
    const fresh = ms !== undefined;
    if (resolverTimer) { if (!fresh) return; clearTimeout(resolverTimer); }
    if (fresh) resolveDelay = 15000;
    resolverTimer = setTimeout(async () => {
        resolverTimer = null;
        const r = await resolvePending();
        if (r && r.more) {
            resolveDelay = Math.min(resolveDelay * 2, r.delay || 300000);
            scheduleResolve();
        }
    }, fresh ? ms : resolveDelay);
}

// ================= AUTH =================
const tokenOf = (req) => String(req.query.token || bodyOf(req).token || req.get('x-verify-token') || '');
const isOwnerToken = (t) => !!t && (t === SECRET_TOKEN || (!!VERIFY_TOKEN && t === VERIFY_TOKEN));
function authAdmin(req, res) {
    const t = tokenOf(req);
    if (!t || t !== SECRET_TOKEN) { res.status(401).json({ status: 'Unauthorized' }); return false; }
    return true;
}
function authVerify(req, res) {
    if (isOwnerToken(tokenOf(req))) return true;
    res.status(401).json({ status: 'Unauthorized' });
    return false;
}
async function roleOf(req) {
    const t = tokenOf(req);
    if (isOwnerToken(t)) return { isOwner: true, agentId: null, name: 'Owner' };
    const a = await findAgentByToken(t);
    return a ? { isOwner: false, agentId: a.id, name: a.name } : null;
}

// ================= WALLET HELPERS (merged directly — no separate wallets.js required) =================
const walletNameScore = (reqName, cand) => {
    let s = scoreName(reqName, cand);
    if (String(cand || '').trim().split(/\s+/).length >= 2) s = Math.max(s, scoreName(cand, reqName) * 0.95);
    return s;
};
const wTail = (s) => (String(s || '').match(/(\d+)\s*$/) || [, ''])[1];
const wAcctMatch = (a, b) => { const x = wTail(a), y = wTail(b), n = Math.min(x.length, y.length, 4); return n >= 3 && x.slice(-n) === y.slice(-n); };
const wWrap = (fn) => async (req, res, next) => {
    try { await fn(req, res, next); }
    catch (e) { console.error('wallets:', e.message); if (!res.headersSent) res.status(500).json({ status: 'Database_Error' }); }
};
const isCbeRefLike = (ref, text) => /^FT[A-Z0-9]{8,15}$/i.test(ref || '') || /\bv2-[A-Za-z0-9_-]{6,}/i.test(text || '');
const W_NON_SQL = "('Airtime','Data','Bill')";

// ================= 1. SMS WEBHOOK (GET or POST) =================
// Wallet SMS interceptor (CBEBirr, eBirr-KAAFI, eBirr-COOPay, M-Pesa); CBE/Telebirr fall through
const handleWalletWebhook = wWrap(async (req, res, next) => {
    const q = { ...req.query, ...bodyOf(req) };
    const message = q.message || q.raw_sms;
    if (!message) return next();
    const p = parseWalletSms(message, q.sender);
    if (!p) return next();
    const token = str(q.token);
    let agent = null;
    if (!isOwnerToken(token)) {
        agent = await findAgentByToken(token);
        if (!agent) return res.status(401).json({ status: 'Unauthorized' });
    }
    if (p.ignore) return res.json({ status: 'Ignored', reason: p.ignore, bank: p.label });
    if (!p.ref) return res.json({ status: 'Ignored', reason: 'Missing Ref', bank: p.label });
    if (!p.amount) return res.json({ status: 'Ignored', reason: 'Missing Amount', bank: p.label });
    await ensureWalletSchema();
    if (p.unknownDir) {   // unknown language: decide direction from the wallet's balance change
        const lb = (await pool.query(`SELECT balance FROM ${WT} WHERE wallet=$1 AND balance IS NOT NULL ORDER BY id DESC LIMIT 1`, [p.wallet])).rows[0];
        if (lb && p.balance !== null) {
            const diff = p.balance - parseFloat(lb.balance);
            if (Math.abs(diff - p.amount) < 0.02) { p.isIncoming = true; p.unknownDir = false; p.category = 'Received'; }
            else if (diff < 0 && -diff >= p.amount - 0.02) { p.isOutgoing = true; p.unknownDir = false; p.category = 'Transfer'; }
        }
    }
    if (!agent && p.isIncoming) agent = await findAgentByMsg(p.msg).catch(() => null);
    const eligible = !W_NON_HB.includes(p.category) && !p.unknownDir;
    const txType = p.unknownDir ? 'Unknown' : p.isIncoming ? 'Received' : 'Transferred';
    const status = !eligible ? 'Audit_Only' : p.isIncoming ? 'Unused' : 'Sent_Locked';
    const r = await pool.query(
        `INSERT INTO ${WT} (wallet, provider, tx_type, sender_name, party_account, amount, fee, ref_no, raw_sms, status, category, balance, agent_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id`,
        [p.wallet, p.provider, txType, p.party, p.account, p.amount, p.fee, p.ref, p.msg, status, p.category, p.balance, agent ? agent.id : null]);
    const base = { bank: p.label, provider: p.provider, type: txType, category: p.category, amount: p.amount, fee: p.fee, balance: p.balance,
        party: p.party, party_account: p.account, agent: agent ? agent.name : 'Owner' };
    if (!r.rows.length) return res.json({ status: 'Duplicate', ref: p.ref, ...base });
    dropRecent(); maybePrune();
    notify([p.ref]);
    return res.json({ status: 'Saved', ref: p.ref, ...base });
});

// Main CBE & Telebirr webhook handler
async function handleWebhook(req, res) {
    const q = { ...req.query, ...bodyOf(req) };
    const token = str(q.token);
    let agent = null;
    if (!isOwnerToken(token)) {
        try { agent = await findAgentByToken(token); }
        catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
        if (!agent) return res.status(401).json({ status: 'Unauthorized' });
    }
    const message = q.message || q.raw_sms;
    if (!message) return res.status(400).json({ status: 'Error', message: 'No SMS provided' });

    const c = classify(message, q.sender);
    if (!c.isIncoming && !c.isOutgoing) return res.json({ status: 'Ignored', reason: 'Not a payment SMS' });
    if (!agent && c.isIncoming) { try { agent = await findAgentByMsg(c.msg); } catch (_) {} }
    const agentId = agent ? agent.id : null, agentLabel = agent ? agent.name : 'Owner';

    const amount = extractAmount(c.msg), balance = extractBalance(c.msg);
    const party = extractParty(c.msg, c.isIncoming, c.bank);
    const recipient = c.isOutgoing ? extractRecipientAccount(c.msg, c.isCbe) : null;
    const category = detectCategory(c.msg, c.isIncoming);
    const eligible = !NON_HB.includes(category);

    let ref = null, v2 = null;
    if (c.isCbe) {
        ref = extractDirectFt(c.msg);
        v2 = extractV2Code(c.msg);
        if (!ref && !v2) ref = 'CBE-' + crypto.createHash('sha1').update(c.msg).digest('hex').slice(0, 12).toUpperCase();
    } else {
        ref = extractTelebirrRef(c.msg);
        if (!ref) return res.json({ status: 'Ignored', reason: 'Missing Ref' });
    }
    if (!amount) return res.json({ status: 'Ignored', reason: 'Missing Amount' });

    const txType = c.isIncoming ? 'Received' : 'Transferred';
    const status = !eligible ? 'Audit_Only' : (c.isIncoming ? 'Unused' : 'Sent_Locked');
    try {
        const r = c.isCbe
            ? await pool.query(
                `INSERT INTO cbe_transactions (tx_type, sender_name, amount, ref_no, raw_sms, status, category, balance, v2_code, agent_id, recipient_account)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING id`,
                [txType, party, amount, ref, c.msg, status, category, balance, v2, agentId, recipient])
            : await pool.query(
                `INSERT INTO telebirr_transactions (tx_type, sender_name, amount, ref_no, raw_sms, status, category, balance, agent_id, recipient_account)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT DO NOTHING RETURNING id`,
                [txType, party, amount, ref, c.msg, status, category, balance, agentId, recipient]);
        const base = { bank: c.bank, type: txType, category, amount, balance, party, recipient_account: recipient, agent: agentLabel };
        if (!r.rows.length) return res.json({ status: 'Duplicate', ref: ref || v2, ...base });
        dropRecent(); maybePrune();
        notify([ref, v2]);
        if (c.isCbe && !ref && eligible) { scheduleResolve(2000); return res.json({ status: 'Saved', ref: null, resolving: true, v2, ...base }); }
        return res.json({ status: 'Saved', ref, ...base });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
}
app.get('/webhook/sms', handleWalletWebhook, handleWebhook);
app.post('/webhook/sms', handleWalletWebhook, handleWebhook);

// ================= 2. DEPOSIT VERIFY =================
async function claimDeposit(table, col, val, amount, by, txn) {
    const r = await pool.query(
        `UPDATE ${table} SET status='Used', claimed_by=$3, claimed_txn_id=$4, claimed_at=NOW()
         WHERE ${col}=$1 AND tx_type='Received' AND status='Unused' AND ref_no IS NOT NULL
           AND COALESCE(category,'Received') NOT IN ('ATM/Card','Airtime','Data','Bill') AND ABS(amount-$2) < 0.01
         RETURNING amount, ref_no, sender_name, agent_id`, [val, amount, by, txn]);
    return r.rows[0] || null;
}

const pendingFtCandidates = async (amount, startIso, endIso, txType = 'Received', status = 'Unused') => (await pool.query(
    `SELECT id, v2_code, sender_name, raw_sms, amount, created_at FROM cbe_transactions
     WHERE ref_no IS NULL AND tx_type=$1 AND status=$2
       AND ABS(amount-$3) < 0.01 AND COALESCE(category,$1) NOT IN ('ATM/Card','Airtime','Data','Bill')
       AND created_at >= $4::timestamptz AND created_at <= $5::timestamptz
     ORDER BY id DESC LIMIT 12`, [txType, status, amount, startIso, endIso])).rows;

async function resolveAndBindPendingFt(ft, expected, txType, status, payerName) {
    const ftInfo = parseFtDateInfo(ft);
    const wideStart = ftInfo ? ftInfo.wideStart : new Date(Date.now() - AMOUNT_MATCH_HOURS * 3600000).toISOString();
    const wideEnd = ftInfo ? ftInfo.wideEnd : new Date().toISOString();

    const rows = await pendingFtCandidates(expected, wideStart, wideEnd, txType, status);
    if (!rows.length) return { resolved: false, reason: 'none' };

    // 1. Live CBE probe for every matching unresolved v2 row
    await mapLimit(rows, 4, async (r) => {
        if (!r.v2_code) return;
        const got = await resolveFtNumber(r.v2_code, true);
        if (got) await settleFt(r.id, got, r.v2_code).catch(() => {});
    });

    const exact = await pool.query(`SELECT id FROM cbe_transactions WHERE ref_no=$1 LIMIT 1`, [ft]);
    if (exact.rows.length) return { resolved: true };

    const remaining = await pendingFtCandidates(expected, wideStart, wideEnd, txType, status);
    if (!remaining.length) return { resolved: false, reason: 'none' };

    // 2. Branch PDF receipt verification (if CBE_ACCOUNT_SUFFIXES is set)
    if (getConfiguredSuffixes().length) {
        let bestRow = null;
        for (const r of remaining) {
            const pdfCheck = await verifyFtViaBranchPdf(ft, expected, r.raw_sms, txType === 'Received', r.sender_name);
            if (pdfCheck && pdfCheck.verified) {
                bestRow = r;
                if (pdfCheck.score >= 1) break;
            }
        }
        if (bestRow) {
            try { await pool.query('UPDATE cbe_transactions SET ref_no=$1 WHERE id=$2 AND ref_no IS NULL', [ft, bestRow.id]); dropRecent(); return { resolved: true, method: 'pdf' }; }
            catch (e) { if (e.code === '23505') return { resolved: true }; throw e; }
        }
    }

    // 3. Smart FT-date + unique-amount fallback when CBE receipt API returns HTTP 500
    if (!ALLOW_AMOUNT_MATCH) return { resolved: false, reason: 'amount_match_off', pendingCount: remaining.length };
    if (!ftInfo) {
        const narrow = remaining.filter((r) => Date.now() - new Date(r.created_at).getTime() <= 3600000);
        if (narrow.length !== 1) return { resolved: false, reason: narrow.length > 1 ? 'ambiguous' : 'none', pendingCount: narrow.length };
        try { await pool.query('UPDATE cbe_transactions SET ref_no=$1 WHERE id=$2 AND ref_no IS NULL', [ft, narrow[0].id]); dropRecent(); return { resolved: true, method: 'amount_narrow' }; }
        catch (e) { if (e.code === '23505') return { resolved: true }; throw e; }
    }

    const cutoffMs = Date.now() - AMOUNT_MATCH_HOURS * 3600000;
    const recent = remaining.filter((r) => new Date(r.created_at).getTime() >= cutoffMs);
    if (!recent.length) return { resolved: false, reason: 'expired', pendingCount: remaining.length };

    const coreMs0 = new Date(ftInfo.coreStart).getTime(), coreMs1 = new Date(ftInfo.coreEnd).getTime();
    const core = recent.filter((r) => { const t = new Date(r.created_at).getTime(); return t >= coreMs0 && t <= coreMs1; });
    let poolCands = core.length ? core : recent;

    if (payerName && poolCands.length > 1) {
        const named = poolCands.filter((r) => scoreName(payerName, r.sender_name) >= MIN_SCORE);
        if (named.length === 1) poolCands = named;
    }

    if (poolCands.length !== 1) {
        return { resolved: false, reason: poolCands.length > 1 ? 'ambiguous' : 'none', pendingCount: poolCands.length };
    }

    try {
        await pool.query('UPDATE cbe_transactions SET ref_no=$1 WHERE id=$2 AND ref_no IS NULL', [ft, poolCands[0].id]);
        dropRecent();
        return { resolved: true, method: 'ft_date_amount' };
    } catch (e) {
        if (e.code === '23505') return { resolved: true };
        throw e;
    }
}

async function claimPendingByFt(ft, expected, by, txn, payerName) {
    const res = await resolveAndBindPendingFt(ft, expected, 'Received', 'Unused', payerName);
    if (!res.resolved) return null;
    return claimDeposit('cbe_transactions', 'ref_no', ft, expected, by, txn);
}

async function whyNot(table, col, val, bank, expected) {
    const r = await pool.query(`SELECT tx_type, ref_no, status, amount, category FROM ${table} WHERE ${col}=$1 LIMIT 1`, [val]);
    if (!r.rows.length) {
        if (bank === 'CBE' && col === 'ref_no' && /^FT[A-Z0-9]{8,15}$/i.test(val)) {
            const ftInfo = parseFtDateInfo(val);
            const ws = ftInfo ? ftInfo.wideStart : new Date(Date.now() - AMOUNT_MATCH_HOURS * 3600000).toISOString();
            const we = ftInfo ? ftInfo.wideEnd : new Date().toISOString();
            const pend = await pendingFtCandidates(expected, ws, we, 'Received', 'Unused');
            if (pend.length) return { status: 'Resolving', bank, pending_count: pend.length };
        }
        return { status: 'Pending', bank };
    }
    const x = r.rows[0];
    if (NON_HB.includes(x.category) || x.tx_type !== 'Received') return { status: 'Invalid_Transaction_Type', bank };
    if (!x.ref_no) return { status: 'Resolving', bank };
    if (x.status !== 'Unused') return { status: 'AlreadyUsed', bank };
    return { status: 'InvalidAmount', expected, actual: parseFloat(x.amount), bank };
}
async function tryDeposit(inp, expected, by, txn, payerName) {
    const isTb = inp.type === 'tb';
    const table = isTb ? 'telebirr_transactions' : 'cbe_transactions', bank = isTb ? 'Telebirr' : 'CBE';
    let col = inp.type === 'v2' ? 'v2_code' : 'ref_no', val = inp.value;
    let tx = await claimDeposit(table, col, val, expected, by, txn);
    if (tx) return { tx, bank };
    if (inp.type === 'v2') {
        const r = await pool.query('SELECT id, ref_no FROM cbe_transactions WHERE v2_code=$1 LIMIT 1', [val]);
        if (!r.rows.length || !r.rows[0].ref_no) {
            const ft = await resolveFtNumber(val, true);
            if (ft) {
                if (r.rows.length) await settleFt(r.rows[0].id, ft, val).catch(() => {});
                col = 'ref_no'; val = ft;
                tx = await claimDeposit(table, col, val, expected, by, txn);
                if (tx) return { tx, bank };
            }
        }
    }
    if (inp.type === 'ft') {
        const t2 = await claimPendingByFt(inp.value, expected, by, txn, payerName);
        if (t2) return { tx: t2, bank };
    }
    return { why: await whyNot(table, col, val, bank, expected), keys: [inp.value, val] };
}

// Wallet deposit verify interceptor
const handleWalletVerify = wWrap(async (req, res, next) => {
    if (isMainBank(req.query.wallet) || isMainBank(req.query.bank)) return next();
    if (!authVerify(req, res)) return;
    const text = str(req.query.sms || req.query.text || req.query.ref);
    const ref = refFrom(text);
    if (!ref) return next();
    const parsed = text.length > 30 ? parseWalletSms(text) : null;
    const wf = walletList(req.query.wallet || req.query.bank) || (parsed ? [parsed.wallet] : null);
    if (!wf && isCbeRefLike(ref, text)) return next();   // skip wallet table for obvious CBE FT/v2 codes
    let expected = parseFloat(req.query.amount);
    if (isNaN(expected) && parsed && parsed.amount) expected = parsed.amount;
    if (isNaN(expected) || expected <= 0) return next();
    await ensureWalletSchema();
    const find = async () => (await pool.query(
        `SELECT * FROM ${WT} WHERE ref_no=$1 ${wf ? 'AND wallet = ANY($2::text[])' : ''} ORDER BY id DESC LIMIT 1`,
        wf ? [ref, wf] : [ref]
    )).rows[0];
    let row = await find();
    if (!row && wf) {
        const w = req.query.wait !== undefined ? clamp(parseInt(req.query.wait) || 0, 0, 20) : VERIFY_WAIT;
        if (await waitFor([ref], w * 1000)) row = await find();
    }
    if (!row) return wf ? res.json({ status: 'Pending', bank: walletLabelOf(wf) }) : next();
    const by = str(req.query.username || req.query.claimed_by).slice(0, 100) || null;
    const txn = str(req.query.txn_id || req.query.claimed_txn_id).slice(0, 100) || null;
    const bank = WALLETS[row.wallet];
    const u = await pool.query(
        `UPDATE ${WT} SET status='Used', claimed_by=$3, claimed_txn_id=$4, claimed_at=NOW()
         WHERE id=$1 AND tx_type='Received' AND status='Unused' AND COALESCE(category,'Received') NOT IN ${W_NON_SQL} AND ABS(amount-$2) < 0.01
         RETURNING amount, ref_no, sender_name, agent_id`, [row.id, expected, by, txn]);
    if (u.rows.length) {
        dropRecent();
        const x = u.rows[0], nm = await nameMap();
        return res.json({ status: 'Verified', bank, wallet: row.wallet, amount: parseFloat(x.amount), ref_no: x.ref_no, from_to: x.sender_name,
            agent: nm(x.agent_id), agent_id: x.agent_id || null, claimed_by: by });
    }
    if (row.tx_type !== 'Received' || W_NON_HB.includes(row.category)) return res.json({ status: 'Invalid_Transaction_Type', bank });
    if (row.status !== 'Unused') return res.json({ status: 'AlreadyUsed', bank });
    return res.json({ status: 'InvalidAmount', expected, actual: parseFloat(row.amount), bank });
});

app.get('/api/verify', handleWalletVerify, async (req, res) => {
    if (!authVerify(req, res)) return;
    const inp = parseVerifyInput(req.query.ref, req.query.sms || req.query.text);
    if (!inp) return res.json({ status: 'Missing_Ref' });
    let expected = parseFloat(req.query.amount);
    if (isNaN(expected) && inp.amount) expected = inp.amount;
    if (isNaN(expected) || expected <= 0) return res.json({ status: 'Missing_Amount' });
    const by = str(req.query.username || req.query.claimed_by).slice(0, 100) || null;
    const txn = str(req.query.txn_id || req.query.claimed_txn_id).slice(0, 100) || null;
    const payerName = str(req.query.name || req.query.sender || req.query.payer).slice(0, 100) || null;
    const wait = req.query.wait !== undefined ? clamp(parseInt(req.query.wait) || 0, 0, 20) : VERIFY_WAIT;
    const key = [inp.type, inp.value, expected, by || '', txn || '', payerName || ''].join(':');
    try {
        let p = inflight.get(key);
        if (!p) {
            p = (async () => {
                let r = await tryDeposit(inp, expected, by, txn, payerName);
                if (r.why && (r.why.status === 'Pending' || r.why.status === 'Resolving') && wait > 0) {
                    if (await waitFor(r.keys, wait * 1000)) r = await tryDeposit(inp, expected, by, txn, payerName);
                }
                if (!r.tx) return r.why;
                dropRecent();
                const nm = await nameMap();
                return { status: 'Verified', bank: r.bank, amount: parseFloat(r.tx.amount), ref_no: r.tx.ref_no,
                    from_to: r.tx.sender_name, agent: nm(r.tx.agent_id), agent_id: r.tx.agent_id || null, claimed_by: by };
            })();
            inflight.set(key, p);
            p.finally(() => inflight.delete(key)).catch(() => {});
        }
        return res.json(await p);
    } catch (e) { console.error(e); return res.status(500).json({ status: 'System_Busy' }); }
});

// ================= 3. WITHDRAWAL VERIFY (ref, or name/account + amount) =================
const MIN_SCORE = 0.75;
async function lockPayout(table, id, wid, by) {
    try {
        const r = await pool.query(
            `UPDATE ${table} SET status='Payout_Verified', claimed_txn_id=$2, claimed_by=$3, claimed_at=NOW()
             WHERE id=$1 AND tx_type='Transferred' AND status='Sent_Locked'
             RETURNING amount, ref_no, sender_name, agent_id, recipient_account, claimed_txn_id`, [id, wid, by]);
        return r.rows[0] || null;
    } catch (e) { if (e.code === '23505') return 'dup'; throw e; }
}
function allSameRecipient(rows) {
    if (!rows || rows.length <= 1) return false;
    const accts = rows.map((r) => last4(r.recipient_account)).filter(Boolean);
    const names = rows.map((r) => String(r.sender_name || '').toLowerCase().replace(/\s+/g, ' ').trim()).filter(Boolean);
    const sameAcct = accts.length === rows.length && new Set(accts).size === 1;
    const sameName = names.length === rows.length && new Set(names).size === 1;
    return sameAcct || sameName;
}

const handleWalletWithdrawal = (lock) => wWrap(async (req, res, next) => {
    const q0 = { ...req.query, ...bodyOf(req) };
    if (isMainBank(q0.wallet) || isMainBank(q0.bank)) return next();
    if (!authVerify(req, res)) return;
    const expected = parseFloat(q0.amount);
    if (!(expected > 0)) return next();
    const ref = refFrom(q0.ref), name = str(q0.name || q0.customer_name || q0.full_name || q0.recipient_name);
    const account = str(q0.account || q0.recipient || q0.phone);
    const wid = str(q0.withdrawal_id || q0.txn_id).slice(0, 100) || null;
    const by = str(q0.processed_by || q0.username || q0.claimed_by).slice(0, 100) || null;
    const wf = walletList(q0.wallet || q0.bank);
    if (!ref && !wf) return next();
    if (!wf && ref && isCbeRefLike(ref, q0.ref)) return next();
    await ensureWalletSchema();
    if (wid) {
        for (const t of ['cbe_transactions', 'telebirr_transactions']) {
            const x = await pool.query(`SELECT 1 FROM ${t} WHERE claimed_txn_id=$1 AND status='Payout_Verified' LIMIT 1`, [wid]);
            if (x.rows.length) return next();
        }
    }
    const nm = await nameMap();
    const body = (status, u, extra) => ({ status, bank: WALLETS[u.wallet], wallet: u.wallet, amount: parseFloat(u.amount), ref_no: u.ref_no, party: u.sender_name,
        agent: nm(u.agent_id), recipient_account: u.party_account || null, claimed_txn_id: u.claimed_txn_id || wid, ...extra });
    if (wid) {
        const p = await pool.query(`SELECT * FROM ${WT} WHERE claimed_txn_id=$1 AND status='Payout_Verified' LIMIT 1`, [wid]);
        if (p.rows.length) return res.json(body('Payout_Verified', p.rows[0], { already_verified: true }));
    }
    let target = null;
    if (ref) {
        const f = await pool.query(`SELECT * FROM ${WT} WHERE ref_no=$1 ${wf ? 'AND wallet = ANY($2::text[])' : ''} ORDER BY id DESC LIMIT 1`, wf ? [ref, wf] : [ref]);
        if (!f.rows.length) return wf ? res.json({ status: 'Not_Found', bank: walletLabelOf(wf) }) : next();
        const row = f.rows[0], bank = WALLETS[row.wallet];
        if (W_NON_HB.includes(row.category) || row.tx_type !== 'Transferred') return res.json({ status: 'Invalid_Transaction_Type', bank });
        if (Math.abs(parseFloat(row.amount) - expected) >= 0.01) return res.json({ status: 'InvalidAmount', expected, actual: parseFloat(row.amount), bank });
        if (row.status === 'Payout_Verified') return res.json({ status: 'AlreadyVerified', bank, ref_no: row.ref_no, claimed_txn_id: row.claimed_txn_id });
        if (row.status !== 'Sent_Locked') return res.json({ status: 'Invalid_Status', actual_status: row.status, bank });
        target = { row, score: 1 };
    } else {
        if (!name && !account) return res.json({ status: 'Missing_Params', message: 'Provide ref OR name/account + amount' });
        const hours = clamp(parseInt(q0.hours) || 72, 1, 720), agentF = q0.agent_id ? parseInt(q0.agent_id, 10) : null;
        const params = [expected, String(hours), wf];
        let extra = '';
        if (agentF !== null && !isNaN(agentF)) { params.push(agentF); extra = 'AND agent_id=$4'; }
        const r = await pool.query(`SELECT * FROM ${WT} WHERE status='Sent_Locked' AND tx_type='Transferred' AND wallet = ANY($3::text[]) AND ABS(amount-$1) < 0.01
            AND created_at >= NOW() - ($2 || ' hours')::interval ${extra} ORDER BY id DESC LIMIT 25`, params);
        const cands = [];
        for (const row of r.rows) {
            let score = name ? walletNameScore(name, row.sender_name) : 0;
            if (account && row.party_account) score = wAcctMatch(account, row.party_account) ? Math.min(1, (score || 0.8) + 0.2) : 0;
            else if (account && !name) score = 0;
            if (score >= MIN_SCORE) cands.push({ row, score });
        }
        if (!cands.length) return res.json({ status: 'Not_Found', amount: expected, looked_for_name: name || null, bank: walletLabelOf(wf) });
        const ts = (x) => new Date(x.row.created_at).getTime();
        cands.sort((a, b) => b.score - a.score || ts(b) - ts(a) || b.row.id - a.row.id);
        let top = cands.filter((x) => cands[0].score - x.score < 0.05);
        if (top.length > 1) {
            const names = new Set(top.map((x) => String(x.row.sender_name || '').toLowerCase().replace(/\s+/g, ' ').trim()));
            if (names.size === 1) top = [top[0]];
            else return res.json({ status: 'Ambiguous', count: top.length, refs: top.slice(0, 5).map((x) => x.row.ref_no) });
        }
        target = top[0];
    }
    const sc = Number(target.score.toFixed(2));
    if (!lock) return res.json(body('Match_Found', target.row, { match_score: sc }));
    try {
        const u = await pool.query(`UPDATE ${WT} SET status='Payout_Verified', claimed_txn_id=$2, claimed_by=$3, claimed_at=NOW()
            WHERE id=$1 AND tx_type='Transferred' AND status='Sent_Locked' RETURNING *`, [target.row.id, wid, by]);
        if (!u.rows.length) return res.json({ status: 'System_Busy', message: 'Payout was claimed concurrently; retry' });
        dropRecent();
        return res.json(body('Payout_Verified', u.rows[0], { match_score: sc }));
    } catch (e) {
        if (e.code === '23505') return res.json({ status: 'AlreadyVerified', bank: WALLETS[target.row.wallet] });
        throw e;
    }
});

async function handleWithdrawal(req, res, lock) {
    if (!authVerify(req, res)) return;
    const q = { ...req.query, ...bodyOf(req) };
    const ref = str(q.ref), name = str(q.name || q.customer_name || q.full_name || q.recipient_name);
    const account = str(q.account || q.recipient || q.phone);
    const wid = str(q.withdrawal_id || q.txn_id).slice(0, 100) || null;
    const by = str(q.processed_by || q.username || q.claimed_by).slice(0, 100) || null;
    const expected = parseFloat(q.amount), bankF = str(q.bank).toLowerCase();
    const hours = clamp(parseInt(q.hours) || 72, 1, 720);
    const agentF = q.agent_id ? parseInt(q.agent_id, 10) : null;
    let sinceMs = Number(q.since);
    if (!Number.isFinite(sinceMs) || sinceMs <= 0) sinceMs = 0; else if (sinceMs < 1e12) sinceMs *= 1000;
    if (!(expected > 0)) return res.json({ status: 'Missing_Amount' });
    if (!ref && !name && !account) return res.json({ status: 'Missing_Params', message: 'Provide ref OR name/account + amount' });
    try {
        const nm = await nameMap();
        const body = (status, bank, u, extra) => ({ status, bank, amount: parseFloat(u.amount), ref_no: u.ref_no, party: u.sender_name,
            agent: nm(u.agent_id), recipient_account: u.recipient_account || null, claimed_txn_id: u.claimed_txn_id || wid, ...extra });

        if (wid) for (const [bn, t] of BANKS) {
            const p = await pool.query(`SELECT amount, ref_no, sender_name, agent_id, recipient_account, claimed_txn_id FROM ${t} WHERE claimed_txn_id=$1 AND status='Payout_Verified' LIMIT 1`, [wid]);
            if (p.rows.length) return res.json(body('Payout_Verified', bn, p.rows[0], { already_verified: true }));
        }

        let target = null;
        if (ref) {
            const inp = parseVerifyInput(ref, null);
            if (!inp) return res.json({ status: 'Missing_Ref' });
            const [bank, table] = inp.type === 'tb' ? BANKS[1] : BANKS[0];
            const col = inp.type === 'v2' ? 'v2_code' : 'ref_no';
            let f = await pool.query(`SELECT id, tx_type, status, category, amount, ref_no, sender_name, agent_id, recipient_account, claimed_txn_id FROM ${table} WHERE ${col}=$1 LIMIT 1`, [inp.value]);
            if (!f.rows.length && inp.type === 'ft') {
                await resolveAndBindPendingFt(inp.value, expected, 'Transferred', 'Sent_Locked', name);
                f = await pool.query(`SELECT id, tx_type, status, category, amount, ref_no, sender_name, agent_id, recipient_account, claimed_txn_id FROM ${table} WHERE ref_no=$1 LIMIT 1`, [inp.value]);
            }
            if (!f.rows.length) return res.json({ status: 'Not_Found', bank });
            const row = f.rows[0];
            if (NON_HB.includes(row.category) || row.tx_type !== 'Transferred') return res.json({ status: 'Invalid_Transaction_Type', bank });
            if (Math.abs(parseFloat(row.amount) - expected) >= 0.01) return res.json({ status: 'InvalidAmount', expected, actual: parseFloat(row.amount), bank });
            if (row.status === 'Payout_Verified') return res.json({ status: 'AlreadyVerified', bank, ref_no: row.ref_no, claimed_txn_id: row.claimed_txn_id });
            if (row.status !== 'Sent_Locked') return res.json({ status: 'Invalid_Status', actual_status: row.status, bank });
            target = { table, bank, row, score: 1 };
        } else {
            const list = bankF === 'cbe' ? [BANKS[0]] : bankF === 'telebirr' ? [BANKS[1]] : BANKS;
            const cands = [];
            for (const [bank, table] of list) {
                const hasAg = agentF !== null && !isNaN(agentF);
                const r = await pool.query(
                    `SELECT id, amount, ref_no, sender_name, agent_id, recipient_account, created_at FROM ${table}
                     WHERE status='Sent_Locked' AND tx_type='Transferred' AND ABS(amount-$1) < 0.01
                       AND created_at >= NOW() - ($2 || ' hours')::interval ${hasAg ? 'AND agent_id=$3' : ''}
                     ORDER BY id DESC LIMIT 25`, hasAg ? [expected, String(hours), agentF] : [expected, String(hours)]);
                for (const row of r.rows) {
                    let score = name ? scoreName(name, row.sender_name) : 0;
                    if (account && row.recipient_account) {
                        score = last4(account) === last4(row.recipient_account) ? Math.min(1, (score || 0.8) + 0.2) : 0;
                    }
                    if (score >= MIN_SCORE) cands.push({ table, bank, row, score });
                }
            }
            if (!cands.length) return res.json({ status: 'Not_Found', amount: expected, looked_for_name: name || null });
            const ts = (x) => (x.row.created_at ? new Date(x.row.created_at).getTime() : 0);
            cands.sort((a, b) => b.score - a.score || ts(b) - ts(a) || b.row.id - a.row.id);
            let top = cands.filter((x) => cands[0].score - x.score < 0.05);
            if (sinceMs) {
                const recent = top.filter((x) => !x.row.created_at || ts(x) >= sinceMs - 120000);
                if (recent.length) top = recent;
            }
            if (top.length > 1) {
                if ((name || account) && allSameRecipient(top.map((x) => x.row))) top = [top[0]];
                else return res.json({ status: 'Ambiguous', count: top.length, refs: top.slice(0, 5).map((x) => x.row.ref_no) });
            }
            target = top[0];
        }

        if (!lock) return res.json(body('Match_Found', target.bank, target.row, { match_score: Number(target.score.toFixed(2)) }));
        const u = await lockPayout(target.table, target.row.id, wid, by);
        if (u === 'dup') return res.json({ status: 'AlreadyVerified', bank: target.bank });
        if (!u) return res.json({ status: 'System_Busy', message: 'Payout was claimed concurrently; retry' });
        dropRecent();
        return res.json(body('Payout_Verified', target.bank, u, { match_score: Number(target.score.toFixed(2)) }));
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
}
app.get('/api/verify-withdrawal', handleWalletWithdrawal(true), (req, res) => handleWithdrawal(req, res, true));
app.post('/api/verify-withdrawal', handleWalletWithdrawal(true), (req, res) => handleWithdrawal(req, res, true));
app.post('/api/withdrawal-request', handleWalletWithdrawal(true), (req, res) => handleWithdrawal(req, res, true));
app.get('/api/check-withdrawal', handleWalletWithdrawal(false), (req, res) => handleWithdrawal(req, res, false));

// ================= 4. RECENT / CHECK (owner sees all, agent sees own) =================
async function pendingForFtDate(ft, amountOpt, agentIdOpt) {
    const ftInfo = parseFtDateInfo(ft);
    const startIso = ftInfo ? ftInfo.wideStart : new Date(Date.now() - AMOUNT_MATCH_HOURS * 3600000).toISOString();
    const endIso = ftInfo ? ftInfo.wideEnd : new Date().toISOString();
    const params = [startIso, endIso];
    let extra = '';
    if (amountOpt > 0) { params.push(amountOpt); extra += ` AND ABS(amount-$${params.length}) < 0.01`; }
    if (agentIdOpt !== null && agentIdOpt !== undefined) { params.push(agentIdOpt); extra += ` AND agent_id=$${params.length}`; }
    const { rows } = await pool.query(
        `SELECT id, tx_type, amount, sender_name, status, category, v2_code, resolve_attempts, created_at
         FROM cbe_transactions
         WHERE ref_no IS NULL AND v2_code IS NOT NULL
           AND created_at >= $1::timestamptz AND created_at <= $2::timestamptz ${extra}
         ORDER BY id DESC LIMIT 10`, params);
    return rows;
}
async function locate(inp, liveRetry = false, amountOpt = 0) {
    if (inp.type === 'tb') return { table: 'telebirr_transactions', col: 'ref_no', val: inp.value, bank: 'Telebirr' };
    const o = { table: 'cbe_transactions', bank: 'CBE', col: inp.type === 'v2' ? 'v2_code' : 'ref_no', val: inp.value };
    if (inp.type === 'v2') {
        const r = await pool.query('SELECT id, ref_no FROM cbe_transactions WHERE v2_code=$1 LIMIT 1', [inp.value]);
        if (!r.rows.length || !r.rows[0].ref_no) {
            const ft = await resolveFtNumber(inp.value, liveRetry);
            if (ft) { if (r.rows.length) await settleFt(r.rows[0].id, ft, inp.value).catch(() => {}); o.col = 'ref_no'; o.val = ft; }
        }
    } else if (inp.type === 'ft' && liveRetry) {
        const cur = await pool.query('SELECT id FROM cbe_transactions WHERE ref_no=$1 LIMIT 1', [inp.value]);
        if (!cur.rows.length) {
            const cands = await pendingForFtDate(inp.value, amountOpt || inp.amount || 0, null);
            await mapLimit(cands, 4, async (c) => {
                const ft = await resolveFtNumber(c.v2_code, true);
                if (ft) await settleFt(c.id, ft, c.v2_code).catch(() => {});
            });
        }
    }
    return o;
}

const handleWalletCheck = wWrap(async (req, res, next) => {
    const role = await roleOf(req).catch(() => null);
    if (!role) return next();
    const raw = str(req.query.sms || req.query.text || req.query.ref);
    const ref = refFrom(raw);
    if (!ref || isCbeRefLike(ref, raw)) return next();
    await ensureWalletSchema();
    const r = await pool.query(
        `SELECT * FROM ${WT} WHERE ref_no=$1 ${role.isOwner ? '' : 'AND agent_id=$2'} ORDER BY id DESC LIMIT 1`,
        role.isOwner ? [ref] : [ref, role.agentId]
    );
    if (!r.rows.length) return next();
    const x = r.rows[0], nm = await nameMap();
    return res.json({ status: 'Found', bank: WALLETS[x.wallet], wallet: x.wallet, provider: x.provider, type: x.tx_type, amount: parseFloat(x.amount),
        fee: x.fee != null ? parseFloat(x.fee) : null, ref_no: x.ref_no, party: x.sender_name, party_account: x.party_account, usage: x.status,
        category: x.category, balance: x.balance != null ? parseFloat(x.balance) : null, created_at: x.created_at, agent_id: x.agent_id || null,
        agent: nm(x.agent_id), claimed_by: x.claimed_by, claimed_txn_id: x.claimed_txn_id, claimed_at: x.claimed_at });
});

app.get('/api/check', handleWalletCheck, async (req, res) => {
    const role = await roleOf(req).catch(() => null);
    if (!role) return res.status(401).json({ status: 'Unauthorized' });
    const inp = parseVerifyInput(req.query.ref, req.query.sms || req.query.text);
    if (!inp) return res.json({ status: 'Missing_Ref' });
    const wantAmt = parseFloat(req.query.amount);
    try {
        const t = await locate(inp, true, isNaN(wantAmt) ? 0 : wantAmt);
        const r = await pool.query(`SELECT * FROM ${t.table} WHERE ${t.col}=$1 ${role.isOwner ? '' : 'AND agent_id=$2'} LIMIT 1`,
            role.isOwner ? [t.val] : [t.val, role.agentId]);
        if (!r.rows.length) {
            const extra = {};
            if (t.bank === 'CBE' && inp.type === 'ft') {
                const cands = await pendingForFtDate(inp.value, isNaN(wantAmt) ? 0 : wantAmt, role.isOwner ? null : role.agentId);
                if (cands.length) {
                    extra.pending_candidates = cands.map((c) => ({
                        id: c.id, type: c.tx_type, amount: parseFloat(c.amount), party: c.sender_name,
                        usage: c.status, v2_code: c.v2_code, created_at: c.created_at
                    }));
                    extra.hint = 'CBE receipt API has not returned the FT yet for these SMS rows from the same day. Deposits still auto-match by FT date + amount, or use /api/cbe/resolve.';
                }
            }
            return res.json({ status: 'Not_Found', bank: t.bank, looked_for: t.val, ...extra });
        }
        const x = r.rows[0], nm = await nameMap();
        return res.json({
            status: x.ref_no ? 'Found' : 'Found_FT_Pending', bank: t.bank, type: x.tx_type, amount: parseFloat(x.amount),
            ref_no: x.ref_no, party: x.sender_name, usage: x.status, category: x.category || null,
            balance: x.balance != null ? parseFloat(x.balance) : null, v2_code: x.v2_code || null, created_at: x.created_at || null,
            agent_id: x.agent_id || null, agent: nm(x.agent_id), recipient_account: x.recipient_account || null,
            claimed_by: x.claimed_by || null, claimed_txn_id: x.claimed_txn_id || null, claimed_at: x.claimed_at || null,
            ...(x.ref_no ? {} : { resolve_attempts: x.resolve_attempts || 0 })
        });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});

app.get('/api/recent', async (req, res) => {
    const role = await roleOf(req).catch(() => null);
    if (!role) return res.status(401).json({ status: 'Unauthorized' });
    const n = clamp(parseInt(req.query.limit) || 20, 1, 100);
    const key = (role.isOwner ? 'o' : role.agentId) + ':' + n;
    const hit = recentCache.get(key);
    if (hit && Date.now() - hit.at < 8000) return res.json(hit.payload);
    try {
        await ensureWalletSchema();
        const nm = await nameMap();
        const cols = 'id, tx_type, amount, ref_no, sender_name, status, category, balance, agent_id, claimed_by, claimed_txn_id, claimed_at, recipient_account, created_at';
        const where = role.isOwner ? '' : 'WHERE agent_id=$2', params = role.isOwner ? [n] : [n, role.agentId];
        const [c, t, w] = await Promise.all([
            pool.query(`SELECT ${cols}, v2_code, resolve_attempts FROM cbe_transactions ${where} ORDER BY id DESC LIMIT $1`, params),
            pool.query(`SELECT ${cols} FROM telebirr_transactions ${where} ORDER BY id DESC LIMIT $1`, params),
            pool.query(`SELECT id, wallet, provider, tx_type, amount, fee, ref_no, sender_name, party_account, status, category, balance, agent_id, claimed_by, claimed_txn_id, claimed_at, created_at FROM ${WT} ${where} ORDER BY id DESC LIMIT $1`, params)
        ]);
        const dec = (rows, bank) => rows.map((r) => ({ ...r, bank, usage: r.status, agent: nm(r.agent_id) }));
        const wallets = w.rows.map((x) => ({ ...x, bank: WALLETS[x.wallet], usage: x.status, agent: nm(x.agent_id) }));
        const payload = { status: 'OK', role: role.name, agent: role.name, cbe: dec(c.rows, 'CBE'), telebirr: dec(t.rows, 'Telebirr'), wallets };
        recentCache.set(key, { at: Date.now(), payload }); trimMap(recentCache, 50);
        return res.json(payload);
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});

// ================= 5. AK FINANCE GEMINI AI PROXY (/api/ai/*) =================
// Keeps GEMINI_API_KEY strictly on the server. Uses @google/genai Interactions API (store: false).
const AI_CHAT_AND_PARSER_MODELS = [
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (Default · Fast)', group: 'Gemini 4 Series', tier: 'standard', description: 'Recommended default for fast ledger Q&A and Ethiopian SMS parsing.' },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon / Pro (Complex · Paid Key)', group: 'Gemini 4 Series', tier: 'paid', description: 'High-accuracy multi-bank reasoning and reconciliation.' },
    { id: 'gemini-4-argon', label: 'Gemini 4 Argon (Advanced · Paid Key)', group: 'Gemini 4 Series', tier: 'paid', description: 'Advanced Gemini 4 reasoning tier.' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon (Deep Reasoning · Paid Key)', group: 'Gemini 4 Series', tier: 'paid', description: 'Deep audit & complex multi-step financial analysis.' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite (Lightweight)', group: 'Gemini 3.1 Series', tier: 'standard', description: 'Low-latency lightweight SMS classification.' },
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro Preview', group: 'Gemini 3.1 Series', tier: 'standard', description: 'Preview multimodal & complex text reasoning model.' },
    { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', group: 'Gemini 2.5 Series', tier: 'standard', description: 'Stable reasoning & structured JSON extraction.' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', group: 'Gemini 2.5 Series', tier: 'standard', description: 'Stable balanced speed & accuracy.' },
    { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash Lite', group: 'Gemini 2.5 Series', tier: 'standard', description: 'Compact high-throughput Gemini 2.5 variant.' }
];
const ALLOWED_AI_MODELS = new Set(AI_CHAT_AND_PARSER_MODELS.map((m) => m.id));
function resolveAiModel(requested) {
    const m = str(requested);
    return ALLOWED_AI_MODELS.has(m) ? m : 'gemini-4-hydrogen';
}

let cachedGenAiPkg = undefined;
function loadGenAiSdk() {
    if (cachedGenAiPkg !== undefined) return cachedGenAiPkg;
    try { cachedGenAiPkg = require('@google/genai'); }
    catch (_) { cachedGenAiPkg = null; }
    return cachedGenAiPkg;
}
let cachedAiClient = null;
let cachedAiKey = '';
function getAiClient() {
    const apiKey = str(process.env.GEMINI_API_KEY);
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
    const sdk = loadGenAiSdk();
    if (!sdk || typeof sdk.GoogleGenAI !== 'function') return null;
    if (!cachedAiClient || cachedAiKey !== apiKey) {
        cachedAiClient = new sdk.GoogleGenAI({
            apiKey,
            httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
        });
        cachedAiKey = apiKey;
    }
    return cachedAiClient;
}
function aiConfigError() {
    if (!str(process.env.GEMINI_API_KEY) || str(process.env.GEMINI_API_KEY) === 'MY_GEMINI_API_KEY') {
        return 'GEMINI_API_KEY is not configured on the verify server. Add it in Render > Environment.';
    }
    if (!loadGenAiSdk()) {
        return '@google/genai package is not installed on the verify server. Add it to package.json and redeploy.';
    }
    return null;
}

// Simple per-IP rate limiter for AI endpoints (30 requests/minute)
const aiHits = new Map();
function checkAiRateLimit(req, res) {
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const now = Date.now();
    const entry = aiHits.get(ip);
    if (!entry || now - entry.start > 60000) {
        aiHits.set(ip, { start: now, count: 1 });
        trimMap(aiHits, 500);
        return true;
    }
    if (entry.count >= 30) {
        res.status(429).json({ error: 'Too many AI requests. Please wait a minute and try again.', configured: true });
        return false;
    }
    entry.count++;
    return true;
}
async function checkAiAuth(req, res) {
    if (!REQUIRE_AI_TOKEN) return true;
    const t = tokenOf(req) || String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
    if (isOwnerToken(t)) return true;
    const agent = await findAgentByToken(t).catch(() => null);
    if (agent) return true;
    res.status(401).json({ error: 'Unauthorized: valid verify token required for /api/ai.', configured: !!getAiClient() });
    return false;
}
function mapGeminiError(err) {
    const msg = err instanceof Error ? err.message : 'Gemini AI request failed';
    if (/API_KEY_INVALID|PERMISSION_DENIED|\b403\b/i.test(msg)) {
        return { code: 403, message: 'Gemini API key was rejected. Check GEMINI_API_KEY in Render > Environment.' };
    }
    if (/RESOURCE_EXHAUSTED|\b429\b/i.test(msg)) {
        return { code: 429, message: 'Gemini quota exceeded or this model requires a paid API key.' };
    }
    if (/NOT_FOUND|\b404\b/i.test(msg)) {
        return { code: 404, message: `Selected Gemini model was not found: ${msg}` };
    }
    return { code: 500, message: msg };
}

// GET /api/ai/status (never exposes GEMINI_API_KEY)
app.get('/api/ai/status', (_req, res) => {
    const sdkInstalled = !!loadGenAiSdk();
    const configured = !!getAiClient();
    res.json({
        configured,
        sdkInstalled,
        tokenRequired: REQUIRE_AI_TOKEN,
        defaultModel: 'gemini-4-hydrogen',
        availableModels: AI_CHAT_AND_PARSER_MODELS
    });
});

// POST /api/ai/chat (Ejeta AI financial assistant inside Ak Finance)
app.post('/api/ai/chat', async (req, res) => {
    if (!(await checkAiAuth(req, res))) return;
    if (!checkAiRateLimit(req, res)) return;
    const ai = getAiClient();
    if (!ai) return res.status(503).json({ error: aiConfigError(), configured: false });

    const { question, summaryContext, language, model } = bodyOf(req);
    if (typeof question !== 'string' || !question.trim()) {
        return res.status(400).json({ error: 'Question is required.' });
    }
    const cleanQ = question.trim().slice(0, 4000);
    const chosenModel = resolveAiModel(model);
    const langHint = language === 'am'
        ? 'Respond in clear Amharic (with ETB figures).'
        : 'Respond in crisp, concise English (with ETB figures).';

    try {
        const interaction = await ai.interactions.create({
            model: chosenModel,
            input: `User question: ${cleanQ}\n\nLocal ledger summary JSON:\n${JSON.stringify(summaryContext || {}, null, 2)}`,
            system_instruction: `You are Ejeta AI inside Ak Finance, an Ethiopian business payment & SMS ledger workspace. Answer ONLY from the provided local ledger summary JSON and Ethiopian banking knowledge (CBE, Telebirr, CBE Birr, eBirr-KAAFI, COOPay eBirr, M-Pesa, Awash, BOA, Dashen, Zemen, Siinqee, Wegagen). Never invent transaction numbers or amounts not present in the context. ${langHint}`,
            response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                    type: 'object',
                    properties: {
                        title: { type: 'string' },
                        mainFigure: { type: 'string' },
                        answer: { type: 'string' },
                        highlights: {
                            type: 'array',
                            items: {
                                type: 'object',
                                properties: {
                                    label: { type: 'string' },
                                    value: { type: 'string' }
                                },
                                required: ['label', 'value']
                            }
                        }
                    },
                    required: ['title', 'mainFigure', 'answer']
                }
            },
            store: false
        });

        const parsed = JSON.parse(String(interaction.output_text || '{}').trim() || '{}');
        return res.json({ ok: true, model: chosenModel, ...parsed });
    } catch (err) {
        const e = mapGeminiError(err);
        console.error('ai chat error:', e.message);
        return res.status(e.code).json({ error: e.message, configured: true });
    }
});

// POST /api/ai/parse-sms (AI fallback parser for unrecognized/complex Ethiopian bank & wallet SMS)
app.post('/api/ai/parse-sms', async (req, res) => {
    if (!(await checkAiAuth(req, res))) return;
    if (!checkAiRateLimit(req, res)) return;
    const ai = getAiClient();
    if (!ai) return res.status(503).json({ error: aiConfigError(), configured: false });

    const { sender, message, model } = bodyOf(req);
    if (typeof message !== 'string' || !message.trim()) {
        return res.status(400).json({ error: 'SMS message text is required.' });
    }
    const chosenModel = resolveAiModel(model);

    try {
        const interaction = await ai.interactions.create({
            model: chosenModel,
            input: `SMS Sender: ${str(sender || 'Unknown').slice(0, 80)}\nSMS Body: ${message.trim().slice(0, 4000)}`,
            system_instruction: `Extract structured Ethiopian bank or mobile money transaction fields from this SMS (English, Amharic, or Afaan Oromo).
Rules:
- Distinguish CBE Birr, eBirr (KAAFI), COOPay eBirr, M-Pesa, Telebirr, CBE, and other Ethiopian banks by message content first (receipt URLs/wording), not sender alone.
- Distinguish executed ATM withdrawals ("request to withdraw ETB X ... is successfully completed" -> type="sent", category="atm-card") from pre-withdrawal ATM secret code OTP notices ("ATM withdrawal secret code is ... please use before ..." -> isAlert=true, type="unknown", category="alert", amount=0).
- Ignore VAT/Service charge/bundle promo ads when determining main amount; report fee separately.
- Only CBE uses FT numbers; Telebirr and wallets use transaction IDs / receipt links.`,
            response_format: {
                type: 'text',
                mime_type: 'application/json',
                schema: {
                    type: 'object',
                    properties: {
                        bank: { type: 'string' },
                        type: { type: 'string', enum: ['received', 'sent', 'unknown'] },
                        category: { type: 'string', enum: ['received', 'transfer', 'airtime', 'data', 'payment', 'bill', 'cash', 'atm-card', 'alert', 'other'] },
                        amount: { type: 'number' },
                        fee: { type: 'number' },
                        balance: { type: 'number' },
                        counterparty: { type: 'string' },
                        reference: { type: 'string' },
                        receiptUrl: { type: 'string' },
                        isAlert: { type: 'boolean' }
                    },
                    required: ['bank', 'type', 'category', 'amount', 'counterparty', 'isAlert']
                }
            },
            store: false
        });

        const parsed = JSON.parse(String(interaction.output_text || '{}').trim() || '{}');
        return res.json({ ok: true, model: chosenModel, parsed });
    } catch (err) {
        const e = mapGeminiError(err);
        console.error('ai parse-sms error:', e.message);
        return res.status(e.code).json({ error: e.message, configured: true });
    }
});

// ================= 6. ADMIN (SECRET_TOKEN) =================
app.get('/api/why', async (req, res) => {
    if (!authAdmin(req, res)) return;
    const inp = parseVerifyInput(req.query.ref, req.query.sms || req.query.text);
    if (!inp) return res.json({ status: 'Missing_Ref' });
    const want = parseFloat(req.query.amount);
    try {
        // Also check wallet_transactions when ref is not an FT/v2 code
        const rawRef = str(req.query.sms || req.query.text || req.query.ref);
        const wRef = refFrom(rawRef);
        if (wRef && !isCbeRefLike(wRef, rawRef)) {
            await ensureWalletSchema();
            const wr = await pool.query(`SELECT wallet, provider, tx_type, status, category, amount, ref_no, agent_id, claimed_by, created_at FROM ${WT} WHERE ref_no=$1 ORDER BY id DESC LIMIT 1`, [wRef]);
            if (wr.rows.length) {
                const wx = wr.rows[0];
                return res.json({ status: 'SmsFound', bank: WALLETS[wx.wallet], row: wx, checks: {
                    is_received: wx.tx_type === 'Received', unused: wx.status === 'Unused', ref_ready: !!wx.ref_no,
                    eligible_category: !W_NON_HB.includes(wx.category), amount_matches: isNaN(want) ? 'amount not given' : Math.abs(parseFloat(wx.amount) - want) < 0.01 } });
            }
        }
        const t = await locate(inp, true, isNaN(want) ? 0 : want);
        const r = await pool.query(`SELECT tx_type, status, category, amount, ref_no, v2_code, agent_id, claimed_by, created_at FROM ${t.table} WHERE ${t.col}=$1 LIMIT 1`, [t.val]);
        if (!r.rows.length) {
            if (t.bank === 'CBE' && inp.type === 'ft') {
                const cands = await pendingForFtDate(inp.value, isNaN(want) ? 0 : want, null);
                if (cands.length) {
                    return res.json({ status: 'Pending_FT_Resolve', bank: 'CBE', looked_for: t.val,
                        pending_candidates: cands.map((c) => ({ id: c.id, tx_type: c.tx_type, amount: parseFloat(c.amount), sender_name: c.sender_name, status: c.status, v2_code: c.v2_code, created_at: c.created_at })),
                        hint: 'SMS arrived with v2 link, but CBE receipt API returned HTTP 500. /api/verify auto-matches by FT date + amount, or bind manually via /api/cbe/resolve.' });
                }
            }
            return res.json({ status: 'NoSmsYet', bank: t.bank, looked_for: t.val,
                hint: 'Server never received this SMS: check AK Finance token/URL, Test Connection, and that the SMS was forwarded.' });
        }
        const x = r.rows[0];
        return res.json({ status: 'SmsFound', bank: t.bank, row: x, checks: {
            is_received: x.tx_type === 'Received', unused: x.status === 'Unused', ref_ready: !!x.ref_no,
            eligible_category: !NON_HB.includes(x.category), amount_matches: isNaN(want) ? 'amount not given' : Math.abs(parseFloat(x.amount) - want) < 0.01 } });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});

async function createAgent(req, res) {
    if (!authAdmin(req, res)) return;
    const q = { ...req.query, ...bodyOf(req) };
    const name = str(q.name).slice(0, 60), matchText = str(q.match_text).slice(0, 100) || null;
    if (!name) return res.status(400).json({ status: 'Missing_Name' });
    const token = 'ag_' + crypto.randomBytes(18).toString('hex');
    try {
        const r = await pool.query('INSERT INTO agents (name, token, match_text, active) VALUES ($1,$2,$3,TRUE) RETURNING id, name, token, match_text, active', [name, token, matchText]);
        dropAgentCache();
        return res.json({ status: 'OK', agent: r.rows[0], webhook_url: `${req.protocol}://${req.get('host')}/webhook/sms?token=${token}` });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
}
app.post('/api/admin/agents', createAgent);
app.get('/api/admin/agents/create', createAgent);
app.get('/api/admin/agents', async (req, res) => {
    if (!authAdmin(req, res)) return;
    try { return res.json({ status: 'OK', agents: (await pool.query('SELECT id, name, token, match_text, active, created_at FROM agents ORDER BY id')).rows }); }
    catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});
async function toggleAgent(req, res) {
    if (!authAdmin(req, res)) return;
    const id = parseInt(bodyOf(req).id || req.query.id, 10);
    if (isNaN(id)) return res.status(400).json({ status: 'Missing_Id' });
    try {
        const r = await pool.query('UPDATE agents SET active = NOT active WHERE id=$1 RETURNING id, name, active', [id]);
        dropAgentCache();
        return res.json({ status: 'OK', agent: r.rows[0] || null });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
}
app.post('/api/admin/agents/toggle', toggleAgent);
app.get('/api/admin/agents/toggle', toggleAgent);

app.get('/api/admin/audit-prune', async (req, res) => {
    if (!authAdmin(req, res)) return;
    const days = Math.max(parseInt(req.query.days || String(RETENTION_DAYS), 10) || RETENTION_DAYS, 1);
    await runAuditAndPrune(days);
    return res.json({ status: 'OK', retention_days: days });
});
app.get('/api/admin/daily-audit', async (req, res) => {
    if (!authAdmin(req, res)) return;
    try { return res.json({ status: 'OK', items: (await pool.query('SELECT * FROM agent_daily_audit ORDER BY audit_date DESC, agent_id LIMIT 200')).rows }); }
    catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});
app.get('/api/agents', async (req, res) => {
    if (!authAdmin(req, res)) return;
    try {
        const r = await pool.query(
            `SELECT a.id, a.name, a.active, COALESCE(SUM(d.amount),0) AS total_in, COUNT(d.tx_id) AS count_in,
                    COALESCE(SUM(d.amount) FILTER (WHERE (d.created_at AT TIME ZONE 'Africa/Addis_Ababa')::date = (NOW() AT TIME ZONE 'Africa/Addis_Ababa')::date),0) AS today_in
             FROM agents a LEFT JOIN agent_deposits d ON d.agent_id = a.id GROUP BY a.id ORDER BY a.id`);
        return res.json({ status: 'OK', agents: r.rows });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});
app.get('/api/agent/deposits', async (req, res) => {
    if (!authAdmin(req, res)) return;
    const id = parseInt(req.query.agent);
    if (isNaN(id)) return res.json({ status: 'Missing_Agent' });
    const n = clamp(parseInt(req.query.limit) || 50, 1, 500);
    try {
        const r = await pool.query(
            `SELECT bank, tx_id, amount, ref_no, sender_name, balance, status, created_at FROM agent_deposits
             WHERE agent_id=$1 AND (created_at AT TIME ZONE 'Africa/Addis_Ababa')::date BETWEEN $2::date AND $3::date
             ORDER BY created_at DESC LIMIT $4`, [id, req.query.from || '1970-01-01', req.query.to || '2999-12-31', n]);
        return res.json({ status: 'OK', agent: id, count: r.rows.length, total: r.rows.reduce((s, x) => s + parseFloat(x.amount), 0), items: r.rows });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});
app.get('/api/cbe/resolve', async (req, res) => {
    if (!authAdmin(req, res)) return;
    const m = str(req.query.v2).match(/v2-[A-Za-z0-9_-]+/i), ft = str(req.query.ft).toUpperCase();
    if (!m) return res.json({ status: 'Missing_V2' });
    if (!/^FT[A-Z0-9]{8,15}$/.test(ft)) return res.json({ status: 'Invalid_FT' });
    try {
        const r = await pool.query('SELECT id FROM cbe_transactions WHERE v2_code=$1 AND ref_no IS NULL', [normV2(m[0])]);
        if (!r.rows.length) return res.json({ status: 'Not_Pending' });
        return res.json({ status: await settleFt(r.rows[0].id, ft, normV2(m[0])), ref_no: ft });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});
app.get('/api/cbe/debug', async (req, res) => {
    if (!authAdmin(req, res)) return;
    const m = str(req.query.v2).match(/v2-[A-Za-z0-9_-]+/i);
    if (!m) return res.json({ status: 'Missing_V2' });
    return res.json({ status: 'OK', results: await Promise.all(cbeTargets(normV2(m[0])).map(probeTarget)) });
});
app.get('/api/cbe/retry', async (req, res) => {
    if (!authAdmin(req, res)) return;
    await pool.query("UPDATE cbe_transactions SET resolve_attempts=0 WHERE ref_no IS NULL AND created_at > NOW() - INTERVAL '7 days'").catch(() => {});
    ftMiss.clear(); scheduleResolve(500);
    return res.json({ status: 'OK' });
});
app.get('/api/cbe/pending', async (req, res) => {
    if (!authAdmin(req, res)) return;
    try {
        const r = await pool.query(`SELECT id, v2_code, tx_type, status, amount, sender_name, resolve_attempts AS attempts, created_at FROM cbe_transactions
            WHERE ref_no IS NULL AND COALESCE(category,'Transfer') NOT IN ('ATM/Card','Airtime','Data','Bill') ORDER BY id DESC LIMIT 50`);
        return res.json({ status: 'OK', count: r.rows.length, items: r.rows });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});

// ================= CBE "FT NOT FOUND" TELEGRAM ALERTS =================
const ALERT_BOT = process.env.ALERT_BOT_TOKEN || '', ALERT_CHAT = process.env.ALERT_CHAT_ID || '';
const ALERT_AFTER_MIN = clamp(parseInt(process.env.ALERT_AFTER_MIN) || 10, 1, 1440);
const ALERT_EVERY_MIN = clamp(parseInt(process.env.ALERT_EVERY_MIN) || 5, 1, 60);
const ALERT_WINDOW_DAYS = clamp(parseInt(process.env.ALERT_WINDOW_DAYS) || 3, 1, 30);
const alerted = new Set();
const alertState = { sent: 0, last_run: null, last_sent: null, last_error: null };
function tgSend(text) {
    return new Promise((resolve) => {
        if (!ALERT_BOT || !ALERT_CHAT) return resolve({ ok: false, error: 'ALERT_BOT_TOKEN / ALERT_CHAT_ID not set' });
        const data = JSON.stringify({ chat_id: ALERT_CHAT, text, disable_web_page_preview: true });
        const rq = https.request({ hostname: 'api.telegram.org', path: `/bot${ALERT_BOT}/sendMessage`, method: 'POST', timeout: 8000,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (r) => {
            let d = '';
            r.on('data', (c) => { if (d.length < 20000) d += c; });
            r.on('end', () => { let j = {}; try { j = JSON.parse(d); } catch (_) {} resolve(j.ok ? { ok: true } : { ok: false, error: j.description || ('HTTP ' + r.statusCode) }); });
        });
        rq.on('timeout', () => rq.destroy(new Error('timeout')));
        rq.on('error', (e) => resolve({ ok: false, error: e.message }));
        rq.write(data); rq.end();
    });
}
async function stuckFtRows(minutes, days, limit) {
    const r = await pool.query(
        `SELECT id, tx_type, amount, sender_name, v2_code, status, resolve_attempts AS attempts, created_at,
                ROUND(EXTRACT(EPOCH FROM (NOW() - created_at)) / 60) AS age_min
         FROM cbe_transactions
         WHERE ref_no IS NULL AND v2_code IS NOT NULL AND created_at < NOW() - ($1 || ' minutes')::interval
           AND created_at > NOW() - ($2 || ' days')::interval AND COALESCE(category,'Transfer') NOT IN ('ATM/Card','Airtime','Data','Bill')
         ORDER BY id DESC LIMIT $3`, [String(minutes), String(days), limit || 50]);
    return r.rows.map((x) => ({ ...x, receipt_link: 'https://mbreciept.cbe.com.et/' + x.v2_code }));
}
async function checkStuckFt(force = false) {
    alertState.last_run = new Date().toISOString();
    try {
        const all = await stuckFtRows(ALERT_AFTER_MIN, ALERT_WINDOW_DAYS, 200);
        const rows = force ? all : all.filter((r) => !alerted.has(r.id));
        if (!rows.length) return { stuck: all.length, alerted_now: 0 };
        const text = `⚠ CBE FT not found (${rows.length}) - ${ALERT_AFTER_MIN}+ min unresolved\n` +
            rows.slice(0, 10).map((r) => `${r.tx_type} ${r.amount} ETB · ${r.sender_name || ''} · ${r.age_min}m · ${r.receipt_link}`).join('\n') +
            (rows.length > 10 ? `\n... +${rows.length - 10} more` : '');
        const res = await tgSend(text);
        if (res.ok) { rows.forEach((r) => alerted.add(r.id)); trimMap(alerted, 1000); alertState.sent++; alertState.last_sent = new Date().toISOString(); alertState.last_error = null; }
        else alertState.last_error = res.error;
        return { stuck: all.length, alerted_now: res.ok ? rows.length : 0, telegram: res };
    } catch (e) { console.error('ft alert:', e.message); alertState.last_error = e.message; return { error: e.message }; }
}
function startFtAlerts() {
    if (!ALERT_BOT || !ALERT_CHAT) return;
    setTimeout(() => checkStuckFt(), 60000);
    setInterval(() => checkStuckFt(), ALERT_EVERY_MIN * 60 * 1000);
}
const alertRoute = (fn) => async (req, res) => {
    if (!authAdmin(req, res)) return;
    try { return res.json(await fn(req)); } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
};
const reg = (path, fn, methods) => (methods || ['get']).forEach((m) => app[m](path, alertRoute(fn)));
const listAlerts = async (req) => {
    const rows = await stuckFtRows(clamp(parseInt(req.query.minutes) || 5, 1, 1440), clamp(parseInt(req.query.days) || ALERT_WINDOW_DAYS, 1, 30), clamp(parseInt(req.query.limit) || 50, 1, 200));
    return { status: 'OK', count: rows.length, items: rows };
};
reg('/api/alerts', listAlerts);
reg('/api/admin/ft-alerts', listAlerts);
reg('/api/alerts/config', async () => ({ status: 'OK', telegram_configured: !!(ALERT_BOT && ALERT_CHAT), chat_id: ALERT_CHAT || null,
    alert_after_min: ALERT_AFTER_MIN, check_every_min: ALERT_EVERY_MIN, window_days: ALERT_WINDOW_DAYS,
    allow_amount_match: ALLOW_AMOUNT_MATCH, branch_pdf_configured: getConfiguredSuffixes().length > 0,
    wallets_enabled: true, gemini_configured: !!getAiClient(), already_alerted: alerted.size, ...alertState }));
reg('/api/alerts/test', async () => ({ status: 'OK', telegram: await tgSend('✅ Alert test from verify-server') }), ['get', 'post']);
reg('/api/alerts/run', async (req) => ({ status: 'OK', ...(await checkStuckFt(String(req.query.force) === '1')) }), ['get', 'post']);
reg('/api/alerts/reset', async () => { const n = alerted.size; alerted.clear(); return { status: 'OK', cleared: n }; }, ['get', 'post']);
reg('/api/alerts/retry', async () => {
    const r = await pool.query(`UPDATE cbe_transactions SET resolve_attempts = 0
        WHERE ref_no IS NULL AND v2_code IS NOT NULL AND created_at > NOW() - ($1 || ' days')::interval`, [String(ALERT_WINDOW_DAYS)]);
    alerted.clear(); ftMiss.clear(); scheduleResolve(1000);
    return { status: 'OK', reset: r.rowCount };
}, ['get', 'post']);

// admin: connection pool + database size (open: /api/health?token=SECRET)
app.get('/api/health', async (req, res) => {
    if (!authAdmin(req, res)) return;
    try {
        const sz = await pool.query('SELECT pg_database_size(current_database()) AS bytes');
        const t = await pool.query(`SELECT relname, reltuples::bigint AS approx_rows FROM pg_class
            WHERE relname IN ('cbe_transactions','telebirr_transactions','wallet_transactions','agent_daily_audit')`);
        return res.json({ status: 'OK', pool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
            waiting_verifies: waiting, inflight: inflight.size, db_mb: Math.round(sz.rows[0].bytes / 1048576),
            wallets_enabled: true, gemini_configured: !!getAiClient(), gemini_sdk: !!loadGenAiSdk(), tables: t.rows });
    } catch (e) { console.error(e); return res.status(500).json({ status: 'Database_Error' }); }
});

// health check: never touches the database
app.get('/', (_req, res) => res.json({ status: 'ok', wallets: ['CBEBirr', 'eBirr-KAAFI', 'eBirr-COOPay', 'M-Pesa'], ai: !!getAiClient() }));

if (require.main === module) {
    const PORT = process.env.PORT || 3000;
    ensureSchema()
        .then(() => pool.query("UPDATE cbe_transactions SET resolve_attempts=0 WHERE ref_no IS NULL AND created_at > NOW() - INTERVAL '3 days'").catch(() => {}))
        .then(() => app.listen(PORT, () => { console.log(`Unified Verify Gateway on port ${PORT}`); scheduleResolve(5000); startFtAlerts(); }))
        .catch((e) => { console.error('Startup schema error:', e); process.exit(1); });
}

module.exports = {
    app, pool, classify, extractAmount, extractBalance, extractTelebirrRef, extractParty, detectCategory,
    extractV2Code, extractDirectFt, extractRecipientAccount, extractOwnAccountLast4, parseFtDateInfo,
    parseVerifyInput, scoreName, lev, resolveAndBindPendingFt, claimPendingByFt, locate, tryDeposit,
    // wallets & AI exports
    WALLETS, parseWalletSms, refFrom, ensureWalletSchema, resolveAiModel
};
