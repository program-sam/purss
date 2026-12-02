import test from "node:test";
import assert from "node:assert/strict";
import { common } from "@purss/translations/common";
import { DISTRIBUTION, STORE_LISTINGS, publishedStores } from "./distribution.ts";
import type { StoreId } from "./distribution.ts";

test("only the stores that have a listing become buttons, and setting one address is enough for its button", () => {
  const listed = (ids: readonly StoreId[]) => ids.filter((id) => STORE_LISTINGS[id] !== null);
  assert.deepEqual(publishedStores("extension").map((s) => s.id), listed(DISTRIBUTION.extension.stores));
  assert.deepEqual(publishedStores("mobile").map((s) => s.id), listed(DISTRIBUTION.mobile.stores));
  const none = Object.fromEntries(Object.keys(STORE_LISTINGS).map((id) => [id, null])) as Record<StoreId, string | null>;
  const firefoxOnly = { ...none, firefox: "https://addons.mozilla.org/firefox/addon/x/" };
  assert.deepEqual(publishedStores("extension", none), []);
  assert.deepEqual(publishedStores("extension", firefoxOnly), [{ id: "firefox", name: common.distribution.stores.firefox, url: "https://addons.mozilla.org/firefox/addon/x/" }]);
  assert.deepEqual(publishedStores("mobile", firefoxOnly), []);
});
