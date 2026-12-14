import { z } from "zod";
import { createZodDto } from "nestjs-zod";
import { ValidationError } from "~/shared/errors";

export function isHttpOrHttpsUrl(value: string): boolean {
	try {
		const protocol = new URL(value).protocol.toLowerCase();
		return protocol === "http:" || protocol === "https:";
	} catch {
		return false;
	}
}

export const createLinkAttachmentRequestSchema = z.object({
	id: z.string().uuid().optional(),
	title: z.string().trim().min(1),
	url: z
		.string()
		.trim()
		.min(1)
		.refine(isHttpOrHttpsUrl, { message: "url must be a valid http(s) URL" }),
	tagIds: z.array(z.string().uuid()).optional(),
});

export class CreateLinkAttachmentRequest extends createZodDto(
	createLinkAttachmentRequestSchema,
) {}

export interface ParsedFileAttachmentMultipartBody {
	title: string;
	id?: string;
	tagIds?: string[];
}

export function parseFileAttachmentMultipartBody(
	body: Record<string, unknown> | undefined,
	defaultTitle: string,
): ParsedFileAttachmentMultipartBody {
	const title =
		typeof body?.title === "string" && body.title.trim().length > 0
			? body.title.trim()
			: defaultTitle;

	let id: string | undefined;
	if (typeof body?.id === "string" && body.id.trim().length > 0) {
		const uuidResult = z.string().uuid().safeParse(body.id.trim());
		if (!uuidResult.success) {
			throw new ValidationError("id must be a valid UUID");
		}
		id = uuidResult.data;
	}

	let tagIds: string[] | undefined;
	const rawTagIds = body?.tagIds;
	if (rawTagIds !== undefined && rawTagIds !== "") {
		let candidateIds: unknown;
		if (Array.isArray(rawTagIds)) {
			candidateIds = rawTagIds;
		} else if (typeof rawTagIds === "string") {
			const trimmed = rawTagIds.trim();
			if (trimmed.startsWith("[")) {
				try {
					candidateIds = JSON.parse(trimmed);
				} catch {
					throw new ValidationError("tagIds must be a valid JSON array");
				}
			} else {
				candidateIds = trimmed
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
			}
		} else {
			candidateIds = rawTagIds;
		}
		const tagIdsResult = z.array(z.string().uuid()).safeParse(candidateIds);
		if (!tagIdsResult.success) {
			throw new ValidationError("tagIds must be an array of valid UUIDs");
		}
		tagIds = tagIdsResult.data;
	}

	return { title, id, tagIds };
}
