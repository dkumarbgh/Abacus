const express = require("express");
const router = express.Router();
const db = require("../config/database");
const { requireLogin } = require("../middleware/auth");
const { requireCapability } = require("../services/capabilities");
const { logChange } = require("../services/auditLog");

router.use(requireLogin);
router.use(requireCapability("fees"));

/* ==========================================
   VIEW ALL FEE CATEGORIES
========================================== */

router.get("/", (req, res) => {

    db.all(
        "SELECT * FROM fee_categories WHERE school_id=? ORDER BY fee_name",
        [req.schoolId],
        (err, fees) => {

            if (err) {
                return res.send(err.message);
            }

            res.render("fees/index", {
                fees
            });

        }
    );

});


/* ==========================================
   ADD FEE CATEGORY
========================================== */

router.post("/add", (req, res) => {

    const { fee_name, description } = req.body;

    db.get(
        "SELECT id FROM fee_categories WHERE fee_name=? AND school_id=?",
        [fee_name, req.schoolId],
        (err, row) => {

            if (err) return res.send(err.message);

            if (row) {
                return res.send("Fee Category already exists.");
            }

            db.run(
                `INSERT INTO fee_categories
                (fee_name, description, school_id)
                VALUES (?, ?, ?)`,
                [fee_name, description, req.schoolId],
                function(err) {

                    if (err) {
                        return res.send(err.message);
                    }

                    res.redirect("/fees");

                }
            );

        });

});


/* ==========================================
   DELETE
========================================== */

// A category that any fee, Fee Plan or payment still uses can't be deleted:
// deleting it used to make those fees and their payments vanish from every
// screen and report (the rows stayed, but nothing could show them).
router.get("/delete/:id", (req, res) => {

    const schoolId = req.schoolId;
    db.get(
        `SELECT fc.fee_name,
                (SELECT COUNT(*) FROM fee_structure WHERE fee_category_id = fc.id) AS fees,
                (SELECT COUNT(*) FROM fee_plans WHERE fee_category_id = fc.id) AS plans,
                (SELECT COUNT(*) FROM fee_payments p JOIN fee_structure fs ON fs.id = p.fee_structure_id WHERE fs.fee_category_id = fc.id) AS payments
         FROM fee_categories fc WHERE fc.id=? AND fc.school_id=?`,
        [req.params.id, schoolId],
        (err, cat) => {
            if (err) return res.send(err.message);
            if (!cat) return res.redirect("/fees");
            if (cat.fees || cat.plans || cat.payments) {
                return res.status(400).send(
                    `"${cat.fee_name}" can't be deleted: it is used by ${cat.fees} fee item(s), ${cat.plans} Fee Plan(s) and ${cat.payments} payment(s). ` +
                    `Deleting it would hide those fees and payments from every report. <a href='/fees'>Back</a>`);
            }
            db.run("DELETE FROM fee_categories WHERE id=? AND school_id=?", [req.params.id, schoolId], function (err2) {
                if (err2) return res.send(err2.message);
                logChange({ schoolId, branchId: null, req, entityType: "Fee Category", entityName: cat.fee_name, action: "Deleted", details: "Not used by any fee or payment" });
                res.redirect("/fees");
            });
        });

});

module.exports = router;
