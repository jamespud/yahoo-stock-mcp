# Quant Alpha Research v1

Alpha research is an opt-in extension of the Quant Runtime:

```text
stock/option dataset
  -> FactorSpec DAG / option factors
  -> matured executable labels
  -> deterministic LightGBM model set
  -> optional four-candidate development comparison
  -> leakage-safe development walk-forward evidence
  -> frozen predictions
  -> Top-K stock portfolio or long-option backtest
```

Set `QUANT_ENABLED=1`, `QUANT_PYTHON`, `QUANT_REGISTRY_PATH`, and, for stock preparation,
`STOCK_MCP_DB_PATH`. The Alpha catalog uses a sibling `<registry-stem>.alpha` directory; models use
`<registry-stem>.models`. No caller-supplied filesystem paths are accepted by MCP tools.

## Install optional dependencies

```bash
uv sync --project quant
```

`quant/pyproject.toml` declares optional groups:

- `alpha`: Polars, DuckDB, LightGBM, scikit-learn, SciPy
- `options`: QuantLib
- `theta`: HTTPX

The base runtime remains usable without these groups. `quant_get_capabilities` reports which
features and verified providers are actually available.

## Main workflow

1. `quant_prepare_alpha_dataset` creates an immutable, content-addressed stock dataset. Query
   `quant_get_data_quality` with `section="research_readiness"` for the deterministic research-quality
   report. Artifact integrity, price semantics, PIT availability, historical universe and trading
   validity are separate conclusions.
2. `quant_compute_factors` compiles `FactorSpec v1` and publishes a feature panel. Derived datasets
   inherit every unresolved or blocked upstream quality dimension.
3. `quant_capture_options_snapshot` appends a Yahoo current-observation option snapshot. It cannot be
   used as historical option history.
4. `quant_prepare_options_dataset` is reserved for licensed historical Bid/Ask data.
5. `quant_compute_option_factors` calculates ATM IV, skew, term structure, OI/volume ratios,
   realized volatility, IV-RV spread and Greeks where valid inputs exist.
6. `quant_run_alpha_walk_forward` validates the fixed short-reversal, RSI, Ridge and nested-tuned
   LightGBM candidates over expanding or rolling development folds. It accepts only a half-open
   `development_window`, performs footer-level physical preflight before reads, and never registers a
   fold model or grants Freeze/OOS access. Its fold and statistical results are development evidence,
   not independent Test or trading validity.
7. `quant_train_alpha_model` trains only the predefined deterministic LightGBM regressor. Every new
   formal task must explicitly use `evaluation_mode="validation_only"`, a valid
   `research_protocol_hash`, a stock label dataset, and ordered Train/Validation windows. Test window
   fields are rejected before enqueue; training never reads Test features or labels. An optional
   `baseline_comparison` adds fixed development-window scores for short reversal, RSI, Ridge and the
   same already-trained LightGBM model. It adds no deployable model, Freeze or OOS grant.
8. `quant_predict_alpha` is not an OOS bypass. Ordinary prediction rejects Validation-only research
   models. Historical legacy or mode-less models remain readable and may use ordinary inference only as
   a backward-compatibility path; they are not admissible to a new validation-only Freeze/OOS flow.
   New `legacy_inline_test` tasks are rejected.
9. `quant_freeze_alpha_selection` binds the Validation-selected model, Test feature/label identities and
   Test window. Only a completed Freeze Job can authorize `quant_evaluate_alpha_oos`; repeated requests
   for the same freeze return the existing authoritative Job.
10. `quant_backtest_alpha_portfolio` simulates a constrained Top-K portfolio with next-open stock fills.
11. `quant_backtest_options` simulates long calls/puts at next valid Ask/Bid and leaves missing exits unresolved.

## Development baseline comparison

When `baseline_comparison` is supplied, the existing training Job runs one closed four-candidate
comparison:

- `short_reversal_5 = -pct_change(close, 5)`;
- `rsi_5 = 50 - RSI(close, 5)`;
- `ridge_v1` with Train-only median imputation, Train-only standard scaling and fixed bounded alpha;
- `lightgbm_v1`, using the same Job's existing model without retraining.

The supplied complete FactorSpec must compile to the feature panel `source_version`, use a
single-source factor panel, and define exact `pct_change(close, period=5)` and
`rsi(close, period=5)` output nodes. Directions are fixed before training. A Ridge alpha is fixed in
the request and is never selected from Validation results.

The Job reads one matured development cohort and applies the same `(decision_at, instrument_id)`
Train/Validation identities to Ridge and LightGBM. Primary metrics use the all-candidate common
Validation cohort. Individual candidate coverage remains visible separately. Pairwise RankIC
differences use only dates where both candidates have finite IC on that exact common cohort.

Candidate records expose `candidate_definition_hash` and `fitted_model_hash`. Ridge `model_id` binds
the Train cohort, label definition and fitted imputer/scaler/Ridge state. `report_hash` binds the data,
FactorSpec, split, candidate definitions, missing-value policy and environment. It excludes wall-clock time and random IDs; comparison elapsed time is recorded only in
Job reproducibility. `research_protocol_hash` remains a Job identity supplied by the caller and is not,
by itself, proof of external preregistration or independent validation.

