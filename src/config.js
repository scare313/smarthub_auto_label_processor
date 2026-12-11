// Central configuration for the SmartHub order auto-processor.
// All values are derived from real captured traffic on smarthub.amazon.in.

import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, "..");

export const BASE_URL = "https://smarthub.amazon.in";

// Persistent Playwright profile (holds the logged-in Amazon session).
export const PROFILE_DIR = path.join(ROOT, "profile");
// Where downloaded label PDFs are written: labels/YYYY-MM-DD/...
// AOP_LABELS_DIR overrides it for the same reason AOP_DATA_DIR exists — so a
// test never drops files into the real print folder an employee works from.
export const LABELS_DIR = process.env.AOP_LABELS_DIR || path.join(ROOT, "labels");
// Local JSON state store (idempotency + audit). AOP_DATA_DIR overrides it, so a
// test or a dry experiment can point at a scratch directory instead of the live
// state file.
export const DATA_DIR = process.env.AOP_DATA_DIR || path.join(ROOT, "data");

// Per-marketplace settings. salesChannel is the exact code the API expects;
// marketplace is what RetrieveBatchOrderDocuments expects for label retrieval.
// Meesho is intentionally left out for now (channel code to be captured on first run).
export const CHANNELS = {
  amazon: {
    key: "amazon",
    salesChannel: "MFN",
    marketplace: "AMAZON",
    isSelfShip: false,
    cutoff: "13:45", // IST handover cutoff
    boxName: "CustomBox", // CustomBox forces our 15x15x2 dims (RecommendedPackage lets Amazon substitute). Label response can be slow on Amazon but reconciliation self-heals any timeout.
    requiresPickupSlot: true, // Amazon MFN requires pickupSlotId on the label call
  },
  flipkart: {
    key: "flipkart",
    salesChannel: "FKSTANDARD",
    marketplace: "FLIPKART",
    isSelfShip: false,
    cutoff: "23:45",
    boxName: "CustomBox",
    requiresPickupSlot: false,
  },
  meesho: {
    key: "meesho",
    salesChannel: "MEESHO", // confirmed from orders/summary
    marketplace: "MEESHO", // ASSUMED — verify on first label retrieval (Amazon=AMAZON, Flipkart=FLIPKART)
    isSelfShip: false,
    cutoff: "22:50",
    boxName: "CustomBox", // ASSUMED — verify on first live processing
    requiresPickupSlot: false, // ASSUMED — verify on first live processing (Amazon needed it)
  },
  fba: {
    key: "fba",
    salesChannel: "FBA", // confirmed from orders/summary
    marketplace: "AMAZON", // ASSUMED — verify on first label retrieval
    isSelfShip: false,
    cutoff: "13:45", // ASSUMED same as Amazon MFN — confirm FBA handover cutoff
    boxName: "CustomBox", // forces our 15x15x2 dims (see amazon note)
    requiresPickupSlot: false, // FBA does not require a pickup slot
  },
};

// Shared IST (Asia/Kolkata) date formatter. India has no DST, so treating a day
// as exactly 24h is exact for calendar arithmetic here.
const IST_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

// Today's date in IST (Asia/Kolkata), formatted YYYY-MM-DD.
export function todayIST() {
  return IST_DATE.format(new Date());
}

// [oldest ... today] in IST, inclusive. Processing walks these in order so the
// oldest (most urgent, closest to breaching) is handled first.
//
// WHY look back at all: the cycle used to process todayIST() and nothing else,
// so at midnight IST it moved to the new date and never looked at the old one
// again. Orders still unpacked for the previous day were abandoned silently —
// 19 in August 2026 and 13 Flipkart orders on 13 October — and the reconcile
// pass could not rescue them either, because it only scans the date being
// processed.
export function recentDatesIST(lookback = LOOKBACK_DAYS) {
  const today = todayIST();
  const out = [];
  for (let i = lookback; i >= 0; i--) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - i);
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

export function resolveChannel(name) {
  const c = CHANNELS[String(name || "").toLowerCase()];
  if (!c) {
    const valid = Object.keys(CHANNELS).join(", ");
    throw new Error(`Unknown channel "${name}". Valid channels: ${valid}`);
  }
  return c;
}

// Label printer resolution used in the captured generate-shiplabel calls.
export const SHIP_LABEL_RESOLUTION = 300;

// --- Reliability tunables --------------------------------------------------

