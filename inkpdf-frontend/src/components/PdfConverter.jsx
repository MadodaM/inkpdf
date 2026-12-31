import React, { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { PDFDocument } from "pdf-lib";
import JSZip from "jszip";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import { trackPdfOperation } from "../utils/usageTracker";
import ItemisedDownloadModal from "./ItemisedDownloadModal.jsx";

if (
  pdfjsLib.GlobalWorkerOptions &&
  !pdfjsLib.GlobalWorkerOptions.workerSrc
) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url
  ).toString();
}

const RAW_API_BASE = (import.meta.env?.VITE_API_URL || "").trim().replace(/\/+$/, "");
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== "undefined" && window.location.hostname === "inkpdf.co"
    ? "https://api.inkpdf.co"
    : "https://inkpdf-api.madoda.workers.dev");

const PENDING_ITEMISED_PREFIX = "inkpdf_pending_itemised_job_";
const REDEMPTION_TOKEN_PREFIX = "inkpdf_itemised_redemption_token_";

const CONVERSION_MODES = [
  {
    id: "img-to-pdf",
    operation: "convert_img_to_pdf",
    label: "Images → PDF",
    badge: "Client-Side",
    accept: "image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp",
    multiple: true,
    proOnly: false,
    description: "Combine JPG, PNG, or WebP images into a single A4 or original-size PDF.",
  },
  {
    id: "pdf-to-img",
    operation: "convert_pdf_to_img",
    label: "PDF → Images (JPG/PNG)",
    badge: "Client-Side",
    accept: "application/pdf,.pdf",
    multiple: false,
    proOnly: false,
    description: "Render every PDF page into high-resolution JPG or PNG images.",
  },
  {
    id: "office-to-pdf",
    operation: "convert_office_to_pdf",
    label: "Word / Excel → PDF",
    badge: "Client-Side",
    accept: ".docx,.xlsx,.xls,.csv,.txt,.md",
    multiple: false,
    proOnly: false,
    description: "Convert .docx documents and .xlsx/.csv spreadsheets directly in your browser.",
  },
  {
    id: "url-to-pdf",
    operation: "url_to_pdf",
    label: "Web Page → PDF",
    badge: "Cloud Render",
    accept: "",
    multiple: false,
    proOnly: false,
    description: "Capture any public HTTP/HTTPS web page as a clean, printable PDF.",
  },
  {
    id: "pdf-to-office",
    operation: "pdf_to_office",
    label: "PDF → Word / Excel / PPTX",
    badge: "Pro Engine",
    accept: "application/pdf,.pdf",
    multiple: false,
    proOnly: true,
    description: "Extract editable .docx, .xlsx, or .pptx files via zero-retention cloud conversion.",
  },
];

const ALL_OPERATIONS = [
  "convert_img_to_pdf",
  "convert_pdf_to_img",
  "convert_office_to_pdf",
  "url_to_pdf",
  "pdf_to_office",
  "convert_pdf_to_docx",
  "convert_pdf_to_xlsx",
  "convert_pdf_to_pptx",
];

function resolveAuthToken(explicitToken) {
  if (explicitToken) return String(explicitToken);
  if (typeof window === "undefined") return "";
  for (const key of ["inkpdf_token", "auth_token", "token", "access_token"]) {
    const val = window.localStorage?.getItem(key);
    if (val) return val;
  }
  return "";
}

function readPendingItemisedJob(operation) {
  if (typeof window === "undefined" || !operation) return null;
  try {
    return JSON.parse(
      window.sessionStorage?.getItem(`${PENDING_ITEMISED_PREFIX}${operation}`) || "null"
    );
  } catch {
    return null;
  }
}

function triggerBrowserDownload(blobOrUrl, filename) {
  const isUrl = typeof blobOrUrl === "string";
  const url = isUrl ? blobOrUrl : URL.createObjectURL(blobOrUrl);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  if (!isUrl) {
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
}

async function imageFileToJpegOrPngBytes(file) {
  if (file.type === "image/jpeg" || file.type === "image/png") {
    return {
      bytes: new Uint8Array(await file.arrayBuffer()),
      type: file.type,
    };
  }
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    type: "image/png",
  };
}

