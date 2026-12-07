-- eDiscovery / FOIA export bundles (SQ-987 slice 3, redeye_squareup#280).
--
-- Two tables. `exports` is one row per requested bundle: the scope that was
-- asked for, where it ended up (`status`), what it produced (`counts`,
-- `size_bytes`, `sha256`), where the bytes live (`storage_key`), and whether
-- it reached Caver's Evidence Locker (`locker_id`/`digest`, both null when
-- no case was named or Caver is not configured, same "local only" shape
-- slice 1's `audit_chain_heads` already uses). `export_downloads` is one row
-- per minted download link: the token is never stored in the clear
-- (`token_hash`, same sha256-of-the-secret convention `api_keys.key_hash`
-- already uses, src/lib/auth.ts hashApiKey), so a leaked database dump does
-- not also leak every live download link.
--
-- WHY A SEPARATE TABLE FOR DOWNLOADS, NOT A COLUMN ON `exports`. An export
-- can have more than one download link minted against it over its life (a
-- link expires, or one-time-use is configured, and the operator mints
-- another), and `download_expires_at` on `exports` only needs to reflect
-- the CURRENT link's expiry for the list page. Recording every mint as its
-- own row is what lets `export.downloaded` audit rows (src/lib/exports.ts)
-- point at which specific link was used, and is what a future "who has
-- downloaded this bundle" question can actually answer.

create table if not exists squareup.exports (
  id                   uuid primary key default gen_random_uuid(),
  tenant               text not null default 'default',
  requested_by         uuid references squareup.actors(id) on delete set null,
  requested_at         timestamptz not null default now(),
  scope                jsonb not null,
  caver_case           text,
  status               text not null default 'queued' check (status in ('queued','running','done','failed')),
  started_at           timestamptz,
  finished_at          timestamptz,
  counts               jsonb not null default '{}'::jsonb,
  size_bytes           bigint,
  sha256               text,
  storage_key          text,
  locker_id            text,
  digest               text,
  error                text,
  download_expires_at  timestamptz
);
create index if not exists exports_tenant_requested_idx on squareup.exports (tenant, requested_at desc);
create index if not exists exports_status_idx on squareup.exports (status) where status in ('queued','running');

comment on table squareup.exports is
  'eDiscovery/FOIA export bundles (SQ-987 slice 3). One row per requested '
  'export: scope requested, status, the manifest counts, size and sha256 '
  'of the produced zip, where it is stored, and (when a caver_case was '
  'named and Caver is configured) the Evidence Locker locker_id/digest of '
  'the deposit. Written by src/lib/exports.ts.';
comment on column squareup.exports.scope is
  'The requested ExportScope (src/lib/export-plan.ts), as submitted: rooms, '
  'projects, issues, actors, from/to. Normalized form is not stored '
  'separately; src/lib/export-plan.ts validateScope is deterministic given '
  'the same input.';
comment on column squareup.exports.counts is
  'Per-kind row counts from the manifest (messages, issues, comments, '
  'attachments, attachments_inlined, attachments_referenced, audit_events).';
comment on column squareup.exports.storage_key is
  'Path to the zip under SQUAREUP_EXPORTS_DIR (src/lib/exports.ts). Null '
  'until the bundle is written; a failed export never gets one.';
comment on column squareup.exports.locker_id is
  'Caver Evidence Locker id the bundle (or, over the deposit size cap, its '
  'manifest plus a storage reference) was deposited under. Null when no '
  'caver_case was named or Caver sync is not configured: recorded locally '
  'only, same convention as squareup.audit_chain_heads (db/034).';

create table if not exists squareup.export_downloads (
  id             uuid primary key default gen_random_uuid(),
  export_id      uuid not null references squareup.exports(id) on delete cascade,
  token_hash     text not null unique,
  expires_at     timestamptz not null,
  downloaded_at  timestamptz,
  downloaded_by  uuid references squareup.actors(id) on delete set null
);
create index if not exists export_downloads_export_idx on squareup.export_downloads (export_id);

comment on table squareup.export_downloads is
  'Minted download links for an export bundle (SQ-987 slice 3). token_hash '
  'is sha256 of the bearer token, never the token itself (same convention '
  'as squareup.api_keys.key_hash, src/lib/auth.ts hashApiKey): a database '
  'dump leaking this table does not also leak a live download link. '
  'downloaded_at/downloaded_by record the first successful download; '
  'whether a second download is still allowed after that is a config '
  'question (SQUAREUP_EXPORT_DOWNLOAD_ONE_TIME), not a schema one.';
