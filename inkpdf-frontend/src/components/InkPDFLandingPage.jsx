import React, { useState } from 'react';
import {
  FileText,
  ShieldCheck,
  Lock,
  CheckCircle2,
  ArrowRight,
  Layers,
  Cloud,
  Cpu,
  Clock,
  Fingerprint,
  Mail,
  Receipt,
  Menu,
  X,
  Eye,
  Building2,
  Globe,
  Sparkles,
  Check,
  AlertCircle,
} from 'lucide-react';

/**
 * Sample ECT Act s 13(3) Completion Certificate preview modal.
 * Lets prospective Pro users inspect the exact integrity metadata
 * generated for finalized multi-signer envelopes before signing up.
 */
function CertificatePreviewModal({ isOpen, onClose }) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cert-modal-title"
      onClick={onClose}
    >
      <div
        className="bg-[#fdfbf7] border border-slate-200 rounded-2xl shadow-2xl max-w-2xl w-full p-6 text-slate-900 space-y-5 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-4 pb-4 border-b border-slate-200">
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-indigo-50 border border-indigo-200 rounded-xl text-indigo-600">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 id="cert-modal-title" className="text-lg font-bold text-indigo-950">
                Sample ECT Act s 13(3) Completion Certificate
              </h3>
              <p className="text-xs text-slate-500">
                Automatically appended as the integrity certificate page on every finalized Pro envelope
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
            aria-label="Close certificate preview"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4 font-mono text-xs text-slate-700 shadow-inner">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
            <span className="font-sans text-sm font-bold text-indigo-950">
              InkPDF Completion &amp; Integrity Certificate (ECT Act s 13(3))
            </span>
            <span className="font-sans inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
              <CheckCircle2 className="w-3 h-3" />
              Verified
            </span>
          </div>

          <div className="space-y-1.5 leading-relaxed break-all">
            <p><span className="text-slate-400 font-semibold">Envelope ID:</span> 2446a57e-8285-4ede-a525-0d0265f6c037</p>
            <p><span className="text-slate-400 font-semibold">Title:</span> Commercial Service Agreement — Final</p>
            <p><span className="text-slate-400 font-semibold">Completed At:</span> 2026/12/24, 19:39:07 SAST (UTC+2)</p>
            <p><span className="text-slate-400 font-semibold">Original Document SHA-256:</span> 5c6e9fbe54b125850501881ba41a7153ef061a6ff57aabcebad75f2dadab34af</p>
            <p><span className="text-slate-400 font-semibold">Source PDF Attached:</span> Yes (envelopes/.../source.pdf)</p>
            <p><span className="text-slate-400 font-semibold">Audit Manifest SHA-256:</span> 9583808a2466034aa727d3a4bc47777268f00b07315a2bf6de52f67ee3a9854d</p>
          </div>

          <div className="pt-3 border-t border-slate-100 space-y-2.5">
            <p className="font-sans text-xs font-bold text-indigo-900">Signatories &amp; Audit Trail</p>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-100 space-y-1">
              <p className="text-slate-800">1. Signatory One &lt;director@example.co.za&gt; — signed @ 2026/12/24, 19:38:23 SAST (UTC+2)</p>
              <p className="text-slate-500 pl-3">IP: 105.225.49.198 | Country: ZA</p>
            </div>
            <div className="p-3 bg-slate-50 rounded-lg border border-slate-100 space-y-1">
              <p className="text-slate-800">2. Signatory Two &lt;finance@example.co.za&gt; — signed @ 2026/12/24, 19:39:02 SAST (UTC+2)</p>
              <p className="text-slate-500 pl-3">IP: 105.225.49.198 | Country: ZA</p>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
          <p className="text-xs text-slate-500">
            Stored securely via Cloudflare R2 &amp; Neon Postgres for verifiable audit history.
          </p>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-semibold rounded-lg transition shadow-sm"
          >
            Close Preview
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Main InkPDF enhanced landing page component.
 * Highlights both POPIA-Safe Local WASM PDF Tools and ECT Act Multi-Signer Envelopes
 * above the fold, with transparent R0 Free vs. R150/mo Pro ZAR pricing.
 */
