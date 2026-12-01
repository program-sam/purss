import test from "node:test";
import assert from "node:assert/strict";
import { caselessKey, categoryName, nameOfSpellings } from "./categories.ts";

test("a category is shown with capitalised first letters, whatever its feed wrote", () => {
  for (const [written, shown] of [
    ["climate", "Climate"], ["BOOK REVIEW", "Book Review"], ["Earth science", "Earth Science"], ["machine learning & AI", "Machine Learning & AI"],
    ["early-career researchers", "Early-Career Researchers"], ["Earth's crust", "Earth's Crust"], ["ISSUE INFORMATION ‐ EDITORIAL BOARD", "Issue Information ‐ Editorial Board"],
    ["history of science", "History of Science"], ["the arts", "The Arts"], ["kunst en cultuur", "Kunst en Cultuur"], ["arts/culture (new)", "Arts/Culture (New)"],
    ["El Niño-Southern Oscillation (ENSO)", "El Niño-Southern Oscillation (ENSO)"], ["économie", "Économie"], ["новости", "Новости"], ["  two   spaces ", "Two Spaces"],
    ["NASA", "NASA"], ["AI", "AI"], ["iPhone", "iPhone"], ["cs.AI", "cs.AI"], ["SAR & inSAR", "SAR & inSAR"], ["COMMENT", "Comment"],
    ["選挙", "選挙"], ["ახალი", "ახალი"], ["🎮 games", "🎮 Games"], ["c++", "C++"], ["2026", "2026"],
  ] as const) assert.equal(categoryName(written), shown);
});

test("spellings of one category are named after the one that says most about its capitals", () => {
  const name = (o: Record<string, number>) => nameOfSpellings(new Map(Object.entries(o)));
  assert.equal(name({ climate: 12, Climate: 5 }), "Climate");
  assert.equal(name({ "RESEARCH ARTICLE": 52, "Research Article": 144 }), "Research Article");
  assert.equal(name({ "ORIGINAL ARTICLE": 29, "Original Article": 5 }), "Original Article");
  assert.equal(name({ jfs: 28, JFS: 8 }), "JFS");
  assert.equal(name({ NEWS: 9, News: 1 }), "News");
  assert.equal(name({ ai: 3 }), "Ai");
});

test("case, Unicode form and spacing don't tell categories apart; anything else does", () => {
  assert.equal(caselessKey("Book  Review "), caselessKey("BOOK REVIEW"));
  assert.equal(caselessKey("Café"), caselessKey("café"));
  for (const c of ["ışık", "straße", "GROẞHANDEL", "İstanbul", "ΣΑΣ", "ახალი", "ǆ"]) assert.equal(caselessKey(categoryName(c)), caselessKey(c), "a category is found by the name it is shown by");
  assert.equal(caselessKey("GROẞHANDEL"), caselessKey("Großhandel"));
  for (let code = 0x41; code < 0xd800; code++) {
    const c = String.fromCharCode(code);
    if (!/^\p{L}$/u.test(c)) continue;
    for (const word of [`${c}ab`, `a${c}b`, `AB${c}ABC`]) assert.equal(caselessKey(categoryName(word)), caselessKey(word), `U+${code.toString(16)}`);
  }
  assert.notEqual(caselessKey("cafe"), caselessKey("café"));
});
