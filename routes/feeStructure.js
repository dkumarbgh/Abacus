const express = require("express");
const router = express.Router();
const db = require("../config/database");
const { requireLogin } = require("../middleware/auth");
const { requireCapability } = require("../services/capabilities");
const { getSimpleFeeMode } = require("../services/schoolSettings");
const { logChange } = require("../services/auditLog");
const { assignPlanToLevel } = require("../services/feePlanGenerator");
const { FEE_OPTIONS, normalizeFeeOption } = require("../services/feeOption");
const { syncOptionDiscountsForSchool, AUTO_REASON } = require("../services/optionDiscounts");

// "For" on a fee: "" = all students, otherwise "Annual" / "Monthly".
function appliesToFromBody(v) {
    const n = normalizeFeeOption(v);
    return n || null;
}

router.use(requireLogin);
router.use(requireCapability("fee_structure"));

// How many students in each Level are on each Fee Payment Option - shown
// next to "Annual only"/"Monthly only" fees, plus a warning when some
// students in that Level have no option yet (they're billed for both).
router.get("/", (req, res, next) => {
    db.all(
        `SELECT level_id, COALESCE(fee_option, '') AS opt, COUNT(*) AS n
         FROM students WHERE school_id=? AND level_id IS NOT NULL GROUP BY level_id, opt`,
        [req.schoolId],
        (err, rows) => {
            const counts = {};
            (rows || []).forEach(r => {
                counts[r.level_id] = counts[r.level_id] || { Annual: 0, Monthly: 0, none: 0 };
                counts[r.level_id][r.opt || "none"] = (counts[r.level_id][r.opt || "none"] || 0) + r.n;
            });
            res.locals.optionCounts = counts;
            next();
        }
    );
});

// View Fee Structure
router.get("/", (req, res) => {

    const schoolId = req.schoolId;

    db.all("SELECT * FROM lookup_items WHERE school_id=? AND list_type='level' ORDER BY name", [schoolId], (err, levels) => {

        if (err) return res.send(err.message);

        db.all("SELECT * FROM fee_categories WHERE school_id=? ORDER BY fee_name", [schoolId], (err, categories) => {

            if (err) return res.send(err.message);

            db.all(`
                SELECT fs.id,
                       fs.level_id,
                       fs.class_id,
                       c.class_name,
                       lv.name AS level_name,
                       fs.fee_category_id,
                       COALESCE(fc.fee_name, '(deleted fee category)') AS fee_name,
                       fs.academic_year,
                       fs.amount,
                       fs.installment_label,
                       fs.payment_mode,
                       fs.applies_to,
                       fs.option_discount_for,
                       fs.option_discount
                FROM fee_structure fs
                LEFT JOIN classes c
                  ON fs.class_id = c.id
                LEFT JOIN lookup_items lv
                  ON fs.level_id = lv.id
                LEFT JOIN fee_categories fc
                  ON fs.fee_category_id = fc.id
                WHERE fs.school_id = ? AND fs.student_id IS NULL
                ORDER BY lv.name, c.class_name, fc.fee_name, fs.id
            `, [schoolId], (err, structure) => {

                if (err) return res.send(err.message);

                // Group installment-plan rows (Monthly/Bimonthly/Quarterly/
                // Half-Yearly) that belong to the SAME plan - same Category
                // + Level/Class + Academic Year + Payment Mode - into one
                // summary row for the list, so a 12-row Monthly plan shows
                // as a single line with a "View" toggle instead of
                // cluttering the table with every period. Single-payment
                // rows are never grouped - there's only ever one of those
                // per Category+Level+Year anyway.
                const singles = [];
                const groupMap = {};
                structure.forEach(item => {
                    if (item.payment_mode === "single") {
                        singles.push(item);
                        return;
                    }
                    const key = [item.fee_category_id, item.level_id, item.class_id, item.academic_year, item.payment_mode].join("|");
                    if (!groupMap[key]) {
                        groupMap[key] = {
                            key,
                            level_name: item.level_name,
                            class_name: item.class_name,
                            fee_name: item.fee_name,
                            academic_year: item.academic_year,
                            payment_mode: item.payment_mode,
                            applies_to: item.applies_to || null,
                            totalAmount: 0,
                            installments: []
                        };
                    }
                    groupMap[key].totalAmount += item.amount;
                    groupMap[key].installments.push(item);
                });
                const groups = Object.values(groupMap).map(g => ({
                    ...g,
                    totalAmount: Math.round(g.totalAmount * 100) / 100 // avoid floating-point artifacts like 10000.000000000002
                }));

                getSimpleFeeMode(schoolId)
                    .then(simpleFeeMode => {
                        db.all(
                            `SELECT fee_plans.*, lv.name AS level_name, fc.fee_name
                             FROM fee_plans
                             LEFT JOIN lookup_items lv ON fee_plans.level_id = lv.id
                             JOIN fee_categories fc ON fee_plans.fee_category_id = fc.id
                             WHERE fee_plans.school_id = ?
                             ORDER BY fee_plans.created_at DESC`,
                            [schoolId],
                            (errPlans, feePlans) => {

                                if (errPlans) return res.send(errPlans.message);

                                res.render("fees/structure", {
                                    feeOptions: FEE_OPTIONS,
                                    optionCounts: res.locals.optionCounts || {},
                                    levels,
                                    categories,
                                    singles,
                                    groups,
                                    feePlans: feePlans || [],
                                    simpleFeeMode
                                });

                            }
                        );
                    })
                    .catch(err2 => res.send(err2.message));

            });

        });

    });

});

