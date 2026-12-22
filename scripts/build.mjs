// Builds the public site into _site/.
// Reads Fever's session API for each city in data/cities.json, summarizes open dates,
// session counts and the lowest general admission adult price, converts to US dollars,
// and renders index.template.html and sitemap.xml with those numbers.
// A city that fails to load is listed without numbers instead of breaking the build.

import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";

const API = "https://services.feverup.com/api/4.2/plans/";
const MAX_PAGES = 40;                       // 10 days per page, about 13 months
const SITE = "https://ryanbuckner.github.io/forbidden-forest/";
const ASSETS = ["favicon.svg", "favicon-32.png", "apple-touch-icon.png", "icon-192.png",
                "icon-512.png", "social-card.png", "site.webmanifest", "404.html",
                "google4a5a6a81cdeba12e.html"];  // Search Console verification: keep this file

// same ticket matching rules as the Apps Script
const ADULT_RE = /^(adult admission|general admission|general adult)/i;
const CHILD_RE = /child/i;
const GROUP_RE = /^group/i;
const SKIP_TIER_RE = /deluxe|vip|anytime/i;
const SKIP_LABEL_RE = /anytime|flexible|bundle admission$/i;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- Fever ----------
function collect(level, tier, out) {
  for (const item of level.items || []) {
    if (level.type === "session") out.push({ tier, label: item.default_label || "", v: item.value });
    else if (item.level) collect(item.level, level.type === "default" ? item.default_label : tier, out);
  }
}

