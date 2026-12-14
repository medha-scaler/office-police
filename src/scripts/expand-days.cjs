const Database = require('better-sqlite3');
const db = new Database('./data/excuse-engine.db');

const MONTHS = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11,
  january:0,february:1,march:2,april:3,june:5,july:6,august:7,september:8,october:9,november:10,december:11};

function extractMonth(text) {
  const clean = text.replace(/\*/g, '').trim().toLowerCase();
  const m = clean.match(/\d+(?:st|nd|rd|th)?\s*(?:of\s+)?(\w+)/);
  if (m && MONTHS[m[1]] !== undefined) return MONTHS[m[1]];
  return null;
}

function parseDate(text, month, year) {
  const clean = text.replace(/\*/g, '').trim().toLowerCase();
  const m = clean.match(/(\d{1,2})/);
  if (!m) return null;
  const day = parseInt(m[1]);
  if (day < 1 || day > 31) return null;
  const ownMonth = extractMonth(text);
  const finalMonth = ownMonth !== null ? ownMonth : month;
  return new Date(Date.UTC(year, finalMonth, day));
}

function daysBetween(d1, d2) {
  return Math.round((d2 - d1) / (1000 * 60 * 60 * 24)) + 1;
}

// Skip: time ranges, not date ranges
const SKIP_IDS = new Set([377, 2166]);

const rows = db.prepare(`
  SELECT id, user_name, event_type, message_text, timestamp
  FROM attendance_events
  WHERE event_type IN ('ooo','sick','travel','wfh')
    AND (message_text LIKE '%from%to%'
     OR message_text LIKE '%from%till%'
     OR message_text LIKE '%from%until%'
     OR message_text LIKE '%from%through%'
     OR message_text LIKE '%from%-%'
     OR message_text LIKE '%between%to%'
     OR message_text LIKE '%between%-%'
     OR message_text LIKE '%16 Nov - 20%'
     OR message_text LIKE '%16 Nov -%')
  ORDER BY timestamp
`).all();

const updates = [];

for (const r of rows) {
  if (SKIP_IDS.has(r.id)) continue;

  const text = r.message_text.replace(/\n/g, ' ').replace(/<@[^>]+>/g, '').replace(/\s+/g, ' ');
  const refDate = new Date(r.timestamp); // timestamps are in ms

  const patterns = [
    // "from 26th June to 5th July" — both have month
    /(?:from|between)\s+(\*?\d{1,2}(?:st|nd|rd|th)?\s*(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*(?:\s*,?\s*\d{4})?)\s*(?:to|till|until|through|-)\s*(\*?\d{1,2}(?:st|nd|rd|th)?\s*(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*(?:\s*,?\s*\d{4})?)/i,
    // "from 8th April to 10th" — start has month
    /(?:from|between)\s+(\*?\d{1,2}(?:st|nd|rd|th)?\s*(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)\s*(?:to|till|until|through|-)\s*(\*?\d{1,2}(?:st|nd|rd|th)?)\b/i,
    // "from 22nd to 24th June" — end has month
    /(?:from|between)\s+(\*?\d{1,2}(?:st|nd|rd|th)?)\s*(?:to\s+to|to|till|until|through|-)\s*(\*?\d{1,2}(?:st|nd|rd|th)?\s*(?:of\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)/i,
    // "from 8th to 10th" — neither has month
    /(?:from|between)\s+(\*?\d{1,2}(?:st|nd|rd|th)?)\s*(?:to\s+to|to|till|until|through|-)\s*(\*?\d{1,2}(?:st|nd|rd|th)?)\b/i,
    // "16 Nov - 20 Nov"
    /(\d{1,2}\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)\s*-\s*(\d{1,2}\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)/i,
    // "10th-12th December"
    /(\d{1,2}(?:st|nd|rd|th)?)\s*-\s*(\d{1,2}(?:st|nd|rd|th)?\s*(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)/i,
    // "21-24 December"
    /(\d{1,2})\s*-\s*(\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*)/i,
  ];

  let rangeMatch = null;
  for (const p of patterns) {
    rangeMatch = text.match(p);
    if (rangeMatch) break;
  }
  if (!rangeMatch) continue;

  // Skip time ranges
  if (/\d\s*(?:pm|am)\s*(?:to|-)/i.test(rangeMatch[0])) continue;
  if (/\d\s*(?:to|-)\s*\d[:\s]*(?:pm|am)/i.test(rangeMatch[0])) continue;

  // Determine month: prefer explicit month from either capture group, fallback to ref date
  const endMonth = extractMonth(rangeMatch[2]);
  const startMonth = extractMonth(rangeMatch[1]);
  const fallbackMonth = endMonth !== null ? endMonth : (startMonth !== null ? startMonth : refDate.getUTCMonth());
  const year = refDate.getUTCFullYear();

  const startDate = parseDate(rangeMatch[1], fallbackMonth, year);
  let endDate = parseDate(rangeMatch[2], fallbackMonth, year);
  if (!startDate || !endDate) continue;

  // If end < start, the range crosses a month boundary
  if (endDate < startDate) {
    endDate = new Date(Date.UTC(year, endDate.getUTCMonth() + 1, endDate.getUTCDate()));
  }

  const days = daysBetween(startDate, endDate);
  if (days < 2 || days > 30) continue;

  updates.push({
    id: r.id,
    user_name: r.user_name,
    event_type: r.event_type,
    days,
    from: startDate.toISOString().slice(0, 10),
    to: endDate.toISOString().slice(0, 10),
    snippet: text.slice(0, 120)
  });
}

const dryRun = !process.argv.includes('--apply');

if (dryRun) {
  console.log('=== DRY RUN (pass --apply to commit) ===\n');
  let totalExtra = 0;
  for (const u of updates) {
    console.log(`[${u.id}] ${u.user_name} | ${u.event_type} | ${u.from} → ${u.to} = ${u.days} days`);
    console.log(`    ${u.snippet}`);
    totalExtra += (u.days - 1);
  }
  console.log(`\n--- ${updates.length} records to update, adding ${totalExtra} extra days total ---`);
  console.log(`Total absence-days would be: ${2080 + totalExtra} (currently 2,080 messages × 1 day each)`);
} else {
  const stmt = db.prepare('UPDATE attendance_events SET days = ? WHERE id = ?');
  const tx = db.transaction(() => {
    for (const u of updates) {
      stmt.run(u.days, u.id);
    }
  });
  tx();
  console.log(`Updated ${updates.length} records.`);
  const totalDays = db.prepare('SELECT SUM(days) as s FROM attendance_events').get();
  console.log(`Total absence-days now: ${totalDays.s} (was 2,080 messages × 1 day each)`);
}
