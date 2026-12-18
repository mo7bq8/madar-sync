// Direct Aid (العون المباشر) catalog feed for the sync-catalog edge function.
//
// direct-aid.org/donate is a JavaScript storefront: its pages carry no project data until a browser renders
// them, so the edge function (plain fetch) cannot read them. This script renders the public category pages in
// headless Chromium, the way any visitor's browser does, reads every project card (link, title, goal, raised,
// open or closed), and posts the snapshot to sync-catalog, which verifies each project against its own page
// and updates the catalog. Run by .github/workflows/directaid-sync.yml every 6 hours.
//
// Env: INGEST_URL (sync-catalog endpoint). Auth is the job's GitHub OIDC token (ACTIONS_ID_TOKEN_REQUEST_*, from
// `permissions: id-token: write`), which sync-catalog checks is this repository's workflow. DRY_RUN=1 prints instead.
import { chromium } from "playwright";

const ORIGIN = "https://direct-aid.org";
const UA = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Mobile Safari/537.36";
const PER_PAGE = 96; // the storefront honours items_per_page: one page per category in practice
const MAX_PAGES = 5;
// Not project listings: zakat/sadaqa funds, calculators, gift cards, wish lists.
const SKIP_CATEGORY = /\/donate\/ar\/zakat\//;

async function categoryUrls() {
  const r = await fetch(`${ORIGIN}/donate/octo/init?sl=ar`, { headers: { "user-agent": UA } });
  if (!r.ok) throw new Error(`menu HTTP ${r.status}`);
  const menu = (await r.json())?.data?.settings?.menu;
  const out = new Set();
  const walk = (x) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== "object") return;
    const h = typeof x.href === "string" ? x.href : "";
    if (/^https:\/\/direct-aid\.org\/donate\/ar\/.+\/$/.test(h) && !SKIP_CATEGORY.test(h)) out.add(h);
    Object.values(x).forEach((v) => typeof v === "object" && walk(v));
  };
  walk(menu);
  if (out.size < 5) throw new Error(`menu lists only ${out.size} categories`);
  return [...out];
}

