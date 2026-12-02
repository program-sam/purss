import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeBody, isFeedKind, parseContentType, sniffContent } from "./content-type.ts";

test("what a body really is: the body decides, whatever the content type says", () => {
  assert.equal(sniffContent(Buffer.from('<?xml version="1.0"?><rss version="2.0"><channel/></rss>')), "rss");
  assert.equal(sniffContent(Buffer.from('\uFEFF  <feed xmlns="http://www.w3.org/2005/Atom"/>')), "atom");
  assert.equal(sniffContent(Buffer.from('<rdf:RDF xmlns:rdf="x"/>')), "rdf");
  assert.equal(sniffContent(Buffer.from('{"version":"https://jsonfeed.org/version/1.1","items":[]}')), "jsonfeed");
  assert.equal(sniffContent(Buffer.from('{"a":1}')), "json");
  assert.equal(sniffContent(Buffer.from("<!DOCTYPE html><html><head></head></html>")), "html");
  assert.equal(sniffContent(Buffer.from("<!-- c --><!DOCTYPE html PUBLIC 'x'><HTML>")), "html");
  assert.equal(sniffContent(Buffer.from("<?xml version='1.0'?><opml><head/><body/></opml>")), "xml");
  assert.equal(sniffContent(Buffer.from("<?xml version='1.0'?><html xmlns='http://www.w3.org/1999/xhtml'><body/></html>"), "application/xhtml+xml"), "html");
  assert.equal(sniffContent(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])), "binary");
  assert.equal(sniffContent(Buffer.from("just some words")), "text");
  assert.equal(isFeedKind("rss") && isFeedKind("jsonfeed") && !isFeedKind("html"), true);
});

test("content types are read case-insensitively and a body is decoded by the charset it names", () => {
  assert.deepEqual(parseContentType('Text/HTML; Charset="UTF-8"'), { mediaType: "text/html", charset: "utf-8" });
  assert.deepEqual(parseContentType(undefined), { mediaType: "", charset: null });
  assert.equal(decodeBody(Buffer.from("café", "latin1"), "text/html; charset=iso-8859-1"), "café");
  assert.equal(decodeBody(Buffer.from('<meta charset="windows-1252">caf\xe9', "latin1")), '<meta charset="windows-1252">café');
  assert.equal(decodeBody(Buffer.from("plain"), "text/plain; charset=nonsense-xyz"), "plain");
});
