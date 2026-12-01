CREATE TABLE devices (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    daily_requests INTEGER NOT NULL DEFAULT 1000 CHECK (daily_requests > 0),
    daily_units INTEGER NOT NULL DEFAULT 10000000 CHECK (daily_units > 0),
    created_at INTEGER NOT NULL,
    models_json TEXT NOT NULL DEFAULT '["mock"]' CHECK (json_valid(models_json) AND json_type(models_json) = 'array')
);

CREATE TABLE pairing_codes (
    code_hash TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    redeemed_at INTEGER,
    device_id TEXT REFERENCES devices(id),
    models_json TEXT NOT NULL DEFAULT '["mock"]' CHECK (json_valid(models_json) AND json_type(models_json) = 'array'),
    daily_units INTEGER NOT NULL DEFAULT 10000000 CHECK (daily_units > 0),
    daily_requests INTEGER NOT NULL DEFAULT 1000 CHECK (daily_requests > 0)
);

CREATE TABLE pair_attempts (
    source_hash TEXT NOT NULL,
    window_start INTEGER NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0),
    PRIMARY KEY (source_hash, window_start)
);

CREATE TABLE requests (
    device_id TEXT NOT NULL REFERENCES devices(id),
    request_id TEXT NOT NULL,
    model_key TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'unknown')),
    day_utc TEXT NOT NULL,
    reserved_units INTEGER NOT NULL CHECK (reserved_units > 0),
    actual_units INTEGER CHECK (actual_units >= 0),
    input_tokens INTEGER CHECK (input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens >= 0),
    lease_expires_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    settled_at INTEGER,
    kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'image')),
    image_day_utc TEXT,
    is_voice INTEGER NOT NULL DEFAULT 0 CHECK (is_voice IN (0, 1)),
    PRIMARY KEY (device_id, request_id)
);

CREATE INDEX requests_day ON requests (day_utc, device_id);
CREATE INDEX requests_device_lease ON requests (device_id, status, lease_expires_at);
CREATE INDEX requests_image_day ON requests (image_day_utc, device_id) WHERE image_day_utc IS NOT NULL;
CREATE INDEX requests_voice_day ON requests (day_utc, device_id) WHERE is_voice = 1;

CREATE TABLE attachments (
    device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    byte_length INTEGER NOT NULL CHECK (byte_length > 0),
    provider_id TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL DEFAULT 0,
    lease_token TEXT,
    lease_until INTEGER NOT NULL DEFAULT 0,
    token_model_key TEXT NOT NULL DEFAULT 'openai',
    PRIMARY KEY (device_id, id)
);

CREATE INDEX attachments_expiry ON attachments (expires_at, lease_until);
