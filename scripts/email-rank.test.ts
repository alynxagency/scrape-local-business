// Offline checks for the email ranking. Run: npx tsx --test scripts/email-rank.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { rankEmails, registrableDomain } from "../src/email.ts";

test("registrable domain", () => {
  assert.equal(registrableDomain("www.twinsinhair.be"), "twinsinhair.be");
  assert.equal(registrableDomain("shop.example.co.uk"), "example.co.uk");
});

test("the business's own domain wins over other addresses", () => {
  const out = rankEmails(["jan@gmail.com", "info@twinsinhair.be", "press@twinsinhair.be"], "twinsinhair.be");
  assert.deepEqual(out, ["info@twinsinhair.be", "jan@gmail.com"]);
});

test("info@ ranks before a personal name on the same domain", () => {
  assert.equal(rankEmails(["kim@hairbykim.be", "info@hairbykim.be"], "hairbykim.be")[0], "info@hairbykim.be");
});

test("google and maps addresses never count", () => {
  assert.deepEqual(rankEmails(["press@google.com", "info@maps.com"], "google.com"), []);
  assert.deepEqual(rankEmails(["info@maps.com"], "salon.be"), []);
});

test("another company's mailbox (web agency footer) is dropped", () => {
  assert.deepEqual(rankEmails(["info@webagency.be"], "salon.be"), []);
});

test("private and provider mailboxes are kept as a fallback", () => {
  assert.deepEqual(rankEmails(["salon@telenet.be"], "salon.be"), ["salon@telenet.be"]);
});

test("a .com sibling of the same brand is the business", () => {
  assert.deepEqual(rankEmails(["info@twinsinhair.com"], "twinsinhair.be"), ["info@twinsinhair.com"]);
});

test("placeholders, images and unusable mailboxes are dropped", () => {
  const junk = ["user@example.com", "logo@2x.png", "noreply@salon.be", "privacy@salon.be", "press@salon.be", "x@sentry.io"];
  assert.deepEqual(rankEmails(junk, "salon.be"), []);
});

test("a renamed business keeps its old domain's address", () => {
  // asked for kapntap.be, landed on venneschaar.be
  assert.deepEqual(rankEmails(["info@kapntap.be"], ["venneschaar.be", "kapntap.be"]), ["info@kapntap.be"]);
  assert.deepEqual(rankEmails(["info@kapntap.be"], "venneschaar.be"), []);
});

test("a sister domain sharing the business name is kept", () => {
  assert.deepEqual(rankEmails(["info@gustocarbon.be"], "restaurantgusto.be"), ["info@gustocarbon.be"]);
  assert.deepEqual(rankEmails(["info@bakker-baeten.be"], "bakkerij-baeten.be"), ["info@bakker-baeten.be"]);
  // own domain still wins
  assert.equal(rankEmails(["info@gustocarbon.be", "info@restaurantgusto.be"], "restaurantgusto.be")[0], "info@restaurantgusto.be");
});

test("sharing only a trade word is not enough", () => {
  assert.deepEqual(rankEmails(["info@kapsalonx.be"], "kapsalon-lowet.be"), []);
  assert.deepEqual(rankEmails(["visit@genk.be"], "visitgenk.be"), []);
  assert.deepEqual(rankEmails(["info@webdesign-hasselt.be"], "restaurantgusto.be"), []);
  // a local agency shares the town, not the business
  assert.deepEqual(rankEmails(["info@webdesign-hasselt.be"], "kapper-hasselt.be"), []);
  assert.deepEqual(rankEmails(["info@genkmedia.be"], "bakkerij-genk.be"), []);
  assert.deepEqual(rankEmails(["hallo@hasseltweb.be"], "hasseltkapsalon.be"), []);
});

test("social profile pages accept any plausible address", () => {
  assert.deepEqual(rankEmails(["contact@mijnsalon.be"], "facebook.com", true), ["contact@mijnsalon.be"]);
});
