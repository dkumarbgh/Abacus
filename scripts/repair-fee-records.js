/**
 * Repair one school's fee records after setup mistakes, driven by a
 * decisions file (JSON). ONE transaction; without --apply it is rolled back,
 * so the preview shows exactly what would happen and saves nothing.
 *
 *   node scripts/repair-fee-records.js <decisions.json>            (preview)
 *   node scripts/repair-fee-records.js <decisions.json> --apply
 *
 * The decisions file can say:
 *   restore_categories    {"<id>": "<name>"}  re-create fee categories that were
 *                          deleted while fees/payments still used them (same id,
 *                          so those fees and payments show again)
 *   who_pays              {"<FEE CATEGORY>": {"for": "All"|"Annual"|"Monthly",
 *                          "annual_discount": <Rs>}} for One Amount fees and plans
 *   delete_students       [{"id", "name", "duplicate_of"}]  duplicates created by an
 *                          import: the student, their payments, discounts and
 *                          installments are removed (stops if they have attendance
 *                          or exam marks)
 *   delete_receipts       [{"receipt", "why"}]  duplicate payments to remove
 *   student_corrections   [{"id", "name", "set": {date_of_joining, level, fee_option}}]
 *   apply_student_corrections  true/false (default false)
 *   default_option        option for students with none (e.g. "Monthly")
 *
 * Afterwards every student's installments and automatic discounts are
 * re-synced (old-Level unpaid months removed, missing months added). Paid
 * or hand-discounted installments are never removed.
 *
 * Take a full backup first and stop the app while it runs:
 *   pm2 stop iqplus   ...   pm2 start iqplus
 */
require("dotenv").config();
const fs = require("fs");
const db = require("../config/database");
const { assignExplicitOrActivePlans } = require("../services/feePlanGenerator");
const { normalizeFeeOption, feeAppliesToStudent } = require("../services/feeOption");
const { computeNetAmount } = require("../services/feeCalc");

const file = process.argv[2];
const apply = process.argv.includes("--apply");
const run = (sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); }));
const get = (sql, p = []) => new Promise((res, rej) => db.get(sql, p, (e, r) => e ? rej(e) : res(r)));
const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => e ? rej(e) : res(r)));
const rupees = (n) => "Rs " + Math.round(n).toLocaleString("en-IN");

async function summary(schoolId) {
    const students = await all("SELECT * FROM students WHERE school_id=? ORDER BY id", [schoolId]);
    const items = await all("SELECT * FROM fee_structure WHERE school_id=?", [schoolId]);
    const cats = new Set((await all("SELECT id FROM fee_categories")).map(c => c.id));
    const pays = await all("SELECT * FROM fee_payments WHERE school_id=?", [schoolId]);
    const discs = await all("SELECT * FROM fee_discounts WHERE school_id=?", [schoolId]);
    const money = new Set([...pays, ...discs].map(x => x.student_id + "|" + x.fee_structure_id));
    const today = new Date().toISOString().slice(0, 10);
    const rows = []; let T = 0, P = 0, B = 0, DN = 0, hiddenPaid = 0;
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
            if (!cats.has(fs.fee_category_id)) { hiddenPaid += p; continue; } // the app can't show these
            total += net; paid += p; due += Math.max(net - p, 0); excess += Math.max(p - net, 0);
            const dd = fs.due_date || s.fee_due_date || s.date_of_joining;
            if (!dd || dd <= today) dueNow += Math.max(net - p, 0);
        }
        const bal = Math.max(due - excess, 0);
        const dn = Math.max(dueNow - excess, 0);
        T += total; P += paid; B += bal; DN += dn;
        rows.push({ s, total, paid, bal, dueNow: dn });
    }
    return { rows, T, P, B, DN, hiddenPaid, payCount: pays.length, payTotal: pays.reduce((a, x) => a + x.amount_paid, 0) };
}
const line = (t, sm) => console.log(`${t}: Total ${rupees(sm.T)} | Collected ${rupees(sm.P)} | Balance ${rupees(sm.B)} | Due as of today ${rupees(sm.DN)}` +
    `   [${sm.payCount} payments, ${rupees(sm.payTotal)} recorded${sm.hiddenPaid ? `; ${rupees(sm.hiddenPaid)} of them NOT shown in reports (deleted category)` : ""}]`);

