/**
 * Name matching for imports: "HITHASHREE.S", "Hithashree S" and
 * "hithashree  s" are the same student. Letters and digits only, any case.
 */
function normName(v) {
    return String(v == null ? "" : v).toLowerCase().replace(/[^a-z0-9ಀ-೿]/g, "");
}

/** Students of the school whose name matches, ignoring spaces, dots and case. */
function findByName(db, schoolId, name, columns = "id") {
    const want = normName(name);
    return new Promise((resolve, reject) => {
        if (!want) return resolve([]);
        db.all(`SELECT ${columns}, name AS __name FROM students WHERE school_id=?`, [schoolId], (err, rows) => {
            if (err) return reject(err);
            resolve((rows || []).filter(r => normName(r.__name) === want).map(r => { const o = { ...r }; delete o.__name; return o; }));
        });
    });
}

module.exports = { normName, findByName };
