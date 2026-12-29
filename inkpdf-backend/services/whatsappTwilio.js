export function normalizeE164(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  let s = String(value).trim();
  if (!s) return null;

  if (s.startsWith('whatsapp:')) {
    s = s.slice('whatsapp:'.length).trim();
  }
  if (s.startsWith('00')) {
    s = '+' + s.slice(2);
  }

  const hasPlus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (!digits || digits.length < 7 || digits.length > 15) return null;

  if (!hasPlus && digits.startsWith('0') && digits.length === 10) {
    return `+27${digits.slice(1)}`;
  }

  return `+${digits}`;
}

function toWhatsAppAddress(value) {
  const e164 = normalizeE164(value);
  return e164 ? `whatsapp:${e164}` : null;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function verifyTwilioSignature(requestUrl, formParamsObj, signatureHeader, authToken) {
  if (!signatureHeader || !authToken || !requestUrl) return false;

  const sortedKeys = Object.keys(formParamsObj || {}).sort();
  let data = requestUrl;
  for (const key of sortedKeys) {
    const val = formParamsObj[key];
    data += key + (val ?? '');
  }

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(authToken),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign']
  );

  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  const bytes = new Uint8Array(sigBuf);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const expectedBase64 = btoa(binary);

  return timingSafeEqualStr(expectedBase64, signatureHeader.trim());
}

/**
 * Send a WhatsApp message via Twilio Programmable Messaging API.
 * Uses approved Content Templates (ContentSid + ContentVariables) when templateName
 * starts with "HX", otherwise sends a plain Body message (valid within 24h session window).
 */
export async function sendEnvelopeWhatsAppTemplate(env, {
  toE164,
  templateName,
  parameters = [],
  statusCallbackUrl = null,
}) {
  const toAddress = toWhatsAppAddress(toE164);
  if (!toAddress) {
    throw new Error('Invalid E.164 recipient phone number');
  }

  const accountSid = env?.TWILIO_ACCOUNT_SID;
  const authToken = env?.TWILIO_AUTH_TOKEN;
  const fromRaw = env?.TWILIO_WHATSAPP_FROM;
  const messagingServiceSid = env?.TWILIO_MESSAGING_SERVICE_SID;

  if (!accountSid || !authToken) {
    throw new Error('Twilio credentials (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN) are not configured');
  }
  if (!fromRaw && !messagingServiceSid) {
    throw new Error('Twilio sender (TWILIO_WHATSAPP_FROM or TWILIO_MESSAGING_SERVICE_SID) is not configured');
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`;
  const form = new URLSearchParams();
  form.set('To', toAddress);

  if (messagingServiceSid) {
    form.set('MessagingServiceSid', messagingServiceSid);
  } else {
    const fromAddress = toWhatsAppAddress(fromRaw);
    if (!fromAddress) {
      throw new Error('Invalid TWILIO_WHATSAPP_FROM phone number');
    }
    form.set('From', fromAddress);
  }

  const callback = statusCallbackUrl || env?.TWILIO_STATUS_CALLBACK_URL || '';
  if (callback) {
    form.set('StatusCallback', callback);
  }

  const tpl = String(templateName || '').trim();
  const cleanParams = (Array.isArray(parameters) ? parameters : [])
    .filter((p) => p !== undefined && p !== null && String(p).trim() !== '')
    .map((p) => String(p));

  if (tpl.startsWith('HX')) {
    form.set('ContentSid', tpl);
    if (cleanParams.length > 0) {
      const vars = {};
      cleanParams.forEach((val, idx) => {
        vars[String(idx + 1)] = val;
      });
      form.set('ContentVariables', JSON.stringify(vars));
    }
  } else {
    // Fallback for sandbox / 24h customer care window testing without a ContentSid
    const bodyText =
      cleanParams.length > 0
        ? cleanParams.join(' - ')
        : 'InkPDF notification';
    form.set('Body', bodyText);
  }

  const authHeader = 'Basic ' + btoa(`${accountSid}:${authToken}`);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: form.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg =
      data?.message ||
      `Twilio WhatsApp API error (${res.status})`;
    throw new Error(errMsg);
  }

  const sid = data?.sid || null;
  if (!sid) {
    throw new Error('Twilio did not return a message SID');
  }

  return { wamid: sid, sid, raw: data };
}