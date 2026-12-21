import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { auditRedactedPdfBytes, normalizeForAudit } from "../src/utils/verifyRedactionAudit.js";

test("normalizeForAudit strips spaces, hyphens, and punctuation", () => {
  assert.equal(normalizeForAudit("900101-5009-087"), "9001015009087");
  assert.equal(normalizeForAudit("900101 5009 087"), "9001015009087");
});

test("audit catches unstripped metadata and formatted ID leaks", async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  page.drawText("ID: 900101-5009-087", { x: 50, y: 300, size: 14, font });

  doc.setTitle("Draft CV");
  doc.setAuthor("Jane Doe");
  doc.setProducer("InkPDF Flattener");
  doc.setCreator("InkPDF");

  const bytes = await doc.save();
  const result = await auditRedactedPdfBytes(bytes, {
    forbiddenTerms: ["900101 5009 087"],
    expectMetadataStripped: true,
  });

  assert.equal(result.passed, false);
  assert.deepEqual(result.termHits, ["900101 5009 087"]);
  assert.ok(result.metadataIssues.length > 0);
});