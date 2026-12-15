# CRM connectors

## Bitrix24

The Integrations page connects a Bitrix24 portal with OAuth and imports call recordings from telephony statistics.

For a public marketplace installation, configure the Bitrix24 application as REST-only and set these application URLs:

- Installation event handler: `https://timecode-calls.ru/api/integrations/bitrix24/install/event`
- Settings page: `https://timecode-calls.ru/api/integrations/bitrix24/install/settings`
- OAuth callback for the legacy portal-address flow: `https://timecode-calls.ru/api/integrations/bitrix24/oauth/callback`

Keep the `telephony` and `user_brief` scopes enabled. When a Timecode owner or sales lead opens the app settings from the Bitrix24 installation, Timecode issues a one-time pairing code. Entering that code in Bitrix24 links the portal to the correct Timecode company without asking for the portal address or sharing a Bitrix24 password. Pairing codes expire after 15 minutes and can only be used once. Bitrix installation tokens are encrypted at rest and pending installations expire after 30 minutes. The app installation handler and settings page are live, but the marketplace app card must also be updated with these URLs in the Bitrix24 developer portal before the public install flow can be exercised.

1. Register an OAuth application for Timecode that can be installed in customer portals. Set the callback URL to `https://timecode-calls.ru/api/integrations/bitrix24/oauth/callback` and request the `telephony` and `user_brief` scopes.
2. Set `BITRIX24_CLIENT_ID` and `BITRIX24_CLIENT_SECRET` in the server's `engine/.env`. Keep the client secret on the server.
   For Russian, Belarusian, and Kazakh Bitrix24 portals, token exchange and renewal use `oauth.bitrix24.tech`; other supported regions use `oauth.bitrix.info`. The application must be registered in the same Bitrix24 marketplace region as the customer portal.
3. In Timecode, open **Integrations → Bitrix24**, enter the portal address and choose **Connect through Bitrix24**. The user signs in on Bitrix24 and approves access; Timecode never receives the Bitrix24 password.
4. Choose a lookback period (1, 3, 7 or 30 days) and start import. The operation runs in the background and shows progress.
5. Timecode reads `voximplant.statistic.get`, imports only calls with an available `CALL_RECORD_URL`, downloads the audio to Timecode storage, and stores the portal user ID and call ID. The manager link can then be completed under **CRM employees**.

Calls are deduplicated by company, CRM source and Bitrix24 call ID. The first synchronization is bounded to 500 records. Calls without an attached recording, failed calls, or recordings inaccessible to the authorizing user are skipped. Access and refresh tokens are encrypted in SQLite with AES-256-GCM using `INTEGRATION_ENCRYPTION_KEY`; set a persistent random value of at least 32 characters on the server before enabling the connector. Do not rotate that value without first disconnecting/reconnecting CRM accounts, because existing encrypted credentials will no longer decrypt. Access tokens renew automatically. Existing incoming-webhook connections continue to synchronize, but new connections use OAuth.

The downloader accepts only HTTPS recording links on the connected portal hostname, sends the headers recommended in the Bitrix24 file-download documentation, and does not follow redirects to other hosts. This intentionally rejects unexpected download destinations.

Open the marketplace app directly with `/marketplace/view/{app_code}/`. `/marketplace/app/{numeric_id}/` is a catalog-card route and must not be built from the numeric ID returned by `app.info`.

## amoCRM

The generic Timecode upload API already supports amoCRM identifiers and duplicate protection. Create an API key in **Integrations → API keys** and configure the telephony integration or automation that owns the audio recording to POST the audio file to `/api/v1/calls` with:

- `Authorization: Bearer <Timecode API key>`
- `X-Filename: <name with audio extension>`
- `X-CRM-Source: amocrm`
- `X-CRM-Manager-Id: <amoCRM user ID>`
- `X-CRM-Call-Id: <unique call ID>`

amoCRM's public calls endpoint adds call records to CRM cards; it is not a general endpoint for retrieving recordings from every connected PBX. The audio source must therefore be the connected PBX or an automation that can access its recording. The API key is shown once and only its hash is stored. Unknown amoCRM user IDs appear in **CRM employees** and can be linked to Timecode managers.

## Operational limits

- Import uploads audio into Timecode; playback does not depend on the PBX's expiring recording link afterwards.
- Import runs consume the same plan minutes as manually uploaded calls. Calls with a previously imported CRM call ID do not consume minutes twice.
- This implementation imports calls into Timecode. It does not write analysis results back into CRM.
- Credentials must be configured by a company owner or sales lead. The API key used for incoming uploads must belong to a Timecode owner or sales lead.