// Save Fee Structure
router.post("/add", (req, res, next) => {

    // Warn before adding a Level-wide item for a fee that a Fee Plan already
    // charges on the same Level and year - every student on the plan would be
    // billed twice (this is how one school ended up with Book Kit charged
    // both monthly and as a one-time fee).
    if (req.body.confirm_duplicate === "1" || !req.body.level_id) return next();
    const years = feeYearVariants(req.body.academic_year);
    db.all(
        `SELECT fp.*, fc.fee_name, lv.name AS level_name FROM fee_plans fp
         JOIN fee_categories fc ON fc.id = fp.fee_category_id
         LEFT JOIN lookup_items lv ON lv.id = fp.level_id
         WHERE fp.school_id=? AND fp.level_id=? AND fp.fee_category_id=?
           AND fp.academic_year IN (${years.map(() => "?").join(",")})`,
        [req.schoolId, req.body.level_id, req.body.fee_category_id, ...years],
        (err, plans) => {
            if (err || !plans || !plans.length) return next();
            res.render("fees/confirmDuplicateFee", {
                plans, feeName: plans[0].fee_name, levelName: plans[0].level_name || "This Level",
                levelId: req.body.level_id, feeCategoryId: req.body.fee_category_id,
                academicYear: req.body.academic_year, amount: req.body.amount,
                appliesTo: appliesToFromBody(req.body.applies_to) || ""
            });
        }
    );

}, (req, res) => {

    const {
        level_id,
        fee_category_id,
        academic_year,
        amount
    } = req.body;

    // New entries are created by LEVEL now (class_id stays NULL) - any
    // OLDER class_id-based entries already in the database keep working
    // exactly as before, matched via a separate path in the fee
    // computation logic (see computeDuesByClass in routes/reports.js and
    // the matching queries in routes/feePayments.js).
    //
    // Note: due_date is no longer set here - each student now has their
    // own fee_due_date on their profile (Students > Edit), since due
    // dates vary per student rather than being shared across a whole
    // class/level/fee item.
    db.run(`
        INSERT INTO fee_structure
        (level_id, fee_category_id, academic_year, amount, payment_mode, school_id, applies_to, option_discount_for, option_discount)
        VALUES(?,?,?,?,?,?,?,?,?)
    `,
    [level_id, fee_category_id, academic_year, amount, "single", req.schoolId, appliesToFromBody(req.body.applies_to),
     Number(req.body.option_discount) > 0 ? "Annual" : null, Number(req.body.option_discount) > 0 ? Number(req.body.option_discount) : null],
    function(err){

        if(err){
            return res.send(err.message);
        }

        const schoolId = req.schoolId;
        db.get("SELECT fee_name FROM fee_categories WHERE id=?", [fee_category_id], (errC, cat) => {
            logChange({
                schoolId, branchId: null, req,
                entityType: "Fee Structure", entityName: cat ? cat.fee_name : `Category #${fee_category_id}`,
                action: "Created",
                details: `${academic_year}, ₹${amount}, Single Payment${appliesToFromBody(req.body.applies_to) ? `, only for ${appliesToFromBody(req.body.applies_to)}-fee students` : ""}${Number(req.body.option_discount) > 0 ? `, ₹${Number(req.body.option_discount)} off for Annual-fee students` : ""}`
            });
            syncOptionDiscountsForSchool(schoolId)
                .catch(e => console.error("Option discount sync failed:", e.message))
                .then(() => res.redirect("/fee-structure"));
        });

    });

});

