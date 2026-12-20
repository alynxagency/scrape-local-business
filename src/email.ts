import type { BrowserContext } from "patchright";

const PAGE_TIMEOUT_MS = 15_000;
const PROSPECT_TOTAL_TIMEOUT_MS = 50_000;
// Most agency sites inject their nav menu via JS after DOMContentLoaded.
// The old 300ms settle was too short — the <a href="/contact"> link wasn't in
// the DOM yet when we extracted. 1500ms catches the vast majority.
const POST_GOTO_SETTLE_MS = 1_500;
const MAX_DISCOVERED_LINK_FOLLOWS = 3;

// ----------------------------------------------------------------------------
// Email selection. Ported from the NYBE dashboard pipeline
// (services/pipeline: sourcing/gmaps_adapter.clean_emails + extract._emails).
// The browser visits stay as they were; what changed is WHICH address we keep:
//   * work on the final URL after redirects, never on a Google/Maps wrapper
//   * collect addresses, then rank: the business's own domain first, then
//     info@/contact@ before press@/marketing@
//   * drop template placeholders and addresses that belong to someone else
//   * also read "name [at] domain [dot] be" and addresses only in attributes
// ----------------------------------------------------------------------------

// Never crawled: a redirect wrapper that did not resolve, or Google itself.
// Visiting these made /contact probes land on google.com (press@google.com).
const BLOCKED_HOST =
  /(?:^|\.)(?:google\.[a-z.]+|gstatic\.com|googleusercontent\.com|googleapis\.com|goo\.gl|g\.page|maps\.com|maps\.me|bing\.com|apple\.com)$/i;

// Profile pages: no own domain to match against, so any plausible address on
// the page counts, and contact paths are not probed.
const SOCIAL_HOST =
  /(?:^|\.)(?:facebook\.com|fb\.com|instagram\.com|linkedin\.com|tiktok\.com|twitter\.com|x\.com|linktr\.ee|youtube\.com|pinterest\.com|wa\.me|whatsapp\.com)$/i;

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/;
const EMAIL_NOISE = /\.(?:png|jpe?g|gif|webp|svg|css|js|woff2?)$|^(?:example|test|your|email|name|user)@(?:example|domain|email)\./i;

const JUNK_DOMAINS = new Set([
  "example.com", "example.org", "example.net", "domain.com", "email.com", "test.com", "sample.com",
  "yourdomain.com", "yoursite.com", "mysite.com", "website.com", "company.com", "yourcompany.com",
  "sentry.io", "sentry-next.wixpress.com", "wixpress.com", "godaddy.com", "squarespace.com",
  "facebook.com", "instagram.com", "twitter.com", "linkedin.com", "google.com", "gmail-smtp-in.l.google.com",
]);

// Never write to these, whoever owns the site.
const JUNK_LOCAL_PART = /^(?:noreply|no-reply|donotreply|do-not-reply|postmaster|webmaster|root|test|wordpress|hello@example|admin)/i;
const DROP_LOCAL_PART =
  /^(?:privacy|legal|abuse|compliance|unsubscribe|dpo|gdpr|press|media|publicrelations|pr|hr|jobs?|careers?|recruit\w*|hiring|billing|invoices?|payroll)\b/i;

// Mailboxes of private persons and internet providers: fine as an address for
// a small shop even though they are not on the shop's own domain.
const FREE_MAIL =
  /^(?:gmail\.com|googlemail\.com|hotmail\.[a-z.]+|outlook\.[a-z.]+|live\.[a-z.]+|msn\.com|yahoo\.[a-z.]+|icloud\.com|me\.com|proton\.me|protonmail\.com|gmx\.[a-z]+|telenet\.be|skynet\.be|proximus\.be|scarlet\.be|belgacom\.net|pandora\.be|tvcablenet\.be|ziggo\.nl|kpnmail\.nl|home\.nl|planet\.nl|xs4all\.nl|online\.nl)$/i;

// Which inbox to write to first (dashboard rank 0), then everything else.
const ROLE_PREFERRED =
  /^(?:info|contact|hello|hi|sales|office|enquiries|inquiries|enquiry|inquiry|business|team|mail|general|customerservice|customercare|service|support|kontakt|contacto|welkom|salon|receptie|afspraak|boeking|reservatie|secretariaat)\b/;

