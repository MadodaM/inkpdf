import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  FileText,
  Files,
  PenTool,
  Scissors,
  Minimize2,
  RefreshCw,
  ScanText,
  BookOpen,
  ShieldCheck,
  Sparkles,
  ArrowRight,
  CheckCircle2,
  Lock,
  FileSignature,
  Building2,
  Scale,
  AlertCircle,
  ChevronDown,
} from 'lucide-react';
import AuthForm from './components/AuthForm';
import PdfViewer from './components/PdfViewer';
import PdfMerger from './components/PdfMerger';
import PdfSigner from './components/PdfSigner';
import PdfSplitter from './components/PdfSplitter';
import PdfCompressor from './components/PdfCompressor';
import PdfConverter from './components/PdfConverter';
import PdfOcr from './components/PdfOcr';
import FlipbookStudio from './components/FlipbookStudio';
import FlipbookReader from './components/FlipbookReader';
import DownloadsManagerPage from './components/DownloadsManagerPage';
import PrivacyModal from './components/PrivacyModal';
import UpgradeModal from './components/UpgradeModal';
import AccountSettings from './components/AccountSettings';
import BillingPortal from './components/BillingPortal';
import AdBanner from './components/AdBanner';
import LegalPage from './components/LegalPage';
import Footer from './components/Footer';
import { useDownloadManagerSync } from './hooks/useDownloadManagerSync';

const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL ||
  import.meta.env.VITE_API_URL ||
  'https://api.inkpdf.co';

const PREVIEW_DB_NAME = 'inkpdf_preview_blobs';
const PREVIEW_STORE = 'artifacts';
const CHECKOUT_CORRELATION_KEY = 'inkpdf_checkout_correlation';
const PENDING_JOB_STORAGE_KEY = 'inkpdf_pending_job_id';
const LAST_INVOICE_REF_KEY = 'inkpdf_last_invoice_ref';

const CAROUSEL_INTERVAL_SECONDS = 30;

const HIGHLIGHT_CAROUSEL_SLIDES = [
  { id: 'slide-wasm', label: '1. Local WASM Tools' },
  { id: 'slide-ect', label: '2. ECT Act Envelopes' },
  { id: 'slide-payg', label: '3. Pay-As-You-Go (R19.99)' },
  { id: 'slide-pro', label: '4. InkPDF Pro (R150/mo)' },
];

function safeReadSessionJson(key) {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function safeWriteSessionJson(key, value) {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage restrictions
  }
}

function safeReadSessionString(key) {
  if (typeof window === 'undefined') return '';
  try {
    return window.sessionStorage?.getItem(key) || '';
  } catch {
    return '';
  }
}