// Save Fee Structure as an INSTALLMENT PLAN - Monthly, Bimonthly,
// Quarterly, or Half-Yearly. One fee_structure row per period, all
// sharing the same Fee Category/Level/Academic Year/Payment Mode, so
// they're still tracked and reported together (Fee Dues, Fee Collection,
// Fee Collection Summary, Student Payment History) exactly like any
// other fee - each period just has its own amount and label. Amounts can
// differ period to period (e.g. a lower amount for the admission month),
// so this expects an explicit amount per period rather than computing an
// even split itself.
const VALID_INSTALLMENT_MODES = ["monthly", "bimonthly", "quarterly", "half_yearly"];

router.post("/add-monthly", (req, res) => {

    const { level_id, fee_category_id, academic_year } = req.body;
    const paymentMode = VALID_INSTALLMENT_MODES.includes(req.body.payment_mode) ? req.body.payment_mode : "monthly";
    const labels = [].concat(req.body.month_label || []);
    const amounts = [].concat(req.body.month_amount || []);
    const schoolId = req.schoolId;

    const rows = [];
    for (let i = 0; i < labels.length; i++) {
        const label = (labels[i] || "").trim();
        const amount = parseFloat(amounts[i]);
        if (!label || isNaN(amount) || amount <= 0) continue; // skip blank/incomplete rows
        rows.push({ label, amount });
    }

    if (rows.length === 0) {
        return res.send("Please fill in at least one period's label and amount.");
    }

    const insertNext = (i) => {
        if (i >= rows.length) {
            db.get("SELECT fee_name FROM fee_categories WHERE id=?", [fee_category_id], (errC, cat) => {
                logChange({
                    schoolId, branchId: null, req,
                    entityType: "Fee Structure", entityName: cat ? cat.fee_name : `Category #${fee_category_id}`,
                    action: "Created",
                    details: `${academic_year}, ${rows.length} installments (${paymentMode})`
                });
                res.redirect("/fee-structure");
            });
            return;
        }
        db.run(
            `INSERT INTO fee_structure (level_id, fee_category_id, academic_year, amount, installment_label, payment_mode, school_id, applies_to)
             VALUES (?,?,?,?,?,?,?,?)`,
            [level_id, fee_category_id, academic_year, rows[i].amount, rows[i].label, paymentMode, schoolId, appliesToFromBody(req.body.applies_to)],
            (err) => {
                if (err) return res.send(err.message);
                insertNext(i + 1);
            }
        );
    };
    insertNext(0);

});