// Two-part public suffixes seen on the web; enough for "registrable domain".
const TWO_PART_SUFFIX = new Set([
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.nz", "co.za", "com.br", "com.tr", "co.jp", "com.mx", "co.in",
]);

export function registrableDomain(host: string): string {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  return TWO_PART_SUFFIX.has(lastTwo) ? parts.slice(-3).join(".") : lastTwo;
}

function brandOf(domain: string): string {
  return domain.split(".")[0] ?? "";
}

// Words many unrelated businesses share; they never prove two domains belong
// together ("kapsalon-lowet.be" and "kapsalonx.be" are different shops).
const GENERIC_WORDS =
  /restaurant|ristorante|brasserie|bakkerij|bakker|patisserie|kapsalon|kapper|coiffure|salon|hairstudio|studio|hair|beauty|tandarts|dental|loodgieter|garage|hotel|cafe|shop|winkel|groep|group|belgium|belgie|online|service|info|contact|antwerpen|brussel|bruxelles|gent|leuven|mechelen|brugge|hasselt|genk|limburg|maaseik|tongeren|turnhout|kortrijk|oostende|aalst|liege|namur|charleroi|vlaanderen|maastricht|amsterdam|rotterdam/g;
// A sister domain is never a web/marketing company: they carry the client's
// town in their name too ("webdesign-hasselt.be" for a Hasselt salon).
const AGENCY_WORDS = /web|design|digital|media|agency|agentur|marketing|creative|solutions|hosting|seo|site|pixel|studio|ict|soft/;
const MIN_SHARED_NAME = 5;

function distinctiveName(domain: string): string {
  return brandOf(registrableDomain(domain)).replace(/[^a-z]/g, "").replace(GENERIC_WORDS, " ");
}

/**
 * The two domains share a distinctive part of the name: restaurantgusto.be
 * and gustocarbon.be ("gusto"), bakkerij-baeten.be and bakker-baeten.be
 * ("baeten"). A business with a second domain, not a web agency's address.
 */
function sharesName(emailDomain: string, site: string): boolean {
  if (AGENCY_WORDS.test(brandOf(registrableDomain(emailDomain)))) return false;
  const a = distinctiveName(emailDomain);
  const b = distinctiveName(site);
  for (const part of a.split(" ")) {
    for (let i = 0; i + MIN_SHARED_NAME <= part.length; i++) {
      if (b.includes(part.slice(i, i + MIN_SHARED_NAME))) return true;
    }
  }
  return false;
}

/**
 * The email's domain is one of the site's own (twinsinhair.be, or
 * twinsinhair.com). `sites` holds every domain the business answers to: the one
 * we landed on and the one we were asked for (a renamed business redirects the
 * old domain to the new one and keeps writing from the old).
 */
function isOnDomain(emailDomain: string, sites: string | readonly string[]): boolean {
  const e = registrableDomain(emailDomain);
  return (typeof sites === "string" ? [sites] : sites).some(
    (site) => !!site && (e === site || (brandOf(e).length >= 4 && brandOf(e) === brandOf(site))),
  );
}

function roleRank(email: string): number {
  const local = email.split("@")[0].replace(/\./g, "");
  return ROLE_PREFERRED.test(local) ? 0 : 1;
}

