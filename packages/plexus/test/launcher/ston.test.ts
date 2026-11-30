import { describe, expect, it } from "vitest";
import {
  firstObjectOpen,
  listElements,
  objectFields,
  objectOpenings,
  stonFields,
  stringValue,
  symbolValue,
  urlValue,
} from "../../src/launcher/ston.js";

describe("reading STON", () => {
  it("finds the first object outside any string", () => {
    const source = "'a { in a string' PhLImage { #name : 'x' }";

    expect(firstObjectOpen(source)).toBe(source.indexOf("PhLImage {") + "PhLImage ".length);
    expect(firstObjectOpen("'only { a string'")).toBe(-1);
  });

  it("finds every object of a class, nested ones included, and none named in a string", () => {
    const source = [
      "OrderedCollection [",
      "\tPhLRemoteTemplate { #name : 'PhLLocalTemplate { not one }' },",
      "\tPhLLocalTemplate { #inner : PhLRemoteTemplate { } }",
      "]",
    ].join("\n");

    const openings = objectOpenings(source, /PhL\w*Template/);

    expect(openings).toHaveLength(3);
    expect(openings.map((open) => source[open])).toEqual(["{", "{", "{"]);
    expect(openings[0]).toBe(source.indexOf("PhLRemoteTemplate {") + "PhLRemoteTemplate ".length);
  });

  it("reads the fields of an object, compact or pretty-printed, as their source", () => {
    const compact = "PhLImage{#name:'it''s',#pharoVersion:'140'}";
    const pretty = [
      "PhLImage {",
      "\t#originTemplate : PhLRemoteTemplate {",
      "\t\t#name : 'Pharo 14.0, 64bit',",
      "\t\t#url : URL [ 'https://files.pharo.org/image/140/latest-64.zip' ]",
      "\t},",
      "\t#launchConfigurations : OrderedCollection [ ],",
      "\t#unknown : SomethingNew { #a : 1 }",
      "}",
    ].join("\n");

    expect(stonFields(compact, firstObjectOpen(compact))).toEqual(
      new Map([
        ["name", "'it''s'"],
        ["pharoVersion", "'140'"],
      ]),
    );
    const fields = stonFields(pretty, firstObjectOpen(pretty));
    expect([...fields.keys()]).toEqual(["originTemplate", "launchConfigurations", "unknown"]);
    expect(fields.get("launchConfigurations")).toBe("OrderedCollection [ ]");
    expect(objectFields(fields.get("originTemplate"))?.get("name")).toBe("'Pharo 14.0, 64bit'");
  });

  it("reads an object's fields only from an object", () => {
    expect(objectFields("PhLRemoteTemplate { #name : 'x' }")?.get("name")).toBe("'x'");
    expect(objectFields("'PhLRemoteTemplate { #name : 1 }'")).toBeUndefined();
    expect(objectFields("[ 1, 2 ]")).toBeUndefined();
    expect(objectFields(undefined)).toBeUndefined();
  });

  it("reads a string, its doubled quotes as one", () => {
    expect(stringValue("'it''s here'")).toBe("it's here");
    expect(stringValue("''")).toBe("");
    expect(stringValue("#symbol")).toBeUndefined();
    expect(stringValue("'unclosed")).toBeUndefined();
    expect(stringValue(undefined)).toBeUndefined();
  });

  it("reads a URL written as a URL or as a plain string", () => {
    const url = "https://files.pharo.org/image/140/latest-64.zip";

    expect(urlValue(`URL [ '${url}' ]`)).toBe(url);
    expect(urlValue(`URL['${url}']`)).toBe(url);
    expect(urlValue(`'${url}'`)).toBe(url);
    expect(urlValue("ZnUrl { #scheme : #https, #host : 'files.pharo.org' }")).toBeUndefined();
    expect(urlValue(undefined)).toBeUndefined();
  });

  it("reads a symbol, plain or quoted", () => {
    expect(symbolValue("#URLGroup")).toBe("URLGroup");
    expect(symbolValue("#at:put:")).toBe("at:put:");
    expect(symbolValue("#'with space'")).toBe("with space");
    expect(symbolValue("#'it''s'")).toBe("it's");
    expect(symbolValue("'URLGroup'")).toBeUndefined();
    expect(symbolValue(undefined)).toBeUndefined();
  });

  it("reads the elements of a list, plain or of a class, as their source", () => {
    const sources = [
      "[",
      "\tPhLTemplateGroupSource {",
      "\t\t#type : #URLGroup,",
      "\t\t#name : 'Official distributions, stable',",
      "\t\t#templates : [ PhLTemplateSource { #type : #URL } ]",
      "\t},",
      "\t'a string, with a comma',",
      "\t#symbol",
      "]",
    ].join("\n");

    const elements = listElements(sources);

    expect(elements).toHaveLength(3);
    expect(symbolValue(objectFields(elements[0])?.get("type"))).toBe("URLGroup");
    expect(listElements(objectFields(elements[0])?.get("templates"))).toEqual(["PhLTemplateSource { #type : #URL }"]);
    expect(elements.slice(1)).toEqual(["'a string, with a comma'", "#symbol"]);
    expect(listElements("OrderedCollection [ 'a', 'b' ]")).toEqual(["'a'", "'b'"]);
    expect(listElements("OrderedCollection [ ]")).toEqual([]);
    expect(listElements("PhLImage { }")).toEqual([]);
    expect(listElements(undefined)).toEqual([]);
  });
});
