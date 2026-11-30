import { describe, expect, it } from "vitest";
import {
  afterLeadingDigits,
  compactTokenText,
  hasCaseInsensitiveSuffix,
  leadingDigits,
  quotedValues,
  stripLeadingNumber,
  whitespaceTokens,
} from "../../src/launcher/textTokens.js";

describe("reading tokens off a line of text", () => {
  it("reads and strips the number a process or table line starts with", () => {
    expect(leadingDigits("1234 /Applications/Pharo.app")).toBe("1234");
    expect(afterLeadingDigits("1234 /Applications/Pharo.app")).toBe("/Applications/Pharo.app");
    expect(stripLeadingNumber("12  Pharo 13.0")).toBe("Pharo 13.0");
    expect(stripLeadingNumber("Pharo 13.0")).toBe("Pharo 13.0");
  });

  it("reads no number when the digits do not stand alone", () => {
    expect(leadingDigits("Pharo 13")).toBeUndefined();
    expect(afterLeadingDigits("13.0 Pharo")).toBeUndefined();
    expect(stripLeadingNumber("13.0 Pharo")).toBe("13.0 Pharo");
  });

  it("splits unquoted whitespace tokens and quoted values", () => {
    expect(whitespaceTokens("one  two\tthree")).toEqual(["one", "two", "three"]);
    expect(quotedValues('cmd "Pharo.image" "--headless"')).toEqual(["Pharo.image", "--headless"]);
  });

  it("compares suffixes and compact architecture hints ignoring case", () => {
    expect(hasCaseInsensitiveSuffix("Image.IMAGE", ".image")).toBe(true);
    expect(compactTokenText("Pharo 13.0 - 64 bit")).toContain("64bit");
  });
});
