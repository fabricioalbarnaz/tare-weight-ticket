// One-time cleanup script (requested by the user 2026-11-26): closes every
// ticket currently OPEN, EXCEPT ticket_number 1056 (the truck genuinely in
// process at the time of the request), without printing or signaling the
// driver — this is pure admin housekeeping to clear out old stuck records
// accumulated since the previous 2026-11-19 cleanup, not a normal weighing
// close. Unlike the 2026-11-19 script, there is no age cutoff: every OPEN
// ticket other than the excluded one is closed regardless of how recently
// it was opened.
//
// Backs up the live DB (online, via better-sqlite3's backup()) before
// touching anything, mirroring the backup-before-mutate procedure used for
// every production redeploy in this repo (see CLAUDE.md).

const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const REPO_ROOT = path.resolve(__dirname, '..');
const DB_PATH = process.env.DB_PATH || path.join(REPO_ROOT, 'data', 'tare.sqlite');
const BACKUP_DIR = path.join(path.dirname(DB_PATH), 'backup-before-close-open-tickets-20261126');
const BACKUP_PATH = path.join(BACKUP_DIR, 'tare.online-backup.sqlite');
const EXCLUDED_TICKET_NUMBER = 1056;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function main() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = DELETE');
  db.pragma('foreign_keys = ON');

  try {
    log(`Backing up ${DB_PATH} -> ${BACKUP_PATH}`);
    await db.backup(BACKUP_PATH);
    log('Backup complete.');

    const nowMs = Date.now();

    const totalOpen = db.prepare("SELECT count(*) c FROM tickets WHERE status = 'OPEN'").get().c;
    const openTickets = db
      .prepare(
        "SELECT id, ticket_number, plate, entry_at FROM tickets WHERE status = 'OPEN' AND ticket_number != @excluded ORDER BY entry_at ASC",
      )
      .all({ excluded: EXCLUDED_TICKET_NUMBER });
    log(
      `${totalOpen} OPEN ticket(s) total; ${openTickets.length} will be closed (ticket_number ${EXCLUDED_TICKET_NUMBER} is excluded per user request).`,
    );

    const closeStmt = db.prepare(`
      UPDATE tickets
      SET status = 'CLOSED',
          exit_at = @exitAt,
          exit_weight_kg = NULL,
          exit_camera_id = NULL,
          exit_capture_failed = 1,
          net_weight_kg = NULL,
          updated_at = @updatedAt
      WHERE id = @id AND status = 'OPEN'
    `);
    const auditStmt = db.prepare(`
      INSERT INTO ticket_audit_log (ticket_id, actor, action, payload, created_at)
      VALUES (@ticketId, @actor, @action, @payload, @createdAt)
    `);

    const payload = JSON.stringify({
      reason:
        'One-time cleanup requested by the user on 2026-11-26: close every OPEN ticket except #1056, with no exit weight, no print, no driver signal.',
    });

    const closeOne = db.transaction((ticket) => {
      const result = closeStmt.run({ exitAt: nowMs, updatedAt: nowMs, id: ticket.id });
      if (result.changes !== 1) {
        throw new Error('ticket was not OPEN anymore (closed by normal traffic mid-run) — skipped');
      }
      auditStmt.run({
        ticketId: ticket.id,
        actor: 'cleanup-script',
        action: 'closed_by_user_request_20261126',
        payload,
        createdAt: nowMs,
      });
    });

    let closed = 0;
    let skipped = 0;
    for (const ticket of openTickets) {
      try {
        closeOne(ticket);
        closed++;
      } catch (err) {
        skipped++;
        log(`Skipped ticket ${ticket.id} (${ticket.plate}): ${err.message}`);
      }
    }

    log(`Done. Closed ${closed} ticket(s), skipped ${skipped}.`);
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error('Cleanup script failed:', err);
  process.exitCode = 1;
});
