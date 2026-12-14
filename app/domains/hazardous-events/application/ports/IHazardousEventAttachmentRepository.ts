import type { Tx } from "~/db.server";

export type HazardousEventAttachmentType = "File" | "Link";

export interface HazardousEventAttachmentTag {
	readonly id: string;
	readonly name: string;
}

export interface HazardousEventAttachmentRecord {
	readonly id: string;
	readonly hazardousEventId: string;
	readonly type: HazardousEventAttachmentType;
	readonly title: string;
	readonly url: string | null;
	readonly tag: readonly HazardousEventAttachmentTag[] | null;
	readonly fileKey: string | null;
	readonly fileName: string | null;
	readonly fileType: string | null;
	readonly fileSize: number | null;
	readonly createdAt: Date;
	readonly updatedAt: Date;
}

export interface IHazardousEventAttachmentRepository {
	insert(
		attachment: Omit<HazardousEventAttachmentRecord, "createdAt" | "updatedAt">,
		tx?: Tx,
	): Promise<HazardousEventAttachmentRecord>;

	findByHazardousEventId(
		hazardousEventId: string,
		tx?: Tx,
	): Promise<readonly HazardousEventAttachmentRecord[]>;

	findById(
		hazardousEventId: string,
		attachmentId: string,
		tx?: Tx,
	): Promise<HazardousEventAttachmentRecord | null>;

	delete(
		hazardousEventId: string,
		attachmentId: string,
		tx?: Tx,
	): Promise<HazardousEventAttachmentRecord | null>;
}
