import assert from "node:assert/strict";
import { test } from "node:test";
import { isBot } from "../src/bots.ts";

const CHROME = "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";

test("a visitor that says it is a program is a bot", () => {
  for (const name of [
    `Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) ${CHROME} Mobile Safari/537.36 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)`,
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
    "Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.0.0 Safari/537.36",
    "Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)",
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
    `Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot)`,
    `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36`,
    `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${CHROME} Safari/537.36 Chrome-Lighthouse`,
    `Mozilla/5.0 (X11; Linux x86_64) ${CHROME} Safari/537.36 PlayStore-Google`,
    "Mozilla/5.0 (Linux; Android 10) Google-Read-Aloud",
    "Google",
    "SiteCheckBot/0.2 (read-only GET; robots.txt respected)",
    "page-survey/1.1 (reads a few pages, once; obeys robots.txt)",
  ])
    assert.equal(isBot(name), true, name);
});

test("a browser that a person uses is not", () => {
  for (const name of [
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36`,
    `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROME} Safari/537.36 Edg/159.0.0.0`,
    `Mozilla/5.0 (Linux; Android 10; K) ${CHROME} Mobile Safari/537.36`,
    // Phones by Cubot and by Google.
    `Mozilla/5.0 (Linux; Android 9; CUBOT X19) ${CHROME} Mobile Safari/537.36`,
    `Mozilla/5.0 (Linux; Android 9; CUBOT_X19) ${CHROME} Mobile Safari/537.36`,
    `Mozilla/5.0 (Linux; Android 14; Google Pixel 8) ${CHROME} Mobile Safari/537.36`,
    "Mozilla/5.0 (Android 14; Mobile; rv:150.0) Gecko/150.0 Firefox/150.0",
    `${IPHONE} Version/27.3.1 Mobile/15E148 Safari/604.1`,
    // Browsers inside other apps.
    `${IPHONE} Mobile/15E148 Safari Line/26.20.0 LIFF`,
    `${IPHONE} Mobile/24C101 Instagram 460.0.0.34.63 (iPhone17,3; iOS 27_3_1; ja_JP; ja; scale=3.00; 1179x2556; IABMV/1; 1144609474) NW/1 Safari/604.1`,
    `${IPHONE} Mobile/15E148 Version/27.3.1 YJApp-IOS jp.co.yahoo.ipn.appli/4.178.5`,
    `${IPHONE} GSA/400.0.0 Mobile/15E148 Safari/604.1`,
    `${IPHONE} Mobile/15E148 KAKAOTALK 26.1.0`,
    `${IPHONE} Mobile/15E148 [FBAN/FBIOS;FBAV/500.0.0;FBDV/iPhone17,3]`,
    // Apps.
    "okhttp/4.12.0",
    "ExampleApp/1 CFNetwork/3860.100.1 Darwin/27.0.0",
    "",
  ])
    assert.equal(isBot(name), false, name);
});
