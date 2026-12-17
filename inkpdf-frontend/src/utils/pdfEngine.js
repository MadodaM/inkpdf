import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';

function isByteView(value) {
  return ArrayBuffer.isView(value) && !(value instanceof DataView);
}

async function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input.slice());
  }
  if (isByteView(input)) {
    const start = input.byteOffset;
    const end = start + input.byteLength;
    return new Uint8Array(input.buffer.slice(start, end));
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input.slice(0));
  }
  if (typeof input?.arrayBuffer === 'function') {
    return new Uint8Array(await input.arrayBuffer());
  }
  return null;
}

/**
 * Merges multiple PDF File objects (or ArrayBuffer / Uint8Array inputs) in the browser.
 * @param {Array<File|ArrayBuffer|Uint8Array>} files
 * @returns {Promise<Uint8Array>} Merged PDF bytes
 */
export async function mergePDFs(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('At least one PDF file is required to merge.');
  }

  const mergedPdf = await PDFDocument.create();

  for (const file of files) {
    const bytes = await toUint8Array(file);
    if (!bytes) {
      throw new Error('Unsupported file input provided to mergePDFs.');
    }

    const pdf = await PDFDocument.load(bytes);
    const pageIndices = pdf.getPageIndices();
    if (pageIndices.length === 0) continue;

    const copiedPages = await mergedPdf.copyPages(pdf, pageIndices);
    for (const page of copiedPages) {
      mergedPdf.addPage(page);
    }
  }

  return await mergedPdf.save();
}

/**
 * Rotates a specific page by a given angle (default: 90 degrees clockwise).
 * @param {ArrayBuffer|Uint8Array} pdfBytes
 * @param {number} pageIndex
 * @param {number} [angleDelta=90]
 * @returns {Promise<Uint8Array>} Modified PDF bytes
 */
export async function rotatePage(pdfBytes, pageIndex, angleDelta = 90) {
  const bytes = await toUint8Array(pdfBytes);
  if (!bytes) {
    throw new Error('Unsupported PDF bytes provided to rotatePage.');
  }

  const pdfDoc = await PDFDocument.load(bytes);
  const pages = pdfDoc.getPages();

  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) {
    throw new RangeError(`Invalid page index ${pageIndex}. Document has ${pages.length} page(s).`);
  }

  const page = pages[pageIndex];
  const currentRotation = page.getRotation().angle;
  const normalizedDelta = ((angleDelta % 360) + 360) % 360;
  const newAngle = (currentRotation + normalizedDelta) % 360;

  page.setRotation(degrees(newAngle));
  return await pdfDoc.save();
}

/**
 * Embeds an image signature (PNG or JPEG) and optional filled text/form fields onto a PDF page.
 * Note: x and y are in PDF bottom-up user space (0,0 at bottom-left).
 * @param {ArrayBuffer|Uint8Array} pdfBytes
 * @param {ArrayBuffer|Uint8Array} signatureImageBytes
 * @param {number} [pageIndex=0]
 * @param {number} [x=100]
 * @param {number} [y=100]
 * @param {number} [width=150]
 * @param {number} [height=60]
 * @param {'png'|'jpg'|'jpeg'} [imageType='png']
 * @param {Array<{ label?: string, value?: string, x?: number, y?: number, fontSize?: number }>} [formFields=[]]
 * @returns {Promise<Uint8Array>} Modified PDF bytes
 */