async function main() {
    await db.ready;
    if (!file) throw new Error("Give the decisions file, e.g. node scripts/repair-fee-records.js repair.json");
    const dec = JSON.parse(fs.readFileSync(file, "utf8"));
    const schoolId = Number(dec.school_id);
    const school = await get("SELECT id, name FROM schools WHERE id=?", [schoolId]);
    if (!school) throw new Error(`No school with id ${schoolId}`);
    console.log(`School ${school.id}: "${school.name.trim()}"   (${apply ? "APPLYING" : "PREVIEW - nothing will be saved"})\n`);

    const before = await summary(schoolId);
    line("Before", before);

    await run("BEGIN IMMEDIATE");
    try {
        // 1. Restore deleted categories (same id, so everything using them shows again).
        for (const [id, name] of Object.entries(dec.restore_categories || {})) {
            const exists = await get("SELECT id, fee_name FROM fee_categories WHERE id=?", [id]);
            if (exists) { console.log(`Category ${id} already exists ("${exists.fee_name}") - left as is`); continue; }
            const clash = await get("SELECT id FROM fee_categories WHERE school_id=? AND LOWER(TRIM(fee_name))=LOWER(TRIM(?))", [schoolId, name]);
            if (clash) throw new Error(`A category called "${name}" already exists (id ${clash.id}) - rename it first`);
            await run("INSERT INTO fee_categories (id, fee_name, school_id) VALUES (?,?,?)", [id, name, schoolId]);
            const used = await get("SELECT (SELECT COUNT(*) FROM fee_structure WHERE fee_category_id=?) f, (SELECT COUNT(*) FROM fee_plans WHERE fee_category_id=?) p", [id, id]);
            console.log(`Restored category "${name}" (id ${id}): used by ${used.f} fee item(s) and ${used.p} plan(s)`);
        }

        // 2. Which students pay each fee, and the automatic Annual-fee discount.
        for (const [cat, w] of Object.entries(dec.who_pays || {})) {
            const fc = await get("SELECT id FROM fee_categories WHERE school_id=? AND LOWER(TRIM(fee_name))=LOWER(TRIM(?))", [schoolId, cat]);
            if (!fc) throw new Error(`No fee category "${cat}"`);
            const forVal = normalizeFeeOption(w.for);
            if (forVal === undefined) throw new Error(`"${w.for}" isn't All, Annual or Monthly`);
            const disc = Number(w.annual_discount) > 0 ? Number(w.annual_discount) : null;
            const a = await run(`UPDATE fee_structure SET applies_to=?, option_discount_for=?, option_discount=? WHERE school_id=? AND fee_category_id=? AND student_id IS NULL`,
                [forVal, disc ? "Annual" : null, disc, schoolId, fc.id]);
            const b = await run("UPDATE fee_plans SET applies_to=? WHERE school_id=? AND fee_category_id=?", [forVal, schoolId, fc.id]);
            console.log(`${cat}: for ${forVal || "All"} students${disc ? `, ${rupees(disc)} off for Annual-fee students` : ""} (${a.changes} fee item(s), ${b.changes} plan(s))`);
        }

        // 3. Remove duplicate students created by an import.
        for (const d of dec.delete_students || []) {
            const st = await get("SELECT id, name FROM students WHERE id=? AND school_id=?", [d.id, schoolId]);
            if (!st) { console.log(`Student ${d.id} not found - skipped`); continue; }
            const keep = await get("SELECT id, name FROM students WHERE id=? AND school_id=?", [d.duplicate_of, schoolId]);
            if (!keep) throw new Error(`Student ${d.id} "${st.name}": the student it duplicates (${d.duplicate_of}) doesn't exist - stopping`);
            const att = await get("SELECT COUNT(*) n FROM attendance WHERE student_id=?", [st.id]);
            const marks = await get("SELECT COUNT(*) n FROM sqlite_master WHERE name='exam_results'");
            const ex = marks.n ? await get("SELECT COUNT(*) n FROM exam_results WHERE student_id=?", [st.id]) : { n: 0 };
            if (att.n || ex.n) throw new Error(`"${st.name}" has ${att.n} attendance and ${ex.n} exam record(s) - merge by hand, stopping`);
            const p = await get("SELECT COUNT(*) n, COALESCE(SUM(amount_paid),0) s FROM fee_payments WHERE student_id=?", [st.id]);
            const full = await get("SELECT * FROM students WHERE id=?", [st.id]);
            await run("DELETE FROM fee_payments WHERE student_id=?", [st.id]);
            await run("DELETE FROM fee_discounts WHERE student_id=?", [st.id]);
            await run("DELETE FROM fee_structure WHERE student_id=?", [st.id]);
            await run("DELETE FROM students WHERE id=?", [st.id]);
            console.log(`Removed duplicate student "${st.name}" (copy of "${keep.name}") and their ${p.n} payment(s), ${rupees(p.s)}`);
            if (d.copy_details) {
                // The import's copy carries the institute's full profile (batch,
                // parents, phones, roll number...): keep it on the original.
                const skip = new Set(["id", "school_id", "created_at", "fee_plan_id", "fee_option", "fee_due_date"]);
                const cols = Object.keys(full).filter(c => !skip.has(c) && full[c] !== null && full[c] !== "");
                if (cols.length) {
                    await run(`UPDATE students SET ${cols.map(c => `${c}=?`).join(", ")} WHERE id=?`, [...cols.map(c => full[c]), keep.id]);
                    console.log(`  copied ${cols.length} details (name, roll number, batch, parents, phones...) onto "${keep.name}" -> now "${full.name}" (${full.admission_no})`);
                }
            }
        }

        // 4. Remove duplicate payments.
        let rc = 0, rs = 0;
        for (const r of dec.delete_receipts || []) {
            const p = await get("SELECT p.id, p.amount_paid, s.name FROM fee_payments p JOIN students s ON s.id=p.student_id WHERE p.school_id=? AND p.receipt_no=?", [schoolId, r.receipt]);
            if (!p) throw new Error(`Receipt ${r.receipt} not found - stopping, nothing changed`);
            await run("DELETE FROM fee_payments WHERE id=?", [p.id]);
            rc++; rs += p.amount_paid;
            console.log(`  removed ${r.receipt.padEnd(10)} ${p.name.padEnd(22)} ${rupees(p.amount_paid).padStart(9)}  - ${r.why}`);
        }
        if (rc) console.log(`Removed ${rc} duplicate payment(s), ${rupees(rs)}`);

        // 5. Student corrections (only when switched on).
        if (dec.apply_student_corrections) {
            const levels = await all("SELECT id, name FROM lookup_items WHERE school_id=? AND list_type='level'", [schoolId]);
            for (const c of dec.student_corrections || []) {
                const st = await get("SELECT * FROM students WHERE id=? AND school_id=?", [c.id, schoolId]);
                if (!st) throw new Error(`Student ${c.id} not found`);
                const set = c.set || {};
                let lv = st.level_id;
                if (set.level) { const l = levels.find(x => x.name.trim().toLowerCase() === String(set.level).trim().toLowerCase()); if (!l) throw new Error(`No Level "${set.level}"`); lv = l.id; }
                await run("UPDATE students SET date_of_joining=?, level_id=?, fee_option=? WHERE id=?",
                    [set.date_of_joining || st.date_of_joining, lv, set.fee_option !== undefined ? set.fee_option : st.fee_option, st.id]);
                console.log(`  corrected ${st.name}: ${JSON.stringify(set)}`);
            }
        } else if ((dec.student_corrections || []).length) {
            console.log(`Student corrections: ${dec.student_corrections.length} listed but NOT applied (apply_student_corrections is off)`);
        }
        if (dec.default_option) {
            const r = await run("UPDATE students SET fee_option=? WHERE school_id=? AND COALESCE(fee_option,'')=''", [dec.default_option, schoolId]);
            if (r.changes) console.log(`${r.changes} student(s) with no Fee Payment Option set to ${dec.default_option}`);
        }

        // 6. Re-sync installments and automatic discounts.
        const cntBefore = (await get("SELECT COUNT(*) n FROM fee_structure WHERE school_id=? AND student_id IS NOT NULL", [schoolId])).n;
        for (const s of await all("SELECT id, fee_plan_id FROM students WHERE school_id=?", [schoolId])) await assignExplicitOrActivePlans(s.id, schoolId, s.fee_plan_id);
        let cntAfter = (await get("SELECT COUNT(*) n FROM fee_structure WHERE school_id=? AND student_id IS NOT NULL", [schoolId])).n;
        console.log(`Installments re-synced: ${cntBefore} -> ${cntAfter}`);

        // 7. A month paid twice (two rows for the same month and fee, e.g. one
        //    from the old Level's plan): move the payment on the extra row to
        //    the student's earliest month still owed, then drop the empty row.
        const doubles = await all(
            `SELECT student_id, fee_category_id, installment_label FROM fee_structure
             WHERE school_id=? AND student_id IS NOT NULL AND installment_label IS NOT NULL
             GROUP BY student_id, fee_category_id, installment_label HAVING COUNT(*) > 1`, [schoolId]);
        for (const d of doubles) {
            const st = await get("SELECT id, name, level_id FROM students WHERE id=?", [d.student_id]);
            const rows = await all(
                `SELECT fs.id, fs.fee_plan_id, (SELECT level_id FROM fee_plans WHERE id=fs.fee_plan_id) AS plan_level FROM fee_structure fs
                 WHERE fs.student_id=? AND fs.fee_category_id=? AND fs.installment_label=? ORDER BY fs.id`,
                [d.student_id, d.fee_category_id, d.installment_label]);
            const keep = rows.find(r => r.plan_level === st.level_id) || rows[0];
            for (const extra of rows.filter(r => r.id !== keep.id)) {
                const ps = await all("SELECT id, amount_paid, receipt_no FROM fee_payments WHERE fee_structure_id=?", [extra.id]);
                for (const p of ps) {
                    const owed = await get(
                        `SELECT fs.id, fs.installment_label FROM fee_structure fs
                         WHERE fs.student_id=? AND fs.fee_category_id=? AND fs.id <> ?
                           AND fs.amount - COALESCE((SELECT SUM(amount_paid) FROM fee_payments WHERE fee_structure_id=fs.id),0) >= ?
                           AND NOT EXISTS (SELECT 1 FROM fee_discounts WHERE fee_structure_id=fs.id)
                         ORDER BY COALESCE(fs.due_date,''), fs.id LIMIT 1`, [d.student_id, d.fee_category_id, extra.id, p.amount_paid]);
                    if (!owed) { console.log(`  ${st.name}: ${p.receipt_no} on a second ${d.installment_label} - no month left to move it to, kept`); continue; }
                    await run("UPDATE fee_payments SET fee_structure_id=? WHERE id=?", [owed.id, p.id]);
                    console.log(`  ${st.name}: ${p.receipt_no} (${rupees(p.amount_paid)}) was on a second ${d.installment_label} row - moved to ${owed.installment_label}`);
                }
                const left = await get("SELECT (SELECT COUNT(*) FROM fee_payments WHERE fee_structure_id=?) + (SELECT COUNT(*) FROM fee_discounts WHERE fee_structure_id=?) AS n", [extra.id, extra.id]);
                if (!left.n) await run("DELETE FROM fee_structure WHERE id=?", [extra.id]);
            }
        }
        if (doubles.length) {
            for (const s of await all("SELECT id, fee_plan_id FROM students WHERE school_id=?", [schoolId])) await assignExplicitOrActivePlans(s.id, schoolId, s.fee_plan_id);
            cntAfter = (await get("SELECT COUNT(*) n FROM fee_structure WHERE school_id=? AND student_id IS NOT NULL", [schoolId])).n;
            console.log(`Months paid twice fixed: ${doubles.length}; installments now ${cntAfter}`);
        }

        const after = await summary(schoolId);
        console.log("");
        line("After ", after);
        console.log("\nPer student (after):");
        for (const r of after.rows) {
            console.log(`  ${String(r.s.admission_no || "").padEnd(8)} ${r.s.name.padEnd(24)} ${(r.s.fee_option || "-").padEnd(8)} Total ${rupees(r.total).padStart(10)}  Paid ${rupees(r.paid).padStart(9)}  Balance ${rupees(r.bal).padStart(10)}  Due now ${rupees(r.dueNow).padStart(9)}`);
        }
        if ((dec.keep_to_confirm || []).length) {
            console.log("\nKept, to be confirmed by the institute:");
            dec.keep_to_confirm.forEach(k => console.log("  - " + k));
        }

        if (apply) {
            await run(`INSERT INTO audit_logs (school_id, user_name, entity_type, entity_name, action, details) VALUES (?, 'System (repair-fee-records)', 'Fee Payment', 'Fee records', 'Updated', ?)`,
                [schoolId, `Repair from ${file}. Before: collected ${rupees(before.P)} shown (${rupees(before.payTotal)} recorded). After: collected ${rupees(after.P)}, balance ${rupees(after.B)}.`]);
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
