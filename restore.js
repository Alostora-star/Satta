// استرجاع نسخة احتياطية:  node restore.js satta-backup-XXXX.json.gz
// (لاستخدام Turso: اضبط TURSO_DATABASE_URL و TURSO_AUTH_TOKEN قبل الأمر)
const fs = require('fs'), zlib = require('zlib');
const { db } = require('./db');
(async () => {
  const f = process.argv[2];
  if (!f) return console.log('الاستخدام: node restore.js <ملف النسخة>');
  const d = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString());
  await db.init();
  for (const [t, rows] of Object.entries(d.tables)) {
    for (const r of rows) {
      if (r.data) r.data = Buffer.from(r.data, 'base64');
      const cols = Object.keys(r);
      await db.run(`INSERT OR REPLACE INTO ${t}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...cols.map(c => r[c]));
    }
    console.log(t, rows.length);
  }
  console.log('تم الاسترجاع ✓'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
