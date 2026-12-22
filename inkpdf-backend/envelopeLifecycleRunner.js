export async function runEnvelopeLifecycleMaintenance({
  pool,
  sendSigningInviteEmail,
  appBaseUrl = 'https://inkpdf.co',
  maxReminders = 3,
  reminderIntervalHours = 48,
}) {
  const client = await pool.connect();
  const summary = { expiredCount: 0, remindersSent: 0, errors: [] };

  try {
    // 1. Expire envelopes past expires_at
    const expiredRes = await client.query(
      `UPDATE envelopes
          SET status = 'expired', updated_at = NOW()
        WHERE status IN ('draft', 'sent', 'in_progress')
          AND expires_at IS NOT NULL
          AND expires_at <= NOW()
        RETURNING id, owner_id`
    );
    summary.expiredCount = expiredRes.rowCount || 0;

    for (const env of expiredRes.rows) {
      await client.query(
        `INSERT INTO envelope_audit_events (envelope_id, event_type, actor_email, metadata_json)
         VALUES ($1, 'envelope_expired', 'system@inkpdf.co', $2::jsonb)`,
        [env.id, JSON.stringify({ runner: 'cron_or_protected_http' })]
      ).catch(() => {});
    }

    // 2. Find eligible recipients (48h since sent/last reminder, < 3 reminders, sequential turn)
    const dueRecipients = await client.query(
      `SELECT r.id AS recipient_id,
              r.envelope_id,
              r.email,
              r.name,
              r.signing_token,
              r.reminder_count,
              e.subject,
              e.sent_at
         FROM envelope_recipients r
         JOIN envelopes e ON e.id = r.envelope_id
        WHERE e.status IN ('sent', 'in_progress')
          AND (e.expires_at IS NULL OR e.expires_at > NOW())
          AND r.status IN ('pending', 'sent', 'viewed')
          AND COALESCE(r.reminder_count, 0) < $1
          AND COALESCE(r.last_reminded_at, e.sent_at, e.created_at) <= NOW() - ($2 || ' hours')::interval
          AND (
            e.routing_mode <> 'sequential'
            OR r.routing_order = (
              SELECT MIN(r2.routing_order)
                FROM envelope_recipients r2
               WHERE r2.envelope_id = e.id
                 AND r2.status <> 'signed'
            )
          )
        LIMIT 100`,
      [maxReminders, String(reminderIntervalHours)]
    );

    for (const row of dueRecipients.rows) {
      try {
        const signUrl = `${appBaseUrl}/sign/${encodeURIComponent(row.signing_token)}`;
        await sendSigningInviteEmail({
          toEmail: row.email,
          recipientName: row.name || row.email,
          subject: row.subject || 'Reminder: Document awaiting your signature',
          signUrl,
          isReminder: true,
          reminderNumber: (row.reminder_count || 0) + 1,
        });

        await client.query(
          `UPDATE envelope_recipients
              SET reminder_count = COALESCE(reminder_count, 0) + 1,
                  last_reminded_at = NOW()
            WHERE id = $1`,
          [row.recipient_id]
        );

        await client.query(
          `INSERT INTO envelope_audit_events (envelope_id, event_type, actor_email, metadata_json)
           VALUES ($1, 'reminder_sent', $2, $3::jsonb)`,
          [
            row.envelope_id,
            row.email,
            JSON.stringify({ reminderNumber: (row.reminder_count || 0) + 1 }),
          ]
        ).catch(() => {});

        summary.remindersSent += 1;
      } catch (err) {
        summary.errors.push({ recipientId: row.recipient_id, error: err.message });
      }
    }

    return summary;
  } finally {
    client.release();
  }
}