import { SignJWT, jwtVerify } from 'jose';

const RELEASE_ISSUER = 'api.inkpdf.co';
const RELEASE_AUDIENCE = 'inkpdf.co:download-release';

function getSigningKey(secret) {
  return new TextEncoder().encode(secret);
}

export async function signReleaseJwt(secret, { userId, jti, job, ttlSeconds = 90 }) {
  const nowSec = Math.floor(Date.now() / 1000);

  return new SignJWT({
    jti,
    jobId: job.id,
    operation: job.operation,
    billingMode: job.billing_mode,
    artifactId: job.artifact_id ?? null,
    artifactHashSha256: job.artifact_hash_sha256 ?? null,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(RELEASE_ISSUER)
    .setAudience(RELEASE_AUDIENCE)
    .setSubject(String(userId))
    .setJti(jti)
    .setIssuedAt(nowSec)
    .setExpirationTime(nowSec + ttlSeconds)
    .sign(getSigningKey(secret));
}

export async function verifyReleaseJwt(secret, token) {
  const { payload } = await jwtVerify(token, getSigningKey(secret), {
    issuer: RELEASE_ISSUER,
    audience: RELEASE_AUDIENCE,
    clockTolerance: 5,
  });
  return payload;
}