async function fetchCity(city) {
  const base = `${API}${city.plan}/place/${city.place}/sessions/`;
  let url = base;
  const slots = new Map();
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const res = await fetch(url, { headers: { "accept": "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    const data = await res.json();
    const tickets = [];
    if (data.level) collect(data.level, "", tickets);
    for (const t of tickets) {
      if (SKIP_TIER_RE.test(t.tier) || SKIP_LABEL_RE.test(t.label)) continue;
      const key = t.v.starts_at_iso;
      if (!slots.has(key)) slots.set(key, { start: key, end: t.v.ends_at_iso, adult: null, child: null, group: null });
      const s = slots.get(key);
      const keep = { price: t.v.price, open: !!t.v.has_available_tickets };  // keep only what is used
      if (!s.adult && ADULT_RE.test(t.label)) s.adult = keep;
      else if (!s.child && CHILD_RE.test(t.label) && !/bundle/i.test(t.label)) s.child = keep;
      else if (!s.group && GROUP_RE.test(t.label)) s.group = keep;
    }
    url = data.next && data.next.date ? `${base}?date=${data.next.date}` : null;
  }

  const open = [...slots.values()].filter((s) => [s.adult, s.child, s.group].some((t) => t && t.open));
  if (!open.length) return { sessions: 0 };
  open.sort((a, b) => a.start.localeCompare(b.start));
  const prices = open.map((s) => s.adult && s.adult.price).filter((p) => typeof p === "number");
  const first = open[0], last = open[open.length - 1];
  const longValid = open.length === 1 && first.end && (new Date(first.end) - new Date(first.start)) > 30 * 86400000;
  return {
    sessions: open.length,
    firstDate: first.start.slice(0, 10),             // venue's local date
    lastDate: last.start.slice(0, 10),
    openDatedUntil: longValid ? first.end.slice(0, 10) : null,
    minAdult: prices.length ? Math.min(...prices) : null
  };
}

async function fetchRates(currencies) {
  const need = [...new Set(currencies)].filter((c) => c !== "USD");
  if (!need.length) return { USD: 1 };
  try {
    const res = await fetch(`https://api.frankfurter.app/latest?from=USD&to=${need.join(",")}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const rates = { USD: 1 };
    for (const [c, perUsd] of Object.entries(j.rates || {})) rates[c] = 1 / perUsd;  // USD per 1 unit
    return rates;
  } catch (e) {
    console.warn("Exchange rates unavailable:", e.message);
    return { USD: 1 };
  }
}

// ---------- formatting ----------
const dateFmt = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const longDate = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const fmtDate = (iso, f = dateFmt) => f.format(new Date(iso + "T00:00:00Z"));
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const localMoney = (n, cur) => new Intl.NumberFormat("en-US", { style: "currency", currency: cur }).format(n);

function cityItem(city, s, rates) {
  const href = `?city=${encodeURIComponent(city.name)}`;
  let detail;
  if (!s) detail = "Open the finder for current sessions";
  else if (!s.sessions) detail = "No open sessions right now";
  else {
    const parts = [];
    parts.push(s.openDatedUntil
      ? `Open-dated tickets, good through ${fmtDate(s.openDatedUntil)}`
      : (s.firstDate === s.lastDate ? fmtDate(s.firstDate) : `${fmtDate(s.firstDate)} to ${fmtDate(s.lastDate)}`));
    if (!s.openDatedUntil) parts.push(`${s.sessions.toLocaleString("en-US")} open ${s.sessions === 1 ? "session" : "sessions"}`);
    if (s.minAdult !== null) {
      const rate = rates[city.currency];
      parts.push(rate ? `adult from ${usd.format(s.minAdult * rate)}` : `adult from ${localMoney(s.minAdult, city.currency)}`);
    }
    detail = parts.join(", ");
  }
  return `      <li><a href="${esc(href)}"><span class="city-name">${esc(city.name)} <span>${esc(city.region)}</span></span><span class="city-detail">${esc(detail)}</span></a></li>`;
}

function citiesSentence(cities) {
  const names = cities.map((c) => c.region && !c.name.includes(c.region) ? `${c.name} in ${c.region}` : c.name);
  return names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names[names.length - 1] : names[0] || "";
}

// ---------- build ----------
async function main() {
  const cities = JSON.parse(await readFile("data/cities.json", "utf8"));
  const now = new Date();

  let summaries;
  if (process.env.SUMMARY_FILE) {
    summaries = JSON.parse(await readFile(process.env.SUMMARY_FILE, "utf8"));   // for local testing
  } else {
    summaries = {};
    for (const c of cities) {
      try { summaries[c.name] = await fetchCity(c); console.log(c.name, summaries[c.name]); }
      catch (e) { summaries[c.name] = null; console.warn(c.name, "failed:", e.message); }
    }
  }
  const rates = process.env.RATES_FILE ? JSON.parse(await readFile(process.env.RATES_FILE, "utf8")) : await fetchRates(cities.map((c) => c.currency));

  const checked = new Intl.DateTimeFormat("en-US", { month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/New_York" }).format(now) + " Eastern";
  const lastmod = now.toISOString().slice(0, 10);
  const sentence = citiesSentence(cities);

  let html = await readFile("index.template.html", "utf8");
  const fill = {
    CITY_ITEMS: cities.map((c) => cityItem(c, summaries[c.name], rates)).join("\n"),
    CITIES_SENTENCE: esc(sentence),
    CITIES_SENTENCE_JSON: JSON.stringify(sentence).slice(1, -1),
    LAST_CHECKED: esc(checked),
    LAST_CHECKED_ISO: now.toISOString(),
    LASTMOD: lastmod
  };
  for (const [k, v] of Object.entries(fill)) html = html.split(`{{${k}}}`).join(v);
  if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error("Unfilled placeholder: " + html.match(/\{\{[A-Z_]+\}\}/)[0]);

  // structured data must still be valid JSON
  const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  JSON.parse(ld[1]);

  const sitemap = (await readFile("sitemap.template.xml", "utf8")).split("{{LASTMOD}}").join(lastmod);

  await mkdir("_site", { recursive: true });
  await writeFile("_site/index.html", html);
  await writeFile("_site/sitemap.xml", sitemap);
  for (const f of ASSETS) await copyFile(f, `_site/${f}`);
  console.log("Built _site at", checked);
}

main().catch((e) => { console.error(e); process.exit(1); });
