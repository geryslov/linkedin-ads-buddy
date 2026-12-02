# Campaign title breakdown
- [x] Add backend-only campaign_title breakdown with paired explicit dates and unchanged MCP parameter forwarding.
- [x] Run campaign intelligence regression tests (30 passed), verify MCP forwarding/result readback with fixtures, and deploy linkedin-api; live dummy-token probe recognized the new handler. Real-account metrics were not tested.

# Creative API update
- [x] Add account-specific contact/company/third-party list picker; 27 checks passed, desktop/phone popup checked with fixtures, and linkedin-api deployed.
- [ ] Verify real account lists and a live targeting edit; blocked by no available LinkedIn session.
- [x] Upgrade creative reads to 202610 metadata with bounded requests and fallbacks.
- [x] Run creative regression checks and deploy only linkedin-api (11 passed; live validation response confirmed).
- [ ] Verify live creative data; blocked by no available LinkedIn session. Account access remains unverified.

# Onfire AI company targeting
- [x] Diagnose LinkedIn's company-targeting compatibility rejection without removing existing filters.
- [x] Correct validation/error reporting and run targeting checks (12 passed).
- [x] Deploy linkedin-api (deployment succeeded).
- [ ] Verify Onfire AI update; requires the user's connected LinkedIn session.