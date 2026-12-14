-- Backfill valid legacy hazardous_event.attachments JSONB arrays into
-- public.hazardous_event_attachment (Decisions D1-D6 of ca-he-attachments-data-migration).
-- Existing CA rows stay authoritative (avoiding resurrection of CA edits/deletions),
-- tenantless rows lack an upload root, and legacy arrays stay intact for coexistence.
INSERT INTO public.hazardous_event_attachment (
	id,
	hazardous_event_id,
	title,
	type,
	url,
	tag,
	file_key,
	file_name,
	file_type,
	file_size,
	created_at,
	updated_at
)
WITH eligible_events AS (
	SELECT
		he.id,
		he.country_accounts_id,
		he.attachments,
		COALESCE((he.created_at AT TIME ZONE 'UTC'), CURRENT_TIMESTAMP) AS created_at_utc,
		COALESCE(
			(he.updated_at AT TIME ZONE 'UTC'),
			(he.created_at AT TIME ZONE 'UTC'),
			CURRENT_TIMESTAMP
		) AS updated_at_utc
	FROM public.hazardous_event he
	WHERE he.country_accounts_id IS NOT NULL
		AND he.attachments IS NOT NULL
		AND jsonb_typeof(he.attachments) = 'array'
		AND NOT EXISTS (
			SELECT 1
			FROM public.hazardous_event_attachment a
			WHERE a.hazardous_event_id = he.id
		)
),
expanded AS (
	SELECT
		e.id AS hazardous_event_id,
		e.country_accounts_id,
		e.created_at_utc,
		e.updated_at_utc,
		t.ord,
		t.elem
	FROM eligible_events e
	CROSS JOIN LATERAL jsonb_array_elements(e.attachments) WITH ORDINALITY AS t(elem, ord)
	WHERE jsonb_typeof(t.elem) = 'object'
),
classified AS (
	SELECT
		x.hazardous_event_id,
		x.country_accounts_id,
		x.created_at_utc,
		x.updated_at_utc,
		x.ord,
		CASE
			WHEN jsonb_typeof(x.elem -> 'file_option') = 'string'
				AND x.elem ->> 'file_option' = 'Link' THEN 'Link'
			WHEN jsonb_typeof(x.elem -> 'file_option') = 'string'
				AND x.elem ->> 'file_option' = 'File' THEN 'File'
			WHEN (
					x.elem -> 'file_option' IS NULL
					OR (
						jsonb_typeof(x.elem -> 'file_option') = 'string'
						AND btrim(x.elem ->> 'file_option', E' \t\r\n\v\f') = ''
					)
				)
				AND (
					(
						jsonb_typeof(x.elem -> 'file') = 'object'
						AND jsonb_typeof(x.elem -> 'file' -> 'name') = 'string'
						AND btrim(x.elem -> 'file' ->> 'name', E' \t\r\n\v\f') <> ''
					)
					OR (
						jsonb_typeof(x.elem -> 'file') = 'string'
						AND btrim(x.elem ->> 'file', E' \t\r\n\v\f') <> ''
					)
				) THEN 'File'
			WHEN (
					x.elem -> 'file_option' IS NULL
					OR (
						jsonb_typeof(x.elem -> 'file_option') = 'string'
						AND btrim(x.elem ->> 'file_option', E' \t\r\n\v\f') = ''
					)
				)
				AND jsonb_typeof(x.elem -> 'url') = 'string'
				AND btrim(x.elem ->> 'url', E' \t\r\n\v\f') <> '' THEN 'Link'
			ELSE NULL
		END AS item_type,
		CASE
			WHEN jsonb_typeof(x.elem -> 'title') = 'string' THEN x.elem ->> 'title'
			ELSE ''
		END AS title,
		CASE
			WHEN jsonb_typeof(x.elem -> 'tag') = 'array' THEN x.elem -> 'tag'
			WHEN jsonb_typeof(x.elem -> 'tag') = 'string'
				AND pg_input_is_valid(btrim(x.elem ->> 'tag', E' \t\r\n\v\f'), 'jsonb')
				AND jsonb_typeof(btrim(x.elem ->> 'tag', E' \t\r\n\v\f')::jsonb) = 'array'
				THEN btrim(x.elem ->> 'tag', E' \t\r\n\v\f')::jsonb
			ELSE NULL
		END AS raw_tag_json,
		COALESCE(
			CASE
				WHEN jsonb_typeof(x.elem -> 'file') = 'object'
					AND jsonb_typeof(x.elem -> 'file' -> 'name') = 'string'
					THEN NULLIF(btrim(x.elem -> 'file' ->> 'name', E' \t\r\n\v\f'), '')
			END,
			CASE
				WHEN jsonb_typeof(x.elem -> 'file') = 'string'
					THEN NULLIF(btrim(x.elem ->> 'file', E' \t\r\n\v\f'), '')
			END,
			CASE
				WHEN jsonb_typeof(x.elem -> 'fileName') = 'string'
					THEN NULLIF(btrim(x.elem ->> 'fileName', E' \t\r\n\v\f'), '')
			END
		) AS raw_path,
		COALESCE(
			CASE
				WHEN jsonb_typeof(x.elem -> 'file') = 'object'
					AND jsonb_typeof(x.elem -> 'file' -> 'content_type') = 'string'
					THEN NULLIF(btrim(x.elem -> 'file' ->> 'content_type', E' \t\r\n\v\f'), '')
			END,
			CASE
				WHEN jsonb_typeof(x.elem -> 'file') = 'object'
					AND jsonb_typeof(x.elem -> 'file' -> 'type') = 'string'
					THEN NULLIF(btrim(x.elem -> 'file' ->> 'type', E' \t\r\n\v\f'), '')
			END,
			CASE
				WHEN jsonb_typeof(x.elem -> 'fileType') = 'string'
					THEN NULLIF(btrim(x.elem ->> 'fileType', E' \t\r\n\v\f'), '')
			END
		) AS raw_file_type,
		COALESCE(
			CASE
				WHEN jsonb_typeof(x.elem -> 'file') = 'object'
					AND jsonb_typeof(x.elem -> 'file' -> 'size') IN ('number', 'string')
					THEN NULLIF(btrim(x.elem -> 'file' ->> 'size', E' \t\r\n\v\f'), '')
			END,
			CASE
				WHEN jsonb_typeof(x.elem -> 'fileSize') IN ('number', 'string')
					THEN NULLIF(btrim(x.elem ->> 'fileSize', E' \t\r\n\v\f'), '')
			END
		) AS raw_file_size_text,
		btrim(
			COALESCE(
				CASE WHEN jsonb_typeof(x.elem -> 'url') = 'string' THEN x.elem ->> 'url' END,
				CASE WHEN jsonb_typeof(x.elem -> 'href') = 'string' THEN x.elem ->> 'href' END,
				''
			),
			E' \t\r\n\v\f'
		) AS raw_url
	FROM expanded x
),
with_normalized_tags AS (
	SELECT
		c.*,
		(
			SELECT jsonb_agg(
				jsonb_build_object(
					'id', tg.tag_elem ->> 'id',
					'name',
					CASE
						WHEN jsonb_typeof(tg.tag_elem -> 'name') IN ('string', 'number')
							THEN tg.tag_elem ->> 'name'
						ELSE tg.tag_elem ->> 'label'
					END
				)
				ORDER BY tg.tag_ord
			)
			FROM jsonb_array_elements(c.raw_tag_json) WITH ORDINALITY AS tg(tag_elem, tag_ord)
			WHERE c.raw_tag_json IS NOT NULL
				AND jsonb_typeof(tg.tag_elem) = 'object'
				AND jsonb_typeof(tg.tag_elem -> 'id') IN ('string', 'number')
				AND COALESCE(
					CASE
						WHEN jsonb_typeof(tg.tag_elem -> 'name') IN ('string', 'number')
							THEN tg.tag_elem ->> 'name'
					END,
					CASE
						WHEN jsonb_typeof(tg.tag_elem -> 'label') IN ('string', 'number')
							THEN tg.tag_elem ->> 'label'
					END
				) IS NOT NULL
		) AS normalized_tag
	FROM classified c
	WHERE c.item_type IS NOT NULL
),
file_candidates AS (
	SELECT
		t.hazardous_event_id,
		t.country_accounts_id,
		t.created_at_utc,
		t.updated_at_utc,
		t.ord,
		t.title,
		t.normalized_tag,
		t.raw_file_type,
		t.raw_file_size_text,
		replace(t.raw_path, '\', '/') AS norm_path,
		regexp_replace(replace(t.raw_path, '\', '/'), '^.*/', '') AS file_key
	FROM with_normalized_tags t
	WHERE t.item_type = 'File'
		AND t.raw_path IS NOT NULL
		AND position(E'\\u0000' in t.raw_path) = 0
),
valid_files AS (
	SELECT
		f.hazardous_event_id,
		f.created_at_utc,
		f.updated_at_utc,
		f.ord,
		f.title,
		f.normalized_tag,
		f.file_key,
		COALESCE(
			NULLIF(regexp_replace(f.file_key, '^[0-9a-fA-F-]{36}__', ''), ''),
			f.file_key
		) AS file_name,
		COALESCE(
			f.raw_file_type,
			CASE
				lower(
					CASE
						WHEN f.file_key ~ '\.[^.]+$'
							THEN regexp_replace(f.file_key, '^.*\.', '')
						ELSE ''
					END
				)
				WHEN 'png' THEN 'image/png'
				WHEN 'jpg' THEN 'image/jpeg'
				WHEN 'jpeg' THEN 'image/jpeg'
				WHEN 'gif' THEN 'image/gif'
				WHEN 'webp' THEN 'image/webp'
				WHEN 'pdf' THEN 'application/pdf'
				WHEN 'doc' THEN 'application/msword'
				WHEN 'docx' THEN 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
				WHEN 'xls' THEN 'application/vnd.ms-excel'
				WHEN 'xlsx' THEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
				WHEN 'ppt' THEN 'application/vnd.ms-powerpoint'
				WHEN 'pptx' THEN 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
				WHEN 'mp3' THEN 'audio/mpeg'
				WHEN 'wav' THEN 'audio/wav'
				WHEN 'm4a' THEN 'audio/mp4'
				WHEN 'mp4' THEN 'video/mp4'
				WHEN 'mov' THEN 'video/quicktime'
				ELSE 'application/octet-stream'
			END
		) AS file_type,
		CASE
			WHEN f.raw_file_size_text ~ '^[0-9]+$'
				AND length(f.raw_file_size_text) <= 18
				THEN f.raw_file_size_text::bigint
			ELSE 0::bigint
		END AS file_size
	FROM file_candidates f
	WHERE f.norm_path !~ '/$'
		AND f.file_key <> ''
		AND f.file_key NOT IN ('.', '..')
		AND f.file_key !~* '^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)'
		AND NOT EXISTS (
			SELECT 1
			FROM unnest(string_to_array(trim(both '/' from f.norm_path), '/')) AS seg
			WHERE seg IN ('temp', '.', '..')
				OR (
					seg LIKE 'tenant-%'
					AND substring(seg FROM 8) <> f.country_accounts_id::text
				)
		)
),
deduped_files AS (
	SELECT
		vf.*,
		ROW_NUMBER() OVER (
			PARTITION BY vf.hazardous_event_id, vf.file_key
			ORDER BY vf.ord ASC
		) AS rn
	FROM valid_files vf
),
valid_links AS (
	SELECT
		t.hazardous_event_id,
		t.created_at_utc,
		t.updated_at_utc,
		t.title,
		t.normalized_tag,
		CASE
			WHEN t.raw_url ~* '^https?://(([A-Za-z0-9-]+\.)*[A-Za-z0-9-]+|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?([/?#].*)?$'
				THEN t.raw_url
			WHEN t.raw_url !~ '^[A-Za-z][A-Za-z0-9+.-]*:'
				AND t.raw_url ~ '^([A-Za-z0-9-]+\.)+[A-Za-z]{2,}(:[0-9]{1,5})?([/?#].*)?$'
				THEN 'https://' || t.raw_url
			ELSE NULL
		END AS normalized_url
	FROM with_normalized_tags t
	WHERE t.item_type = 'Link'
		AND t.raw_url <> ''
		AND t.raw_url !~ '[[:space:][:cntrl:]]'
)
SELECT
	gen_random_uuid() AS id,
	df.hazardous_event_id,
	df.title,
	'File'::public.hazardous_event_attachment_type AS type,
	NULL::text AS url,
	df.normalized_tag AS tag,
	df.file_key,
	df.file_name,
	df.file_type,
	df.file_size,
	df.created_at_utc AS created_at,
	df.updated_at_utc AS updated_at
FROM deduped_files df
WHERE df.rn = 1
UNION ALL
SELECT
	gen_random_uuid() AS id,
	vl.hazardous_event_id,
	vl.title,
	'Link'::public.hazardous_event_attachment_type AS type,
	vl.normalized_url AS url,
	vl.normalized_tag AS tag,
	NULL::text AS file_key,
	NULL::text AS file_name,
	NULL::text AS file_type,
	NULL::bigint AS file_size,
	vl.created_at_utc AS created_at,
	vl.updated_at_utc AS updated_at
FROM valid_links vl
WHERE vl.normalized_url IS NOT NULL;
--> statement-breakpoint
-- String-typed hazardous_event.attachments payloads are malformed legacy artifacts;
-- clearing them to NULL avoids blind double-encoded parsing and keeps re-runs idempotent.
UPDATE public.hazardous_event
SET attachments = NULL
WHERE country_accounts_id IS NOT NULL
	AND jsonb_typeof(attachments) = 'string';