const num = (s) => {
  const n = Number(String(s ?? "").replace(/[٠-٩]/g, (d) => "٠١٢٣٤٥٦٧٨٩".indexOf(d)).replace(/[,٬\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** One category page: its cards as {url, title, text}. */
async function readPage(page, url, cardWait = 8000) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  // Every category page renders its breadcrumb; an empty category (out of season) renders no cards at all.
  await page.waitForSelector(".da-top-breadcrumbs__item", { timeout: 45000 });
  await page.waitForSelector(".da-projects-grid__item-inner", { timeout: cardWait }).catch(() => {});
  await page.waitForTimeout(1500); // late cards
  return page.$$eval(".da-projects-grid__item-inner", (cards) => cards.map((c) => {
    const a = c.querySelector('a[href$=".html"]');
    const title = (c.querySelector("h1,h2,h3,h4,h5,[class*='title']")?.innerText || a?.innerText || "").trim();
    return { url: a?.href || "", title, text: (c.innerText || "").replace(/\s+/g, " ") };
  }));
}

/**
 * A project page's Arabic title and description as rendered (the server-side og: tags are English even on /ar/ pages).
 * The description is the first paragraphs of Arabic prose on the page, outside the header, footer and donation box.
 */
async function readProject(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForSelector(".da-project__title", { timeout: 45000 });
  await page.waitForTimeout(1000);
  return page.evaluate(() => {
    const clean = (s) => (s || "").replace(/\s+/g, " ").trim();
    const title = clean(document.querySelector(".da-project__title")?.innerText);
    const arabic = (s) => (s.match(/[ء-ي]/g) || []).length > 25;
    const blocks = [...document.querySelectorAll("[class*='description'] , [class*='wysiwyg'], [class*='da-project__content'], [class*='da-project__text'], article p, main p, p")]
      .filter((e) => !e.closest("header, footer, nav, form, [class*='donat'], [class*='statistic'], [class*='breadcrumb'], [class*='cart'], [class*='menu']"))
      .map((e) => clean(e.innerText))
      .filter((s, i, a) => s.length >= 40 && arabic(s) && s !== title && a.indexOf(s) === i);
    // Prefer an explicit description block; drop blocks that merely contain another (parent/child duplicates).
    const desc = blocks.filter((s) => !blocks.some((o) => o !== s && o.length < s.length && s.includes(o)));
    return { title, description: (desc[0] && desc[0].length >= 120 ? desc[0] : desc.slice(0, 3).join(" ")).slice(0, 600) };
  });
}

function parseCard(card, category) {
  const t = card.text.replace(/ـ/g, "");
  // Ended campaigns don't always say "closed": "من أجل غزة 6" just shows its final total and donor count, with no
  // donate box. A card is open only while it offers one.
  const closed = /تم إغلاق المشروع/.test(t) || !/تبرع الآن|أضف للسلة|إدخال التبرع/.test(t);
  const goal = num(/القيمة:?\s*([0-9٠-٩,٬.]+)/.exec(t)?.[1]);
  const raised = num(/المدفوع:?\s*([0-9٠-٩,٬.]+)/.exec(t)?.[1]);
  return { url: card.url.split("?")[0], title: card.title, goal, raised, open: !closed, category };
}

async function main() {
  const browser = await chromium.launch();
  const page = await browser.newPage({ locale: "ar", userAgent: UA });
  const items = new Map();
  const categories = [];
  let complete = true;
  const errors = [];
  try {
    for (const cat of await categoryUrls()) {
      const catName = cat.replace(/^.*\/donate\/ar\//, "").replace(/\/$/, "");
      let pages = 0, seenClosed = false, prevKey = "";
      try {
        for (let n = 1; n <= MAX_PAGES && !seenClosed; n++) {
          const url = `${cat}?items_per_page=${PER_PAGE}${n > 1 ? `&page=${n}` : ""}`;
          const isCard = (c) => /\/donate\/ar\/.+\.html$/.test(c.url.split("?")[0]);
          let cards = (await readPage(page, url)).filter(isCard);
          // A slow render looks like an empty category: look again, longer, before believing it.
          for (let retry = 0; n === 1 && !cards.length && retry < 2; retry++) cards = (await readPage(page, url, 25000)).filter(isCard);
          const key = cards.map((c) => c.url).join("|");
          if (!cards.length || key === prevKey) break; // past the last page
          prevKey = key; pages = n;
          if (cards.length < PER_PAGE) seenClosed = true; // last page
          for (const c of cards) {
            const it = parseCard(c, catName);
            // Open projects come first; once closed ones show, later pages hold only closed ones.
            if (!it.open) seenClosed = true;
            const slug = it.url.split("/").pop();
            const prev = items.get(slug);
            // Listed in several categories ("sharing" and "sharing/water-projects"): keep the most specific one.
            const category = prev && prev.category.length > catName.length ? prev.category : catName;
            if (!prev || (it.open && !prev.open) || category !== prev.category) items.set(slug, { ...(prev ?? it), open: it.open || !!prev?.open, category });
          }
        }
        categories.push({ url: cat, pages, ok: true });
      } catch (e) {
        complete = false;
        errors.push(`${catName}: ${e.message.split("\n")[0]}`);
        categories.push({ url: cat, pages, ok: false });
      }
    }
    // Arabic text of each open project, from its own page. A page that fails keeps the card's data only.
    let failed = 0;
    for (const it of items.values()) {
      if (!it.open) continue;
      try {
        const ar = await readProject(page, it.url);
        // The card's title is what the store lists; some page headers hold other text (a licence number).
        if (ar.title && !/[ء-ي]/.test(it.title)) it.title = ar.title;
        if (ar.description) it.description = ar.description;
      } catch { failed++; }
    }
    if (failed) errors.push(`${failed} project pages did not render (kept card data)`);
  } catch (e) {
    complete = false;
    errors.push(e.message.split("\n")[0]);
  } finally {
    await browser.close();
  }
  return { source: "directaid", complete, categories, errors, items: [...items.values()] };
}

/** A fresh GitHub OIDC token for sync-catalog (tokens are short-lived, so one per request). */
async function oidcToken() {
  const base = process.env.ACTIONS_ID_TOKEN_REQUEST_URL, auth = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!base || !auth) throw new Error("no OIDC token: run inside GitHub Actions with id-token: write");
  const r = await fetch(`${base}&audience=madar-sync-catalog`, { headers: { authorization: `bearer ${auth}` } });
  if (!r.ok) throw new Error(`OIDC HTTP ${r.status}`);
  return (await r.json()).value;
}

async function post(body) {
  const r = await fetch(process.env.INGEST_URL, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${await oidcToken()}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(200000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`ingest HTTP ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const snap = await main();
const open = snap.items.filter((i) => i.open).length;
console.log(`categories ${snap.categories.length} (complete=${snap.complete}), cards ${snap.items.length}, open ${open}`);
for (const e of snap.errors) console.log(`error: ${e}`);
if (process.env.DRY_RUN) {
  console.log(JSON.stringify(snap.items.filter((i) => i.open), null, 1));
} else {
  // First call applies the snapshot (updates, hides closed/missing, adds a first batch of new projects);
  // follow-up calls only add the rest of the new projects, a batch at a time (edge time limit).
  let res = await post({ ingest: "directaid", ...snap });
  console.log(JSON.stringify(res));
  for (let i = 0; i < 8 && res.pending > 0; i++) {
    res = await post({ ingest: "directaid", newOnly: true, ...snap });
    console.log(JSON.stringify(res));
  }
  if (!snap.complete) process.exitCode = 1; // the run is reported in sync_runs; fail the job so GitHub emails the owner
}
