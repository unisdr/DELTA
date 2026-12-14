import {
	ALLOWED_ATTACHMENT_EXTENSIONS,
	MAX_ATTACHMENT_FILE_SIZE,
	isValidAttachmentExtension,
	isValidAttachmentFileSize,
} from "~/domains/shared/attachments/domain/attachmentFileConstraints";

class ContentRepeaterFileValidator {
	static readonly allowedExtensions = [...ALLOWED_ATTACHMENT_EXTENSIONS];

	static readonly maxFileSize = MAX_ATTACHMENT_FILE_SIZE;

	static isValidExtension(fileName: string): boolean {
		return isValidAttachmentExtension(fileName);
	}

	static isValidSize(fileSize: number): boolean {
		return isValidAttachmentFileSize(fileSize);
	}
}

export default ContentRepeaterFileValidator;
