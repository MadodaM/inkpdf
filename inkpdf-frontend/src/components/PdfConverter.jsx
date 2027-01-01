import React, { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjsLib from "pdfjs-dist";
import { PDFDocument } from "pdf-lib";
import JSZip from "jszip";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import { CheckCircle2, CreditCard, Download, Eye } from "lucide-react";
import { trackPdfOperation } from "../utils/usageTracker";
import ItemisedDownloadModal from "./ItemisedDownloadModal.jsx";

if (
  typeof pdfjsLib.GlobalWorkerOptions !== "undefined" &&
  !pdfjsLib.GlobalWorkerOptions.workerSrc
) {
  pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
    "pdfjs-dist/build/pdf.worker.min.mjs",
    import.meta.url
  ).toString();
}

const RAW_API_BASE = (
  import.meta.env?.VITE_API_BASE_URL ||
  import.meta.env?.VITE_API_URL ||
  ""
)
  .trim()
  .replace(/\/+$/, "");
const API_BASE =
  RAW_API_BASE ||
  (typeof window !== "undefined" && window.location.hostname === "inkpdf.co"
    ? "https://api.inkpdf.co"
    : "");

const PENDING_ITEMISED_PREFIX = "inkpdf_pending_itemised_job_";
const REDEMPTION_TOKEN_PREFIX = "inkpdf_itemised_redemption_token_";
const PENDING_JOB_STORAGE_KEY = "inkpdf_pending_job_id";
const CHECKOUT_CORRELATION_KEY = "inkpdf_checkout_correlation";
const LAST_INVOICE_REF_KEY = "inkpdf_last_invoice_ref";

const PREVIEW_DB_NAME = "inkpdf_preview_blobs";
const PREVIEW_STORE = "artifacts";
const CONVERTER_ARTIFACT_CACHE = new Map();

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

const HIDDEN_MODE_IDS = new Set(["url-to-pdf", "pdf-to-office"]);
const VISIBLE_CONVERSION_MODES = CONVERSION_MODES.filter(
  (mode) => !HIDDEN_MODE_IDS.has(mode.id)
);

function resolveVisibleMode(candidateMode) {
  if (candidateMode && VISIBLE_CONVERSION_MODES.some((m) => m.id === candidateMode)) {
    return candidateMode;
  }
  return VISIBLE_CONVERSION_MODES[0]?.id || "img-to-pdf";
}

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

function openPreviewDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB unavailable"));
      return;
    }
    const req = indexedDB.open(PREVIEW_DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(PREVIEW_STORE)) {
        req.result.createObjectStore(PREVIEW_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function savePreviewArtifact(artifactId, record) {
  if (!artifactId) return;
  try {
    const db = await openPreviewDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_STORE, "readwrite");
      tx.objectStore(PREVIEW_STORE).put(record, artifactId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore storage errors
  }
}

async function loadPreviewArtifact(artifactId) {
  if (!artifactId) return null;
  if (CONVERTER_ARTIFACT_CACHE.has(artifactId)) {
    return CONVERTER_ARTIFACT_CACHE.get(artifactId);
  }
  try {
    const db = await openPreviewDb();
    const record = await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_STORE, "readonly");
      const req = tx.objectStore(PREVIEW_STORE).get(artifactId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    if (record?.blob) {
      CONVERTER_ARTIFACT_CACHE.set(artifactId, record);
      return record;
    }
  } catch {
    // ignore
  }
  return null;
}

function readSessionJson(key) {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeSessionJson(key, value) {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}

function createArtifactId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return `conv-${crypto.randomUUID()}`;
  }
  return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function computeSha256Hex(bytes) {
  if (typeof crypto === "undefined" || !crypto.subtle) return "";
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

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
  return readSessionJson(`${PENDING_ITEMISED_PREFIX}${operation}`);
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
    setTimeout(() => URL.revokeObjectURL(url), 15000);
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

function ProtectedCanvasPreview({ blob, fileName }) {
  const containerRef = useRef(null);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState("");
  const [pageCount, setPageCount] = useState(0);

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!blob || !container) return;

    setRendering(true);
    setRenderError("");
    setPageCount(0);
    container.innerHTML = "";

    (async () => {
      let pdfDoc = null;
      try {
        const buffer = await blob.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({ data: buffer });
        pdfDoc = await loadingTask.promise;
        if (cancelled) return;

        setPageCount(pdfDoc.numPages);

        for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
          if (cancelled) return;
          const page = await pdfDoc.getPage(pageNum);
          const unscaledViewport = page.getViewport({ scale: 1 });
          const targetWidth = Math.max(280, Math.min(container.clientWidth - 32 || 720, 780));
          const scale = targetWidth / unscaledViewport.width;
          const viewport = page.getViewport({ scale });

          const canvas = document.createElement("canvas");
          const dpr = typeof window !== "undefined" ? Math.min(window.devicePixelRatio || 1, 2) : 1;
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${Math.floor(viewport.width)}px`;
          canvas.style.height = `${Math.floor(viewport.height)}px`;
          canvas.className =
            "block mx-auto bg-white rounded border border-slate-200 shadow-sm pointer-events-none select-none";

          const ctx = canvas.getContext("2d");
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          await page.render({ canvasContext: ctx, viewport }).promise;

          if (cancelled) return;
          const wrapper = document.createElement("div");
          wrapper.className = "space-y-1.5";

          const label = document.createElement("div");
          label.className = "text-[11px] font-medium text-slate-500 text-center";
          label.textContent = `Page ${pageNum} of ${pdfDoc.numPages}`;

          wrapper.appendChild(canvas);
          wrapper.appendChild(label);
          container.appendChild(wrapper);
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Canvas preview error:", err);
          setRenderError("Unable to render canvas preview for this PDF.");
        }
      } finally {
        if (pdfDoc && typeof pdfDoc.destroy === "function") {
          await pdfDoc.destroy().catch(() => {});
        }
        if (!cancelled) {
          setRendering(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [blob]);

  return (
    <div
      className="inkpdf-protected-preview relative w-full min-h-80 rounded-lg border border-slate-200 bg-slate-50 overflow-hidden select-none"
      onContextMenu={(e) => e.preventDefault()}
      onDragStart={(e) => e.preventDefault()}
      tabIndex={0}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && ["p", "s", "u"].includes(e.key.toLowerCase())) {
          e.preventDefault();
        }
      }}
      aria-label={`Read-only preview for ${fileName}`}
    >
      {rendering && (
        <div className="p-4 text-xs font-medium text-slate-500 text-center">
          Rendering read-only preview pages...
        </div>
      )}
      {renderError && (
        <div className="p-4 text-xs font-medium text-rose-700 text-center">{renderError}</div>
      )}
      <div ref={containerRef} className="max-h-96 overflow-y-auto p-4 space-y-4" />
      {pageCount > 0 && (
        <div className="px-3 py-1.5 bg-white/90 border-t border-slate-200 text-[11px] text-slate-500 flex items-center justify-between">
          <span>
            Read-only canvas preview ({pageCount} {pageCount === 1 ? "page" : "pages"})
          </span>
          <span>Right-click &amp; print disabled</span>
        </div>
      )}
    </div>
  );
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
  onOpenDownloads,
}) {
  const authToken = resolveAuthToken(propAuthToken);
  const hasSubscription = Boolean(isPro || hasValidSubscription);

  const fileInputRef = useRef(null);
  const lastInitialFileRef = useRef(null);
  const retryGuardRef = useRef(false);
  const previewUrlRef = useRef("");
  const downloadCopyRef = useRef(null);
  const authTokenRef = useRef(authToken);

  useEffect(() => {
    authTokenRef.current = authToken;
  }, [authToken]);

  const [mode, setMode] = useState(() => resolveVisibleMode(initialMode));
  const [files, setFiles] = useState([]);
  const [pageUrl, setPageUrl] = useState("");
  const [pageSizePreset, setPageSizePreset] = useState("a4");
  const [imageFormat, setImageFormat] = useState("image/jpeg");
  const [targetOfficeFormat, setTargetOfficeFormat] = useState("docx");
  const [isProcessing, setIsProcessing] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [progressText, setProgressText] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [invoiceRef, setInvoiceRef] = useState("");
  const [redeemStatus, setRedeemStatus] = useState("");
  const [redeeming, setRedeeming] = useState(false);
  const [preview, setPreview] = useState(null);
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
    outputBytes: 0,
    sha256: "",
  });

  const activeConfig =
    VISIBLE_CONVERSION_MODES.find((m) => m.id === mode) || VISIBLE_CONVERSION_MODES[0];
  const activeOperation =
    mode === "pdf-to-office"
      ? `convert_pdf_to_${targetOfficeFormat}`
      : activeConfig.operation;
  const activeRedemptionToken = redemptionTokens[activeOperation] || "";

  useEffect(() => {
    previewUrlRef.current = preview?.url || "";
  }, [preview]);

  useEffect(() => {
    downloadCopyRef.current = downloadCopy;
  }, [downloadCopy]);

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
      if (downloadCopyRef.current?.url) {
        URL.revokeObjectURL(downloadCopyRef.current.url);
      }
    };
  }, []);

  const cacheAndSetPdfPreview = useCallback(async (blob, bytes, fileName, operation) => {
    const sha256 = await computeSha256Hex(bytes);
    const artifactId = createArtifactId();
    const record = { blob, fileName, sha256, operation, createdAt: Date.now() };
    CONVERTER_ARTIFACT_CACHE.set(artifactId, record);
    await savePreviewArtifact(artifactId, record);
    try {
      const pendingId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY);
      if (pendingId && pendingId !== artifactId) {
        CONVERTER_ARTIFACT_CACHE.set(pendingId, record);
        await savePreviewArtifact(pendingId, record);
      }
    } catch {
      // ignore
    }

    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
    }
    const url = URL.createObjectURL(blob);
    setPreview({
      artifactId,
      operation,
      blob,
      url,
      fileName,
      bytes: blob.size,
      sha256,
    });
    return { artifactId, sha256, url };
  }, []);

  const replaceDownloadCopy = useCallback(async (blob, filename, operation) => {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const sha256 = await computeSha256Hex(bytes);
    const artifactId = createArtifactId();
    const record = { blob, fileName: filename, sha256, operation, createdAt: Date.now() };
    CONVERTER_ARTIFACT_CACHE.set(artifactId, record);
    await savePreviewArtifact(artifactId, record);

    const url = URL.createObjectURL(blob);
    setDownloadCopy((prev) => {
      if (prev?.url) URL.revokeObjectURL(prev.url);
      return { artifactId, operation, name: filename, url, bytes: blob.size, sha256 };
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
    async (operation, currentArtifact = null, fallbackName = "converted-inkpdf.pdf") => {
      const targetName = currentArtifact?.fileName || currentArtifact?.name || fallbackName;
      const artifactId = currentArtifact?.artifactId || createArtifactId();

      let pendingJobId = null;
      try {
        pendingJobId = window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) || null;
      } catch {
        pendingJobId = null;
      }

      const correlation = {
        jobId: pendingJobId || null,
        artifactId,
        operation,
        fileName: targetName,
        sha256: currentArtifact?.sha256 || "",
        invoiceReference: invoiceRef || null,
        createdAt: Date.now(),
      };
      writeSessionJson(CHECKOUT_CORRELATION_KEY, correlation);

      const job = {
        operation,
        artifactId,
        jobId: pendingJobId,
        fileName: targetName,
        outputBytes: currentArtifact?.bytes || 0,
        sha256: currentArtifact?.sha256 || "",
      };
      writeSessionJson(`${PENDING_ITEMISED_PREFIX}${operation}`, job);

      if (pendingJobId) {
        const cached = currentArtifact?.blob
          ? {
              blob: currentArtifact.blob,
              fileName: targetName,
              sha256: currentArtifact.sha256 || "",
              operation,
              createdAt: Date.now(),
            }
          : await loadPreviewArtifact(artifactId);
        if (cached?.blob) {
          CONVERTER_ARTIFACT_CACHE.set(pendingJobId, cached);
          await savePreviewArtifact(pendingJobId, cached);
        }
      }

      setItemisedModal({ open: true, ...job });
    },
    [invoiceRef]
  );

  const finalizePaidDownload = useCallback(
    async ({
      operation,
      artifactId,
      jobId,
      nextFileName,
      nextRedemptionToken,
      invoiceReference,
    }) => {
      setDownloading(true);
      setError("");
      try {
        const correlation = readSessionJson(CHECKOUT_CORRELATION_KEY);
        const resolvedArtifactId = artifactId || correlation?.artifactId || undefined;
        const resolvedJobId = jobId || correlation?.jobId || undefined;
        const resolvedInvoiceRef =
          invoiceReference || correlation?.invoiceReference || undefined;

        await trackPdfOperation(operation, {
          token: resolveAuthToken(authTokenRef.current),
          redemptionToken:
            nextRedemptionToken || redemptionTokens[operation] || undefined,
          ...(resolvedArtifactId ? { artifactId: resolvedArtifactId } : {}),
          ...(resolvedJobId ? { jobId: resolvedJobId } : {}),
          ...(resolvedInvoiceRef ? { invoiceReference: resolvedInvoiceRef } : {}),
        });

        const lookupKeys = [
          artifactId,
          jobId,
          correlation?.artifactId,
          correlation?.jobId,
        ].filter(Boolean);

        let cached = null;
        for (const key of lookupKeys) {
          cached = await loadPreviewArtifact(key);
          if (cached?.blob) break;
        }
        if (!cached && preview?.blob) {
          cached = { blob: preview.blob, fileName: preview.fileName || nextFileName };
        }
        if (!cached && downloadCopy?.artifactId) {
          cached = await loadPreviewArtifact(downloadCopy.artifactId);
        }

        if (cached?.blob) {
          triggerBrowserDownload(
            cached.blob,
            cached.fileName || nextFileName || "converted-inkpdf.pdf"
          );
        } else if (downloadCopy?.url) {
          triggerBrowserDownload(downloadCopy.url, downloadCopy.name || nextFileName);
        } else if (preview?.url) {
          triggerBrowserDownload(preview.url, preview.fileName || nextFileName);
        } else {
          setError(
            "Payment is logged, but the local converted file is no longer in memory. Re-run conversion or open Download Manager to verify your invoice."
          );
        }

        if (resolvedInvoiceRef) {
          setInvoiceRef(resolvedInvoiceRef);
          try {
            window.sessionStorage?.setItem(LAST_INVOICE_REF_KEY, resolvedInvoiceRef);
          } catch {
            // ignore
          }
        }

        setOperationRedemptionToken(operation, "");
        try {
          window.sessionStorage?.removeItem(`${PENDING_ITEMISED_PREFIX}${operation}`);
          window.sessionStorage?.removeItem(PENDING_JOB_STORAGE_KEY);
          window.sessionStorage?.removeItem(CHECKOUT_CORRELATION_KEY);
        } catch {
          // ignore
        }

        setSuccess("Download complete and invoice logged.");
        onOperationComplete?.();
      } catch (err) {
        if (err?.isAuthRequired || err?.status === 401) {
          onRequireAuth?.();
        } else if (err?.isQuotaExceeded || err?.status === 429) {
          onQuotaExceeded?.(err);
        } else {
          setError(err?.message || "Could not complete download after payment.");
        }
      } finally {
        setDownloading(false);
      }
    },
    [
      downloadCopy,
      onOperationComplete,
      onRequireAuth,
      onQuotaExceeded,
      preview,
      redemptionTokens,
      setOperationRedemptionToken,
    ]
  );

  const redeemItemisedEntitlement = useCallback(
    async ({
      operation,
      artifactId = null,
      jobId = null,
      invoiceReference = "",
      targetName = "converted-inkpdf.pdf",
      autoDownload = false,
    }) => {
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
          body: JSON.stringify({
            operation,
            ...(artifactId ? { artifactId } : {}),
            ...(jobId ? { jobId } : {}),
            ...(invoiceReference ? { invoiceReference } : {}),
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (res.status === 402) {
          setOperationRedemptionToken(operation, "");
          setRedeemStatus("");
          setItemisedModal({
            open: true,
            operation,
            artifactId,
            fileName: targetName,
            outputBytes: preview?.bytes || downloadCopy?.bytes || 0,
            sha256: preview?.sha256 || downloadCopy?.sha256 || "",
          });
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

        const loggedRef = data.invoiceReference || invoiceReference;
        const resolvedJobId = data.jobId || jobId;
        if (loggedRef || resolvedJobId) {
          const prevCorr = readSessionJson(CHECKOUT_CORRELATION_KEY);
          writeSessionJson(CHECKOUT_CORRELATION_KEY, {
            jobId: resolvedJobId || null,
            artifactId,
            operation,
            fileName: targetName,
            sha256: prevCorr?.sha256 || preview?.sha256 || "",
            invoiceReference: loggedRef || null,
            createdAt: prevCorr?.createdAt || Date.now(),
          });
        }

        setRedeemStatus("");
        if (autoDownload && (artifactId || jobId || preview?.blob || downloadCopy?.url)) {
          await finalizePaidDownload({
            operation,
            artifactId,
            jobId: resolvedJobId,
            nextFileName: targetName,
            nextRedemptionToken: tokenFromResponse,
            invoiceReference: loggedRef,
          });
        } else {
          setSuccess("Payment confirmed! Click Convert Now to generate your download.");
          onOperationComplete?.();
        }
        return tokenFromResponse;
      } catch (err) {
        setRedeemStatus("");
        setError(err?.message || "Unable to complete itemised download redemption.");
        return "";
      } finally {
        setRedeeming(false);
      }
    },
    [
      downloadCopy,
      finalizePaidDownload,
      onOperationComplete,
      preview,
      setOperationRedemptionToken,
    ]
  );

  useEffect(() => {
    setMode(resolveVisibleMode(initialMode));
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
    setPreview(null);
    setSuccess("");
  }, [initialFile]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    const hashParams = new URLSearchParams(
      url.hash.startsWith("#") ? url.hash.slice(1).split("?")[1] || "" : ""
    );

    const checkoutState =
      url.searchParams.get("checkout") ||
      url.searchParams.get("payment") ||
      url.searchParams.get("status") ||
      hashParams.get("checkout");
    const opFromQuery = url.searchParams.get("op") || hashParams.get("op");
    const refFromQuery =
      url.searchParams.get("ref") || url.searchParams.get("invoiceReference") || "";
    const jobIdFromQuery = url.searchParams.get("jobId") || "";

    const isSuccessReturn =
      checkoutState === "itemised_success" ||
      checkoutState === "success" ||
      checkoutState === "paid";
    const isCancelledReturn =
      checkoutState === "itemised_cancelled" || checkoutState === "cancelled";

    if (!isSuccessReturn && !isCancelledReturn) return;

    const matchedCfg = VISIBLE_CONVERSION_MODES.find(
      (cfg) =>
        cfg.operation === opFromQuery ||
        (opFromQuery && opFromQuery.startsWith("convert_pdf_to_") && cfg.id === "pdf-to-office")
    );
    if (opFromQuery && !matchedCfg) return;

    ["checkout", "payment", "status", "op", "ref", "invoiceReference", "jobId"].forEach((k) =>
      url.searchParams.delete(k)
    );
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
    const correlation = readSessionJson(CHECKOUT_CORRELATION_KEY);

    const artifactId = pending?.artifactId || correlation?.artifactId || null;
    const jobId =
      jobIdFromQuery ||
      correlation?.jobId ||
      window.sessionStorage?.getItem(PENDING_JOB_STORAGE_KEY) ||
      null;
    const targetName =
      pending?.fileName || correlation?.fileName || "converted-inkpdf.pdf";
    const resolvedRef =
      refFromQuery || pending?.invoiceReference || correlation?.invoiceReference || "";

    const officeMatch = operation.match(/^convert_pdf_to_(docx|xlsx|pptx)$/);
    if (officeMatch) {
      setMode(resolveVisibleMode("pdf-to-office"));
      setTargetOfficeFormat(officeMatch[1]);
    } else if (matchedCfg) {
      setMode(matchedCfg.id);
    }

    (async () => {
      let cached = null;
      for (const key of [artifactId, jobId].filter(Boolean)) {
        cached = await loadPreviewArtifact(key);
        if (cached?.blob) break;
      }
      if (cached?.blob && cached.blob.type === "application/pdf") {
        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        setPreview({
          artifactId: artifactId || jobId,
          operation,
          blob: cached.blob,
          url: URL.createObjectURL(cached.blob),
          fileName: cached.fileName || targetName,
          bytes: cached.blob.size,
          sha256: cached.sha256 || correlation?.sha256 || "",
        });
      }
    })();

    redeemItemisedEntitlement({
      operation,
      artifactId,
      jobId,
      invoiceReference: resolvedRef,
      targetName,
      autoDownload: true,
    });
  }, [activeOperation, redeemItemisedEntitlement]);

  const handleModeSwitch = (nextMode) => {
    setMode(resolveVisibleMode(nextMode));
    setFiles([]);
    setPreview(null);
    setError("");
    setSuccess("");
    setRedeemStatus("");
    setProgressText("");
  };

  const handleFileSelection = useCallback(
    (incomingList) => {
      setError("");
      setSuccess("");
      setPreview(null);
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

  const authorizeAndLogQuota = useCallback(
    async (
      operationName,
      artifactMeta,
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
        await openItemisedCheckout(operationName, artifactMeta, artifactMeta?.fileName);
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
    },
    [
      authToken,
      hasSubscription,
      onQuotaExceeded,
      onRequireAuth,
      openItemisedCheckout,
      redemptionTokens,
      setOperationRedemptionToken,
      user,
    ]
  );

  const convertImagesToPdf = useCallback(
    async (overrideRedemptionToken = "") => {
      if (files.length === 0) throw new Error("Select at least one image.");
      const baseName = files[0].name.replace(/\.[^.]+$/, "");
      const outName = `${baseName}-inkpdf.pdf`;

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
      const cached = await cacheAndSetPdfPreview(
        outBlob,
        outBytes,
        outName,
        "convert_img_to_pdf"
      );

      const { blockedByPaywall } = await authorizeAndLogQuota(
        "convert_img_to_pdf",
        {
          artifactId: cached.artifactId,
          fileName: outName,
          bytes: outBlob.size,
          sha256: cached.sha256,
          blob: outBlob,
        },
        overrideRedemptionToken
      );
      if (blockedByPaywall) return;

      triggerBrowserDownload(outBlob, outName);
      setInvoiceRef((prev) => prev || window.sessionStorage?.getItem(LAST_INVOICE_REF_KEY) || "");
      setSuccess(`Converted ${files.length} image(s) into ${outName} and logged invoice.`);
    },
    [authorizeAndLogQuota, cacheAndSetPdfPreview, files, pageSizePreset]
  );

  const convertPdfToImages = useCallback(
    async (overrideRedemptionToken = "") => {
      const file = files[0];
      if (!file) throw new Error("Select a PDF file.");
      const ext = imageFormat === "image/png" ? "png" : "jpg";
      const baseName = file.name.replace(/\.pdf$/i, "");
      const fallbackName = `${baseName}-images.zip`;

      let pdf = null;
      try {
        const buf = await file.arrayBuffer();
        pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf) }).promise;
        const renderScale = hasSubscription ? 2.5 : 1.5;

        let outBlob;
        let outName;

        if (pdf.numPages === 1) {
          setProgressText("Rendering page 1 of 1...");
          const page = await pdf.getPage(1);
          const viewport = page.getViewport({ scale: renderScale });
          const canvas = document.createElement("canvas");
          canvas.width = Math.floor(viewport.width);
          canvas.height = Math.floor(viewport.height);
          await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
          outBlob = await new Promise((resolve) => canvas.toBlob(resolve, imageFormat, 0.92));
          outName = `${baseName}-page-1.${ext}`;
        } else {
          const zip = new JSZip();
          for (let p = 1; p <= pdf.numPages; p++) {
            setProgressText(`Rendering page ${p} of ${pdf.numPages}...`);
            const page = await pdf.getPage(p);
            const viewport = page.getViewport({ scale: renderScale });
            const canvas = document.createElement("canvas");
            canvas.width = Math.floor(viewport.width);
            canvas.height = Math.floor(viewport.height);
            await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, imageFormat, 0.92));
            zip.file(`${baseName}-page-${String(p).padStart(2, "0")}.${ext}`, blob);
          }
          setProgressText("Packaging ZIP archive...");
          outBlob = await zip.generateAsync({ type: "blob" });
          outName = fallbackName;
        }

        const url = await replaceDownloadCopy(outBlob, outName, "convert_pdf_to_img");
        const { blockedByPaywall } = await authorizeAndLogQuota(
          "convert_pdf_to_img",
          { fileName: outName, bytes: outBlob.size, blob: outBlob },
          overrideRedemptionToken
        );
        if (blockedByPaywall) return;

        triggerBrowserDownload(url, outName);
        setSuccess(`Exported ${outName} and logged invoice.`);
      } finally {
        if (pdf && typeof pdf.destroy === "function") {
          await pdf.destroy().catch(() => {});
        }
      }
    },
    [authorizeAndLogQuota, files, hasSubscription, imageFormat, replaceDownloadCopy]
  );

  const convertOfficeToPdfClient = useCallback(
    async (overrideRedemptionToken = "") => {
      const file = files[0];
      if (!file) throw new Error("Select a Word, Excel, CSV, or text file.");
      const baseName = file.name.replace(/\.[^.]+$/, "");
      const outName = `${baseName}-inkpdf.pdf`;
      const { blockedByPaywall } = await authorizeAndLogQuota(
        "convert_office_to_pdf",
        { fileName: outName, bytes: file.size },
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
    },
    [authorizeAndLogQuota, files, hasSubscription]
  );

  const convertUrlToPdf = useCallback(
    async (overrideRedemptionToken = "") => {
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
        { fileName: outName },
        overrideRedemptionToken
      );
      if (blockedByPaywall) return;

      setProgressText("Rendering web page to PDF via InkPDF Cloud...");

      const res = await fetch(`${API_BASE}/api/convert/url-to-pdf`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ url: parsed.toString() }),
      });

      if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        let errMsg = `Web page conversion failed (${res.status}).`;
        try {
          const errData = JSON.parse(rawText);
          if (errData?.error) errMsg = errData.error;
        } catch {
          if (rawText) errMsg = `${errMsg} ${rawText.slice(0, 140)}`;
        }
        throw new Error(errMsg);
      }

      const pdfBlob = await res.blob();
      const outBytes = new Uint8Array(await pdfBlob.arrayBuffer());
      await cacheAndSetPdfPreview(pdfBlob, outBytes, outName, "url_to_pdf");
      triggerBrowserDownload(pdfBlob, outName);
      setSuccess(`Downloaded PDF snapshot of ${parsed.hostname} and logged invoice.`);
    },
    [authorizeAndLogQuota, cacheAndSetPdfPreview, pageUrl]
  );

  const convertPdfToOffice = useCallback(
    async (overrideRedemptionToken = "") => {
      const file = files[0];
      if (!file) throw new Error("Select a PDF file to convert.");
      const baseName = file.name.replace(/\.pdf$/i, "");
      const outName = `${baseName}.${targetOfficeFormat}`;
      const opName = `convert_pdf_to_${targetOfficeFormat}`;

      if (!hasSubscription && !overrideRedemptionToken && !redemptionTokens[opName]) {
        await openItemisedCheckout(opName, { fileName: outName, bytes: file.size }, outName);
        return;
      }

      const { token, redemptionToken: tokenToSend, blockedByPaywall } =
        await authorizeAndLogQuota(
          opName,
          { fileName: outName, bytes: file.size },
          overrideRedemptionToken,
          { keepTokenUntilComplete: true }
        );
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
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(tokenToSend ? { "X-Redemption-Token": tokenToSend } : {}),
        },
        body: formData,
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        if (res.status === 402 || res.status === 403) {
          setOperationRedemptionToken(opName, "");
          await openItemisedCheckout(opName, errData, outName);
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
      const url = await replaceDownloadCopy(outBlob, outName, opName);
      triggerBrowserDownload(url, outName);
      setSuccess(`Converted ${file.name} to ${outName} and logged invoice.`);
    },
    [
      authorizeAndLogQuota,
      files,
      hasSubscription,
      openItemisedCheckout,
      redemptionTokens,
      replaceDownloadCopy,
      setOperationRedemptionToken,
      targetOfficeFormat,
    ]
  );

  const handleConvert = useCallback(
    async (overrideRedemptionToken = "") => {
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
    },
    [
      convertImagesToPdf,
      convertOfficeToPdfClient,
      convertPdfToImages,
      convertPdfToOffice,
      convertUrlToPdf,
      mode,
      onOperationComplete,
    ]
  );

  const handleModalRedeemed = useCallback(
    async (payload = {}) => {
      const op = payload?.operation || itemisedModal.operation || activeOperation;
      const nextToken = payload?.redemptionToken || "";
      if (nextToken) {
        setOperationRedemptionToken(op, nextToken);
      }
      setItemisedModal((prev) => ({ ...prev, open: false }));

      if (op.startsWith("convert_pdf_to_") && files.length > 0) {
        await handleConvert(nextToken);
        return;
      }

      await finalizePaidDownload({
        operation: op,
        artifactId: preview?.artifactId || payload?.artifactId || null,
        jobId: payload?.jobId || null,
        nextFileName: preview?.fileName || downloadCopy?.name || "converted-inkpdf.pdf",
        nextRedemptionToken: nextToken,
        invoiceReference: payload?.invoiceReference || "",
      });
    },
    [
      activeOperation,
      downloadCopy?.name,
      files.length,
      finalizePaidDownload,
      handleConvert,
      itemisedModal.operation,
      preview?.artifactId,
      preview?.fileName,
      setOperationRedemptionToken,
    ]
  );

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs space-y-5">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-lg font-bold text-slate-900">Format Converter</h2>
            {!hasSubscription && (
              <button
                type="button"
                onClick={() => openItemisedCheckout(activeOperation, preview || downloadCopy)}
                className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 font-semibold hover:bg-amber-100"
              >
                R19.99 / download
              </button>
            )}
          </div>
          <p className="text-xs text-slate-500">
            Convert between PDF, images, and Office documents with zero file storage.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {VISIBLE_CONVERSION_MODES.map((item) => {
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
                <span className="text-xs font-semibold text-slate-900">{item.label}</span>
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

      {success && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-medium">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              {success}
              {invoiceRef ? ` (${invoiceRef})` : ""}
            </span>
          </div>
          {onOpenDownloads && (
            <button type="button" onClick={onOpenDownloads} className="underline font-semibold">
              Open Download Manager
            </button>
          )}
        </div>
      )}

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

      {mode === "url-to-pdf" ? (
        <div className="space-y-2">
          <label className="block text-xs font-medium text-slate-700">Public Web Page URL</label>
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
                    onClick={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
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

      {preview && (
        <div className="p-4 bg-white border border-indigo-200 rounded-xl shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div>
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                <Eye className="w-4 h-4 text-indigo-600" />
                <span>PDF Output Preview (Read-Only) — {preview.fileName}</span>
              </h3>
              <p className="text-xs text-slate-500">
                {(preview.bytes / 1024).toFixed(1)} KB
                {preview.sha256 ? ` • SHA-256: ${preview.sha256.slice(0, 16)}…` : ""}
              </p>
            </div>

            <button
              type="button"
              disabled={downloading || redeeming}
              onClick={() =>
                finalizePaidDownload({
                  operation: preview.operation || activeOperation,
                  artifactId: preview.artifactId,
                  nextFileName: preview.fileName,
                  nextRedemptionToken: redemptionTokens[preview.operation || activeOperation],
                  invoiceReference: invoiceRef,
                })
              }
              className="inline-flex items-center gap-2 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white font-semibold rounded-lg text-xs"
            >
              <Download className="w-4 h-4" />
              <span>{downloading ? "Downloading..." : "Download & Log Invoice"}</span>
            </button>
          </div>

          <ProtectedCanvasPreview blob={preview.blob} fileName={preview.fileName} />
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
          className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-5 py-2 text-xs font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
        >
          {mode === "pdf-to-office" && !hasSubscription && !activeRedemptionToken && (
            <CreditCard className="w-4 h-4" />
          )}
          <span>
            {isProcessing
              ? "Converting..."
              : redeeming
                ? "Confirming Payment..."
                : mode === "pdf-to-office" && !hasSubscription && !activeRedemptionToken
                  ? "Pay R19.99 / Upgrade to Convert"
                  : "Convert Now"}
          </span>
        </button>
      </div>

      <ItemisedDownloadModal
        isOpen={itemisedModal.open}
        onClose={() => setItemisedModal((prev) => ({ ...prev, open: false }))}
        operation={itemisedModal.operation}
        artifactId={itemisedModal.artifactId}
        fileName={itemisedModal.fileName}
        outputBytes={itemisedModal.outputBytes}
        sha256={itemisedModal.sha256}
        apiBaseUrl={API_BASE}
        authToken={authToken}
        onRedeemed={handleModalRedeemed}
        onUpgradeToPro={() => {
          setItemisedModal((prev) => ({ ...prev, open: false }));
          onOpenProCheckout?.();
        }}
      />
    </div>
  );
}