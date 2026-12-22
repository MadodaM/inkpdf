import { Resend } from 'resend';

const resend = new Resend(process.env.RESEND_API_KEY);
const FROM_ADDRESS = process.env.EMAIL_FROM || 'InkPDF <onboarding@resend.dev>';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

/**
 * Sends a ZAR payment receipt after a successful Yoco / Walletdoc transaction.
 */
export async function sendPaymentReceiptEmail({
  toEmail,
  transactionId,
  reference,
  amountZar = 'R150.00',
  planName = 'InkPDF Pro (Monthly)',
}) {
  if (!toEmail || !process.env.RESEND_API_KEY) return;

  const { data, error } = await resend.emails.send({
    from: FROM_ADDRESS,
    to: [toEmail],
    subject: `InkPDF Receipt - ${reference}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
        <h2 style="color: #4f46e5;">InkPDF Payment Receipt</h2>
        <p>Thank you for subscribing to <strong>${escapeHtml(planName)}</strong>.</p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #64748b;">Amount Paid</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-weight: bold;">${escapeHtml(amountZar)} (ZAR)</td>
          </tr>
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #64748b;">Reference</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(reference)}</td>
          </tr>
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #64748b;">Transaction ID</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(transactionId)}</td>
          </tr>
        </table>
        <p style="font-size: 12px; color: #64748b;">
          Client-side WASM document processing remains active with no daily operation cap.
        </p>
      </div>
    `,
  });

  if (error) {
    console.error('Failed to send payment receipt email:', error);
  }
  return data;
}

/**
 * Sends a formal POPIA data erasure confirmation certificate upon account deletion.
 */
export async function sendPopiaErasureCertificate({ toEmail, userId, deletedAt = new Date() }) {
  if (!toEmail || !process.env.RESEND_API_KEY) return;

  const certificateId = `POPIA-DEL-${userId}-${Date.now()}`;
  const formattedDate = deletedAt.toISOString();

  const { data, error } = await resend.emails.send({
    from: FROM_ADDRESS,
    to: [toEmail],
    subject: `POPIA Data Erasure Certificate - ${certificateId}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
        <h2 style="color: #4f46e5;">POPIA Personal Information Erasure Certificate</h2>
        <p>
          This notice confirms that your InkPDF account and associated personal records stored in our database
          have been permanently deleted in accordance with the Protection of Personal Information Act (POPIA).
        </p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #64748b;">Certificate ID</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; font-weight: bold;">${escapeHtml(certificateId)}</td>
          </tr>
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #64748b;">Account Email</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(toEmail)}</td>
          </tr>
          <tr>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0; color: #64748b;">Erasure Timestamp (UTC)</td>
            <td style="padding: 8px; border-bottom: 1px solid #e2e8f0;">${escapeHtml(formattedDate)}</td>
          </tr>
        </table>
        <p style="font-size: 12px; color: #64748b;">
          If you did not request this deletion, please contact InkPDF support immediately.
        </p>
      </div>
    `,
  });

  if (error) {
    console.error('Failed to send POPIA erasure certificate:', error);
  }
  return data;
}

/**
 * Sends a Tier 6 magic-link signing invitation (or reminder) to an envelope recipient.
 */
export async function sendSigningInviteEmail({
  toEmail,
  recipientName,
  envelopeTitle,
  signUrl,
  expiresAt,
  isReminder = false,
}) {
  if (!toEmail || !process.env.RESEND_API_KEY) return;
  if (!isSafeHttpUrl(signUrl)) {
    console.error('Refusing to send signing invite with invalid URL:', signUrl);
    return;
  }

  const safeName = escapeHtml(recipientName || toEmail);
  const safeTitle = escapeHtml(envelopeTitle || 'Document');
  const safeUrl = escapeHtml(signUrl);
  const expiryText = expiresAt
    ? `<p style="font-size: 13px; color: #64748b;">This signing link expires on <strong>${escapeHtml(
        new Date(expiresAt).toLocaleDateString('en-ZA')
      )}</strong>.</p>`
    : '';

  const subjectPrefix = isReminder ? 'Reminder: Sign' : 'Action required: Sign';

  const { data, error } = await resend.emails.send({
    from: FROM_ADDRESS,
    to: [toEmail],
    subject: `${subjectPrefix} "${envelopeTitle}" on InkPDF`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; color: #0f172a;">
        <h2 style="color: #4f46e5;">InkPDF Document Signing Request</h2>
        <p>Hi ${safeName},</p>
        <p>
          ${isReminder ? 'This is a friendly reminder to review and sign' : 'You have been invited to review and sign'}
          <strong>${safeTitle}</strong>.
        </p>
        <p style="margin: 24px 0;">
          <a
            href="${safeUrl}"
            style="background: #4f46e5; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;"
          >
            Review &amp; Sign Document
          </a>
        </p>
        ${expiryText}
        <p style="font-size: 12px; color: #64748b;">
          For your security, this link is single-use for your signing turn and logged under ECT Act audit rules.
        </p>
      </div>
    `,
  });

  if (error) {
    console.error('Failed to send signing invite email:', error);
  }
  return data;
}