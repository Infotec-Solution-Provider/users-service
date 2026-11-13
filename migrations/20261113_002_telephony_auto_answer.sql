-- Apply explicitly to a selected CRM after schema review. Missing column keeps automatic answering disabled.
ALTER TABLE telephony_webrtc_settings ADD COLUMN allow_auto_answer TINYINT UNSIGNED NOT NULL DEFAULT 0;