// Change who a fee is for ("All students" / "Annual only" / "Monthly only")
// on an existing One Amount item, installment group, or Auto Fee Plan.
// For a Fee Plan the students' periods are re-synced straight away: periods
// are added for students who now match, and UNPAID periods are removed for
// students who no longer match (paid or discounted ones are always kept).
router.post("/set-for", async (req, res) => {

    const schoolId = req.schoolId;
    const appliesTo = appliesToFromBody(req.body.applies_to);
    const label = appliesTo ? `${appliesTo} students only` : "All students";
    const q = (sql, params) => new Promise((resolve, reject) =>
        db.run(sql, params, function(err) { err ? reject(err) : resolve(this); }));
    const get = (sql, params) => new Promise((resolve, reject) =>
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));

    try {
        if (req.body.kind === "plan") {
            const plan = await get("SELECT * FROM fee_plans WHERE id=? AND school_id=?", [req.body.id, schoolId]);
            if (!plan) return res.send("Fee Plan not found");
            await q("UPDATE fee_plans SET applies_to=? WHERE id=? AND school_id=?", [appliesTo, plan.id, schoolId]);
            plan.applies_to = appliesTo;
            const { totalPeriods, totalRemoved } = await assignPlanToLevel(plan, schoolId);
            const cat = await get("SELECT fee_name FROM fee_categories WHERE id=?", [plan.fee_category_id]);
            logChange({
                schoolId, branchId: null, req,
                entityType: "Fee Plan", entityName: cat ? cat.fee_name : `Plan #${plan.id}`,
                action: "Updated",
                details: `Now for: ${label} - ${totalPeriods} period(s) added, ${totalRemoved} unpaid period(s) removed`
            });
        } else if (req.body.kind === "group") {
            const { fee_category_id, level_id, class_id, academic_year, payment_mode } = req.body;
            let sql = "UPDATE fee_structure SET applies_to=? WHERE school_id=? AND student_id IS NULL AND fee_category_id=? AND academic_year=? AND payment_mode=?";
            const params = [appliesTo, schoolId, fee_category_id, academic_year, payment_mode];
            sql += level_id ? " AND level_id=?" : " AND level_id IS NULL"; if (level_id) params.push(level_id);
            sql += class_id ? " AND class_id=?" : " AND class_id IS NULL"; if (class_id) params.push(class_id);
            await q(sql, params);
            const cat = await get("SELECT fee_name FROM fee_categories WHERE id=?", [fee_category_id]);
            logChange({ schoolId, branchId: null, req, entityType: "Fee Structure",
                entityName: cat ? cat.fee_name : `Category #${fee_category_id}`, action: "Updated",
                details: `${payment_mode} installments, ${academic_year} - now for: ${label}` });
        } else {
            const item = await get(
                `SELECT fs.id, fs.academic_year, fc.fee_name FROM fee_structure fs JOIN fee_categories fc ON fc.id = fs.fee_category_id
                 WHERE fs.id=? AND fs.school_id=? AND fs.student_id IS NULL`, [req.body.id, schoolId]);
            if (!item) return res.send("Fee item not found");
            await q("UPDATE fee_structure SET applies_to=? WHERE id=? AND school_id=?", [appliesTo, item.id, schoolId]);
            logChange({ schoolId, branchId: null, req, entityType: "Fee Structure", entityName: item.fee_name,
                action: "Updated", details: `${item.academic_year} - now for: ${label}` });
        }
        await syncOptionDiscountsForSchool(schoolId);
        res.redirect("/fee-structure");
    } catch (e) {
        res.send(e.message);
    }
});

// Set or clear the automatic discount on a One Amount fee for students on
// the Annual fee option (e.g. Book Kit Rs 2,000 off). Students' discounts
// are updated straight away; a discount entered by hand is left alone.
router.post("/set-discount", async (req, res) => {
    const schoolId = req.schoolId;
    const amount = Number(req.body.option_discount) > 0 ? Number(req.body.option_discount) : null;
    db.get(
        `SELECT fs.id, fs.amount, fs.academic_year, fc.fee_name FROM fee_structure fs JOIN fee_categories fc ON fc.id = fs.fee_category_id
         WHERE fs.id=? AND fs.school_id=? AND fs.student_id IS NULL`, [req.body.id, schoolId],
        (err, item) => {
            if (err) return res.send(err.message);
            if (!item) return res.send("Fee item not found");
            if (amount && amount > item.amount) return res.status(400).send(`The discount can't be more than the fee (₹${item.amount}). <a href='/fee-structure'>Back</a>`);
            db.run("UPDATE fee_structure SET option_discount_for=?, option_discount=? WHERE id=? AND school_id=?",
                [amount ? "Annual" : null, amount, item.id, schoolId], async (e2) => {
                    if (e2) return res.send(e2.message);
                    try {
                        const r = await syncOptionDiscountsForSchool(schoolId);
                        logChange({ schoolId, branchId: null, req, entityType: "Fee Structure", entityName: item.fee_name, action: "Updated",
                            details: `${item.academic_year} - ${amount ? `₹${amount} off for Annual-fee students` : "no automatic discount"} (${r.added} added, ${r.removed} removed)` });
                        res.redirect("/fee-structure");
                    } catch (e3) { res.send(e3.message); }
                });
        });
});