async function linkInvoiceToJobAndDownload({
  apiBase,
  authToken,
  jobId,
  artifactId,
  invoiceReference,
  sha256,
}) {
  const normalizedJobId = jobId || null;
  const normalizedArtifactId = artifactId || null;
  const normalizedInvoiceRef =
    invoiceReference || safeReadSessionString(LAST_INVOICE_REF_KEY) || null;

  if (!normalizedJobId && !normalizedArtifactId && !normalizedInvoiceRef) return null;

  const res = await fetch(`${apiBase}/api/downloads/complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    },
    body: JSON.stringify({
      jobId: normalizedJobId,
      artifactId: normalizedArtifactId,
      invoiceReference: normalizedInvoiceRef,
      artifactHashSha256: sha256 || undefined,
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error || 'Failed to link invoice to download job.');
  }

  const resolvedRef =
    data?.invoiceReference || data?.invoice_reference || normalizedInvoiceRef || null;
  const resolvedJobId = data?.jobId || normalizedJobId || null;
  const resolvedArtifactId = data?.artifactId || normalizedArtifactId || null;

  const existing = safeReadSessionJson(CHECKOUT_CORRELATION_KEY) || {};
  safeWriteSessionJson(CHECKOUT_CORRELATION_KEY, {
    ...existing,
    jobId: resolvedJobId,
    artifactId: resolvedArtifactId,
    sha256: data?.artifactHashSha256 || sha256 || existing.sha256 || '',
    invoiceReference: resolvedRef,
    linkedAt: Date.now(),
  });

  if (resolvedRef) {
    try {
      window.sessionStorage?.setItem(LAST_INVOICE_REF_KEY, resolvedRef);
    } catch {
      // ignore
    }
  }

  return {
    ...data,
    jobId: resolvedJobId,
    artifactId: resolvedArtifactId,
    invoiceReference: resolvedRef,
  };
}

async function loadPreviewArtifactFromDb(artifactId) {
  if (!artifactId || typeof indexedDB === 'undefined') return null;
  try {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open(PREVIEW_DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(PREVIEW_STORE)) {
          req.result.createObjectStore(PREVIEW_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(PREVIEW_STORE, 'readonly');
      const req = tx.objectStore(PREVIEW_STORE).get(artifactId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

// Keep false until live ad tags are active so raw placeholders stay hidden
const SHOW_AD_PLACEHOLDERS = false;

const PATH_TO_TAB = {
  '/terms': 'terms',
  '/privacy': 'privacy',
  '/refunds': 'refunds',
  '/security': 'security',
  '/compliance': 'security',
  '/downloads': 'downloads',
  '/convert': 'converter',
  '/converter': 'converter',
  '/jpg-to-pdf': 'converter',
  '/pdf-to-jpg': 'converter',
  '/word-to-pdf': 'converter',
  '/pdf-to-word': 'converter',
  '/webpage-to-pdf': 'converter',
  '/ocr': 'ocr',
  '/flipbook': 'flipbook',
};

const TAB_TO_PATH = {
  terms: '/terms',
  privacy: '/privacy',
  refunds: '/refunds',
  security: '/security',
  downloads: '/downloads',
  converter: '/convert',
  ocr: '/ocr',
  flipbook: '/flipbook',
};

function extractSignToken(pathname = '') {
  const match = String(pathname || '').match(/^\/sign\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

function extractFlipbookSlug(pathname = '') {
  const match = String(pathname || '').match(/^\/flipbook\/([a-z0-9-]+)$/i);
  return match ? decodeURIComponent(match[1]).toLowerCase() : null;
}

const QUERY_TOOL_TO_TAB = {
  viewer: 'viewer',
  reader: 'viewer',
  signer: 'signer',
  sign: 'signer',
  merger: 'merger',
  merge: 'merger',
  splitter: 'splitter',
  split: 'splitter',
  organize: 'splitter',
  compressor: 'compressor',
  compress: 'compressor',
  convert: 'converter',
  converter: 'converter',
  'img-to-pdf': 'converter',
  'pdf-to-img': 'converter',
  'office-to-pdf': 'converter',
  'url-to-pdf': 'converter',
  'pdf-to-office': 'converter',
  ocr: 'ocr',
  'searchable-pdf': 'ocr',
  flipbook: 'flipbook',
  flipbooks: 'flipbook',
  downloads: 'downloads',
};

const CONVERSION_MODES = new Set([
  'img-to-pdf',
  'pdf-to-img',
  'office-to-pdf',
  'url-to-pdf',
  'pdf-to-office',
]);

function resolveConverterMode(rawTool, rawMode, pathname = '') {
  const normalizedMode = (rawMode || '').toLowerCase();
  if (CONVERSION_MODES.has(normalizedMode)) return normalizedMode;

  const normalizedTool = (rawTool || '').toLowerCase();
  if (CONVERSION_MODES.has(normalizedTool)) return normalizedTool;

  const path = (pathname || '').toLowerCase();
  if (path === '/jpg-to-pdf') return 'img-to-pdf';
  if (path === '/pdf-to-jpg') return 'pdf-to-img';
  if (path === '/word-to-pdf') return 'office-to-pdf';
  if (path === '/pdf-to-word') return 'pdf-to-office';
  if (path === '/webpage-to-pdf') return 'url-to-pdf';

  return 'img-to-pdf';
}

const TOOL_CARDS = [
  {
    id: 'viewer',
    title: 'View & Edit',
    badge: 'R19.99 / dl',
    badgeStyle: 'bg-amber-50 text-amber-800 border-amber-200',
    description: 'Inspect pages, navigate multi-page PDFs, and prepare edits fast in your browser.',
    Icon: FileText,
    pro: false,
  },
  {
    id: 'merger',
    title: 'Merge PDF',
    badge: 'R19.99 / dl',
    badgeStyle: 'bg-amber-50 text-amber-800 border-amber-200',
    description: 'Combine multiple PDF documents into a single clean file in your preferred order.',
    Icon: Files,
    pro: false,
  },
  {
    id: 'signer',
    title: 'Sign PDF',
    badge: 'Envelopes / R19.99',
    badgeStyle: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    description: 'Apply signatures locally or route envelopes on monthly plan quotas (1/mo Free, 50/mo Pro).',
    Icon: PenTool,
    pro: false,
  },
  {
    id: 'splitter',
    title: 'Split & Extract',
    badge: 'R19.99 / dl',
    badgeStyle: 'bg-amber-50 text-amber-800 border-amber-200',
    description: 'Separate specific pages or extract key sections into standalone PDF files.',
    Icon: Scissors,
    pro: false,
  },
  {
    id: 'compressor',
    title: 'Compress PDF',
    badge: 'R19.99 / dl',
    badgeStyle: 'bg-amber-50 text-amber-800 border-amber-200',
    description: 'Shrink heavy PDF files for effortless email, portal uploads, and sharing.',
    Icon: Minimize2,
    pro: false,
  },
  {
    id: 'converter',
    title: 'Format Convert',
    badge: 'R19.99 / dl',
    badgeStyle: 'bg-sky-50 text-sky-700 border-sky-200',
    description: 'Convert between PDF, JPG/PNG images, Word/Excel, web pages, and Office files.',
    Icon: RefreshCw,
    pro: false,
  },
  {
    id: 'ocr',
    title: 'OCR Searchable PDF',
    badge: 'R19.99 / dl',
    badgeStyle: 'bg-amber-50 text-amber-800 border-amber-200',
    description: 'Turn scanned or image-based PDFs into selectable, searchable text in your browser.',
    Icon: ScanText,
    pro: false,
  },
  {
    id: 'flipbook',
    title: 'Flipbooks',
    badge: 'Web + Analytics',
    badgeStyle: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    description: 'Publish interactive web flipbooks with clickable links, media embeds, and analytics.',
    Icon: BookOpen,
    pro: false,
  },
];

function SideAdSlot({ position }) {
  return (
    <aside
      aria-label={`${position} advertisement`}
      className="hidden xl:flex flex-col items-center w-44 shrink-0 pt-2"
    >
      <div className="w-40 min-h-[600px] bg-white/80 border border-dashed border-slate-300 rounded-xl p-3 flex flex-col items-center justify-between text-center shadow-2xs">
        <span className="text-[10px] uppercase tracking-wider font-semibold text-slate-400">
          Advertisement
        </span>
        <div className="space-y-1.5 px-1">
          <p className="text-xs font-semibold text-slate-600">Ad Slot ({position})</p>
          <p className="text-[11px] text-slate-400 leading-snug">
            160 × 600 Skyscraper Placeholder
          </p>
        </div>
        <span className="text-[10px] text-slate-400">InkPDF Free Tier</span>
      </div>
    </aside>
  );
}

export default function App() {
  const [user, setUser] = useState(null);
  const [authToken, setAuthToken] = useState(() =>
    typeof window !== 'undefined' ? localStorage.getItem('inkpdf_token') || '' : ''
  );
  const [signToken, setSignToken] = useState(() => extractSignToken(window.location.pathname));
  const [flipbookSlug, setFlipbookSlug] = useState(() =>
    extractFlipbookSlug(window.location.pathname)
  );
  const [activeTab, setActiveTab] = useState(() => {
    if (extractFlipbookSlug(window.location.pathname)) return 'flipbook';
    if (extractSignToken(window.location.pathname)) return 'signer';
    return PATH_TO_TAB[window.location.pathname] || 'viewer';
  });
  const [converterMode, setConverterMode] = useState(() =>
    resolveConverterMode('', '', window.location.pathname)
  );
  const [isPro, setIsPro] = useState(false);
  const [showUpgradeModal, setShowUpgradeModal] = useState(false);
  const [sharedPdfFile, setSharedPdfFile] = useState(null);
  const [ocrViewerPayload, setOcrViewerPayload] = useState(null);
  const [loadingRemotePdf, setLoadingRemotePdf] = useState(false);
  const [remotePdfError, setRemotePdfError] = useState('');
  const pendingTabRef = useRef('viewer');
  const pendingPaymentSyncRef = useRef(null);
  const toolsMenuRef = useRef(null);
  const carouselTrackRef = useRef(null);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [activeSlideId, setActiveSlideId] = useState('slide-wasm');
  const [carouselSecondsLeft, setCarouselSecondsLeft] = useState(CAROUSEL_INTERVAL_SECONDS);
  const [carouselPaused, setCarouselPaused] = useState(false);
  const [carouselHoverPaused, setCarouselHoverPaused] = useState(false);

  const [quota, setQuota] = useState({
    loading: false,
    envelopeUsed: 0,
    envelopeLimit: 1,
    itemisedPriceZar: 19.99,
  });

  const scrollToWorkspace = useCallback(() => {
    const el = document.getElementById('pdf-workspace');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const scrollSlideIntoTrack = useCallback((slideId, updateHash = false) => {
    const track = carouselTrackRef.current;
    const slideEl = document.getElementById(slideId);
    if (!track || !slideEl) return;

    const targetLeft =
      slideEl.offsetLeft - track.offsetLeft - (track.clientWidth - slideEl.clientWidth) / 2;
    track.scrollTo({
      left: Math.max(0, targetLeft),
      behavior: 'smooth',
    });
    if (updateHash && window.location.hash !== `#${slideId}`) {
      window.history.replaceState(null, '', `#${slideId}`);
    }
  }, []);

  const handleCarouselIndicatorClick = useCallback(
    (event, slideId) => {
      setActiveSlideId(slideId);
      setCarouselSecondsLeft(CAROUSEL_INTERVAL_SECONDS);
      const track = carouselTrackRef.current;
      const slideEl = document.getElementById(slideId);
      if (!track || !slideEl) return;

      event.preventDefault();
      scrollSlideIntoTrack(slideId, true);
      const sectionEl = document.getElementById('highlights-carousel');
      if (sectionEl) {
        sectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
    [scrollSlideIntoTrack]
  );

  // 30-second auto-advance timer for the highlights carousel
  useEffect(() => {
    if (
      activeTab !== 'viewer' ||
      signToken ||
      flipbookSlug ||
      carouselPaused ||
      carouselHoverPaused
    ) {
      return undefined;
    }

    const intervalId = window.setInterval(() => {
      setCarouselSecondsLeft((prev) => {
        if (prev > 1) return prev - 1;

        setActiveSlideId((currentId) => {
          const currentIndex = HIGHLIGHT_CAROUSEL_SLIDES.findIndex((s) => s.id === currentId);
          const nextIndex =
            currentIndex === -1 ? 0 : (currentIndex + 1) % HIGHLIGHT_CAROUSEL_SLIDES.length;
          const nextId = HIGHLIGHT_CAROUSEL_SLIDES[nextIndex].id;
          window.requestAnimationFrame(() => scrollSlideIntoTrack(nextId, false));
          return nextId;
        });

        return CAROUSEL_INTERVAL_SECONDS;
      });
    }, 1000);

    return () => window.clearInterval(intervalId);
  }, [activeTab, signToken, flipbookSlug, carouselPaused, carouselHoverPaused, scrollSlideIntoTrack]);

  const navigateTab = useCallback((nextTab, nextMode = null) => {
    setSignToken(null);
    setFlipbookSlug(null);
    setActiveTab(nextTab);
    if (nextMode && CONVERSION_MODES.has(nextMode)) {
      setConverterMode(nextMode);
    }
    const targetPath = nextTab === 'flipbook' ? '/flipbook' : TAB_TO_PATH[nextTab] || '/';
    if (window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
  }, []);

  const refreshQuota = useCallback(async () => {
    const token = localStorage.getItem('inkpdf_token');
    if (!token) {
      setQuota({ loading: false, envelopeUsed: 0, envelopeLimit: 1, itemisedPriceZar: 19.99 });
      return;
    }

    setQuota((prev) => ({ ...prev, loading: true }));
    try {
      const res = await fetch(`${API_BASE_URL}/api/usage/status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error('Failed to fetch usage status');
      const data = await res.json();
      const pro = Boolean(data.isPro);
      setIsPro(pro);
      setQuota({
        loading: false,
        envelopeUsed: data.envelopeUsed ?? 0,
        envelopeLimit: data.envelopeLimit ?? (pro ? 50 : 1),
        itemisedPriceZar: data.itemisedPriceZar ?? 19.99,
      });
    } catch (err) {
      console.error('Failed to verify usage status:', err);
      setQuota((prev) => ({ ...prev, loading: false }));
    }
  }, []);

  const checkProStatus = useCallback(async () => {
    try {
      const token = localStorage.getItem('inkpdf_token');
      if (!token) return;
      const res = await fetch(`${API_BASE_URL}/api/subscription`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (res.ok && data.status === 'active' && data.plan_name?.toLowerCase().includes('pro')) {
        setIsPro(true);
      }
      await refreshQuota();
    } catch (err) {
      console.error('Failed to verify subscription status:', err);
    }
  }, [refreshQuota]);

  const handleSaveArtifact = useCallback(async (item) => {
    const correlation = safeReadSessionJson(CHECKOUT_CORRELATION_KEY) || {};

    const resolvedJobId =
      item?.jobId ||
      item?.pendingJobId ||
      correlation?.jobId ||
      safeReadSessionString(PENDING_JOB_STORAGE_KEY) ||
      null;

    const resolvedArtifactId = item?.artifactId || correlation?.artifactId || null;

    const resolvedInvoiceRef =
      item?.transaction?.invoice_reference ||
      item?.invoiceReference ||
      item?.invoice_reference ||
      correlation?.invoiceReference ||
      safeReadSessionString(LAST_INVOICE_REF_KEY) ||
      null;

    const resolvedSha256 =
      item?.delivered?.artifactHashSha256 ||
      item?.artifactHashSha256 ||
      item?.sha256 ||
      correlation?.sha256 ||
      null;

    const candidateIds = Array.from(
      new Set(
        [
          resolvedArtifactId,
          resolvedJobId,
          item?.artifactId,
          item?.jobId,
          item?.pendingJobId,
          correlation?.artifactId,
          correlation?.jobId,
          safeReadSessionString(PENDING_JOB_STORAGE_KEY),
        ].filter(Boolean)
      )
    );

    for (const id of candidateIds) {
      const record = await loadPreviewArtifactFromDb(id);
      if (record?.blob) {
        const url = URL.createObjectURL(record.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download =
          record.fileName ||
          correlation?.fileName ||
          `InkPDF-${item?.requested?.operation || 'export'}.pdf`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 15000);
        return { saved: true, source: 'indexeddb', invoiceReference: resolvedInvoiceRef };
      }
    }

    const summary = {
      jobId: resolvedJobId,
      artifactId: resolvedArtifactId,
      operation: item?.requested?.operation || 'pdf',
      status: item?.progress?.status || 'completed',
      invoiceReference: resolvedInvoiceRef,
      artifactHashSha256: resolvedSha256,
      usageLogId: item?.progress?.usageLogId || null,
      exportedAtSast: new Date().toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg' }),
      note: 'Local merged PDF bytes were not found in IndexedDB; retain this audit receipt for support.',
    };

    const blob = new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `InkPDF-Audit-${(resolvedJobId || 'receipt').slice(0, 8)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 15000);
    return { saved: false, source: 'audit-fallback', invoiceReference: resolvedInvoiceRef };
  }, []);

  const {
    history: downloadHistory,
    banner: downloadBanner,
    busyJobId,
    fetchHistory: refreshDownloadHistory,
    startPostPaymentSync,
    retriggerDownload,
  } = useDownloadManagerSync({
    apiBase: API_BASE_URL,
    token: authToken,
    onSaveArtifact: handleSaveArtifact,
    onConfirmed: () => {
      sessionStorage.removeItem(PENDING_JOB_STORAGE_KEY);
      checkProStatus();
    },
  });

  const handleRequireAuth = useCallback(
    (returnTab = 'viewer') => {
      pendingTabRef.current = returnTab;
      navigateTab('auth');
    },
    [navigateTab]
  );

  const handleOpenOcrInViewer = useCallback(
    ({ blob, fileName, pages, fullText }) => {
      if (!blob) return;
      const safeName = fileName || 'searchable-document.pdf';
      const searchableFile = new File([blob], safeName, { type: 'application/pdf' });
      setSharedPdfFile(searchableFile);
      setOcrViewerPayload({
        fileName: safeName,
        pages: pages || [],
        fullText: fullText || '',
      });
      navigateTab('viewer');
      setTimeout(scrollToWorkspace, 80);
    },
    [navigateTab, scrollToWorkspace]
  );

  const TOOL_TABS = new Set([
    'viewer',
    'merger',
    'signer',
    'splitter',
    'compressor',
    'converter',
    'ocr',
    'flipbook',
  ]);

  const TOOL_NAV_LABELS = {
    viewer: 'View & Edit',
    merger: 'Merge',
    signer: 'Sign',
    splitter: 'Split',
    compressor: 'Compress',
    converter: 'Convert',
    ocr: 'OCR',
    flipbook: 'Flipbooks',
  };

  useEffect(() => {
    if (!toolsMenuOpen) return;
    const handleOutsideClick = (e) => {
      if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target)) {
        setToolsMenuOpen(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') setToolsMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [toolsMenuOpen]);

  useEffect(() => {
    const handlePopState = () => {
      const path = window.location.pathname;
      const fbSlug = extractFlipbookSlug(path);
      const token = extractSignToken(path);
      setFlipbookSlug(fbSlug);
      setSignToken(token);
      setActiveTab(fbSlug ? 'flipbook' : token ? 'signer' : PATH_TO_TAB[path] || 'viewer');
      setConverterMode(resolveConverterMode('', '', path));
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Handle checkout return (?payment=success&ref=... / ?checkout=itemised_success&op=...), extension / deep-link params
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const paymentStatus = (params.get('payment') || '').toLowerCase();
    const checkoutParam = (params.get('checkout') || '').toLowerCase();
    const checkoutOp = (params.get('op') || '').toLowerCase();
    const invoiceRef = params.get('ref') || params.get('invoiceReference') || '';
    const queryJobId = params.get('jobId') || '';
    const queryArtifactId = params.get('artifactId') || '';
    const pendingJobId = sessionStorage.getItem(PENDING_JOB_STORAGE_KEY) || '';
    const correlation = safeReadSessionJson(CHECKOUT_CORRELATION_KEY) || {};
    const storedInvoiceRef = safeReadSessionString(LAST_INVOICE_REF_KEY);
    const hasPaymentReturn =
      paymentStatus === 'success' ||
      checkoutParam === 'itemised_success' ||
      checkoutParam === 'success' ||
      Boolean(invoiceRef) ||
      Boolean(queryJobId) ||
      Boolean(queryArtifactId) ||
      Boolean(pendingJobId);

    const pdfUrl = params.get('pdfUrl');
    const rawTool = (params.get('tool') || '').toLowerCase();
    const rawMode = (params.get('mode') || '').toLowerCase();
    const mappedTab = QUERY_TOOL_TO_TAB[rawTool];

    if (hasPaymentReturn) {
      const resolvedJobId = queryJobId || correlation?.jobId || pendingJobId || null;
      const resolvedArtifactId = queryArtifactId || correlation?.artifactId || null;
      const resolvedRef =
        invoiceRef || correlation?.invoiceReference || storedInvoiceRef || null;

      if (resolvedJobId || resolvedArtifactId || resolvedRef || checkoutOp) {
        safeWriteSessionJson(CHECKOUT_CORRELATION_KEY, {
          ...correlation,
          jobId: resolvedJobId,
          artifactId: resolvedArtifactId,
          invoiceReference: resolvedRef,
          operation: correlation?.operation || checkoutOp || undefined,
          updatedAt: Date.now(),
        });
      }

      const syncRef = resolvedRef || resolvedJobId || resolvedArtifactId || '';
      pendingPaymentSyncRef.current = {
        syncRef,
        jobId: resolvedJobId,
        artifactId: resolvedArtifactId,
        invoiceReference: resolvedRef,
        sha256: correlation?.sha256 || '',
      };
      setActiveTab('downloads');
      const targetPath = TAB_TO_PATH.downloads || '/downloads';
      ['payment', 'checkout', 'op', 'ref', 'invoiceReference', 'jobId', 'artifactId'].forEach(
        (key) => params.delete(key)
      );
      const nextQuery = params.toString();
      window.history.replaceState(
        {},
        '',
        `${targetPath}${nextQuery ? `?${nextQuery}` : ''}`
      );
      setTimeout(scrollToWorkspace, 80);
      return;
    }

    if (mappedTab) {
      setActiveTab(mappedTab);
    }
    if (mappedTab === 'converter' || CONVERSION_MODES.has(rawMode)) {
      setConverterMode(resolveConverterMode(rawTool, rawMode, window.location.pathname));
    }

    if (!pdfUrl) {
      if (mappedTab) {
        setTimeout(scrollToWorkspace, 80);
      }
      return;
    }

    let cancelled = false;

    async function loadPdfFromQueryUrl(targetUrl) {
      setRemotePdfError('');
      try {
        const parsed = new URL(targetUrl);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new Error('Only HTTP and HTTPS PDF URLs are supported.');
        }

        setLoadingRemotePdf(true);

        let res;
        try {
          res = await fetch(parsed.toString());
        } catch {
          res = await fetch(
            `${API_BASE_URL}/api/proxy-pdf?url=${encodeURIComponent(parsed.toString())}`
          );
        }

        if (!res.ok) {
          throw new Error(`Could not fetch PDF (${res.status})`);
        }

        const blob = await res.blob();
        const rawName = decodeURIComponent(parsed.pathname.split('/').pop() || '').trim();
        const baseName = rawName || 'document.pdf';
        const safeName = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
        const file = new File([blob], safeName, { type: 'application/pdf' });

        if (!cancelled) {
          setSharedPdfFile(file);
          setOcrViewerPayload(null);
          window.history.replaceState({}, '', window.location.pathname);
          setTimeout(scrollToWorkspace, 100);
        }
      } catch (err) {
        console.error('Failed to load pdfUrl query parameter:', err);
        if (!cancelled) {
          setRemotePdfError(err?.message || 'Unable to load PDF from link.');
        }
      } finally {
        if (!cancelled) {
          setLoadingRemotePdf(false);
        }
      }
    }

    loadPdfFromQueryUrl(pdfUrl);

    return () => {
      cancelled = true;
    };
  }, [scrollToWorkspace]);

  // Link invoice -> job -> artifact and start post-payment webhook sync once auth token is hydrated
  useEffect(() => {
    if (!authToken || pendingPaymentSyncRef.current === null) return;
    const pending = pendingPaymentSyncRef.current;
    pendingPaymentSyncRef.current = null;

    const payload =
      typeof pending === 'string'
        ? {
            syncRef: pending,
            jobId: null,
            artifactId: null,
            invoiceReference: pending,
            sha256: '',
          }
        : pending;

    (async () => {
      try {
        const linked = await linkInvoiceToJobAndDownload({
          apiBase: API_BASE_URL,
          authToken,
          jobId: payload.jobId ?? null,
          artifactId: payload.artifactId ?? null,
          invoiceReference: payload.invoiceReference ?? null,
          sha256: payload.sha256 || '',
        });
        const syncRef =
          linked?.invoiceReference ||
          linked?.jobId ||
          linked?.artifactId ||
          payload.syncRef ||
          payload.invoiceReference ||
          payload.jobId ||
          payload.artifactId ||
          '';
        startPostPaymentSync(syncRef);
      } catch {
        startPostPaymentSync(
          payload.syncRef || payload.invoiceReference || payload.artifactId || ''
        );
      }
    })();
  }, [authToken, startPostPaymentSync]);

  useEffect(() => {
    const savedUser = localStorage.getItem('inkpdf_user');
    const savedToken = localStorage.getItem('inkpdf_token') || '';
    if (savedToken) {
      setAuthToken(savedToken);
    }
    if (savedUser) {
      try {
        setUser(JSON.parse(savedUser));
        checkProStatus();
      } catch (e) {
        localStorage.removeItem('inkpdf_user');
      }
    }
  }, [checkProStatus]);

  const handleLogout = () => {
    localStorage.removeItem('inkpdf_token');
    localStorage.removeItem('inkpdf_user');
    sessionStorage.removeItem(PENDING_JOB_STORAGE_KEY);
    sessionStorage.removeItem(CHECKOUT_CORRELATION_KEY);
    sessionStorage.removeItem(LAST_INVOICE_REF_KEY);
    setAuthToken('');
    setUser(null);
    setIsPro(false);
    setShowUpgradeModal(false);
    setOcrViewerPayload(null);
    setActiveTab('viewer');
    setQuota({ loading: false, envelopeUsed: 0, envelopeLimit: 1, itemisedPriceZar: 19.99 });
  };

  const handleQuotaExceeded = useCallback(() => {
    refreshQuota();
    setShowUpgradeModal(true);
  }, [refreshQuota]);

  const isLegalTab = activeTab === 'terms' || activeTab === 'privacy' || activeTab === 'refunds';
  const tier = isPro ? 'pro' : 'free';
  const envelopeQuota = {
    used: quota.envelopeUsed,
    limit: quota.envelopeLimit,
  };

  const carouselProgressPercent = Math.round(
    ((CAROUSEL_INTERVAL_SECONDS - carouselSecondsLeft) / CAROUSEL_INTERVAL_SECONDS) * 100
  );

  return (
    <div className="min-h-screen bg-[#fdfbf7] text-slate-900 flex flex-col justify-between px-4 py-6 sm:px-6 relative">
      <PrivacyModal />

      <UpgradeModal
        isOpen={showUpgradeModal}
        onClose={() => setShowUpgradeModal(false)}
        onGoToBilling={() => navigateTab('billing')}
        onRequireAuth={() => handleRequireAuth('billing')}
      />

      {isLegalTab ? (
        <div className="w-full max-w-4xl mx-auto">
          <LegalPage docType={activeTab} onBack={() => navigateTab('viewer')} />
        </div>
      ) : (
        <div className="w-full max-w-[1560px] mx-auto flex items-start justify-center gap-6">
          {/* Left Side Ad Placeholder (Hidden until live ads are enabled) */}
          {!isPro && SHOW_AD_PLACEHOLDERS && <SideAdSlot position="Left" />}

          {/* Main Centered Column */}
          <div className="w-full max-w-5xl min-w-0 space-y-6">
            {/* Header Bar */}
            <header className="flex flex-wrap justify-between items-center bg-white p-4 rounded-xl border border-slate-200 shadow-sm gap-4">
              <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
                <button
                  type="button"
                  onClick={() => navigateTab('viewer')}
                  className="flex items-center focus:outline-none"
                  title="InkPDF Home"
                >
                  <img
                    src="/logo.png"
                    alt="InkPDF"
                    className="h-9 w-auto object-contain"
                  />
                </button>
                <span className="text-xs px-2.5 py-0.5 bg-indigo-50 text-indigo-600 rounded-full border border-indigo-200 font-medium">
                  POPIA Compliant • ZAR
                </span>
                <nav className="flex items-center bg-slate-100 p-1 rounded-lg border border-slate-200 gap-1">
                  <div className="relative" ref={toolsMenuRef}>
                    <button
                      type="button"
                      aria-expanded={toolsMenuOpen}
                      aria-haspopup="menu"
                      onClick={() => setToolsMenuOpen((prev) => !prev)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-semibold transition whitespace-nowrap ${
                        TOOL_TABS.has(activeTab)
                          ? 'bg-white text-indigo-600 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <span>
                        {TOOL_TABS.has(activeTab) && activeTab !== 'viewer'
                          ? `Tools • ${TOOL_NAV_LABELS[activeTab]}`
                          : 'Tools'}
                      </span>
                      <ChevronDown className={`w-3.5 h-3.5 transition-transform ${toolsMenuOpen ? 'rotate-180' : ''}`} />
                    </button>

                    {toolsMenuOpen && (
                      <div
                        role="menu"
                        className="absolute left-0 mt-2 w-64 bg-white border border-slate-200 rounded-xl shadow-lg py-1.5 z-40"
                      >
                        {TOOL_CARDS.map(({ id, title, badge, badgeStyle, Icon }) => (
                          <button
                            key={id}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setToolsMenuOpen(false);
                              navigateTab(id);
                              setTimeout(scrollToWorkspace, 50);
                            }}
                            className={`w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-2 text-xs transition ${
                              activeTab === id
                                ? 'bg-indigo-50 text-indigo-700 font-semibold'
                                : 'text-slate-700 hover:bg-slate-50'
                            }`}
                          >
                            <span className="inline-flex items-center gap-2.5 font-medium">
                              <Icon className="w-4 h-4 text-indigo-600 shrink-0" />
                              <span>{title}</span>
                            </span>
                            <span className={`text-[10px] px-1.5 py-0.5 rounded-full border font-semibold ${badgeStyle}`}>
                              {badge}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setToolsMenuOpen(false);
                      navigateTab('downloads');
                    }}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition whitespace-nowrap ${
                      activeTab === 'downloads' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Downloads
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setToolsMenuOpen(false);
                      navigateTab('billing');
                    }}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition whitespace-nowrap ${
                      activeTab === 'billing' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Billing
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setToolsMenuOpen(false);
                      navigateTab('security');
                    }}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition whitespace-nowrap ${
                      activeTab === 'security' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Security
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setToolsMenuOpen(false);
                      navigateTab('settings');
                    }}
                    className={`px-3 py-1 rounded-md text-xs font-semibold transition whitespace-nowrap ${
                      activeTab === 'settings' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Settings
                  </button>
                </nav>
              </div>

              {/* Billing Status + User Controls */}
              <div className="flex items-center gap-3 flex-wrap">
                {user && (
                  quota.loading ? (
                    <span className="text-xs px-2.5 py-1 rounded-full bg-slate-100 text-slate-500 font-medium">
                      Checking plan...
                    </span>
                  ) : isPro ? (
                    <span className="text-xs px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
                      Pro • {envelopeQuota.used}/{envelopeQuota.limit} envelopes
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => navigateTab('billing')}
                      className="text-xs px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-300 hover:bg-amber-100 font-semibold transition"
                    >
                      R19.99 / download • Envelopes {envelopeQuota.used}/{envelopeQuota.limit}
                    </button>
                  )
                )}

                {user ? (
                  <>
                    <span className="text-sm text-slate-600 hidden md:inline">
                      Signed in as <strong className="text-indigo-600">{user.email}</strong>
                    </span>
                    <button
                      type="button"
                      onClick={handleLogout}
                      className="px-3 py-1.5 bg-red-50 border border-red-200 text-red-600 hover:bg-red-100 rounded-lg text-sm transition font-medium"
                    >
                      Sign Out
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => navigateTab(activeTab === 'auth' ? 'viewer' : 'auth')}
                    className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-sm transition font-semibold"
                  >
                    {activeTab === 'auth' ? 'Back to Tools' : 'Log In'}
                  </button>
                )}
              </div>
            </header>

            {/* Post-Payment Webhook Sync Banner */}
            {downloadBanner && activeTab !== 'downloads' && (
              <div
                role="status"
                className="p-3.5 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-900 text-xs font-medium flex items-center justify-between gap-3"
              >
                <span>{downloadBanner.text}</span>
                <button
                  type="button"
                  onClick={() => navigateTab('downloads')}
                  className="underline font-semibold shrink-0"
                >
                  Open Downloads
                </button>
              </div>
            )}

            {/* Remote PDF Status Banner (when launched with ?pdfUrl=...) */}
            {(loadingRemotePdf || remotePdfError) && (
              <div
                className={`p-3.5 rounded-xl border text-xs font-medium flex items-center justify-between gap-3 ${
                  remotePdfError
                    ? 'bg-rose-50 border-rose-200 text-rose-700'
                    : 'bg-indigo-50 border-indigo-200 text-indigo-700'
                }`}
              >
                <span>
                  {loadingRemotePdf
                    ? 'Loading PDF link from browser extension...'
                    : `Could not open linked PDF: ${remotePdfError}`}
                </span>
                {remotePdfError && (
                  <button
                    type="button"
                    onClick={() => setRemotePdfError('')}
                    className="underline font-semibold"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            )}

            {/* Enhanced Landing View on Primary View */}
            {activeTab === 'viewer' && !signToken && !flipbookSlug && (
              <section className="space-y-6">
                <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-sm space-y-8">
                  {/* Hero */}
                  <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
                    <div className="space-y-3 max-w-2xl">
                      <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-indigo-50 border border-indigo-200 text-indigo-700 text-xs font-semibold">
                        <ShieldCheck className="w-4 h-4" />
                        <span>POPIA-Aligned • ECT Act s 13(3) Envelopes • ZAR Billing</span>
                      </div>
                      <h1 className="text-2xl sm:text-4xl font-bold tracking-tight text-slate-900">
                        Local WASM PDF tools &amp;{' '}
                        <span className="text-indigo-600">ECT Act multi-signer envelopes.</span>
                      </h1>
                      <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
                        Keep everyday PDF edits private in your browser with{' '}
                        <strong className="text-slate-800">zero file uploads</strong>, pay{' '}
                        <strong className="text-amber-700">R19.99 per itemised download</strong> on PDF tools,
                        or upgrade to Pro for{' '}
                        <strong className="text-indigo-600">R150.00/month</strong>.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-3 shrink-0">
                      <button
                        type="button"
                        onClick={scrollToWorkspace}
                        className="inline-flex items-center gap-2 px-5 py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl text-sm shadow-md shadow-indigo-600/20 transition"
                      >
                        <span>Open PDF Workspace</span>
                        <ArrowRight className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          navigateTab('signer');
                          setTimeout(scrollToWorkspace, 50);
                        }}
                        className="inline-flex items-center gap-2 px-4 py-3 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-semibold rounded-xl text-sm transition"
                      >
                        <FileSignature className="w-4 h-4" />
                        <span>Send Envelope</span>
                      </button>
                    </div>
                  </div>

                  {/* Highlighted Carousel: Value Propositions & Pricing */}
                  <div
                    id="highlights-carousel"
                    onMouseEnter={() => setCarouselHoverPaused(true)}
                    onMouseLeave={() => setCarouselHoverPaused(false)}
                    onFocusCapture={() => setCarouselHoverPaused(true)}
                    onBlurCapture={() => setCarouselHoverPaused(false)}
                    className="pt-6 border-t border-slate-100 space-y-4 scroll-mt-20"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div
                        className="flex flex-wrap items-center justify-center gap-2"
                        role="tablist"
                        aria-label="InkPDF highlights carousel"
                      >
                        {HIGHLIGHT_CAROUSEL_SLIDES.map((tab) => {
                          const isActive = activeSlideId === tab.id;
                          return (
                            <a
                              key={tab.id}
                              href={`#${tab.id}`}
                              aria-selected={isActive}
                              onClick={(e) => handleCarouselIndicatorClick(e, tab.id)}
                              className={`inline-flex items-center px-3 py-1.5 rounded-full text-xs font-semibold border transition ${
                                isActive
                                  ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                                  : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-300'
                              }`}
                            >
                              {tab.label}
                            </a>
                          );
                        })}
                      </div>

                      <div className="flex items-center gap-2 text-[11px] font-medium text-slate-500">
                        <span>
                          {carouselPaused
                            ? 'Auto-rotate paused'
                            : carouselHoverPaused
                              ? `Paused on hover (${carouselSecondsLeft}s)`
                              : `Next slide in ${carouselSecondsLeft}s`}
                        </span>
                        <button
                          type="button"
                          onClick={() => setCarouselPaused((prev) => !prev)}
                          className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-semibold transition"
                        >
                          {carouselPaused ? 'Resume' : 'Pause'}
                        </button>
                      </div>
                    </div>

                    <div className="h-1 w-full bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-indigo-600 transition-all duration-500"
                        style={{ width: `${carouselProgressPercent}%` }}
                      />
                    </div>

                    <div
                      ref={carouselTrackRef}
                      className="flex gap-4 overflow-x-auto snap-x snap-mandatory scroll-smooth pb-2"
                      style={{ scrollbarWidth: 'thin' }}
                    >
                      {/* Slide 1: Local WASM Pillar */}
                      <div
                        id="slide-wasm"
                        className="snap-center shrink-0 w-full md:w-[82%] p-5 rounded-xl bg-emerald-50/40 border border-emerald-200 space-y-3 scroll-mt-24"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="inline-flex items-center gap-2 text-emerald-800 font-bold text-sm">
                            <Lock className="w-4 h-4 text-emerald-600" />
                            <span>POPIA-Safe Local WASM Tools</span>
                          </div>
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-white text-emerald-700 border border-emerald-200 font-semibold">
                            Zero File Upload
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 leading-relaxed">
                          View, sign, merge, split, compress, convert, and OCR PDFs directly inside your browser
                          using WebAssembly. Document bytes never leave your device for local tools.
                        </p>
                        <ul className="space-y-1.5 text-xs text-slate-700">
                          <li className="flex items-center gap-2">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            <span>Client-side processing with instant downloads</span>
                          </li>
                          <li className="flex items-center gap-2">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                            <span>No server-side PDF copy retained for local tools</span>
                          </li>
                        </ul>
                      </div>

                      {/* Slide 2: ECT Act Multi-Signer Pillar */}
                      <div
                        id="slide-ect"
                        className="snap-center shrink-0 w-full md:w-[82%] p-5 rounded-xl bg-indigo-50/50 border border-indigo-200 space-y-3 scroll-mt-24"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="inline-flex items-center gap-2 text-indigo-900 font-bold text-sm">
                            <FileSignature className="w-4 h-4 text-indigo-600" />
                            <span>ECT Act Multi-Signer Envelopes</span>
                          </div>
                          <span className="text-[11px] px-2 py-0.5 rounded-full bg-indigo-600 text-white font-semibold">
                            Quota • 1/50 mo
                          </span>
                        </div>
                        <p className="text-xs text-slate-600 leading-relaxed">
                          Route contracts to multiple signatories via cloud-secured envelopes with WhatsApp &amp;
                          email dispatch, excluded from R19.99 per-download billing.
                        </p>
                        <ul className="space-y-1.5 text-xs text-slate-700">
                          <li className="flex items-center gap-2">
                            <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                            <span><strong>Free: 1 envelope/mo</strong> • <strong>Pro: 50 envelopes/mo</strong></span>
                          </li>
                          <li className="flex items-center gap-2">
                            <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                            <span>SHA-256 document digests &amp; SAST (UTC+2) timestamps</span>
                          </li>
                          <li className="flex items-center gap-2">
                            <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                            <span>IP &amp; country audit trail for ECT Act s 13(3) integrity</span>
                          </li>
                        </ul>
                      </div>

                      {/* Slide 3: Itemised Pay-As-You-Go */}
                      <div
                        id="slide-payg"
                        className="snap-center shrink-0 w-full md:w-[82%] p-5 rounded-xl bg-[#fdfbf7] border border-slate-200 flex flex-col justify-between gap-4 scroll-mt-24"
                      >
                        <div className="space-y-3">
                          <div className="flex items-baseline justify-between">
                            <h2 className="font-bold text-base text-slate-900">Itemised Pay-As-You-Go</h2>
                            <span className="text-lg font-bold text-slate-900">
                              R19.99 <span className="text-xs font-normal text-slate-500">/ download</span>
                            </span>
                          </div>
                          <p className="text-xs text-slate-600">
                            No free daily ops allowance; pay per non-envelope PDF tool download with VAT receipt.
                          </p>
                          <ul className="space-y-1.5 text-xs text-slate-700">
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span><strong>R19.99 ZAR</strong> per download on Sign, Merge, Split, Compress &amp; Convert</span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span><strong>1 envelope/month</strong> quota included (no per-download fee)</span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                              <span>100% local WASM processing (zero file upload)</span>
                            </li>
                          </ul>
                        </div>
                        <button
                          type="button"
                          onClick={scrollToWorkspace}
                          className="w-full py-2.5 px-4 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 font-semibold rounded-lg text-xs transition"
                        >
                          Open Tools
                        </button>
                      </div>

                      {/* Slide 4: InkPDF Pro */}
                      <div
                        id="slide-pro"
                        className="snap-center shrink-0 w-full md:w-[82%] p-5 rounded-xl bg-white border-2 border-indigo-500 shadow-sm flex flex-col justify-between gap-4 scroll-mt-24"
                      >
                        <div className="space-y-3">
                          <div className="flex items-baseline justify-between">
                            <div className="flex items-center gap-2">
                              <h2 className="font-bold text-base text-indigo-900">InkPDF Pro</h2>
                              <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200 font-semibold">
                                Best for Business
                              </span>
                            </div>
                            <span className="text-lg font-bold text-indigo-600">
                              R150.00 <span className="text-xs font-normal text-slate-500">ZAR/mo</span>
                            </span>
                          </div>
                          <p className="text-xs text-slate-600">
                            Unlimited local power tools plus cloud-routed ECT Act multi-signer workflows.
                          </p>
                          <ul className="space-y-1.5 text-xs text-slate-700">
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                              <span><strong>Unlimited</strong> PDF tool downloads (no R19.99 per-download charge)</span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                              <span>Full access: <strong>Merge, Split &amp; Extract, Compress</strong></span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                              <span><strong>50 ECT Act Multi-Signer Envelopes/month</strong> with WhatsApp dispatch</span>
                            </li>
                            <li className="flex items-center gap-2">
                              <CheckCircle2 className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                              <span>Ad-free workspace • VAT-compliant ZAR receipts • Cancel anytime</span>
                            </li>
                          </ul>
                        </div>
                        {!isPro && (
                          <button
                            type="button"
                            onClick={() => navigateTab('billing')}
                            className="w-full py-2.5 px-4 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-lg text-xs transition shadow-sm inline-flex items-center justify-center gap-1.5"
                          >
                            <Sparkles className="w-3.5 h-3.5" />
                            <span>Upgrade to Pro — R150/mo</span>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* ECT Act Section 13(3) vs SAAA-Accredited AES Guidance */}
                  <div className="p-5 rounded-xl bg-amber-50/40 border border-amber-200 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="inline-flex items-center gap-2 text-slate-900 font-bold text-sm">
                        <Scale className="w-4 h-4 text-amber-600" />
                        <span>When is InkPDF&apos;s ECT Act s 13(3) signature valid vs. an SAAA-accredited AES?</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => navigateTab('security')}
                        className="text-xs font-semibold text-indigo-600 hover:underline"
                      >
                        Read full compliance guide
                      </button>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs leading-relaxed">
                      <div className="p-3.5 rounded-lg bg-white border border-emerald-200 space-y-1.5">
                        <div className="font-bold text-emerald-800 flex items-center gap-1.5">
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>Valid with InkPDF (ECT Act s 13(3))</span>
                        </div>
                        <p className="text-slate-600">
                          Everyday business agreements where parties agree to sign electronically:
                          <strong> commercial contracts, SLAs, NDAs, vendor agreements, quotes, purchase orders,
                          employment contracts, and standard residential/commercial leases</strong>.
                        </p>
                      </div>
                      <div className="p-3.5 rounded-lg bg-white border border-amber-200 space-y-1.5">
                        <div className="font-bold text-amber-900 flex items-center gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          <span>Requires SAAA-Accredited AES (Not InkPDF)</span>
                        </div>
                        <p className="text-slate-600">
                          Documents where South African law specifically mandates an Advanced Electronic
                          Signature (or wet-ink): <strong>immovable property sales (Alienation of Land Act),
                          wills &amp; codicils, long-term leases (&gt;20 years), suretyships, and certain
                          statutory oaths/affidavits</strong>.
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Verifiable Compliance & Company Trust Strip */}
                  <div className="p-5 rounded-xl bg-slate-50 border border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2 text-xs font-bold text-slate-900">
                        <Building2 className="w-4 h-4 text-indigo-600" />
                        <span>Operated by Seabe Digital (Pty) Ltd</span>
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-600">
                          Reg: 2026/065440/07
                        </span>
                      </div>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        South African legal entity •{' '}
                        <strong className="text-slate-700">POPIA</strong> &amp;{' '}
                        <strong className="text-slate-700">ECT Act s 13(3)</strong> aligned • Support:{' '}
                        <a href="mailto:privacy@inkpdf.co" className="text-indigo-600 hover:underline font-medium">
                          privacy@inkpdf.co
                        </a>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => navigateTab('security')}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg text-xs font-semibold transition"
                      >
                        <Scale className="w-3.5 h-3.5" />
                        <span>Security &amp; Compliance</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => navigateTab('privacy')}
                        className="px-3.5 py-2 bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 rounded-lg text-xs font-semibold transition"
                      >
                        POPIA Notice
                      </button>
                    </div>
                  </div>

                  {/* Tool Cards Grid */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 pt-6 border-t border-slate-100">
                    {TOOL_CARDS.map(({ id, title, badge, badgeStyle, description, Icon }) => {
                      const isSelected = activeTab === id;
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => {
                            navigateTab(id);
                            setTimeout(scrollToWorkspace, 50);
                          }}
                          className={`text-left p-4 rounded-xl border transition flex flex-col justify-between gap-3 group ${
                            isSelected
                              ? 'bg-indigo-50/50 border-indigo-300 shadow-sm'
                              : 'bg-[#fdfbf7] border-slate-200 hover:border-indigo-300 hover:bg-white'
                          }`}
                        >
                          <div className="space-y-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <div className="p-2 rounded-lg bg-white border border-slate-200 text-indigo-600 group-hover:bg-indigo-600 group-hover:text-white transition">
                                <Icon className="w-4 h-4" />
                              </div>
                              <span className={`text-[11px] px-2 py-0.5 rounded-full border font-semibold ${badgeStyle}`}>
                                {badge}
                              </span>
                            </div>
                            <div className="font-bold text-sm text-slate-900">{title}</div>
                            <p className="text-xs text-slate-600 leading-relaxed">{description}</p>
                          </div>
                          <span className="text-xs font-semibold text-indigo-600 inline-flex items-center gap-1">
                            Use tool <ArrowRight className="w-3.5 h-3.5" />
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
            )}

            {/* Top Ad Banner - Hidden until live ads are enabled */}
            {!isPro && SHOW_AD_PLACEHOLDERS && <AdBanner width="728" height="90" />}

            {/* Active Workspace */}
            <div id="pdf-workspace" className="w-full">
              {activeTab === 'auth' && (
                <AuthForm
                  onLoginSuccess={(userData) => {
                    setUser(userData);
                    setAuthToken(localStorage.getItem('inkpdf_token') || '');
                    checkProStatus();
                    const next = pendingTabRef.current || 'viewer';
                    pendingTabRef.current = 'viewer';
                    navigateTab(next);
                  }}
                />
              )}
              {activeTab === 'downloads' && (
                <DownloadsManagerPage
                  token={authToken}
                  history={downloadHistory}
                  banner={downloadBanner}
                  busyJobId={busyJobId}
                  onRefresh={refreshDownloadHistory}
                  onRetrigger={retriggerDownload}
                  onSaveArtifact={handleSaveArtifact}
                  onRequireAuth={() => handleRequireAuth('downloads')}
                />
              )}
              {activeTab === 'viewer' && (
                <PdfViewer
                  user={user}
                  isPro={isPro}
                  tier={tier}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  ocrPages={ocrViewerPayload?.pages || []}
                  ocrFullText={ocrViewerPayload?.fullText || ''}
                  onRequireAuth={() => handleRequireAuth('viewer')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                />
              )}
              {activeTab === 'merger' && (
                <PdfMerger
                  user={user}
                  tier={tier}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  onRequireAuth={() => handleRequireAuth('merger')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                />
              )}
              {activeTab === 'signer' && (
                <PdfSigner
                  user={user}
                  isPro={isPro}
                  tier={tier}
                  authToken={authToken}
                  envelopeQuota={envelopeQuota}
                  signingToken={signToken}
                  initialFile={sharedPdfFile}
                  onRequireAuth={() => handleRequireAuth('signer')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                />
              )}
              {activeTab === 'splitter' && (
                <PdfSplitter
                  user={user}
                  tier={tier}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  onRequireAuth={() => handleRequireAuth('splitter')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                />
              )}
              {activeTab === 'compressor' && (
                <PdfCompressor
                  user={user}
                  isPro={isPro}
                  tier={tier}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  onRequireAuth={() => handleRequireAuth('compressor')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                />
              )}
              {activeTab === 'converter' && (
                <PdfConverter
                  user={user}
                  isPro={isPro}
                  tier={tier}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  initialMode={converterMode}
                  onRequireAuth={() => handleRequireAuth('converter')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                />
              )}
              {activeTab === 'ocr' && (
                <PdfOcr
                  user={user}
                  isPro={isPro}
                  tier={tier}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  onRequireAuth={() => handleRequireAuth('ocr')}
                  onOperationComplete={() => {
                    refreshQuota();
                    refreshDownloadHistory();
                  }}
                  onQuotaExceeded={handleQuotaExceeded}
                  onOpenProCheckout={() => navigateTab('billing')}
                  onOpenDownloads={() => navigateTab('downloads')}
                  onOpenInViewer={handleOpenOcrInViewer}
                />
              )}
              {activeTab === 'flipbook' && flipbookSlug && (
                <FlipbookReader
                  slug={flipbookSlug}
                  onBackToStudio={() => navigateTab('flipbook')}
                />
              )}
              {activeTab === 'flipbook' && !flipbookSlug && (
                <FlipbookStudio
                  user={user}
                  isPro={isPro}
                  authToken={authToken}
                  initialFile={sharedPdfFile}
                  onRequireAuth={() => handleRequireAuth('flipbook')}
                />
              )}
              {activeTab === 'billing' && (
                <BillingPortal
                  user={user}
                  onRequireAuth={() => handleRequireAuth('billing')}
                  onPaymentReturn={(ref) => startPostPaymentSync(ref)}
                  onOpenDownloads={() => navigateTab('downloads')}
                  onSubscriptionUpdated={() => {
                    checkProStatus();
                    refreshDownloadHistory();
                  }}
                />
              )}
              {activeTab === 'security' && (
                <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-sm space-y-6">
                  <div className="flex flex-wrap items-start justify-between gap-4 pb-5 border-b border-slate-100">
                    <div className="space-y-2 max-w-2xl">
                      <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-semibold">
                        <ShieldCheck className="w-4 h-4" />
                        <span>Security, POPIA &amp; ECT Act Compliance</span>
                      </div>
                      <h2 className="text-xl sm:text-2xl font-bold text-slate-900">
                        Built for sensitive South African business documents.
                      </h2>
                      <p className="text-sm text-slate-600 leading-relaxed">
                        InkPDF separates zero-upload client-side PDF processing from cloud-routed multi-signer
                        envelopes, so teams know exactly how and where documents are handled.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => navigateTab('viewer')}
                      className="px-3.5 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 rounded-lg text-xs font-semibold transition"
                    >
                      Back to Workspace
                    </button>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="p-5 rounded-xl bg-emerald-50/40 border border-emerald-200 space-y-2">
                      <h3 className="text-sm font-bold text-emerald-900 flex items-center gap-2">
                        <Lock className="w-4 h-4 text-emerald-600" />
                        <span>Local WASM Processing (Zero Upload)</span>
                      </h3>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        Supported local PDF tools process document bytes directly in your browser using WebAssembly.
                        Files are not uploaded to InkPDF servers for inspection or retained server-side.
                      </p>
                    </div>

                    <div className="p-5 rounded-xl bg-indigo-50/50 border border-indigo-200 space-y-2">
                      <h3 className="text-sm font-bold text-indigo-900 flex items-center gap-2">
                        <FileSignature className="w-4 h-4 text-indigo-600" />
                        <span>ECT Act s 13(3) Multi-Signer Audit Trails</span>
                      </h3>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        Multi-signer envelopes store source and finalized PDFs in Cloudflare R2, metadata in Neon
                        Postgres, and capture SHA-256 digests, SAST (UTC+2) timestamps, IP addresses, and country codes.
                      </p>
                    </div>

                    <div className="p-5 rounded-xl bg-[#fdfbf7] border border-slate-200 space-y-2">
                      <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                        <Building2 className="w-4 h-4 text-indigo-600" />
                        <span>Verifiable South African Operator</span>
                      </h3>
                      <ul className="text-xs text-slate-600 space-y-1 leading-relaxed">
                        <li><strong>Legal Name:</strong> Seabe Digital (Pty) Ltd</li>
                        <li><strong>Registration No:</strong> 2026/065440/07 (South Africa)</li>
                        <li><strong>Address:</strong> 3 Le Saint Geran, Scrooby Street, Roodepoort, Johannesburg, 1724</li>
                        <li><strong>Contacts:</strong> support@inkpdf.co • billing@inkpdf.co • privacy@inkpdf.co</li>
                      </ul>
                    </div>

                    <div className="p-5 rounded-xl bg-[#fdfbf7] border border-slate-200 space-y-2">
                      <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                        <Scale className="w-4 h-4 text-indigo-600" />
                        <span>POPIA &amp; Information Regulator</span>
                      </h3>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        Data-subject access, correction, and deletion requests (POPIA s 24) are handled at{' '}
                        <a href="mailto:privacy@inkpdf.co" className="text-indigo-600 hover:underline font-medium">
                          privacy@inkpdf.co
                        </a>
                        . Complaints may also be lodged with the{' '}
                        <a
                          href="https://inforegulator.org.za"
                          target="_blank"
                          rel="noreferrer"
                          className="text-indigo-600 hover:underline font-medium"
                        >
                          Information Regulator of South Africa
                        </a>
                        .
                      </p>
                    </div>
                  </div>

                  <div className="p-5 rounded-xl bg-amber-50/40 border border-amber-200 space-y-2">
                    <h3 className="text-sm font-bold text-amber-900 flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 text-amber-600" />
                      <span>Scope Note: Ordinary Electronic Signatures vs. SAAA-Accredited AES</span>
                    </h3>
                    <p className="text-xs text-slate-700 leading-relaxed">
                      InkPDF Pro provides <strong>50 ECT Act s 13(3) multi-signer envelopes/month</strong> with
                      cryptographic SHA-256 hashes, SAST (UTC+2) timestamps, and IP/country audit trails—suitable
                      for commercial contracts, leases, NDAs, vendor agreements, and internal approvals. InkPDF is
                      <strong> not</strong> a South African Accreditation Authority (SAAA) Accredited Certification
                      Provider and does not issue Advanced Electronic Signatures (AES). For deeds, wills, suretyships,
                      or sale-of-land agreements where statute requires an AES or wet-ink signature, please use an
                      SAAA-accredited provider or physical signing.
                    </p>
                  </div>

                  <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => navigateTab('terms')}
                      className="px-4 py-2 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-700 transition"
                    >
                      Terms of Service
                    </button>
                    <button
                      type="button"
                      onClick={() => navigateTab('privacy')}
                      className="px-4 py-2 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-700 transition"
                    >
                      Privacy Policy &amp; POPIA Notice
                    </button>
                    <button
                      type="button"
                      onClick={() => navigateTab('refunds')}
                      className="px-4 py-2 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg text-xs font-semibold text-slate-700 transition"
                    >
                      Refund &amp; Billing Policy
                    </button>
                  </div>
                </div>
              )}
              {activeTab === 'settings' && (
                <AccountSettings
                  user={user}
                  onRequireAuth={() => handleRequireAuth('settings')}
                  onAccountDeleted={handleLogout}
                />
              )}
            </div>

            <Footer
              onNavigate={(docType) => {
                navigateTab(docType);
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
            />
          </div>

          {/* Right Side Ad Placeholder (Hidden until live ads are enabled) */}
          {!isPro && SHOW_AD_PLACEHOLDERS && <SideAdSlot position="Right" />}
        </div>
      )}
    </div>
  );
}