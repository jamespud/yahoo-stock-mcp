-- The annual forecast does not provide a fiscal month. Keep ambiguous legacy rows intact.
ALTER TABLE earnings RENAME TO earnings_before_quality;
CREATE TABLE earnings (
  instrument_id INTEGER NOT NULL,
  report_year INTEGER NOT NULL,
  report_month INTEGER,
  report_date TEXT,
  eps_actual TEXT,
  eps_forecast TEXT,
  revenue_actual TEXT,
  revenue_forecast TEXT,
  source TEXT NOT NULL DEFAULT 'investing',
  period_type TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK(period_type IN ('UNKNOWN','ANNUAL','QUARTERLY')),
  CHECK((period_type='ANNUAL' AND report_month IS NULL) OR
        (period_type<>'ANNUAL' AND report_month IS NOT NULL)),
  UNIQUE(instrument_id, report_year, report_month, source, period_type)
);
CREATE UNIQUE INDEX earnings_annual ON earnings(instrument_id,report_year,source) WHERE period_type='ANNUAL';
INSERT INTO earnings
SELECT instrument_id,report_year,CASE WHEN period_type<>'ANNUAL' THEN report_month END,
       report_date,eps_actual,eps_forecast,revenue_actual,revenue_forecast,source,period_type
FROM earnings_before_quality;
DROP TABLE earnings_before_quality;

-- Prior releases assigned USD without a reporting-currency field. Preserve values for audit.
UPDATE financial_statements SET currency='UNKNOWN' WHERE source='investing' AND currency='USD';
