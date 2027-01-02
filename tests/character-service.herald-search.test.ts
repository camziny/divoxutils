import test from "node:test";
import assert from "node:assert/strict";
import { fetchCharacterDetails } from "../src/server/services/characterService";

test("fetchCharacterDetails sends an encoded, uncached Herald search", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ results: [{ name: "Kenco" }] })
  );

  const result = await fetchCharacterDetails("Ken & co", "ywain");

  const [url, init] = fetchMock.mock.calls[0].arguments;
  const requestUrl = new URL(String(url));
  assert.equal(
    requestUrl.origin + requestUrl.pathname,
    "https://api.camelotherald.com/character/search"
  );
  assert.deepEqual(Object.fromEntries(requestUrl.searchParams), {
    name: "Ken & co",
    cluster: "ywain",
  });
  assert.equal(init?.cache, "no-store");
  assert.deepEqual(result, { results: [{ name: "Kenco" }] });
});

test("fetchCharacterDetails throws when the Herald returns an error status", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ results: [] }, { status: 500 })
  );

  await assert.rejects(fetchCharacterDetails("Kenco", "ywain"), /Status code: 500/);
});
