import test from "node:test";
import assert from "node:assert/strict";
import { Haystack, hasPhrase } from "./text-match.ts";

const has = (value: string, text: string, o: { wholeWords?: boolean; matchCase?: boolean } = {}) =>
  hasPhrase(new Haystack(text), { value, wholeWords: o.wholeWords ?? true, matchCase: o.matchCase ?? false });
const all = (rows: [string, string, boolean][], o = {}) => { for (const [value, text, found] of rows) assert.equal(has(value, text, o), found, `"${value}" in "${text}"`); };

test("a word is found whole, in any case or accent", () => all([
  ["football", "Football transfer news", true], ["football", "A long FOOTBALL weekend", true], ["football", "Footballers' wives", false], ["foot", "Football", false],
  ["café", "Cafe culture", true], ["cafe", "Café culture", true], ["cafe", "Café society", true], ["strasse", "Straße", true], ["Straße", "STRASSE", true],
  ["сегодня", "СЕГОДНЯ в городе", true], ["мой", "Мои друзья", false], ["σας", "ΣΑΣ", true], ["ελλάδα", "Ελλαδα", false], ["Μαΐου", "ΜΑΪ́ΟΥ", true],
  ["don", "Don't", true], ["don't", "Don’t stop", true], ["2024", "Budget 2024", true], ["bake", "𝐛ake", false], ["bake", "baker bake", true], ["कल", "काला", false], ["कल", "कल की बात", true],
  ["", "anything", false],
]));

test("whole words off finds the text anywhere", () => {
  all([["foot", "Football", true], ["sale", "Sales", true], ["sale", "wholesale", true], ["sail", "Sales", false]], { wholeWords: false });
  assert.equal(has("sale", "Sales"), false);
});

test("match case tells capitals and accents apart", () => all([
  ["US", "The US votes", true], ["US", "Tell us more", false], ["WHO", "Who knows", false], ["café", "Cafe", false], ["café", "café", true], ["IT", "ITV", false],
], { matchCase: true }));

test("a phrase's words stand next to each other, apart by anything that isn't a letter or digit", () => all([
  ["bake off", "The great Bake Off recap", true], ["bake off", "The bake-off", true], ["bake off", "bake🎂off", true], ["bake off", "bakeoff", false], ["bake off", "Bake sale off the street", false],
  ["a b c", "a b cc a b c", true], ["a b c", "a b cc a bb c", false], ["bake  off ", "bake\n\toff", true],
]));

test("symbols and emoji are found as typed", () => all([
  ["C++", "Modern C++ tips", true], ["C++", "Vitamin C", false], ["C#", "C# 14", true], ["#ai", "More #AI news", true], ["R & D", "R & D budget", true], ["R & D", "R and D", false],
  ["❤", "I ❤️ RSS", true], ["🎮", "New 🎮 games", true], ["AT&T", "AT&T outage", true], [".NET", "ASP.NET Core", true],
]));

test("languages without spaces between words are searched inside them", () => all([
  ["選挙", "参議院選挙の結果", true], ["AI", "生成AIが変える", true], ["เลือกตั้ง", "ผลการเลือกตั้งทั่วไป", true], ["선거", "선거가 시작됐다", true], ["選挙", "経済の話", false], ["AI", "生成AIS", false],
]));

test("Arabic is folded as search folds it", () => all([
  ["المدينة", "الكتاب،المدينة", true], ["مدينة", "الكتاب؛ المدينة", true], ["كتاب", "الكِتَابُ الجَدِيدُ", true], ["حديقة", "الكتاب،المدينة", false], ["٢٠٢٤", "Budget 2024", true],
]));

test("a hostile text and phrase stay cheap", () => {
  const start = process.hrtime.bigint();
  has("! ".repeat(90) + "x", "! ".repeat(100_000));
  has("!".repeat(190) + " x", "!".repeat(1_000_000));
  has("a".repeat(199) + "b", "a".repeat(1_000_000), { wholeWords: false });
  assert.ok(Number(process.hrtime.bigint() - start) / 1e6 < 10_000);
});