export default function App({
  onSignIn = () => {},
  onStartFree = () => {},
  onUpgradePro = () => {},
  onNavigateLegal = () => {},
}) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [certModalOpen, setCertModalOpen] = useState(false);

  const navLinks = [
    { label: 'Features', href: '#features' },
    { label: 'How It Works', href: '#modes' },
    { label: 'Pricing', href: '#pricing' },
    { label: 'Security & POPIA', href: '#compliance' },
  ];

  const handleSmoothScroll = (e, href) => {
    if (!href.startsWith('#')) return;
    e.preventDefault();
    const target = document.querySelector(href);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setMobileMenuOpen(false);
  };

  return (
    <div className="min-h-screen w-full bg-[#fdfbf7] text-slate-900 font-sans antialiased selection:bg-indigo-100 selection:text-indigo-900">
      {/* Top Navigation Bar */}
      <header className="sticky top-0 z-40 w-full bg-[#fdfbf7]/90 backdrop-blur-md border-b border-slate-200/80">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4">
          {/* Brand Logo */}
          <a
            href="#top"
            onClick={(e) => handleSmoothScroll(e, '#top')}
            className="flex items-center gap-2.5 group focus:outline-none"
          >
            <div className="w-9 h-9 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-md shadow-indigo-600/20 group-hover:bg-indigo-700 transition">
              <FileText className="w-5 h-5" />
            </div>
            <div className="flex flex-col leading-none">
              <span className="text-lg font-extrabold tracking-tight text-indigo-950">InkPDF</span>
              <span className="text-[10px] font-medium text-slate-500 tracking-wide">inkpdf.co</span>
            </div>
          </a>

          {/* Desktop Navigation Links */}
          <nav className="hidden md:flex items-center gap-7" aria-label="Primary navigation">
            {navLinks.map((link) => (
              <a
                key={link.href}
                href={link.href}
                onClick={(e) => handleSmoothScroll(e, link.href)}
                className="text-sm font-medium text-slate-600 hover:text-indigo-700 transition"
              >
                {link.label}
              </a>
            ))}
          </nav>

          {/* Desktop Auth CTAs */}
          <div className="hidden md:flex items-center gap-3">
            <button
              type="button"
              onClick={onSignIn}
              className="px-4 py-2 text-sm font-semibold text-slate-700 hover:text-indigo-900 hover:bg-slate-100 rounded-lg transition"
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={onStartFree}
              className="px-4 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-sm shadow-indigo-600/25 transition"
            >
              Start Free
            </button>
          </div>

          {/* Mobile Menu Toggle */}
          <button
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            className="md:hidden p-2 rounded-lg text-slate-600 hover:bg-slate-100 transition"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
          </button>
        </div>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div className="md:hidden border-t border-slate-200 bg-white px-4 py-4 space-y-3 shadow-lg">
            <div className="flex flex-col space-y-1">
              {navLinks.map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  onClick={(e) => handleSmoothScroll(e, link.href)}
                  className="px-3 py-2.5 rounded-lg text-sm font-medium text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 transition"
                >
                  {link.label}
                </a>
              ))}
            </div>
            <div className="pt-3 border-t border-slate-100 flex flex-col gap-2">
              <button
                type="button"
                onClick={onSignIn}
                className="w-full py-2.5 text-sm font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition"
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={onStartFree}
                className="w-full py-2.5 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition"
              >
                Start Free — 3 Ops / 24h
              </button>
            </div>
          </div>
        )}
      </header>

      {/* Main Content */}
      <main id="top">
        {/* Hero Section (Above the Fold) */}
        <section id="features" className="relative pt-10 pb-16 sm:pt-14 sm:pb-20 lg:pt-16 lg:pb-24 overflow-hidden">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            {/* Hero Headline & Subheadline */}
            <div className="max-w-3xl mx-auto text-center space-y-5">
              <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-semibold shadow-sm">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
                <span>Built for South Africa • POPIA Compliant • ZAR Billing</span>
              </div>

              <h1 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold tracking-tight text-indigo-950 leading-[1.12]">
                POPIA-Safe Local PDF Tools &amp;{' '}
                <span className="text-indigo-600">ECT Act Multi-Signer Envelopes</span>
              </h1>

              <p className="text-base sm:text-lg text-slate-600 leading-relaxed max-w-2xl mx-auto">
                Everyday PDF edits run 100% locally in your browser via WebAssembly (zero upload).
                When you need commercial sign-off, switch to cloud-routed multi-signer workflows with
                tamper-evident <strong className="text-slate-800">ECT Act s 13(3)</strong> completion certificates.
              </p>

              {/* Hero CTAs */}
              <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={onStartFree}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm shadow-lg shadow-indigo-600/25 transition"
                >
                  <span>Start Free — 3 Ops / 24h</span>
                  <ArrowRight className="w-4 h-4" />
                </button>
                <a
                  href="#pricing"
                  onClick={(e) => handleSmoothScroll(e, '#pricing')}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-xl bg-white hover:bg-slate-50 text-indigo-950 border border-slate-300 font-semibold text-sm shadow-sm transition"
                >
                  <span>See R150/mo Pro Plan</span>
                </a>
              </div>
            </div>

            {/* Two Side-by-Side Core Value Proposition Cards (Above the Fold) */}
            <div className="mt-12 grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
              {/* Card A: Local WASM Tools */}
              <div className="bg-white rounded-2xl border border-slate-200 p-6 sm:p-8 shadow-sm hover:shadow-md hover:border-slate-300 transition flex flex-col justify-between gap-6">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center justify-center w-11 h-11 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700">
                      <Cpu className="w-5 h-5" />
                    </div>
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                      <Lock className="w-3 h-3" />
                      Free Tier • Zero Upload
                    </span>
                  </div>

                  <div>
                    <h2 className="text-xl font-bold text-indigo-950">
                      POPIA-Safe Local WASM PDF Tools
                    </h2>
                    <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
                      View, merge, split, compress, reorder, and quick-sign PDFs directly on your
                      device using WebAssembly. Private document bytes never leave your browser.
                    </p>
                  </div>

                  <ul className="space-y-2.5 text-sm text-slate-700 pt-1">
                    {[
                      'Files stay strictly on your device — zero server upload',
                      'Merge, split, compress, reorder pages & quick-sign',
                      'Free forever up to 3 PDF operations per rolling 24 hours',
                      'No credit card required to get started',
                    ].map((item) => (
                      <li key={item} className="flex items-start gap-2.5">
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <span className="text-xs font-medium text-slate-500">
                    Best for personal &amp; single-party PDF edits
                  </span>
                  <button
                    type="button"
                    onClick={onStartFree}
                    className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700 hover:text-emerald-800 transition"
                  >
                    <span>Use Free Tools</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {/* Card B: ECT Act Multi-Signer Envelopes */}
              <div className="bg-white rounded-2xl border-2 border-indigo-600 p-6 sm:p-8 shadow-lg shadow-indigo-950/5 hover:shadow-xl transition flex flex-col justify-between gap-6 relative">
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center justify-center w-11 h-11 rounded-xl bg-indigo-50 border border-indigo-200 text-indigo-600">
                      <Fingerprint className="w-5 h-5" />
                    </div>
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                      <Sparkles className="w-3 h-3" />
                      Pro Tier • R150.00/mo ZAR
                    </span>
                  </div>

                  <div>
                    <h2 className="text-xl font-bold text-indigo-950">
                      ECT Act Multi-Signer Envelopes
                    </h2>
                    <p className="mt-1.5 text-sm text-slate-600 leading-relaxed">
                      Cloud-routed multi-party signing built on Cloudflare R2 and Neon Postgres, with
                      sequential routing, automated email broadcasts, and verifiable audit trails.
                    </p>
                  </div>

                  <ul className="space-y-2.5 text-sm text-slate-700 pt-1">
                    {[
                      'Sequential signer routing & automated completion emails',
                      'SAST (UTC+2) timestamps & SHA-256 document/manifest hashes',
                      'IP address & country code audit trail for every signatory',
                      'Printable ECT Act s 13(3) Completion & Integrity Certificate',
                    ].map((item) => (
                      <li key={item} className="flex items-start gap-2.5">
                        <CheckCircle2 className="w-4 h-4 text-indigo-600 flex-shrink-0 mt-0.5" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="pt-4 border-t border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setCertModalOpen(true)}
                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-600 hover:text-indigo-700 bg-slate-100 hover:bg-indigo-50 px-3 py-1.5 rounded-lg transition"
                  >
                    <Eye className="w-3.5 h-3.5" />
                    <span>Preview Sample Certificate</span>
                  </button>
                  <button
                    type="button"
                    onClick={onUpgradePro}
                    className="inline-flex items-center gap-1.5 text-sm font-semibold text-indigo-600 hover:text-indigo-800 transition"
                  >
                    <span>Explore Pro Plan</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Processing Modes Comparison Section */}
        <section id="modes" className="py-16 sm:py-20 bg-white border-y border-slate-200/80">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div className="max-w-2xl mx-auto text-center space-y-3 mb-12">
              <p className="text-xs font-bold uppercase tracking-wider text-indigo-600">
                Total Transparency
              </p>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-indigo-950">
                Local WASM vs. Cloud-Routed Envelopes
              </h2>
              <p className="text-sm sm:text-base text-slate-600">
                No hidden uploads. You always know whether a document stays strictly inside your
                browser or uses secure cloud routing to collect multi-party signatures.
              </p>
            </div>

            <div className="overflow-x-auto rounded-2xl border border-slate-200 shadow-sm bg-[#fdfbf7]">
              <table className="w-full text-left border-collapse min-w-[640px]">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50">
                    <th className="py-4 px-5 text-xs font-bold uppercase tracking-wider text-slate-500 w-1/3">
                      Capability &amp; Data Handling
                    </th>
                    <th className="py-4 px-5 text-sm font-bold text-indigo-950 w-1/3">
                      <div className="flex items-center gap-2">
                        <Cpu className="w-4 h-4 text-emerald-600" />
                        <span>Local WASM Tools</span>
                      </div>
                    </th>
                    <th className="py-4 px-5 text-sm font-bold text-indigo-950 w-1/3">
                      <div className="flex items-center gap-2">
                        <Cloud className="w-4 h-4 text-indigo-600" />
                        <span>Multi-Signer Envelopes</span>
                      </div>
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  <tr className="bg-white">
                    <td className="py-4 px-5 font-semibold text-slate-800">Where PDF bytes live</td>
                    <td className="py-4 px-5 text-slate-600">
                      <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                        <Lock className="w-3.5 h-3.5" />
                        Browser memory only (zero upload)
                      </span>
                    </td>
                    <td className="py-4 px-5 text-slate-600">
                      Cloudflare R2 object storage (<code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">source.pdf</code> &amp; <code className="text-xs bg-slate-100 px-1.5 py-0.5 rounded">final.pdf</code>)
                    </td>
                  </tr>
                  <tr className="bg-[#fdfbf7]">
                    <td className="py-4 px-5 font-semibold text-slate-800">Metadata &amp; state storage</td>
                    <td className="py-4 px-5 text-slate-600">
                      Account quota counter only (3 ops / 24h on Free)
                    </td>
                    <td className="py-4 px-5 text-slate-600">
                      Neon Postgres envelope metadata, recipient routing &amp; status
                    </td>
                  </tr>
                  <tr className="bg-white">
                    <td className="py-4 px-5 font-semibold text-slate-800">ECT Act s 13(3) Audit Trail</td>
                    <td className="py-4 px-5 text-slate-500">Not required for local edits</td>
                    <td className="py-4 px-5 text-slate-700 font-medium">
                      SHA-256 digests, SAST (UTC+2) timestamps, IP &amp; country code
                    </td>
                  </tr>
                  <tr className="bg-[#fdfbf7]">
                    <td className="py-4 px-5 font-semibold text-slate-800">Signatory experience</td>
                    <td className="py-4 px-5 text-slate-600">Instant single-device download</td>
                    <td className="py-4 px-5 text-slate-600">
                      Sequential email invites &amp; finalized PDF broadcast
                    </td>
                  </tr>
                  <tr className="bg-white">
                    <td className="py-4 px-5 font-semibold text-slate-800">Plan availability</td>
                    <td className="py-4 px-5">
                      <span className="inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                        Free (3 ops / 24h) &amp; Pro (Unlimited)
                      </span>
                    </td>
                    <td className="py-4 px-5">
                      <span className="inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold bg-indigo-50 text-indigo-700 border border-indigo-200">
                        InkPDF Pro (R150.00 / month)
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* Transparent ZAR Pricing Section */}
        <section id="pricing" className="py-16 sm:py-24">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div className="max-w-2xl mx-auto text-center space-y-3 mb-12">
              <p className="text-xs font-bold uppercase tracking-wider text-indigo-600">
                Simple ZAR Pricing — No Hidden Fees
              </p>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-indigo-950">
                Know what stays free &amp; what Pro unlocks
              </h2>
              <p className="text-sm sm:text-base text-slate-600">
                Start free with local browser tools. Upgrade to InkPDF Pro for unlimited PDF
                operations and commercial ECT Act multi-signer envelopes—billed cleanly in ZAR.
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 max-w-5xl mx-auto items-stretch">
              {/* Free Plan Card */}
              <div className="bg-white rounded-2xl border border-slate-200 p-7 sm:p-8 shadow-sm flex flex-col justify-between gap-8">
                <div className="space-y-6">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xl font-bold text-indigo-950">Free Plan</h3>
                      <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-slate-100 text-slate-700">
                        Always Free
                      </span>
                    </div>
                    <p className="mt-1.5 text-sm text-slate-500">
                      For individuals who need fast, private local PDF tools without uploading files.
                    </p>
                  </div>

                  <div className="flex items-baseline gap-1">
                    <span className="text-4xl font-extrabold tracking-tight text-indigo-950">R0</span>
                    <span className="text-sm font-medium text-slate-500">/ month</span>
                  </div>

                  <ul className="space-y-3 text-sm text-slate-700">
                    {[
                      'Up to 3 PDF operations per rolling 24-hour period',
                      'All core local WASM tools (view, merge, split, compress)',
                      'Quick-sign & page organiser right in your browser',
                      'Zero file uploads — document bytes stay on your device',
                      'No credit card required',
                    ].map((feature) => (
                      <li key={feature} className="flex items-start gap-2.5">
                        <Check className="w-4 h-4 text-emerald-600 flex-shrink-0 mt-0.5" />
                        <span>{feature}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <button
                  type="button"
                  onClick={onStartFree}
                  className="w-full py-3.5 px-5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-indigo-950 font-semibold text-sm transition shadow-sm"
                >
                  Start Free — No Card Needed
                </button>
              </div>

              {/* InkPDF Pro Plan Card */}
              <div className="bg-white rounded-2xl border-2 border-indigo-600 p-7 sm:p-8 shadow-xl shadow-indigo-900/10 flex flex-col justify-between gap-8 relative">
                <div className="absolute -top-3.5 right-6">
                  <span className="inline-flex items-center gap-1 px-3 py-1 rounded-full text-xs font-bold bg-indigo-600 text-white shadow-md shadow-indigo-600/30">
                    Most Popular
                  </span>
                </div>

                <div className="space-y-6">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xl font-bold text-indigo-950">InkPDF Pro (ZAR)</h3>
                      <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                        Billed Monthly
                      </span>
                    </div>
                    <p className="mt-1.5 text-sm text-slate-500">
                      For teams, SMEs, and professionals needing unlimited edits and legally verifiable signing.
                    </p>
                  </div>

                  <div className="flex items-baseline gap-1.5">
                    <span className="text-4xl font-extrabold tracking-tight text-indigo-950">R150.00</span>
                    <span className="text-sm font-medium text-slate-500">ZAR / month</span>
                  </div>

                  <ul className="space-y-3 text-sm text-slate-700">
                    {[
                      'Unlimited PDF operations (no 3-op / 24h rolling cap)',
                      'ECT Act s 13(3) Multi-Signer Envelopes',
                      'Sequential signer routing & automated email broadcasts',
                      'Tamper-evident audit trail (SHA-256, SAST UTC+2, IP & country)',
                      'VAT-compliant receipts & invoice history in Billing Portal',
                      'SA payment rails: cards, instant bank & PayShap',
                      'Cancel anytime — keep full access through your 30-day period',
                    ].map((feature) => (
                      <li key={feature} className="flex items-start gap-2.5">
                        <CheckCircle2 className="w-4 h-4 text-indigo-600 flex-shrink-0 mt-0.5" />
                        <span>{feature}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-3">
                  <button
                    type="button"
                    onClick={onUpgradePro}
                    className="w-full py-3.5 px-5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-sm shadow-lg shadow-indigo-600/25 transition inline-flex items-center justify-center gap-2"
                  >
                    <span>Get InkPDF Pro — R150/mo</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                  <p className="text-[11px] text-center text-slate-500">
                    Secure checkout via Yoco • Cancel anytime from your Billing tab
                  </p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Security & Compliance Trust Strip */}
        <section id="compliance" className="py-12 bg-indigo-950 text-white">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6">
              {[
                {
                  icon: ShieldCheck,
                  title: 'POPIA Compliant',
                  desc: 'Transparent local-first processing with clear cloud-envelope disclosures.',
                },
                {
                  icon: Fingerprint,
                  title: 'ECT Act s 13(3) Audit Trails',
                  desc: 'Verifiable SHA-256 digests, SAST UTC+2 timestamps, IP & country logs.',
                },
                {
                  icon: Receipt,
                  title: 'Billed in ZAR',
                  desc: 'Simple R150.00/mo pricing with VAT-compliant receipts & PayShap support.',
                },
                {
                  icon: Building2,
                  title: 'South African Operator',
                  desc: 'Seabe Digital (Pty) Ltd • Reg: 2026/065440/07 • Johannesburg, ZA.',
                },
              ].map((item) => {
                const Icon = item.icon;
                return (
                  <div key={item.title} className="flex items-start gap-3.5 p-4 rounded-xl bg-white/5 border border-white/10">
                    <div className="p-2 rounded-lg bg-indigo-500/20 text-indigo-200 flex-shrink-0">
                      <Icon className="w-5 h-5" />
                    </div>
                    <div>
                      <h3 className="text-sm font-bold text-white">{item.title}</h3>
                      <p className="text-xs text-indigo-100/80 mt-1 leading-relaxed">{item.desc}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>
      </main>

      {/* Footer */}
      <footer className="bg-white border-t border-slate-200">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-500">
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-x-3 gap-y-1">
            <span className="font-semibold text-slate-800">InkPDF</span>
            <span>•</span>
            <span>POPIA Compliant</span>
            <span>•</span>
            <span>ECT Act s 13(3) Audit Trails</span>
            <span>•</span>
            <span>Operator: Seabe Digital (Pty) Ltd (2026/065440/07)</span>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-5 font-medium text-slate-600">
            <button
              type="button"
              onClick={() => onNavigateLegal('terms')}
              className="hover:text-indigo-700 transition"
            >
              Terms of Service
            </button>
            <button
              type="button"
              onClick={() => onNavigateLegal('privacy')}
              className="hover:text-indigo-700 transition"
            >
              POPIA Privacy Policy
            </button>
            <button
              type="button"
              onClick={() => onNavigateLegal('refunds')}
              className="hover:text-indigo-700 transition"
            >
              Refund Policy
            </button>
          </div>
        </div>
      </footer>

      {/* Interactive Certificate Preview Modal */}
      <CertificatePreviewModal isOpen={certModalOpen} onClose={() => setCertModalOpen(false)} />
    </div>
  );
}