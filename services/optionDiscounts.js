/**
 * Automatic discount for students on a Fee Payment Option.
 *
 * A One Amount fee can carry "Discount for Annual-fee students (Rs)" - e.g.
 * BOOK KIT FEE Rs 2,000 for all students, with Rs 2,000 off for Annual-fee
 * students, so an annual student sees Rs 14,000 less Rs 2,000 = Rs 12,000.
 *
 *  - fee_structure.option_discount_for : "Annual" | "Monthly" | NULL
 *  - fee_structure.option_discount     : amount off (flat, in Rs)
 *
 * The discount is stored as an ordinary fee_discounts row with the reason
 * AUTO_REASON, so every screen and report already counts it. This sync adds,
 * updates or removes ONLY those automatic rows; a discount staff entered by
 * hand (any other reason) is never touched. Payments are never touched.
 *
 * Run it whenever a student's option or Level changes (it is called from
 * assignExplicitOrActivePlans, which every student save/import already uses)
 * and whenever a fee's discount or "who pays" setting changes.
 */
const db = require("../config/database");
const { feeAppliesToStudent } = require("./feeOption");

const AUTO_REASON = "Annual/Monthly fee option discount (automatic)";

const all = (sql, p = []) => new Promise((res, rej) => db.all(sql, p, (e, r) => e ? rej(e) : res(r)));
const get = (sql, p = []) => new Promise((res, rej) => db.get(sql, p, (e, r) => e ? rej(e) : res(r)));
const run = (sql, p = []) => new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); }));

async function syncOptionDiscountsForStudent(studentId, schoolId) {
    const s = await get("SELECT id, level_id, class_id, fee_option FROM students WHERE id=? AND school_id=?", [studentId, schoolId]);
    if (!s) return { added: 0, removed: 0 };

    const items = await all(
        `SELECT id, amount, applies_to, option_discount_for, option_discount FROM fee_structure
         WHERE school_id=? AND student_id IS NULL AND COALESCE(option_discount, 0) > 0
           AND ((level_id IS NOT NULL AND level_id = ?) OR (class_id IS NOT NULL AND class_id = ?)
                OR (level_id IS NULL AND class_id IS NULL))`,
        [schoolId, s.level_id, s.class_id]);

    const wanted = new Map(); // fee_structure_id -> amount
    for (const it of items) {
        if (s.fee_option && it.option_discount_for === s.fee_option && feeAppliesToStudent(it, s)) {
            wanted.set(it.id, Math.min(Number(it.option_discount), Number(it.amount)));
        }
    }

    const existing = await all("SELECT id, fee_structure_id, discount_type, discount_value, reason FROM fee_discounts WHERE student_id=? AND school_id=?", [s.id, schoolId]);
    let added = 0, removed = 0;

    for (const d of existing) {
        if (d.reason === AUTO_REASON && !wanted.has(d.fee_structure_id)) {
            await run("DELETE FROM fee_discounts WHERE id=?", [d.id]);
            removed++;
        }
    }
    for (const [fsId, amount] of wanted) {
        const d = existing.find(x => x.fee_structure_id === fsId);
        if (!d) {
            await run(
                `INSERT INTO fee_discounts (student_id, fee_structure_id, discount_type, discount_value, reason, school_id)
                 VALUES (?,?, 'FLAT', ?, ?, ?)`, [s.id, fsId, amount, AUTO_REASON, schoolId]);
            added++;
        } else if (d.reason === AUTO_REASON && (d.discount_type !== "FLAT" || Number(d.discount_value) !== amount)) {
            await run("UPDATE fee_discounts SET discount_type='FLAT', discount_value=? WHERE id=?", [amount, d.id]);
        }
        // a discount entered by hand on this fee is left exactly as it is
    }
    return { added, removed };
}

async function syncOptionDiscountsForSchool(schoolId) {
    const students = await all("SELECT id FROM students WHERE school_id=?", [schoolId]);
    let added = 0, removed = 0;
    for (const s of students) {
        const r = await syncOptionDiscountsForStudent(s.id, schoolId);
        added += r.added; removed += r.removed;
    }
    return { added, removed };
}

module.exports = { AUTO_REASON, syncOptionDiscountsForStudent, syncOptionDiscountsForSchool };
