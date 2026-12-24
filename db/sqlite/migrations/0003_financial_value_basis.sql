ALTER TABLE financial_statements
  ADD COLUMN value_basis TEXT NOT NULL DEFAULT 'unknown'
  CHECK (value_basis IN ('reported', 'restated', 'unknown'));
