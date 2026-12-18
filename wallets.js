'use strict';
// wallets.js - CBE Birr, eBirr (KAAFI + COOPay), M-Pesa: SMS webhook + deposit/withdrawal verify.
// Plugs into the existing server.js with ONE line (see bottom). Own table: wallet_transactions.

const T = 'wallet_transactions';
const WALLETS = { cbebirr: 'CBEBirr', ebirr: 'eBirr', mpesa: 'M-Pesa' };
const NON_HB = ['Airtime', 'Data', 'Bill'];
const N = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)';
const num = (m) => (m ? parseFloat(m[1].replace(/,/g, '')) : null);
// bank/wallet explicitly asked as cbe or telebirr -> never intercept, go straight to the main server
const isMainBank = (v) => /^(?:cbe|telebirr|tele)$/.test(String(v || '').toLowerCase().replace(/[^a-z]/g, ''));
const walletKey = (v) => {
    const s = String(v || '').toLowerCase().replace(/[^a-z]/g, '');
    return s === 'cbebirr' || s === 'cbe birr' ? 'cbebirr' : s === 'ebirr' || s === 'kaafi' || s === 'coopay' ? 'ebirr'
        : s === 'mpesa' ? 'mpesa' : null;
};

// ================= PARSING =================
function detectWallet(msg, sender) {
    const s = String(sender || '');
    if (/cbe[\s_-]*birr/i.test(s)) return 'cbebirr';                   // CBEBirr / CBE-Birr / CBE_Birr; must be before ebirr
    if (/coopay|^\s*e[\s_-]*birr|kaafi/i.test(s) || /EBIRR-KAAFI|\[-?EBIRR|receipt\.ebirr\.com/i.test(msg)) return 'ebirr';
    if (/m[\s_-]?pesa|safaricom/i.test(s) || /m-pesabusiness\.safaricom|M-?PESA/i.test(msg)) return 'mpesa';
    if (/\d\s*Br\b\.?/.test(msg) && /ደረሰኝ\s*ቁጥር/.test(msg)) return 'cbebirr';
    return null;
}
function detectCategory(core, isIncoming) {
    if (isIncoming) return 'Received';
    if (/\b(?:airtime|recharge|top\s*up)\b|አየር\s*ሰዓት|የአየር/i.test(core)) return 'Airtime';
    if (/\b(?:data|package|bundle)\b|ኢንተርኔት\s*ጥቅል|ዳታ/i.test(core)) return 'Data';
    if (/\b(?:bill|utility|electric)\b/i.test(core)) return 'Bill';
    return /ከፍለዋል|\bpaid\b|\bpurchase\b/i.test(core) ? 'Payment' : 'Transfer';
}
function parseWalletSms(message, sender) {
    const msg = String(message || '').replace(/\s+/g, ' ').trim();
    const wallet = detectWallet(msg, sender);
    if (!wallet) return null;
    const core = msg.split(/ደረሰኝዎን|https?:\/\/|get your receipt|view your receipt|your receipt/i)[0];            // drop promo text + links
    const out = { wallet, label: WALLETS[wallet], provider: WALLETS[wallet], msg, isIncoming: false, isOutgoing: false,
        amount: 0, balance: null, fee: null, ref: null, party: null, account: null, category: null };
    const rx = (re) => msg.match(re);
    if (wallet === 'cbebirr') {
        const balRe = new RegExp('ቀሪ\\s*[ሒሂ]ሳብ\\s*' + N + '\\s*Br', 'i');
        out.balance = num(rx(balRe));
        out.amount = num(core.replace(balRe, ' ').match(new RegExp(N + '\\s*Br', 'i'))) || 0;
        out.ref = ((rx(/ደረሰኝ\s*ቁጥር\s*([A-Z0-9]{8,14})/i) || [])[1] || '').toUpperCase() || null;
        out.isOutgoing = /ልከዋል|\bsent\b/i.test(core);
        out.isIncoming = !out.isOutgoing && /ተቀብለዋል|ደርሶዎታል|ገቢ\s*ሆኗል|received/i.test(core);
        const p = out.isOutgoing ? core.match(/ለ\s+(.+?)\s+በቀን/) : core.match(/ከ\s+(.+?)\s+(?:በቀን|ተቀብ)/);
        out.party = p ? p[1].trim() : null;
    } else if (wallet === 'ebirr') {
        const stripped = msg.replace(new RegExp('(?:charges?|vat)\\s*:?\\s*ETB\\s*' + N, 'ig'), ' ');
        const balRe = new RegExp('(?:balance\\s*(?:is)?)\\s*ETB\\s*' + N, 'i');
        out.balance = num(rx(balRe));
        const noBal = stripped.replace(balRe, ' ');
        out.amount = num(noBal.match(new RegExp('you sent\\s+ETB\\s*' + N, 'i')) || noBal.match(new RegExp('Confirmed\\.?\\s*ETB\\s*' + N, 'i'))
            || noBal.match(new RegExp('received\\s+ETB\\s*' + N, 'i')) || noBal.match(new RegExp('ETB\\s*' + N, 'i'))) || 0;
        out.fee = num(rx(new RegExp('Charges\\s*:?\\s*ETB\\s*' + N, 'i')));
        out.ref = ((rx(/\b(?:Id|Ref|Txn(?:\s*id)?)\s*[:#]?\s*([A-Z0-9]{8,14})/i) || [])[1] || '').toUpperCase() || null;
        out.provider = /KAAFI/i.test(msg) ? 'KAAFI' : /COOPay/i.test(msg) ? 'COOPay' : 'eBirr';
        out.isOutgoing = /you sent|\bsent\s+ETB/i.test(msg);
        out.isIncoming = !out.isOutgoing && /received/i.test(msg);
        const p = out.isOutgoing ? msg.match(/\bto\s+(.+?)\s*\(([0-9*+]{6,16})\)/i) : msg.match(/\bfrom\s+(.+?)\s*\(([0-9*+]{6,16})\)/i);
        if (p) { out.party = p[1].trim(); out.account = p[2]; }
    } else {
        const num2 = (m) => (m ? parseFloat(String(m[1] || m[2]).replace(/,/g, '')) : null);
        const balRe = new RegExp('(?:ቀሪ\\s*[ሒሂ]ሳብ|balance\\s*(?:is)?)\\s*(?:ETB\\s*' + N + '|' + N + '\\s*ብር)', 'i');
        const feeRe = new RegExp('(?:ክፍያ|(?:service\\s*)?(?:fee|charges?))\\s*(?:is|:)?\\s*(?:ETB\\s*' + N + '|' + N + '\\s*ብር)', 'i');
        out.balance = num2(core.match(balRe));
        out.fee = num2(core.match(feeRe));
        const noFees = core.replace(balRe, ' ').replace(feeRe, ' ');
        out.amount = num(noFees.match(new RegExp('ETB\\s*' + N, 'i')) || noFees.match(new RegExp(N + '\\s*ብር'))) || 0;
        out.ref = ((rx(/(?:መለያ\s*ቁጥር|receipt\/|transaction\s*(?:id|no\.?|number)|\bref(?:erence)?(?:\s*no)?)\s*(?:is)?\s*[:#]?\s*(?=[A-Z0-9]*\d)([A-Z0-9]{8,14})/i) || [])[1] || '').toUpperCase() || null;
        out.isOutgoing = /ልከዋል|you have sent|\bsent\b/i.test(core);
        out.isIncoming = !out.isOutgoing && /ተቀብለዋል|ደርሶዎታል|received/i.test(core);
        const ph = '(?:\\s+([0-9*+]{6,16}))?';
        const p = out.isOutgoing
            ? (core.match(new RegExp('ብር\\s*ለ\\s*(.+?)' + ph + '\\s+በ')) || core.match(new RegExp('\\bsent to\\s+(.+?)' + ph + '\\s*(?:\\bon\\b|\\bat\\b|\\.|,)', 'i')) || core.match(/ለ\s*([^።፣\d][^።፣]*?)\s+በ/))
            : (core.match(new RegExp('ከ\\s*(.+?)' + ph + '\\s+(?:በ|ላይ|ተቀብ)')) || core.match(new RegExp('\\bfrom\\s+(.+?)' + ph + '\\s*(?:\\bon\\b|\\bat\\b|\\.|,)', 'i')));
        if (p) {
            let nm = p[1].replace(/\s+\d[\d,.]*\s*ብር\s*$/, '').trim(), ac = p[2] || null;
            const tl = nm.match(/\s+([0-9*+]{6,16})$/);
            if (!ac && tl) { ac = tl[1]; nm = nm.slice(0, tl.index).trim(); }
            out.party = nm; out.account = ac;
        }
    }
    if (!out.isIncoming && !out.isOutgoing) return { ...out, ignore: 'Not a payment SMS' };
    out.category = detectCategory(out.party ? core.replace(out.party, ' ') : core, out.isIncoming);
    out.party = (out.party || out.label + ' Client').slice(0, 100);
    return out;
}
// ref from a bare ref, a receipt link, or a full SMS
function refFrom(text) {
    text = String(text || '').trim();
    if (!text) return null;
    if (text.length > 30) { const p = parseWalletSms(text); if (p && p.ref) return p.ref; }
    const r = text.match(/receipt\/([A-Z0-9]{8,14})\b/i);
    if (r) return r[1].toUpperCase();
    return /^[A-Za-z0-9]{8,14}$/.test(text) ? text.toUpperCase() : null;
}

// ================= PLUGIN =================
module.exports = function installWallets(d) {
    const { app, pool, str, clamp, bodyOf } = d;
    const RET = Math.max(parseInt(d.RETENTION_DAYS, 10) || 30, 7);
    const WAIT = Number.isFinite(d.VERIFY_WAIT) ? d.VERIFY_WAIT : 5;
    const NON = "('Airtime','Data','Bill')";
    let ready = null;
    const schema = () => ready || (ready = (async () => {
        await pool.query(`CREATE TABLE IF NOT EXISTS ${T} (
            id SERIAL PRIMARY KEY, wallet TEXT NOT NULL, provider TEXT, tx_type TEXT NOT NULL, sender_name TEXT, party_account TEXT,
            amount NUMERIC(14,2) NOT NULL, fee NUMERIC(14,2), ref_no TEXT NOT NULL, raw_sms TEXT, status TEXT NOT NULL DEFAULT 'Unused',
            category TEXT, balance NUMERIC, agent_id INTEGER, claimed_by TEXT, claimed_txn_id TEXT, claimed_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), UNIQUE (wallet, ref_no))`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_wt_locked ON ${T} (amount) WHERE status = 'Sent_Locked'`);
        await pool.query(`CREATE INDEX IF NOT EXISTS idx_wt_ref ON ${T} (ref_no)`);
        await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_wt_wid ON ${T} (claimed_txn_id) WHERE status = 'Payout_Verified'`);
    })().catch((e) => { ready = null; throw e; }));
    schema().catch((e) => console.error('wallet schema:', e.message));
    setInterval(() => pool.query(`DELETE FROM ${T} WHERE created_at < NOW() - ($1 || ' days')::interval AND status <> 'Sent_Locked'`, [String(RET)]).catch(() => {}), 864e5).unref();

    // waiters: verify waits briefly for a late SMS
    const wt = new Map();
    const waitFor = (key, ms) => new Promise((res) => {
        if (!key || ms <= 0 || wt.size > 200) return res(false);
        const set = wt.get(key) || new Set();
        const f = (v) => { clearTimeout(t); set.delete(f); if (!set.size) wt.delete(key); res(v); };
        const t = setTimeout(() => f(false), ms);
        set.add(f); wt.set(key, set);
    });
    const wake = (key) => { const s = wt.get(key); if (s) [...s].forEach((f) => f(true)); };

    const nameScore = (req, cand) => {
        let s = d.scoreName(req, cand);
        if (String(cand || '').trim().split(/\s+/).length >= 2) s = Math.max(s, d.scoreName(cand, req) * 0.95);   // wallet SMS often truncates names
        return s;
    };
    const tail = (s) => (String(s || '').match(/(\d+)\s*$/) || [, ''])[1];
    const acctMatch = (a, b) => { const x = tail(a), y = tail(b), n = Math.min(x.length, y.length, 4); return n >= 3 && x.slice(-n) === y.slice(-n); };
    const wrap = (fn) => async (req, res, next) => { try { await fn(req, res, next); } catch (e) { console.error('wallets:', e.message); if (!res.headersSent) res.status(500).json({ status: 'Database_Error' }); } };

    // ---- 1. SMS webhook (wallet SMS handled here, everything else falls through) ----
    const webhook = wrap(async (req, res, next) => {
        const q = { ...req.query, ...bodyOf(req) };
        const message = q.message || q.raw_sms;
        if (!message) return next();
        const p = parseWalletSms(message, q.sender);
        if (!p) return next();
        const token = str(q.token);
        let agent = null;
        if (!d.isOwnerToken(token)) {
            agent = await d.findAgentByToken(token);
            if (!agent) return res.status(401).json({ status: 'Unauthorized' });
        }
        if (p.ignore) return res.json({ status: 'Ignored', reason: p.ignore, bank: p.label });
        if (!p.ref) return res.json({ status: 'Ignored', reason: 'Missing Ref', bank: p.label });
        if (!p.amount) return res.json({ status: 'Ignored', reason: 'Missing Amount', bank: p.label });
        await schema();
        if (!agent && p.isIncoming) agent = await d.findAgentByMsg(p.msg).catch(() => null);
        const eligible = !NON_HB.includes(p.category);
        const txType = p.isIncoming ? 'Received' : 'Transferred';
        const status = !eligible ? 'Audit_Only' : p.isIncoming ? 'Unused' : 'Sent_Locked';
        const r = await pool.query(
            `INSERT INTO ${T} (wallet, provider, tx_type, sender_name, party_account, amount, fee, ref_no, raw_sms, status, category, balance, agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ON CONFLICT DO NOTHING RETURNING id`,
            [p.wallet, p.provider, txType, p.party, p.account, p.amount, p.fee, p.ref, p.msg, status, p.category, p.balance, agent ? agent.id : null]);
        const base = { bank: p.label, provider: p.provider, type: txType, category: p.category, amount: p.amount, fee: p.fee, balance: p.balance,
            party: p.party, party_account: p.account, agent: agent ? agent.name : 'Owner' };
        if (!r.rows.length) return res.json({ status: 'Duplicate', ref: p.ref, ...base });
        wake(p.ref);
        return res.json({ status: 'Saved', ref: p.ref, ...base });
    });
    app.get('/webhook/sms', webhook);
    app.post('/webhook/sms', webhook);

    // ---- 2. Deposit verify: /api/verify?token=..&ref=REF&amount=100[&wallet=ebirr] ----
    app.get('/api/verify', wrap(async (req, res, next) => {
        if (isMainBank(req.query.wallet) || isMainBank(req.query.bank)) return next();   // explicit cbe/telebirr -> main server
        if (!d.authVerify(req, res)) return;
        const text = str(req.query.sms || req.query.text || req.query.ref);
        const ref = refFrom(text);
        if (!ref) return next();
        const parsed = text.length > 30 ? parseWalletSms(text) : null;
        const wf = walletKey(req.query.wallet || req.query.bank) || (parsed && parsed.wallet) || null;
        let expected = parseFloat(req.query.amount);
        if (isNaN(expected) && parsed && parsed.amount) expected = parsed.amount;
        if (isNaN(expected) || expected <= 0) return next();
        await schema();
        const find = async () => (await pool.query(`SELECT * FROM ${T} WHERE ref_no=$1 ${wf ? 'AND wallet=$2' : ''} ORDER BY id DESC LIMIT 1`, wf ? [ref, wf] : [ref])).rows[0];
        let row = await find();
        if (!row && wf) {
            const w = req.query.wait !== undefined ? clamp(parseInt(req.query.wait) || 0, 0, 20) : WAIT;
            if (await waitFor(ref, w * 1000)) row = await find();
        }
        if (!row) return wf ? res.json({ status: 'Pending', bank: WALLETS[wf] }) : next();
        const by = str(req.query.username || req.query.claimed_by).slice(0, 100) || null;
        const txn = str(req.query.txn_id || req.query.claimed_txn_id).slice(0, 100) || null;
        const bank = WALLETS[row.wallet];
        const u = await pool.query(
            `UPDATE ${T} SET status='Used', claimed_by=$3, claimed_txn_id=$4, claimed_at=NOW()
             WHERE id=$1 AND tx_type='Received' AND status='Unused' AND COALESCE(category,'Received') NOT IN ${NON} AND ABS(amount-$2) < 0.01
             RETURNING amount, ref_no, sender_name, agent_id`, [row.id, expected, by, txn]);
        if (u.rows.length) {
            const x = u.rows[0], nm = await d.nameMap();
            return res.json({ status: 'Verified', bank, wallet: row.wallet, amount: parseFloat(x.amount), ref_no: x.ref_no, from_to: x.sender_name,
                agent: nm(x.agent_id), agent_id: x.agent_id || null, claimed_by: by });
        }
        if (row.tx_type !== 'Received' || NON_HB.includes(row.category)) return res.json({ status: 'Invalid_Transaction_Type', bank });
        if (row.status !== 'Unused') return res.json({ status: 'AlreadyUsed', bank });
        return res.json({ status: 'InvalidAmount', expected, actual: parseFloat(row.amount), bank });
    }));

    // ---- 3. Withdrawal verify: ref auto-detected; for name/account search pass bank=cbebirr|ebirr|mpesa ----
    const withdrawal = (lock) => wrap(async (req, res, next) => {
        const q0 = { ...req.query, ...bodyOf(req) };
        if (isMainBank(q0.wallet) || isMainBank(q0.bank)) return next();   // explicit cbe/telebirr -> main server
        if (!d.authVerify(req, res)) return;
        const q = { ...req.query, ...bodyOf(req) };
        const expected = parseFloat(q.amount);
        if (!(expected > 0)) return next();
        const ref = refFrom(q.ref), name = str(q.name || q.customer_name || q.full_name || q.recipient_name);
        const account = str(q.account || q.recipient || q.phone);
        const wid = str(q.withdrawal_id || q.txn_id).slice(0, 100) || null;
        const by = str(q.processed_by || q.username || q.claimed_by).slice(0, 100) || null;
        const wf = walletKey(q.wallet || q.bank);
        if (!ref && !wf) return next();
        await schema();
        if (wid) {   // already verified in the CBE/Telebirr tables -> let the original handler answer
            for (const t of ['cbe_transactions', 'telebirr_transactions']) {
                const x = await pool.query(`SELECT 1 FROM ${t} WHERE claimed_txn_id=$1 AND status='Payout_Verified' LIMIT 1`, [wid]);
                if (x.rows.length) return next();
            }
        }
        const nm = await d.nameMap();
        const body = (status, u, extra) => ({ status, bank: WALLETS[u.wallet], wallet: u.wallet, amount: parseFloat(u.amount), ref_no: u.ref_no, party: u.sender_name,
            agent: nm(u.agent_id), recipient_account: u.party_account || null, claimed_txn_id: u.claimed_txn_id || wid, ...extra });
        if (wid) {
            const p = await pool.query(`SELECT * FROM ${T} WHERE claimed_txn_id=$1 AND status='Payout_Verified' LIMIT 1`, [wid]);
            if (p.rows.length) return res.json(body('Payout_Verified', p.rows[0], { already_verified: true }));
        }
        let target = null;
        if (ref) {
            const f = await pool.query(`SELECT * FROM ${T} WHERE ref_no=$1 ${wf ? 'AND wallet=$2' : ''} ORDER BY id DESC LIMIT 1`, wf ? [ref, wf] : [ref]);
            if (!f.rows.length) return wf ? res.json({ status: 'Not_Found', bank: WALLETS[wf] }) : next();
            const row = f.rows[0], bank = WALLETS[row.wallet];
            if (NON_HB.includes(row.category) || row.tx_type !== 'Transferred') return res.json({ status: 'Invalid_Transaction_Type', bank });
            if (Math.abs(parseFloat(row.amount) - expected) >= 0.01) return res.json({ status: 'InvalidAmount', expected, actual: parseFloat(row.amount), bank });
            if (row.status === 'Payout_Verified') return res.json({ status: 'AlreadyVerified', bank, ref_no: row.ref_no, claimed_txn_id: row.claimed_txn_id });
            if (row.status !== 'Sent_Locked') return res.json({ status: 'Invalid_Status', actual_status: row.status, bank });
            target = { row, score: 1 };
        } else {
            if (!name && !account) return res.json({ status: 'Missing_Params', message: 'Provide ref OR name/account + amount' });
            const hours = clamp(parseInt(q.hours) || 72, 1, 720), agentF = q.agent_id ? parseInt(q.agent_id, 10) : null;
            const params = [expected, String(hours), wf];
            let extra = '';
            if (agentF !== null && !isNaN(agentF)) { params.push(agentF); extra = 'AND agent_id=$4'; }
            const r = await pool.query(`SELECT * FROM ${T} WHERE status='Sent_Locked' AND tx_type='Transferred' AND wallet=$3 AND ABS(amount-$1) < 0.01
                AND created_at >= NOW() - ($2 || ' hours')::interval ${extra} ORDER BY id DESC LIMIT 25`, params);
            let cands = [];
            for (const row of r.rows) {
                let score = name ? nameScore(name, row.sender_name) : 0;
                if (account && row.party_account) score = acctMatch(account, row.party_account) ? Math.min(1, (score || 0.8) + 0.2) : 0;
                else if (account && !name) score = 0;
                if (score >= 0.75) cands.push({ row, score });
            }
            if (!cands.length) return res.json({ status: 'Not_Found', amount: expected, looked_for_name: name || null, bank: WALLETS[wf] });
            const ts = (x) => new Date(x.row.created_at).getTime();
            cands.sort((a, b) => b.score - a.score || ts(b) - ts(a) || b.row.id - a.row.id);
            let top = cands.filter((x) => cands[0].score - x.score < 0.05);
            if (top.length > 1) {
                const names = new Set(top.map((x) => String(x.row.sender_name || '').toLowerCase().replace(/\s+/g, ' ').trim()));
                if (names.size === 1) top = [top[0]];   // same person: take the newest
                else return res.json({ status: 'Ambiguous', count: top.length, refs: top.slice(0, 5).map((x) => x.row.ref_no) });
            }
            target = top[0];
        }
        const sc = Number(target.score.toFixed(2));
        if (!lock) return res.json(body('Match_Found', target.row, { match_score: sc }));
        try {
            const u = await pool.query(`UPDATE ${T} SET status='Payout_Verified', claimed_txn_id=$2, claimed_by=$3, claimed_at=NOW()
                WHERE id=$1 AND tx_type='Transferred' AND status='Sent_Locked' RETURNING *`, [target.row.id, wid, by]);
            if (!u.rows.length) return res.json({ status: 'System_Busy', message: 'Payout was claimed concurrently; retry' });
            return res.json(body('Payout_Verified', u.rows[0], { match_score: sc }));
        } catch (e) {
            if (e.code === '23505') return res.json({ status: 'AlreadyVerified', bank: WALLETS[target.row.wallet] });
            throw e;
        }
    });
    app.get('/api/verify-withdrawal', withdrawal(true));
    app.post('/api/verify-withdrawal', withdrawal(true));
    app.post('/api/withdrawal-request', withdrawal(true));
    app.get('/api/check-withdrawal', withdrawal(false));

    // ---- 4. /api/check by ref, and wallets[] added to /api/recent ----
    app.get('/api/check', wrap(async (req, res, next) => {
        const role = await d.roleOf(req).catch(() => null);
        if (!role) return next();
        const ref = refFrom(req.query.sms || req.query.text || req.query.ref);
        if (!ref) return next();
        await schema();
        const r = await pool.query(`SELECT * FROM ${T} WHERE ref_no=$1 ${role.isOwner ? '' : 'AND agent_id=$2'} ORDER BY id DESC LIMIT 1`, role.isOwner ? [ref] : [ref, role.agentId]);
        if (!r.rows.length) return next();
        const x = r.rows[0], nm = await d.nameMap();
        return res.json({ status: 'Found', bank: WALLETS[x.wallet], wallet: x.wallet, provider: x.provider, type: x.tx_type, amount: parseFloat(x.amount),
            fee: x.fee != null ? parseFloat(x.fee) : null, ref_no: x.ref_no, party: x.sender_name, party_account: x.party_account, usage: x.status,
            category: x.category, balance: x.balance != null ? parseFloat(x.balance) : null, created_at: x.created_at, agent_id: x.agent_id || null,
            agent: nm(x.agent_id), claimed_by: x.claimed_by, claimed_txn_id: x.claimed_txn_id, claimed_at: x.claimed_at });
    }));
    app.get('/api/recent', async (req, res, next) => {
        try {
            const role = await d.roleOf(req).catch(() => null);
            if (!role) return next();
            await schema();
            const n = clamp(parseInt(req.query.limit) || 20, 1, 100);
            const r = await pool.query(`SELECT id, wallet, provider, tx_type, amount, fee, ref_no, sender_name, party_account, status, category, balance, agent_id,
                claimed_by, claimed_txn_id, claimed_at, created_at FROM ${T} ${role.isOwner ? '' : 'WHERE agent_id=$2'} ORDER BY id DESC LIMIT $1`,
                role.isOwner ? [n] : [n, role.agentId]);
            const nm = await d.nameMap();
            const rows = r.rows.map((x) => ({ ...x, bank: WALLETS[x.wallet], usage: x.status, agent: nm(x.agent_id) }));
            const orig = res.json.bind(res);
            res.json = (p) => orig(p && p.status === 'OK' ? { ...p, wallets: rows } : p);
        } catch (e) { console.error('wallets recent:', e.message); }
        next();
    });
    console.log('wallets plugin ready: CBEBirr, eBirr, M-Pesa');
};
module.exports.parseWalletSms = parseWalletSms;
module.exports.refFrom = refFrom;

// ---- in server.js, add this ONE line right before "// ===== 1. SMS WEBHOOK" ----
// require('./wallets')({ app, pool, str, clamp, bodyOf, scoreName, nameMap, authVerify, roleOf, isOwnerToken, findAgentByToken, findAgentByMsg, RETENTION_DAYS, VERIFY_WAIT });