// Fee items that already have a payment or discount can't be deleted - the
// payments would be left pointing at nothing and drop out of every report.
function idsWithMoney(ids, cb) {
    if (!ids.length) return cb(null, 0);
    const ph = ids.map(() => "?").join(",");
    db.get(
        `SELECT (SELECT COUNT(*) FROM fee_payments WHERE fee_structure_id IN (${ph}))
              + (SELECT COUNT(*) FROM fee_discounts WHERE fee_structure_id IN (${ph}) AND COALESCE(reason,'') <> ?) AS n`,
        [...ids, ...ids, AUTO_REASON],
        (err, row) => {
            if (err || (row && row.n > 0)) return cb(err, row ? row.n : 0);
            // Only automatic option discounts left: they go with the fee.
            db.run(`DELETE FROM fee_discounts WHERE fee_structure_id IN (${ph}) AND reason = ?`, [...ids, AUTO_REASON], (e2) => cb(e2, 0));
        }
    );
}
const MONEY_BLOCK_MSG = "This fee can't be deleted because payments or discounts are already recorded against it. " +
    "If it should no longer apply to some students, change who it is <strong>For</strong> instead. " +
    "<a href='/fee-structure'>Back to Fee Structure</a>";

// Delete

router.get("/delete/:id",(req,res,next)=>{
    idsWithMoney([req.params.id], (err, n) => {
        if (err) return res.send(err.message);
        if (n > 0) return res.status(400).send(MONEY_BLOCK_MSG);
        next();
    });
}, (req,res)=>{

    const schoolId = req.schoolId;

    db.get(
        `SELECT fee_categories.fee_name, fee_structure.installment_label, fee_structure.academic_year
         FROM fee_structure JOIN fee_categories ON fee_structure.fee_category_id = fee_categories.id
         WHERE fee_structure.id=? AND fee_structure.school_id=?`,
        [req.params.id, schoolId],
        (lookupErr, item) => {

            db.run(
                "DELETE FROM fee_structure WHERE id=? AND school_id=?",
                [req.params.id, schoolId],
                function(err){

                    if(err){
                        return res.send(err.message);
                    }

                    logChange({
                        schoolId, branchId: null, req,
                        entityType: "Fee Structure",
                        entityName: item ? item.fee_name + (item.installment_label ? " - " + item.installment_label : "") : `#${req.params.id}`,
                        action: "Deleted"
                    });

                    res.redirect("/fee-structure");

                });

        }
    );

});

// Delete an ENTIRE installment plan at once (every period sharing the
// same Category + Level/Class + Academic Year + Payment Mode) - the
// summary row's "Delete Entire Plan" button on the Fee Structure list,
// so removing a 12-part Monthly plan doesn't require 12 separate clicks.
router.get("/delete-plan", (req, res) => {

    const schoolId = req.schoolId;
    const { fee_category_id, level_id, class_id, academic_year, payment_mode } = req.query;

    let sql = "SELECT id FROM fee_structure WHERE school_id=? AND fee_category_id=? AND academic_year=? AND payment_mode=?";
    const params = [schoolId, fee_category_id, academic_year, payment_mode];
    if (level_id) { sql += " AND level_id=?"; params.push(level_id); }
    else { sql += " AND level_id IS NULL"; }
    if (class_id) { sql += " AND class_id=?"; params.push(class_id); }
    else { sql += " AND class_id IS NULL"; }

    db.all(sql, params, (err, rows) => {

        if (err) return res.send(err.message);

        const ids = rows.map(r => r.id);
        if (ids.length === 0) return res.redirect("/fee-structure");

        idsWithMoney(ids, (errM, withMoney) => {
        if (errM) return res.send(errM.message);
        if (withMoney > 0) return res.status(400).send(MONEY_BLOCK_MSG);

        db.get("SELECT fee_name FROM fee_categories WHERE id=?", [fee_category_id], (errC, cat) => {

            db.run(`DELETE FROM fee_structure WHERE id IN (${ids.map(() => "?").join(",")})`, ids, (err2) => {

                if (err2) return res.send(err2.message);

                logChange({
                    schoolId, branchId: null, req,
                    entityType: "Fee Structure",
                    entityName: cat ? cat.fee_name : `Category #${fee_category_id}`,
                    action: "Deleted",
                    details: `Entire ${payment_mode} plan removed (${ids.length} installments, ${academic_year})`
                });

                res.redirect("/fee-structure");

            });

        });

        });

    });

});