function cleanEmail(raw: string): string {
  return raw.trim().replace(/^[.,;:<>()[\]"'\s]+|[.,;:<>()[\]"'\s]+$/g, "").toLowerCase();
}

/**
 * Plausible addresses for one site, best first. `site` is the registrable
 * domain(s) of the page we read them from; for social profile pages (`anyOk`)
 * there is no domain to compare, so every plausible address stays.
 */
export function rankEmails(raw: string[], site: string | readonly string[], anyOk = false): string[] {
  const seen = new Set<string>();
  const kept: { email: string; own: boolean; order: number }[] = [];
  raw.forEach((value, order) => {
    const email = cleanEmail(value);
    if (!EMAIL_RE.test(email) || EMAIL_NOISE.test(email) || seen.has(email)) return;
    const [local, domain] = email.split("@");
    if (JUNK_DOMAINS.has(domain) || JUNK_LOCAL_PART.test(local) || DROP_LOCAL_PART.test(local)) return;
    if (!/^[a-z]{2,8}$/.test(domain.split(".").pop() ?? "")) return;
    const own = isOnDomain(domain, site);
    // Someone else's mailbox (a web agency in the footer, a template) is not
    // the business unless it is a private/ISP mailbox or a sister domain.
    const sister =
      !own && (typeof site === "string" ? [site] : site).some((s) => !!s && sharesName(domain, s));
    if (!own && !sister && !anyOk && !FREE_MAIL.test(domain)) return;
    seen.add(email);
    kept.push({ email, own, order });
  });
  kept.sort(
    (a, b) =>
      Number(b.own) - Number(a.own) || roleRank(a.email) - roleRank(b.email) || a.order - b.order,
  );
  return kept.map((k) => k.email);
}

// Hardcoded fallback paths to probe when (a) the homepage had no usable
// emails AND (b) discovered link scan didn't find a contact-page link. Many
// sites have /contact in their sitemap but only expose it via a JS-only mobile
// menu or a footer that loads lazily — link discovery misses it but the path
// itself exists. Probed in priority order; we stop at the first hit.
const HARDCODED_CONTACT_PATHS = [
  "/contact",
  "/contact/",
  "/contacten",        // nl
  "/contacten/",
  "/contact-us",
  "/contact-us/",
  "/contactus",
  "/kontakt",          // de / pl
  "/contacto",         // es
  "/contacts",
  "/contattaci",       // it
  "/over-ons",         // nl "about us" — frequently has a contact block
  "/en/contact",
  "/nl/contact",
];

export async function findEmail(context: BrowserContext, url: string): Promise<string> {
  if (!url || !/^https?:\/\//i.test(url)) return "";
  if (/^https?:\/\/(?:www\.)?google\.[a-z.]+\/maps/i.test(url)) return "";

  const TIMED_OUT = "__timeout__";
  const result = await Promise.race([
    findEmailInner(context, url).catch((e) => {
      console.warn(`[email] threw for ${url}: ${(e as Error).message}`);
      return "";
    }),
    new Promise<string>((resolve) =>
      setTimeout(() => resolve(TIMED_OUT), PROSPECT_TOTAL_TIMEOUT_MS),
    ),
  ]);
  if (result === TIMED_OUT) {
    console.warn(`[email] timed out after ${PROSPECT_TOTAL_TIMEOUT_MS}ms — ${url}`);
    return "";
  }
  return result;
}

async function findEmailInner(context: BrowserContext, url: string): Promise<string> {
  const t0 = Date.now();
  // findEmail stops waiting after PROSPECT_TOTAL_TIMEOUT_MS; stop opening pages then too
  const pastDeadline = (): boolean => Date.now() - t0 > PROSPECT_TOTAL_TIMEOUT_MS;
  const tried = new Set<string>(); // dedupe across discovered + hardcoded paths
  const done = (email: string, via: string, site: string): string => {
    console.log(`[email] ${Date.now() - t0}ms ${email || "(none)"} via=${via} site=${site}  ${url.slice(0, 120)}`);
    return email;
  };

  // Strategy 1: homepage. Everything below works on where we really landed.
  const home = await visitAndExtract(context, url);
  tried.add(normalize(url));
  tried.add(normalize(home.finalUrl));

  let landed: URL;
  try {
    landed = new URL(home.finalUrl);
  } catch {
    return done("", "bad-url", "?");
  }
  if (BLOCKED_HOST.test(landed.hostname)) {
    // A Google redirect that did not resolve to the business's site.
    return done("", "blocked-host", landed.hostname);
  }
  const social = SOCIAL_HOST.test(landed.hostname);
  const site = registrableDomain(landed.hostname);
  // Domains this business answers to: where we landed, and what we were asked for.
  const owned = [site];
  try {
    const asked = new URL(url).hostname;
    if (!BLOCKED_HOST.test(asked) && registrableDomain(asked) !== site) owned.push(registrableDomain(asked));
  } catch {
    // keep the landed domain only
  }
  const ownsFirst = (list: string[]): boolean => list.length > 0 && isOnDomain(list[0].split("@")[1], owned);

  const found: string[] = [...home.emails];
  let ranked = rankEmails(found, owned, social);
  if (ranked.length > 0 && (social || ownsFirst(ranked))) {
    return done(ranked[0], "home", site);
  }

  // Strategy 2: same-site contact-page links discovered on home, sorted by
  // priority (contact > reach-us > about > imprint). Followed even when home
  // gave only an off-domain address, to look for one on the business's domain.
  for (const link of home.contactLinks.slice(0, MAX_DISCOVERED_LINK_FOLLOWS)) {
    if (pastDeadline()) return "";
    if (tried.has(normalize(link))) continue;
    tried.add(normalize(link));
    const sub = await visitAndExtract(context, link);
    found.push(...sub.emails);
    ranked = rankEmails(found, owned, social);
    if (ownsFirst(ranked)) {
      return done(ranked[0], "link", site);
    }
  }
  if (ranked.length > 0) return done(ranked[0], "fallback", site);

  // Strategy 3: hardcoded path probes on the business's own site. Catches
  // sites whose link discovery missed because the nav is JS-only / hamburger /
  // footer-injected. Never for social profiles.
  // Probe the landed host and, for a renamed/redirected site, the requested
  // host too (its old /contact page may still answer).
  if (!social) {
    const bases = [`${landed.protocol}//${landed.hostname}`];
    try {
      const asked = new URL(url);
      // Only for a real move to another domain, not for site.be -> www.site.be
      if (!BLOCKED_HOST.test(asked.hostname) && registrableDomain(asked.hostname) !== site) {
        bases.push(`${asked.protocol}//${asked.hostname}`);
      }
    } catch {
      // landed host only
    }
    for (const path of HARDCODED_CONTACT_PATHS) {
      for (const base of bases) {
        if (pastDeadline()) return "";
        const probe = `${base}${path}`;
        if (tried.has(normalize(probe))) continue;
        tried.add(normalize(probe));
        const sub = await visitAndExtract(context, probe);
        ranked = rankEmails(sub.emails, owned, false);
        if (ranked.length > 0) return done(ranked[0], `probe path=${path}`, site);
      }
    }
  }

  console.log(`[email] ${Date.now() - t0}ms (none) tried=${tried.size}pages site=${site}  ${url.slice(0, 120)}`);
  return "";
}

function normalize(u: string): string {
  // Used to dedupe URLs across discovery + hardcoded probes. We don't care
  // about trailing slashes / case for dedupe purposes.
  return u.toLowerCase().replace(/\/+$/, "");
}

interface ExtractResult {
  emails: string[];
  contactLinks: string[];
  /** Where the page really ended up after redirects. */
  finalUrl: string;
}

async function visitAndExtract(context: BrowserContext, url: string): Promise<ExtractResult> {
  const empty: ExtractResult = { emails: [], contactLinks: [], finalUrl: url };
  let page;
  try {
    page = await context.newPage();
    // Block heavy resource types — emails live in HTML, we don't need
    // images/fonts/css/media. Saves ~99% of proxy bandwidth per prospect.
    await page.route("**/*", (route) => {
      const t = route.request().resourceType();
      if (t === "image" || t === "media" || t === "font" || t === "stylesheet") {
        return route.abort();
      }
      return route.continue();
    });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: PAGE_TIMEOUT_MS });
    // Most agency sites inject their nav menu via JS after DOMContentLoaded.
    // Wait long enough for hydration so the contact-page <a> is in the DOM
    // when we read it.
    await page.waitForTimeout(POST_GOTO_SETTLE_MS);

    const finalUrl = page.url() || url;
    if (BLOCKED_HOST.test(new URL(finalUrl).hostname)) return { ...empty, finalUrl };

    const result = (await Promise.race([
      page.evaluate(() => {
        const emails = new Set<string>();
        const baseHost = location.hostname.replace(/^www\./, "");

        // 1. mailto: links
        document.querySelectorAll('a[href^="mailto:"]').forEach((a) => {
          const href = (a as HTMLAnchorElement).href;
          const m = href.match(/^mailto:([^?]+)/i);
          if (m && m[1]) {
            try {
              emails.add(decodeURIComponent(m[1]).trim());
            } catch {
              emails.add(m[1].trim());
            }
          }
        });

        // 2. Cloudflare email obfuscation (data-cfemail hex string)
        document.querySelectorAll("[data-cfemail]").forEach((el) => {
          const enc = el.getAttribute("data-cfemail") ?? "";
          if (enc.length < 4) return;
          const r = parseInt(enc.substring(0, 2), 16);
          if (Number.isNaN(r)) return;
          let decoded = "";
          for (let n = 2; n < enc.length; n += 2) {
            const c = parseInt(enc.substring(n, n + 2), 16) ^ r;
            if (Number.isNaN(c)) return;
            decoded += String.fromCharCode(c);
          }
          if (decoded.includes("@")) emails.add(decoded);
        });

        // 3. Plain-text email regex over visible body text, plus
        //    "name [at] domain [dot] be" / "(at)" / " at " spellings.
        const bodyText = document.body ? document.body.innerText : "";
        const re = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(bodyText)) !== null) emails.add(m[0]);
        const obf =
          /([a-zA-Z0-9._%+-]+)\s*(?:\[at\]|\(at\)|\s+at\s+)\s*([a-zA-Z0-9.-]+)\s*(?:\[dot\]|\(dot\)|\s+dot\s+)\s*([a-zA-Z]{2,24})/gi;
        while ((m = obf.exec(bodyText)) !== null) emails.add(`${m[1]}@${m[2]}.${m[3]}`);

        // 3b. Last resort, only when nothing was found: some sites keep the
        //     address in an attribute or script only (data-email, JSON-LD).
        if (emails.size === 0) {
          const html = document.documentElement ? document.documentElement.outerHTML : "";
          const reHtml = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,24}/g;
          while ((m = reHtml.exec(html)) !== null) emails.add(m[0]);
        }

        // 4. Same-site contact-page links (for follow-up crawl), scored by
        // how likely the destination is to contain emails. /contact-style
        // pages get followed first; /about, /imprint last.
        const matches: { href: string; score: number }[] = [];
        document.querySelectorAll("a[href]").forEach((a) => {
          const href = (a as HTMLAnchorElement).href;
          const text = (a.textContent ?? "").trim();
          if (!href || !/^https?:\/\//i.test(href)) return;
          try {
            if (new URL(href).hostname.replace(/^www\./, "") !== baseHost) return;
          } catch {
            return;
          }
          const blob = `${href} ${text}`.toLowerCase();
          let score = -1;
          if (/contact|kontakt|contacto|contacten|contattaci/.test(blob)) score = 3;
          else if (/reach.?us|get.?in.?touch/.test(blob)) score = 2;
          else if (/over.?ons|nosotros/.test(blob)) score = 1;
          else if (/about|imprint|impressum|legal/.test(blob)) score = 0;
          if (score >= 0) matches.push({ href, score });
        });
        matches.sort((a, b) => b.score - a.score);
        const seen = new Set<string>();
        const contactLinks: string[] = [];
        for (const mt of matches) {
          if (seen.has(mt.href)) continue;
          seen.add(mt.href);
          contactLinks.push(mt.href);
          if (contactLinks.length >= 8) break;
        }

        return { emails: Array.from(emails), contactLinks };
      }),
      new Promise((resolve) => setTimeout(() => resolve({ emails: [], contactLinks: [] }), 6_000)),
    ])) as { emails: string[]; contactLinks: string[] };

    return { ...result, finalUrl };
  } catch {
    return empty;
  } finally {
    if (page) await page.close({ runBeforeUnload: false }).catch(() => {});
  }
}

export async function findEmailsConcurrent<T extends { url: string }>(
  context: BrowserContext,
  items: T[],
  concurrency = 5,
): Promise<string[]> {
  const out: string[] = new Array(items.length).fill("");
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    const settled = await Promise.allSettled(chunk.map((item) => findEmail(context, item.url)));
    for (let j = 0; j < settled.length; j++) {
      const r = settled[j];
      out[i + j] = r.status === "fulfilled" ? r.value : "";
      if (r.status === "rejected") {
        console.warn(`[email] rejected (unexpected) for ${chunk[j].url}: ${(r.reason as Error)?.message ?? r.reason}`);
      }
    }
  }
  return out;
}
