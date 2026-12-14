export function isHtmlErrorDocument(value: unknown): value is string {
	return (
		typeof value === "string" &&
		/^\s*(<!doctype\s+html\b|<html[\s>])/i.test(value)
	);
}

export function SandboxedHtmlError({
	title,
	html,
}: {
	title: string;
	html: string;
}) {
	return (
		<iframe
			title={title}
			srcDoc={html}
			sandbox=""
			referrerPolicy="no-referrer"
			className="mt-4 w-full min-h-[520px] rounded-lg border border-gray-200 bg-white"
		/>
	);
}
