import express from "express";
import { encryptToken, decryptToken } from "../utils/tokenCipher.js";

const DOC_HASH_RE = /^[a-f0-9]{64}$/i;
const ALLOWED_PROVIDERS = new Set(["google_drive", "onedrive"]);

function normalizeDocHash(raw) {
  return String(raw || "").trim().toLowerCase();
}

function safeJsonObject(val, fallback = {}) {
  return val && typeof val === "object" && !Array.isArray(val) ? val : fallback;
}

export function createSyncRouter({ pool, requireAuth, requireProSync }) {
  const router = express.Router();

  router.use(requireAuth);
  if (requireProSync) router.use(requireProSync);

  // GET /api/sync/documents/:docHash
  router.get("/documents/:docHash", async (req, res) => {
    const userId = req.user.id;
    const docHash = normalizeDocHash(req.params.docHash);
    if (!DOC_HASH_RE.test(docHash)) {
      return res.status(400).json({ error: "Invalid docHash; expected SHA-256 hex." });
    }

    const { rows } = await pool.query(
      `SELECT id, doc_hash, file_name, version, last_device_id,
              highlights_by_page, notes_by_page, redactions_by_page,
              text_edits_by_page, image_replacements_by_page, viewer_state,
              cloud_provider, remote_file_id, remote_etag, last_synced_at, updated_at
         FROM synced_documents
        WHERE user_id = $1 AND doc_hash = $2`,
      [userId, docHash]
    );

    if (rows.length === 0) {
      return res.status(404).json({ code: "NOT_FOUND", version: 0 });
    }

    return res.json({ document: rows[0] });
  });

  // PUT /api/sync/documents/:docHash (Optimistic Concurrency -> 409 on stale baseVersion)
  router.put("/documents/:docHash", async (req, res) => {
    const userId = req.user.id;
    const docHash = normalizeDocHash(req.params.docHash);
    if (!DOC_HASH_RE.test(docHash)) {
      return res.status(400).json({ error: "Invalid docHash; expected SHA-256 hex." });
    }

    const {
      baseVersion = 0,
      deviceId = "unknown-device",
      fileName = "document.pdf",
      highlightsByPage,
      notesByPage,
      redactionsByPage,
      textEditsByPage,
      imageReplacementsByPage,
      viewerState,
      cloudLink,
    } = req.body || {};

    const expectedVersion = Number(baseVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
      return res.status(400).json({ error: "baseVersion must be a non-negative integer." });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const existingRes = await client.query(
        `SELECT * FROM synced_documents
          WHERE user_id = $1 AND doc_hash = $2
          FOR UPDATE`,
        [userId, docHash]
      );

      // First-time sync for this document
      if (existingRes.rows.length === 0) {
        if (expectedVersion !== 0) {
          await client.query("ROLLBACK");
          return res.status(409).json({
            code: "SYNC_CONFLICT",
            reason: "DOCUMENT_MISSING_ON_SERVER",
            serverVersion: 0,
            serverDocument: null,
          });
        }

        const insertRes = await client.query(
          `INSERT INTO synced_documents (
             user_id, doc_hash, file_name, version, last_device_id,
             highlights_by_page, notes_by_page, redactions_by_page,
             text_edits_by_page, image_replacements_by_page, viewer_state,
             cloud_provider, remote_file_id, remote_etag, last_synced_at
           )
           VALUES ($1,$2,$3,1,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12,$13,NOW())
           RETURNING *`,
          [
            userId,
            docHash,
            String(fileName).slice(0, 255),
            String(deviceId).slice(0, 128),
            JSON.stringify(safeJsonObject(highlightsByPage)),
            JSON.stringify(safeJsonObject(notesByPage)),
            JSON.stringify(safeJsonObject(redactionsByPage)),
            JSON.stringify(safeJsonObject(textEditsByPage)),
            JSON.stringify(safeJsonObject(imageReplacementsByPage)),
            JSON.stringify(safeJsonObject(viewerState, { pageNum: 1, scale: 1.2, rotation: 0 })),
            cloudLink?.provider ?? null,
            cloudLink?.remoteFileId ?? null,
            cloudLink?.remoteEtag ?? null,
          ]
        );

        const created = insertRes.rows[0];
        await client.query(
          `INSERT INTO document_sync_revisions (document_id, version, device_id, patch_meta)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [created.id, created.version, String(deviceId), JSON.stringify({ initial: true })]
        );

        await client.query("COMMIT");
        return res.status(200).json({ version: created.version, document: created });
      }

      const current = existingRes.rows[0];
      if (Number(current.version) !== expectedVersion) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          code: "SYNC_CONFLICT",
          serverVersion: Number(current.version),
          serverDocument: current,
        });
      }

      const nextVersion = Number(current.version) + 1;
      const nextProvider =
        cloudLink && "provider" in cloudLink ? cloudLink.provider : current.cloud_provider;
      const nextFileId =
        cloudLink && "remoteFileId" in cloudLink ? cloudLink.remoteFileId : current.remote_file_id;
      const nextEtag =
        cloudLink && "remoteEtag" in cloudLink ? cloudLink.remoteEtag : current.remote_etag;

      const updateRes = await client.query(
        `UPDATE synced_documents
            SET file_name = $3,
                version = $4,
                last_device_id = $5,
                highlights_by_page = $6::jsonb,
                notes_by_page = $7::jsonb,
                redactions_by_page = $8::jsonb,
                text_edits_by_page = $9::jsonb,
                image_replacements_by_page = $10::jsonb,
                viewer_state = $11::jsonb,
                cloud_provider = $12,
                remote_file_id = $13,
                remote_etag = $14,
                last_synced_at = NOW(),
                updated_at = NOW()
          WHERE id = $1 AND version = $2
          RETURNING *`,
        [
          current.id,
          current.version,
          String(fileName || current.file_name).slice(0, 255),
          nextVersion,
          String(deviceId).slice(0, 128),
          JSON.stringify(
            highlightsByPage !== undefined
              ? safeJsonObject(highlightsByPage)
              : current.highlights_by_page
          ),
          JSON.stringify(
            notesByPage !== undefined ? safeJsonObject(notesByPage) : current.notes_by_page
          ),
          JSON.stringify(
            redactionsByPage !== undefined
              ? safeJsonObject(redactionsByPage)
              : current.redactions_by_page
          ),
          JSON.stringify(
            textEditsByPage !== undefined
              ? safeJsonObject(textEditsByPage)
              : current.text_edits_by_page
          ),
          JSON.stringify(
            imageReplacementsByPage !== undefined
              ? safeJsonObject(imageReplacementsByPage)
              : current.image_replacements_by_page
          ),
          JSON.stringify(
            viewerState !== undefined ? safeJsonObject(viewerState) : current.viewer_state
          ),
          nextProvider,
          nextFileId,
          nextEtag,
        ]
      );

      if (updateRes.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(409).json({
          code: "SYNC_CONFLICT",
          serverVersion: Number(current.version),
          serverDocument: current,
        });
      }

      const updated = updateRes.rows[0];
      await client.query(
        `INSERT INTO document_sync_revisions (document_id, version, device_id, patch_meta)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [updated.id, updated.version, String(deviceId), JSON.stringify({ provider: nextProvider })]
      );

      await client.query("COMMIT");
      return res.status(200).json({ version: updated.version, document: updated });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  // POST /api/cloud/:provider/connect (persist AES-256-GCM encrypted OAuth tokens)
  router.post("/cloud/:provider/connect", async (req, res) => {
    const provider = String(req.params.provider || "");
    if (!ALLOWED_PROVIDERS.has(provider)) {
      return res.status(400).json({ error: "Unsupported cloud provider." });
    }

    const { accessToken, refreshToken, expiresInSec, accountEmail, scopes = [] } =
      req.body || {};
    if (!accessToken) {
      return res.status(400).json({ error: "accessToken is required." });
    }

    const userId = req.user.id;
    const aad = `${userId}:${provider}`;
    const encAccess = encryptToken(accessToken, aad);
    const encRefresh = refreshToken ? encryptToken(refreshToken, aad) : null;
    const expiresAt = expiresInSec
      ? new Date(Date.now() + Number(expiresInSec) * 1000).toISOString()
      : null;

    await pool.query(
      `INSERT INTO cloud_oauth_tokens (
         user_id, provider, account_email, scopes,
         access_token_ct, access_token_iv, access_token_tag,
         refresh_token_ct, refresh_token_iv, refresh_token_tag,
         expires_at, revoked_at, updated_at
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,NOW())
       ON CONFLICT (user_id, provider) DO UPDATE
          SET account_email = EXCLUDED.account_email,
              scopes = EXCLUDED.scopes,
              access_token_ct = EXCLUDED.access_token_ct,
              access_token_iv = EXCLUDED.access_token_iv,
              access_token_tag = EXCLUDED.access_token_tag,
              refresh_token_ct = COALESCE(EXCLUDED.refresh_token_ct, cloud_oauth_tokens.refresh_token_ct),
              refresh_token_iv = COALESCE(EXCLUDED.refresh_token_iv, cloud_oauth_tokens.refresh_token_iv),
              refresh_token_tag = COALESCE(EXCLUDED.refresh_token_tag, cloud_oauth_tokens.refresh_token_tag),
              expires_at = EXCLUDED.expires_at,
              revoked_at = NULL,
              updated_at = NOW()`,
      [
        userId,
        provider,
        accountEmail || null,
        Array.isArray(scopes) ? scopes : [],
        encAccess.ct,
        encAccess.iv,
        encAccess.tag,
        encRefresh?.ct ?? null,
        encRefresh?.iv ?? null,
        encRefresh?.tag ?? null,
        expiresAt,
      ]
    );

    return res.json({ connected: true, provider, accountEmail: accountEmail || null });
  });

  // POST /api/cloud/:provider/disconnect
  router.post("/cloud/:provider/disconnect", async (req, res) => {
    const provider = String(req.params.provider || "");
    if (!ALLOWED_PROVIDERS.has(provider)) {
      return res.status(400).json({ error: "Unsupported cloud provider." });
    }

    await pool.query(
      `UPDATE cloud_oauth_tokens
          SET revoked_at = NOW(), updated_at = NOW()
        WHERE user_id = $1 AND provider = $2`,
      [req.user.id, provider]
    );

    return res.json({ disconnected: true, provider });
  });

  // Helper example for server-side Drive/OneDrive calls (never return raw tokens to client)
  router.get("/cloud/:provider/status", async (req, res) => {
    const provider = String(req.params.provider || "");
    if (!ALLOWED_PROVIDERS.has(provider)) {
      return res.status(400).json({ error: "Unsupported cloud provider." });
    }

    const { rows } = await pool.query(
      `SELECT account_email, expires_at, revoked_at, access_token_ct, access_token_iv, access_token_tag
         FROM cloud_oauth_tokens
        WHERE user_id = $1 AND provider = $2`,
      [req.user.id, provider]
    );

    const row = rows[0];
    if (!row || row.revoked_at) {
      return res.json({ connected: false, provider });
    }

    // Verify ciphertext integrity on read
    decryptToken(
      { ct: row.access_token_ct, iv: row.access_token_iv, tag: row.access_token_tag },
      `${req.user.id}:${provider}`
    );

    return res.json({
      connected: true,
      provider,
      accountEmail: row.account_email,
      expiresAt: row.expires_at,
    });
  });

  return router;
}