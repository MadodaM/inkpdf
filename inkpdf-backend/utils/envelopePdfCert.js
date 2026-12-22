import crypto from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export async function appendAuditCertificatePdf({
  sourcePdfBytes,
  envelope,
  recipients,
  auditEvents,
}) {
  const pdfDoc = await PDFDocument.load(sourcePdfBytes);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const page = pdfDoc.addPage([595.28, 841.89]); // A4
  let y = 790;

  const drawLine = (text, opts = {}) => {
    page.drawText(text, {
      x: 48,
      y,
      size: opts.size || 10,
      font: opts.bold ? bold : font,
      color: opts.color || rgb(0.08, 0.11, 0.18),
    });
    y -= opts.step || 16;
  };

  drawLine('InkPDF ECT Act Signing Audit Certificate', { size: 16, bold: true, step: 26 });
  drawLine(`Envelope ID: ${envelope.id}`);
  drawLine(`Document Title: ${envelope.title}`);
  drawLine(`Original SHA-256: ${envelope.doc_hash}`, { size: 8.5, step: 18 });
  drawLine(`Completed At: ${envelope.completed_at || new Date().toISOString()}`, { step: 24 });

  drawLine('Recipients', { size: 12, bold: true, step: 18 });
  for (const r of recipients) {
    drawLine(
      `• ${r.name} <${r.email}> — ${r.role_name} (Order ${r.routing_order}) — ${r.status} (${r.signed_at || 'n/a'})`,
      { size: 9, step: 14 }
    );
  }

  y -= 10;
  drawLine('Audit Trail', { size: 12, bold: true, step: 18 });
  for (const ev of auditEvents) {
    if (y < 60) break;
    drawLine(
      `• ${ev.created_at} | ${ev.event_type} | IP: ${ev.ip_address || 'n/a'}`,
      { size: 8.5, step: 13 }
    );
  }

  return Buffer.from(await pdfDoc.save());
}