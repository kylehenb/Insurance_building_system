import type { NextConfig } from "next";

// Files read from disk at runtime by PDF routes. Vercel only ships what the
// tracer finds, so each route that renders or stamps a PDF is listed here.
const CHROMIUM_FILES = [
  "./node_modules/@sparticuz/chromium/bin/**",
  "./lib/pdf/fonts/*.ttf",
  "./lib/pdf/fonts/*.woff2",
];
const DOCUMENT_IMAGES = ["./public/logo-pdf.png", "./public/logo-alt.png", "./public/signature.png", "./public/sedgwick-logo.png"];
const SIGNING_FONTS = ["./lib/signing/fonts/*.ttf", "./lib/pdf/fonts/*.ttf"];
// pdf.js, run inside Chromium to turn the document's pages into images (lib/pdf/render-pdf-pages.ts)
const PDFJS_FILES = ["./node_modules/pdfjs-dist/build/pdf.min.mjs", "./node_modules/pdfjs-dist/build/pdf.worker.min.mjs"];

// Full puppeteer is a devDependency used only for local rendering.
const NO_FULL_PUPPETEER = ["./node_modules/puppeteer/**"];

const nextConfig: NextConfig = {
  // Headless Chromium for server-side PDF rendering (lib/pdf/render-html-to-pdf.ts).
  // Loaded with native require so the Chromium binary and its brotli archives
  // stay as files on disk instead of being bundled. heic-decode / libheif-js
  // (iPhone photos, lib/photos/save-email-photos.ts) carry their own WebAssembly.
  serverExternalPackages: ["puppeteer-core", "@sparticuz/chromium", "heic-decode", "libheif-js"],
  outputFileTracingIncludes: {
    "/api/work-orders/\\[id\\]/pdf": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    // Send & Lock renders the work order PDF too
    "/api/work-orders/\\[id\\]/send": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    // E-signing: generates the document when a request is created…
    "/api/signing/jobs/\\[jobId\\]/requests": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES, ...PDFJS_FILES],
    // Resend re-renders the excess invoice PDF if its stored copy is missing
    "/api/signing/requests/\\[id\\]/\\[action\\]": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    // …and stamps the signature + certificate when the homeowner signs
    "/api/sign/\\[token\\]/submit": SIGNING_FONTS,
    "/api/sign/fonts/\\[style\\]": SIGNING_FONTS,
    // Quotes, reports, invoices, TCC and photos emailed from a job, and their preview
    "/api/documents/send": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    "/api/documents/pdf": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    // Preview links the voice connector hands out (any document, work orders too)
    "/api/preview/\\[token\\]": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    // Action cards, the assistant and approvals run the same tools as the voice connector
    "/api/actions/\\[id\\]/confirm": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES, ...PDFJS_FILES],
    "/api/actions/\\[id\\]/steps/\\[stepId\\]/compose": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES],
    "/api/ai/assistant": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES, ...PDFJS_FILES],
    "/api/approvals/\\[id\\]": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES, ...PDFJS_FILES],
    // Voice connector: work order, document and signing PDFs (signing also runs pdf.js)
    "/api/mcp": [...CHROMIUM_FILES, ...DOCUMENT_IMAGES, ...PDFJS_FILES],
  },
  outputFileTracingExcludes: {
    "/api/work-orders/\\[id\\]/pdf": NO_FULL_PUPPETEER,
    "/api/work-orders/\\[id\\]/send": NO_FULL_PUPPETEER,
    "/api/signing/jobs/\\[jobId\\]/requests": NO_FULL_PUPPETEER,
    "/api/signing/requests/\\[id\\]/\\[action\\]": NO_FULL_PUPPETEER,
    "/api/documents/send": NO_FULL_PUPPETEER,
    "/api/documents/pdf": NO_FULL_PUPPETEER,
    "/api/preview/\\[token\\]": NO_FULL_PUPPETEER,
    "/api/mcp": NO_FULL_PUPPETEER,
    "/api/actions/\\[id\\]/confirm": NO_FULL_PUPPETEER,
    "/api/actions/\\[id\\]/steps/\\[stepId\\]/compose": NO_FULL_PUPPETEER,
    "/api/ai/assistant": NO_FULL_PUPPETEER,
    "/api/approvals/\\[id\\]": NO_FULL_PUPPETEER,
  },
  async headers() {
    // Signing links carry a secret token in the URL: never leak it in a
    // Referer header, never index. (Each signing route sets its own
    // Cache-Control: pages and PDFs no-store, fonts cacheable.)
    const signingHeaders = [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
    ];
    return [
      { source: "/sign/:path*", headers: signingHeaders },
      { source: "/api/sign/:path*", headers: signingHeaders },
      { source: "/api/preview/:path*", headers: signingHeaders },
    ];
  },
};

export default nextConfig;
