// One-off fix for SIDDHARTHANAGAR (school 3) from the institute's answers of 9 Dec 2026.
//   1) Dhanvitha P (SN-0010): on 2 Oct she paid Rs 1,000 twice - for October AND November.
//      The second one (RCPT-0281) was wrongly removed as a duplicate; record it again on November 2026.
//   2) Vihaan Rayan (SN-0024): took admission 27 Aug but classes and fees start from October.
//      Fee months become October 2026 - September 2027 (still 12 months); his payments move to
//      the earliest months in date order. Join date set to 1 Oct 2026 (fee start).
//   3) Nihal (SN-0002): paid nothing at Siddharthanagar; his earlier fee (GS centre) was valid till
//      end of October. Annual fee due date set to 1 Nov 2026.
// Preview by default; add --apply to save. Safe to run twice (already-done steps are skipped).
require("dotenv").config();
const db = require("../config/database");
const { feeAppliesToStudent } = require("../services/feeOption");
const { computeNetAmount } = require("../services/feeCalc");

const apply = process.argv.includes("--apply");
const SCHOOL = 3;
const run = (sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); }));
const get = (sql, p = []) => new Promise((res, rej) => db.get(sql, p, (e, r) => e ? rej(e) : res(r)));
const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => e ? rej(e) : res(r)));
const rupees = (n) => "Rs " + Math.round(n).toLocaleString("en-IN");
const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];

async function summary() {
    const students = await all("SELECT * FROM students WHERE school_id=? ORDER BY id", [SCHOOL]);
    const items = await all("SELECT * FROM fee_structure WHERE school_id=?", [SCHOOL]);
    const pays = await all("SELECT * FROM fee_payments WHERE school_id=?", [SCHOOL]);
    const discs = await all("SELECT * FROM fee_discounts WHERE school_id=?", [SCHOOL]);
    const money = new Set([...pays, ...discs].map(x => x.student_id + "|" + x.fee_structure_id));
    const today = new Date().toISOString().slice(0, 10);
    const rows = {}; let T = 0, P = 0, B = 0, DN = 0;
    for (const s of students) {
        const mine = items.filter(fs =>
            ((fs.student_id == null && fs.class_id != null && fs.class_id === s.class_id) ||
             (fs.student_id == null && fs.level_id != null && fs.level_id === s.level_id) ||
             fs.student_id === s.id) &&
            (feeAppliesToStudent(fs, s) || money.has(s.id + "|" + fs.id)));
        let total = 0, paid = 0, due = 0, excess = 0, dueNow = 0;
        for (const fs of mine) {
            const d = discs.find(x => x.student_id === s.id && x.fee_structure_id === fs.id);
            const net = computeNetAmount(fs.amount, d);
            const p = pays.filter(x => x.student_id === s.id && x.fee_structure_id === fs.id).reduce((a, x) => a + x.amount_paid, 0);
            total += net; paid += p; due += Math.max(net - p, 0); excess += Math.max(p - net, 0);
            const dd = fs.due_date || s.fee_due_date || s.date_of_joining;
            if (!dd || dd <= today) dueNow += Math.max(net - p, 0);
        }
        const bal = Math.max(due - excess, 0), dn = Math.max(dueNow - excess, 0);
        T += total; P += paid; B += bal; DN += dn;
        rows[s.admission_no] = { name: s.name, total, paid, bal, dn };
    }
    return { rows, T, P, B, DN };
}
const line = (t, sm) => console.log(`${t}: Total ${rupees(sm.T)} | Collected ${rupees(sm.P)} | Balance ${rupees(sm.B)} | Due as of today ${rupees(sm.DN)}`);

async function student(adm, namePrefix) {
    const s = await get("SELECT * FROM students WHERE school_id=? AND admission_no=?", [SCHOOL, adm]);
    if (!s || !s.name.toUpperCase().startsWith(namePrefix)) throw new Error(`${adm} is not ${namePrefix} - stopping, nothing changed`);
    return s;
}