export async function signPDF(
  pdfBytes,
  signatureImageBytes,
  pageIndex = 0,
  x = 100,
  y = 100,
  width = 150,
  height = 60,
  imageType = 'png',
  formFields = []
) {
  const bytes = await toUint8Array(pdfBytes);
  const sigBytes = await toUint8Array(signatureImageBytes);

  if (!bytes) {
    throw new Error('Unsupported PDF bytes provided to signPDF.');
  }
  if (!sigBytes) {
    throw new Error('Unsupported signature image bytes provided to signPDF.');
  }

  const pdfDoc = await PDFDocument.load(bytes);
  const pages = pdfDoc.getPages();

  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) {
    throw new RangeError(`Invalid page index ${pageIndex}. Document has ${pages.length} page(s).`);
  }

  const page = pages[pageIndex];
  const { height: pageHeight } = page.getSize();

  const normalizedType = String(imageType || 'png').toLowerCase();
  const signatureImage =
    normalizedType === 'jpg' || normalizedType === 'jpeg'
      ? await pdfDoc.embedJpg(sigBytes)
      : await pdfDoc.embedPng(sigBytes);

  page.drawImage(signatureImage, {
    x: Number(x) || 100,
    y: Number(y) || 100,
    width: Math.max(1, Number(width) || 150),
    height: Math.max(1, Number(height) || 60),
  });

  if (Array.isArray(formFields) && formFields.length > 0) {
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

    try {
      const form = pdfDoc.getForm();
      for (const field of formFields) {
        const text = field?.value == null ? '' : String(field.value).trim();
        if (!field?.label || !text) continue;
        try {
          const textField = form.getTextField(field.label);
          textField.setText(text);
        } catch {
          // Not a matching AcroForm text field; will draw at coordinates below
        }
      }
      form.updateFieldAppearances(font);
    } catch {
      // PDF does not contain an AcroForm
    }

    for (const field of formFields) {
      const text = field?.value == null ? '' : String(field.value).trim();
      if (!text) continue;

      const fontSize = Number(field.fontSize) || 11;
      const fx = Number(field.x) || 100;
      const fy =
        field.y != null
          ? Number(field.y)
          : Math.max(12, pageHeight - 180 - fontSize);

      page.drawText(text, {
        x: fx,
        y: fy,
        size: fontSize,
        font,
        color: rgb(0.11, 0.11, 0.28),
      });
    }
  }

  return await pdfDoc.save();
}

/**
 * Extracts specific 0-based page indices from a PDF into a new document.
 * @param {ArrayBuffer|Uint8Array} pdfBytes
 * @param {number[]} pageIndices - Array of 0-based page numbers to extract
 * @returns {Promise<Uint8Array>} Extracted PDF bytes
 */
export async function extractPages(pdfBytes, pageIndices) {
  if (!Array.isArray(pageIndices) || pageIndices.length === 0) {
    throw new Error('At least one page index must be provided to extractPages.');
  }

  const bytes = await toUint8Array(pdfBytes);
  if (!bytes) {
    throw new Error('Unsupported PDF bytes provided to extractPages.');
  }

  const sourcePdf = await PDFDocument.load(bytes);
  const totalPages = sourcePdf.getPageCount();

  for (const index of pageIndices) {
    if (!Number.isInteger(index) || index < 0 || index >= totalPages) {
      throw new RangeError(`Invalid page index ${index}. Document has ${totalPages} page(s).`);
    }
  }

  const newPdf = await PDFDocument.create();
  const copiedPages = await newPdf.copyPages(sourcePdf, pageIndices);

  for (const page of copiedPages) {
    newPdf.addPage(page);
  }

  return await newPdf.save();
}

/**
 * Compresses and optimizes a PDF document client-side.
 * @param {ArrayBuffer|Uint8Array} pdfBytes
 * @param {{ stripMetadata?: boolean, useObjectStreams?: boolean }} [options]
 * @returns {Promise<Uint8Array>} Optimized PDF bytes
 */
export async function compressPDF(pdfBytes, options = {}) {
  const { stripMetadata = true, useObjectStreams = true } = options;
  const bytes = await toUint8Array(pdfBytes);
  if (!bytes) {
    throw new Error('Unsupported PDF bytes provided to compressPDF.');
  }

  const pdfDoc = await PDFDocument.load(bytes, { ignoreEncryption: true });

  if (stripMetadata) {
    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setProducer('');
    pdfDoc.setCreator('');
  }

  return await pdfDoc.save({ useObjectStreams });
}

// --- PASSWORD PROTECTION & ENCRYPTION ---

/**
 * Placeholder for PDF encryption.
 * Note: pdf-lib does not natively encrypt PDFs on save.
 * @param {ArrayBuffer|Uint8Array} _pdfBytes
 * @param {{ userPassword?: string, ownerPassword?: string|null }} [_options]
 * @returns {Promise<Uint8Array>}
 */