// Create a Fee Plan (a per-Level RATE, e.g. "Level 1, Monthly, ₹1000/period")
// - immediately generates periods for every CURRENT student in that Level
// who already has a Date of Joining set; students without one yet are
// skipped and reported, and pick up their periods automatically the next
// time their profile is saved with a join date (see routes/students.js),
// or via "Assign to Missing Students" below.
router.post("/plans/add", async (req, res) => {

    const { level_id, fee_category_id, academic_year, payment_mode, amount_per_period } = req.body;
    const schoolId = req.schoolId;
    const durationMonths = Math.max(1, parseInt(req.body.duration_months) || 12);

    if (!VALID_INSTALLMENT_MODES.includes(payment_mode)) {
        return res.send("Please choose a valid Payment Mode for the plan.");
    }

    try {

        const result = await new Promise((resolve, reject) => {
            db.run(
                `INSERT INTO fee_plans (school_id, level_id, fee_category_id, academic_year, payment_mode, amount_per_period, duration_months, applies_to)
                 VALUES (?,?,?,?,?,?,?,?)`,
                [schoolId, level_id, fee_category_id, academic_year, payment_mode, parseFloat(amount_per_period), durationMonths, appliesToFromBody(req.body.applies_to)],
                function(err) { err ? reject(err) : resolve(this); }
            );
        });

        const plan = { id: result.lastID, level_id, fee_category_id, academic_year, payment_mode, amount_per_period: parseFloat(amount_per_period), duration_months: durationMonths, applies_to: appliesToFromBody(req.body.applies_to) };
        const { assignedStudents, totalPeriods, skippedNoJoinDate } = await assignPlanToLevel(plan, schoolId);

        const cat = await new Promise((resolve) => db.get("SELECT fee_name FROM fee_categories WHERE id=?", [fee_category_id], (e, r) => resolve(r)));
        logChange({
            schoolId, branchId: null, req,
            entityType: "Fee Plan", entityName: cat ? cat.fee_name : `Category #${fee_category_id}`,
            action: "Created",
            details: `${academic_year}, ${payment_mode}, ₹${amount_per_period}/period, ${durationMonths} months from each student's join date - assigned to ${assignedStudents} student(s), ${totalPeriods} periods total${skippedNoJoinDate ? `, ${skippedNoJoinDate} student(s) skipped (no Date of Joining)` : ""}`
        });

        res.redirect("/fee-structure");

    } catch (e) {
        res.send(e.message);
    }

});

