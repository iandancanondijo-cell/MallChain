PHASE 1C STEP 12.6 — CORRECTIVE VERIFICATION
==============================================

Date: September 17, 2026
Status: CRITICAL ISSUES IDENTIFIED

READ FIRST:
===========

1. PHASE_1C_STEP12_6_FINDINGS_INDEX.txt
   (2 min read — executive summary of findings)

THEN READ ONE OF:
==================

Option A — For Implementation (5 min):
   PHASE_1C_STEP12_6_CORRECTIVE_ACTION_LIST.md
   (Quick reference with exact code changes needed)

Option B — For Complete Details (15 min):
   PHASE_1C_STEP12_6_CORRECTIVE_VERIFICATION_REPORT.md
   (Full investigation, all evidence, appendix with proof)

REFERENCE (For Context):
=========================

   PHASE_1C_STEP12_6_BUILD_AND_ENCODING_TEST_REPORT.md
   (Previous report being corrected — shows what was claimed)

CRITICAL FINDINGS SUMMARY
=========================

ISSUE 1 — Amount Denomination Wrong:
   File: src/components/TxConfirmModal.tsx:163
   Problem: Uses 'umall' instead of 'mlc'
   Impact: ALL MLCNS transactions will fail
   Fix: 1 word change
   Time: < 1 minute

ISSUE 2 — Validation Incomplete:
   File: src/security/validation.ts
   Problem: Accepts invalid formats (exponent notation, excessive decimals)
   Impact: Silent precision loss, accidental transfers
   Fix: Add format validation
   Time: ~5 minutes

DO NOT PROCEED TO:
  ✗ Wallet unlocking
  ✗ Transaction signing  
  ✗ Broadcasting
  ✗ Fund transfers

Until both issues fixed and verified.

WHAT WAS VERIFIED CORRECT:
===========================
  ✓ Build (npm run build: exit code 0)
  ✓ Type system (0 transaction-specific errors)
  ✓ Encoding (deterministic, SHA-256 identical)
  ✓ Chain ID ('mallchain-1')
  ✓ Fee denomination ('mlc')

WHAT WILL FAIL:
================
  ✗ Sending MLCNS (wrong denomination)
  ✗ Edge case amounts (validation gaps)

QUICK ACTION PLAN:
===================

1. Read PHASE_1C_STEP12_6_FINDINGS_INDEX.txt (2 min)
2. Read PHASE_1C_STEP12_6_CORRECTIVE_ACTION_LIST.md (5 min)
3. Apply fixes (5 min)
4. Verify: npm run build (expect exit code 0)
5. Proceed to Phase 12.7

Total time: ~15 minutes

FILES IN THIS DIRECTORY:
=========================

PHASE_1C_STEP12_6_FINDINGS_INDEX.txt
  └─ Executive summary (START HERE)
  
PHASE_1C_STEP12_6_CORRECTIVE_ACTION_LIST.md
  └─ Action items and code changes
  
PHASE_1C_STEP12_6_CORRECTIVE_VERIFICATION_REPORT.md
  └─ Complete investigation (21 KB)
  
PHASE_1C_STEP12_6_BUILD_AND_ENCODING_TEST_REPORT.md
  └─ Previous report (for context)

README_PHASE_1C_STEP12_6.txt
  └─ This file

═══════════════════════════════════════════════════════════

Questions? See PHASE_1C_STEP12_6_CORRECTIVE_VERIFICATION_REPORT.md
Action needed? See PHASE_1C_STEP12_6_CORRECTIVE_ACTION_LIST.md
TL;DR? See PHASE_1C_STEP12_6_FINDINGS_INDEX.txt