export async function encryptPDF(_pdfBytes, _options = {}) {
  throw new Error(
    'encryptPDF is not supported by pdf-lib natively. Implement PDF encryption via Web Crypto / PDF security handler or use a library/service that supports PDF encryption.'
  );
}

/**
 * Placeholder for decrypting/loading password-protected PDFs.
 * Note: pdf-lib does not natively decrypt password-protected PDFs.
 * @param {ArrayBuffer|Uint8Array} _pdfBytes
 * @param {string} _password
 * @returns {Promise<PDFDocument>}
 */
export async function loadEncryptedPDF(_pdfBytes, _password) {
  throw new Error(
    'loadEncryptedPDF is not supported by pdf-lib natively. Decrypt the PDF first before loading it with pdf-lib.'
  );
}

// --- INTERACTIVE FORM FILLING (ACROFORMS) ---

/**
 * Extracts form field definitions from a PDF.
 * @param {ArrayBuffer|Uint8Array} pdfBytes
 * @returns {Promise<Array<{ name: string, type: string, value: string|boolean|string[], options?: string[] }>>}
 */
export async function getPdfFormFields(pdfBytes) {
  const bytes = await toUint8Array(pdfBytes);
  if (!bytes) {
    throw new Error('Unsupported PDF bytes provided to getPdfFormFields.');
  }

  const pdfDoc = await PDFDocument.load(bytes);
  const form = pdfDoc.getForm();
  const fields = form.getFields();

  return fields.map((field) => {
    const name = field.getName();
    const type = field.constructor.name;

    let value = '';
    let options;

    switch (type) {
      case 'PDFTextField':
        value = field.getText() ?? '';
        break;
      case 'PDFCheckBox':
        value = field.isChecked();
        break;
      case 'PDFDropdown':
        value = field.getSelected() ?? [];
        options = field.getOptions();
        break;
      case 'PDFRadioGroup':
        value = field.getSelected() ?? '';
        options = field.getOptions();
        break;
      case 'PDFOptionList':
        value = field.getSelected() ?? [];
        options = field.getOptions();
        break;
      default:
        value = '';
        break;
    }

    return options !== undefined ? { name, type, value, options } : { name, type, value };
  });
}

/**
 * Fills PDF form fields with new values, updates appearances, and optionally flattens.
 * @param {ArrayBuffer|Uint8Array} pdfBytes
 * @param {Record<string, string|boolean|string[]>} fieldData
 * @param {boolean} [flatten=false]
 * @returns {Promise<Uint8Array>}
 */
export async function fillAndSaveForm(pdfBytes, fieldData = {}, flatten = false) {
  const bytes = await toUint8Array(pdfBytes);
  if (!bytes) {
    throw new Error('Unsupported PDF bytes provided to fillAndSaveForm.');
  }

  const pdfDoc = await PDFDocument.load(bytes);
  const form = pdfDoc.getForm();
  const helveticaFont = await pdfDoc.embedFont(StandardFonts.Helvetica);

  for (const [name, value] of Object.entries(fieldData)) {
    try {
      const field = form.getField(name);
      const type = field.constructor.name;

      switch (type) {
        case 'PDFTextField':
          field.setText(value == null ? '' : String(value));
          break;
        case 'PDFCheckBox':
          if (Boolean(value)) field.check();
          else field.uncheck();
          break;
        case 'PDFDropdown':
        case 'PDFOptionList':
          if (Array.isArray(value)) {
            field.select(value.map(String));
          } else if (value !== undefined && value !== null && String(value) !== '') {
            field.select(String(value));
          }
          break;
        case 'PDFRadioGroup':
          if (value !== undefined && value !== null && String(value) !== '') {
            field.select(String(value));
          }
          break;
        default:
          break;
      }
    } catch (err) {
      console.warn(`Could not set field "${name}":`, err?.message ?? err);
    }
  }

  form.updateFieldAppearances(helveticaFont);

  if (flatten) {
    form.flatten();
  }

  return await pdfDoc.save();
}