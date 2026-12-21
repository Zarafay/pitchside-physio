# Local SMTP routing

Mailpit captures messages by default. The optional Gmail SMTP adapter is separately gated. Configure the worker's approved public sender through `MAIL_FROM_ADDRESS`. The sender must match the private SMTP identity. The synthetic address used for tests cannot deliver public mail.

The adapter reads `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_APP_PASSWORD` and `SMTP_ALLOWED_RECIPIENTS` from the owner-only file `.local/smtp-settings.env`. It validates the file, identity, provider, TLS port, password format and recipient list. Keep this file outside Git and client bundles.

- `private.smtp_routes` selects future account notifications by profile, current address and event type.
- `private.smtp_auth_routes` selects future Auth email by address and action. Secure email changes require both addresses to match the same provider scope.
- Guest verification and case updates use local capture. They require a separate production delivery path.

Route changes can cause real mail to leave the machine. Keep routes off in test environments. Run the isolated transport unit tests with mocks. See [Hosting and email](hosting-and-email.md) for production requirements.
