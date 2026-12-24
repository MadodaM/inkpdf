const DEFAULT_LOGO_URL = 'https://inkpdf.co/logo.png';

function escapeHtml(value = '') {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeUrl(url = '') {
  try {
    const parsed = new URL(String(url));
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // fall through
  }
  return '#';
}

function normalizeSenderPair(senderName, senderCompany) {
  const name = String(senderName || '').trim();
  const company = String(senderCompany || '').trim();
  const showCompany = Boolean(
    company && company.toLowerCase() !== name.toLowerCase()
  );
  return {
    name,
    company: showCompany ? company : '',
  };
}

function formatSenderLine(senderName, senderCompany) {
  const { name, company } = normalizeSenderPair(senderName, senderCompany);
  return [name, company].filter(Boolean).join(' · ');
}

function renderEmailShell({
  preheader,
  badgeText,
  heading,
  recipientName,
  senderName,
  senderCompany,
  documentTitle,
  bodyParagraphs = [],
  metaRows = [],
  ctaLabel,
  ctaUrl,
  secondaryNote,
  logoUrl = DEFAULT_LOGO_URL,
}) {
  const safeLogo = safeUrl(logoUrl);
  const safeCta = safeUrl(ctaUrl);
  const greeting = recipientName ? `Hi ${escapeHtml(recipientName)},` : 'Hello,';
  const senderLine = escapeHtml(formatSenderLine(senderName, senderCompany));

  const metaHtml = metaRows.length
    ? `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0;background:#F6F1E7;border:1px solid #E6DCC8;border-radius:10px;">
        ${metaRows
          .map(
            ([label, val], i) => `
          <tr>
            <td style="padding:10px 14px;font-size:12px;font-weight:600;color:#64748B;width:36%;${
              i ? 'border-top:1px solid #EAE2D3;' : ''
            }">${escapeHtml(label)}</td>
            <td style="padding:10px 14px;font-size:13px;font-weight:600;color:#0F172A;${
              i ? 'border-top:1px solid #EAE2D3;' : ''
            }">${escapeHtml(val)}</td>
          </tr>`
          )
          .join('')}
      </table>`
    : '';

  const paragraphsHtml = bodyParagraphs
    .map(
      (p) =>
        `<p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">${p}</p>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <title>${escapeHtml(documentTitle || heading)}</title>
  </head>
  <body style="margin:0;padding:0;background:#F4EFE6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
    <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader || heading)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F4EFE6;padding:32px 14px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#FDFBF7;border:1px solid #E5DCCB;border-radius:16px;overflow:hidden;box-shadow:0 10px 30px rgba(7,26,54,0.08);">
            <!-- InkPDF Brand Accent Bar -->
            <tr>
              <td style="height:5px;background:linear-gradient(90deg,#071A36 0%,#0088FF 55%,#00E5FF 100%);font-size:0;line-height:0;">&nbsp;</td>
            </tr>

            <!-- Header with Logo -->
            <tr>
              <td style="padding:24px 28px 16px;border-bottom:1px solid #EFE8DA;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td align="left" valign="middle">
                      <a href="https://inkpdf.co" style="text-decoration:none;display:inline-flex;align-items:center;gap:10px;">
                        <img src="${safeLogo}" alt="InkPDF" height="38" style="display:block;height:38px;width:auto;border:0;" />
                      </a>
                    </td>
                    ${
                      badgeText
                        ? `<td align="right" valign="middle">
                            <span style="display:inline-block;padding:4px 10px;border-radius:999px;background:#FEF3C7;color:#92400E;border:1px solid #FDE68A;font-size:11px;font-weight:700;letter-spacing:0.02em;">${escapeHtml(badgeText)}</span>
                          </td>`
                        : ''
                    }
                  </tr>
                </table>
              </td>
            </tr>

            <!-- Body -->
            <tr>
              <td style="padding:28px;">
                <p style="margin:0 0 10px;font-size:15px;font-weight:600;color:#071A36;">${greeting}</p>
                <h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;color:#071A36;">${escapeHtml(heading)}</h1>
                ${paragraphsHtml}
                ${metaHtml}

                ${
                  ctaLabel && ctaUrl
                    ? `
                  <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0 18px;">
                    <tr>
                      <td align="center" style="border-radius:10px;background:#D97706;">
                        <a href="${safeCta}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:14px 26px;font-size:15px;font-weight:700;color:#FFFBEB;text-decoration:none;border-radius:10px;background:linear-gradient(135deg,#D97706 0%,#B45309 100%);">
                          ${escapeHtml(ctaLabel)}
                        </a>
                      </td>
                    </tr>
                  </table>`
                    : ''
                }

                ${
                  secondaryNote
                    ? `<p style="margin:0;font-size:12px;line-height:1.55;color:#64748B;">${secondaryNote}</p>`
                    : ''
                }
              </td>
            </tr>

            <!-- Footer -->
            <tr>
              <td style="padding:18px 28px;background:#F6F1E7;border-top:1px solid #E6DCC8;font-size:12px;line-height:1.55;color:#64748B;">
                <div>${senderLine ? `Sent via <strong>InkPDF</strong> on behalf of ${senderLine}.` : 'Sent via <strong>InkPDF</strong>.'}</div>
                <div style="margin-top:4px;">ECT Act audit trail enabled · <a href="https://inkpdf.co" style="color:#0077E6;text-decoration:none;">inkpdf.co</a></div>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

export function buildSigningInviteEmail({
  recipientName,
  senderName,
  senderCompany,
  documentTitle,
  signingUrl,
  expiresAt,
  routingMode,
  logoUrl,
}) {
  const safeLink = safeUrl(signingUrl);
  const { name: cleanName, company: cleanCompany } = normalizeSenderPair(
    senderName,
    senderCompany
  );
  const metaRows = [
    ['Document', documentTitle || 'Untitled PDF'],
    ['From', formatSenderLine(senderName, senderCompany) || 'InkPDF Sender'],
    ...(routingMode ? [['Routing', routingMode]] : []),
    ...(expiresAt ? [['Expires', new Date(expiresAt).toLocaleString('en-ZA')]] : []),
  ];

  const html = renderEmailShell({
    preheader: `${cleanName || 'Someone'} requested your signature on "${documentTitle}".`,
    badgeText: 'Action Required',
    heading: 'Signature Requested',
    recipientName,
    senderName: cleanName,
    senderCompany: cleanCompany,
    documentTitle,
    bodyParagraphs: [
      `<strong>${escapeHtml(cleanName || 'A sender')}</strong>${
        cleanCompany ? ` (${escapeHtml(cleanCompany)})` : ''
      } has shared <strong>${escapeHtml(documentTitle || 'a document')}</strong> with you for electronic review and signing.`,
    ],
    metaRows,
    ctaLabel: 'Review & Sign Document',
    ctaUrl: signingUrl,
    secondaryNote: `Button not working? Copy and paste this link into your browser:<br /><span style="word-break:break-all;color:#071A36;">${escapeHtml(safeLink)}</span>`,
    logoUrl,
  });

  const text = [
    `Hi ${recipientName || 'there'},`,
    '',
    `${cleanName || 'A sender'}${cleanCompany ? ` (${cleanCompany})` : ''} requested your signature on "${documentTitle}".`,
    `Review & Sign Document: ${signingUrl}`,
    expiresAt ? `Expires: ${expiresAt}` : '',
    '',
    'Sent via InkPDF (https://inkpdf.co)',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    subject: `Review & Sign: ${documentTitle || 'Document'} — InkPDF`,
    html,
    text,
  };
}

export function buildEnvelopeCompletedEmail({
  recipientName,
  senderName,
  senderCompany,
  documentTitle,
  envelopeId,
  docHash,
  statusUrl,
  logoUrl,
}) {
  const { name: cleanName, company: cleanCompany } = normalizeSenderPair(
    senderName,
    senderCompany
  );
  const metaRows = [
    ['Document', documentTitle || 'Untitled PDF'],
    ['Envelope ID', envelopeId || '—'],
    ...(docHash ? [['SHA-256', `${String(docHash).slice(0, 20)}…`]] : []),
  ];

  const html = renderEmailShell({
    preheader: `All parties have signed "${documentTitle}". Final PDF attached.`,
    badgeText: 'Completed',
    heading: 'All Parties Have Signed',
    recipientName,
    senderName: cleanName,
    senderCompany: cleanCompany,
    documentTitle,
    bodyParagraphs: [
      `Signing is complete for <strong>${escapeHtml(documentTitle || 'your document')}</strong>. The finalized PDF and ECT Act completion certificate are attached to this email.`,
    ],
    metaRows,
    ctaLabel: statusUrl ? 'View Status & Audit Trail' : undefined,
    ctaUrl: statusUrl,
    secondaryNote: 'Keep the attached PDF for your records; its SHA-256 digest is recorded in the audit trail.',
    logoUrl,
  });

  const text = [
    `Hi ${recipientName || 'there'},`,
    '',
    `All parties have signed "${documentTitle}". The finalized PDF is attached.`,
    envelopeId ? `Envelope ID: ${envelopeId}` : '',
    docHash ? `SHA-256: ${docHash}` : '',
    statusUrl ? `View status & audit trail: ${statusUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    subject: `Completed: ${documentTitle || 'Document'} — InkPDF`,
    html,
    text,
  };
}

