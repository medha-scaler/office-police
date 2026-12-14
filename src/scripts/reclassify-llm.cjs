const db = require('better-sqlite3')('./data/excuse-engine.db');

const API_KEY = process.argv[2] || process.env.ANTHROPIC_API_KEY;
if (!API_KEY || API_KEY.startsWith('--')) {
  console.error('Usage: node src/scripts/reclassify-llm.cjs <API_KEY> [--apply] [--model claude-haiku-3-5-20241022]');
  process.exit(1);
}

const APPLY = process.argv.includes('--apply');
const modelIdx = process.argv.indexOf('--model');
const MODEL = modelIdx !== -1 ? process.argv[modelIdx + 1] : 'claude-haiku-3-5-20241022';
const BATCH_SIZE = 15;

const SYSTEM_PROMPT = `You classify Slack attendance/leave channel messages. For EACH message return a JSON object with:
- "id": the message ID (integer, from [ID:...])
- "type": exactly one of: "wfh", "ooo", "sick", "travel", "late", "early_leave"
- "days": number of absence days (can be 0.5 for half-days). Count date ranges fully: "5th to 13th Nov" = 9 days, "from Monday to Wednesday" = 3 days, "between 4th to 7th" = 4 days, "18-22" = 5 days.
- "extra": null, OR {"type":"...","days":...} ONLY if the message contains two distinct event types (e.g. WFH for some dates AND leave for other dates in one message).

Classification rules (strict):
- "working remotely", "working from home", "WFH", "work from home" → "wfh"
- "on leave", "taking leave", "OOO", "out of office", "personal work", "personal reasons", "personal leave", "family function", "family emergency", "travelling home", "visiting home", "convocation", "exams", "exam prep", "college work", "root canal", "doctor appointment", "medical", "not available", "unavailable" → "ooo"
- "sick", "unwell", "not feeling well", "fever", "headache", "cold", "body ache", "stomach", "under the weather", "health issue", "food poisoning" → "sick"
- "travelling for work", "business travel", "client visit", "office travel" → "travel"
- "leaving early", "left early", "leaving office early" → "early_leave"
- "coming late", "will be late", "running late" → "late"

CRITICAL: "personal work" or "personal leave" or "personal reasons" is ALWAYS "ooo", NEVER "sick".
CRITICAL: "travelling back" or "travelling home" is "ooo", not "sick".
CRITICAL: If someone says "not feeling well" or "unwell" it IS "sick" even without the word "sick".
CRITICAL: Half-days — "first half", "second half", "afternoon", "morning only" → 0.5 days. "Friday afternoon and Monday" → 1.5 days.
CRITICAL: Count dates inclusively. "1st to 3rd" = 3 days. "from 21st August to 6th Sep" = 17 days.
CRITICAL: For WFH ranges like "working remotely between 23rd to 31st" count ALL calendar days in the range.

Respond with ONLY a JSON object: {"results": [...]}. One entry per input message, same order.`;

function stripMentions(text) {
  return text.replace(/<@[A-Z0-9]+>/g, '@someone').replace(/&amp;/g, '&').trim();
}