async function main() {
    await db.ready;
    console.log(`SIDDHARTHANAGAR - institute answers of 9 Dec   (${apply ? "APPLYING" : "PREVIEW - nothing will be saved"})\n`);
    const before = await summary();
    line("Before", before);
    await run("BEGIN IMMEDIATE");
    try {
        // 1) Dhanvitha - November paid on 2 Oct
        const dh = await student("SN-0010", "DHANVITH");
        const nov = await get("SELECT * FROM fee_structure WHERE school_id=? AND student_id=? AND installment_label='November 2026'", [SCHOOL, dh.id]);
        if (!nov) throw new Error("Dhanvitha has no November 2026 row - stopping");
        const novPaid = await get("SELECT COUNT(*) n FROM fee_payments WHERE fee_structure_id=? AND student_id=?", [nov.id, dh.id]);
        const r281 = await get("SELECT id FROM fee_payments WHERE school_id=? AND receipt_no='RCPT-0281'", [SCHOOL]);
        if (novPaid.n || r281) console.log("1) Dhanvitha: November already paid - skipped");
        else {
            await run("INSERT INTO fee_payments (student_id, fee_structure_id, amount_paid, payment_date, mode, receipt_no, remarks, school_id) VALUES (?,?,?,?,?,?,?,?)",
                [dh.id, nov.id, 1000, "2026-10-02", "Online", "RCPT-0281", "Paid on 2 Oct together with October (institute confirmed 9 Dec)", SCHOOL]);
            console.log("1) Dhanvitha: Rs 1,000 paid 2 Oct recorded for November 2026 (RCPT-0281)");
        }

        // 2) Vihaan - fee months October 2026 to September 2027
        const vi = await student("SN-0024", "VIHAAN");
        const START = "2026-10-01";
        if (vi.date_of_joining === START) console.log("2) Vihaan: already starts in October - skipped");
        else {
            const rows = await all(`SELECT * FROM fee_structure WHERE school_id=? AND student_id=? AND fee_plan_id IS NOT NULL ORDER BY due_date, id`, [SCHOOL, vi.id]);
            if (rows.length !== 12) throw new Error(`Vihaan has ${rows.length} monthly rows, expected 12 - stopping`);
            const ids = rows.map(r => r.id);
            const q = ids.map(() => "?").join(",");
            const d = await get(`SELECT COUNT(*) n FROM fee_discounts WHERE fee_structure_id IN (${q})`, ids);
            if (d.n) throw new Error("Vihaan has a discount on a monthly row - stopping");
            for (let i = 0; i < 12; i++) {
                const m = (9 + i) % 12, y = 2026 + Math.floor((9 + i) / 12);
                const due = `${y}-${String(m + 1).padStart(2, "0")}-01`;
                await run("UPDATE fee_structure SET installment_label=?, due_date=? WHERE id=?", [`${MONTHS[m]} ${y}`, due, rows[i].id]);
            }
            const pays = await all(`SELECT * FROM fee_payments WHERE student_id=? AND fee_structure_id IN (${q}) ORDER BY payment_date, id`, [vi.id, ...ids]);
            for (let i = 0; i < pays.length; i++) await run("UPDATE fee_payments SET fee_structure_id=? WHERE id=?", [rows[i].id, pays[i].id]);
            await run("UPDATE students SET date_of_joining=? WHERE id=?", [START, vi.id]);
            console.log(`2) Vihaan: fee months now October 2026 - September 2027; join date 1 Oct 2026`);
            pays.forEach((p, i) => console.log(`     ${p.receipt_no} Rs ${p.amount_paid} paid ${p.payment_date} -> ${MONTHS[(9 + i) % 12]} ${2026 + Math.floor((9 + i) / 12)}`));
        }

        // 3) Nihal - annual fee due from 1 Nov 2026
        const ni = await student("SN-0002", "NIHAL");
        if (ni.fee_due_date === "2026-11-01") console.log("3) Nihal: due date already 1 Nov 2026 - skipped");
        else {
            await run("UPDATE students SET fee_due_date='2026-11-01' WHERE id=?", [ni.id]);
            console.log("3) Nihal: annual fee due date set to 1 Nov 2026 (earlier fee at GS centre valid till end of October)");
        }

        const after = await summary();
        console.log("");
        line("After ", after);
        for (const adm of ["SN-0010", "SN-0024", "SN-0002"]) {
            const r = after.rows[adm];
            console.log(`  ${adm}  ${r.name.padEnd(14)} Total ${rupees(r.total)}  Paid ${rupees(r.paid)}  Balance ${rupees(r.bal)}  Due now ${rupees(r.dn)}`);
        }
        if (apply) {
            await run(`INSERT INTO audit_logs (school_id, user_name, entity_type, entity_name, action, details) VALUES (?, 'System (fix-sn-answers-dec9)', 'Fee Payment', 'Fee records', 'Updated', ?)`,
                [SCHOOL, `Institute answers 9 Dec: Dhanvitha November paid 2 Oct; Vihaan fees from October; Nihal annual due 1 Nov. Collected ${rupees(after.P)}, balance ${rupees(after.B)}.`]);
            await run("COMMIT");
            console.log("\nSaved.");
        } else {
            await run("ROLLBACK");
            console.log("\nPreview only - nothing was saved. Add --apply to the same command to do it.");
        }
    } catch (e) {
        await run("ROLLBACK").catch(() => {});
        throw e;
    }
}
main().then(() => process.exit(0)).catch(e => { console.error("ERROR:", e.message); process.exit(1); });
