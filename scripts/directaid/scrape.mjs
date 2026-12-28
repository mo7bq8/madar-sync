// Keeps the Direct Aid (العون المباشر) projects of the Madar catalog current.
//
// Reads the public page of each project the app shows (https://direct-aid.org/ar/project/<slug>), one at a time, and
// posts a snapshot to the sync-catalog edge function. The site (Next.js) embeds the project's data in the page, so no
// browser is needed.
//
// The job says who it is and takes no for an answer: the first refusal (403, 423, 429 or the "DDOS protection" page)
// ends the run. Don't change the name to get past a refusal; ask Direct Aid for access instead.
//
// Not covered: finding new projects. The sitemap lists every project ever published (about 5,000, mostly closed) with
// no open/closed mark, so that needs a listing or a feed from Direct Aid.
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const UA = "MadarBot/1.0 (charity project catalog; reads once a day)";
const SOURCE = "directaid";

export class Refused extends Error {}

/** The slug that names a project in both the old (/donate/ar/.../slug.html) and the new (/ar/project/slug) address. */
export function slugOf(url) {
  return new URL(url).pathname.split("/").filter(Boolean).pop().replace(/\.html$/, "");
}

/** The JSON object that starts at text[start], or null. */
function objectAt(text, start) {
  if (text[start] !== "{") return null;
  let depth = 0, quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(text.slice(start, i + 1));
  }
  return null;
}

/** The project's own data from a page, or null when the page holds none. Never a related project's data. */
export function projectData(html) {
  let flight = "";
  for (const m of html.matchAll(/self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g)) flight += JSON.parse(m[1]);
  const key = '"initialProjectData":';
  const at = flight.indexOf(key);
  return at < 0 ? null : objectAt(flight, at + key.length);
}

const positive = (n) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);
// Next.js writes long texts elsewhere and leaves a reference such as "$19".
const text = (s) => (typeof s === "string" && !/^\$/.test(s) ? s.replace(/\s+/g, " ").trim() : "");

/** What the catalog needs from a project's data. Amounts only where the site itself shows them to donors. */
export function toItem(d, url) {
  const country = (Array.isArray(d.feature) ? d.feature : []).find((f) => text(f?.feature_title) === "البلد");
  const goal = d.show_target_value === true ? positive(d.target) : undefined;
  const raisedShown = d.show_funded_amount === true || d.show_progress_bar === true;
  return {
    url,
    title: text(d.title),
    description: text(d.short_description) || undefined,
    country: text(country?.feature) || undefined,
    goal,
    raised: goal && raisedShown && typeof d.funded === "number" && d.funded >= 0 ? d.funded : undefined,
    open: d.is_close === false,
    category: "",
  };
}

/** Reads one project. Throws Refused when the site turns the job away, Error when the page can't be understood. */
export async function readProject(origin, slug) {
  const url = `${origin}/ar/project/${slug}`;
  const r = await fetch(url, { headers: { "user-agent": UA, "accept-language": "ar" }, signal: AbortSignal.timeout(30000) });
  const html = await r.text();
  if ([401, 403, 423, 429].includes(r.status) || /<title>\s*DDOS protection/i.test(html)) throw new Refused(`site refused the job: HTTP ${r.status}`);
  const d = r.ok ? projectData(html) : null;
  // This Next.js site can answer a removed project with status 200 and its not-found page.
  const missing = r.status === 404 || r.status === 410 || (r.ok && !d && html.includes("NEXT_HTTP_ERROR_FALLBACK;404"));
  if (missing) return { url, title: "", open: false, gone: true, category: "" };
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if (!d) throw new Error("no project data in the page");
  if (d.slug !== slug) throw new Error(`page is about another project (${d.slug})`);
  if (typeof d.is_close !== "boolean" || !text(d.title)) throw new Error("project data has no title or open/closed state");
  return toItem(d, url);
}

export async function snapshot(origin, urls, pauseMs = 2000, budgetMs = 10 * 60e3) {
  const items = [], errors = [];
  const started = Date.now();
  let refused = false, timeouts = 0;
  for (const slug of new Set(urls.map(slugOf))) {
    if (items.length || errors.length) await new Promise((r) => setTimeout(r, pauseMs));
    try {
      items.push(await readProject(origin, slug));
      timeouts = 0;
    } catch (e) {
      if (e instanceof Refused) { refused = true; errors.unshift(e.message); break; }
      errors.push(`${slug}: ${e.message}`);
      timeouts = e.name === "TimeoutError" ? timeouts + 1 : 0;
    }
    // A site that stopped answering: leave it alone and post what was read, before the job's own time limit.
    if (timeouts >= 3 || Date.now() - started > budgetMs) { errors.unshift("stopped early: the site is too slow"); break; }
  }
  return { source: SOURCE, complete: !errors.length, refused, categories: [], errors, items };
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
    body: JSON.stringify({ ingest: SOURCE, ...body }),
    signal: AbortSignal.timeout(200000),
  });
  const reply = await r.text();
  if (!r.ok) throw new Error(`ingest HTTP ${r.status}: ${reply.slice(0, 300)}`);
  return JSON.parse(reply);
}

async function main() {
  const origin = process.env.ORIGIN ?? "https://direct-aid.org";
  // URLS_FILE: a local JSON list of project addresses, to try the reader without the catalog (nothing is posted).
  const file = process.env.URLS_FILE;
  const urls = file ? JSON.parse(await readFile(file, "utf8")) : (await post({ list: true })).urls;
  if (!Array.isArray(urls) || !urls.length) throw new Error("the catalog returned no projects to read");
  const snap = await snapshot(origin, urls, Number(process.env.PAUSE_MS ?? 2000));
  console.log(`asked for ${urls.length}, read ${snap.items.length}, open ${snap.items.filter((i) => i.open).length}, errors ${snap.errors.length}`);
  for (const e of snap.errors) console.log(`error: ${e}`);
  console.log(JSON.stringify(file ? snap.items : await post(snap), null, 1));
  // One odd page is not worth an email; a refusal or many unreadable or missing pages is.
  const bad = snap.errors.length + snap.items.filter((i) => i.gone).length;
  if (snap.refused || snap.errors[0]?.startsWith("stopped early") || bad > urls.length * 0.2) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