async function callAPI(messages, retries = 3) {
  const userContent = messages
    .map(m => `[ID:${m.id}] ${stripMentions(m.message_text)}`)
    .join('\n---\n');

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': API_KEY,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: MODEL,
          max_tokens: 4096,
          temperature: 0,
          system: SYSTEM_PROMPT,
          messages: [
            { role: 'user', content: `Classify these ${messages.length} messages. Respond with ONLY a JSON object {"results": [...]}.\n\n${userContent}` }
          ]
        })
      });

      if (resp.status === 429) {
        const wait = Math.min(2 ** attempt * 2000, 30000);
        console.log(`  Rate limited, waiting ${wait / 1000}s...`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }

      if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`API ${resp.status}: ${err.substring(0, 200)}`);
      }

      const data = await resp.json();
      const content = data.content[0].text;
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON found in response');
      const parsed = JSON.parse(jsonMatch[0]);
      const results = parsed.results || parsed.classifications || (Array.isArray(parsed) ? parsed : null);
      if (!results || !Array.isArray(results)) {
        throw new Error('Unexpected response shape: ' + Object.keys(parsed).join(','));
      }
      const usage = data.usage;
      const tokens = (usage?.input_tokens || 0) + (usage?.output_tokens || 0);
      return { results, usage: { total_tokens: tokens } };
    } catch (err) {
      if (attempt === retries) throw err;
      console.log(`  Attempt ${attempt} failed: ${err.message}. Retrying...`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

const VALID_TYPES = new Set(['wfh', 'ooo', 'sick', 'travel', 'late', 'early_leave']);

async function main() {
  const rows = db.prepare('SELECT id, message_text, event_type, days FROM attendance_events ORDER BY id').all();
  console.log(`\n${APPLY ? '=== APPLY MODE ===' : '=== DRY RUN (pass --apply to commit) ==='}`);
  console.log(`Model: ${MODEL} | Messages: ${rows.length} | Batches: ${Math.ceil(rows.length / BATCH_SIZE)}\n`);

  const updateStmt = APPLY
    ? db.prepare('UPDATE attendance_events SET event_type = ?, days = ? WHERE id = ?')
    : null;
  const insertStmt = APPLY
    ? db.prepare(`INSERT INTO attendance_events (user_id, user_name, channel_id, message_text, event_type, reason, sentiment, timestamp, created_at, leave_date, days)
                  SELECT user_id, user_name, channel_id, message_text, ?, reason, sentiment, timestamp, created_at, leave_date, ?
                  FROM attendance_events WHERE id = ?`)
    : null;

  let typeChanges = 0, dayChanges = 0, extras = 0, errors = 0, totalTokens = 0;
  const changeSummary = [];

  const totalBatches = Math.ceil(rows.length / BATCH_SIZE);
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;

    try {
      const { results, usage } = await callAPI(batch);
      totalTokens += (usage?.total_tokens || 0);

      for (const r of results) {
        const orig = batch.find(o => o.id === r.id);
        if (!orig) { console.log(`  WARN: ID ${r.id} not in batch, skipping`); continue; }
        if (!VALID_TYPES.has(r.type)) { console.log(`  WARN: ID ${r.id} invalid type "${r.type}", skipping`); continue; }
        if (typeof r.days !== 'number' || r.days <= 0 || r.days > 60) { r.days = 1; }

        const tChanged = orig.event_type !== r.type;
        const dChanged = orig.days !== r.days;

        if (tChanged || dChanged) {
          const label = [];
          if (tChanged) { label.push(`${orig.event_type}→${r.type}`); typeChanges++; }
          if (dChanged) { label.push(`${orig.days}d→${r.days}d`); dayChanges++; }
          const snippet = stripMentions(orig.message_text).substring(0, 90).replace(/\n/g, ' ');
          console.log(`  #${r.id} ${label.join(' | ')} — ${snippet}`);
          changeSummary.push({ id: r.id, from: `${orig.event_type}/${orig.days}d`, to: `${r.type}/${r.days}d` });

          if (APPLY) updateStmt.run(r.type, r.days, r.id);
        }

        if (r.extra && r.extra.type && VALID_TYPES.has(r.extra.type) && r.extra.days > 0) {
          extras++;
          console.log(`    + COMPOUND: ${r.extra.type}/${r.extra.days}d`);
          if (APPLY) insertStmt.run(r.extra.type, r.extra.days, r.id);
        }
      }

      process.stdout.write(`\rBatch ${batchNum}/${totalBatches} ✓  `);
    } catch (err) {
      errors++;
      console.error(`\n  Batch ${batchNum} FAILED: ${err.message}`);
    }

    await new Promise(r => setTimeout(r, 300));
  }

  // Final summary
  const after = db.prepare(`SELECT
    COUNT(*) as msgs, SUM(days) as days,
    SUM(CASE WHEN event_type='wfh' THEN days ELSE 0 END) as wfh,
    SUM(CASE WHEN event_type='ooo' THEN days ELSE 0 END) as ooo,
    SUM(CASE WHEN event_type='sick' THEN days ELSE 0 END) as sick
    FROM attendance_events`).get();

  console.log(`\n\n=== RESULTS ===`);
  console.log(`Type reclassified: ${typeChanges}`);
  console.log(`Days recounted:    ${dayChanges}`);
  console.log(`Compound splits:   ${extras}`);
  console.log(`Errors:            ${errors}`);
  console.log(`Tokens used:       ~${totalTokens.toLocaleString()}`);
  console.log(`\nDB state: ${after.msgs} msgs, ${after.days} absence-days`);
  console.log(`  WFH: ${after.wfh}d | OOO: ${after.ooo}d | Sick: ${after.sick}d`);

  if (!APPLY && (typeChanges + dayChanges) > 0) {
    console.log(`\nRun with --apply to commit these changes.`);
  }

  // Spot-check Surya
  const surya = db.prepare(`SELECT event_type, SUM(days) as d, COUNT(*) as n
    FROM attendance_events WHERE user_name='Surya Teja Reddy'
    GROUP BY event_type ORDER BY d DESC`).all();
  console.log(`\nSurya Teja Reddy spot-check:`);
  surya.forEach(r => console.log(`  ${r.event_type}: ${r.d} days (${r.n} msgs)`));
}

main().catch(err => { console.error(err); process.exit(1); });
