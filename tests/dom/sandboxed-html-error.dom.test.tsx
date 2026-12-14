import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
	isHtmlErrorDocument,
	SandboxedHtmlError,
} from "~/components/SandboxedHtmlError";

describe("isHtmlErrorDocument", () => {
	it("detects full HTML documents regardless of casing or leading whitespace", () => {
		expect(
			isHtmlErrorDocument("<!doctype html><html><body>429</body></html>"),
		).toBe(true);
		expect(
			isHtmlErrorDocument('  \n<!DOCTYPE HTML><html lang="en"></html>'),
		).toBe(true);
		expect(
			isHtmlErrorDocument('<html lang="en"><body>Error</body></html>'),
		).toBe(true);
	});

	it("returns false for plain text, JSON, fragments, or non-strings", () => {
		expect(isHtmlErrorDocument("Too many requests")).toBe(false);
		expect(isHtmlErrorDocument('{"error":"rate_limited"}')).toBe(false);
		expect(isHtmlErrorDocument("<p>Not a full document</p>")).toBe(false);
		expect(isHtmlErrorDocument(null)).toBe(false);
		expect(isHtmlErrorDocument(undefined)).toBe(false);
		expect(isHtmlErrorDocument(429)).toBe(false);
	});
});

describe("SandboxedHtmlError", () => {
	afterEach(() => {
		cleanup();
	});

	it("renders HTML inside a strictly sandboxed iframe with no-referrer", () => {
		const html =
			"<!doctype html><html><body><h1>Error 429</h1><script>alert(1)</script></body></html>";
		render(<SandboxedHtmlError title="429 Too Many Requests" html={html} />);

		const iframe = screen.getByTitle("429 Too Many Requests");
		expect(iframe.tagName).toBe("IFRAME");
		expect(iframe.getAttribute("srcdoc")).toBe(html);
		expect(iframe.getAttribute("sandbox")).toBe("");
		expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
	});
});