export function buildTurnReminderEmail({
  recipientName,
  senderName,
  senderCompany,
  documentTitle,
  signingUrl,
  logoUrl,
}) {
  const { name: cleanName, company: cleanCompany } = normalizeSenderPair(
    senderName,
    senderCompany
  );
  const html = renderEmailShell({
    preheader: `It is now your turn to sign "${documentTitle}".`,
    badgeText: 'Your Turn',
    heading: 'Your Turn to Sign',
    recipientName,
    senderName: cleanName,
    senderCompany: cleanCompany,
    documentTitle,
    bodyParagraphs: [
      `Previous signatories have completed their steps on <strong>${escapeHtml(documentTitle || 'this document')}</strong>. Please review and add your signature to finish the envelope.`,
    ],
    metaRows: [
      ['Document', documentTitle || 'Untitled PDF'],
      ['From', formatSenderLine(senderName, senderCompany) || 'InkPDF Sender'],
    ],
    ctaLabel: 'Review & Sign Document',
    ctaUrl: signingUrl,
    logoUrl,
  });

  const text = [
    `Hi ${recipientName || 'there'},`,
    '',
    `It is your turn to sign "${documentTitle}".`,
    `Review & Sign Document: ${signingUrl}`,
  ].join('\n');

  return {
    subject: `Reminder: Review & Sign "${documentTitle || 'Document'}" — InkPDF`,
    html,
    text,
  };
}