export default function PdfConverter({
  initialFile = null,
  initialMode = "img-to-pdf",
  user = null,
  authToken: propAuthToken = "",
  isPro = false,
  hasValidSubscription = false,
  maxSizeBytes = 25 * 1024 * 1024,
  onRequireAuth,
  onQuotaExceeded,
  onOpenProCheckout,
  onOperationComplete,
}) {
  const authToken = resolveAuthToken(propAuthToken);
  const hasSubscription = Boolean(isPro || hasValidSubscription);

  const fileInputRef = useRef(null);
  const lastInitialFileRef = useRef(null);
  const retryGuardRef = useRef(false);
  const downloadCopyRef = useRef(null);
  const authTokenRef = useRef(authToken);

  useEffect(() => {
    authTokenRef.current = authToken;
  }, [authToken]);

  const [mode, setMode] = useState(initialMode);
  const [files, setFiles] = useState([]);
  const [pageUrl, setPageUrl] = useState("");
  const [pageSizePreset, setPageSizePreset] = useState("a4");
  const [imageFormat, setImageFormat] = useState("image/jpeg");
  const [targetOfficeFormat, setTargetOfficeFormat] = useState("docx");
  const [isProcessing, setIsProcessing] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [redeemStatus, setRedeemStatus] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [downloadCopy, setDownloadCopy] = useState(null);
  const [redemptionTokens, setRedemptionTokens] = useState(() => {
    if (typeof window === "undefined") return {};
    const map = {};
    for (const op of ALL_OPERATIONS) {
      const saved = window.sessionStorage?.getItem(`${REDEMPTION_TOKEN_PREFIX}${op}`);
      if (saved) map[op] = saved;
    }
    return map;
  });
  const [itemisedModal, setItemisedModal] = useState({
    open: false,
    operation: "convert_img_to_pdf",
    artifactId: null,
    fileName: "converted-inkpdf.pdf",
  });

  const activeConfig =
    CONVERSION_MODES.find((m) => m.id === mode) || CONVERSION_MODES[0];
  const activeOperation =
    mode === "pdf-to-office"
      ? `convert_pdf_to_${targetOfficeFormat}`
      : activeConfig.operation;
  const activeRedemptionToken = redemptionTokens[activeOperation] || "";

  useEffect(() => {
    downloadCopyRef.current = downloadCopy;
  }, [downloadCopy]);

  useEffect(() => {
    return () => {
      if (downloadCopyRef.current?.url) {
        URL.revokeObjectURL(downloadCopyRef.current.url);
      }
    };
  }, []);

  const replaceDownloadCopy = useCallback((blob, filename) => {
    const url = URL.createObjectURL(blob);
    setDownloadCopy((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return { name: filename, url };
    });
    return url;
  }, []);

  const setOperationRedemptionToken = useCallback((operation, tokenValue) => {
    setRedemptionTokens((prev) => {
      const next = { ...prev };
      if (tokenValue) {
        next[operation] = tokenValue;
        try {
          window.sessionStorage?.setItem(`${REDEMPTION_TOKEN_PREFIX}${operation}`, tokenValue);
        } catch {
          // ignore
        }
      } else {
        delete next[operation];
        try {
          window.sessionStorage?.removeItem(`${REDEMPTION_TOKEN_PREFIX}${operation}`);
        } catch {
          // ignore
        }
      }
      return next;
    });
  }, []);

  const openItemisedCheckout = useCallback(
    (operation, err = {}, fallbackName = "converted-inkpdf.pdf") => {
      const job = {
        operation: err.operation || operation,
        artifactId: err.artifactId ?? null,
        fileName: fallbackName,
      };
      try {
        window.sessionStorage?.setItem(
          `${PENDING_ITEMISED_PREFIX}${job.operation}`,
          JSON.stringify(job)
        );
      } catch {
        // ignore
      }
      setItemisedModal({ open: true, ...job });
    },
    []
  );

  const redeemItemisedEntitlement = useCallback(
    async ({ operation, artifactId = null, targetName = "converted-inkpdf.pdf" }) => {
      const token = resolveAuthToken(authTokenRef.current);
      setRedeeming(true);
      setRedeemStatus("Confirming R19.99 payment and unlocking download...");
      setError("");

      try {
        const res = await fetch(`${API_BASE}/api/downloads/redeem`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({ operation, artifactId }),
        });

        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          setOperationRedemptionToken(operation, "");
          setRedeemStatus("");
          setItemisedModal({ open: true, operation, artifactId, fileName: targetName });
          return "";
        }
        if (!res.ok) {
          throw new Error(data.error || `Could not redeem download entitlement (${res.status}).`);
        }

        const tokenFromResponse =
          data.redemptionToken || data.token || data.entitlementToken || "";
        if (!tokenFromResponse) {
          throw new Error(
            "Redemption succeeded, but no valid redemption token was returned by the server."
          );
        }

        setOperationRedemptionToken(operation, tokenFromResponse);
        try {
          window.sessionStorage?.removeItem(`${PENDING_ITEMISED_PREFIX}${operation}`);
        } catch {
          // ignore
        }

        setRedeemStatus("");
        setSuccess("Payment confirmed! Starting your conversion or click Convert Now.");
        onOperationComplete?.();
        return tokenFromResponse;
      } catch (err) {
        setRedeemStatus("");
        setError(err?.message || "Unable to complete itemised download redemption.");
        return "";
      } finally {
        setRedeeming(false);
      }
    },
    [onOperationComplete, setOperationRedemptionToken]
  );

  useEffect(() => {
    if (initialMode && CONVERSION_MODES.some((m) => m.id === initialMode)) {
      setMode(initialMode);
    }
  }, [initialMode]);

  useEffect(() => {
    if (!initialFile || lastInitialFileRef.current === initialFile) return;
    lastInitialFileRef.current = initialFile;

    const lower = initialFile.name.toLowerCase();
    if (lower.endsWith(".pdf")) {
      setMode("pdf-to-img");
    } else if (/\.(jpe?g|png|webp)$/.test(lower)) {
      setMode("img-to-pdf");
    } else if (/\.(docx|xlsx|xls|csv|txt|md)$/.test(lower)) {
      setMode("office-to-pdf");
    }
    setFiles([initialFile]);
  }, [initialFile]);

  // Post-checkout return for R19.99 itemised conversion downloads (JSON redemptionToken)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(
      url.hash.startsWith("#") ? url.hash.slice(1).split("?")[1] || "" : ""
    );

    const checkoutState =
      url.searchParams.get("checkout") ||
      url.searchParams.get("status") ||
      hashParams.get("checkout");
    const opFromQuery = url.searchParams.get("op") || hashParams.get("op");

    const isSuccessReturn =
      checkoutState === "itemised_success" ||
      checkoutState === "success" ||
      checkoutState === "paid";
    const isCancelledReturn =
      checkoutState === "itemised_cancelled" || checkoutState === "cancelled";

    if (!isSuccessReturn && !isCancelledReturn) {
      if (retryGuardRef.current) return;
      const pendingOp = ALL_OPERATIONS.find(
        (op) => !redemptionTokens[op] && readPendingItemisedJob(op)
      );
      if (!pendingOp) return;

      const pending = readPendingItemisedJob(pendingOp);
      const officeMatch = pendingOp.match(/^convert_pdf_to_(docx|xlsx|pptx)$/);
      if (officeMatch) {
        setMode("pdf-to-office");
        setTargetOfficeFormat(officeMatch[1]);
      } else {
        const cfg = CONVERSION_MODES.find((m) => m.operation === pendingOp);
        if (cfg) setMode(cfg.id);
      }

      retryGuardRef.current = true;
      redeemItemisedEntitlement({
        operation: pendingOp,
        artifactId: pending?.artifactId ?? null,
        targetName: pending?.fileName || "converted-inkpdf.pdf",
      });
      return;
    }

    const matchedCfg = CONVERSION_MODES.find(
      (cfg) =>
        cfg.operation === opFromQuery ||
        (opFromQuery && opFromQuery.startsWith("convert_pdf_to_") && cfg.id === "pdf-to-office")
    );
    if (opFromQuery && !matchedCfg) return;

    url.searchParams.delete("checkout");
    url.searchParams.delete("status");
    url.searchParams.delete("op");
    window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);

    if (isCancelledReturn) {
      setRedeemStatus("");
      setError("Itemised R19.99 download checkout was cancelled.");
      return;
    }

    if (retryGuardRef.current) return;
    retryGuardRef.current = true;

    const operation = opFromQuery || activeOperation;
    const pending = readPendingItemisedJob(operation);
    const artifactId = pending?.artifactId ?? null;
    const targetName = pending?.fileName || "converted-inkpdf.pdf";

    const officeMatch = operation.match(/^convert_pdf_to_(docx|xlsx|pptx)$/);
    if (officeMatch) {
      setMode("pdf-to-office");
      setTargetOfficeFormat(officeMatch[1]);
    } else if (matchedCfg) {
      setMode(matchedCfg.id);
    }

    redeemItemisedEntitlement({ operation, artifactId, targetName });
  }, [activeOperation, redeemItemisedEntitlement, redemptionTokens]);

  const handleModeSwitch = (nextMode) => {
    setMode(nextMode);
    setFiles([]);
    setError("");
    setSuccess("");
    setRedeemStatus("");
    setProgressText("");
  };

  const handleFileSelection = useCallback(
    (incomingList) => {
      setError("");
      setSuccess("");
      const selected = Array.from(incomingList || []);
      if (selected.length === 0) return;

      const oversized = selected.find((f) => f.size > maxSizeBytes);
      if (oversized) {
        const mb = Math.round(maxSizeBytes / (1024 * 1024));
        setError(`"${oversized.name}" exceeds the ${mb} MB size limit.`);
        return;
      }

      if (activeConfig.multiple) {
        setFiles((prev) => [...prev, ...selected]);
      } else {
        setFiles([selected[0]]);
      }
    },
    [activeConfig.multiple, maxSizeBytes]
  );

  const authorizeAndLogQuota = async (
    operationName,
    fallbackName,
    overrideRedemptionToken = "",
    { keepTokenUntilComplete = false } = {}
  ) => {
    if (hasSubscription) {
      return { token: authToken, redemptionToken: "", blockedByPaywall: false };
    }

    if (!authToken && !user) {
      onRequireAuth?.();
      throw new Error("Please sign in to run conversions.");
    }

    const savedRedemption =
      overrideRedemptionToken || redemptionTokens[operationName] || "";
    const usageRes = await trackPdfOperation(operationName, {
      token: authToken,
      redemptionToken: savedRedemption || undefined,
    }).catch((e) => e);

    if (usageRes?.status === 402 || usageRes?.code === "ITEMISED_PAYMENT_REQUIRED") {
      setOperationRedemptionToken(operationName, "");
      openItemisedCheckout(operationName, usageRes, fallbackName);
      return { token: authToken, redemptionToken: "", blockedByPaywall: true };
    }

    if (usageRes instanceof Error) {
      if (usageRes.isAuthRequired || usageRes.status === 401) {
        onRequireAuth?.();
      } else if (usageRes.isQuotaExceeded || usageRes.status === 429) {
        onQuotaExceeded?.(usageRes);
      }
      throw usageRes;
    }

    if (!keepTokenUntilComplete) {
      setOperationRedemptionToken(operationName, "");
      try {
        window.sessionStorage?.removeItem(`${PENDING_ITEMISED_PREFIX}${operationName}`);
      } catch {
        // ignore
      }
    }

    return {
      token: authToken,
      redemptionToken: savedRedemption,
      blockedByPaywall: false,
    };
  };

  const convertImagesToPdf = async (overrideRedemptionToken = "") => {
    if (files.length === 0) throw new Error("Select at least one image.");
    const baseName = files[0].name.replace(/\.[^.]+$/, "");
    const outName = `${baseName}-inkpdf.pdf`;
    const { blockedByPaywall } = await authorizeAndLogQuota(
      "convert_img_to_pdf",
      outName,
      overrideRedemptionToken
    );
    if (blockedByPaywall) return;

    const pdfDoc = await PDFDocument.create();
    const A4_W = 595.28;
    const A4_H = 841.89;
    const MARGIN = 24;

    for (let i = 0; i < files.length; i++) {
      setProgressText(`Embedding image ${i + 1} of ${files.length}...`);
      const { bytes, type } = await imageFileToJpegOrPngBytes(files[i]);
      const embedded =
        type === "image/png"
          ? await pdfDoc.embedPng(bytes)
          : await pdfDoc.embedJpg(bytes);

      if (pageSizePreset === "fit") {
        const page = pdfDoc.addPage([embedded.width, embedded.height]);
        page.drawImage(embedded, {
          x: 0,
          y: 0,
          width: embedded.width,
          height: embedded.height,
        });
      } else {
        const page = pdfDoc.addPage([A4_W, A4_H]);
        const maxW = A4_W - MARGIN * 2;
        const maxH = A4_H - MARGIN * 2;
        const ratio = Math.min(maxW / embedded.width, maxH / embedded.height, 1);
        const drawW = embedded.width * ratio;
        const drawH = embedded.height * ratio;
        page.drawImage(embedded, {
          x: (A4_W - drawW) / 2,
          y: (A4_H - drawH) / 2,
          width: drawW,
          height: drawH,
        });
      }
    }

    const outBytes = await pdfDoc.save();
    const outBlob = new Blob([outBytes], { type: "application/pdf" });
    const url = replaceDownloadCopy(outBlob, outName);
    triggerBrowserDownload(url, outName);
    setSuccess(`Converted ${files.length} image(s) into ${outName}.`);
  };

  const convertPdfToImages = async (overrideRedemptionToken = "") => {
    const file = files[0];
    if (!file) throw new Error("Select a PDF file.");
    const ext = imageFormat === "image/png" ? "png" : "jpg";
    const baseName = file.name.replace(/\.pdf$/i, "");
    const fallbackName = `${baseName}-images.zip`;
    const { blockedByPaywall } = await authorizeAndLogQuota(
      "convert_pdf_to_img",
      fallbackName,
      overrideRedemptionToken
    );
    if (blockedByPaywall) return;

    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
    const renderScale = hasSubscription ? 2.5 : 1.5;

    if (pdf.numPages === 1) {
      setProgressText("Rendering page 1 of 1...");
      const page = await pdf.getPage(1);
      const viewport = page.getViewport({ scale: renderScale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;

      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, imageFormat, 0.92)
      );
      const outName = `${baseName}-page-1.${ext}`;
      const url = replaceDownloadCopy(blob, outName);
      triggerBrowserDownload(url, outName);
      setSuccess(`Exported page 1 as ${outName}.`);
      return;
    }

    const zip = new JSZip();
    for (let p = 1; p <= pdf.numPages; p++) {
      setProgressText(`Rendering page ${p} of ${pdf.numPages}...`);
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: renderScale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;

      const blob = await new Promise((resolve) =>
        canvas.toBlob(resolve, imageFormat, 0.92)
      );
      zip.file(`${baseName}-page-${String(p).padStart(2, "0")}.${ext}`, blob);
    }

    setProgressText("Packaging ZIP archive...");
    const zipBlob = await zip.generateAsync({ type: "blob" });
    const outName = `${baseName}-images.zip`;
    const url = replaceDownloadCopy(zipBlob, outName);
    triggerBrowserDownload(url, outName);
    setSuccess(`Exported ${pdf.numPages} pages into ${outName}.`);
  };

  const convertOfficeToPdfClient = async (overrideRedemptionToken = "") => {
    const file = files[0];
    if (!file) throw new Error("Select a Word, Excel, CSV, or text file.");
    const baseName = file.name.replace(/\.[^.]+$/, "");
    const outName = `${baseName}-inkpdf.pdf`;
    const { blockedByPaywall } = await authorizeAndLogQuota(
      "convert_office_to_pdf",
      outName,
      overrideRedemptionToken
    );
    if (blockedByPaywall) return;

    const lower = file.name.toLowerCase();
    let htmlBody = "";

    setProgressText("Parsing document structure in browser...");
    if (lower.endsWith(".docx")) {
      const arrayBuffer = await file.arrayBuffer();
      const result = await mammoth.convertToHtml({ arrayBuffer });
      htmlBody = result.value;
    } else if (/\.(xlsx|xls|csv)$/.test(lower)) {
      const arrayBuffer = await file.arrayBuffer();
      const workbook = XLSX.read(arrayBuffer, { type: "array" });
      const sheetsToRender = hasSubscription
        ? workbook.SheetNames
        : workbook.SheetNames.slice(0, 1);

      htmlBody = sheetsToRender
        .map((sheetName) => {
          const tableHtml = XLSX.utils.sheet_to_html(workbook.Sheets[sheetName]);
          return `<section style="page-break-after: always;"><h2>${sheetName}</h2>${tableHtml}</section>`;
        })
        .join("");
    } else {
      const text = await file.text();
      const escaped = text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
      htmlBody = `<pre style="white-space: pre-wrap; font-family: sans-serif;">${escaped}</pre>`;
    }

    const printWin = window.open("", "_blank", "width=900,height=700");
    if (!printWin) {
      throw new Error("Pop-up blocked. Allow pop-ups for InkPDF to generate PDF output.");
    }

    printWin.document.write(`<!doctype html>
<html>
<head>
  <title>${baseName} - InkPDF</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; padding: 32px; line-height: 1.5; }
    table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 12px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
    th { background: #f1f5f9; }
    img { max-width: 100%; height: auto; }
  </style>
</head>
<body>${htmlBody}</body>
</html>`);
    printWin.document.close();
    printWin.focus();
    setTimeout(() => {
      printWin.print();
    }, 300);

    setSuccess(`Prepared "${file.name}" for PDF save/print.`);
  };

  const convertUrlToPdf = async (overrideRedemptionToken = "") => {
    const trimmed = pageUrl.trim();
    if (!trimmed) throw new Error("Enter a valid http:// or https:// URL.");

    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error("Invalid URL format.");
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("Only HTTP and HTTPS URLs are supported.");
    }

    const safeSlug = parsed.hostname.replace(/[^a-z0-9.-]/gi, "_");
    const outName = `${safeSlug}-inkpdf.pdf`;
    const { token, blockedByPaywall } = await authorizeAndLogQuota(
      "url_to_pdf",
      outName,
      overrideRedemptionToken
    );
    if (blockedByPaywall) return;

    setProgressText("Rendering web page to PDF via InkPDF Cloud...");

    const res = await fetch(`${API_BASE}/api/convert/url-to-pdf`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ url: parsed.toString() }),
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Web page conversion failed (${res.status}).`);
    }

    const pdfBlob = await res.blob();
    const url = replaceDownloadCopy(pdfBlob, outName);
    triggerBrowserDownload(url, outName);
    setSuccess(`Downloaded PDF snapshot of ${parsed.hostname}.`);
  };

  const convertPdfToOffice = async (overrideRedemptionToken = "") => {
    const file = files[0];
    if (!file) throw new Error("Select a PDF file to convert.");
    const baseName = file.name.replace(/\.pdf$/i, "");
    const outName = `${baseName}.${targetOfficeFormat}`;
    const opName = `convert_pdf_to_${targetOfficeFormat}`;

    if (!hasSubscription && !overrideRedemptionToken && !redemptionTokens[opName]) {
      openItemisedCheckout(opName, {}, outName);
      return;
    }

    const { token, redemptionToken: tokenToSend, blockedByPaywall } =
      await authorizeAndLogQuota(opName, outName, overrideRedemptionToken, {
        keepTokenUntilComplete: true,
      });
    if (blockedByPaywall) return;

    setProgressText(`Converting PDF to .${targetOfficeFormat.toUpperCase()}...`);

    const formData = new FormData();
    formData.append("file", file);
    formData.append("targetFormat", targetOfficeFormat);
    if (tokenToSend) {
      formData.append("redemptionToken", tokenToSend);
    }

    const res = await fetch(`${API_BASE}/api/convert/pdf-to-office`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(tokenToSend ? { "X-Redemption-Token": tokenToSend } : {}),
      },
      body: formData,
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      if (res.status === 402 || res.status === 403) {
        setOperationRedemptionToken(opName, "");
        openItemisedCheckout(opName, errData, outName);
        return;
      }
      throw new Error(errData.error || `Conversion failed (${res.status}).`);
    }

    setOperationRedemptionToken(opName, "");
    try {
      window.sessionStorage?.removeItem(`${PENDING_ITEMISED_PREFIX}${opName}`);
    } catch {
      // ignore
    }

    const outBlob = await res.blob();
    const url = replaceDownloadCopy(outBlob, outName);
    triggerBrowserDownload(url, outName);
    setSuccess(`Converted ${file.name} to ${outName}.`);
  };

  const handleConvert = async (overrideRedemptionToken = "") => {
    setError("");
    setSuccess("");
    setIsProcessing(true);

    try {
      if (mode === "img-to-pdf") await convertImagesToPdf(overrideRedemptionToken);
      else if (mode === "pdf-to-img") await convertPdfToImages(overrideRedemptionToken);
      else if (mode === "office-to-pdf") await convertOfficeToPdfClient(overrideRedemptionToken);
      else if (mode === "url-to-pdf") await convertUrlToPdf(overrideRedemptionToken);
      else if (mode === "pdf-to-office") await convertPdfToOffice(overrideRedemptionToken);

      onOperationComplete?.();
    } catch (err) {
      setError(err?.message || "Conversion failed.");
    } finally {
      setIsProcessing(false);
      setProgressText("");
    }
  };

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-lg font-bold text-slate-900">Format Converter</h2>
            {!hasSubscription && (
              <button
                type="button"
                onClick={() => openItemisedCheckout(activeOperation)}
                className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold hover:bg-amber-100"
              >
                R19.99 / download
              </button>
            )}
          </div>
          <p className="text-xs text-slate-500">
            Convert between PDF, images, Office documents, and web pages with zero file storage.
          </p>
        </div>
      </div>

      {/* Mode Selector Tabs */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
        {CONVERSION_MODES.map((item) => {
          const active = mode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleModeSwitch(item.id)}
              className={`rounded-lg border p-3 text-left transition ${
                active
                  ? "border-indigo-600 bg-indigo-50/70 ring-1 ring-indigo-600"
                  : "border-slate-200 bg-slate-50/60 hover:bg-slate-100"
              }`}
            >
              <div className="flex items-center justify-between gap-1">
                <span className="text-xs font-semibold text-slate-900">
                  {item.label}
                </span>
              </div>
              <span
                className={`mt-1.5 inline-block rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  item.proOnly
                    ? "bg-amber-100 text-amber-800"
                    : "bg-emerald-100 text-emerald-800"
                }`}
              >
                {item.badge}
              </span>
            </button>
          );
        })}
      </div>

      <p className="text-xs text-slate-600">{activeConfig.description}</p>

      {redeemStatus && (
        <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900 font-medium">
          {redeemStatus}
        </div>
      )}

      {activeRedemptionToken && !hasSubscription && !redeemStatus && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
          Payment confirmed! Select your file(s) and click <strong>Convert Now</strong> to generate your download.
        </div>
      )}

      {downloadCopy && (
        <div className="flex items-center justify-between gap-3 flex-wrap rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-900">
          <span>
            Converted copy <strong>{downloadCopy.name}</strong> is ready.
          </span>
          <button
            type="button"
            onClick={() => triggerBrowserDownload(downloadCopy.url, downloadCopy.name)}
            className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700"
          >
            Download Copy
          </button>
        </div>
      )}

      {/* Mode-Specific Controls */}
      {mode === "img-to-pdf" && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-medium text-slate-700">Page Size:</span>
          <button
            type="button"
            onClick={() => setPageSizePreset("a4")}
            className={`rounded border px-2.5 py-1 ${
              pageSizePreset === "a4"
                ? "border-indigo-600 bg-indigo-600 text-white"
                : "border-slate-300 bg-white text-slate-700"
            }`}
          >
            A4 Portrait
          </button>
          <button
            type="button"
            onClick={() => setPageSizePreset("fit")}
            className={`rounded border px-2.5 py-1 ${
              pageSizePreset === "fit"
                ? "border-indigo-600 bg-indigo-600 text-white"
                : "border-slate-300 bg-white text-slate-700"
            }`}
          >
            Match Image Dimensions
          </button>
        </div>
      )}

      {mode === "pdf-to-img" && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-medium text-slate-700">Output Image Format:</span>
          <button
            type="button"
            onClick={() => setImageFormat("image/jpeg")}
            className={`rounded border px-2.5 py-1 ${
              imageFormat === "image/jpeg"
                ? "border-indigo-600 bg-indigo-600 text-white"
                : "border-slate-300 bg-white text-slate-700"
            }`}
          >
            JPG (Smaller size)
          </button>
          <button
            type="button"
            onClick={() => setImageFormat("image/png")}
            className={`rounded border px-2.5 py-1 ${
              imageFormat === "image/png"
                ? "border-indigo-600 bg-indigo-600 text-white"
                : "border-slate-300 bg-white text-slate-700"
            }`}
          >
            PNG (Lossless)
          </button>
          <span className="text-slate-500">
            Resolution: {hasSubscription ? "High DPI (Pro)" : "Standard 150 DPI (Free)"}
          </span>
        </div>
      )}

      {mode === "pdf-to-office" && (
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="font-medium text-slate-700">Target Format:</span>
          {[
            { id: "docx", label: "Word (.docx)" },
            { id: "xlsx", label: "Excel (.xlsx)" },
            { id: "pptx", label: "PowerPoint (.pptx)" },
          ].map((fmt) => (
            <button
              key={fmt.id}
              type="button"
              onClick={() => setTargetOfficeFormat(fmt.id)}
              className={`rounded border px-2.5 py-1 ${
                targetOfficeFormat === fmt.id
                  ? "border-indigo-600 bg-indigo-600 text-white"
                  : "border-slate-300 bg-white text-slate-700"
              }`}
            >
              {fmt.label}
            </button>
          ))}
        </div>
      )}

      {/* Input Area: URL Input vs File Dropzone */}
      {mode === "url-to-pdf" ? (
        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-700">
            Public Web Page URL
          </label>
          <input
            type="url"
            value={pageUrl}
            onChange={(e) => setPageUrl(e.target.value)}
            placeholder="https://example.com/article"
            className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800 focus:border-indigo-500 focus:outline-none"
          />
        </div>
      ) : (
        <div
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            handleFileSelection(e.dataTransfer?.files);
          }}
          className="rounded-xl border-2 border-dashed border-slate-300 bg-slate-50/60 p-6 text-center"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept={activeConfig.accept}
            multiple={activeConfig.multiple}
            onChange={(e) => {
              handleFileSelection(e.target.files);
              e.target.value = "";
            }}
            className="hidden"
          />

          <p className="text-sm font-semibold text-slate-700">
            {files.length > 0
              ? `${files.length} file(s) ready`
              : "Drag & drop file(s) here, or browse"}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Max size: {Math.round(maxSizeBytes / (1024 * 1024))} MB · Processed with zero disk retention
          </p>

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="mt-3 rounded-lg border border-slate-300 bg-white px-4 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
          >
            {activeConfig.multiple ? "Add Files" : "Choose File"}
          </button>

          {files.length > 0 && (
            <ul className="mt-4 space-y-1.5 text-left text-xs">
              {files.map((f, idx) => (
                <li
                  key={`${f.name}-${idx}`}
                  className="flex items-center justify-between rounded border border-slate-200 bg-white px-3 py-1.5"
                >
                  <span className="truncate font-medium text-slate-800">
                    {f.name} ({(f.size / 1024).toFixed(1)} KB)
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setFiles((prev) => prev.filter((_, i) => i !== idx))
                    }
                    className="ml-2 text-rose-600 hover:underline"
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {progressText && (
        <div className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-700">
          {progressText}
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {error}
        </div>
      )}

      {success && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">
          {success}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {mode === "pdf-to-office" && !hasSubscription && !activeRedemptionToken && (
          <button
            type="button"
            disabled={redeeming}
            onClick={async () => {
              const pending = readPendingItemisedJob(activeOperation);
              const redeemedToken = await redeemItemisedEntitlement({
                operation: pending?.operation || activeOperation,
                artifactId: pending?.artifactId ?? null,
                targetName: pending?.fileName || `converted-inkpdf.${targetOfficeFormat}`,
              });
              if (redeemedToken && files.length > 0) {
                await handleConvert(redeemedToken);
              }
            }}
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          >
            {redeeming ? "Checking..." : "Already Paid? Redeem"}
          </button>
        )}

        <button
          type="button"
          disabled={
            isProcessing ||
            redeeming ||
            (mode === "url-to-pdf" ? !pageUrl.trim() : files.length === 0)
          }
          onClick={() => handleConvert()}
          className="rounded-lg bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
        >
          {isProcessing
            ? "Converting..."
            : redeeming
            ? "Confirming Payment..."
            : mode === "pdf-to-office" && !hasSubscription && !activeRedemptionToken
            ? "Pay R19.99 / Upgrade to Convert"
            : "Convert Now"}
        </button>
      </div>

      <ItemisedDownloadModal
        isOpen={itemisedModal.open}
        onClose={() => setItemisedModal((prev) => ({ ...prev, open: false }))}
        operation={itemisedModal.operation}
        artifactId={itemisedModal.artifactId}
        fileName={itemisedModal.fileName}
        apiBaseUrl={API_BASE}
        authToken={authToken}
        onUpgradeToPro={() => {
          setItemisedModal((prev) => ({ ...prev, open: false }));
          onOpenProCheckout?.();
        }}
      />
    </div>
  );
}