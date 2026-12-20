// Runs an email finder module over a list of websites with a local Chrome and
// prints what it returns.
//
//   npx tsx scripts/email-bench.ts <module path> <urls.json> <out.json>
//
// Uses a throwaway Chrome profile, no proxy. Nothing is written to the project.
import { chromium } from "patchright";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [modulePath, urlsPath, outPath] = process.argv.slice(2);
if (!modulePath || !urlsPath || !outPath) {
  console.error("usage: tsx scripts/email-bench.ts <module> <urls.json> <out.json>");
  process.exit(2);
}

const mod = await import(pathToFileURL(resolve(modulePath)).href);
const urls: string[] = JSON.parse(readFileSync(urlsPath, "utf8"));

const chromePath = process.env.CHROME_PATH ?? "C:/Program Files/Google/Chrome/Application/chrome.exe";
const profile = mkdtempSync(join(tmpdir(), "email-bench-"));
const context = await chromium.launchPersistentContext(profile, {
  executablePath: chromePath,
  headless: true,
  locale: "en-BE",
  timezoneId: "Europe/Brussels",
});

const t0 = Date.now();
const emails: string[] = await mod.findEmailsConcurrent(
  context,
  urls.map((url) => ({ url })),
  3,
);
await context.close();

const rows = urls.map((url, i) => ({ url, email: emails[i] ?? "" }));
writeFileSync(outPath, JSON.stringify(rows, null, 2));
console.log(`\nDONE ${rows.length} sites in ${Math.round((Date.now() - t0) / 1000)}s, ${rows.filter((r) => r.email).length} with an email`);