// "Assign to Missing Students" - re-runs generation for a plan, picking
// up anyone who joined (or had their Date of Joining filled in/corrected)
// since the plan was created or last run. Purely additive - see
// services/feePlanGenerator.js.
router.get("/plans/:id/assign-missing", async (req, res) => {

    const schoolId = req.schoolId;

    try {

        const plan = await new Promise((resolve, reject) => {
            db.get("SELECT * FROM fee_plans WHERE id=? AND school_id=?", [req.params.id, schoolId], (err, row) => err ? reject(err) : resolve(row));
        });
        if (!plan) return res.send("Fee Plan not found");

        const { assignedStudents, totalPeriods, totalRemoved, skippedNoJoinDate } = await assignPlanToLevel(plan, schoolId);

        const cat = await new Promise((resolve) => db.get("SELECT fee_name FROM fee_categories WHERE id=?", [plan.fee_category_id], (e, r) => resolve(r)));
        logChange({
            schoolId, branchId: null, req,
            entityType: "Fee Plan", entityName: cat ? cat.fee_name : `Category #${plan.fee_category_id}`,
            action: "Synced Student Periods",
            details: `${assignedStudents} student(s) updated - ${totalPeriods} period(s) added, ${totalRemoved} stale unpaid period(s) removed (e.g. from a corrected Date of Joining), ${skippedNoJoinDate} skipped (no Date of Joining)`
        });

        res.redirect("/fee-structure");

    } catch (e) {
        res.send(e.message);
    }

});

// Delete a Fee Plan. Also removes the installments it generated that have
// NO payment and NO discount - previously every generated installment was
// kept, so a plan deleted to correct a mistake (e.g. a one-time Book Kit
// fee set up as monthly) kept charging every student for the whole year.
// Installments with money recorded against them are never deleted, so
// collected fees and receipts are untouched.
router.get("/plans/:id/delete", async (req, res) => {

    const schoolId = req.schoolId;

    try {

        const plan = await new Promise((resolve, reject) => {
            db.get(
                `SELECT fee_plans.*, fc.fee_name FROM fee_plans JOIN fee_categories fc ON fee_plans.fee_category_id = fc.id
                 WHERE fee_plans.id=? AND fee_plans.school_id=?`,
                [req.params.id, schoolId],
                (err, row) => err ? reject(err) : resolve(row)
            );
        });

        if (!plan) return res.send("Fee Plan not found");

        const run = (sql, params) => new Promise((resolve, reject) =>
            db.run(sql, params, function (err) { err ? reject(err) : resolve(this); }));
        const get = (sql, params) => new Promise((resolve, reject) =>
            db.get(sql, params, (err, row) => err ? reject(err) : resolve(row)));

        const kept = await get(
            `SELECT COUNT(*) AS n FROM fee_structure fs
             WHERE fs.fee_plan_id=? AND fs.school_id=?
               AND (EXISTS (SELECT 1 FROM fee_payments p WHERE p.fee_structure_id = fs.id)
                 OR EXISTS (SELECT 1 FROM fee_discounts d WHERE d.fee_structure_id = fs.id))`,
            [plan.id, schoolId]);
        const removed = await run(
            `DELETE FROM fee_structure
             WHERE fee_plan_id=? AND school_id=?
               AND NOT EXISTS (SELECT 1 FROM fee_payments p WHERE p.fee_structure_id = fee_structure.id)
               AND NOT EXISTS (SELECT 1 FROM fee_discounts d WHERE d.fee_structure_id = fee_structure.id)
               AND NOT EXISTS (SELECT 1 FROM exams e WHERE e.fee_structure_id = fee_structure.id)`,
            [plan.id, schoolId]);
        await run("DELETE FROM fee_plans WHERE id=? AND school_id=?", [plan.id, schoolId]);

        logChange({
            schoolId, branchId: null, req,
            entityType: "Fee Plan", entityName: plan.fee_name, action: "Deleted",
            details: `Removed ${removed.changes} unpaid student installment(s); kept ${kept.n} installment(s) that have a payment or discount.`
        });

        res.redirect("/fee-structure");

    } catch (e) {
        res.send(e.message);
    }

});

// "2026-27" / "2026-2027" -> both spellings, so a plan and an item for the
// same year match however each was typed.
function feeYearVariants(year) {
    const raw = String(year || "").trim();
    const out = new Set([raw]);
    const m = raw.match(/^(\d{4})\s*[-\/]\s*(\d{2}|\d{4})$/);
    if (m) {
        const endFull = m[2].length === 4 ? m[2] : m[1].slice(0, 2) + m[2];
        out.add(`${m[1]}-${endFull.slice(2)}`);
        out.add(`${m[1]}-${endFull}`);
    }
    return [...out];
}

module.exports = router;
