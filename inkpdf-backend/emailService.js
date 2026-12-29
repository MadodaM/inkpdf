import { Resend } from 'resend';
import {
  buildSigningInviteEmail,
  buildTurnReminderEmail,
  buildEnvelopeCompletedEmail,
  buildPaymentReceiptEmail,
  buildPopiaErasureCertificateEmail,
} from './emailTemplates.js';

function getResendClient(apiKey) {
  const key = apiKey || process.env.RESEND_API_KEY;
  if (!key) return null;
  return new Resend(key);
}

function getFromAddress(envFrom) {
  return envFrom || process.env.EMAIL_FROM || 'InkPDF <noreply@inkpdf.co>';
}

function isSafeHttpUrl(url) {
  try {
    const parsed = new URL(String(url));
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function resolveSenderDisplayName({ senderName, senderCompany, fallbackEmail, env }) {
  const trimmedName = String(senderName || '').trim();
  const trimmedCompany = String(
    senderCompany || env?.SENDER_COMPANY || env?.BRAND_COMPANY || ''
  ).trim();
  const fallback = String(fallbackEmail || '').trim();

  // Prefer an explicit human display name when provided
  if (trimmedName && !isValidEmail(trimmedName)) {
    return trimmedName;
  }

  // Prefer the actual owner email over a generic "InkPDF" company fallback
  if (trimmedName && isValidEmail(trimmedName)) {
    return trimmedName;
  }

  if (fallback && isValidEmail(fallback)) {
    return fallback;
  }

  if (trimmedCompany && trimmedCompany.toLowerCase() !== 'inkpdf') {
    return trimmedCompany;
  }

  if (trimmedCompany) {
    return trimmedCompany;
  }

  return 'InkPDF';
}

function resolveSenderCompany({ senderName, senderCompany, env }) {
  const trimmedCompany = String(
    senderCompany || env?.SENDER_COMPANY || env?.BRAND_COMPANY || ''
  ).trim();

  if (!trimmedCompany) return undefined;

  // Suppress redundant "on behalf of InkPDF" when the platform itself is the fallback
  if (trimmedCompany.toLowerCase() === 'inkpdf') {
    return undefined;
  }

  // Suppress when identical to the resolved sender name
  if (senderName && trimmedCompany.toLowerCase() === String(senderName).trim().toLowerCase()) {
    return undefined;
  }

  return trimmedCompany;
}

function normalizeReplyTo(replyTo) {
  const clean = String(replyTo || '').trim();
  return isValidEmail(clean) ? clean : undefined;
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
  senderName,
  senderCompany,
  logoUrl,
  env,
}) {
  const apiKey = env?.RESEND_API_KEY || process.env.RESEND_API_KEY;
  if (!toEmail || !apiKey) return;

  const resend = getResendClient(apiKey);
  const resolvedSenderName = resolveSenderDisplayName({
    senderName,
    senderCompany,
    env,
  });
  const resolvedSenderCompany = resolveSenderCompany({
    senderName: resolvedSenderName,
    senderCompany,
    env,
  });
  const template = buildPaymentReceiptEmail({
    toEmail,
    transactionId,
    reference,
    amountZar,
    planName,
    senderName: resolvedSenderName,
    senderCompany: resolvedSenderCompany,
    logoUrl: logoUrl || env?.BRAND_LOGO_URL || process.env.BRAND_LOGO_URL,
  });

  const { data, error } = await resend.emails.send({
    from: getFromAddress(env?.EMAIL_FROM),
    to: [toEmail],
    subject: template.subject,
    html: template.html,
    text: template.text,
  });

  if (error) {
    console.error('Failed to send payment receipt email:', error);
  }
  return data;
}

/**
 * Sends a formal POPIA data erasure confirmation certificate upon account deletion.
 */
export async function sendPopiaErasureCertificate({
  toEmail,
  userId,
  deletedAt = new Date(),
  senderName,
  senderCompany,
  logoUrl,
  env,
}) {
  const apiKey = env?.RESEND_API_KEY || process.env.RESEND_API_KEY;
  if (!toEmail || !apiKey) return;

  const certificateId = `POPIA-DEL-${userId}-${Date.now()}`;
  const formattedDate =
    deletedAt instanceof Date ? deletedAt.toISOString() : new Date(deletedAt).toISOString();

  const resend = getResendClient(apiKey);
  const resolvedSenderName = resolveSenderDisplayName({
    senderName,
    senderCompany,
    env,
  });
  const resolvedSenderCompany = resolveSenderCompany({
    senderName: resolvedSenderName,
    senderCompany,
    env,
  });
  const template = buildPopiaErasureCertificateEmail({
    toEmail,
    certificateId,
    formattedDate,
    senderName: resolvedSenderName,
    senderCompany: resolvedSenderCompany,
    logoUrl: logoUrl || env?.BRAND_LOGO_URL || process.env.BRAND_LOGO_URL,
  });

  const { data, error } = await resend.emails.send({
    from: getFromAddress(env?.EMAIL_FROM),
    to: [toEmail],
    subject: template.subject,
    html: template.html,
    text: template.text,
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
  routingMode,
  senderName,
  senderCompany,
  replyTo,
  logoUrl,
  isReminder = false,
  env,
}) {
  const apiKey = env?.RESEND_API_KEY || process.env.RESEND_API_KEY;
  if (!toEmail || !apiKey) return;
  if (!isSafeHttpUrl(signUrl)) {
    console.error('Refusing to send signing invite with invalid URL:', signUrl);
    return;
  }

  const resend = getResendClient(apiKey);
  const resolvedLogo = logoUrl || env?.BRAND_LOGO_URL || process.env.BRAND_LOGO_URL;
  const resolvedSenderName = resolveSenderDisplayName({
    senderName,
    senderCompany,
    fallbackEmail: replyTo,
    env,
  });
  const resolvedSenderCompany = resolveSenderCompany({
    senderName: resolvedSenderName,
    senderCompany,
    env,
  });
  const resolvedReplyTo = normalizeReplyTo(replyTo);

  const template = isReminder
    ? buildTurnReminderEmail({
        recipientName: recipientName || toEmail,
        senderName: resolvedSenderName,
        senderCompany: resolvedSenderCompany,
        documentTitle: envelopeTitle || 'Document',
        signingUrl: signUrl,
        logoUrl: resolvedLogo,
      })
    : buildSigningInviteEmail({
        recipientName: recipientName || toEmail,
        senderName: resolvedSenderName,
        senderCompany: resolvedSenderCompany,
        documentTitle: envelopeTitle || 'Document',
        signingUrl: signUrl,
        expiresAt,
        routingMode,
        logoUrl: resolvedLogo,
      });

  const payload = {
    from: getFromAddress(env?.EMAIL_FROM),
    to: [toEmail],
    subject: template.subject,
    html: template.html,
    text: template.text,
  };
  if (resolvedReplyTo) {
    payload.replyTo = resolvedReplyTo;
  }

  const { data, error } = await resend.emails.send(payload);

  if (error) {
    console.error('Failed to send signing invite email:', error);
  }
  return data;
}

/**
 * Sends the completion notice (and optional finalized PDF attachment) once all parties sign.
 */
export async function sendEnvelopeCompletedEmail({
  toEmail,
  recipientName,
  envelopeTitle,
  envelopeId,
  docHash,
  statusUrl,
  senderName,
  senderCompany,
  replyTo,
  logoUrl,
  attachments,
  env,
}) {
  const apiKey = env?.RESEND_API_KEY || process.env.RESEND_API_KEY;
  if (!toEmail || !apiKey) return;
  if (statusUrl && !isSafeHttpUrl(statusUrl)) {
    console.error('Refusing to send completion email with invalid status URL:', statusUrl);
    return;
  }

  const resend = getResendClient(apiKey);
  const resolvedSenderName = resolveSenderDisplayName({
    senderName,
    senderCompany,
    fallbackEmail: replyTo,
    env,
  });
  const resolvedSenderCompany = resolveSenderCompany({
    senderName: resolvedSenderName,
    senderCompany,
    env,
  });
  const resolvedReplyTo = normalizeReplyTo(replyTo);

  const template = buildEnvelopeCompletedEmail({
    recipientName: recipientName || toEmail,
    senderName: resolvedSenderName,
    senderCompany: resolvedSenderCompany,
    documentTitle: envelopeTitle || 'Document',
    envelopeId,
    docHash,
    statusUrl,
    logoUrl: logoUrl || env?.BRAND_LOGO_URL || process.env.BRAND_LOGO_URL,
  });

  const payload = {
    from: getFromAddress(env?.EMAIL_FROM),
    to: [toEmail],
    subject: template.subject,
    html: template.html,
    text: template.text,
  };
  if (resolvedReplyTo) {
    payload.replyTo = resolvedReplyTo;
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    payload.attachments = attachments;
  }

  const { data, error } = await resend.emails.send(payload);
  if (error) {
    console.error('Failed to send envelope completed email:', error);
  }
  return data;
}

export async function sendEmailVerification({
  toEmail,
  verifyUrl,
  senderName,
  senderCompany,
  logoUrl,
  env,
}) {
  const apiKey = env?.RESEND_API_KEY || process.env.RESEND_API_KEY;
  if (!toEmail || !apiKey) return;
  if (!isSafeHttpUrl(verifyUrl)) {
    console.error('Refusing to send verification email with invalid URL:', verifyUrl);
    return;
  }

  const resend = getResendClient(apiKey);
  const resolvedSenderName = resolveSenderDisplayName({
    senderName,
    senderCompany,
    env,
  });
  const resolvedSenderCompany = resolveSenderCompany({
    senderName: resolvedSenderName,
    senderCompany,
    env,
  });
  const resolvedLogo = logoUrl || env?.BRAND_LOGO_URL || process.env.BRAND_LOGO_URL;

  const subject = 'Verify your new InkPDF email address';
  const text = [
    `Confirm your new email address for InkPDF (${toEmail}).`,
    `This verification link expires in 24 hours: ${verifyUrl}`,
    'If you did not request this change, you can ignore this message.',
  ].join('\n\n');
  const html = `
    <div style="font-family:sans-serif;max-width:560px;margin:0 auto;line-height:1.5;color:#111827;">
      ${resolvedLogo ? `<img src="${resolvedLogo}" alt="InkPDF" style="height:28px;margin-bottom:16px;" />` : ''}
      <h2 style="margin:0 0 12px;">Verify your new email address</h2>
      <p>Confirm <strong>${toEmail}</strong> for your ${resolvedSenderCompany || resolvedSenderName || 'InkPDF'} account.</p>
      <p style="margin:24px 0;">
        <a href="${verifyUrl}" style="background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;display:inline-block;">
          Verify Email Address
        </a>
      </p>
      <p style="font-size:13px;color:#6b7280;">This link expires in 24 hours. If you didn't request this change, ignore this email.</p>
    </div>
  `;

  const { data, error } = await resend.emails.send({
    from: getFromAddress(env?.EMAIL_FROM),
    to: [toEmail],
    subject,
    html,
    text,
  });

  if (error) {
    console.error('Failed to send email verification:', error);
  }
  return data;
}