Research quality is assessed only when every feature, label and parent artifact both declares and
physically proves through Parquet footer statistics that all required time columns are isolated. The
preflight runs before the Job generates labels or reads features, and before the direct Python training
cohort reads data. `end_at` and `decision_at` use the half-open Validation boundary; availability
timestamps may equal the cutoff. Missing statistics, null time values, zero-row manifest mismatches or
any out-of-range row group fail with `QUALITY_SCOPE_NOT_ISOLATED` with zero partition reads. `RESEARCH_EXPLORATORY`
produces `COMPARISON_EXPLORATORY`; `RESEARCH_BLOCKED` produces `COMPARISON_INVALID`. None of the
comparison statuses certifies statistical significance or trading validity.

Small Baseline reports remain inline at `training_metrics[0].baseline_comparison`. Reports that would
exceed the Artifact/MCP single-row budget are stored losslessly in the paginated
`baseline_comparison` result section. `training_metrics[0].baseline_comparison` then carries a versioned
reference bound to the Job, original report hash, byte length and chunk count. Read every page, then
reconstruct and validate the original report hash. Historical inline reports remain readable. The compact
Job `reproducibility.baseline_comparison` record remains available.

New training requests advertise `resource_budget.max_seconds` (default 120, maximum 1800). The legacy
top-level `max_seconds` is accepted when it is the only field supplied and must match when both are
present. New requests receive a separate 30-second publication budget and a 5-second hard-termination
grace; the Worker's absolute attempt guard is therefore 1835 seconds. Already persisted Jobs keep their
original top-level runtime cap and config hash.

## Development walk-forward validation

`quant_run_alpha_walk_forward` uses a separate `walk_forward_alpha` Job because it performs repeated
training, inner tuning, outer refitting and cross-fold aggregation. The feature panel's single parent
must equal the requested stock label dataset; Walk-forward labels are generated only from that stock
dataset and the Python entry does not accept caller-supplied label rows. It reports the fixed candidate set
on non-overlapping outer-validation windows generated from unique decision sessions. `step_sessions`
must equal `validation_sessions`; incomplete tails are excluded before any label is scored.

For every outer Fold, `knowledge_cutoff = outer_validation_start - embargo_days`. Eligible outer-train
labels require a decision inside Train, a non-null value, `exit_at < knowledge_cutoff` and
`label_available_at < knowledge_cutoff`. Inner fit excludes labels not available at the first inner
tuning decision. LightGBM early stopping sees only the inner tuning set; the selected iteration is then
frozen and the model is refit on the eligible outer Train with no `valid_sets`. Outer Validation labels
never select an iteration, hyperparameter, factor direction or alpha.

Primary metrics use pooled non-overlapping OOF samples and the same-date, same-instrument four-candidate
common cohort. RankIC is computed per decision date and then averaged by date. Coverage separately reports
planned, pre-fit matured-label, successfully scored and conditional model-common denominators. Matured
labels are counted before fitting, so a failed Fold lowers execution coverage without lowering label
coverage and cannot be hidden behind a 100% conditional model coverage value. Four fixed paired hypotheses use moving-block
bootstrap confidence intervals and Holm adjustment. The report must preserve `multiple_testing_scope =
"CURRENT_PREREGISTERED_FAMILY_ONLY"` and `global_trial_history_complete = false`; it cannot correct all
prior project trials or establish global statistical significance.

Read `summary`, then every page of `walk_forward`, `diagnostics`, `trials` and `reproducibility`.
`reproducibility.report_reconstruction.report_without_folds` plus every `walk_forward` row reconstructs
the exact `WalkForwardReport` and its `report_hash`. Fold statuses include `FOLD_COMPLETED`,
`FOLD_INSUFFICIENT_DATA` and `FOLD_INVALID`. Failed folds remain in the report. Report statuses `WF_COMPLETED`, `WF_EXPLORATORY`, `WF_INSUFFICIENT_EVIDENCE` and
`WF_INVALID` never mean `OOS_VALIDATED`, `PRODUCTION_READY` or `TRADING_VALIDATED`.

## Research admission migration

This release intentionally tightens behavior. Existing Dataset, Model, Job, Freeze and OOS artifacts keep
their original identities and remain readable. New training submissions that omit `evaluation_mode`,
request `legacy_inline_test`, or include `test_start`/`test_end` are rejected and audited before a Job is
created. Already queued legacy inline-Test jobs fail closed in the upgraded Worker. Legacy model
prediction remains available solely for historical compatibility and cannot be treated as formal OOS
evidence, because legacy models fail the validation-only Freeze admission checks.

Use `quant_get_job`, `quant_cancel_job` and `quant_get_result` for terminal evidence. List sections
are paginated and must be read with the returned cursor.

## Dataset and model invariants