export function buildPaymentReceiptEmail({
  toEmail,
  transactionId,
  reference,
  amountZar,
  planName,
  senderName,
  senderCompany,
  logoUrl,
}) {
  const metaRows = [
    ['Amount Paid', `${amountZar} (ZAR)`],
    ['Reference', reference || '—'],
    ['Transaction ID', transactionId || '—'],
    ['Account', toEmail || '—'],
  ];

  const html = renderEmailShell({
    preheader: `Payment receipt for ${planName} (${amountZar}).`,
    badgeText: 'Receipt',
    heading: 'Payment Receipt',
    recipientName: '',
    senderName,
    senderCompany,
    documentTitle: planName,
    bodyParagraphs: [
      `Thank you for subscribing to <strong>${escapeHtml(planName)}</strong>. Client-side WASM document processing remains active with no daily operation cap.`,
    ],
    metaRows,
    secondaryNote: 'Keep this receipt for your ZAR accounting and VAT/tax records.',
    logoUrl,
  });

  const text = [
    'InkPDF Payment Receipt',
    `Plan: ${planName}`,
    `Amount Paid: ${amountZar} (ZAR)`,
    `Reference: ${reference}`,
    `Transaction ID: ${transactionId}`,
  ].join('\n');

  return { subject: `InkPDF Receipt - ${reference}`, html, text };
}

export function buildPopiaErasureCertificateEmail({
  toEmail,
  certificateId,
  formattedDate,
  senderName,
  senderCompany,
  logoUrl,
}) {
  const metaRows = [
    ['Certificate ID', certificateId],
    ['Account Email', toEmail],
    ['Erasure Timestamp (UTC)', formattedDate],
  ];

  const html = renderEmailShell({
    preheader: `POPIA data erasure confirmation ${certificateId}.`,
    badgeText: 'POPIA Certificate',
    heading: 'POPIA Personal Information Erasure Certificate',
    recipientName: '',
    senderName,
    senderCompany,
    documentTitle: certificateId,
    bodyParagraphs: [
      'This notice confirms that your InkPDF account and associated personal records stored in our database have been permanently deleted in accordance with POPIA.',
    ],
    metaRows,
    secondaryNote: 'If you did not request this deletion, contact InkPDF support immediately.',
    logoUrl,
  });

  const text = [
    `POPIA Data Erasure Certificate - ${certificateId}`,
    `Account Email: ${toEmail}`,
    `Erasure Timestamp (UTC): ${formattedDate}`,
  ].join('\n');

  return { subject: `POPIA Data Erasure Certificate - ${certificateId}`, html, text };
}