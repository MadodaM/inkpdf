import * as pdfjsLib from "pdfjs-dist";
import { PDFDocument } from "pdf-lib";

export function normalizeForAudit(input = "") {
  return String(input)
    .toLowerCase()
    .replace(/[\s\-_./()[\]:;,'"`]+/g, "")
    .trim();
}

export async function auditRedactedPdfBytes(
  pdfBytes,
  {
    forbiddenTerms = [],
    expectMetadataStripped = false,
    expectedProducer = "InkPDF Flattener",
  } = {}
) {
  const bytes = pdfBytes instanceof Uint8Array ? pdfBytes : new Uint8Array(pdfBytes);

  // 1. Metadata & info-dict check via pdf-lib
  const pdfLibDoc = await PDFDocument.load(bytes.slice(), { ignoreEncryption: true });
  const metadata = {
    title: pdfLibDoc.getTitle() ?? "",
    author: pdfLibDoc.getAuthor() ?? "",
    subject: pdfLibDoc.getSubject() ?? "",
    keywords: pdfLibDoc.getKeywords() ?? "",
    producer: pdfLibDoc.getProducer() ?? "",
    creator: pdfLibDoc.getCreator() ?? "",
  };

  const metadataIssues = [];
  if (expectMetadataStripped) {
    for (const key of ["title", "author", "subject", "keywords"]) {
      if (metadata[key].trim() !== "") {
        metadataIssues.push(`metadata.${key} is not empty`);
      }
    }
    if (metadata.creator && metadata.creator !== "InkPDF") {
      metadataIssues.push(`unexpected creator: ${metadata.creator}`);
    }
    if (metadata.producer && metadata.producer !== expectedProducer) {
      metadataIssues.push(`unexpected producer: ${metadata.producer}`);
    }

    const rawLatin1 = new TextDecoder("latin1").decode(bytes);
    if (/\/Author\s*\((?!\s*\))/i.test(rawLatin1) || /\/Subject\s*\((?!\s*\))/i.test(rawLatin1)) {
      metadataIssues.push("raw PDF Info dictionary still contains Author/Subject");
    }
  }

  // 2. Normalized text-layer check via pdfjs-dist
  const task = pdfjsLib.getDocument({ data: bytes.slice() });
  const doc = await task.promise;
  const textChunks = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      textChunks.push(
        (content.items || [])
          .map((item) => ("str" in item ? item.str : ""))
          .join(" ")
      );
      page.cleanup();
    }
  } finally {
    await doc.destroy().catch(() => {});
  }

  const normalizedHaystack = normalizeForAudit(textChunks.join(" "));
  const termHits = (forbiddenTerms || [])
    .map((term) => ({ raw: String(term || "").trim(), norm: normalizeForAudit(term) }))
    .filter((t) => t.norm.length >= 3 && normalizedHaystack.includes(t.norm))
    .map((t) => t.raw);

  return {
    passed: termHits.length === 0 && metadataIssues.length === 0,
    termHits,
    metadata,
    metadataIssues,
  };
}