- Dataset IDs bind normalized manifests and every partition hash.
- Raw partitions are immutable; corruption fails validation.
- Research-quality reports are computed on demand and never mutate historical manifests.
- `RESEARCH_EXPLORATORY`, `RESEARCH_DATA_VALIDATED` and `RESEARCH_BLOCKED` describe research inputs
  only; none of them grants trading or execution validity.
- Caller price declarations, modeled publication delays and explicit symbol lists are not treated as
  independent price, historical-publication or point-in-time universe evidence.
- Missing bars, labels, quotes and factors are never zero-filled.
- Cross-sectional values use only same-decision eligible rows.
- Model feature name/order/type is frozen in the registry; corrupt models fail closed.
- Rank IC, ICIR, coverage, quantile returns and top-bottom spread retain sample counts and definitions.
- Baseline comparisons bind one FactorSpec, one matured cohort and one common Validation denominator;
  they never register factor or Ridge models in the deployable model registry.
- Baseline directions are fixed before fitting. Validation performance never flips their sign or selects
  Ridge alpha.
- Target weights are separate from actual fills and positions; cash + positions must reconcile.

## Provider boundaries

Yahoo stock data is local and normally `price_basis_unverified`. Yahoo option snapshots preserve
`observed_at`, but `quote_at` is null because Yahoo does not prove quote-event time. Historical option
training/backtests require licensed historical contracts and Bid/Ask. ThetaData v3 is implemented
behind validated fixtures, but real coverage requires configured subscription credentials.

No CAPTCHA, challenge solving, credential spoofing, identity rotation or license bypass is implemented.

## Verification

```bash
npm run typecheck
npm run build
npm run test:quant-alpha
npm run test:quant-alpha-mcp
npm run test:quant-alpha-e2e
npm run test:quant-alpha-scalability
npm run test:quant-mcp
npm run test:quant-regression
npm run test:skills
npm run test:skills:quant
npm run test:plugin
npm run verify:pack
```

See [the current research status](QUANT_ALPHA_STATUS.md), the
[research data quality v2 design](superpowers/specs/alpha-data-quality-v2.md), and the
[baseline models v1 design](superpowers/specs/alpha-baseline-models-v1.md) and the
[walk-forward v1 design](superpowers/specs/alpha-walk-forward-v1.md) for exact evidence, contracts and
limitations.

## Research Experiment Registry

PR5 adds a SQLite-backed governance layer on the existing JobStore. New MCP tools are:

- `quant_register_alpha_research_protocol`
- `quant_register_alpha_trial`
- `quant_get_alpha_research_ledger`
- `quant_seal_alpha_candidate_ledger`
- `quant_get_alpha_research_report`

A registered Protocol is managed. Training and walk-forward requests bound to it must include a
registered `research_trial_id`, and the submitted request must match the Trial's canonical request.
Omitting the binding or changing Seed, Horizon, FactorSpec, hyperparameters, windows, fold settings or
inference does not create a valid managed request. An unregistered Protocol hash remains the legacy
unmanaged path and cannot claim Registry completeness.

The Registry records Campaign/Protocol/Hypothesis/Trial/Job identities separately, appends a hash-chained
event ledger, enforces Campaign budgets under SQLite `BEGIN IMMEDIATE`, tracks result exposure, and
preserves failed, cancelled, rejected and negative-result Trials. A Candidate Ledger Snapshot can be
sealed only after all registered Trials and Jobs are terminal. Its system-computed
`candidate_ledger_hash` and Selection Record are required by a managed Freeze.

A pre-submission rejection is terminal only when its `TRIAL_REJECTED` audit event exists and the Trial
has no submission/execution evidence or Job binding. It remains in the Snapshot and Trial accounting but
is excluded from the candidate pool with null Job and result identities.

`quant_get_alpha_research_report` reconstructs PR3 Baseline reports and every PR4 Walk-forward fold,
validates their hashes, reports data reuse and exposure, and keeps:

```text
global_trial_history_complete = false
multiple_testing_scope = CURRENT_PREREGISTERED_FAMILY_ONLY
```

Registry integrity is not Alpha confirmation. Campaign-level correction is not estimated from trial
count, and the report never reads or copies protected Test/OOS rows. See
[the experiment-registry design](superpowers/specs/alpha-research-experiment-registry-v1.md).


## Versioned Yahoo warehouse inputs

The optional `warehouse` extra installs DuckDB and uses the existing PyArrow dependency. Frozen Yahoo input manifests are read-only, cross-library manifests are rejected, member versions are bound into the input identity, and published Parquet generations are immutable. `YahooWarehouseAdapter` reads daily bars through the same DuckDB query path used by MCP and applies the same strict as-of evidence rule as the SQLite adapter. Missing availability evidence, conflicts and open sessions are excluded and reported in quality diagnostics rather than filled by assumption. Stock dataset requests that carry `yahoo_v6` default to the `observed` availability policy, require an explicit generation and as-of timestamp, and dispatch to the warehouse reader only when `reader="warehouse"`. The base npm installation continues to work without Python.
