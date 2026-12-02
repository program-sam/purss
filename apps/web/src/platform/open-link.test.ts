import test from "node:test";
import assert from "node:assert/strict";
import { readOpenLink } from "./open-link.ts";

const item = "itm_0123456789abcdefghjkmnpqrs";
const source = "src_0123456789abcdefghjkmnpqrs";

test("a widget's link and a notification's link are read the same way, and only ever navigate", () => {
  assert.deepEqual(readOpenLink(`purss://open?item=${item}`), { itemId: item, sourceId: null, list: null, cardId: null }, "a widget's row");
  assert.deepEqual(readOpenLink(`purss://open?item=${item}&source=${source}`), { itemId: item, sourceId: source, list: null, cardId: null }, "a notification");
  assert.deepEqual(readOpenLink("purss://open"), { itemId: null, sourceId: null, list: null, cardId: null }, "Home");
  assert.deepEqual(readOpenLink(`purss://open/?item=${item}#x`), { itemId: item, sourceId: null, list: null, cardId: null });
  assert.deepEqual(readOpenLink(`PURSS://open?item=${item}&dialog=delete`), { itemId: item, sourceId: null, list: null, cardId: null }, "other parameters do nothing");
  assert.deepEqual(readOpenLink(`purss://open/?source=${source}&action=delete`), { itemId: null, sourceId: source, list: null, cardId: null });
  for (const bad of ["../x", "", "a%2Fb", `${item}x`, "javascript:alert(1)"]) {
    assert.deepEqual(readOpenLink(`purss://open?item=${bad}&source=${bad}`), { itemId: null, sourceId: null, list: null, cardId: null }, bad);
  }
  assert.equal(readOpenLink(`purss://connect?item=${item}`), null);
  assert.equal(readOpenLink(`https://evil.example/open?item=${item}`), null);
});

test("a notification that something was sent opens its card, by id and nothing more", () => {
  const card = "crd_0123456789abcdefghjkmnpqrs";
  assert.deepEqual(readOpenLink(`purss://open?card=${card}`), { itemId: null, sourceId: null, list: null, cardId: card });
  assert.deepEqual(readOpenLink(`purss://open?card=${card}&note=hello&url=https://evil.example`), { itemId: null, sourceId: null, list: null, cardId: card }, "the link carries no text");
  for (const bad of ["../x", "", "crd_1", `${card}x`, "javascript:alert(1)"]) assert.equal(readOpenLink(`purss://open?card=${encodeURIComponent(bad)}`)?.cardId, null, bad);
});

test("a panel's heading names its list; anything that isn't one is dropped", () => {
  for (const list of ["toread", "tolisten", "new", "collection:col_0123456789abcdefghjkmnpqrs", "source:src_0123456789abcdefghjkmnpqrs"]) {
    assert.deepEqual(readOpenLink(`purss://open?list=${encodeURIComponent(list)}`), { itemId: null, sourceId: null, list, cardId: null }, list);
  }
  for (const bad of ["basket:bsk_1", "collection:../x", "toread&x", "settings", ""]) {
    assert.deepEqual(readOpenLink(`purss://open?list=${encodeURIComponent(bad)}`), { itemId: null, sourceId: null, list: null, cardId: null }, bad);
  }
});
