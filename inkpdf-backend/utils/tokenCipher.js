import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";

function getMasterKey() {
  const hex = process.env.TOKEN_ENC_KEY_HEX || "";
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error("TOKEN_ENC_KEY_HEX must be a 64-char hex (32-byte) key.");
  }
  return Buffer.from(hex, "hex");
}

export function encryptToken(plaintext, aadString) {
  if (!plaintext) return null;
  const key = getMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  if (aadString) cipher.setAAD(Buffer.from(aadString, "utf8"));

  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    ct: ct.toString("base64"),
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
  };
}

export function decryptToken(payload, aadString) {
  if (!payload?.ct || !payload?.iv || !payload?.tag) return null;
  const key = getMasterKey();
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(payload.iv, "base64")
  );
  if (aadString) decipher.setAAD(Buffer.from(aadString, "utf8"));
  decipher.setAuthTag(Buffer.from(payload.tag, "base64"));

  const pt = Buffer.concat([
    decipher.update(Buffer.from(payload.ct, "base64")),
    decipher.final(),
  ]);
  return pt.toString("utf8");
}