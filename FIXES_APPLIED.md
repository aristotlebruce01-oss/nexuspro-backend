NexusPro backend fixes

1. Added GET / returning a small JSON service status. Existing GET /health remains available.
2. Hardened ShinobiPay webhook matching:
   - Reads ShinobiPay's documented data.intent_id field.
   - Matches deposits by merchant reference, local deposit ID in metadata, or provider intent ID.
   - Recovers and persists the provider intent ID when a signed webhook arrives before the create-intent response has finished saving it.
   - Uses the matched local deposit's canonical reference when applying the verified result.
3. Wallet credit still occurs only after the backend re-queries ShinobiPay and verifies a terminal succeeded/failed status.

Deployment:
- Replace the backend project contents with this archive (do not overwrite your Render environment variables).
- Keep your existing Render environment variables, especially DATABASE_URL, SESSION_SECRET, SHINOBIPAY_SECRET_KEY, SHINOBIPAY_WEBHOOK_SECRET, and FRONTEND_URL.
- Commit and push the backend changes to the branch Render deploys.

Validation note:
- The source changes were inspected, but a full TypeScript build could not be run in this environment because dependency installation did not complete.
- Test a real payment with a small amount before enabling normal deposits.
