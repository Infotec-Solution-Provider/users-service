-- Apply to an explicitly selected CRM tenant after schema review. This directory does not provision PBX extensions.
CREATE TABLE IF NOT EXISTS telephony_extensions (
  id INT NOT NULL AUTO_INCREMENT,
  name VARCHAR(100) NOT NULL,
  extension VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  version INT NOT NULL DEFAULT 1,
  PRIMARY KEY (id),
  UNIQUE KEY uq_telephony_extensions_extension (extension)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;
