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
  if (trimmedName && !isValidEmail(trimmedName)) {
    return trimmedName;
  }

  const trimmedCompany = String(senderCompany || env?.SENDER_COMPANY || env?.BRAND_COMPANY || '').trim();
  if (trimmedCompany) {
    return trimmedCompany;
  }

  if (trimmedName) {
    return trimmedName;
  }

  const fallback = String(fallbackEmail || '').trim();
  if (fallback) {
    return fallback;
  }

  return 'InkPDF';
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
  const template = buildPaymentReceiptEmail({
    toEmail,
    transactionId,
    reference,
    amountZar,
    planName,
    senderName: resolvedSenderName,
    senderCompany,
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
  const template = buildPopiaErasureCertificateEmail({
    toEmail,
    certificateId,
    formattedDate,
    senderName: resolvedSenderName,
    senderCompany,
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
  const resolvedReplyTo = normalizeReplyTo(replyTo);

  const template = isReminder
    ? buildTurnReminderEmail({
        recipientName: recipientName || toEmail,
        senderName: resolvedSenderName,
        senderCompany,
        documentTitle: envelopeTitle || 'Document',
        signingUrl: signUrl,
        logoUrl: resolvedLogo,
      })
    : buildSigningInviteEmail({
        recipientName: recipientName || toEmail,
        senderName: resolvedSenderName,
        senderCompany,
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
    payload.reply_to = resolvedReplyTo;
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
  const resolvedReplyTo = normalizeReplyTo(replyTo);

  const template = buildEnvelopeCompletedEmail({
    recipientName: recipientName || toEmail,
    senderName: resolvedSenderName,
    senderCompany,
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
    payload.reply_to = resolvedReplyTo;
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