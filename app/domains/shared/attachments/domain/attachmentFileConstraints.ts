/**
 * Canonical attachment upload constraints shared across domains, infrastructure,
 * and UI components.
 */
export const ALLOWED_ATTACHMENT_EXTENSIONS: readonly string[] = [
	// Images
	"jpg",
	"png",
	"gif",
	"webp",

	// Documents
	"pdf",
	"doc",
	"docx",

	// Spreadsheets
	"xls",
	"xlsx",

	// Presentations
	"ppt",
	"pptx",

	// Audio
	"mp3",
	"wav",
	"m4a",

	// Video
	"mp4",
	"mov",
];

export const MAX_ATTACHMENT_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

export function isValidAttachmentExtension(fileName: string): boolean {
	const extension = fileName.split(".").pop()?.toLowerCase();
	return extension ? ALLOWED_ATTACHMENT_EXTENSIONS.includes(extension) : false;
}

export function isValidAttachmentFileSize(fileSize: number): boolean {
	return fileSize <= MAX_ATTACHMENT_FILE_SIZE;
}
