import crypto from 'node:crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sanitizePdfText(value) {
  return String(value ?? '')
    .replace(/\u2022/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E]/g, '?');
}

function formatIsoSafe(value) {
  if (!value) return 'n/a';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

export async function appendAuditCertificatePdf({
  sourcePdfBytes,
  envelope,
  recipients = [],
  auditEvents = [],
}) {
  const pdfDoc = await PDFDocument.load(sourcePdfBytes);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const A4_WIDTH = 595.28;
  const A4_HEIGHT = 841.89;
  const MARGIN_X = 48;
  const BOTTOM_Y = 64;

  let page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
  let y = A4_HEIGHT - 52;
  let pageNumber = 1;

  const ensureSpace = (needed = 20, sectionHeading = null) => {
    if (y - needed >= BOTTOM_Y) return;
    page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
    pageNumber += 1;
    y = A4_HEIGHT - 52;
    drawLine(`InkPDF ECT Act Signing Audit Certificate (cont. p.${pageNumber})`, {
      size: 12,
      bold: true,
      step: 20,
      color: rgb(0.3, 0.27, 0.9),
    });
    if (sectionHeading) {
      drawLine(sectionHeading, { size: 11, bold: true, step: 16 });
    }
  };

  const drawLine = (text, opts = {}) => {
    const size = opts.size || 10;
    const step = opts.step || 16;
    const usedFont = opts.bold ? bold : font;
    const color = opts.color || rgb(0.08, 0.11, 0.18);
    const maxWidth = A4_WIDTH - MARGIN_X * 2;

    const clean = sanitizePdfText(text);
    const words = clean.split(/\s+/).filter(Boolean);
    const lines = [];
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (usedFont.widthOfTextAtSize(candidate, size) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
    if (lines.length === 0) lines.push('');

    for (const line of lines) {
      if (y - step < BOTTOM_Y) {
        page = pdfDoc.addPage([A4_WIDTH, A4_HEIGHT]);
        pageNumber += 1;
        y = A4_HEIGHT - 52;
      }
      page.drawText(line, {
        x: MARGIN_X,
        y,
        size,
        font: usedFont,
        color,
      });
      y -= step;
    }
  };

  drawLine('InkPDF ECT Act Signing Audit Certificate', {
    size: 16,
    bold: true,
    step: 24,
    color: rgb(0.3, 0.27, 0.9),
  });
  drawLine(`Envelope ID: ${envelope?.id ?? 'n/a'}`);
  drawLine(`Document Title: ${envelope?.title ?? 'Untitled'}`);
  drawLine(`Routing Mode: ${envelope?.routing_mode ?? 'sequential'}`);
  drawLine(`Original SHA-256: ${envelope?.doc_hash ?? 'n/a'}`, { size: 8.5, step: 16 });
  drawLine(`Completed At: ${formatIsoSafe(envelope?.completed_at || new Date())}`, { step: 22 });

  ensureSpace(36);
  drawLine('Recipients', { size: 12, bold: true, step: 18 });
  if (recipients.length === 0) {
    drawLine('- None recorded', { size: 9, step: 14, color: rgb(0.4, 0.45, 0.53) });
  } else {
    for (const r of recipients) {
      const signedInfo = r.signed_at ? `signed ${formatIsoSafe(r.signed_at)}` : 'unsigned';
      drawLine(
        `- ${r.name || r.email} <${r.email}> — ${r.role_name || 'Signer'} (Order ${r.routing_order ?? 1}) — ${r.status} (${signedInfo})`,
        { size: 9, step: 15 }
      );
    }
  }

  y -= 8;
  ensureSpace(36);
  drawLine('Audit Trail', { size: 12, bold: true, step: 18 });
  if (auditEvents.length === 0) {
    drawLine('- No audit events recorded', { size: 9, step: 14, color: rgb(0.4, 0.45, 0.53) });
  } else {
    for (const ev of auditEvents) {
      drawLine(
        `- ${formatIsoSafe(ev.created_at)} | ${ev.event_type} | IP: ${ev.ip_address || 'n/a'}`,
        { size: 8.5, step: 14 }
      );
    }
  }

  const certifiedBytes = Buffer.from(await pdfDoc.save());
  const certificateDocSha256 = sha256Hex(certifiedBytes);

  return {
    pdfBytes: certifiedBytes,
    certificateDocSha256,
  };
}