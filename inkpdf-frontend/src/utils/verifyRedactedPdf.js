import * as pdfjsLib from 'pdfjs-dist';

export async function verifyTermsAbsentFromPdf(pdfBytes, forbiddenTerms = []) {
  const doc = await pdfjsLib.getDocument({ data: pdfBytes.slice() }).promise;
  const chunks = [];

  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    const pageText = content.items.map((item) => ('str' in item ? item.str : '')).join(' ');
    chunks.push(pageText);
    page.cleanup();
  }

  const fullText = chunks.join('\n').toLowerCase();
  const hits = forbiddenTerms.filter((term) => {
    const needle = String(term || '').trim().toLowerCase();
    return needle.length > 0 && fullText.includes(needle);
  });

  return {
    passed: hits.length === 0,
    hits,
    extractedCharCount: fullText.length,
  };
}