// How many PREVIOUS days each cycle also processes, on top of today.
// Orders can miss their own ship date for many reasons — a late pick list, a
// pack failure that later clears, a stalled agent, a marketplace hiccup. Before
// this existed the date rolled over at midnight IST and those orders were
// abandoned permanently: never retried, never reconciled, never printed.
// 2 means each cycle works on today plus the two days before it.
//
// Every cycle covers every one of these dates. An earlier draft of this change
// re-checked the older days only hourly, to save a pick-task query per channel
// per date; that was dropped because catching an abandoned day up to an hour
// sooner is worth more than the queries it costs.
export const LOOKBACK_DAYS = 2;

// Hard per-order failures after which an order is FLAGGED on the control page.
// It is a DISPLAY threshold only. Retrying never stops and never waits for a
// human: a flagged order is retried every cycle, exactly like any other.
//
// An earlier version used this as a cap, parking an order after 5 failures
// until someone pressed Retry. That rested on the belief that retrying itself
// got orders permanently hard-blocked. The audit disproves it. On one order:
//
//   attempts  1-10  LABEL_NOT_READY
//   attempts 11-15  FORBIDDEN_REQUEST ("maximum number of retry reached")
//   attempt     16  LABEL_NOT_READY   <- cleared on its own
//
// FORBIDDEN_REQUEST is temporary throttling that lifts by itself, not a
// permanent block. Those orders never shipped because LABEL_NOT_READY never
// resolved marketplace-side, not because of anything we did. With no permanent
// penalty for retrying, stopping bought nothing and only traded an automatic
// recovery for a manual click, so the tool keeps trying.
//
// Only HARD failures count toward this (see below), so a network blip or a
// not-yet-ready label never pushes an order onto the page.
export const MAX_ORDER_ATTEMPTS = 5;

// Error text meaning "try again later" rather than "this order is broken".
// Matched case-insensitively against the error detail. These still bump an
// order's visible attempt count, but never count toward MAX_ORDER_ATTEMPTS.
//
// NOTE: LYCS_INVALID_INPUT is deliberately NOT in this list. Its message says
// "Please retry generating shiplabel and invoice", but in practice it is a real
// rejection — the same order failed 96 times. Treating it as transient would
// defeat the cap entirely.
export const TRANSIENT_ERROR_PATTERNS = [
  "LABEL_NOT_READY",
  "THROTTL",
  "TOO_MANY_REQUESTS",
  "SERVICE_UNAVAILABLE",
  "INTERNAL_SERVER_ERROR",
  "TIMEOUT",
  "TIMED_OUT",
  "ECONNRESET",
  "SOCKET HANG UP",
  "HTTP 429",
  "HTTP 500",
  "HTTP 502",
  "HTTP 503",
  "HTTP 504",
];

export function isTransientError(detail) {
  const s = String(detail || "").toUpperCase();
  return TRANSIENT_ERROR_PATTERNS.some((p) => s.includes(p));
}

// How many days of daily state.json backups and agent log files to keep.
// How many labels to request per document call.
//
// SmartHub builds the combined PDF on demand, so the request time grows with
// the batch. Asking for 30+ at once has repeatedly timed out or returned
// INTERNAL_FAILURE, and one failure cost the entire batch. Packing has been
// chunked at 15 for the same reason since the first 503s; this is the same
// medicine for the document call.
export const LABEL_FETCH_CHUNK = 10;

// Downloading the generated PDF from smartcommerce-bulk-order-artifacts is the
// slow part, and it is wildly variable: the same 10-label document came back in
// 98s once and blew past 180s twice in the same run. So allow longer, and retry
// once - a chunk that times out is usually just slow, not broken.
export const LABEL_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
export const LABEL_FETCH_ATTEMPTS = 2;

// Hard ceiling on one channel's label fetching. Without it, 4 chunks x 2
// attempts x 5 min could run 40 minutes and blow past the hub's patience,
// leaving nothing printed. When the budget runs out we print what we have and
// leave the rest queued - a partial print beats a timeout.
export const LABEL_FETCH_BUDGET_MS = 8 * 60 * 1000;

export const BACKUP_RETENTION_DAYS = 14;

// How long to remember that a pick task is finished. Past this it is dropped
// from findPickTasks anyway, so forgetting costs nothing.
export const SETTLED_RETENTION_DAYS = 30;
export const LOG_RETENTION_DAYS = 14;

// Fixed package used for ALL orders on every channel (per business decision).
// The validate endpoint's per-order recommended dims are ignored in favor of this.
export const DEFAULT_PACKAGE = {
  boxName: "CustomBox",
  length: { measure: 15, unitOfMeasure: "CM" },
  width: { measure: 15, unitOfMeasure: "CM" },
  height: { measure: 2, unitOfMeasure: "CM" },
  weight: { measure: 100, unitOfMeasure: "G" },
};
