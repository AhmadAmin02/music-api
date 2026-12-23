// PO token murni Node.js (bgutils-js + jsdom).
// Menjalankan script BotGuard dari Google di proses server.
import { BotGuardClient } from "bgutils-js/botguard";
import { WebPoMinter } from "bgutils-js/webpo";
import { buildURL, getHeaders, USER_AGENT } from "bgutils-js/utils";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!DOCTYPE html><html><head></head><body></body></html>", {
  url: "https://www.youtube.com/", referrer: "https://www.youtube.com/", userAgent: USER_AGENT
});
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document,
  location: dom.window.location, origin: dom.window.origin
});
if (!Reflect.has(globalThis, "navigator")) {
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator });
}

async function createMinter(yt) {
  const { bg_challenge: c } = await yt.getAttestationChallenge("ENGAGEMENT_TYPE_UNBOUND");
  if (!c) throw new Error("Challenge BotGuard tidak didapat");
  const path = c.interpreter_url.private_do_not_access_or_else_trusted_resource_url_wrapped_value;
  new Function(await (await fetch(`https:${path}`)).text())();

  const bg = await BotGuardClient.create({
    program: c.program, globalName: c.global_name, globalObject: globalThis
  });
  const webPoSignalOutput = [];
  const snapshot = await bg.snapshot({ webPoSignalOutput });
  const res = await fetch(buildURL("GenerateIT", true), {
    method: "POST", headers: getHeaders(),
    body: JSON.stringify(["O43z0dpjhgX20SCx4KAo", snapshot])
  });
  const [integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken] = await res.json();
  const minter = await WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold, websafeFallbackToken },
    webPoSignalOutput
  );
  return { minter, exp: Date.now() + (estimatedTtlSecs || 3600) * 900 };
}

let pending, expires = 0;
export async function poToken(yt, videoId) {
  if (!pending || Date.now() > expires) {
    expires = Date.now() + 60_000;
    pending = createMinter(yt).then((m) => { expires = m.exp; return m; })
      .catch((e) => { pending = null; throw e; });
  }
  return (await pending).minter.mintAsWebsafeString(videoId);
}